"""Send live detection snapshots to an optional, private visual index."""

from __future__ import annotations

import asyncio
import base64
from bisect import bisect_left, bisect_right
from collections import deque
import datetime as dt
import ipaddress
import logging
import time
from typing import Any, Protocol

from aiohttp import ClientTimeout
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.json import json_bytes
from homeassistant.util import dt as dt_util
from homeassistant.util.json import json_loads_object
from yarl import URL

from .cache import VodCache
from .const import STREAM_SUB
from .relevance.journal import Journal
from .reolink_registry import async_get_host

_LOGGER = logging.getLogger(__name__)
CONF_SEARCH = "visual_search"
CONF_URL = "search_url"
CONF_TOKEN = "search_token"
LOCAL_URL = "http://local-stamina-search:8099"

# Seconds after the sensor turns on. A single still often misses a car that is still
# entering the frame, so a detection gets three unless it is routine (see `_budget`).
SNAPSHOT_OFFSETS = (0.0, 2.0, 5.0)
# Stills for a routine detection: the first one only.
ROUTINE_SNAPSHOTS = 1
# Overlapping triggers on one camera join the running sequence instead of starting another.
COOLDOWN = 5.0
MAX_ACTIVE = 6
# Per camera. A busy street camera cannot keep a Raspberry Pi encoding all day.
HOURLY_SNAPSHOTS = 60
# How long after a detection turns on its snapshots can still arrive, and the longest span
# trusted from a sensor that stayed on.
SPAN_TAIL = 8
SPAN_LIMIT = 600
SPANS_PER_WINDOW = 64
MAX_BODY = 6 * 1024**2


class _Normality(Protocol):
    """What visual search asks of "Learning what is normal": one cheap lookup."""

    def routine(self, camera: str, kind: str) -> bool | None:
        """Return True for an everyday detection, False for an unusual one, None if unsure."""


class _Rejected(ValueError):
    """The service refused the request, usually because it predates a field we sent."""


def valid_endpoint(url: str, token: str) -> bool:
    """Require a bare HTTPS origin or a private LAN address for plain HTTP."""
    if not isinstance(token, str) or not isinstance(url, str) or len(url) > 1024:
        return False
    if any(c.isspace() or not c.isprintable() or c in "?#\\" for c in url):
        return False
    if not (
        32 <= len(token) <= 256 and token.isascii() and token.isprintable() and " " not in token
    ):
        return False
    if url == LOCAL_URL:
        return True
    try:
        origin = URL(url)
        if (
            not origin.host
            or origin.user is not None
            or origin.path != "/"
            or origin.query_string
            or origin.fragment
            or not origin.port
        ):
            return False
        if origin.scheme == "https":
            return True
        address = ipaddress.ip_address(origin.host)
        return origin.scheme == "http" and any(
            address in ipaddress.ip_network(network)
            for network in (
                "10.0.0.0/8",
                "172.16.0.0/12",
                "192.168.0.0/16",
                "127.0.0.0/8",
                "fc00::/7",
                "::1/128",
            )
        )
    except (ValueError, UnicodeError):
        return False


def recording_windows(
    cache: VodCache, stream: str, ids: list[str], cameras: set[str]
) -> list[dict[str, Any]]:
    """Resolve only real cached recordings on currently enabled channels."""
    wanted = set(ids)
    days = set()
    for event_id in wanted:
        camera, _, start_id = event_id.rpartition(":")
        if (
            camera not in cameras
            or len(start_id) != 14
            or not start_id.isascii()
            or not start_id.isdigit()
        ):
            continue
        try:
            date = dt.date.fromisoformat(start_id[:8])
        except ValueError:
            continue
        days.add((camera, date))
    windows = []
    for camera, date in days:
        entry_id, channel = camera.rsplit(":", 1)
        records = [
            record
            for inclusive in (True, False)
            if (record := cache.peek_day(entry_id, int(channel), stream, date, inclusive))
        ]
        for day in sorted(records, key=lambda record: record.fetched_at, reverse=True):
            for file in day.files:
                event_id = f"{camera}:{file['start_id']}"
                if event_id not in wanted:
                    continue
                start = dt_util.parse_datetime(file["start"])
                end = dt_util.parse_datetime(file["end"])
                if start is None or end is None:
                    continue
                first = int(dt_util.as_utc(start).timestamp())
                # Playback treats adjacent windows as half open. The index uses
                # inclusive whole seconds, so the boundary belongs to the next row.
                last = int(dt_util.as_utc(end).timestamp()) - 1
                if last < first:
                    continue
                wanted.remove(event_id)
                windows.append(
                    {
                        "id": event_id,
                        "camera": camera,
                        "start": first,
                        "end": last,
                    }
                )
    return windows


