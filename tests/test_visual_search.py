"""Exercise the search bridge using Home Assistant's actual websocket dispatch."""

from __future__ import annotations

import asyncio
from collections import deque
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

from homeassistant.config_entries import ConfigEntryState
from homeassistant.setup import async_setup_component
import pytest
from pytest_homeassistant_custom_component.common import MockConfigEntry

from custom_components.reolink_stamina.cache import DayRecord, day_key
from custom_components.reolink_stamina.const import DOMAIN
from custom_components.reolink_stamina.visual_search import (
    _Rejected,
    async_detection_spans,
    async_example_spans,
    valid_endpoint,
)

from .conftest import FakeApi, FakeHost

TOKEN = "a" * 48
OPTIONS = {
    "visual_search": True,
    "search_url": "https://search.example.org",
    "search_token": TOKEN,
    "require_admin": False,
}
COMMAND = {"type": f"{DOMAIN}/visual_search", "events": [], "query": "white van"}


@pytest.fixture
async def setup_search(hass):
    assert await async_setup_component(hass, "http", {})
    api = FakeApi(channels=[0])
    recorder = MockConfigEntry(domain="reolink")
    recorder.add_to_hass(hass)
    recorder.runtime_data = SimpleNamespace(host=FakeHost(api))
    recorder.mock_state(hass, ConfigEntryState.LOADED)
    entry = MockConfigEntry(domain=DOMAIN, options=OPTIONS)
    entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    return SimpleNamespace(
        data=hass.data[DOMAIN], api=api, camera=f"{recorder.entry_id}:0", entry=entry
    )


async def test_admin_search_scoped_to_recordings(hass, hass_ws_client, setup_search):
    fixture = setup_search
    data = fixture.data
    client = await hass_ws_client(hass)
    await client.send_json_auto_id({"type": f"{DOMAIN}/devices"})
    result = await client.receive_json()
    assert result["result"]["options"]["visual_search"]
    assert TOKEN not in str(result)
    assert OPTIONS["search_url"] not in str(result)
    moment = datetime(2026, 1, 5, 13, tzinfo=UTC)
    start_id = "20260105130000"
    key = day_key(fixture.camera.split(":")[0], 0, "sub", moment.date(), True)
    data.cache._days[key] = DayRecord(
        files=[
            {
                "start_id": start_id,
                "start": moment.isoformat(),
                "end": moment.replace(minute=5).isoformat(),
            }
        ]
    )
    row = f"{fixture.camera}:{start_id}"
    match = {"id": row, "at": int(moment.timestamp()) + 25}
    data.search.post = AsyncMock(
        return_value={"matches": [match], "provider": "clip", "indexed": 1}
    )
    await client.send_json_auto_id({**COMMAND, "events": [row, row, "other:0:" + start_id, "bad"]})
    result = await client.receive_json()
    assert result["result"]["matches"] == [match]
    data.search.post.assert_awaited_once_with(
        "search",
        {
            "query": "white van",
            "verify": False,
            "windows": [
                {
                    "id": row,
                    "camera": fixture.camera,
                    "start": int(moment.timestamp()),
                    "end": int(moment.timestamp()) + 299,
                }
            ],
        },
        legacy=("detections",),
    )
    data.search.post.side_effect = TimeoutError
    await client.send_json_auto_id({**COMMAND, "events": [row], "verify": True})
    assert (await client.receive_json())["error"]["code"] == "search_unavailable"
    assert data.search.post.call_args.args[1]["verify"] is True
    assert data.search.post.call_args.args[1]["allow_cloud"] is False
    for enabled, consent in ((True, False), (False, True), (True, True)):
        data.search.entry = SimpleNamespace(options={**OPTIONS, "search_cloudflare": enabled})
        await client.send_json_auto_id(
            {**COMMAND, "events": [row], "verify": True, "allow_cloud": consent}
        )
        assert (await client.receive_json())["error"]["code"] == "search_unavailable"
        assert data.search.post.call_args.args[1]["allow_cloud"] is (enabled and consent)


async def test_non_admin_cannot_request_external_checks(
    hass, hass_ws_client, hass_read_only_access_token, setup_search
):
    client = await hass_ws_client(hass, hass_read_only_access_token)
    await client.send_json_auto_id({"type": f"{DOMAIN}/devices"})
    result = await client.receive_json()
    assert not result["result"]["options"]["visual_search"]
    await client.send_json_auto_id({**COMMAND, "verify": True})
    assert (await client.receive_json())["error"]["code"] == "unauthorized"
    await client.send_json_auto_id({"type": f"{DOMAIN}/search_settings"})
    assert (await client.receive_json())["error"]["code"] == "unauthorized"


