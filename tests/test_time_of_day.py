"""Time-of-day phrases in visual search queries."""

from __future__ import annotations

from datetime import datetime
from unittest.mock import AsyncMock
from zoneinfo import ZoneInfo

import pytest

from custom_components.reolink_stamina.cache import DayRecord, day_key
from custom_components.reolink_stamina.const import DOMAIN
from custom_components.reolink_stamina.time_of_day import (
    clip_window,
    filter_windows,
    parse_time_of_day,
)

from .test_visual_search import setup_search  # noqa: F401

ZONE = ZoneInfo("America/New_York")


def _at(day: int, hour: int, minute: int = 0, month: int = 1) -> int:
    return int(datetime(2026, month, day, hour, minute, tzinfo=ZONE).timestamp())


@pytest.mark.parametrize(
    ("query", "cleaned", "ranges"),
    [
        ("cat in the morning", "cat", [(300, 720)]),
        ("İstanbul at NIGHT by the gate", "İstanbul by the gate", [(1260, 300)]),
        ("Cat in the Late Afternoon", "Cat", [(900, 1080)]),
        ("white van at night", "white van", [(1260, 300)]),
        ("dog during the day", "dog", [(420, 1140)]),
        ("person in the morning or evening", "person", [(300, 720), (1020, 1260)]),
        ("mornings, a deer", "a deer", [(300, 720)]),
        ("car between 3 and 5pm", "car", [(900, 1020)]),
        ("car between 10pm and 6am", "car", [(1320, 360)]),
        ("package after 10pm", "package", [(1320, 0)]),
        ("package before 7:30", "package", [(0, 450)]),
        ("red car", "red car", []),
        ("3 cats between 3 and 5", "3 cats between 3 and 5", []),
        ("monday delivery", "monday delivery", []),
        ("afternoon", "", [(720, 1080)]),
    ],
)
def test_parse(query, cleaned, ranges):
    assert parse_time_of_day(query) == (cleaned, ranges)


def test_clip_keeps_only_local_morning():
    window = {"id": "c:1", "camera": "c", "start": _at(5, 11, 50), "end": _at(5, 12, 10)}
    clipped = clip_window(window, [(300, 720)], ZONE)
    assert clipped == {**window, "end": _at(5, 12) - 1}
    assert clip_window({**window, "start": _at(5, 13)}, [(300, 720)], ZONE) is None


def test_clip_merges_night_across_midnight_and_dst():
    window = {"id": "c:1", "camera": "c", "start": _at(4, 20), "end": _at(5, 6)}
    assert clip_window(window, [(1260, 300)], ZONE) == {
        **window,
        "start": _at(4, 21),
        "end": _at(5, 5) - 1,
    }
    # The spring-forward night is an hour shorter in unix seconds.
    window = {"id": "c:2", "camera": "c", "start": _at(7, 18, month=3), "end": _at(8, 9, month=3)}
    clipped = clip_window(window, [(1260, 300)], ZONE)
    assert clipped["end"] - clipped["start"] + 1 == 7 * 3600


def test_clip_repeated_and_missing_hours():
    first = _at(1, 1, 30, month=11)
    for start in (first, first + 3600):
        window = {"start": start, "end": start + 1199}
        assert clip_window(window, [(90, 110)], ZONE) == window
    window = {"start": _at(8, 1, month=3), "end": _at(8, 4, month=3)}
    assert clip_window(window, [(130, 150)], ZONE) is None
    assert clip_window(window, [(130, 210)], ZONE) == {
        "start": _at(8, 3, month=3),
        "end": _at(8, 3, 30, month=3) - 1,
    }


def test_filter_without_ranges_is_unchanged():
    windows = [{"id": "c:1", "camera": "c", "start": 1, "end": 2}]
    assert filter_windows(windows, [], ZONE) is windows
    assert filter_windows(windows, [(300, 720)], ZONE) == []


async def test_search_sends_clipped_windows(hass, hass_ws_client, setup_search):  # noqa: F811
    await hass.config.async_update(time_zone="America/New_York")
    fixture = setup_search
    data = fixture.data
    client = await hass_ws_client(hass)
    rows = []
    days = {}
    for hour in (8, 14):
        moment = datetime(2026, 1, 5, hour, 55, tzinfo=ZONE)
        start_id = moment.strftime("%Y%m%d%H%M%S")
        rows.append(f"{fixture.camera}:{start_id}")
        days.setdefault(moment.date(), []).append(
            {
                "start_id": start_id,
                "start": moment.isoformat(),
                "end": moment.replace(hour=hour + 1, minute=10).isoformat(),
            }
        )
    for date, files in days.items():
        key = day_key(fixture.camera.split(":")[0], 0, "sub", date, True)
        data.cache._days[key] = DayRecord(files=files)
    data.search.post = AsyncMock(return_value={"matches": [], "provider": "clip", "indexed": 0})
    await client.send_json_auto_id(
        {"type": f"{DOMAIN}/visual_search", "events": rows, "query": "cat in the morning"}
    )
    assert (await client.receive_json())["success"]
    data.search.post.assert_awaited_once_with(
        "search",
        {
            "query": "cat",
            "verify": False,
            "windows": [
                {
                    "id": rows[0],
                    "camera": fixture.camera,
                    "start": _at(5, 8, 55),
                    "end": _at(5, 9, 10) - 1,
                }
            ],
        },
        legacy=("detections",),
    )
    data.search.post.reset_mock()
    await client.send_json_auto_id(
        {"type": f"{DOMAIN}/visual_search", "events": rows, "query": "cat at 3am at night"}
    )
    result = await client.receive_json()
    assert result["result"] == {"matches": [], "indexed": 0, "provider": "clip", "eligible": 0}
    data.search.post.assert_not_awaited()


def test_relative_search():
    from custom_components.reolink_stamina.time_of_day import search_context

    cameras = {"g": "Garage", "i": "InGarage", "d": "Doorbell"}
    windows = [{"camera": k, "start": _at(4, 0), "end": _at(6, 0)} for k in cameras]
    now = datetime(2026, 1, 5, 11, tzinfo=ZONE)
    query, hits = search_context(
        "When did the car arrive on our driveway last night?", windows, cameras, now
    )
    assert query == "car arrive"
    assert hits == [{"camera": "g", "start": _at(4, 17), "end": _at(5, 5) - 1}]
    query, hits = search_context(
        "When were packages delivered at my front door yesterday?", windows, cameras, now
    )
    assert query == "packages delivered"
    assert hits == [{"camera": "d", "start": _at(4, 0), "end": _at(5, 0) - 1}]
    assert search_context("car on driveway", windows[1:], cameras, now)[1] == []
    assert parse_time_of_day("car around 8 am") == ("car", [(465, 496)])
    assert parse_time_of_day("around 3 people") == ("around 3 people", [])
