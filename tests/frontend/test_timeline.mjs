import assert from "node:assert/strict";
import {
  cameraTrack, coverage, detectionHits, detectionTags, hitSeek, layoutTags, leadFor, placeTags, readZoom,
  cameraLanes, recordingAt, rulerRow, saveZoom, timeAt, timelineClocks,
  LANE_DOT, LANE_FIT, laneLayout, lanesWidth, selectedCameraCount,
} from "../../custom_components/reolink_stamina/frontend/timeline.js";
import { StaminaStore } from "../../custom_components/reolink_stamina/frontend/store.js";
import { PlaybackSource } from "../../custom_components/reolink_stamina/frontend/playback/source.js";

const row = {
  id: "first", entry_id: "nvr", channel: 0, playable: true, triggers: [],
  start: "2026-11-01T01:55:00-04:00", end: "2026-11-01T01:00:00-05:00",
};
const next = {
  ...row, id: "next", start: row.end, end: "2026-11-01T01:05:00-05:00", triggers: ["person"],
};
const other = { ...row, channel: 1, id: "other", triggers: ["timer"] };
const events = [row, other, next, { ...row, entry_id: "other", id: "another" }];
const picker = {
  events, allRecordings: true,
  usableDevices: [
    { entry_id: "nvr", cameras: [1, 2, 0, 3].map((channel) => ({ channel })) },
    { entry_id: "other", cameras: [{ channel: 0 }] },
  ],
  cameraKey: (entry, channel) => entry + "|" + channel,
  isCameraSelected: (_, channel) => channel !== 2,
};
const lanes = cameraLanes(picker);
assert.equal(selectedCameraCount(picker), lanes.length);

// Ten lanes sized to fit sit right of the label strip, each wide enough for a full icon.
const strip = 78;
const fitted = lanesWidth(10, strip);
assert.equal(fitted, strip + 10 * LANE_FIT + 4);
const ten = laneLayout(fitted, 10, [strip, 60]);
assert.equal(ten.pitch, LANE_FIT);
assert.equal(ten.start, strip);
assert.ok(ten.thickness > 4);
// Spare room makes lanes fatter up to a cap, still anchored to the right edge.
const wide = laneLayout(400, 3, [strip]);
assert.equal(wide.pitch, 32);
assert.equal(wide.start + 3 * wide.pitch, 396);
assert.ok(wide.thickness >= 9 && wide.thickness <= 10);
// Not enough for the full strip: the narrower clock-only strip is kept clear instead.
const clockOnly = laneLayout(260, 10, [strip, 60]);
assert.equal(clockOnly.start, 60);
assert.ok(clockOnly.pitch >= LANE_DOT);
// Neither fits: lanes take the column again as thin dot lanes with thin rails.
const narrow = laneLayout(160, 10, [strip, 60]);
assert.ok(narrow.pitch < LANE_DOT && narrow.start >= 8 && narrow.thickness <= 4);
const one = laneLayout(160, 1, [strip]);
assert.ok(one.start >= strip && one.pitch <= 32);
// A phone's full-screen timeline lifts the cap: three lanes share a 390px screen, still clear
// of the labels and anchored right, with thicker bars.
const phone = laneLayout(390, 3, [strip], Infinity);
assert.equal(phone.start, strip);
assert.ok(phone.pitch > 44 && phone.thickness > 10 && phone.thickness <= 14);
assert.deepEqual(lanes.map((lane) => lane.key), ["nvr|1", "nvr|0", "nvr|3", "other|0"]);
assert.deepEqual(lanes.map((lane) => lane.rows.length), [1, 2, 0, 1]);
assert.deepEqual(lanes.map((lane) => lane.blocks.length), [1, 1, 0, 1]);
assert.deepEqual(lanes.map((lane) => lane.hits.length), [0, 1, 0, 0]);
const evening = new Date(2026, 11, 12, 22, 38, 19);
const us = timelineClocks({ language: "en-US", time_format: "language" });
assert.match(us.clock.format(evening), /^10:38\sPM$/);
assert.match(us.seconds.format(evening), /^10:38:19\sPM$/);
assert.equal(timelineClocks({ language: "en-US", time_format: "24" }).clock.format(evening), "22:38");
assert.match(timelineClocks({ language: "en-GB", time_format: "am_pm" }).clock.format(evening), /^10:38\spm$/i);
const track = cameraTrack(events, row);
assert.deepEqual(track.map((item) => item.row.id), ["next", "first"]);
const boundary = Date.parse(row.end);
assert.equal(recordingAt(track, boundary).row, next);
assert.equal(recordingAt(track, timeAt(boundary, 15, 1000)).row, row);
assert.equal(recordingAt(track, boundary - 300001), undefined);
assert.equal(recordingAt(track, Date.parse(next.end)), undefined);