async def test_watcher_coalesces_overlapping_detections(hass, setup_search):
    data = setup_search.data
    setup_search.api.get_snapshot = AsyncMock(return_value=b"jpeg")
    finished = asyncio.Event()

    async def indexed(*args, **kwargs):
        if data.search.post.await_count == 3:
            finished.set()

    data.search.post = AsyncMock(side_effect=indexed)
    person, car = "binary_sensor.drive_person", "binary_sensor.drive_vehicle"
    with (
        patch(
            "custom_components.reolink_stamina.relevance.watcher.async_detection_map",
            return_value={
                person: (setup_search.camera, "person"),
                car: (setup_search.camera, "vehicle"),
            },
        ),
        patch("custom_components.reolink_stamina.visual_search.SNAPSHOT_OFFSETS", (0, 0.01, 0.02)),
    ):
        data.relevance.watcher.async_start()
        for state in ("off", "on", "off", "on"):
            hass.states.async_set(person, state)
        hass.states.async_set(car, "on")
        await asyncio.wait_for(finished.wait(), timeout=2)
        await hass.async_block_till_done()
    # One sequence of three wide-lens stills, however many sensors fired.
    assert setup_search.api.get_snapshot.await_count == 3
    for call in setup_search.api.get_snapshot.await_args_list:
        assert call.args == (0,) and call.kwargs == {"stream": "sub"}
    assert data.search.post.await_count == 3
    route, payload = data.search.post.call_args.args
    assert route == "index"
    assert data.search.post.call_args.kwargs == {"legacy": ("kinds",)}
    assert payload["camera"] == setup_search.camera
    assert payload["image"] == "anBlZw=="
    assert payload["kinds"] == ["person", "vehicle"]


async def test_snapshot_limits(hass, setup_search):
    search = setup_search.data.search
    started = []
    search._capture = lambda camera, now: camera
    search.entry.async_create_background_task = lambda hass, job, name: started.append(job)
    clock = 1000.0
    with patch("custom_components.reolink_stamina.visual_search.time.monotonic", lambda: clock):
        for camera in "abcdefg":
            search.detection(camera, "person")
        # Six cameras at once is the limit.
        assert len(started) == 6
        search._active.clear()
        for minute in range(60):
            clock = 1010.0 + minute * 30
            search._taken.setdefault("a", deque()).extend([clock] * 3)
            search.detection("a", "vehicle")
            search._active.clear()
        # Sixty stills an hour per camera, so twenty sequences fit and later ones wait.
        assert started.count("a") == 1 + 19
        clock += 3600
        search.detection("a", "vehicle")
        assert len(started) == 6 + 19 + 1


async def test_old_service_fallback(hass, setup_search):
    search = setup_search.data.search
    calls = []

    async def fake(route, payload):
        calls.append(payload)
        if "kinds" in payload or any("detections" in w for w in payload.get("windows", [])):
            raise _Rejected
        return {"indexed": True}

    search._post = fake
    assert await search.post("index", {"at": 1, "kinds": ["person"]}, legacy=("kinds",)) == {
        "indexed": True
    }
    await search.post("index", {"at": 2, "kinds": ["person"]}, legacy=("kinds",))
    assert calls == [{"at": 1, "kinds": ["person"]}, {"at": 1}, {"at": 2}]
    search._legacy = False
    windows = [{"id": "x", "detections": [[1, 2, "person"]]}]
    await search.post("search", {"windows": windows}, legacy=("detections",))
    assert calls[-1] == {"windows": [{"id": "x"}]}


async def test_detection_spans_from_journal():
    def change(at, state, kind="vehicle", entity="binary_sensor.car"):
        return SimpleNamespace(entity_id=entity, kind=kind, state=state, at=at)

    journal = SimpleNamespace(
        async_transitions=AsyncMock(
            return_value=[
                change(990.5, "on"),
                change(1030.2, "off"),
                change(1100.0, "on", "person", "binary_sensor.person"),
                change(1101.0, "off", "person", "binary_sensor.person"),
                change(1200.0, "on", "io", "binary_sensor.gate"),
                change(1300.0, "on", "animal", "binary_sensor.pet"),
            ]
        )
    )
    windows = [
        {"id": "one", "camera": "cam", "start": 1000, "end": 1110},
        {"id": "two", "camera": "cam", "start": 1150, "end": 1250},
        {"id": "three", "camera": "cam", "start": 1290, "end": 2000},
    ]
    await async_detection_spans(journal, windows)
    journal.async_transitions.assert_awaited_once_with(camera="cam", since=400, until=2001)
    # A short detection still covers the stills taken up to eight seconds after it started.
    assert windows[0]["detections"] == [[989, 1031, "vehicle"], [1099, 1109, "person"]]
    assert "detections" not in windows[1]
    # A sensor still on is trusted for ten minutes at most.
    assert windows[2]["detections"] == [[1299, 1901, "animal"]]


