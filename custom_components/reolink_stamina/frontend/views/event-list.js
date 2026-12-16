/**
 * The event timeline.
 *
 * Rows are reconciled by event id rather than rebuilt, so the background patches that
 * arrive as a device answers never move the scroll position, drop keyboard focus, or
 * re-run the row animation on rows that were already there.
 *
 * Only the rows near the viewport exist. A week of continuous footage from ten cameras is
 * twenty thousand rows, and building, styling and laying out all of them made every
 * selection, filter and seek take most of a second. Spacers above and below stand in for
 * the rest at their measured (or, until seen, estimated) heights, so the scrollbar, the
 * scroll position and centring on a row behave as if every row were there.
 */

import { adoptStyles, el, icon, reconcile } from "../dom.js";
import { SHARED } from "../theme.js";
import {
  formatAge,
  formatDayLabel,
  formatDuration,
  formatSize,
  formatTime,
  primaryTrigger,
  triggerMeta,
} from "../format.js";

const STYLES = /* css */ `
:host { display: block; height: 100%; overflow-anchor: none; }

.list { padding: 8px 12px 40px; }
.spacer { pointer-events: none; }

/*
 * No backdrop-filter here, deliberately.
 *
 * A blurred backdrop on a sticky element inside a scroller is about the most expensive
 * thing that can be put in one: the backdrop behind it changes every single frame as rows
 * pass underneath, so the blur is re-sampled and re-run every frame, on the GPU, for as
 * long as the finger is moving. On a phone that is most of the frame budget.
 *
 * It was also buying almost nothing. The gradient below is opaque for most of its height,
 * so the blur only ever applied to the fade at the bottom edge — a few pixels of softness
 * for a per-frame cost across the whole scroll. The fade now runs further before it gives
 * out, which covers the same rows for free.
 */
.day {
  position: sticky;
  top: 0;
  z-index: 1;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 8px 8px;
  background: linear-gradient(to bottom, var(--rv-bg) 82%, transparent);
}
.day__label { font-size: 0.86rem; font-weight: 700; letter-spacing: 0.02em; text-transform: uppercase; color: var(--rv-text-dim); }
.day__count { font-size: 0.76rem; color: var(--rv-text-dim); }

.event {
  display: flex;
  align-items: center;
  gap: 14px;
  width: 100%;
  margin-bottom: 6px;
  padding: 11px 14px;
  text-align: left;
  border-radius: var(--rv-radius);
  background: var(--rv-surface);
  box-shadow: var(--rv-shadow);
  border: 1px solid transparent;
  transition: border-color 140ms var(--rv-ease), transform 140ms var(--rv-ease), box-shadow 140ms var(--rv-ease);
}
.event:hover { border-color: color-mix(in srgb, var(--rv-accent) 45%, transparent); }
.event[data-selected="true"] {
  border-color: var(--rv-accent);
  box-shadow: 0 0 0 1px var(--rv-accent), var(--rv-shadow);
}
.event[data-playable="false"] { opacity: 0.7; }

.mark {
  width: 38px;
  height: 38px;
  border-radius: 12px;
  display: grid;
  place-items: center;
  flex: 0 0 auto;
  background: color-mix(in srgb, var(--mark-tone, var(--rv-tone-neutral)) 16%, transparent);
  color: color-mix(in srgb, var(--mark-tone, var(--rv-tone-neutral)) 90%, var(--rv-text));
}
.mark[data-tone="person"] { --mark-tone: var(--rv-tone-person); }
.mark[data-tone="vehicle"] { --mark-tone: var(--rv-tone-vehicle); }
.mark[data-tone="animal"] { --mark-tone: var(--rv-tone-animal); }
.mark[data-tone="alert"] { --mark-tone: var(--rv-tone-alert); }
.mark[data-tone="motion"] { --mark-tone: var(--rv-tone-motion); }
.mark[data-tone="neutral"] { --mark-tone: var(--rv-tone-neutral); }
.mark .icon { --mdc-icon-size: 21px; width: 21px; height: 21px; }

.body { display: flex; flex-direction: column; gap: 5px; min-width: 0; flex: 1; }
/*
 * Time and camera on one line while they fit, and the camera on its own line when they do
 * not — which is the list at its narrowest, with the player dragged most of the way over.
 *
 * Wrapping rather than an ellipsis, deliberately. The name is what says which camera this
 * row is, and truncating is the one thing that can make it stop saying it: "Driveway" and
 * "Driveway (side)" both read as "Drivew…". A row that is one line taller costs a fraction
 * of what a row you have to click to identify does. The row gap is small because these two
 * are one headline in two lines, not two separate things.
 */
.headline { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 10px; min-width: 0; }
.time { font-size: 1rem; font-weight: 650; font-variant-numeric: tabular-nums; letter-spacing: -0.01em; }
/* Long names are not sentences — "Front_Door_Left" has nowhere it would rather break, so it
   is allowed to break anywhere rather than run out of the row. */
.camera { font-size: 0.84rem; color: var(--rv-text-dim); min-width: 0; overflow-wrap: anywhere; }
.chips { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
/*
 * The icon of a chip whose kind was marked turns red, while the chip keeps its own colour.
 *
 * The mark at the head of the row says that something in this recording stood out; on a row
 * holding a person and a vehicle it does not say which. Colouring the whole chip would cost
 * the tone that says what was detected, so only the glyph changes.
 */
.chip[data-unusual="true"] .icon { color: var(--rv-tone-alert); }
/* The count beside a chip's label, and the only part of it that survives a phone. Tabular so
   a column of rows does not shuffle sideways between "(2)" and "(11)". */
.chip__count { font-variant-numeric: tabular-nums; opacity: 0.75; }

/*
 * On a phone the chips lose their words and keep their icons.
 *
 * Four chips of text is most of the row's width, and it is the least of what the row says:
 * the time, the camera and the mark are what somebody scans for. The icon and the tone carry
 * the same identity in a fifth of the space, and the count stays because no icon can say it.
 * The label is still in the accessible name and still in the sheet.
 */
@media (max-width: 700px) {
  .chips .chip { padding: 4px 7px; gap: 4px; }
  .chips .chip__label { display: none; }
}

/* ------------------------------------------------- learning what is normal
 *
 * Only the outliers are marked, and nothing says "common".
 *
 * Two reasons, and the second is the one that matters. A mark on nineteen rows in twenty is
 * noise people stop seeing, which devalues the twentieth. And rarity is not risk: a burglar
 * at three in the afternoon in a busy driveway is statistically unremarkable, so a row
 * labelled "common" would be the panel making a safety claim it has no basis for.
 *
 * Not a warning triangle and not red, for the same reason — this is "you probably want to
 * look at this", not an alarm.
 */
/*
 * The mark sits with the detection chips, not with the measurements.
 *
 * It says what the row *is*, which is what that row of chips is for — and putting it there
 * rather than in the right-hand group means it costs no fixed column, so nothing else in the
 * row moves according to whether it is present.
 *
 * Icon only, at every width. The word added eighty pixels to say what the colour and the
 * shape already say, and the tooltip and the label for assistive technology carry it for
 * anyone the shape does not reach.
 */
/*
 * The mark is one glyph, in the same box as the ⓘ it stands in place of.
 *
 * It used to be a red pill with a round glyph inside it, which is a dot within a dot — two
 * circles of nearly the same size, and no amount of padding makes one look centred inside the
 * other when both are drawn from different metrics. Sharing the ⓘ's geometry exactly means
 * the two are interchangeable by construction: a row with a mark and a row without cannot
 * shift by a pixel, because the box is identical and only the glyph and its colour differ.
 */

/*
 * The way in to the numbers, on every row and always visible.
 *
 * It used to fade in on hover, with a "hover: none" rule to bring it back on touch. Two
 * problems with that: a touch laptop reports "hover: hover" and got neither, and a control
 * you can only find by hovering is one most people never find at all. Dim rather than
 * hidden — quiet enough not to compete with the row, present enough to be discovered.
 */
/* Exactly the box the unusual mark occupies, down to the border, because the two stand in
   the same
   place and one being two pixels smaller reads as a mistake rather than as a difference.
   A transparent border rather than none: a zero border makes the button 2px narrower than
   the pill beside it, which is the whole of the discrepancy. */
.odd,
.why {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid transparent;
  background: none;
  /* The glyph grew and the padding shrank to match, so the box is the 24px it always was.
     Growing the box instead made the chip row taller, which pushed everything in the row's
     right-hand group out of line with it — the play button most visibly. */
  padding: 2px;
  border-radius: 50%;
  color: color-mix(in srgb, var(--rv-text-dim) 75%, transparent);
  cursor: pointer;
  transition: color 120ms var(--rv-ease);
  flex: 0 0 auto;
}
.why:hover, .why:focus-visible { color: var(--rv-text); }
/* After the shared rule, not before it: the two share a selector for their box and this is
   the one line where they differ, so it has to be the one that wins. */
.odd { color: var(--rv-tone-alert); }
.odd:hover { color: color-mix(in srgb, var(--rv-tone-alert) 75%, var(--rv-text)); }
/* 18px rather than the 14 the pill used to hold: without a pill around it the glyph *is* the
   control, so it has to carry the weight the border used to. The padding above gives back
   exactly what this takes, so the row's metrics do not move. */
.odd .icon,
.why .icon { --mdc-icon-size: 18px; width: 18px; height: 18px; display: block; }

/*
 * Fixed columns rather than content-sized ones.
 *
 * This group is anchored to the right of the row, so any child that changes width moves
 * every other child with it: "6s" and "3m 12s · 4.1 MB" are forty pixels apart, and that is
 * how far the mark and the play icon slid from one row to the next. Giving the mark its own
 * width was not enough on its own, because the column beside it was still free to change.
 */
.side {
  display: grid;
  grid-template-columns: 78px auto;
  align-items: center;
  gap: 14px;
  flex: 0 0 auto;
}
.facts { display: flex; flex-direction: column; align-items: flex-end; gap: 3px; min-width: 0; }
.facts__main { font-size: 0.86rem; font-variant-numeric: tabular-nums; white-space: nowrap; }
.checking { display: flex; align-items: center; gap: 5px; font-size: 0.7rem; color: var(--rv-text-dim); }
.checking .spinner { width: 10px; height: 10px; border-width: 1.5px; }
.go { color: var(--rv-text-dim); }

/* ------------------------------------------------------------------ loading */

.sk-row {
  display: flex;
  align-items: center;
  gap: 14px;
  margin-bottom: 6px;
  padding: 11px 14px;
  border-radius: var(--rv-radius);
  background: var(--rv-surface);
  box-shadow: var(--rv-shadow);
}
.sk-mark { width: 38px; height: 38px; border-radius: 12px; }
.sk-lines { flex: 1; display: flex; flex-direction: column; gap: 7px; }

.notice {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  margin: 8px 0 14px;
  padding: 11px 14px;
  border-radius: var(--rv-radius-sm);
  background: color-mix(in srgb, var(--rv-warn) 13%, transparent);
  font-size: 0.83rem;
  line-height: 1.45;
}
.notice .icon { color: var(--rv-warn); }

/* The headline stacks itself now, at whatever width it runs out of room — so what is left
   here is the phone's own two: tighter padding, and the row's length and size, which is the
   widest thing in a row and the least of what it says. */
@media (max-width: 620px) {
  .list { padding: 6px 10px 32px; }
  .facts__main { display: none; }
  /* On a phone eighty reserved pixels is most of what the row has. The mark keeps its
     colour and its shape, which is what carries the meaning; the word is what goes. */
  .side { grid-template-columns: auto auto; }
}
`;