// Height is duration: events stay apart, continuous footage joins up, real gaps survive.
const span = (start, end, extra = {}) => ({ start: start * 1000, end: end * 1000, row: { ...row, ...extra } });
const spans = [span(900, 960), span(600, 660), span(540, 600), span(480, 539), span(100, 160)];
assert.deepEqual(coverage(spans, false).length, 5);
assert.deepEqual(coverage(spans, true).map((b) => [b.start / 1000, b.end / 1000]),
  [[900, 960], [540, 660], [480, 539], [100, 160]]);
// What is painted is what can be seeked: even a one-second hole stays a hole.
assert.equal(recordingAt(spans, 539500), undefined);
assert.equal(coverage([span(50, 70), span(40, 60)], true).length, 1);
assert.deepEqual(coverage([span(80, 90), span(50, 60), span(40, 85)], true),
  [{ start: 40000, end: 90000 }]);
assert.equal(spans[1].start, 600000); // the track itself is left alone

// Tags carry detections only, and crowding merges them rather than dropping any.
const tagged = [
  span(300, 310, { id: "a", triggers: ["motion"] }),
  span(290, 300, { id: "b", triggers: ["timer"] }),
  span(280, 290, { id: "c", triggers: ["person", "timer"] }),
  span(270, 280, { id: "d", triggers: [] }),
  span(100, 110, { id: "e", triggers: ["vehicle"] }),
];
const px = (time) => 400 - time / 1000;
const tags = detectionTags(detectionHits(tagged), px, 24);
assert.deepEqual(tags.map((tag) => [tag.first, tag.kinds, tag.row.id, tag.hits.length, tag.exact]),
  [[100, ["person", "motion"], "c", 2, false], [300, ["vehicle"], "e", 1, false]]);

// Only hits near the view are grouped at all.
assert.deepEqual(detectionTags(detectionHits(tagged), px, 24, 110, 200)
  .map((tag) => [tag.row.id, tag.hits.length]), [["c", 1]]);

// Known instants are placed where they happened; a kind without one falls back to the
// row's start and says so. Times past the end of the row are held inside it.
const timed = span(600, 900, {
  id: "t", kinds: ["person", "animal", "vehicle", "timer"], moments: { person: [200, 12], animal: [40], timer: [5] },
});
const hits = detectionHits([timed, span(100, 400, { id: "old", kinds: ["person"], counts: { person: 2 } })]);
assert.deepEqual(hits.map((hit) => [hit.row.id, hit.kind, hit.time / 1000, hit.exact]), [
  ["t", "person", 800, true], ["t", "animal", 640, true], ["t", "person", 612, true],
  ["t", "vehicle", 600, false], ["old", "person", 100, false],
]);
assert.equal(detectionHits([span(0, 10, { kinds: ["person"], moments: { person: [99] } })])[0].time, 9999);

// A group leads with its most significant hit, and the earliest of those.
const crowd = detectionTags(hits.slice(0, 4), (time) => (900000 - time) / 5000, 24);
assert.deepEqual(crowd.map((tag) => [tag.hits.length, tag.hit.kind, tag.hit.time / 1000, tag.kinds]), [
  [1, "person", 800, ["person"]], [3, "person", 612, ["person", "vehicle", "animal"]],
]);
assert.equal(crowd[1].pos, (crowd[1].first + crowd[1].last) / 2);
assert.equal(crowd[1].exact, false, "one fallback in the group makes the whole tag approximate");

// Icons never overlap and never leave the column, however crowded the instants.
assert.deepEqual(placeTags([30, 80], 22, 200), [19, 69], "centred on their instants where there is room");
const tops = placeTags([5, 6, 7, 95, 100], 22, 130);
assert.deepEqual(tops, [2, 26, 50, 82, 106]);
for (let i = 1; i < tops.length; i++) assert.ok(tops[i] - tops[i - 1] >= 24, `tag ${i} overlaps`);
assert.ok(tops[0] >= 2 && tops.at(-1) <= 130 - 22 - 2);