async def test_new_address_needs_new_token(hass, setup_search):
    flow = hass.config_entries.options
    result = await flow.async_init(setup_search.entry.entry_id)
    assert TOKEN not in str(result["data_schema"])
    result = await flow.async_configure(
        result["flow_id"],
        {
            "visual_search": True,
            "search_external": True,
            "hide_timer": True,
            "require_admin": True,
            "verify_tls": False,
        },
    )
    assert result["step_id"] == "external"
    result = await flow.async_configure(
        result["flow_id"], {"search_url": "https://different.example.org"}
    )
    assert result["errors"]["base"] == "invalid_search"


async def test_endpoint_validation():
    assert valid_endpoint(OPTIONS["search_url"], TOKEN)
    assert valid_endpoint("http://[::1]:8099", TOKEN)
    assert valid_endpoint("https://search.local", TOKEN)
    assert not valid_endpoint("http://example.org", TOKEN)
    assert not valid_endpoint("https://example.org", "short")
    assert not valid_endpoint("https://user:pass@example.org", TOKEN)
    assert not valid_endpoint("https://example.org/redirect", TOKEN)
    for suffix in ("?", "#", "\n", " bad", ":99999"):
        assert not valid_endpoint("https://example.org" + suffix, TOKEN)


async def test_bridge_bounds_replies_and_stops_on_rotation(hass, setup_search):
    search = setup_search.data.search
    with patch("custom_components.reolink_stamina.visual_search.async_get_clientsession") as get:
        post = get.return_value.post
        response = post.return_value.__aenter__.return_value = MagicMock()
        response.content_type = "application/json"
        chunks = response.content.iter_chunked.return_value
        for status in (401, 307, 503):
            response.status = status
            with pytest.raises(ValueError):
                await search.post("status", {})
            assert post.call_args.kwargs["allow_redirects"] is False
        response.status = 200
        for parts in ([b"[]"], [b"{"], [b"x" * 65536] * 5):
            chunks.__aiter__.return_value = parts
            with pytest.raises(ValueError):
                await search.post("status", {})
        chunks.__aiter__.return_value = [b'{"ok":', b"true}"]
        assert await search.post("status", {}) == {"ok": True}
        post.reset_mock()
        search.entry = SimpleNamespace(options={**OPTIONS, "search_token": "b" * 48})
        with pytest.raises(ValueError):
            await search.post("index", {})
        post.assert_not_called()


async def test_cancelled_capture_releases_camera(hass, setup_search):
    search = setup_search.data.search
    started = asyncio.Event()

    async def wait_for_camera(*args, **kwargs):
        started.set()
        await asyncio.Future()

    setup_search.api.get_snapshot = wait_for_camera
    camera = setup_search.camera
    search.post = AsyncMock()
    search.detection(camera, "motion")
    await asyncio.wait_for(started.wait(), 2)
    await hass.config_entries.async_unload(setup_search.entry.entry_id)
    assert not search._active and not search._full and not search._kinds
    search.post.assert_not_awaited()


async def test_search_settings_admin_and_local(hass, hass_ws_client, setup_search):
    setup_search.data.search.post = AsyncMock(
        return_value={"cloud_configured": True, "daily_limit": 60}
    )
    client = await hass_ws_client(hass)
    cmd = {"type": f"{DOMAIN}/search_settings"}
    await client.send_json_auto_id(cmd)
    reply = await client.receive_json()
    assert TOKEN not in str(reply)
    assert reply["result"]["search_external"]
    assert reply["result"]["cloud_configured"]
    assert reply["result"]["cloud_daily_limit"] == 60
    # An older service reports no cap, and nothing invalid passes through.
    for status in ({"cloud_configured": True}, {"daily_limit": True}, {"daily_limit": 500}):
        setup_search.data.search.post.return_value = status
        await client.send_json_auto_id(cmd)
        assert "cloud_daily_limit" not in (await client.receive_json())["result"]
    settings = {"visual_search": True, "search_external": False, "search_cloudflare": False}
    with patch("custom_components.reolink_stamina.search_settings._pair", return_value="b" * 64):
        await client.send_json_auto_id({**cmd, "settings": settings})
        reply = await client.receive_json()
    assert reply["result"] == {**settings, "search_novelty": False}
    await hass.async_block_till_done()
    saved = setup_search.entry.options
    assert saved["search_url"] == "http://local-stamina-search:8099"
    assert saved["search_token"] == "b" * 64
    assert saved["require_admin"] is False