def _span(on: float, off: float, kind: str) -> tuple[int, int, str]:
    """Cover the stills taken after the sensor turned on, and no more than SPAN_LIMIT."""
    last = min(max(off, on + SPAN_TAIL), on + SPAN_LIMIT)
    return int(on) - 1, int(last) + 1, kind


async def async_detection_spans(journal: Journal, windows: list[dict[str, Any]]) -> None:
    """Attach the journal's detections to each window, so every frame can carry a kind.

    The journal already records every sensor transition, including imported history, so
    frames indexed before labels existed or from a later trigger on the same event get
    their kinds without a second record. Spans use the journal's kind names.
    """
    cameras: dict[str, list[dict[str, Any]]] = {}
    for window in windows:
        cameras.setdefault(window["camera"], []).append(window)
    for camera, group in cameras.items():
        since = min(window["start"] for window in group) - SPAN_LIMIT
        until = max(window["end"] for window in group) + 1
        opened: dict[str, tuple[float, str]] = {}
        spans: list[tuple[int, int, str]] = []

        for transition in await journal.async_transitions(camera=camera, since=since, until=until):
            if transition.kind == "io":
                continue
            if transition.state == "on":
                opened.setdefault(transition.entity_id, (transition.at, transition.kind))
            elif transition.entity_id in opened:
                on, kind = opened.pop(transition.entity_id)
                spans.append(_span(on, transition.at, kind))
        spans.extend(_span(on, on + SPAN_LIMIT, kind) for on, kind in opened.values())
        spans.sort()
        starts = [span[0] for span in spans]
        for window in group:
            first = bisect_left(starts, window["start"] - SPAN_LIMIT - 2)
            last = bisect_right(starts, window["end"])
            found = [list(span) for span in spans[first:last] if span[1] >= window["start"]]
            if found:
                window["detections"] = found[:SPANS_PER_WINDOW]


# The optional visual novelty signal: how long scoring waits for it, and how many events
# one request may cover (a busy camera's day is a few hundred).
NOVELTY_TIMEOUT = 2.0
NOVELTY_EVENTS = 2000

# How far back the learned sheet looks for example stills. The service keeps seven days by
# default; anything older than its retention simply has no frame.
EXAMPLE_DAYS = 8
EXAMPLE_SPANS = 400


def _in_band(hour: int, band: tuple[int, int]) -> bool:
    """Whether a local hour falls in [start, end), where a band may wrap past midnight."""
    start, end = band
    return start <= hour < end if start < end else hour >= start or hour < end


async def async_example_spans(
    journal: Journal,
    cameras: list[str],
    kind: str,
    bands: list[tuple[int, int]],
    zone: dt.tzinfo,
    now: float,
) -> list[list[list[Any]]]:
    """Return, per band, the journal's detections of `kind` on these cameras that began in it.

    The journal is what the relevance model counted, so the stills shown for a learned
    pattern are of the very detections that taught it. Hours are local, like the learned
    clock chart. Newest first and capped, so a busy camera still sends a small request.
    """
    found: list[list[list[Any]]] = [[] for _ in bands]
    since = now - EXAMPLE_DAYS * 86400
    for camera in cameras:
        opened: dict[str, float] = {}
        spans: list[tuple[float, float]] = []
        for transition in await journal.async_transitions(camera=camera, since=since, until=now):
            if transition.kind != kind:
                continue
            if transition.state == "on":
                opened.setdefault(transition.entity_id, transition.at)
            elif transition.entity_id in opened:
                spans.append((opened.pop(transition.entity_id), transition.at))
        spans.extend((on, on + SPAN_LIMIT) for on in opened.values())
        for on, off in spans:
            hour = dt.datetime.fromtimestamp(on, zone).hour
            first, last, _ = _span(on, off, kind)
            for index, band in enumerate(bands):
                if _in_band(hour, band):
                    found[index].append([camera, first, last])
    return [
        sorted(spans, key=lambda span: span[1], reverse=True)[:EXAMPLE_SPANS] for spans in found
    ]


