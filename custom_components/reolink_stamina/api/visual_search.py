"""Search only the event windows currently available to the panel."""

from __future__ import annotations

import asyncio
import re
import time
from typing import Any

from aiohttp import ClientError
from homeassistant.components import websocket_api
from homeassistant.core import HomeAssistant
from homeassistant.helpers import config_validation as cv
from homeassistant.util import dt as dt_util
import voluptuous as vol

from ..const import DOMAIN
from ..relevance.journal import camera_key
from ..search_settings import (
    CONF_CLOUD,
    CONF_EXTERNAL,
    CONF_NOVELTY,
    search_defaults,
    search_options,
)
from ..time_of_day import filter_windows, parse_time_of_day, search_context
from ..visual_search import (
    CONF_SEARCH,
    CONF_TOKEN,
    CONF_URL,
    async_detection_spans,
    async_example_spans,
    recording_windows,
)
from .relevance import _camera_names
from .shared import TARGET_SCHEMA, _access


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/visual_search",
        vol.Required("query"): vol.All(str, vol.Strip, vol.Length(min=1, max=240)),
        vol.Required("events"): vol.All([vol.All(str, vol.Length(max=256))], vol.Length(max=2000)),
        vol.Optional("verify", default=False): bool,
        vol.Optional("allow_cloud", default=False): bool,
    }
)
@websocket_api.async_response
async def ws_visual_search(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    """Restrict access to snapshots and external checks to administrators."""
    data = _access(hass, connection, msg)
    if data is None:
        return
    if not connection.user.is_admin or data.search is None:
        connection.send_error(
            msg["id"], websocket_api.const.ERR_UNAUTHORIZED, "Visual search unavailable"
        )
        return
    names = _camera_names(hass)
    cameras = set(names)
    windows = recording_windows(data.cache, data.options.browse_stream, msg["events"], cameras)
    # "cat in the morning" searches for "cat" in frames taken in the local morning.
    zone = await dt_util.async_get_time_zone(hass.config.time_zone)
    zone = zone or dt_util.get_default_time_zone()
    query, windows = search_context(msg["query"], windows, names, dt_util.now(zone))
    query, ranges = parse_time_of_day(query)
    windows = filter_windows(windows, ranges, zone)
    if not windows:
        connection.send_result(
            msg["id"], {"matches": [], "indexed": 0, "provider": "clip", "eligible": 0}
        )
        return
    if data.relevance is not None:
        await async_detection_spans(data.relevance.journal, windows)
    try:
        payload = {"windows": windows, "query": query or msg["query"], "verify": msg["verify"]}
        if msg["verify"]:
            payload["allow_cloud"] = msg["allow_cloud"] and data.search.entry.options.get(
                CONF_CLOUD, False
            )
        result = await data.search.post("search", payload, legacy=("detections",))
        matches = result.get("matches")
        if not isinstance(matches, list) or any(not isinstance(m, dict) for m in matches):
            raise ValueError
    except (TimeoutError, ClientError, ValueError):
        connection.send_error(
            msg["id"], "search_unavailable", "Check the visual search service and token."
        )
        return
    connection.send_result(msg["id"], {**result, "eligible": len(windows)})


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/search_settings",
        vol.Optional("settings"): {
            vol.Required(CONF_SEARCH): bool,
            vol.Required(CONF_EXTERNAL): bool,
            vol.Required(CONF_CLOUD): bool,
            vol.Optional(CONF_NOVELTY): bool,
            vol.Optional(CONF_URL): vol.All(str, vol.Length(max=1024)),
            vol.Optional(CONF_TOKEN): vol.All(str, vol.Length(max=256)),
            # HA redacts "token" in websocket error logs. Keep the old key for cached panels.
            vol.Optional("token"): vol.All(str, vol.Length(max=256)),
        },
    }
)
@websocket_api.require_admin
@websocket_api.async_response
async def ws_search_settings(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    """Configure only the search fields, without returning saved tokens to the panel."""
    data = _access(hass, connection, msg)
    if data is None:
        return
    (entry,) = hass.config_entries.async_entries(DOMAIN)
    if "settings" in msg:
        try:
            fields = dict(msg["settings"])
            if "token" in fields:
                fields[CONF_TOKEN] = fields.pop("token")
            values = await search_options(hass, entry.options, fields)
        except ValueError as err:
            connection.send_error(msg["id"], str(err), "Check your search settings")
            return
        options = dict(entry.options)
        options.pop(CONF_TOKEN, None)
        options.pop(CONF_URL, None)
        options.update(values)
        hass.config_entries.async_update_entry(entry, options=options)
    result = search_defaults(entry.options)
    if "settings" not in msg and data.search is not None:
        try:
            async with asyncio.timeout(2):
                status = await data.search.post("status", {})
            result["cloud_configured"] = status.get("cloud_configured") is True
            limit = status.get("daily_limit")
            if isinstance(limit, int) and not isinstance(limit, bool) and 0 <= limit <= 100:
                result["cloud_daily_limit"] = limit
        except (TimeoutError, ClientError, ValueError, AttributeError):
            pass
    if result[CONF_EXTERNAL]:
        result[CONF_URL] = entry.options.get(CONF_URL, "")
    connection.send_result(msg["id"], result)


_HOUR = vol.All(vol.Coerce(int), vol.Range(min=0, max=24))


def _valid_image(image: Any, cameras: list[str]) -> bool:
    """Only build inline JPEGs for requested cameras with plausible capture times."""
    if not isinstance(image, dict) or image.get("camera") not in cameras:
        return False
    at, jpeg = image.get("at"), image.get("jpeg")
    return (
        type(at) is int
        and 0 <= at <= time.time() + 60
        and isinstance(jpeg, str)
        and 0 < len(jpeg) <= 512 * 1024
        and len(jpeg) % 4 == 0
        and re.fullmatch(r"/9j/[A-Za-z0-9+/]*={0,2}", jpeg) is not None
    )


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/learned_examples",
        vol.Required("targets"): vol.All(
            cv.ensure_list, vol.Length(min=1, max=32), [TARGET_SCHEMA]
        ),
        vol.Required("kind"): vol.All(str, vol.Length(min=1, max=40)),
        vol.Required("bands"): vol.All(
            [vol.All(vol.ExactSequence([_HOUR, _HOUR]))], vol.Length(min=1, max=4)
        ),
        vol.Optional("limit", default=3): vol.All(vol.Coerce(int), vol.Range(min=1, max=3)),
    }
)
@websocket_api.async_response
async def ws_learned_examples(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    """Return a few saved stills for a learned pattern: these cameras, this kind, these hours.

    Admin-only and only with AI search on, the same as searching. The images come from the
    search service on the user's network and pass through this connection, never a URL.
    """
    data = _access(hass, connection, msg)
    if data is None:
        return
    if not connection.user.is_admin or data.search is None or data.relevance is None:
        connection.send_error(
            msg["id"], websocket_api.const.ERR_UNAUTHORIZED, "Visual search unavailable"
        )
        return
    names = _camera_names(hass)
    cameras = list(
        dict.fromkeys(
            camera
            for t in msg["targets"]
            if (camera := camera_key(t["entry_id"], t["channel"])) in names
        )
    )
    bands = [(start % 24, end % 24) for start, end in msg["bands"]]
    zone = await dt_util.async_get_time_zone(hass.config.time_zone)
    zone = zone or dt_util.get_default_time_zone()
    spans = await async_example_spans(
        data.relevance.journal, cameras, msg["kind"], bands, zone, time.time()
    )
    try:
        result = await data.search.post(
            "examples",
            {
                "groups": [{"id": str(i), "spans": found} for i, found in enumerate(spans)],
                "limit": msg["limit"],
            },
        )
        groups = {}
        for group in result["groups"]:
            images = group["images"]
            if not isinstance(images, list) or len(images) > msg["limit"]:
                raise ValueError
            groups[group["id"]] = images
    except (TimeoutError, ClientError, ValueError, KeyError, TypeError):
        connection.send_error(
            msg["id"], "search_unavailable", "Check the visual search service and token."
        )
        return
    connection.send_result(
        msg["id"],
        {
            "bands": [
                {
                    "start": start,
                    "end": end,
                    "images": [
                        {
                            "camera": names.get(image["camera"], ""),
                            # Which camera, so the panel can open the recording it came from.
                            "entry_id": image["camera"].rpartition(":")[0],
                            "channel": int(image["camera"].rpartition(":")[2]),
                            "at": dt_util.as_local(
                                dt_util.utc_from_timestamp(image["at"])
                            ).isoformat(),
                            "src": f"data:image/jpeg;base64,{image['jpeg']}",
                        }
                        for image in groups.get(str(index), [])
                        if _valid_image(image, cameras)
                    ],
                }
                for index, (start, end) in enumerate(bands)
            ]
        },
    )
