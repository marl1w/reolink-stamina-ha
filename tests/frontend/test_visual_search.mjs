// Visual search narrows the filtered list without changing its playback order.
import assert from "node:assert/strict";
import { StaminaApi } from "../../custom_components/reolink_stamina/frontend/api.js";
import { StaminaStore } from "../../custom_components/reolink_stamina/frontend/store.js";
import { matchLabel, rankedMatches, sameScope, searchScope, splitMatches } from "../../custom_components/reolink_stamina/frontend/visual-search.js";

const api = new StaminaApi({ callWS: (payload) => payload });
const store = new StaminaStore(api);
const row = (id, extra = {}) => ({
  id, start: "2026-12-14T13:00:00-07:00", end: "2026-12-14T13:05:00-07:00",
  triggers: ["person"], entry_id: "a", channel: 1, playable: true, ...extra,
});
store.cameras = [{ entry_id: "a", channel: 1 }];
store.buckets.set("one", { events: [
  row("drive"), row("gate"), row("broken", { playable: false }),
  row("hidden", { triggers: ["timer"] }), row("old-camera", { channel: 2 }),
] });
const rows = searchScope(store);
assert.deepEqual([...rows.keys()], ["drive", "gate"]);
assert.deepEqual(await api.visualSearch("white pickup", [...rows.keys()]), {
  type: "reolink_stamina/visual_search", events: ["drive", "gate"], query: "white pickup", verify: false, allow_cloud: false,
});
assert.equal((await api.visualSearch("white pickup", ["gate"], true)).verify, true);
assert.equal((await api.visualSearch("cat", ["gate"], true)).allow_cloud, false);
assert.equal((await api.visualSearch("cat", ["gate"], false, true)).allow_cloud, false);
assert.equal((await api.visualSearch("cat", ["gate"], true, true)).allow_cloud, true);

const at = Date.parse("2026-12-14T20:00:00Z") / 1000;
const results = rankedMatches(rows, [
  { id: "gate", at: at + 72 }, { id: "hidden", at }, { id: "drive", at: at + 300 },
  { id: "drive", at: at - 1 }, { id: "gate", at: "bad" }, { id: "drive", at },
]);
assert.deepEqual(results.map(({ row, seek }) => [row.id, seek]), [["gate", 72], ["drive", 0]]);
assert.equal(sameScope(rows, searchScope(store)), true);
assert.equal(sameScope(rows, new Map(rows).set("drive", row("drive", { end: "2026-12-14T20:06:00Z" }))), false);
store.toggleFilter("person");
assert.equal(sameScope(rows, searchScope(store)), false);

const many = Array.from({ length: 2001 }, (_, i) => row(String(i)));
const limited = searchScope({ events: many, isCameraSelected: () => true });
assert.equal(limited.size, 2000);
assert.equal(limited.has("2000"), false);
// No confident match is its own state, and an older service's results all count.
const split = splitMatches([
  { match: { confident: true } }, { match: { confident: false } }, { match: {} },
]);
assert.equal(split.sure.length, 2);
assert.equal(split.unsure.length, 1);
assert.deepEqual(splitMatches([{ match: { confident: false } }]).sure, []);
assert.equal(matchLabel({ label: true, kinds: ["vehicle", "motion"] }), "Vehicle");
assert.equal(matchLabel({ label: true, kinds: ["doorbell", "person"] }), "Visitor, Person");
assert.equal(matchLabel({ label: false, kinds: ["vehicle"] }), "");
assert.equal(matchLabel({}), "");

// The standalone search panel needs explicit seeks even without the timeline.
globalThis.Element = globalThis.HTMLElement = class {};
globalThis.document = {};
globalThis.customElements = { get: () => true };
const { EventPlayer } = await import("../../custom_components/reolink_stamina/frontend/views/player.js");
const seeks = [];
let finishHistory;
const history = new Promise((resolve) => { finishHistory = resolve; });
const player = Object.assign(Object.create(EventPlayer.prototype), {
  _built: true, _zoom: { reset() {} }, _scrub: { reset() {} },
  _current: {}, _total: {}, _preferredStream: () => "sub", _renderChrome() {},
  _api: { detections: () => history },
  _source: { reset() {}, open: ({ seek }) => seeks.push(seek) },
});
player.setEvent(row("gate"), 72);
player.setEvent(row("gate"), 0);
finishHistory({ detections: [{ kind: "person", offset: 30 }] });
await history;
assert.deepEqual(seeks, [72, 0]);
console.log("  ok visual search");