class VisualSearch:
    """Bound snapshot work independently of the recorder and the panel."""

    def __init__(
        self, hass: HomeAssistant, entry: ConfigEntry, normality: _Normality | None = None
    ) -> None:
        """Keep the service token out of panel options and diagnostics."""
        self.hass = hass
        self.entry = entry
        self.normality = normality
        self._active: set[str] = set()
        self._last: dict[str, float] = {}
        self._kinds: dict[str, set[str]] = {}
        # Cameras whose running sequence has earned every still in SNAPSHOT_OFFSETS.
        self._full: set[str] = set()
        self._taken: dict[str, deque[float]] = {}
        self._failed = False
        self._legacy = False
        self._url = entry.options[CONF_URL].rstrip("/")
        self._token = entry.options[CONF_TOKEN]

    @callback
    def _budget(self, camera: str, kind: str) -> int:
        """Return how many stills this detection is worth.

        The rule: a detection the relevance model calls routine for this camera, kind and
        time of day (kind and clock surprisal together no rarer than chance, see
        `relevance.score.routine`) gets one still. Anything unusual gets all three, because
        that is when a car still entering the frame is worth catching. While the model cannot
        say (a camera with under SCORE_MIN_DAYS and SCORE_MIN_EVENTS behind it, or learning
        not running) every detection gets all three, as before.

        Called on the event loop as the sensor turns on, so it is a lookup in last night's
        model and nothing more. A failed lookup falls back to three stills.
        """
        if self.normality is None:
            return len(SNAPSHOT_OFFSETS)
        try:
            everyday = self.normality.routine(camera, kind)
        except Exception:  # a lookup must never cost the snapshot
            _LOGGER.debug("Normality lookup failed, taking every still", exc_info=True)
            everyday = None
        return ROUTINE_SNAPSHOTS if everyday is True else len(SNAPSHOT_OFFSETS)

    @callback
    def detection(self, camera: str, kind: str) -> None:
        """Coalesce overlapping sensor triggers and drop work under load."""
        if camera in self._active:
            # Later snapshots of the running sequence carry this kind too, and an unusual
            # kind joining a routine sequence earns it the remaining stills.
            self._kinds[camera].add(kind)
            if camera not in self._full and self._budget(camera, kind) > ROUTINE_SNAPSHOTS:
                self._full.add(camera)
            return
        now = time.monotonic()
        taken = self._taken.setdefault(camera, deque())
        while taken and now - taken[0] >= 3600:
            taken.popleft()
        budget = self._budget(camera, kind)
        if (
            len(self._active) >= MAX_ACTIVE
            or now - self._last.get(camera, -COOLDOWN) < COOLDOWN
            or len(taken) + budget > HOURLY_SNAPSHOTS
        ):
            return
        self._last[camera] = now
        self._active.add(camera)
        self._kinds[camera] = {kind}
        if budget > ROUTINE_SNAPSHOTS:
            self._full.add(camera)
        self.entry.async_create_background_task(
            self.hass, self._capture(camera, now), name="stamina_detection_snapshot"
        )

    async def _capture(self, camera: str, started: float) -> None:
        try:
            entry_id, channel = camera.rsplit(":", 1)
            api = async_get_host(self.hass, entry_id).api
            for number, offset in enumerate(SNAPSHOT_OFFSETS):
                if (delay := started + offset - time.monotonic()) > 0:
                    await asyncio.sleep(delay)
                # A routine sequence still waits out its offsets, so an unusual kind that
                # fires meanwhile joins it and gets the later stills instead of a new one.
                if number >= ROUTINE_SNAPSHOTS and camera not in self._full:
                    continue
                taken = self._taken[camera]
                while taken and time.monotonic() - taken[0] >= 3600:
                    taken.popleft()
                # An upgraded sequence was admitted for one still, so recheck the cap.
                if len(taken) >= HOURLY_SNAPSHOTS:
                    return
                taken.append(time.monotonic())
                async with asyncio.timeout(8):
                    at = int(time.time())
                    # Plain "sub" asks for logical channel 0, the wide lens on TrackMix and
                    # other dual-lens models. Telephoto needs an explicit telephoto_ stream.
                    image = await api.get_snapshot(int(channel), stream=STREAM_SUB)
                if not image or len(image) > 4 * 1024 * 1024:
                    return
                frame = {
                    "camera": camera,
                    "at": at,
                    "image": (
                        await self.hass.async_add_executor_job(base64.b64encode, image)
                    ).decode("ascii"),
                    "kinds": sorted(self._kinds[camera]),
                }
                await self.post("index", frame, legacy=("kinds",))
            self._failed = False
        except Exception:
            # Camera and HTTP errors can contain addresses or signed URLs.
            if not self._failed:
                _LOGGER.warning(
                    "Visual search missed a snapshot. Check the camera and index service"
                )
            self._failed = True
        finally:
            self._active.discard(camera)
            self._full.discard(camera)
            self._kinds.pop(camera, None)

    async def novelty(self, events: list[Any]) -> dict[tuple[str, float], float]:
        """Return how unlike its camera's usual view each event's first snapshot looks.

        Keyed by (camera, started_at), with the share of that camera's recent snapshots at
        least as unusual (see the search service's /novelty). Never raises: a host that is
        down, slow or too old to know the route answers {} and the relevance score simply
        goes without the visual term. Two seconds at most, because the relevance sheet and
        the Unusual marks wait on it.
        """
        events = events[:NOVELTY_EVENTS]
        if not events:
            return {}
        spans = []
        for event in events:
            off = event.ended_at if event.ended_at is not None else event.started_at + SPAN_LIMIT
            first, last, _ = _span(event.started_at, off, event.kind)
            spans.append([event.camera, first, last])
        try:
            async with asyncio.timeout(NOVELTY_TIMEOUT):
                result = await self._post("novelty", {"spans": spans})
            tails = result["tails"]
        except Exception:  # a learning signal must never break scoring
            _LOGGER.debug("Visual novelty unavailable, scoring without it")
            return {}
        if not isinstance(tails, list) or len(tails) != len(events):
            return {}
        return {
            (event.camera, event.started_at): float(tail)
            for event, tail in zip(events, tails, strict=True)
            if isinstance(tail, int | float) and not isinstance(tail, bool) and 0 < tail <= 1
        }

    async def post(
        self, route: str, payload: dict[str, Any], legacy: tuple[str, ...] = ()
    ) -> dict[str, Any]:
        """Send a request, dropping `legacy` fields for a service that predates them."""
        if self._legacy and legacy:
            return await self._post(route, _without(payload, legacy))
        try:
            return await self._post(route, payload)
        except _Rejected:
            if not legacy:
                raise
            stripped = _without(payload, legacy)
            if stripped == payload:
                raise
        result = await self._post(route, stripped)
        self._legacy = True
        return result

    async def _post(self, route: str, payload: dict[str, Any]) -> dict[str, Any]:
        """Send a request without ever forwarding the credential on redirects."""
        body = await self.hass.async_add_executor_job(json_bytes, payload)
        if len(body) > MAX_BODY:
            raise ValueError("Visual search request too large")
        # A settings save can replace the host or token before HA unloads this runtime.
        options = self.entry.options
        if (
            not options.get(CONF_SEARCH)
            or options.get(CONF_TOKEN) != self._token
            or options.get(CONF_URL, "").rstrip("/") != self._url
        ):
            raise ValueError("Visual search settings changed")
        async with async_get_clientsession(self.hass).post(
            f"{self._url}/{route}",
            data=body,
            headers={"Authorization": f"Bearer {self._token}", "Content-Type": "application/json"},
            allow_redirects=False,
            timeout=ClientTimeout(total=135 if payload.get("verify") else 20, connect=5),
        ) as response:
            if response.status == 400:
                raise _Rejected("Visual search service rejected the request")
            if response.status != 200:
                raise ValueError("Visual search service unavailable")
            if response.content_type != "application/json":
                raise ValueError("Invalid visual search response")
            # Check decoded chunks too, since Content-Length may be compressed or absent.
            limit = MAX_BODY if route == "examples" else 256 * 1024
            reply = bytearray()
            async for chunk in response.content.iter_chunked(65536):
                if len(reply) + len(chunk) > limit:
                    raise ValueError("Visual search response too large")
                reply.extend(chunk)
            return await self.hass.async_add_executor_job(json_loads_object, reply)


def _without(payload: dict[str, Any], fields: tuple[str, ...]) -> dict[str, Any]:
    """Strip new fields, including from each search window."""
    result = {key: value for key, value in payload.items() if key not in fields}
    if "windows" in result:
        result["windows"] = [
            {key: value for key, value in window.items() if key not in fields}
            for window in result["windows"]
        ]
    return result