async def test_settings_rotation_and_options_round_trip(hass, hass_ws_client, setup_search):
    client = await hass_ws_client(hass)
    entry = setup_search.entry
    settings = {
        "visual_search": True,
        "search_external": True,
        "search_cloudflare": False,
        "search_novelty": True,
    }
    rotated = "r" * 48
    cmd = {"type": f"{DOMAIN}/search_settings"}
    fields = {**settings, "search_url": OPTIONS["search_url"], "token": rotated}
    await client.send_json_auto_id({**cmd, "settings": fields})
    reply = await client.receive_json()
    assert reply["success"] and rotated not in str(reply)
    await hass.async_block_till_done()
    assert entry.options["search_token"] == rotated
    flow = hass.config_entries.options
    step = await flow.async_init(entry.entry_id)
    flow_id = step["flow_id"]
    step = await flow.async_configure(
        flow_id, {**settings, "hide_timer": True, "require_admin": False, "verify_tls": False}
    )
    assert step["step_id"] == "external" and rotated not in str(step["data_schema"])
    step = await flow.async_configure(flow_id, {"search_url": OPTIONS["search_url"]})
    for page in ("player", "signals", "marking"):
        assert step["step_id"] == page
        step = await flow.async_configure(flow_id, {})
    await hass.async_block_till_done()
    assert entry.options["search_token"] == rotated and entry.options["search_novelty"]
    await client.send_json_auto_id({**cmd, "settings": {**settings, "visual_search": False}})
    assert (await client.receive_json())["success"]
    await hass.async_block_till_done()
    assert "search_token" not in entry.options and "search_url" not in entry.options
    assert not entry.options["search_novelty"]


async def test_local_config_no_address(hass, setup_search):
    flow = hass.config_entries.options
    step = await flow.async_init(setup_search.entry.entry_id)
    assert "search_url" not in step["data_schema"].schema
    assert "search_token" not in step["data_schema"].schema
    fields = dict(
        visual_search=True,
        search_external=False,
        hide_timer=True,
        require_admin=True,
        verify_tls=False,
    )
    result = await flow.async_configure(step["flow_id"], fields)
    assert result["errors"]["base"] == "missing_search_app"
    with patch("custom_components.reolink_stamina.search_settings._pair", return_value=TOKEN):
        result = await flow.async_configure(step["flow_id"], fields)
    assert result["step_id"] == "player"


async def test_pair_starts_installed_app_once():
    from homeassistant.components.hassio import AddonState

    from custom_components.reolink_stamina.search_settings import search_options

    hass = SimpleNamespace(config=SimpleNamespace(components={"hassio"}))
    app = AsyncMock()
    info = SimpleNamespace(state=AddonState.NOT_RUNNING, options={"retention_days": 3})
    app.async_get_addon_info.return_value = info
    with patch("homeassistant.components.hassio.AddonManager", return_value=app):
        fields = {"visual_search": True}
        saved = await search_options(hass, {}, fields)
        token = saved["search_token"]
        assert len(token) == 64
        app.async_set_addon_options.assert_awaited_once_with(
            {"retention_days": 3, "search_token": token}
        )
        info.state = AddonState.RUNNING
        info.options["search_token"] = token
        assert await search_options(hass, saved, fields) == saved
    app.async_start_addon.assert_awaited_once()
    app.async_restart_addon.assert_not_called()


class _Normality:
    """Answer the routine lookup from a table, counting how often it is asked."""

    def __init__(self, answers):
        self.answers = answers
        self.asked = 0

    def routine(self, camera, kind):
        self.asked += 1
        answer = self.answers[kind]
        if isinstance(answer, Exception):
            raise answer
        return answer


