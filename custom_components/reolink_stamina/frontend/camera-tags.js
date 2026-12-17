import { el, icon } from "./dom.js";

// Blend swatches with the theme's foreground for visibility on light and dark surfaces.
const palette = {
  blue: "#2580ef", teal: "#00a6a6", green: "#41a447", amber: "#e8a20c",
  orange: "#eb6927", rose: "#e04479", purple: "#ac57da", indigo: "#7264e4",
};

export function cameraColor(name) {
  return Object.hasOwn(palette, name)
    ? `color-mix(in srgb, ${palette[name]} 78%, var(--rv-text))` : "";
}

export function parseTags(value) {
  const names = new Map();
  for (const part of value.split(",")) {
    const tag = part.trim().replace(/\s+/g, " ");
    if (tag && !names.has(tag.toLowerCase())) names.set(tag.toLowerCase(), tag);
  }
  return [...names.values()];
}

function available(store) {
  return store.usableDevices.flatMap((device) => device.cameras.filter((c) => c.can_playback)
    .map((c) => store.cameraKey(device.entry_id, c.channel)));
}

export function tagFilter(store) {
  const keys = available(store);
  const tags = parseTags(keys.flatMap((key) => store.cameraTags[key]?.tags || []).join(","));
  if (!tags.length) return null;
  const select = el("select", {
    class: "tag-filter", dataset: { key: "filter" }, "aria-label": "Select cameras by tag",
    onchange: () => store.selectCameraTag(select.value),
  }, el("option", { value: "", text: "All cameras" }));
  const selected = new Set(store.cameras.map((c) => store.cameraKey(c.entry_id, c.channel)));
  if (selected.size !== keys.length) {
    select.prepend(el("option", { disabled: true, selected: true, text: "Select by tag" }));
  }
  for (const tag of tags.sort((a, b) => a.localeCompare(b))) {
    const matching = keys.filter((key) => store.cameraTags[key]?.tags.some((t) => t.toLowerCase() === tag.toLowerCase()));
    const current = matching.length === selected.size && matching.every((key) => selected.has(key));
    select.append(el("option", { value: tag, text: `${tag} (${matching.length})`, selected: current && keys.length !== selected.size }));
  }
  return select;
}

export function cameraName(camera, settings) {
  const color = cameraColor(settings?.color);
  const tags = settings?.tags.join(", ");
  return el("span", { class: "camera-name" },
    el("span", { class: "truncate" }, color && el("span", { class: "color-dot", style: { background: color } }), camera.name),
    tags && el("small", { class: "truncate dim", text: tags, title: tags }));
}

export function cameraGear(toolbar, device, camera) {
  const store = toolbar._store;
  if (!store.canEditCameras) return null;
  const key = store.cameraKey(device.entry_id, camera.channel);
  const label = `Tags and color for ${camera.name} on ${device.name}`;
  return el("button", {
    class: "icon-btn camera-gear", title: label, "aria-label": label,
    dataset: { key: "edit:" + key },
    onclick: () => editCamera(toolbar, store, device.entry_id, camera, key),
  }, icon("mdi:cog-outline"));
}

function editCamera(toolbar, store, entry, camera, key) {
  const settings = store.cameraTags[key];
  const dialog = el("dialog", { class: "camera-editor", "aria-labelledby": "camera-title",
    onkeydown: (e) => e.stopPropagation(),
    oncancel: (e) => { if (save.disabled) e.preventDefault(); },
    onclose: () => {
      dialog.remove();
      [...toolbar._camsPop.querySelectorAll(".camera-gear")].find((node) => node.dataset.key === "edit:" + key)?.focus();
    },
  });
  const input = el("input", { id: "camera-tags", type: "text", autocomplete: "off",
    placeholder: "Outside, Driveway", maxlength: 408, value: settings?.tags.join(", ") || "" });
  const choices = el("div", { class: "tag-choices" });
  const presets = parseTags(["Outside", "Inside", "Driveway", "Front door", "Backyard",
    ...Object.values(store.cameraTags).flatMap((item) => item.tags)].join(","));
  const update = () => {
    const tags = parseTags(input.value);
    input.setCustomValidity(tags.length > 12 || tags.some((t) => t.length > 32) ? "Up to 12 tags, 32 characters each" : "");
    for (const chip of choices.children) {
      chip.setAttribute("aria-pressed", String(tags.some((t) => t.toLowerCase() === chip.textContent.toLowerCase())));
    }
  };
  for (const name of presets) {
    choices.append(el("button", { type: "button", text: name, onclick: () => {
      const tags = parseTags(input.value);
      const rest = tags.filter((t) => t.toLowerCase() !== name.toLowerCase());
      input.value = (rest.length === tags.length ? [...tags, name] : rest).join(", ");
      update();
    } }));
  }
  input.addEventListener("input", update);
  update();
  const colors = el("fieldset", {}, el("legend", { text: "Camera color" }));
  for (const name of ["", ...Object.keys(palette)]) {
    const label = name || "Default";
    colors.append(el("input", { type: "radio", name: "color", value: name, title: label,
      "aria-label": label, checked: (settings?.color || "") === name,
      style: { background: cameraColor(name) || "linear-gradient(135deg, transparent 46%, var(--rv-text-dim) 47% 53%, transparent 54%)" },
    }));
  }
  const save = el("button", { type: "submit", class: "btn btn--primary", text: "Save" });
  const error = el("div", { role: "alert" });
  const form = el("form", { onsubmit: async (e) => {
    e.preventDefault();
    if (save.disabled) return;
    for (const control of form.elements) control.disabled = true;
    try {
      await store.saveCamera(entry, camera.channel, parseTags(input.value), form.elements.color.value);
      dialog.close();
    } catch {
      error.textContent = "Could not save camera settings";
      for (const control of form.elements) control.disabled = false;
    }
  } },
    el("h2", { class: "h2", id: "camera-title", tabindex: "-1", autofocus: true, text: camera.name }),
    el("label", { for: "camera-tags", text: "Tags (comma separated)" }), input, choices, colors, error,
    el("div", { class: "row" },
      el("button", { type: "button", class: "btn btn--quiet", text: "Clear", onclick: () => {
        input.value = "";
        colors.querySelector("input").checked = true;
        update();
      } }),
      el("div", { class: "spacer" }),
      el("button", { type: "button", class: "btn btn--quiet", text: "Cancel", onclick: () => dialog.close() }), save));
  dialog.append(form);
  toolbar.shadowRoot.append(dialog);
  dialog.showModal();
  if (matchMedia("(pointer: fine)").matches) input.focus();
}

