import { adoptStyles, el, icon } from "../dom.js";
import { SHARED } from "../theme.js";
import { triggerMeta } from "../format.js";
import { TIMELINE_WIDTH } from "../split.js";
import {
  LANE_DOT,
  ZOOM_MINUTES,
  cameraLanes,
  hitSeek,
  laneLayout,
  lanesWidth,
  layoutTags,
  readZoom,
  recordingAt,
  saveZoom,
  selectedCameraCount,
  timeAt,
  timelineClocks,
} from "../timeline.js";

const MINUTE = 60000;
const SVG = "http://www.w3.org/2000/svg";

const GUTTER = 6;
const BAR = 70;
const BAR_WIDTH = 12;
const ICONS = BAR + BAR_WIDTH + 4;
const CHIP = 22;
const CHIP_STEP = CHIP + 2;
/** One character of the 11px monospace the times are set in, rounded up. */
const CH = 6.6;
/** The 10px monospace of the clock labels and the needle beside the lanes. */
const LABEL_FONT = "10px ui-monospace,monospace";

/** The camera names stood on end above the lanes. */
const NAME_FONT = "600 11px system-ui,sans-serif";
/** The tallest the band of names gets; longer names end in an ellipsis. */
const NAMES_MAX = 84;
/** On a phone's full-screen timeline: a point larger, and the room to show more of each. */
const NAME_FONT_PHONE = "600 12px system-ui,sans-serif";
const NAMES_MAX_PHONE = 112;
/** A lane at least this wide sets its camera's name across, ending in an ellipsis if it must. */
const NAME_FLAT = 64;
/** The least a fingertip should have to aim at, in either direction (Apple's 44pt). */
const TOUCH = 44;
/** How far apart two fingers move, as a ratio, for one step of zoom. */
const PINCH_STEP = 1.45;

let measure;
/** How wide `text` is set in `font`, in pixels. */
function textWidth(text, font = LABEL_FONT) {
  measure ??= document.createElement("canvas").getContext?.("2d") || false;
  if (!measure) return text.length * (font === LABEL_FONT ? 6.2 : 6.4);
  measure.font = font;
  return measure.measureText(text).width;
}

/**
 * The strips the lanes keep clear on the left: the widest clock label, and that or the
 * needle's stamp with its seconds, whichever is wider. Measured from the locale's own
 * strings, since a 12-hour clock with seconds is twice the width of a 24-hour one.
 */
function labelStrips(clocks) {
  const widest = (format) => Math.max(...[0, 10, 12, 22].map((hour) =>
    textWidth(format.format(new Date(2026, 0, 28, hour, 58, 58)))));
  const clock = GUTTER + widest(clocks.clock) + 8 + 4;
  const needle = widest(clocks.seconds) + 6 + 4;
  return { clock: Math.ceil(clock), full: Math.ceil(Math.max(clock, needle)) };
}

