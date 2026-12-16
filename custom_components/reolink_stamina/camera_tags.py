"""Shared camera labels and colors, independent of the recording cache."""

import asyncio
from typing import Any

from homeassistant.core import HomeAssistant
from homeassistant.helpers.storage import Store

from .const import DOMAIN

COLORS = ("", "blue", "teal", "green", "amber", "orange", "rose", "purple", "indigo")


class CameraTags:
    """Keep one record per recorder and channel, shared by panel users."""

    def __init__(self, hass: HomeAssistant) -> None:
        """Set up private storage for camera preferences."""
        self.store: Store[dict[str, Any]] = Store(hass, 1, f"{DOMAIN}.camera_tags", private=True)
        self.items: dict[str, Any] = {}
        self._lock = asyncio.Lock()

    async def async_load(self) -> None:
        """Restore saved choices when the integration starts."""
        self.items = await self.store.async_load() or {}

    async def async_update(self, key: str, tags: list[str], color: str) -> None:
        """Serialize edits across tabs and only publish successful saves."""
        unique = {}
        for tag in tags:
            clean = " ".join(tag.split())
            if clean:
                unique.setdefault(clean.casefold(), clean)
        async with self._lock:
            updated = self.items.copy()
            if unique or color:
                updated[key] = {"tags": list(unique.values()), "color": color}
            else:
                updated.pop(key, None)
            await self.store.async_save(updated)
            self.items = updated