// A short screen with a busy stretch gets fewer, fuller tags, all of them inside it.
const busy = detectionHits(Array.from({ length: 40 }, (_, i) =>
  span(i * 60, i * 60 + 60, { id: "r" + i, kinds: ["person"], moments: { person: [10, 30, 50] } })));
const short = layoutTags(busy, (time) => (2400000 - time) / 20000, { size: 22, height: 120 });
assert.ok(short.length <= 4, `${short.length} tags in 120px`);
assert.equal(short.reduce((sum, tag) => sum + tag.hits.length, 0), 120, "every instant is still in a tag");
for (const tag of short) assert.ok(tag.top >= 2 && tag.top <= 120 - 24, `top ${tag.top} is out of view`);
for (let i = 1; i < short.length; i++) assert.ok(short[i].top - short[i - 1].top >= 24);
assert.deepEqual(layoutTags(busy, (time) => (2400000 - time) / 12000, { size: 22, height: 0 }).length, 1);

// Opening a hit: a known instant always opens by its own pre-roll, the first in a clip too,
// so it never depends on the player finding the detection again.
const clip = { id: "clip", kinds: ["person"], moments: { person: [4, 61] }, pre_roll: { seconds: 5, exact: true } };
const [later, opening] = detectionHits([{ start: 0, end: 90000, row: clip }]);
assert.equal(hitSeek(opening), 0);
assert.equal(hitSeek(later), 56, "a later detection in the same clip is sought, tooltip or not");
assert.equal(hitSeek({ ...opening, offset: 178 }), 173, "the first detection, minutes into its row");
assert.equal(hitSeek({ ...later, row: { ...clip, all_recordings: true } }), 56);
assert.equal(hitSeek({ ...later, exact: false }), null);
assert.equal(hitSeek({ ...later, exact: false, row: { ...clip, all_recordings: true } }), 0);
assert.equal(leadFor({ pre_roll: 7 }), 7);
assert.equal(leadFor({}), 3);
assert.equal(leadFor({ pre_roll: { seconds: 0 } }), 3);

// With nothing picked, the ruler borrows a row without selecting it, and then holds still.
const dead = { ...next, id: "dead", playable: false };
assert.equal(rulerRow([dead, other, next], null, null), other);
assert.equal(rulerRow([other, next], next, other), next);
assert.equal(rulerRow([other, next, row], null, row), row);
assert.equal(rulerRow([other, next], null, row), next); // same camera
assert.equal(rulerRow([other], null, row), other);
assert.equal(rulerRow([dead], null, row), null);

const saved = new Map();
globalThis.localStorage = {
  getItem: (key) => saved.get(key) ?? null,
  setItem: (key, value) => saved.set(key, String(value)),
};
assert.equal(readZoom(), 2);
saveZoom(0);
assert.equal(readZoom(), 0);
saved.set([...saved.keys()][0], "99");
assert.equal(readZoom(), 2);
delete globalThis.localStorage;

const store = new StaminaStore({});
store.buckets.set("day", { events });
assert.deepEqual(store.events, [next]);
store.allRecordings = true;
store.timeline = true;
store._emit(); // what toggleRecordings does after setting it
store.selectEvent(row.id);
assert.equal(store.events.length, 4);
assert.equal(store.hasAdjacentEvent(1), false);
assert.equal(store.stepEvent(-1), true);
assert.equal(store.selectedEvent, next);
assert.equal(store.stepEvent(1), true);
assert.equal(store.selectedEvent, row);
// Selecting, stepping and opening the timeline keep the sorted rows; a filter change does not.
const sorted = store.events;
const days = store.eventsByDay;
store.selectEvent(next.id);
store.stepEvent(1);
store.toggleTimeline();
store.toggleTimeline();
assert.equal(store.events, sorted);
assert.equal(store.eventsByDay, days);
store.toggleFilter("person");
assert.notEqual(store.events, sorted);
store.toggleFilter("person");

// A late URL for the same file must never undo the user's most recent seek.
const video = { load() {}, play() {}, removeAttribute() {}, currentTime: 0 };
const source = new PlaybackSource({ video, overlay: { show() {} } });
const requests = [];
source.api = { streamUrl: () => new Promise((resolve) => requests.push(resolve)) };
source.reset({ event: row, stream: "sub" });
source._route = "remux";
const first = source.open({ seek: 60 });
const last = source.open({ seek: 120 });
requests[1]({ url: "last" });
await last;
requests[0]({ url: "first" });
await first;
assert.equal(video.src, "last");
assert.equal(source.displayTime, 120);
source.destroy();