const styles = `
:host { display:flex; flex-direction:column; min-height:0; min-width:0;
  background:var(--rv-surface); container-type:inline-size; }
:host([hidden]) { display:none; }
:host { --selection:color-mix(in srgb,#9561ff 74%,var(--rv-text)); }
/* Which lane is which: each camera's name on end above its lane, outside the moving ruler. */
.names { position:relative; flex:none; overflow:hidden; border-bottom:1px solid var(--rv-line); }
.names[hidden] { display:none; }
.name { position:absolute; top:0; bottom:0; box-sizing:border-box; display:flex; flex-direction:column;
  align-items:center; justify-content:flex-end; gap:3px; padding:4px 0 3px;
  color:var(--rv-text-dim); font:${NAME_FONT}; cursor:default; }
.name span { writing-mode:vertical-rl; transform:rotate(180deg); white-space:nowrap; overflow:hidden;
  text-overflow:ellipsis; max-height:100%; min-height:0; line-height:1; }
.name::after { content:""; flex:none; width:var(--thickness); height:4px; border-radius:2px;
  background:color-mix(in srgb,var(--rv-accent) 42%,var(--rv-surface)); }
.name.hovered { color:var(--rv-text); background:color-mix(in srgb,var(--rv-accent) 10%,transparent); }
.name.hovered::after { background:var(--rv-accent); }
.name.selected { color:var(--selection); background:color-mix(in srgb,var(--selection) 16%,transparent); }
.name.selected::after { background:var(--selection); }
.names.has-hover .name:not(.hovered,.selected) { opacity:.45; }
header { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:center;
  padding:2px 2px 0 ${GUTTER}px; border-bottom:1px solid var(--rv-line); }
.cameras { min-width:0; font-weight:600; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
header .icon-btn { width:30px; height:30px; --mdc-icon-size:20px; }
.tools { grid-column:1 / -1; display:flex; align-items:center; gap:0; padding-bottom:2px; }
.day { flex:1; min-width:0; font-size:12px; color:var(--rv-text-dim); white-space:nowrap;
  overflow:hidden; text-overflow:ellipsis; }
/* Go to a moment: a date and a time, filled in with wherever the needle is. */
.goto { grid-column:1 / -1; display:flex; flex-wrap:wrap; align-items:center; gap:4px; padding:4px 0 6px; }
.goto[hidden] { display:none; }
.goto input { min-width:0; flex:1 1 7.5em; box-sizing:border-box; height:30px; padding:0 6px;
  font:12px ui-monospace,monospace; color:var(--rv-text); background:var(--rv-surface-sunken);
  border:1px solid var(--rv-line); border-radius:var(--rv-radius-sm); color-scheme:light dark; }
.goto input:focus-visible { outline:2px solid var(--rv-accent); outline-offset:1px; }
.goto .btn { padding:5px 12px; font-size:12px; }
.goto .note { flex-basis:100%; font-size:11px; color:var(--rv-text-dim); }
.goto .note:empty { display:none; }
.scale { font:11px ui-monospace,monospace; color:var(--rv-text-dim); min-width:4ch; text-align:center; }
.track { flex:1; min-height:0; position:relative; overflow:clip; touch-action:none;
  cursor:grab; user-select:none; font:11px ui-monospace,monospace; }
.ruler { position:absolute; inset:0; z-index:1; }
.track:active { cursor:grabbing; }
/* On a lane the notch marks the moment, so the hand gets out of its way until a press. */
.track.notching:not(:active) { cursor:none; }
.hover-notch { position:absolute; top:-1px; left:0; z-index:3; height:0; pointer-events:none;
  border-top:2px solid var(--rv-accent); box-shadow:0 0 0 1px var(--rv-surface); }
.hover-notch[hidden] { display:none; }
.hover-notch::before, .hover-notch::after { content:""; position:absolute; top:-5px;
  border:4px solid transparent; }
.hover-notch::before { left:-8px; border-left-color:var(--rv-accent); }
.hover-notch::after { right:-8px; border-right-color:var(--rv-accent); }
.tick,.segment,.needle,.tag,.pop,.leaders { position:absolute; }
.tick { left:0; right:0; border-top:1px solid var(--rv-line); }
.tick::before { content:""; position:absolute; width:4px; top:0; height:120px;
  background:repeating-linear-gradient(to bottom,var(--rv-text-dim) 0 1px,transparent 1px 10px); opacity:.5; }
.tick span { position:absolute; top:-7px; left:${GUTTER}px; background:var(--rv-surface); color:var(--rv-text-dim); }
.segment { left:${BAR}px; width:${BAR_WIDTH}px; border-radius:3px;
  background:color-mix(in srgb,var(--rv-accent) 42%,var(--rv-surface)); }
.rail { position:absolute; top:-50%; height:200%; }
.rail::before { content:""; position:absolute; top:0; bottom:0; left:50%; width:1px;
  transform:translateX(-50%); background:color-mix(in srgb,var(--rv-text) 25%,transparent); }
.rail.hovered { background:color-mix(in srgb,var(--rv-accent) 10%,transparent); }
.rail.hovered::before { background:var(--rv-accent); }
.rail.hovered .segment:not(.active) { background:var(--rv-accent); }
.ruler.has-hover .rail:not(.hovered,.selected) { opacity:.45; }
.ruler.moving { pointer-events:none; will-change:transform; }
.preview-dots { position:absolute; top:-2px; left:-2px; width:4px; height:4px;
  border-radius:50%; pointer-events:none; }
.rail.selected { background:color-mix(in srgb,var(--selection) 16%,transparent); }
.rail.selected::before { width:2px; background:var(--selection); }
.rail .segment.active { background:var(--selection); box-shadow:0 0 0 1px var(--rv-surface); }
.multi .rail .segment.active { transform:scaleX(1.5); }
.ruler.multi .tick { pointer-events:none; }
.ruler.multi .tick::before { display:none; }
.ruler.multi .tick span { z-index:4; padding:2px 4px; font-size:10px; border-radius:4px;
  background:var(--rv-surface); color:var(--rv-text); box-shadow:0 0 0 1px var(--rv-line); }
.camera-tip { position:absolute; top:0; left:0; z-index:3; pointer-events:none; width:max-content;
  max-width:calc(100% - 10px); box-sizing:border-box; overflow-wrap:anywhere;
  padding:4px 7px; border-radius:var(--rv-radius-sm); border:1px solid var(--rv-line);
  background:var(--rv-surface-raised); color:var(--rv-text); box-shadow:var(--rv-shadow);
  font:600 12px system-ui,sans-serif; }
.camera-tip time { display:block; font:11px ui-monospace,monospace; white-space:nowrap; }
.leaders { inset:0; width:100%; height:100%; pointer-events:none; overflow:visible; }
.leaders line { stroke:var(--tone); stroke-width:1.5; stroke-linecap:round; }
.leaders .notch { stroke-width:1; opacity:.9; }
.leaders .approx { stroke-dasharray:2 2; }
.tag { left:${ICONS}px; z-index:2; display:flex; align-items:center; gap:2px; height:${CHIP}px;
  padding:0; color:inherit; background:none; border:0; border-radius:var(--rv-radius-pill); cursor:pointer; }
.tag .chip { position:relative; width:${CHIP}px; height:${CHIP}px; padding:0; justify-content:center;
  font-size:10px; background:color-mix(in srgb,var(--chip-tone) 16%,var(--rv-surface)); }
.tag .icon { --mdc-icon-size:15px; width:15px; height:15px; }
.tag.active .chip { box-shadow:inset 0 0 0 1.5px currentColor; }
.tag.approx .chip { outline:1px dashed currentColor; outline-offset:-1px; }
.tag .count { position:absolute; top:-5px; right:-5px; min-width:13px; height:13px; padding:0 3px;
  box-sizing:border-box; border-radius:7px; font:600 9px/13px system-ui,sans-serif; text-align:center;
  color:var(--rv-surface); background:color-mix(in srgb,var(--chip-tone) 82%,var(--rv-text)); }
.tag time { margin-left:2px; padding:0 1px; background:var(--rv-surface); color:var(--rv-text); white-space:nowrap; }
.tag.lane { justify-content:center; transform:translateX(-50%); }
.tag.lane .chip { flex:none; pointer-events:none; transform:scale(var(--fit)); transition:transform 120ms ease; }
.tag.lane:is(:hover,:focus-visible,[aria-expanded="true"]) { z-index:3; }
.tag.lane:not(.dot):is(:hover,:focus-visible,[aria-expanded="true"]) .chip { transform:scale(1.15); }
.tag.dot:is(:hover,:focus-visible) .chip { transform:scale(2.5); }
.tag.dot { height:12px; margin-top:5px; }
.tag.dot .chip { width:var(--thickness); height:var(--thickness); background:currentColor; border:none;
  box-shadow:0 0 0 1px var(--rv-surface); outline:none; transform:none; }
.tag.lane.active .chip { outline:2px solid var(--selection); outline-offset:1px; }
@media (prefers-reduced-motion: reduce) { .tag.lane .chip { transition:none; } }
.tag:hover .chip, .tag[aria-expanded="true"] .chip { box-shadow:inset 0 0 0 1.5px currentColor; }
.needle { top:50%; left:0; right:0; z-index:2; border-top:1px solid #dc3131; pointer-events:none; }
.needle span { position:absolute; white-space:nowrap; transform:translateY(-50%); padding:2px 3px; background:#c62828;
  color:white; border-radius:4px; text-align:center; font-size:10px; }
.needle span[data-gap]::after { content:"Gap"; display:block; }
.pop { z-index:3; left:4px; right:4px; max-width:240px; box-sizing:border-box; padding:4px;
  overflow-y:auto; overscroll-behavior:contain; touch-action:pan-y;
  background:var(--rv-surface-raised); border:1px solid var(--rv-line); border-radius:var(--rv-radius-sm);
  box-shadow:var(--rv-shadow); cursor:default; font:12px system-ui,sans-serif; }
.pop[hidden] { display:none; }
.pop strong { display:block; padding:2px 4px; overflow-wrap:anywhere; }
.hit { display:grid; grid-template-columns:18px minmax(0,1fr); align-items:center; gap:1px 6px;
  width:100%; min-height:28px; padding:4px; color:inherit; background:none; border:0;
  border-radius:6px; font:inherit; text-align:left; cursor:pointer; }
.hit:hover, .hit:focus-visible { background:color-mix(in srgb,currentColor 8%,transparent); }
.hit .chip { width:18px; height:18px; padding:0; display:grid; place-items:center; }
.hit .icon, .tag .icon { display:grid; place-items:center; line-height:0; }
.hit .icon { --mdc-icon-size:14px; width:14px; height:14px; }
.hit .title { line-height:18px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.hit time { grid-column:2; font:11px ui-monospace,monospace; }
.hit small { grid-column:2; font-size:10px; color:var(--rv-text-dim); }
.hit.approx time { color:var(--rv-text-dim); }
@media (pointer: coarse) { .hit { min-height:34px; } }
/* Phone. Touch-sized controls, and the readout that follows a finger dragging the ruler. */
:host([phone]) header .icon-btn { width:${TOUCH}px; height:${TOUCH}px; --mdc-icon-size:22px; }
:host([phone]) footer button { min-height:${TOUCH}px; padding:0 10px; font-size:13px; }
:host([phone]) .name { font:${NAME_FONT_PHONE}; }
.names.flat .name { justify-content:flex-end; }
.names.flat .name span { writing-mode:horizontal-tb; transform:none; max-width:100%; max-height:none; }
.scrub { position:absolute; top:8px; left:50%; z-index:4; transform:translateX(-50%); max-width:calc(100% - 16px);
  box-sizing:border-box; padding:6px 12px; border-radius:var(--rv-radius-pill); pointer-events:none;
  background:#c62828; color:white; font:600 14px system-ui,sans-serif; white-space:nowrap;
  overflow:hidden; text-overflow:ellipsis; box-shadow:var(--rv-shadow); }
.scrub[hidden] { display:none; }
.scrub time { font:600 14px ui-monospace,monospace; }
/* A phone held sideways has about 220px under the toolbar, so the footer's buttons join the
   header's row and the ruler keeps the rest. */
@media (orientation: landscape) {
  :host([full]:not([hidden])) { display:grid; grid-template-columns:minmax(0,1fr) auto;
    grid-template-rows:auto auto minmax(0,1fr); }
  :host([full]) header { grid-area:1 / 1; }
  :host([full]) footer { grid-area:1 / 2; border-top:none; border-bottom:1px solid var(--rv-line); gap:4px; }
  :host([full]) .names { grid-area:2 / 1 / 3 / 3; }
  :host([full]) .track { grid-area:3 / 1 / 4 / 3; }
}
/* The full-screen timeline's popover: a sheet across the ruler, at whichever end the tapped
   marker is not, so the marker stays in view and tapping it again still plays. */
.pop.sheet { left:6px; right:6px; max-width:none; padding:6px; border-radius:14px; font-size:14px; }
.pop.sheet .hit { min-height:${TOUCH}px; grid-template-columns:22px minmax(0,1fr); }
.pop.sheet .hit .chip { width:22px; height:22px; }
.pop.sheet .hit time { font-size:12px; }
.pop.sheet strong { padding:6px 8px 4px; font-size:13px; }
footer { display:flex; justify-content:space-between; align-items:center; padding:0 2px;
  border-top:1px solid var(--rv-line); font-size:12px; }
footer button { color:var(--rv-accent); padding:8px 4px; white-space:nowrap; }
/* Wide enough for one row: the bottom sheet on a phone held upright. */
@container (min-width: 320px) {
  header { display:flex; gap:4px; padding-bottom:2px; }
  header .cameras { flex:0 1 auto; max-width:50%; }
  .tools { flex:1; order:1; padding:0; }
  .day { text-align:right; padding-right:4px; }
  header .close { order:2; }
  header { flex-wrap:wrap; }
  .goto { order:3; flex-basis:100%; }
}
`;