/** How far past the viewport rows are kept, each way, in pixels. */
const OVERSCAN = 900;
/** Heights to assume for rows and day headings never yet laid out, until one has been. */
const ROW_GUESS = 78;
const DAY_GUESS = 42;
/** The gap below each row, which `offsetHeight` leaves out. */
const ROW_GAP = 6;

export class EventList extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    adoptStyles(this.shadowRoot, SHARED + STYLES);
    this._built = false;
    this._items = [];
    this._heights = new Map();
    this._seen = new Set();
    this._guess = { day: DAY_GUESS, event: ROW_GUESS };
    this._range = null;
    this._onScroll = () => {
      if (this._scrollFrame) return;
      this._scrollFrame = requestAnimationFrame(() => {
        this._scrollFrame = null;
        this._renderWindow(false);
      });
    };
  }

  connectedCallback() {
    this.addEventListener("scroll", this._onScroll, { passive: true });
    this._resize ??= new ResizeObserver(() => {
      // A different width rewraps the rows: what was measured no longer holds.
      if (this.clientWidth === this._width) return this._renderWindow(false);
      this._width = this.clientWidth;
      this._heights.clear();
      this._offsets = null;
      this._renderWindow(true);
    });
    this._resize.observe(this);
  }

  disconnectedCallback() {
    this.removeEventListener("scroll", this._onScroll);
    this._resize?.disconnect();
    cancelAnimationFrame(this._scrollFrame);
    this._scrollFrame = null;
  }

  set store(store) {
    this._store = store;
    this.render();
  }

  _build() {
    this._notices = el("div");
    this._list = el("div", {
      class: "list",
      role: "listbox",
      onkeydown: (event) => this._onKeydown(event),
    });
    this._stateHost = el("div");
    this._before = el("div", { class: "spacer", role: "presentation" });
    this._window = el("div", { role: "presentation" });
    this._after = el("div", { class: "spacer", role: "presentation" });
    this._list.append(this._before, this._window, this._after);

    this.shadowRoot.append(el("div", {}, this._notices, this._stateHost, this._list));
    this._built = true;
  }

  /**
   * Ask for the numbers behind a row.
   *
   * Raised rather than handled, because the sheet is a sibling element the panel owns: a
   * dialog parented inside this scroller would be clipped by it, and a modal one belongs
   * beside the list rather than in it.
   */
  _ask(event) {
    this.dispatchEvent(
      new CustomEvent("show-relevance", { bubbles: true, composed: true, detail: { event } })
    );
  }

  // ------------------------------------------------- learning what is normal

  /**
   * Show what the model collected about one row.
   *
   * Opened for any row, not only a marked one. Seeing why an ordinary event is ordinary is
   * what makes the mark believable when it does appear — and while a camera is still
   * collecting it is the only thing there is to show, which is precisely when somebody
   * wants to know whether this is working at all.
   */
  _pressable({ onOpen, ...props }, ...children) {
    const open = (ev) => {
      ev.stopPropagation();
      ev.preventDefault();
      // A pointer click leaves the ring behind after the dialog closes, because closing
      // returns focus to whatever opened it and a span with a tabindex gets `:focus-visible`
      // from a click where a real button would not. Dropping focus first means the ring
      // never comes back — while a keyboard activation, which reports a detail of zero,
      // keeps it, because there it is the only way of knowing where you are.
      if (ev.type === "click" && ev.detail > 0) ev.currentTarget.blur();
      onOpen();
    };
    return el(
      "span",
      {
        ...props,
        role: "button",
        tabindex: "0",
        onclick: open,
        onkeydown: (ev) => {
          if (ev.key === "Enter" || ev.key === " ") open(ev);
        },
      },
      ...children
    );
  }

  render() {
    if (!this._store) return;
    if (!this._built) this._build();

    const store = this._store;

    // --- notices that change what the user should expect from the list
    this._notices.replaceChildren();
    if (store.truncated) {
      this._notices.append(
        el(
          "div",
          { class: "notice" },
          icon("mdi:information-outline"),
          el("span", {
            text:
              "This range covers more camera-days than can be searched at once. Narrow the date range or select fewer cameras to see everything.",
          })
        )
      );
    }
    if (store.errors.length > 0) {
      const age = formatAge(store.oldestAge);
      this._notices.append(
        el(
          "div",
          { class: "notice" },
          icon("mdi:cloud-off-outline"),
          el("span", {
            text: `Could not reach the device${age ? `, showing results from ${age}` : ""}. ${store.errors[0]}`,
          })
        )
      );
    }

    // --- first load and empty states
    const groups = store.eventsByDay;
    this._stateHost.replaceChildren();

    if (store.cameras.length === 0) {
      this._setItems([]);
      this._stateHost.append(
        this._empty("mdi:cctv-off", "No cameras selected", "Pick at least one camera to build a timeline.")
      );
      return;
    }

    if (groups.length === 0 && store.isFirstLoad) {
      this._setItems([]);
      this._stateHost.append(this._skeleton());
      return;
    }

    const skipped = store.unlabelledSkipped;
    if (skipped > 0) {
      this._notices.append(
        el(
          "div",
          { class: "notice", style: { background: "transparent", paddingLeft: "6px" } },
          icon("mdi:filter-check-outline"),
          el("span", {
            class: "dim",
            text: `${skipped} continuous recording${skipped === 1 ? "" : "s"} without a detection were skipped, so they were never downloaded.`,
          })
        )
      );
    }

    if (groups.length === 0) {
      this._setItems([]);
      const filtered = store.totalEventCount > 0;
      this._stateHost.append(
        filtered
          ? this._empty(
              "mdi:filter-off-outline",
              "Everything is filtered out",
              `${store.totalEventCount} recordings in this range do not match the active filters.`
            )
          : this._empty(
              "mdi:calendar-blank-outline",
              skipped > 0 ? "No detections" : "Nothing recorded",
              store.isUpdating
                ? "Still searching the device…"
                : skipped > 0
                  ? `${skipped} continuous recordings were found, but none carried a person, vehicle or animal detection.`
                  : "No recordings were found for these cameras in this period."
            )
      );
      return;
    }

    // --- the list itself, flattened so day headings and rows reconcile together
    if (groups !== this._groups) {
      const items = [];
      for (const group of groups) {
        const heading = items.length;
        items.push({ type: "day", key: `day:${group.day}`, group, heading });
        for (const event of group.events) items.push({ type: "event", key: event.id, event, heading });
      }
      this._groups = groups;
      this._setItems(items);
    }
    this._renderWindow(true);
  }

  _setItems(items) {
    this._items = items;
    this._index = new Map(items.map((item, i) => [item.key, i]));
    this._offsets = null;
    this._range = null;
    for (const key of this._seen) {
      if (!this._index.has(key)) {
        this._seen.delete(key);
        this._heights.delete(key);
      }
    }
    if (!items.length) {
      this._groups = null;
      this._window.replaceChildren();
      this._before.style.height = this._after.style.height = "0px";
    }
  }

  _height(item) {
    return this._heights.get(item.key) ?? this._guess[item.type];
  }

  /** Where each item starts, from the top of the rows, with the total at the end. */
  _layout() {
    if (this._offsets) return this._offsets;
    const offsets = new Float64Array(this._items.length + 1);
    for (let i = 0; i < this._items.length; i++) offsets[i + 1] = offsets[i] + this._height(this._items[i]);
    this._offsets = offsets;
    return offsets;
  }

  /** The first item whose bottom is below `y`. */
  _find(y) {
    const offsets = this._layout();
    let low = 0;
    let high = this._items.length - 1;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (offsets[mid + 1] <= y) low = mid + 1;
      else high = mid;
    }
    return Math.max(0, low);
  }

  /** The rows' top, in the scroller's content coordinates. */
  _rowsTop() {
    return this._before.getBoundingClientRect().top - this.getBoundingClientRect().top - this.clientTop + this.scrollTop;
  }

  /**
   * Put the rows that are near the viewport on the page, and nothing else.
   *
   * `force` redraws them even when the same range is already shown, which a change of data
   * or selection needs and a scroll within the range does not.
   */
  _renderWindow(force) {
    if (!this._built || !this._items.length) return;
    const offsets = this._layout();
    let top = this.scrollTop - this._rowsTop();
    const view = this.clientHeight || 800;
    const range = this._range;
    if (!force && range &&
        (range.first === 0 || top - OVERSCAN / 3 >= range.top) &&
        (range.last === this._items.length - 1 || top + view + OVERSCAN / 3 <= range.bottom)) return;
    // A patch can insert a whole camera-day above us. Find the old row in the new
    // offsets before reconciling, or it can fall outside the window and be removed.
    const anchor = this.scrollTop > 0 ? this._anchor() : null;
    if (!range) {
      const index = anchor && this._index.get(anchor.node.__key);
      if (index != null) top = offsets[index] - (anchor.top - this.getBoundingClientRect().top);
      top = Math.min(top, Math.max(0, offsets[this._items.length] - view));
    }
    const first = this._find(top - OVERSCAN);
    const last = this._find(top + view + OVERSCAN);
    // The heading of the first day shown, so that day's sticky label is there to stick.
    const heading = this._items[first].heading;
    const shown = [];
    if (heading < first) shown.push(this._items[heading]);
    for (let i = first; i <= last; i++) shown.push(this._items[i]);
    this._range = { first, last };
    this._space(offsets);
    reconcile(
      this._window,
      shown,
      (item) => item.key,
      (item) => {
        const fresh = !this._seen.has(item.key);
        return item.type === "day" ? this._createDay() : this._createEvent(fresh);
      },
      (node, item) =>
        item.type === "day" ? this._updateDay(node, item.group) : this._updateEvent(node, item.event)
    );
    for (const item of shown) this._seen.add(item.key);
    this._measure();
    // Rows measured for the first time move the spacer above them. Hold the row that was at
    // the top of the viewport where it was, which the browser's own scroll anchoring does not
    // do across the shadow boundary.
    if (anchor?.node.isConnected) {
      const moved = anchor.node.getBoundingClientRect().top - anchor.top;
      if (Math.abs(moved) > 0.5) this.scrollTop += moved;
    }
  }

  /** The first row showing at the top of the viewport, and where it is. */
  _anchor() {
    if (!this._window.children.length) return null;
    const top = this.getBoundingClientRect().top;
    for (const node of this._window.children) {
      if (!node.classList.contains("event")) continue;
      const box = node.getBoundingClientRect();
      if (box.bottom > top) return { node, top: box.top };
    }
    return null;
  }

  /** Learn the real heights of what was just drawn, and correct the spacers if they differ. */
  _measure() {
    let changed = false;
    const rows = [];
    for (const node of this._window.children) {
      const item = this._items[this._index.get(node.__key)];
      if (!item) continue;
      const height = node.offsetHeight + (item.type === "event" ? ROW_GAP : 0);
      if (!height) continue;
      if (item.type === "event") rows.push(height);
      if (this._heights.get(item.key) !== height) {
        this._heights.set(item.key, height);
        changed = true;
      }
    }
    if (rows.length) {
      rows.sort((a, b) => a - b);
      const typical = rows[rows.length >> 1];
      if (typical !== this._guess.event) {
        this._guess.event = typical;
        changed = true;
      }
    }
    if (!changed) return;
    this._offsets = null;
    this._space(this._layout());
  }

  _space(offsets) {
    const { first, last } = this._range;
    const heading = this._items[first].heading;
    const lift = heading < first ? this._height(this._items[heading]) : 0;
    this._range.top = offsets[first];
    this._range.bottom = offsets[last + 1];
    this._before.style.height = Math.max(0, offsets[first] - lift) + "px";
    this._after.style.height = offsets[this._items.length] - offsets[last + 1] + "px";
  }

  _empty(iconName, title, body) {
    return el(
      "div",
      { class: "empty enter" },
      icon(iconName),
      el("div", { class: "empty__title", text: title }),
      el("div", { class: "empty__body", text: body })
    );
  }

  _skeleton() {
    return el(
      "div",
      { class: "list" },
      ...Array.from({ length: 5 }, () =>
        el(
          "div",
          { class: "sk-row" },
          el("div", { class: "skeleton sk-mark" }),
          el(
            "div",
            { class: "sk-lines" },
            el("div", { class: "skeleton", style: { width: "38%", height: "13px" } }),
            el("div", { class: "skeleton", style: { width: "22%", height: "11px" } })
          ),
          el("div", { class: "skeleton", style: { width: "54px", height: "13px" } })
        )
      )
    );
  }

  // --------------------------------------------------------------- day heading

  _createDay() {
    const refs = {};
    refs.label = el("div", { class: "day__label" });
    refs.count = el("div", { class: "day__count" });
    const node = el("div", { class: "day", role: "presentation" }, refs.label, refs.count);
    node.__refs = refs;
    return node;
  }

  _updateDay(node, group) {
    node.__refs.label.textContent = formatDayLabel(group.day);
    node.__refs.count.textContent = `${group.events.length} event${group.events.length === 1 ? "" : "s"}`;
  }

  // ----------------------------------------------------------------- event row

  _createEvent(fresh = true) {
    const refs = {};
    refs.mark = el("div", { class: "mark" }, (refs.markIcon = icon("mdi:record-circle-outline")));
    refs.time = el("span", { class: "time" });
    refs.camera = el("span", { class: "camera" });
    refs.chips = el("div", { class: "chips" });
    refs.facts = el("div", { class: "facts" });

    const node = el(
      "button",
      // Only rows new to the list come in with the animation, not rows scrolled back into view.
      { class: fresh ? "event enter" : "event", role: "option" },
      refs.mark,
      el(
        "div",
        { class: "body" },
        el("div", { class: "headline" }, refs.time, refs.camera),
        refs.chips
      ),
      el(
        "div",
        { class: "side" },
        refs.facts,
        icon("mdi:play-circle-outline", "go")
      )
    );
    node.__refs = refs;
    return node;
  }

  _updateEvent(node, event) {
    // Moving an existing button during reconciliation restarts its entrance transform,
    // which would also shift the scroll anchor measured immediately afterwards.
    if (node.__event) node.classList.remove("enter");
    const refs = node.__refs;
    const store = this._store;
    const selected = String(store.selectedEventId === event.id);
    // A row's content follows only from the row and the two store objects read below, all
    // replaced rather than changed in place, so an unchanged row only restates its selection.
    if (node.__event === event && node.__relevance === store.relevance && node.__devices === store.devices) {
      if (node.dataset.selected !== selected) {
        node.dataset.selected = selected;
        node.setAttribute("aria-selected", selected);
      }
      return;
    }
    node.__event = event;
    node.__relevance = store.relevance;
    node.__devices = store.devices;

    // Leading mark reflects the most significant trigger.
    const kinds = store.eventKinds(event);
    const primary = primaryTrigger(kinds);
    const meta = primary ? triggerMeta(primary) : null;
    refs.mark.dataset.tone = meta ? meta.tone : "neutral";
    if (refs.markIcon.tagName.toLowerCase() === "ha-icon") {
      refs.markIcon.setAttribute("icon", meta ? meta.icon : "mdi:record-circle-outline");
    }

    refs.time.textContent = formatTime(event.start);
    refs.camera.textContent = event.camera;

    // Trigger chips. `eventKinds` puts Home Assistant's detection sensors ahead of the
    // recorder's own tags, so a camera the device never labels still reads as what was seen.
    refs.chips.replaceChildren();

    // One slot at the head of the chips, holding whichever applies: the mark on a row that
    // stood out, the way in to the numbers on every other. Same place on every row, so the
    // eye finds it without hunting, and both open the same thing.
    if (store.relevanceFor(event.entry_id, event.channel)) {
      refs.chips.append(
        store.isUnusual(event)
          ? this._pressable(
              {
                class: "odd",
                title: "Unusual for this camera — tap to see why",
                "aria-label": "Unusual for this camera",
                onOpen: () => this._ask(event),
              },
              icon("mdi:alert-circle")
            )
          : this._pressable(
              {
                class: "why",
                title: "What has been learned about this",
                "aria-label": "What has been learned about this event",
                onOpen: () => this._ask(event),
              },
              icon("mdi:information-outline")
            )
      );
    }

    if (kinds.length === 0) {
      refs.chips.append(
        el("span", { class: "chip", dataset: { tone: "neutral" } }, icon("mdi:video-outline"), "Recording")
      );
    } else {
      // How many times each trigger actually fired, where the recorder can say. A device
      // only reports that a segment carried a person, never that it carried three.
      const counts = store.detectionCounts(event);
      // Which *kinds* were marked, so a row holding a person and a vehicle can say which of
      // them stood out. The mark at the head says only that something here did, and on a row
      // with three detections in it that leaves the reader to guess.
      const odd = new Set(
        store
          .eventRelevance(event)
          .filter((item) => item.unusual)
          .map((item) => item.kind)
      );
      for (const trigger of kinds) {
        const info = triggerMeta(trigger);
        const count = counts.get(trigger) || 0;
        refs.chips.append(
          el(
            "span",
            {
              class: "chip",
              dataset: { tone: info.tone, unusual: String(odd.has(trigger)) },
            },
            icon(info.icon),
            el("span", { class: "chip__label", text: info.label }),
            // Outside the label, so it survives the phone: the icon says what was detected
            // and the count says how many, and only the first of those is redundant.
            ...(count > 1 ? [el("span", { class: "chip__count", text: `(${count})` })] : [])
          )
        );
      }
    }

    // Where the footage came from, when that is not the camera named on the row. Last in the
    // chip row rather than at its head: the head slot says what the row *is*, and this says
    // where it was fetched from, which is a different kind of fact and a rarer one.
    //
    // A chip rather than a mark of its own, so the phone rule above carries it for free —
    // the label drops at narrow widths and the icon stays, which is the right trade for
    // something most people will see once and then stop noticing.
    const source = store.eventSource(event);
    if (source) {
      refs.chips.append(
        el(
          "span",
          {
            class: "chip",
            dataset: { tone: "neutral" },
            title: `Recorded on ${source.name} rather than on this camera`,
            "aria-label": `Recorded on ${source.name} rather than on this camera`,
          },
          icon("mdi:nas"),
          el("span", { class: "chip__label", text: `via ${source.name}` })
        )
      );
    }

    // Facts: duration and size. Deliberately not the resolutions — see below.
    refs.facts.replaceChildren();
    refs.facts.append(
      el("div", {
        class: "facts__main tabular",
        // The device reports one size for a whole recording, so it is only shown when
        // this row *is* the whole recording. Otherwise a slice of 24/7 footage would
        // claim the parent file's hundreds of megabytes.
        text: event.size_is_exact
          ? `${formatDuration(event.duration)} · ${formatSize(event.size)}`
          : formatDuration(event.duration),
      })
    );

    // No resolution badges. Only the stream actually searched is known here, so every row
    // claimed "Low" and nothing else — while the same clip downloads perfectly well in
    // high, because the player resolves the other resolution when asked. Being truthful
    // would cost a second search per camera-day against a recorder that is slow enough
    // already, and the choice belongs in the player, where it is offered and where it is
    // already known by the time it matters.
    if (!event.playable) {
      refs.facts.append(el("span", { class: "badge badge--error" }, "Unplayable"));
    }

    node.dataset.selected = selected;
    node.dataset.playable = String(Boolean(event.playable));
    node.setAttribute("aria-selected", selected);
    node.disabled = !event.playable;

    node.onclick = () => {
      this.dispatchEvent(new CustomEvent("event-selected", { detail: event, bubbles: true, composed: true }));
    };
  }

  // ------------------------------------------------------------ keyboard nav

  _onKeydown(keyEvent) {
    if (keyEvent.key !== "ArrowDown" && keyEvent.key !== "ArrowUp") return;
    const step = keyEvent.key === "ArrowDown" ? 1 : -1;
    const from = this._index.get(keyEvent.composedPath()[0]?.__key);
    if (from === undefined) return;
    let index = from + step;
    while (this._items[index] && !(this._items[index].type === "event" && this._items[index].event.playable)) index += step;
    const next = this._items[index];
    if (!next) return;
    keyEvent.preventDefault();
    const row = this._reveal(next.key, "nearest");
    row?.focus();
  }

  /** Reveal a recording without taking keyboard focus from the control that selected it. */
  focusEvent(id, block = "nearest") {
    this._reveal(id, block);
  }

  /**
   * Bring a row onto the page and scroll to it. Rows far from the viewport do not exist, so
   * this scrolls near it first, draws that part of the list, and then lets the browser place
   * the real row exactly as `scrollIntoView` always has.
   */
  _reveal(id, block) {
    const index = this._index?.get(id);
    if (index === undefined) return null;
    let row = this._rowNode(id);
    if (!row) {
      const offsets = this._layout();
      const height = this._height(this._items[index]);
      this.scrollTop = this._rowsTop() + offsets[index] - (this.clientHeight - height) / 2;
      this._renderWindow(true);
      row = this._rowNode(id);
    }
    row?.scrollIntoView({ block, inline: "nearest" });
    return row;
  }

  _rowNode(id) {
    for (const node of this._window.children) if (node.__key === id) return node;
    return null;
  }
}

// Guarded: Home Assistant may import this module more than once (after an
// update, or from a cached copy), and a duplicate define() throws and takes the
// whole panel down with it.
if (!customElements.get("reolink-event-list")) customElements.define("reolink-event-list", EventList);