// A native MP4 starts at the parent file. Two seeks can even return the same URL.
const media = Object.assign(new EventTarget(), { ...video, currentTime: 0 });
const native = new PlaybackSource({ video: media, overlay: { show() {} } });
native.api = { streamUrl: async ({ seek }) => ({ mime: "video/mp4", url: "file", file_seek: 300 + seek }) };
native.reset({ event: row, stream: "sub" });
await native.open({ seek: 12 });
await native.open({ seek: 48 });
assert.equal(native.displayTime, 48);
media.dispatchEvent(new Event("loadedmetadata"));
assert.equal(media.currentTime, 348);
assert.equal(native.displayTime, 48);
await native.open({ seek: 90 });
native.destroy();
media.dispatchEvent(new Event("loadedmetadata"));
assert.equal(media.currentTime, 348, "a detached source no longer seeks the element");

// History may return after the user scrubs or leaves the panel.
globalThis.Element = globalThis.HTMLElement = class {};
globalThis.document = { removeEventListener() {} };
globalThis.customElements = { get: () => true };
const { EventPlayer } = await import("../../custom_components/reolink_stamina/frontend/views/player.js");
for (const action of ["scrub", "disconnect"]) {
  const seeks = [];
  const history = Promise.resolve({ detections: [] });
  const player = Object.assign(Object.create(EventPlayer.prototype), {
    _built: true, _zoom: { reset() {}, detach() {} }, _scrub: { reset() {} },
    _current: {}, _total: {}, _preferredStream: () => "sub", _renderChrome() {},
    removeEventListener() {}, _exitFullscreen() {}, _overlay: { show() {} },
    _api: { detections: () => history },
    _source: { reset() {}, destroy() {}, open: ({ seek }) => seeks.push(seek) },
  });
  player.setEvent({ ...row, duration: 300 });
  if (action === "scrub") player._seekToRatio(0.5);
  else player.disconnectedCallback();
  await history;
  assert.deepEqual(seeks, action === "scrub" ? [150] : []);
}

const mixed = new StaminaStore({});
mixed.allRecordings = true;
mixed.buckets.set("mixed", { events: [
  { id: "a", start: "2026-12-15T00:45:00+10:00" },
  { id: "b", start: "2026-12-14T14:30:00Z" },
  { id: "c", start: "2026-12-15T00:15:00+10:00" },
] });
assert.deepEqual(mixed.eventsByDay.flatMap(group => group.events), mixed.events);
const groups = mixed.eventsByDay;
mixed._onCalendarMessage({ type: "snapshot", cameras: [] });
assert.equal(mixed.eventsByDay, groups);

// A patch can move the anchor far beyond the old overscan. The new window must
// include it on the first render, before a scroll event can arrive.
const { EventList } = await import("../../custom_components/reolink_stamina/frontend/views/event-list.js");
const list = Object.assign(Object.create(EventList.prototype), {
  _built: true, _seen: new Set(["gone"]), _heights: new Map([["gone", 90]]),
  _guess: { day: 40, event: 80 }, scrollTop: 50000, clientHeight: 500,
  _rowsTop: () => 0, getBoundingClientRect: () => ({ top: 0 }),
  _anchor: () => ({ node: { __key: "100" }, top: -10 }),
  _before: { style: {} }, _after: { style: {} },
  _window: { children: [], insertBefore() {}, replaceChildren() {} },
  _createDay: () => ({}), _createEvent: () => ({}), _updateDay() {}, _updateEvent() {}, _measure() {},
});
list._setItems(Array.from({ length: 1000 }, (_, i) => ({
  key: String(i), type: i ? "event" : "day", heading: 0,
})));
list._renderWindow(true);
assert.ok(list._range.first < 100 && list._range.last > 100);
list._setItems([]);
assert.equal(list._heights.size, 0);
assert.equal(list._seen.size, 0);

// Cached rows can outlive a recorder's connection. No implicit playback on fallback.
let Timeline;
globalThis.customElements = { get: () => null, define: (_, element) => { Timeline = element; } };
await import("../../custom_components/reolink_stamina/frontend/views/timeline.js");
const timeline = Object.assign(Object.create(Timeline.prototype), {
  _useLocale() {}, _cancel() {}, _draw() {}, _camera: {}, _track: {}, _now: {}, _latest: {},
});
timeline.update({ ...picker, usableDevices: picker.usableDevices.slice(1) }, row, row.id);
assert.equal(timeline.row.entry_id, "other");
assert.equal(timeline._now.disabled, true);
timeline.update(picker, { ...row, start: "unknown" }, null);
assert.equal(timeline.row, next);
assert.ok(Number.isFinite(timeline._center));

