"""Pair a local Supervisor app or validate an administrator's external index."""

from __future__ import annotations

import logging
import secrets
from typing import Any

from homeassistant.core import HomeAssistant

from .visual_search import CONF_SEARCH, CONF_TOKEN, CONF_URL, LOCAL_URL, valid_endpoint

CONF_EXTERNAL = "search_external"
CONF_CLOUD = "search_cloudflare"
# Optional learning signal: how unlike a camera's usual view a snapshot looks, from the index.
CONF_NOVELTY = "search_novelty"
_LOGGER = logging.getLogger(__name__)


def search_defaults(options):
    """Keep existing external installs working without exposing any credential."""
    url = options.get(CONF_URL, "")
    return {
        CONF_SEARCH: bool(options.get(CONF_SEARCH)),
        CONF_EXTERNAL: options.get(CONF_EXTERNAL, bool(url and url != LOCAL_URL)),
        CONF_CLOUD: options.get(CONF_CLOUD, False),
        CONF_NOVELTY: options.get(CONF_NOVELTY, False),
    }


async def _pair(hass: HomeAssistant) -> str:
    """Provision a random app token over the private Supervisor API."""
    if "hassio" not in hass.config.components:
        raise ValueError("missing_search_app")
    from homeassistant.components.hassio import AddonError, AddonManager, AddonState

    try:
        manager = AddonManager(hass, _LOGGER, "Stamina Search", "local_stamina_search")
        info = await manager.async_get_addon_info()
        if info.state not in (AddonState.RUNNING, AddonState.NOT_RUNNING):
            raise ValueError("missing_search_app")
        token = info.options.get("search_token", "")
        if not token:
            token = secrets.token_hex(32)
            await manager.async_set_addon_options({**info.options, "search_token": token})
            if info.state == AddonState.RUNNING:
                await manager.async_restart_addon()
        if info.state == AddonState.NOT_RUNNING:
            await manager.async_start_addon()
    except (AddonError, KeyError, TimeoutError) as err:
        raise ValueError("missing_search_app") from err
    return token


async def search_options(hass: HomeAssistant, options, fields) -> dict[str, Any]:
    """Save only search fields and never forward a credential to a changed host."""
    values = search_defaults(options)
    values.update({key: fields[key] for key in values if key in fields})
    if not values[CONF_SEARCH]:
        return {CONF_SEARCH: False, CONF_EXTERNAL: False, CONF_CLOUD: False, CONF_NOVELTY: False}
    if values[CONF_EXTERNAL]:
        url = fields.get(CONF_URL, "").strip().rstrip("/")
        token = fields.get(CONF_TOKEN, "").strip()
        if url == LOCAL_URL:
            raise ValueError("invalid_search")
        if not token and url == options.get(CONF_URL):
            token = options.get(CONF_TOKEN, "")
    else:
        url = LOCAL_URL
        token = await _pair(hass)
    if not valid_endpoint(url, token):
        raise ValueError("invalid_search")
    return {**values, CONF_URL: url, CONF_TOKEN: token}
