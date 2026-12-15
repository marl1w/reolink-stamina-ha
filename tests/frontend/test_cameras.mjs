// Picking one camera, and getting every camera back, without a browser.
import assert from "node:assert/strict";
import { StaminaStore } from "../../custom_components/reolink_stamina/frontend/store.js";

const asked = [];
const closed = [];
const api = {
  subscribeEvents: (request, listener) => {
    const id = asked.push({ ...request, listener }) - 1;
    return Promise.resolve(() => closed.push(id));
  },
  subscribeCalendar: () => Promise.resolve(() => {}),
  relevance: () => Promise.resolve({}),
};
const camera = (entry_id, channel) => ({ entry_id, channel });
const event = (id) => ({ id, start: "2026-12-14T10:00:00Z", triggers: ["person"], playable: true });
const bucket = (entry_id, channel, id) => ({
  key: `${entry_id}|${channel}|day`, entry_id, channel, events: [event(id)],
});

const store = new StaminaStore(api);
store.devices = [
  { entry_id: "a", status: "ok", cameras: [{ channel: 0, can_playback: true }, { channel: 1, can_playback: false }] },
  { entry_id: "b", status: "ok", cameras: [{ channel: 0, can_playback: true }] },
];
store.cameras = [camera("a", 0), camera("b", 0)];
await store._resubscribe();
const stale = asked[0].listener;
stale({ type: "snapshot", buckets: [bucket("a", 0, "front"), bucket("b", 0, "yard")] });
store.selectEvent("front");
store.toggleCamera("a", 0); // leaves a debounced resubscribe pending
store.toggleCamera("a", 0);

store.selectOnlyCamera("b", 0);
assert.deepEqual(store.cameras, [camera("b", 0)]);
assert.deepEqual(asked.at(-1).targets, [camera("b", 0)]); // at once, not after the debounce
assert.deepEqual(store.events.map((row) => row.id), ["yard"]); // no stale rows meanwhile
assert.equal(store.selectedEventId, null); // the other camera's clip does not come back later
stale({ type: "patch", bucket: bucket("a", 0, "late") });
assert.deepEqual(store.events.map((row) => row.id), ["yard"]);
await new Promise((resolve) => setTimeout(resolve, 250));
assert.equal(asked.length, 2); // the pending one was dropped
assert.deepEqual(closed, [0]);

store.selectEvent("yard");
assert.equal(store.allCamerasSelected, false);
store.selectAllCameras();
assert.equal(store.allCamerasSelected, true);
assert.deepEqual(store.cameras, [camera("a", 0), camera("b", 0)]);
assert.deepEqual(asked.at(-1).targets, store.cameras);
assert.equal(store.selectedEventId, "yard"); // still in view, so it keeps playing
store.destroy();
console.log("  ok camera selection");

// A patch during the debounce must not restore the camera or date we just left.
store.reconnect();
const prior = asked.at(-1).listener;
store.toggleCamera("b", 0);
prior({ type: "patch", bucket: bucket("b", 0, "late") });
assert.deepEqual(store.events, []);
store.selectAllCameras();
const oldRange = asked.at(-1).listener;
store.setRangePreset("7d");
oldRange({ type: "patch", bucket: bucket("a", 0, "old") });
assert.deepEqual(store.events, []);
store.destroy();

// Closing while device discovery is pending must not leave a hidden subscription.
const pending = new StaminaStore({ ...api, devices: async () => ({ devices: store.devices }) });
const count = asked.length;
const init = pending.init();
pending.destroy();
await init;
assert.equal(asked.length, count);
pending.reconnect();
assert.equal(asked.length, count + 1);
pending.destroy();
