"""Which recorders and cameras there are to browse.

Cheap: everything comes from the already-running Reolink integration, with no call to a
recorder. It is also where the panel learns its own options, so one round trip tells it what
to draw and how to behave.
"""

from __future__ import annotations

import logging
from typing import Any

from homeassistant.components import websocket_api
from homeassistant.core import HomeAssistant, callback
import voluptuous as vol

from ..camera_tags import COLORS
from ..const import DOMAIN, SEARCH_WINDOW_DAYS
from ..reolink_registry import async_discover_devices
from .shared import _access

_LOGGER = logging.getLogger(__name__)


@websocket_api.websocket_command({vol.Required("type"): f"{DOMAIN}/devices"})
@callback
def ws_devices(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Return the recording devices discovered through the Reolink integration.

    Cheap: everything comes from the already-running Reolink integration, with no call
    to the recorder itself.
    """
    data = _access(hass, connection, msg)
    if data is None:
        return

    options = data.options
    try:
        devices = [
            device.as_dict() for device in async_discover_devices(hass, include_all_devices=True)
        ]
    except Exception as err:
        # Without this the panel shows a bare "Unknown error" and the reason is only in
        # the log. Discovery reads a non-public Reolink attribute, so say what broke.
        _LOGGER.exception("Reolink device discovery failed")
        connection.send_error(
            msg["id"],
            websocket_api.const.ERR_UNKNOWN_ERROR,
            f"Could not read the Reolink integration: {err}",
        )
        return

    connection.send_result(
        msg["id"],
        {
            "devices": devices,
            "camera_tags": data.camera_tags.items,
            "can_edit_cameras": connection.user.is_admin,
            "options": options.as_dict(),
            "search_window_days": SEARCH_WINDOW_DAYS,
        },
    )


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/camera_tags",
        vol.Required("entry_id"): str,
        vol.Required("channel"): vol.All(int, vol.Range(min=0)),
        vol.Required("tags"): vol.All(
            [vol.All(str, vol.Length(min=1, max=32), vol.Match(r"^[^,\x00-\x1f]+$"))],
            vol.Length(max=12),
        ),
        vol.Required("color"): vol.In(COLORS),
    }
)
@websocket_api.async_response
async def ws_camera_tags(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    """Only an administrator can change the shared settings for a known camera."""
    data = _access(hass, connection, msg)
    if data is None:
        return
    if not connection.user.is_admin:
        connection.send_error(msg["id"], websocket_api.const.ERR_UNAUTHORIZED, "Admin required")
        return
    entry, channel = msg["entry_id"], msg["channel"]
    if not any(
        device.entry_id == entry and any(cam.channel == channel for cam in device.cameras)
        for device in async_discover_devices(hass, include_all_devices=True)
    ):
        connection.send_error(msg["id"], websocket_api.const.ERR_NOT_FOUND, "Unknown camera")
        return
    await data.camera_tags.async_update(f"{entry}|{channel}", msg["tags"], msg["color"])
    connection.send_result(msg["id"], data.camera_tags.items)
