import assert from "node:assert/strict";
import { cameraColor, parseTags } from "../../custom_components/reolink_stamina/frontend/camera-tags.js";
import { StaminaStore } from "../../custom_components/reolink_stamina/frontend/store.js";
import { StaminaApi } from "../../custom_components/reolink_stamina/frontend/api.js";

assert.deepEqual(parseTags(" Outside, outside, Front   door, ,"), ["Outside", "Front door"]);
assert.equal(cameraColor("invalid"), "");
assert.equal(cameraColor("__proto__"), "");
assert.ok(cameraColor("rose").includes("var(--rv-text)"));
const api = new StaminaApi({ callWS: (msg) => msg });
assert.deepEqual(await api.saveCamera("a", 1, ["Outside"], "teal"), {
  type: "reolink_stamina/camera_tags", entry_id: "a", channel: 1, tags: ["Outside"], color: "teal",
});
const settings = {
  "a|0": { tags: ["Outside", "Driveway"], color: "rose" },
  "a|1": { tags: ["outside"], color: "" },
  "b|0": { tags: ["Inside"], color: "teal" },
};
const store = new StaminaStore({ saveCamera: async () => settings });
store._scheduleResubscribe = store._persist = () => {};
store.devices = ["a", "b"].map((entry_id) => ({
  entry_id, status: "ok", cameras: [{ channel: 0, can_playback: true }, { channel: 1, can_playback: false }],
}));
await store.saveCamera("a", 0, ["Outside", "Driveway"], "rose");
store.selectCameraTag("outside");
assert.deepEqual(store.cameras, [{ entry_id: "a", channel: 0 }]);
store.selectCameraTag("Inside");
assert.deepEqual(store.cameras, [{ entry_id: "b", channel: 0 }]);
store.selectCameraTag("");
assert.equal(store.cameras.length, 2);
store.api.saveCamera = async () => { throw new Error("offline"); };
await assert.rejects(store.saveCamera("a", 0, [], ""));
assert.equal(store.cameraTags, settings);
