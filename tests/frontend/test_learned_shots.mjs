// Snapshots for a learned pattern: which hours to ask for, and how a still is labelled.
import assert from "node:assert/strict";
import { StaminaApi } from "../../custom_components/reolink_stamina/frontend/api.js";
import { busiestBands, pad, shotTime } from "../../custom_components/reolink_stamina/frontend/learned-shots.js";

const clock = Array.from({ length: 24 }, (_, hour) => ({ hour, events: 0, weight: 0 }));
clock[3].events = 40;
clock[4].events = 2;
clock[18].events = 30;
clock[19].events = 25;
clock[22].events = 1;
clock[12].events = 5;
// The three busiest three-hour bands, in clock order.
assert.deepEqual(busiestBands(clock), [
  { start: 3, end: 6, events: 42 },
  { start: 12, end: 15, events: 5 },
  { start: 18, end: 21, events: 55 },
]);
assert.deepEqual(busiestBands([]), []);
assert.deepEqual(busiestBands(clock.map((hour) => ({ ...hour, events: 0 }))), []);
assert.equal(pad(24), "00");
assert.equal(pad(7), "07");

// Read as written: the local time Home Assistant sent, never re-zoned by the browser.
assert.match(shotTime("2026-12-12T03:14:05-07:00"), /12.*03:14$/);
assert.equal(shotTime("nonsense"), "");

const api = new StaminaApi({ callWS: (payload) => payload });
assert.deepEqual(await api.learnedExamples([{ entryId: "a", channel: 2 }], "vehicle", [[3, 6]]), {
  type: "reolink_stamina/learned_examples",
  targets: [{ entry_id: "a", channel: 2 }],
  kind: "vehicle",
  bands: [[3, 6]],
});
// A slow profile must not request stills using the next camera's targets.
globalThis.HTMLElement = class {};
globalThis.customElements = { get: () => true };
const { LearnedSheet } = await import("../../custom_components/reolink_stamina/frontend/views/learned.js");
let finish;
const pending = new Promise((resolve) => { finish = resolve; });
const rendered = [];
const sheet = {
  _built: true, _title: {}, _eyebrow: {}, _sub: {},
  _body: { replaceChildren() {} },
  _sheet: { open: true, showModal() {} },
  _api: { relevanceProfile: (target) => target === "first" ? pending : target },
  _render() { rendered.push(this._profile); },
};
const open = (targets) => LearnedSheet.prototype.open.call(sheet, { targets, examples: true });
const first = open("first");
await open("second");
finish("first");
await first;
assert.deepEqual(rendered, ["second"]);
assert.equal(sheet._profile, "second");
console.log("  ok learned snapshots");