// Switching modes comes back to the same camera and instant.
{
  const resume = new StaminaStore({});
  resume._resubscribe = () => {};
  resume._persist = () => {};
  const slice = (id, from, to, kinds = []) => ({ ...row, id, start: from, end: to, kinds, triggers: kinds, playable: true });
  const a = slice("a", "2026-11-01T10:00:00-05:00", "2026-11-01T10:05:00-05:00");
  const b = slice("b", "2026-11-01T10:05:00-05:00", "2026-11-01T10:10:00-05:00");
  const detection = slice("d", "2026-11-01T10:20:00-05:00", "2026-11-01T10:25:00-05:00", ["person"]);
  const at = Date.parse("2026-11-01T10:07:30-05:00");
  resume.whereAmI = () => ({ entry_id: "nvr", channel: 0, time: at, playing: true });
  resume.toggleRecordings();
  assert.equal(resume.allRecordings, true);
  resume._onEventsMessage({ type: "snapshot", buckets: [{ key: "k", entry_id: "nvr", channel: 0, date: "2026-11-01", loaded: true, updating: false, events: [a, b] }] });
  assert.equal(resume.selectedEventId, "b");
  assert.deepEqual(resume.resumed, { id: "b", seek: 150, play: true });
  // Back to detections with only the ruler showing: the nearest detection, no seek, not played.
  resume.resumed = null;
  resume.selectedEventId = null;
  resume.whereAmI = () => ({ entry_id: "nvr", channel: 0, time: at, playing: false });
  resume.toggleRecordings();
  resume._onEventsMessage({ type: "snapshot", buckets: [{ key: "k", entry_id: "nvr", channel: 0, date: "2026-11-01", loaded: true, updating: false, events: [detection] }] });
  assert.equal(resume.selectedEventId, null);
  assert.deepEqual(resume.resumed, { id: "d", seek: null, play: false });
  // A day still loading is waited for.
  resume.toggleRecordings();
  resume._onEventsMessage({ type: "snapshot", buckets: [{ key: "k", entry_id: "nvr", channel: 0, date: "2026-11-01", loaded: false, updating: true, events: [] }] });
  assert.equal(resume.resumed, null);
  resume._onEventsMessage({ type: "patch", bucket: { key: "k", entry_id: "nvr", channel: 0, date: "2026-11-01", loaded: true, updating: false, events: [a, b] } });
  assert.equal(resume.resumed.id, "b");
}

// Typed times can land between detections, even on a lane with no visible rows.
{
  const store = new StaminaStore({});
  store._persist = () => {};
  let subscriptions = 0;
  store._scheduleResubscribe = () => subscriptions++;
  const date = "2020-11-02";
  store.startDate = store.endDate = date;
  const time = Date.parse(date + "T00:02:15");
  const lane = lanes[2];
  const view = Object.assign(Object.create(Timeline.prototype), {
    _lane: lane, _selected: row, _first: time - 5000, _last: time + 5000,
    _gotoDate: { value: date }, _gotoTime: { value: "00:02:15" },
    _toggleGoto() {}, _cancel() {}, _dismiss() {}, _pan() {},
    dispatchEvent(event) {
      assert.equal(event.type, "timeline-goto");
      store.goTo(event.detail);
    },
  });
  view._goTo();
  assert.equal(subscriptions, 1);
  assert.equal(store.allRecordings, true);
  const file = { ...row, channel: 3, id: "garage", start: date + "T00:00:00", end: date + "T00:05:00" };
  const bucket = { key: "g", entry_id: "nvr", channel: 3, date, loaded: true, updating: false, events: [file] };
  store._onEventsMessage({ type: "snapshot", buckets: [
    { ...bucket, key: "previous", date: "2020-11-01", events: [] },
    { ...bucket, updating: true, events: [{ ...file, start: date + "T00:04:00" }] },
  ] });
  assert.equal(store.selectedEventId, null);
  store._onEventsMessage({ type: "patch", bucket });
  assert.equal(store.selectedEventId, file.id);
  assert.deepEqual(store.resumed, { id: file.id, seek: 135, play: true });
  store.selectEvent(null);
  store.goTo({ ...lane, time: Date.parse(file.end), exact: true });
  assert.equal(store.selectedEventId, null);
  assert.equal(store.resumed, null);
}