class RecordingTimeline extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    adoptStyles(this.shadowRoot, SHARED + styles);
    this._zoom = readZoom();
    this._rows = [];
    this._lanes = [];
    this._camera = el("span", { class: "cameras" });
    const zoom = (delta, title, name) => el("button", {
      class: "icon-btn zoom", title, "aria-label": title,
      onclick: () => this._changeZoom(delta),
    }, icon(name));
    this._in = zoom(-1, "Zoom in", "mdi:magnify-plus-outline");
    this._out = zoom(1, "Zoom out", "mdi:magnify-minus-outline");
    this._layer = el("div", { class: "ruler" });
    this._names = el("div", {
      class: "names", hidden: true, "aria-hidden": "true",
      onpointerover: (e) => {
        const key = e.target.closest?.(".name")?.dataset.key;
        this._highlight(this._lanes.find((lane) => lane.key === key)?.rail || null);
      },
      onpointerleave: () => this._highlight(null),
    });
    this._nameKey = "";
    this._nameNodes = new Map();
    this._stamp = el("span");
    this._tipName = el("div");
    this._tipTime = el("time");
    this._tip = el("div", { class: "camera-tip", role: "tooltip", hidden: true }, this._tipName, this._tipTime);
    // Where on the hovered lane the tooltip's time is: the pointer itself stands aside.
    this._notch = el("div", { class: "hover-notch", hidden: true, "aria-hidden": "true" });
    this._scrubName = el("span");
    this._scrubTime = el("time");
    this._scrub = el("div", { class: "scrub", hidden: true, "aria-hidden": "true" }, this._scrubName, this._scrubTime);
    /** Touches on the ruler, by pointer id, for the pinch. */
    this._touches = new Map();
    this._tags = new Map();
    this._pop = el("div", { class: "pop", role: "group", "aria-label": "Detection times", hidden: true,
      onfocusout: (e) => this._blurred(e) });
    this._track = el("div", {
      class: "track", tabindex: "0", role: "slider", "aria-orientation": "vertical",
      "aria-label": "Recording time",
      onpointerdown: (e) => this._down(e),
      onpointerover: (e) => this._hover(e),
      onpointerleave: () => {
        this._cancelHover();
        this._highlight(null);
        if (!this._pinned) this._closeSoon();
      },
      onpointermove: (e) => this._move(e),
      onpointerup: (e) => this._up(e),
      onpointercancel: (e) => this._cancelPointer(e),
      onkeydown: (e) => this._key(e),
    }, this._layer, el("div", { class: "needle" }, this._stamp), this._notch, this._tip, this._scrub, this._pop);
    this._track.addEventListener("wheel", (e) => {
      // The popover scrolls its own list; the ruler stays where it is.
      if (e.target.closest?.(".pop")) return;
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) return this._changeZoom(Math.sign(e.deltaY));
      if (!this._moving) this._startMotion();
      this._browse(this._center - e.deltaY * (e.deltaMode ? 16 : 1) * this._scale);
    }, { passive: false });
    this._day = el("span", { class: "day" });
    this._gotoDate = el("input", { type: "date", "aria-label": "Date", required: true });
    this._gotoTime = el("input", { type: "time", step: "1", "aria-label": "Time", required: true });
    this._gotoNote = el("span", { class: "note", role: "status" });
    this._goto = el("form", {
      class: "goto", hidden: true, "aria-label": "Go to a time",
      onsubmit: (e) => {
        e.preventDefault();
        this._goTo();
      },
      onkeydown: (e) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        this._toggleGoto(false);
      },
    }, this._gotoDate, this._gotoTime,
      el("button", { type: "submit", class: "btn btn--primary", text: "Go" }),
      this._gotoNote);
    this._gotoButton = el("button", {
      class: "icon-btn goto-open", title: "Go to a time", "aria-label": "Go to a time", "aria-expanded": "false",
      onclick: () => this._toggleGoto(this._goto.hidden),
    }, icon("mdi:calendar-clock"));
    this._scaleLabel = el("span", { class: "scale" });
    const close = el("button", {
      class: "icon-btn close", title: "Close timeline", "aria-label": "Close timeline",
      onclick: () => this.dispatchEvent(new CustomEvent("timeline-close")),
    }, icon("mdi:close"));
    this._now = el("button", { text: "Now playing", onclick: () => this._follow() });
    this._latest = el("button", { text: "Latest", onclick: () => this._select(this._rows[0].row, 0) });
    // A phone's way back to the top after scrolling into last week: look, without playing.
    this._jump = el("button", { text: "Jump to now", hidden: true, onclick: () => this._jumpNow() });
    this.shadowRoot.append(
      el("header", {}, this._camera, close,
        el("div", { class: "tools" }, this._day, this._gotoButton, this._out, this._scaleLabel, this._in),
        this._goto),
      this._names,
      this._track,
      el("footer", {}, this._now, this._jump, this._latest),
    );
    this._resize = new ResizeObserver(() => this._draw());
    this._escape = (e) => {
      if (e.key !== "Escape" || !this._popKey) return;
      e.preventDefault();
      e.stopPropagation();
      const tag = this._tags.get(this._popKey)?.node;
      const inside = this._pop.contains(this.shadowRoot.activeElement);
      this._dismiss();
      if (inside) this._quietly(() => tag?.focus());
    };
    // Open by hover or by a tap, it closes on a press anywhere else on the page.
    this._outside = (e) => {
      const path = e.composedPath();
      if (path.includes(this._pop) || path.some((node) => node.classList?.contains("tag"))) return;
      this._dismiss();
    };
  }

  connectedCallback() { this._resize.observe(this._track); }
  disconnectedCallback() {
    this._resize.disconnect();
    this._cancel();
    this._closePop();
  }

  _useLocale(locale) {
    if (this._clocks && this._locale === locale) return;
    this._locale = locale;
    this._clocks = timelineClocks(locale);
    this._strips = null;
    this._closePop();
  }

  get _labelStrips() {
    return (this._strips ??= labelStrips(this._clocks));
  }

  /**
   * The docked width that fits every selected camera with its full icon and leaves the clock
   * labels clear, for before the user has dragged the column to a width of their own.
   */
  fitWidth(store, locale) {
    const count = store ? selectedCameraCount(store) : 0;
    if (count < 2) return TIMELINE_WIDTH;
    this._useLocale(locale);
    // The docked column draws a 1px border beside its track.
    return lanesWidth(count, this._labelStrips.full) + 1;
  }

  /** The recording the ruler is drawn around, whether or not it is playing. */
  get row() {
    return this._selected;
  }

  /** `row` places the ruler; `playingId` is the selection, which may be nothing at all. */
  update(store, row, playingId, locale, pending) {
    this._useLocale(locale);
    if (!row) {
      this._setTip(true);
      this._cancel();
      this._selected = null;
      this._playingId = null;
      this._rows = [];
      this._lanesMemo = null;
      this._lanes = [];
      this._lane = this._current = null;
      this._closePop();
      this._tags.clear();
      this._camera.replaceChildren();
      this._camera.title = "";
      this._stamp.removeAttribute("data-gap");
      this._layer.replaceChildren();
      this._placeNames(null);
      this._stamp.textContent = this._day.textContent = "";
      this._track.inert = true;
      this._now.disabled = this._latest.disabled = this._in.disabled = this._out.disabled = true;
      return;
    }
    // Grouping, sorting and merging every row per camera is the costly part of an update;
    // it only changes with the rows themselves or which cameras are shown.
    const shown = store.usableDevices.flatMap((device) => device.cameras
      .filter((camera) => store.isCameraSelected(device.entry_id, camera.channel))
      .map((camera) => store.cameraKey(device.entry_id, camera.channel) + "=" + camera.name)).join("|");
    const memo = this._lanesMemo;
    if (memo?.events !== store.events || memo.shown !== shown || memo.all !== store.allRecordings) {
      this._lanesMemo = { events: store.events, shown, all: store.allRecordings, lanes: cameraLanes(store) };
    }
    this._lanes = this._lanesMemo.lanes;
    const key = store.cameraKey(row.entry_id, row.channel);
    this._current = this._lanes.find((lane) => lane.key === key);
    // The selected recorder may have gone offline while its cached rows are still
    // in the list. Keep the other cameras usable without starting another stream.
    if (!this._current?.rows.length) {
      this._current = this._lanes.find((lane) => lane.rows.length);
      if (!this._current) return this.update(store, null, null, locale);
      row = this._current.rows[0].row;
    }
    this._rows = this._current.rows;
    // Ignore a malformed or zero-length cached row, just as cameraTrack does.
    if (!(Date.parse(row.end) > Date.parse(row.start))) row = this._rows[0].row;
    this._continuous = store.allRecordings;
    this._camera.textContent = this._lanes.length > 1 ? `${this._lanes.length} cameras` : row.camera;
    this._camera.title = this._lanes.map((lane) => lane.name).join(", ");
    this._track.inert = !this._rows.length;
    this._first = Math.min(...this._lanes.map((lane) => lane.rows.at(-1)?.start ?? Infinity));
    this._last = Math.max(...this._lanes.map((lane) => lane.blocks.reduce((end, b) => Math.max(end, b.end), -Infinity)));
    this._lane = this._lanes.find((lane) => lane.key === this._lane?.key) || this._current;
    const seek = pending?.id === row.id ? pending.seek : null;
    if (this._selected?.id !== row.id || seek != null) {
      this._cancel();
      this._lane = this._current;
      this._center = this._playing = Date.parse(row.start) + (seek ?? 0) * 1000;
    }
    this._selected = row;
    this._playingId = playingId;
    if (playingId) this._recent = playingId;
    // Highlighted lane and recording: the one playing, or on a phone, the one just closed.
    this._marked = playingId ?? (this._phone && this._recent === row.id ? row.id : null);
    this._now.disabled = playingId !== row.id;
    this._latest.disabled = !this._rows.length;
    this._draw();
  }

  /**
   * On a phone: touch-sized controls, pinch to zoom, the scrub readout, and the last recording
   * played stays marked after the player closes so the way back is obvious.
   */
  set phone(phone) {
    if (this._phone === phone) return;
    this._phone = phone;
    this.toggleAttribute("phone", phone);
    this._jump.hidden = !phone;
  }

  /** On a phone with nothing playing: the timeline is the whole view, lanes as wide as it is. */
  set full(full) {
    if (this._full === full) return;
    this._full = full;
    this.toggleAttribute("full", full);
    this._closePop();
  }

  /** The instant under the needle, or NaN while nothing is drawn. */
  get centerTime() {
    return this._selected ? this._center : NaN;
  }

  /** The camera of the lane last pressed or playing, as `{entry_id, channel}`. */
  laneAt() {
    const row = (this._lane || this._current)?.rows[0]?.row;
    return row ? { entry_id: row.entry_id, channel: row.channel } : null;
  }

  /** Forget where the ruler was, so the next update scrolls to the row it is given. */
  reveal() {
    this._cancel();
    this._selected = null;
  }

  position(id, seconds) {
    if (id !== this._selected?.id || !Number.isFinite(seconds)) return;
    const start = Date.parse(this._selected.start);
    const end = Date.parse(this._selected.end);
    this._playing = start + Math.floor(seconds) * 1000;
    if (!this._browsing && this._selected.all_recordings && this._playing >= end) {
      const next = recordingAt(this._rows, end);
      if (next && next.start > start) {
        this._select(next.row, Math.floor((end - next.start) / 1000));
        return;
      }
    }
    if (!this._browsing && this._center !== this._playing) this._follow();
  }

  get _scale() { return ZOOM_MINUTES[this._zoom] * MINUTE / 120; }

  _changeZoom(delta) {
    this._zoom = Math.max(0, Math.min(ZOOM_MINUTES.length - 1, this._zoom + delta));
    saveZoom(this._zoom);
    this._draw();
  }

  _cancel() {
    clearTimeout(this._timer);
    this._scrub.hidden = true;
    this._endMotion();
    cancelAnimationFrame(this._frame);
    this._frame = null;
    this._drag = null;
    this._browsing = false;
  }

  _follow() {
    this._cancel();
    this._lane = this._current;
    this._center = this._playing;
    this._slide();
  }

  _down(e) {
    this._pointer = e.pointerType;
    if (this._phone && e.pointerType === "touch" && !e.target.closest(".pop")) {
      // The first finger of a gesture starts the count again, whatever an earlier one lost.
      if (e.isPrimary) this._touches.clear();
      this._touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this._touches.size === 2) return this._startPinch(e);
      if (this._pinch) return;
    }
    if (!e.target.closest(".tag, .pop")) this._dismiss();
    // A phone's lanes are mostly markers, so a finger that lands on one and moves is still
    // scrubbing. Left uncaptured until it moves, so a tap stays the marker's own click.
    const onTag = this._phone && e.pointerType === "touch" && Boolean(e.target.closest(".tag"));
    if (e.button !== 0 || !e.isPrimary || (!onTag && e.target.closest("button, .pop"))) return;
    this._cancel();
    this._browsing = true;
    const x = e.clientX - this._track.getBoundingClientRect().left;
    this._lane = this._lanes.find((lane) => Math.abs(lane.x - x) <= this._pitch / 2) || this._current;
    if (!onTag) this._track.setPointerCapture(e.pointerId);
    this._drag = { id: e.pointerId, y: e.clientY, center: this._center, tag: onTag };
  }

  _move(e) {
    if (!this._drag && e.pointerType === "mouse") {
      this._hover(e);
      return;
    }
    if (this._pinch) return this._pinchMove(e);
    if (this._drag?.id !== e.pointerId) return;
    const dy = e.clientY - this._drag.y;
    if (!this._drag.moved && Math.abs(dy) < 4) return;
    if (!this._drag.moved) {
      if (this._drag.tag) this._track.setPointerCapture(e.pointerId);
      this._startMotion();
      // Dragging is scrubbing: say which camera and what time the finger will land on.
      if (this._phone) {
        this._scrubName.textContent = this._lanes.length > 1 ? this._lane.name + " · " : "";
        this._scrub.hidden = false;
      }
    }
    this._drag.moved = true;
    this._center = this._clamp(this._drag.center + dy * this._scale);
    this._queueSlide();
  }

  _startMotion() {
    this._dismiss();
    this._moving = true;
    this._layer.classList.add("moving");
  }

  _endMotion() {
    this._moving = false;
    this._layer.classList.remove("moving");
  }

  _queueSlide() {
    this._frame ??= requestAnimationFrame(() => {
      this._frame = null;
      this._slide();
    });
  }

  _up(e) {
    this._touches.delete(e.pointerId);
    if (this._pinch) {
      if (!this._touches.size) this._endPinch();
      return;
    }
    if (this._drag?.id !== e.pointerId) return;
    this._scrub.hidden = true;
    if (!this._drag.moved && this._drag.tag) {
      // A tap on a marker: its click opens or plays it.
      this._drag = null;
      this._browsing = false;
      return;
    }
    if (!this._drag.moved && Math.abs(e.clientY - this._drag.y) < 4) {
      // A finger is wider than a marker: a tap that lands near one opens it rather than
      // playing whatever is under the finger.
      const near = this._phone && this._nearestTag(e.clientX, e.clientY);
      if (near) {
        this._drag = null;
        this._browsing = false;
        this._showPop(near, true);
        return;
      }
      const box = this._track.getBoundingClientRect();
      this._pan(timeAt(this._drag.center, e.clientY - box.top - box.height / 2, this._scale));
    } else {
      this._move(e);
      cancelAnimationFrame(this._frame);
      this._frame = null;
      this._slide();
    }
    this._drag = null;
    this._commit();
  }

  _cancelPointer(e) {
    this._touches.delete(e.pointerId);
    if (this._pinch) {
      if (!this._touches.size) this._endPinch();
      return;
    }
    this._follow();
  }

  /**
   * Two fingers on the ruler zoom it, a step at a time through the same scales the buttons
   * use, about the time at the needle. Whatever the first finger had started to drag is put
   * back, so a pinch never scrubs or plays anything.
   */
  _startPinch(e) {
    this._track.setPointerCapture(e.pointerId);
    const center = this._drag?.center;
    this._cancel();
    this._scrub.hidden = true;
    if (center != null) this._center = center;
    this._dismiss();
    const [a, b] = [...this._touches.values()];
    this._pinch = { distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)), zoom: this._zoom };
    this._draw();
  }

  _pinchMove(e) {
    if (!this._touches.has(e.pointerId)) return;
    this._touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (this._touches.size < 2) return;
    const [a, b] = [...this._touches.values()];
    const steps = Math.round(Math.log(Math.hypot(a.x - b.x, a.y - b.y) / this._pinch.distance) / Math.log(PINCH_STEP));
    // Fingers apart is closer in, which is the lower index: fewer minutes between labels.
    const zoom = Math.max(0, Math.min(ZOOM_MINUTES.length - 1, this._pinch.zoom - steps));
    if (zoom === this._zoom) return;
    this._zoom = zoom;
    this._draw();
  }

  _endPinch() {
    this._pinch = null;
    saveZoom(this._zoom);
  }

  /** The marker within a fingertip of a tap: in the lane under it, and half a target either way. */
  _nearestTag(clientX, clientY) {
    const box = this._track.getBoundingClientRect();
    const x = clientX - box.left;
    const y = clientY - box.top;
    const multi = this._lanes.length > 1;
    if (multi ? !this._lanes.some((lane) => Math.abs(lane.x - x) <= this._pitch / 2) : x < BAR - 8) return null;
    const delta = (this._center - this._origin) / this._scale;
    let best = null;
    let distance = TOUCH / 2;
    for (const [key, { tag }] of this._tags) {
      if (multi && Math.abs(tag.x - x) > Math.max(this._pitch, CHIP) / 2) continue;
      const away = Math.abs(tag.top + delta + CHIP / 2 - y);
      if (away <= distance) {
        best = key;
        distance = away;
      }
    }
    return best;
  }

  /** Bring the newest footage into view near the top of the ruler, without playing it. */
  _toggleGoto(open) {
    this._goto.hidden = !open;
    this._gotoButton.setAttribute("aria-expanded", String(open));
    this._gotoNote.textContent = "";
    if (!open) return this._quietly(() => this._gotoButton.focus());
    const at = new Date(Number.isFinite(this._center) ? this._center : Date.now());
    const pad = (n) => String(n).padStart(2, "0");
    this._gotoDate.value = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
    this._gotoTime.value = `${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
    const today = new Date();
    this._gotoDate.max = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
    this._gotoTime.focus();
    this._gotoTime.select?.();
  }

  /**
   * Use the visible recording when possible. A gap between detections may still
   * have continuous footage, so let the store look up the underlying recording.
   */
  _goTo() {
    const [year, month, day] = this._gotoDate.value.split("-").map(Number);
    const [hours, minutes, seconds = 0] = this._gotoTime.value.split(":").map(Number);
    const time = new Date(year, month - 1, day, hours, minutes, seconds).getTime();
    if (!Number.isFinite(time)) return;
    if (time > Date.now()) {
      this._gotoNote.textContent = "That is in the future.";
      return;
    }
    this._toggleGoto(false);
    const lane = this._lane || this._current;
    const camera = lane ?? this._selected;
    if (!camera) return;
    if (lane && time >= this._first && time < this._last) {
      this._cancel();
      this._dismiss();
      this._lane = lane;
      this._browsing = true;
      this._pan(time);
      const hit = recordingAt(lane.rows, time);
      if (hit) {
        this._select(hit.row, Math.floor((time - hit.start) / 1000));
        return;
      }
    }
    this.dispatchEvent(new CustomEvent("timeline-goto", {
      detail: { entry_id: camera.entry_id, channel: camera.channel, time, exact: true },
    }));
  }

  _jumpNow() {
    this._cancel();
    this._dismiss();
    this._lane = this._current;
    this._pan(this._last - this._track.clientHeight * 0.3 * this._scale);
  }

  _key(e) {
    if (e.key === "Escape") this._cancelHover();
    if (e.target !== this._track) return;
    const step = e.shiftKey ? MINUTE : 1000;
    const target = {
      ArrowUp: this._center + step, ArrowDown: this._center - step,
      Home: this._first, End: this._last - 1000,
    }[e.key];
    if (target === undefined) return;
    e.preventDefault();
    this._browse(target);
  }

  _clamp(time) {
    return Math.max(this._first, Math.min(this._last - 1, time));
  }

  _pan(time) {
    this._center = this._clamp(time);
    this._slide();
  }

  // Translate the buffered ruler between paints. Only the fixed needle needs fresh text.
  _slide() {
    const delta = (this._center - this._origin) / this._scale;
    if (!Number.isFinite(delta) || Math.abs(delta) >= this._buffer ||
        (this._preview && !this._moving)) return this._draw();
    this._layer.style.transform = `translate3d(0,${delta}px,0)`;
    const open = this._tags.get(this._popKey);
    if (open) this._place({ top: open.tag.top + delta });
    this._updateStamp();
  }

  _browse(time) {
    this._browsing = true;
    this._center = this._clamp(time);
    this._queueSlide();
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this._commit(), 200);
  }

  _commit() {
    this._endMotion();
    const hit = recordingAt(this._lane.rows, this._center);
    // Leave the ruler in a gap until the user moves it or returns to playback.
    if (hit) this._select(hit.row, Math.floor((this._center - hit.start) / 1000));
    else this._slide();
  }

  _select(row, seek) {
    this._cancel();
    // Ignore the previous stream's last position until the panel applies this seek.
    if (seek != null || row.id !== this._selected?.id) this._selected = null;
    this.dispatchEvent(new CustomEvent("timeline-seek", { detail: { row, seek } }));
  }

  /** One tag: its icons, how many instants it holds, and as much of its time as fits. */
  _tag(tag, key, width) {
    const { kinds, hits, hit: lead } = tag;
    const dot = this._lanes.length > 1 && this._pitch < LANE_DOT;
    const multi = this._lanes.length > 1;
    const icons = multi ? kinds.slice(0, 1) : kinds.length > 3 ? kinds.slice(0, 2) : kinds;
    const extra = multi ? 0 : kinds.length - icons.length;
    const room = width - GUTTER - ICONS - (icons.length + (extra ? 1 : 0)) * CHIP_STEP - 2;
    const options = !multi && lead.exact
      ? [this._clocks.seconds.format(lead.time), this._clocks.clock.format(lead.time)] : [];
    const text = options.find((option) => option.length * CH <= room) || "";
    const describe = (hit) => hit.exact
      ? `${triggerMeta(hit.kind).label} at ${this._clocks.seconds.format(hit.time)}`
      : `${triggerMeta(hit.kind).label}, time not known, recording start ${this._clocks.seconds.format(hit.time)}`;
    const label = lead.row.camera + ", " + hits.slice().reverse().map(describe).join("; ");
    const chips = icons.map((kind) => el("span", { class: "chip", dataset: { tone: triggerMeta(kind).tone } },
      !dot && icon(triggerMeta(kind).icon)));
    if (hits.length > 1 && !multi) chips[0].append(el("span", { class: "count", text: String(hits.length), "aria-hidden": "true" }));
    const active = hits.some((hit) => hit.row.id === this._marked);
    return el("button", {
      class: `tag${multi ? " lane" : ""}${dot ? " dot" : ""}${active ? " active" : ""}${lead.exact ? "" : " approx"}`,
      style: { top: tag.top + "px", left: multi ? tag.x + "px" : "", width: multi ? Math.min(CHIP, this._pitch) + "px" : "" },
      dataset: { key, time: new Date(lead.time).toISOString(), count: hits.length, exact: lead.exact },
      "aria-label": label,
      "aria-expanded": this._popKey === key ? "true" : "false",
      onclick: (e) => this._tagClick(e, key),
      // Keyboard focus only: a pointer has hover, or a tap, to open it.
      onfocus: (e) => {
        if (this._restoring || !e.target.matches(":focus-visible")) return;
        this._dismissed = null;
        this._showPop(key, this._pinned && this._popKey === key);
      },
      onblur: (e) => this._blurred(e),
    },
      ...chips,
      extra > 0 && el("span", { class: "chip more", text: "+" + extra }),
      text && el("time", { datetime: new Date(lead.time).toISOString(), text }));
  }

  _tagClick(e, key) {
    const shown = this._tags.get(key);
    if (!shown) return;
    // A finger has no hover: the first tap shows the times, the next plays.
    const touch = e.pointerType ? e.pointerType !== "mouse" : e.detail > 0 && this._pointer && this._pointer !== "mouse";
    if (touch && !(this._pinned && this._popKey === key)) {
      this._showPop(key, true);
      return;
    }
    this._play(shown.tag.hit);
  }

  _play(hit) {
    this._dismiss();
    this._select(hit.row, hitSeek(hit));
  }

  _highlight(rail) {
    if (this._hoverRail !== rail) {
      this._hoverRail?.classList.remove("hovered");
      this._hoverRail = rail;
      rail?.classList.add("hovered");
      this._layer.classList.toggle("has-hover", Boolean(rail));
      const name = rail ? this._nameNodes.get(rail.dataset.key) : null;
      if (this._hoverName !== name) {
        this._hoverName?.classList.remove("hovered");
        this._hoverName = name;
        name?.classList.add("hovered");
      }
      this._names.classList.toggle("has-hover", Boolean(name));
    }
    if (!rail) this._setTip(true);
  }

  _pointerTime() {
    const value = this._clocks.seconds.format(timeAt(this._center, this._pointerOffset, this._scale));
    if (this._tipTime.textContent !== value) this._tipTime.textContent = value;
  }

  _hover(e) {
    if (this._drag || this._moving || e.pointerType !== "mouse") return;
    // Closed on purpose, it stays closed until the mouse really moves. Redrawing the tags
    // under a resting pointer reports it as entering them again, every second of playback.
    const was = this._dismissed;
    if (was && Math.abs(e.clientX - was.x) <= 2 && Math.abs(e.clientY - was.y) <= 2) return;
    this._dismissed = null;
    this._pointerAt = { x: e.clientX, y: e.clientY };
    if (e.target.closest(".pop")) {
      clearTimeout(this._popTimer);
      return;
    }
    const key = e.target.closest(".tag")?.dataset.key;
    const rail = this._tags.get(key)?.tag.rail || e.target.closest(".rail");
    const box = rail && !key ? this._track.getBoundingClientRect() : null;
    this._highlight(rail);
    this._setTip(!rail || Boolean(key));
    if (box) {
      if (this._tipName.textContent !== rail.dataset.name) this._tipName.textContent = rail.dataset.name;
      const y = e.clientY - box.top;
      this._pointerOffset = y - box.height / 2;
      this._pointerTime();
      this._placeTip(rail, y, box.width);
    }
    if (this._hoverKey !== key) this._cancelHover();
    if (key) {
      clearTimeout(this._popTimer);
      if (this._popKey === key || this._hoverKey === key) return;
      this._closePop();
      this._hoverKey = key;
      this._hoverTimer = setTimeout(() => {
        this._cancelHover();
        if (this._tags.get(key)?.node.matches(":hover")) this._showPop(key, false);
      }, 350);
    } else if (!this._pinned && this._popKey) this._closeSoon();
  }

  /**
   * Over the hovered lane: centred on its line, just above the pointer, held inside the track
   * so it never clips at the right edge or the top. Below the pointer only when there is no
   * room above it.
   */
  _setTip(hidden) {
    this._tip.hidden = hidden;
    this._notch.hidden = hidden;
    this._track.classList.toggle("notching", !hidden);
  }

  _placeTip(rail, y, width) {
    const lane = this._lanes.find((item) => item.rail === rail);
    if (lane) {
      const span = Math.max(14, Math.min(28, this._pitch));
      this._notch.style.width = span + "px";
      this._notch.style.transform = `translate3d(${Math.round(lane.x - span / 2)}px,${Math.round(y)}px,0)`;
    }
    const tip = this._tip;
    const w = tip.offsetWidth;
    const h = tip.offsetHeight;
    const center = lane ? lane.x : width / 2;
    const left = Math.max(4, Math.min(width - w - 4, center - w / 2));
    const above = y - 10 - h;
    const top = above >= 4 ? above : Math.min(this._track.clientHeight - h - 4, y + 14);
    tip.style.transform = `translate3d(${Math.round(left)}px,${Math.round(top)}px,0)`;
  }

  _cancelHover() {
    clearTimeout(this._hoverTimer);
    this._hoverKey = undefined;
  }

  _blurred(e) {
    if (this._pinned || this._restoring) return;
    if (e.relatedTarget && (this._pop.contains(e.relatedTarget) || e.relatedTarget.closest?.(".tag"))) return;
    this._closeSoon();
  }

  /** Close it because the user said so: nothing but a real move or a deliberate focus reopens it. */
  _dismiss() {
    this._highlight(null);
    this._dismissed = this._pointerAt || { x: NaN, y: NaN };
    this._closePop();
  }

  /** Focus moved by the timeline itself, which is nobody asking for the popover. */
  _quietly(fn) {
    this._restoring = true;
    try {
      fn();
    } finally {
      this._restoring = false;
    }
  }

  _closeSoon() {
    clearTimeout(this._popTimer);
    this._popTimer = setTimeout(() => this._closePop(), 160);
  }

  _closePop() {
    this._cancelHover();
    clearTimeout(this._popTimer);
    document.removeEventListener("keydown", this._escape, true);
    document.removeEventListener("pointerdown", this._outside, true);
    if (!this._popKey) return;
    this._tags.get(this._popKey)?.node.setAttribute("aria-expanded", "false");
    this._popKey = null;
    this._pinned = false;
    this._unlift();
    this._pop.hidden = true;
    this._pop.replaceChildren();
  }

  /** Every instant in a tag, newest first like the ruler, each one a way to play it. */
  _showPop(key, pinned) {
    this._cancelHover();
    this._setTip(true);
    clearTimeout(this._popTimer);
    const shown = this._tags.get(key);
    if (!shown) return;
    const { tag, node } = shown;
    if (this._popKey !== key || this._popHits !== tag.hits.length) {
      this._popHits = tag.hits.length;
      if (this._popKey && this._popKey !== key) this._tags.get(this._popKey)?.node.setAttribute("aria-expanded", "false");
      this._popKey = key;
      const rows = tag.hits.map((hit) => {
        const meta = triggerMeta(hit.kind);
        return el("button", {
          class: hit.exact ? "hit" : "hit approx",
          dataset: { time: new Date(hit.time).toISOString() },
          onclick: () => this._play(hit),
        },
          el("span", { class: "chip", dataset: { tone: meta.tone } }, icon(meta.icon)),
          el("span", { class:"title", text: meta.label }),
          !hit.exact && el("small", { text: "Recording start" }),
          el("time", { datetime: new Date(hit.time).toISOString(), text: this._clocks.seconds.format(hit.time) }));
      });
      const camera = this._lanes.length > 1 ? [el("strong", { text: tag.row.camera })] : [];
      this._pop.replaceChildren(...camera, ...rows);
      this._pop.scrollTop = 0;
    }
    this._pinned = pinned;
    // Escape closes it wherever focus is: a hovered popover never had any.
    document.addEventListener("keydown", this._escape, true);
    document.addEventListener("pointerdown", this._outside, true);
    node.setAttribute("aria-expanded", "true");
    this._pop.hidden = false;
    this._place({ top: tag.top + (this._center - this._origin) / this._scale });
  }

  /**
   * Under the tag where it fits in the column, over it where it does not. A track too short
   * for either (a phone held sideways) lifts the list out of the column into the top layer,
   * beside the tag in whichever direction the window has more room, so it never covers the
   * tag that has to be tapped again to play. A long list scrolls inside it either way.
   */
  _place(tag) {
    const pop = this._pop;
    pop.classList.toggle("sheet", Boolean(this._full));
    if (this._full) {
      // The timeline is the whole view here, so the track is the screen: a sheet across it,
      // at the end away from the marker, capped at a little over half its height. Held
      // sideways the ruler is too short for that, so the sheet takes the half the marker is
      // not in, full height.
      this._unlift();
      const height = this._track.clientHeight;
      const width = this._track.clientWidth;
      if (width > height * 1.3) {
        const right = (this._tags.get(this._popKey)?.tag.x ?? 0) < width / 2;
        const side = Math.min(360, Math.floor(width / 2) - 12) + "px";
        Object.assign(pop.style, {
          top: "6px", bottom: "auto", maxHeight: height - 12 + "px",
          left: right ? "auto" : "6px", right: right ? "6px" : "auto", width: side,
        });
        return;
      }
      const low = tag.top + CHIP / 2 > height / 2;
      const room = low ? tag.top - 12 : height - tag.top - CHIP - 12;
      Object.assign(pop.style, {
        maxHeight: Math.max(TOUCH * 2, Math.min(Math.round(height * 0.55), room)) + "px",
        top: low ? "6px" : "auto", bottom: low ? "auto" : "6px",
        left: "", right: "", width: "",
      });
      return;
    }
    if (pop.style.bottom) for (const name of ["bottom", "left", "right", "width"]) pop.style.removeProperty(name);
    // Its whole list, measured in place: redrawn every second while playing, and hiding it
    // to measure would throw away how far it has been scrolled.
    const size = Math.min(280, pop.scrollHeight + 2);
    const box = this._track.getBoundingClientRect();
    const side = Math.min(220, window.innerWidth - box.right - 16);
    if (pop.showPopover && side >= 150 && !this._pinned) {
      if (!this._lifted) pop.setAttribute("popover", "manual");
      Object.assign(pop.style, {
        position:"fixed", margin:"0", right:"auto", bottom:"auto",
        left: box.right + 8 + "px", width: side + "px", maxHeight:"min(280px, 90dvh)",
      });
      if (!this._lifted) pop.showPopover();
      this._lifted = true;
      pop.style.top = Math.max(6, Math.min(box.top + tag.top - 8, window.innerHeight - pop.offsetHeight - 6)) + "px";
      return;
    }
    const height = this._track.clientHeight;
    const below = tag.top + CHIP + 4;
    const above = tag.top - size - 4;
    const inside = below + size <= height - 4 ? below : above >= 4 ? above : null;
    if (inside !== null || !pop.showPopover) this._unlift();
    if (inside !== null) Object.assign(pop.style, { maxHeight: "280px", top: inside + "px" });
    else if (!pop.showPopover) {
      pop.style.maxHeight = Math.max(40, height - 8) + "px";
      pop.style.top = Math.max(4, Math.min(height - pop.offsetHeight - 4, below)) + "px";
    } else {
      const tagTop = box.top + tag.top;
      const view = window.visualViewport?.height || window.innerHeight;
      const roomAbove = tagTop - 8;
      const roomBelow = view - (tagTop + CHIP) - 8;
      const up = size <= roomAbove || (size > roomBelow && roomAbove >= roomBelow);
      const fit = Math.max(40, Math.min(size, up ? roomAbove : roomBelow));
      if (!this._lifted) pop.setAttribute("popover", "manual");
      Object.assign(pop.style, {
        position: "fixed", margin: "0", right: "auto", bottom: "auto",
        left: box.left + 4 + "px", width: Math.min(240, box.width - 8) + "px",
        maxHeight: fit + "px", top: (up ? tagTop - 4 - fit : tagTop + CHIP + 4) + "px",
      });
      if (!this._lifted) pop.showPopover();
      this._lifted = true;
    }
  }

  /** Back into the column. */
  _unlift() {
    if (!this._lifted) return;
    this._lifted = false;
    if (this._pop.matches(":popover-open")) this._pop.hidePopover();
    this._pop.removeAttribute("popover");
    for (const name of ["position", "margin", "right", "bottom", "left", "width"]) this._pop.style.removeProperty(name);
  }

  _draw() {
    if (!this._selected || !this._rows.length) return;
    const height = this._track.clientHeight;
    if (!height) return;
    this._highlight(null);
    this._buffer = Math.ceil(height / 2);
    this._origin = this._center;
    this._layer.style.transform = "";
    const top = this._center + (height / 2 + this._buffer) * this._scale;
    const bottom = this._center - (height / 2 + this._buffer) * this._scale;
    const y = (time) => (top - time) / this._scale - this._buffer;
    const tick = this._scale * 120;
    const nodes = [];
    const offset = new Date(this._center).getTimezoneOffset() * MINUTE;
    for (let t = Math.ceil((top - offset) / tick) * tick + offset; t >= bottom; t -= tick) {
      nodes.push(el("div", { class: "tick", style: { top: y(t) + "px" } },
        el("span", { text: this._clocks.clock.format(t) })));
    }
    // Events keep a hairline between them; continuous footage runs on unbroken.
    const inset = this._continuous ? 0 : 1;
    const width = this._track.clientWidth;
    const count = this._lanes.length;
    const multi = count > 1;
    this._layer.classList.toggle("multi", multi);
    const strips = this._labelStrips;
    const lanes = multi ? laneLayout(width, count, [strips.full, strips.clock], this._full ? Infinity : undefined) : null;
    const left = multi ? lanes.start : BAR;
    this._pitch = multi ? lanes.pitch : BAR_WIDTH;
    const thickness = multi ? lanes.thickness : BAR_WIDTH;
    this._layer.style.setProperty("--thickness", thickness + "px");
    this._layer.style.setProperty("--fit", Math.min(1, this._pitch / (CHIP + 2)));
    const bar = (lane, start, end, name) => {
      if (end < bottom || start > top) return;
      const size = (end - start) / this._scale;
      const trim = size > 4 ? inset : 0;
      lane.rail.append(el("div", { class: name,
        style: { left: (this._pitch - thickness) / 2 + "px", width: thickness + "px",
          top: y(end) + this._buffer + trim + "px", height: Math.max(2, size - 2 * trim) + "px" } }));
    };
    const tags = [];
    for (const [i, lane] of this._lanes.entries()) {
      lane.rail = el("div", { class: "rail", dataset: { name: lane.name, key: lane.key },
        style: { top: -this._buffer + "px", left: left + i * this._pitch + "px", width: this._pitch + "px" } });
      nodes.push(lane.rail);
      lane.x = left + (i + 0.5) * this._pitch;
      for (const { start, end } of lane.blocks) bar(lane, start, end, "segment");
      if (lane === this._current && this._marked === this._selected.id) {
        lane.rail.classList.add("selected");
        bar(lane, Date.parse(this._selected.start), Date.parse(this._selected.end), "segment active");
      }
      const groups = layoutTags(lane.hits, (t) => y(t) + this._buffer, {
        size: CHIP, height: height + 2 * this._buffer,
      });
      for (const tag of groups) {
        tag.top -= this._buffer;
        tag.pos -= this._buffer;
        tag.first -= this._buffer;
        tag.last -= this._buffer;
        tag.x = lane.x;
        tag.rail = lane.rail;
        tags.push(tag);
      }
    }
    this._placeNames(multi ? lanes : null);
    // Lanes squeezed under the labels: keep the opaque clock clear of their markers.
    if (multi) {
      const markers = tags.filter((tag) => tag.x - CHIP / 2 < strips.clock).map((tag) => tag.top + CHIP / 2);
      for (const tick of nodes) {
        if (!tick.classList.contains("tick")) break;
        const at = parseFloat(tick.style.top);
        const shift = [0, -17, 17, -34, 34].find((dy) =>
          markers.every((pos) => Math.abs(at + dy - pos) >= (this._pitch < LANE_DOT ? 14 : 20)));
        if (shift) tick.firstChild.style.transform = `translateY(${shift}px)`;
      }
    } else nodes.push(this._leaders(tags, y));
    const shown = new Map();
    this._preview = multi && this._moving;
    if (this._preview) {
      // Draw all moving markers in one paint, without rebuilding interactive controls.
      const dots = tags.map((tag) =>
        `${tag.x}px ${tag.top + CHIP / 2}px var(--rv-tone-${triggerMeta(tag.hit.kind).tone})`);
      if (dots.length) nodes.push(el("div", { class: "preview-dots", style: { boxShadow: dots.join(",") } }));
    } else {
      for (const tag of tags) {
        const key = `${tag.hit.row.id}|${tag.hit.kind}|${tag.hit.time}`;
        const node = this._tag(tag, key, width);
        shown.set(key, { tag, node });
        nodes.push(node);
      }
    }
    this._tags = shown;
    if (this._popKey && !shown.has(this._popKey)) this._closePop();
    else if (this._popKey) this._showPop(this._popKey, this._pinned);
    this._paint(nodes, shown);
  }

  /**
   * The band of names above the lanes. Rebuilt only when the lanes themselves change (which
   * cameras, their order, their pitch), never for a redraw of the ruler, so scrolling and
   * playback leave it alone; only the selected lane is restated.
   */
  _placeNames(layout) {
    const key = layout ? `${layout.start}|${layout.pitch}|${Boolean(this._phone)}|${Boolean(this._full)}|` + this._lanes.map((lane) => lane.key + "=" + lane.name).join("|") : "";
    if (key !== this._nameKey) {
      this._nameKey = key;
      this._buildNames(layout);
    }
    if (layout) this._sizeNames();
    const selected = this._marked === this._selected?.id ? this._current?.key : null;
    for (const [lane, node] of this._nameNodes) node.classList.toggle("selected", lane === selected);
  }

  /**
   * Give the names at most a third of the column's height, and none when that is too short to
   * read: a phone held sideways has little enough ruler as it is. Judged on the band and the
   * track together, which showing or hiding the band does not change, so it settles at once.
   */
  _sizeNames() {
    const band = this._names;
    const total = this._track.clientHeight + (band.hidden ? 0 : band.offsetHeight);
    const fit = this._names.classList.contains("flat") ? this._namesWant : Math.min(this._namesWant, Math.floor(total / 3));
    const hide = fit < 20 || (fit < 32 && !this._names.classList.contains("flat"));
    if (band.hidden !== hide) band.hidden = hide;
    if (!hide && band.style.height !== fit + "px") band.style.height = fit + "px";
  }

  _buildNames(layout) {
    this._hoverName = null;
    this._nameNodes = new Map();
    this._names.hidden = !layout;
    if (!layout) return this._names.replaceChildren();
    this._names.style.setProperty("--thickness", layout.thickness + "px");
    const font = this._phone ? NAME_FONT_PHONE : NAME_FONT;
    const longest = Math.max(...this._lanes.map((lane) => textWidth(lane.name, font)));
    // Lanes wide enough for every name set across read far better than names on end, and
    // the full-screen timeline on a phone often has them: three cameras, or ten held sideways.
    const flat = Boolean(this._full) && (longest <= layout.pitch - 6 || layout.pitch >= NAME_FLAT);
    this._names.classList.toggle("flat", flat);
    this._namesWant = flat ? 26 : Math.round(Math.max(36, Math.min(this._phone ? NAMES_MAX_PHONE : NAMES_MAX, longest + 18)));
    this._names.replaceChildren(...this._lanes.map((lane, i) => {
      const node = el("div", {
        class: "name", title: lane.name, dataset: { key: lane.key },
        style: { left: layout.start + i * layout.pitch + "px", width: layout.pitch + "px" },
      }, el("span", { text: lane.name }));
      this._nameNodes.set(lane.key, node);
      return node;
    }));
  }

  _leaders(tags, y) {
    const leaders = document.createElementNS(SVG, "svg");
    leaders.setAttribute("class", "leaders");
    leaders.setAttribute("aria-hidden", "true");
    const line = (name, tone, x1, y1, x2, y2) => {
      const node = document.createElementNS(SVG, "line");
      node.setAttribute("class", name);
      node.style.setProperty("--tone", `var(--rv-tone-${tone})`);
      Object.entries({ x1, y1, x2, y2 }).forEach(([key, value]) => node.setAttribute(key, value));
      leaders.append(node);
    };
    for (const tag of tags) {
      const tone = triggerMeta(tag.kinds[0]).tone;
      const approx = tag.exact ? "" : " approx";
      const mid = tag.top + CHIP / 2;
      for (const hit of tag.hits) {
        if (hit.exact) line("notch", triggerMeta(hit.kind).tone, BAR, y(hit.time), BAR + BAR_WIDTH, y(hit.time));
      }
      if (tag.last - tag.first > 2) line("span" + approx, tone, BAR + BAR_WIDTH + 2, tag.first, BAR + BAR_WIDTH + 2, tag.last);
      line("leader" + approx, tone, BAR + BAR_WIDTH + (tag.last - tag.first > 2 ? 2 : 0), tag.pos, ICONS, mid);

    }
    return leaders;
  }

  _paint(nodes, shown) {
    // Redrawn every second while playing, so a focused tag hands its focus to its successor.
    const active = this.shadowRoot.activeElement;
    const focused = active?.matches(".tag:focus-visible") && active.dataset.key;
    // Replacing the focused tag blurs it; neither that nor handing focus on is the user's doing.
    this._quietly(() => {
      this._layer.replaceChildren(...nodes);
      if (focused) shown.get(focused)?.node.focus({ preventScroll: true });
    });
    const minutes = ZOOM_MINUTES[this._zoom];
    this._scaleLabel.textContent = minutes < 60 ? `${minutes}m` : `${minutes / 60}h`;
    this._scaleLabel.title = `${minutes < 60 ? minutes + " minutes" : minutes / 60 + " hours"} between labels`;
    this._in.disabled = this._zoom === 0;
    this._out.disabled = this._zoom === ZOOM_MINUTES.length - 1;
    this._updateStamp();
  }

  _updateStamp() {
    if (!this._selected || !this._lane) return;
    if (!this._tip.hidden) this._pointerTime();
    const stamp = this._clocks.seconds.format(this._center);
    const gap = !recordingAt(this._lane.rows, this._center);
    this._stamp.textContent = stamp;
    this._stamp.toggleAttribute("data-gap", gap);
    if (!this._scrub.hidden) this._scrubTime.textContent = gap ? stamp + " · Gap" : stamp;
    this._day.textContent = this._clocks.date.format(this._center);
    this._track.setAttribute("aria-valuemin", this._first);
    this._track.setAttribute("aria-valuemax", this._last);
    this._track.setAttribute("aria-valuenow", Math.min(this._center, this._last));
    this._track.setAttribute("aria-valuetext", this._day.textContent + " " + stamp + (gap ? ", gap" : ""));
  }
}

if (!customElements.get("reolink-recording-timeline")) {
  customElements.define("reolink-recording-timeline", RecordingTimeline);
}