export const CAMERA_STYLES = /* css */ `
.anchor--cams .pop:not([hidden]) { display:flex; flex-direction:column; max-height:calc(100dvh - 235px); }
.anchor--cams .pop .cams { min-height:0; }
.anchor--cams .pop .tag-filter, .anchor--cams .pop .pop__foot { flex:none; }
@media (max-height:480px) {
  .anchor--cams .pop:not([hidden]) { position:fixed; top:8px; margin-top:0; max-height:calc(100dvh - 16px); }
  .anchor--cams .pop .cams { max-height: none; }
}
.camera-row { display:flex; align-items:center; gap:4px; }
.camera-row .cam { flex:1; min-width:0; }
.camera-name { min-width:0; display:grid; gap:2px; }
.camera-name small { font-size:.74rem; }
.color-dot { display:inline-block; width:9px; height:9px; border-radius:50%; margin-inline-end:7px; }
.camera-gear { flex:none; width:36px; height:36px; color:var(--rv-text-dim); }
.camera-gear .icon { --mdc-icon-size:18px; }
.camera-editor, .tag-filter, .camera-editor input[type=text] {
  background:var(--rv-surface); color:var(--rv-text); border:1px solid var(--rv-line);
  border-radius:var(--rv-radius-sm); padding:9px 10px; font:inherit;
}
.tag-filter { width:100%; margin-block-end:4px; font-size:.88rem; }
.camera-editor { width:min(380px,calc(100vw - 24px)); padding:18px; border-radius:var(--rv-radius);
  box-shadow:var(--rv-shadow-lifted); max-height:90dvh; overflow:auto; }
.camera-editor::backdrop { background:rgb(0 0 0 / .38); }
.camera-editor form { display:grid; grid-template-columns:minmax(0,1fr); gap:12px; }
.camera-editor h2 { overflow-wrap:anywhere; }
.camera-editor label,.camera-editor legend { font-size:.84rem; font-weight:600; }
.camera-editor fieldset { display:flex; gap:8px; flex-wrap:wrap; padding:0; margin:0; border:0; min-width:0; }
.camera-editor legend { margin-bottom:10px; padding:0; }
.camera-editor input[type=radio] { appearance:none; width:28px; height:28px; margin:0; cursor:pointer;
  border:1px solid var(--rv-line); border-radius:50%; }
.camera-editor input[type=radio]:checked { box-shadow:0 0 0 2px var(--rv-surface),0 0 0 4px var(--rv-text); }
.camera-editor input:focus-visible { outline:2px solid var(--rv-accent); outline-offset:4px; }
@media (pointer:coarse) {
  .camera-gear, .camera-editor .btn { min-width:44px; min-height:44px; }
  .camera-editor input[type=text] { font-size:16px; }
  .camera-editor fieldset { display:grid; grid-template-columns:repeat(5, 1fr); justify-items:center; gap:4px; }
  .camera-editor input[type=radio] { width:44px; height:44px; border:6px solid var(--rv-surface); }
  .camera-editor input[type=radio]:checked { box-shadow:inset 0 0 0 2px var(--rv-surface); outline:2px solid var(--rv-text); outline-offset:-4px; }
  .tag-choices button { min-height:36px; }
  .camera-editor .row { flex-wrap:wrap; gap:4px; }
}
.camera-editor [role=alert]:empty { display:none; }
.tag-choices { display:flex; gap:6px; flex-wrap:wrap; max-height:132px; overflow:auto; padding:3px; }
.tag-choices button { padding:6px 10px; border:1px solid var(--rv-line); border-radius:18px; font-size:.8rem; overflow-wrap:anywhere; }
.tag-choices button[aria-pressed=true] { border-color:var(--rv-accent); background:color-mix(in srgb,var(--rv-accent) 16%,var(--rv-surface)); }
`;