async def _stills(hass, setup_search, answers, kinds, *, between=None):
    """Fire `kinds` on one camera and return how many stills the sequence took."""
    data = setup_search.data
    data.search.normality = _Normality(answers)
    setup_search.api.get_snapshot = AsyncMock(return_value=b"jpeg")
    data.search.post = AsyncMock(return_value={"indexed": True})
    with patch("custom_components.reolink_stamina.visual_search.SNAPSHOT_OFFSETS", (0, 0.05, 0.1)):
        data.search.detection(setup_search.camera, kinds[0])
        for kind in kinds[1:]:
            await asyncio.sleep(between or 0)
            data.search.detection(setup_search.camera, kind)
        for _ in range(100):
            if setup_search.camera not in data.search._active:
                break
            await asyncio.sleep(0.02)
    assert setup_search.camera not in data.search._full
    return setup_search.api.get_snapshot.await_count


async def test_routine_detection_takes_one_still(hass, setup_search):
    assert await _stills(hass, setup_search, {"person": True}, ["person"]) == 1
    assert len(setup_search.data.search._taken[setup_search.camera]) == 1


@pytest.mark.parametrize("answer", [False, None, RuntimeError("model gone")])
async def test_unusual_or_unknown_detection_takes_three(hass, setup_search, answer):
    assert await _stills(hass, setup_search, {"person": answer}, ["person"]) == 3


async def test_unusual_kind_upgrades_a_routine_sequence(hass, setup_search):
    answers = {"person": True, "vehicle": False}
    assert await _stills(hass, setup_search, answers, ["person", "vehicle"], between=0.02) == 3
    payload = setup_search.data.search.post.call_args.args[1]
    assert payload["kinds"] == ["person", "vehicle"]


async def test_routine_detection_fits_more_sequences_in_the_hourly_cap(hass, setup_search):
    search = setup_search.data.search
    search.normality = _Normality({"person": True})
    started = []
    search.entry.async_create_background_task = lambda hass, job, name: started.append(job)
    search._capture = lambda camera, now: camera
    clock = 1000.0
    with patch("custom_components.reolink_stamina.visual_search.time.monotonic", lambda: clock):
        for minute in range(70):
            clock = 1000.0 + minute * 30
            search.detection("a", "person")
            if started and started[-1] == "a" and len(started) > len(search._taken.get("a", ())):
                search._taken["a"].append(clock)
            search._active.clear()
    # One still per routine sequence: sixty of them fit where three-still sequences fit 20.
    assert started.count("a") == 60


def test_analysis_routine_is_a_lookup(hass):
    from custom_components.reolink_stamina.relevance.analysis import Analysis

    analysis = Analysis(hass, journal=None)
    # An empty model, as before the first rebuild: unknown, so every still is taken.
    assert analysis.routine("entry:0", "person") is None


async def test_example_spans_follow_the_learned_clock():
    def change(at, state, kind="vehicle", entity="binary_sensor.car"):
        return SimpleNamespace(entity_id=entity, kind=kind, state=state, at=at)

    # 03:10 and 23:30 UTC on one day, plus a person and a sensor still on at 03:50.
    day = datetime(2026, 1, 5, tzinfo=UTC).timestamp()
    journal = SimpleNamespace(
        async_transitions=AsyncMock(
            return_value=[
                change(day + 3 * 3600 + 600, "on"),
                change(day + 3 * 3600 + 620, "off"),
                change(day + 3 * 3600 + 700, "on", "person", "binary_sensor.person"),
                change(day + 3 * 3600 + 3000, "on", entity="binary_sensor.car_2"),
                change(day + 23 * 3600 + 1800, "on"),
                change(day + 23 * 3600 + 1801, "off"),
            ]
        )
    )
    now = day + 86400
    bands = await async_example_spans(
        journal, ["cam"], "vehicle", [(3, 6), (22, 2), (12, 15)], UTC, now
    )
    journal.async_transitions.assert_awaited_once_with(
        camera="cam", since=now - 8 * 86400, until=now
    )
    three = day + 3 * 3600
    assert bands[0] == [
        ["cam", int(three + 3000) - 1, int(three + 3000 + 600) + 1],
        ["cam", int(three + 600) - 1, int(three + 620) + 1],
    ]
    # A band can wrap past midnight.
    assert bands[1] == [["cam", int(day + 23 * 3600 + 1800) - 1, int(day + 23 * 3600 + 1808) + 1]]
    assert bands[2] == []


async def test_learned_examples_admin_only(
    hass, hass_ws_client, hass_read_only_access_token, setup_search
):
    data = setup_search.data
    entry_id, channel = setup_search.camera.split(":")
    command = {
        "type": f"{DOMAIN}/learned_examples",
        "targets": [{"entry_id": entry_id, "channel": int(channel)}],
        "kind": "vehicle",
        "bands": [[3, 6], [22, 2]],
    }
    data.search.post = AsyncMock(
        return_value={
            "groups": [
                {
                    "id": "0",
                    "images": [
                        {"camera": setup_search.camera, "at": 1767582000, "jpeg": "/9j/2Q=="},
                        {"camera": "someone:else", "at": 1767582000, "jpeg": "anBlZw=="},
                    ],
                },
                {
                    "id": "1",
                    "images": [
                        None,
                        {"camera": setup_search.camera, "at": 2**40, "jpeg": "/9j/2Q=="},
                        {
                            "camera": setup_search.camera,
                            "at": 1767582000,
                            "jpeg": "https://example.org",
                        },
                    ],
                },
            ]
        }
    )
    reader = await hass_ws_client(hass, hass_read_only_access_token)
    await reader.send_json_auto_id(command)
    assert (await reader.receive_json())["error"]["code"] == "unauthorized"
    data.search.post.assert_not_awaited()

    client = await hass_ws_client(hass)
    await client.send_json_auto_id(command)
    result = (await client.receive_json())["result"]
    assert [band["start"] for band in result["bands"]] == [3, 22]
    (image,) = result["bands"][0]["images"]
    assert image["src"] == "data:image/jpeg;base64,/9j/2Q=="
    assert (image["entry_id"], image["channel"]) == (entry_id, int(channel))
    # Local time, in Home Assistant's zone (the test default is US/Pacific).
    assert image["at"] == "2026-01-04T19:00:00-08:00"
    assert result["bands"][1]["images"] == []
    route, payload = data.search.post.call_args.args
    assert route == "examples"
    assert payload["limit"] == 3 and [g["id"] for g in payload["groups"]] == ["0", "1"]

    data.search.post.side_effect = TimeoutError
    await client.send_json_auto_id(command)
    assert (await client.receive_json())["error"]["code"] == "search_unavailable"

    data.search = None
    await client.send_json_auto_id(command)
    assert (await client.receive_json())["error"]["code"] == "unauthorized"


async def test_novelty_never_breaks_scoring(hass, setup_search):
    search = setup_search.data.search
    event = SimpleNamespace(camera="cam", kind="vehicle", started_at=1000.0, ended_at=1003.0)
    still_on = SimpleNamespace(camera="cam", kind="person", started_at=2000.0, ended_at=None)
    search._post = AsyncMock(return_value={"tails": [0.02, None]})
    assert await search.novelty([event, still_on]) == {("cam", 1000.0): 0.02}
    route, payload = search._post.call_args.args
    assert route == "novelty"
    assert payload == {"spans": [["cam", 999, 1009], ["cam", 1999, 2601]]}
    for broken in (TimeoutError(), ValueError(), {"tails": [True, 2]}, {"tails": [0.1]}, {}):
        if isinstance(broken, Exception):
            search._post = AsyncMock(side_effect=broken)
        else:
            search._post = AsyncMock(return_value=broken)
        assert await search.novelty([event, still_on]) == {}
    assert await search.novelty([]) == {}


async def test_relevance_asks_for_novelty_only_when_chosen(hass, hass_ws_client, setup_search):
    data = setup_search.data
    entry_id, channel = setup_search.camera.split(":")
    command = {
        "type": f"{DOMAIN}/relevance",
        "entry_id": entry_id,
        "channel": int(channel),
        "start": "2026-01-01T00:00:00+00:00",
        "end": "2026-01-02T00:00:00+00:00",
    }
    calls = []

    async def window(**kwargs):
        calls.append(kwargs.get("novelty"))
        return []

    data.relevance.analysis.async_window = window
    client = await hass_ws_client(hass)
    await client.send_json_auto_id(command)
    assert (await client.receive_json())["success"]
    # Without reloading the entry: only the saved option changes.
    data.search.entry = SimpleNamespace(
        options={**setup_search.entry.options, "search_novelty": True}
    )
    await client.send_json_auto_id(command)
    assert (await client.receive_json())["success"]
    assert calls[0] is None
    assert calls[1] == data.search.novelty


async def test_search_settings_novelty_is_off_by_default(hass, hass_ws_client, setup_search):
    setup_search.data.search.post = AsyncMock(return_value={})
    client = await hass_ws_client(hass)
    await client.send_json_auto_id({"type": f"{DOMAIN}/search_settings"})
    assert (await client.receive_json())["result"]["search_novelty"] is False
