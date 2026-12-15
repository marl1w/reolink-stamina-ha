/**
 * Reolink Stamina — sidebar panel entry point.
 *
 * Registered by the integration via panel_custom, so this runs inside the Home
 * Assistant frontend with the real `hass` object: websocket calls, URL signing and
 * theming all go through Home Assistant directly, with no extra hop.
 */

import { adoptStyles, el, frameDebounce, icon } from "./dom.js";
import { SHARED } from "./theme.js";
import { ToolbarFold } from "./fold.js";
import { StaminaApi } from "./api.js";
import { shouldIntroduce } from "./whats-new.js";
import "./views/whats-new.js";
import { StaminaStore } from "./store.js";
import {
  GUTTER,
  LIST_MIN,
  PLAYER_MIN,
  clampPlayerWidth,
  openingPlayerWidth,
  readPlayerWidth,
  savePlayerWidth,
  TIMELINE_WIDTH,
  TIMELINE_KEY,
  TIMELINE_MAX,
  dockWidth,
  sharedWidth,
  splitFits,
  timelinePlacement,
  isPhone,
} from "./split.js";
import { rulerRow } from "./timeline.js";
import { forgetRoutesFromEarlierRelease } from "./playback/routes.js";
import "./views/device-picker.js";
import "./views/learned.js";
import "./views/toolbar.js";
import "./views/timeline.js";
import "./views/event-list.js";
import "./views/relevance-sheet.js";
import "./views/player.js";

const STYLES = /* css */ `
:host {
  display: flex;
  flex-direction: column;
  /* dvh rather than vh, which is what Home Assistant itself uses for a panel. On a phone
     the two differ by the height of the browser's own chrome, and a panel that much taller
     than the window is what put a scrollbar on a page with nothing to scroll. The vh line
     stays as the fallback for engines that do not know dvh. */
  height: 100vh;
  height: 100dvh;
  background: var(--rv-bg);
  overflow: hidden;
  /* Nothing here scrolls the page, so a swipe that runs past the end of a list should not
     rubber-band the whole panel away from under the status bar. */
  overscroll-behavior: none;
}

/*
 * No safe-area inset here, deliberately.
 *
 * The panel element sits in Home Assistant's own layout, and in the Companion app that
 * layout already starts below the status bar — so a header that also held itself off it
 * would be inset twice, which is exactly how it looked. The full-screen player below is
 * the opposite case and does need its own: a fixed position measures from the viewport,
 * so it escapes that offset and lands under the status bar on its own.
 */
.app-header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 8px 0 16px;
  height: var(--header-height, 56px);
  flex: 0 0 auto;
  background: var(--app-header-background-color, var(--rv-accent));
  color: var(--app-header-text-color, #fff);
  box-shadow: var(--rv-shadow);
  z-index: 4;
}
.app-header__title { font-size: 1.15rem; font-weight: 500; margin-left: 8px; }
/* Shorter on a phone, where the header is competing with the toolbar underneath it for the
   space the list wanted. Home Assistant's own default is 56px and it sets the variable, so
   this only ever narrows what it was given. */
@media (max-width: 700px) {
  .app-header { height: 44px; padding-right: 4px; }
  .app-header__title { font-size: 1.02rem; margin-left: 4px; }
}
.app-header .icon-btn { color: inherit; }
/* The menu button only exists on narrow screens, so it takes the space the header's
   own left padding was holding rather than adding to it. */
.app-header:has(.menu-btn:not([hidden])) { padding-left: 4px; }
.menu-btn[hidden] { display: none; }

.content { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; }

.split { flex: 1 1 auto; min-height: 0; display: flex; }
.pane-list { flex: 1 1 auto; min-width: 0; }

/*
 * Covering the screen is the default, and the side-by-side split the exception — the other
 * way round from how this used to read.
 *
 * Which one applies is data-layout on the host, set from the panel's own measured box
 * rather than a media query on the window: Home Assistant docks its sidebar outside the
 * panel, so the viewport is worth a couple of hundred pixels the panel never had. Taking
 * the overlay as the default is what makes that safe — it is the layout that works at any
 * size, so the moment before the first measurement, and any engine that cannot measure at
 * all, get a player that covers the screen rather than a split squeezed into a phone.
 */
.pane-player {
  position: fixed;
  inset: 0;
  z-index: 10;
  flex: 1 1 auto;
  display: flex;
  background: var(--rv-surface);
  /* Covering the screen means covering the notch and the home indicator too. The player
     is above even the panel's own header here, so nothing else is holding either off it,
     and its chrome is fixed at both edges: the clip's title would sit under the clock and
     the play button under the home indicator. */
  padding: var(--rv-safe-top) var(--rv-safe-right) var(--rv-safe-bottom) var(--rv-safe-left);
  animation: rv-slide-up 220ms var(--rv-ease) both;
}
.pane-player[hidden] { display: none; }
@keyframes rv-slide-up { from { opacity: 0; transform: translateY(16px); } to { opacity: 1; transform: none; } }

:host([data-layout="split"]) .pane-player {
  position: static;
  /* The lift above belongs to the overlay, which has a header to cover. Beside the list the
     pane covers nothing, and keeping it would outrank the toolbar's own stacking context and
     paint over an open popover hanging down from it -- z-index applies to a flex item whether
     or not it is positioned, so dropping position is not enough to drop the lift. */
  z-index: auto;
  /* The width the divider was left at. The panel keeps it inside its bounds, so the list
     always has room for a row; the fallback only stands in for the frame before it does. */
  flex: 0 0 var(--rv-player-width, 46%);
  min-width: 0;
  padding: 0;
  animation: rv-slide-in 220ms var(--rv-ease) both;
}
@keyframes rv-slide-in { from { opacity: 0; transform: translateX(12px); } to { opacity: 1; transform: none; } }

reolink-event-player { flex: 1 1 auto; min-width: 0; }

/* ------------------------------------------------------------------ timeline */

/* A column of its own before the list, wherever there is room for all three. */
.split { position: relative; }
reolink-recording-timeline {
  flex: 0 0 var(--rv-timeline-width, ${TIMELINE_WIDTH}px);
  box-sizing: border-box;
  border-right: 1px solid var(--rv-line);
}
/* Too narrow to dock: it floats over the list, which keeps its width and its place. */
:host([data-timeline="floating"][data-layout="split"]) reolink-recording-timeline {
  position: absolute; top: 0; bottom: 0; left: 0; width: ${TIMELINE_WIDTH}px; z-index: 3;
  box-shadow: var(--rv-shadow);
}
/* On a phone or a portrait window, a sheet under the list. In the flow while nothing is
   playing, so it takes a share of what the toolbar left rather than of the screen. */
:host([data-timeline][data-layout="overlay"]) .split { flex-direction: column; }
:host([data-timeline][data-layout="overlay"]) .pane-list { flex: 1 1 0; min-height: 0; }
:host([data-timeline][data-layout="overlay"]) reolink-recording-timeline {
  order: 1; flex: 0 0 45%; min-height: 0;
  padding-bottom: var(--rv-safe-bottom);
  border-right: none; border-top: 1px solid var(--rv-line);
}
/* A playing clip covers the screen, so the sheet has to come up with it. */
:host([data-timeline][data-layout="overlay"]) .split:has(> .pane-player:not([hidden])) reolink-recording-timeline {
  position: fixed; left: 0; right: 0; bottom: 0; height: 50dvh; z-index: 11;
  box-shadow: var(--rv-shadow);
}
:host([data-timeline][data-layout="overlay"]) .pane-player { bottom: 50dvh; padding-bottom: 0; }
/* Held sideways there is no height to share, so the drawer takes the left edge instead. */
@media (orientation: landscape) {
  :host([data-timeline][data-layout="overlay"]) .split { flex-direction: row; }
  :host([data-timeline][data-layout="overlay"]) reolink-recording-timeline {
    order: 0; flex-basis: var(--rv-drawer);
    border-top: none; border-right: 1px solid var(--rv-line);
  }
  :host([data-timeline][data-layout="overlay"]) .split:has(> .pane-player:not([hidden])) reolink-recording-timeline {
    top: 0; right: auto; height: auto; width: calc(var(--rv-drawer) + var(--rv-safe-left));
    padding-top: var(--rv-safe-top); padding-left: var(--rv-safe-left);
  }
  :host([data-timeline][data-layout="overlay"]) .pane-player {
    bottom: 0; left: calc(var(--rv-drawer) + var(--rv-safe-left));
    padding-left: 0; padding-bottom: var(--rv-safe-bottom);
  }
  /* A phone held sideways is 844 wide and a 16:9 picture under the player's chrome is about
     460 of it, so the drawer can take the rest: wide enough for ten lanes with their icons
     instead of ten rows of dots. */
  :host([data-phone]) { --rv-drawer: clamp(${TIMELINE_WIDTH}px, 38vw, 320px); }
}
:host { --rv-drawer: ${TIMELINE_WIDTH}px; }

/*
 * A phone with the timeline open and nothing playing: the timeline is the view, the whole of
 * what the toolbar leaves. A 45% sheet under the list gave ten lanes about 300px of ruler,
 * too little to aim a finger at. The list keeps its box underneath, hidden rather than
 * removed, so its scroll position and measured rows are where they were when the timeline
 * is closed again. Playing goes back to the drawer above, beside or under the picture.
 */
:host([data-phone][data-timeline]) .split:not(:has(> .pane-player:not([hidden]))) reolink-recording-timeline {
  position: absolute; inset: 0; z-index: 3; flex: none;
  border: none; padding: 0 var(--rv-safe-right) var(--rv-safe-bottom) var(--rv-safe-left);
}
:host([data-phone][data-timeline]) .split:not(:has(> .pane-player:not([hidden]))) .pane-list { visibility: hidden; }

/* ------------------------------------------------------------------- divider */

/*
 * The line between the panes, and the handle it doubles as.
 *
 * It stands in for the border the player pane used to draw, so the seam looks the same when
 * nobody goes near it — what is new is the grip in the middle of it, which is there to say
 * the seam can be dragged at all. A hairline is too thin to aim at, so the hit area is the
 * whole ${GUTTER} pixels and the line is drawn down the middle of it.
 */
.gutter {
  flex: 0 0 ${GUTTER}px;
  position: relative;
  align-self: stretch;
  cursor: col-resize;
  /* A drag here is a drag, not the start of a scroll of the list behind it. */
  touch-action: none;
}
.timeline-grip { position:absolute; top:0; bottom:0; z-index:2;
  left:calc(var(--rv-timeline-width) - 5px); width:${GUTTER}px; }
.gutter[hidden] { display: none; }
.gutter::before,
.gutter::after {
  content: "";
  position: absolute;
  left: 50%;
  pointer-events: none;
}
.gutter::before { top: 0; bottom: 0; width: 1px; transform: translateX(-50%); background: var(--rv-line); }
.timeline-grip[dragging] { z-index:5; will-change:transform; }
.timeline-grip[dragging]::before {
  width:2px; background:var(--rv-accent); box-shadow:0 0 0 1px var(--rv-surface);
}
.gutter::after {
  top: 50%;
  /* Centred by transform rather than by a margin, so growing on hover grows both ways and
     the grip stays where the eye left it. */
  transform: translate(-50%, -50%);
  width: 4px;
  height: 34px;
  border-radius: var(--rv-radius-pill);
  background: color-mix(in srgb, var(--rv-text) 28%, transparent);
  transition: background 140ms var(--rv-ease), height 140ms var(--rv-ease);
}
.gutter:hover::after,
.gutter:focus-visible::after,
.gutter[dragging]::after {
  height: 56px;
  background: var(--rv-accent);
}

/*
 * While the divider is being dragged, the pointer is over the list and the player rather
 * than over the handle — so the cursor and the ban on selecting text belong to the panel
 * for the length of the drag, or the first pull sweeps a selection across the rows.
 */
:host([resizing]) { cursor: col-resize; user-select: none; -webkit-user-select: none; }
`;

class ReolinkStaminaPanel extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    adoptStyles(this.shadowRoot, SHARED + STYLES);
    this._built = false;
    this._store = null;
    this._render = frameDebounce(() => this._doRender());
    /** The panel's own box, which decides between the split and the overlay. */
    this._panelWidth = 0;
    this._panelHeight = 0;
    this._layoutSplit = false;
    /** The width the divider was dragged to, or null for the opening one. */
    this._playerWidth = readPlayerWidth();
    /** A width dragged to in this visit, and the one remembered from earlier visits. */
    this._timelineWidth = null;
    this._timelineSaved = readPlayerWidth(TIMELINE_KEY);
    /** And the width that is actually applied, which is that one held inside the bounds. */
    this._appliedWidth = 0;
    this._onKeydown = (event) => {
      if (event.key !== "Escape") return;
      // While the player fills the screen, Escape is how you come back out of it — the
      // browser handles that, and closing the clip as well would be one press too many.
      if (document.fullscreenElement || document.webkitFullscreenElement) return;
      // A floating timeline is the thing on top, so it goes first. A docked one stays.
      if (this.dataset.timeline === "floating") this._store.toggleTimeline();
      else if (this._store?.selectedEventId) this._closePlayer();
    };
  }

  connectedCallback() {
    this._store?.reconnect();
    this.addEventListener("keydown", this._onKeydown);
    this._watchSize();
  }

  disconnectedCallback() {
    this.removeEventListener("keydown", this._onKeydown);
    this._sizeObserver?.disconnect();
    this._sizeObserver = null;
    this._store?.destroy();
  }

  set hass(hass) {
    this._hass = hass;
    if (this._api) this._api.hass = hass;
    this._syncMenuButton();
    if (!this._store) this._start();
  }

  get hass() {
    return this._hass;
  }

  set narrow(narrow) {
    this._narrow = narrow;
    this._syncMenuButton();
  }

  set panel(panel) {
    this._panel = panel;
    // Home Assistant sets `hass` and `panel` in whichever order it likes, and the version
    // lives on this one while the introduction is triggered by the other. Whichever lands
    // second has to be the one that asks, or the check runs against an undefined version,
    // decides there is nothing to say, and records this release as already seen.
    this._maybeIntroduce();

    // The integration's own version, handed over with the panel registration. Anything this
    // browser learned about how a recording reaches it was learned from a different build's
    // conversions, so an update starts that question again rather than carrying an answer a
    // release may have just fixed. Cheap, and idempotent: this setter can run more than once.
    forgetRoutesFromEarlierRelease(panel?.config?.version);
  }

  async _start() {
    this._api = new StaminaApi(this._hass);
    this._store = new StaminaStore(this._api);
    this._store.addEventListener("changed", () => this._render());
    this._build();
    await this._store.init();
    this._storeReady = true;
    this._render();
    this._maybeIntroduce();
  }

  /**
   * Say what the panel can do, once per release.
   *
   * After the first render rather than before it: an introduction over a blank panel is a
   * dialog about nothing, and the list behind it is most of what the words refer to.
   */
  _maybeIntroduce() {
    const version = this._panel?.config?.version;
    // Both halves have to be here. Without the store there is nothing to compare against;
    // without the version there is nothing to compare — and answering early would answer
    // "no" and then remember having done so.
    if (!this._storeReady || !version || this._introduced) return;
    this._introduced = true;

    if (!shouldIntroduce(this._store.seenVersion, version, this._store.returning)) {
      // Nothing to say, but remember where this browser got to — otherwise the *next*
      // release would look like a first install and stay silent for ever.
      this._store.markIntroduced(version);
      return;
    }
    this._whatsNew.open(version);
  }

  /**
   * Go to this integration's own page in Home Assistant.
   *
   * Pushing the path and announcing it, which is how Home Assistant's router is told to
   * follow a link from inside a panel: it listens for `location-changed` rather than
   * watching the history. A plain assignment would work too and would reload the whole
   * frontend to get somewhere two clicks away.
   */
  _openSettings() {
    const path = "/config/integrations/integration/reolink_stamina";
    history.pushState(null, "", path);
    window.dispatchEvent(
      new CustomEvent("location-changed", { bubbles: true, composed: true, detail: { replace: false } })
    );
  }

  _build() {
    if (this._built) return;

    // Home Assistant does not put a toolbar around a custom panel, so the sidebar
    // toggle has to live here or there is no way back to the sidebar on a phone.
    // Firing `hass-toggle-menu` is what <ha-menu-button> does; going through the
    // event instead of the element keeps this working even when that element has
    // not been loaded into the frontend yet.
    this._menuBtn = el(
      "button",
      {
        class: "icon-btn menu-btn",
        title: "Menu",
        hidden: true,
        onclick: () => {
          this.dispatchEvent(
            new CustomEvent("hass-toggle-menu", { bubbles: true, composed: true })
          );
        },
      },
      icon("mdi:menu")
    );

    const header = el(
      "header",
      { class: "app-header" },
      this._menuBtn,
      el("div", { class: "app-header__title", text: "Reolink Stamina" }),
      el("div", { class: "spacer" }),
      // Beside the name of the thing it introduces, which is where somebody looks for
      // "what is this". A sparkle rather than a question mark: this is what the panel can
      // do, not a help desk.
      el(
        "button",
        {
          class: "icon-btn",
          title: "Settings",
          "aria-label": "Reolink Stamina settings",
          onclick: () => this._openSettings(),
        },
        icon("mdi:cog-outline")
      ),
      el(
        "button",
        {
          class: "icon-btn",
          title: "What this panel can do",
          "aria-label": "What this panel can do",
          onclick: () => this._whatsNew?.open(this._panel?.config?.version),
        },
        icon("mdi:star-four-points-outline")
      )
    );

    // Setup view
    this._picker = el("reolink-device-picker", { class: "scroll", style: { overflow: "auto", flex: "1" } });
    // Raised from a camera row rather than handled there: the picker knows which camera was
    // asked about and nothing else, and the sheet needs the api the panel already holds.
    this._picker.addEventListener("show-learned", (event) => {
      this._learned.api = this._api;
      this._learned.open({
        title: event.detail.camera.name,
        eyebrow: event.detail.device.name,
        targets: [{ entryId: event.detail.device.entry_id, channel: event.detail.camera.channel }],
      });
    });

    // Main view
    this._toolbar = el("reolink-stamina-toolbar");
    this._toolbar.addEventListener("show-learned-all", () => {
      const cameras = this._store.cameras;
      const names = new Map(
        this._store.devices.flatMap((device) =>
          device.cameras.map((camera) => [`${device.entry_id}|${camera.channel}`, camera.name])
        )
      );
      this._learned.api = this._api;
      this._learned.open({
        title: `${cameras.length} cameras`,
        eyebrow: "Everything selected",
        targets: cameras.map((camera) => ({ entryId: camera.entry_id, channel: camera.channel })),
        names,
      });
    });
    this._list = el("reolink-event-list", { class: "pane-list scroll" });
    this._list.addEventListener("show-relevance", (event) => {
      this._relevance.store = this._store;
      this._relevance.open(event.detail.event);
    });
    this._player = el("reolink-event-player");
    this._playerPane = el("div", { class: "pane-player", hidden: true }, this._player);

    // The divider between them. A separator rather than a decoration, so it can be moved from
    // the keyboard as well as dragged, and a double-click puts it back where it started.
    this._gutter = el("div", {
      class: "gutter",
      role: "separator",
      "aria-orientation": "vertical",
      "aria-label": "Resize the player",
      tabindex: "0",
      hidden: true,
      onpointerdown: (event) => this._onGutterDown(event),
      onkeydown: (event) => this._onGutterKey(event),
      ondblclick: () => this._setPlayerWidth(null),
    });

    // Reading down the list folds the toolbar away; a flick back up brings it back. Whether
    // that attribute means anything is the toolbar's CSS to decide — on a wide screen there
    // is room for both. Passive, so this can never hold up a scroll.
    this._fold = new ToolbarFold();
    this._collapsed = false;
    this._list.addEventListener("scroll", () => this._onListScroll(), { passive: true });

    this._list.addEventListener("event-selected", (event) => {
      this._timeline.reveal();
      this._store.selectEvent(event.detail.id);
    });
    this._player.addEventListener("close-player", () => this._closePlayer());
    this._player.addEventListener("step-event", (event) => {
      if (this._store.stepEvent(event.detail)) {
        this._list.focusEvent(this._store.selectedEventId);
      }
    });

    this._timeline = el("reolink-recording-timeline", { hidden: true });
    this._timelineGrip = el("div", {
      class: "gutter timeline-grip", role: "separator", tabindex: "0", hidden: true,
      "aria-orientation": "vertical", "aria-label": "Resize the timeline",
      onpointerdown: (event) => this._onGutterDown(event),
      onkeydown: (event) => this._onGutterKey(event),
      ondblclick: () => this._setTimelineWidth(null),
    });
    this._timeline.addEventListener("timeline-seek", ({ detail: { row, seek } }) => {
      this._pendingSeek = { id: row.id, seek };
      this._store.selectEvent(row.id);
    });
    this._timeline.addEventListener("timeline-close", () => this._store.toggleTimeline());
    this._timeline.addEventListener("timeline-goto", ({ detail }) => this._store.goTo(detail));
    this._player.addEventListener("playback-position", ({ detail }) => {
      this._position = detail;
      this._timeline.position(detail.id, detail.seconds);
    });
    this._split = el("div", { class: "split" }, this._timeline, this._timelineGrip, this._list, this._gutter, this._playerPane);
    // Built with the panel but only ever shown deliberately: it costs one element and one
    // listener, and lazily creating it would mean the toolbar's way back to it could open
    // nothing on a slow first click.
    this._learned = el("reolink-learned-sheet");
    this._relevance = el("reolink-relevance-sheet");
    this._whatsNew = el("reolink-stamina-whats-new");
    this._whatsNew.addEventListener("seen", () => {
      this._store?.markIntroduced(this._panel?.config?.version);
    });

    this._main = el("div", { class: "content" }, this._toolbar, this._split);

    this._body = el("div", { class: "content" });
    // Both dialogs live outside the swapped body. The camera picker *replaces* the main
    // content rather than sitting beside it, so anything parented to that content is not in
    // the document while the picker is up — which is why the introduction could not be opened
    // from the setup page at all.
    this.shadowRoot.append(header, this._body, this._learned, this._relevance, this._whatsNew);
    this._built = true;
    this._syncMenuButton();
    // The panel may well have been measured before there was anything to lay out.
    this._applyLayout();
  }

  /**
   * Show the sidebar toggle only when the sidebar is out of reach: on a narrow screen,
   * or when the user has collapsed it on a wide one. Kept out of `_doRender` because
   * `hass` is reassigned on every state change and this must not drag a full re-render
   * of the timeline along with it.
   */
  _syncMenuButton() {
    if (!this._menuBtn) return;
    this._menuBtn.hidden = !(this._narrow || this._hass?.dockedSidebar === "always_hidden");
  }

  // ------------------------------------------------------------------ the divider

  /**
   * Follow the panel's own size, which is what decides the layout.
   *
   * Its box rather than the window's: the sidebar is docked outside the panel, so the two
   * differ by however wide it is, and a split is only worth opening if the panel itself has
   * the room. Measuring the panel and not the split is also what keeps a drag from feeding
   * back into this — dragging the divider changes the panes' widths and never the panel's.
   */
  _watchSize() {
    if (this._sizeObserver || typeof ResizeObserver === "undefined") return;
    this._sizeObserver = new ResizeObserver((entries) => {
      const box = entries[entries.length - 1].contentRect;
      this._panelWidth = box.width;
      this._panelHeight = box.height;
      this._applyLayout();
    });
    this._sizeObserver.observe(this);
  }

  /** Side by side, or the player over the list — and if side by side, how wide. */
  _applyLayout() {
    this._layoutSplit = splitFits(this._panelWidth, this._panelHeight);
    this.dataset.layout = this._layoutSplit ? "split" : "overlay";
    this._phone = isPhone(this._panelWidth, this._panelHeight);
    if (this._phone) this.dataset.phone = "";
    else delete this.dataset.phone;
    if (!this._built) return;
    this._syncTimeline();
    this._syncGutter();
    if (this._layoutSplit) this._applyPlayerWidth();
  }

  /** The divider is only there when there are two panes for it to be between. */
  _syncGutter() {
    this._gutter.hidden = !this._layoutSplit || this._playerPane.hidden;
  }

  /** Open or closed is the store's to say; docked or floating is the panel's size. */
  _syncTimeline() {
    const placement = timelinePlacement(this._store?.timeline, this._panelWidth, this._panelHeight);
    if (placement) this.dataset.timeline = placement;
    else delete this.dataset.timeline;
    this._timeline.hidden = !placement;
    this._timelineGrip.hidden = placement !== "docked";
    if (placement === "docked") {
      const width = dockWidth(this._timelineDesired, this._panelWidth);
      this._split.style.setProperty("--rv-timeline-width", width + "px");
      this._timelineGrip.setAttribute("aria-valuenow", width);
      this._timelineGrip.setAttribute("aria-valuemin", TIMELINE_WIDTH);
      this._timelineGrip.setAttribute("aria-valuemax", dockWidth(TIMELINE_MAX, this._panelWidth));
    }
    // The player's compact chrome is for when the sheet has taken half its screen.
    this._player.toggleAttribute("timeline", Boolean(placement) && !this._layoutSplit);
    // On a phone the timeline is the whole view until something plays.
    this._timeline.phone = Boolean(placement) && this._phone;
    this._timeline.full = Boolean(placement) && this._phone && this._playerPane.hidden;
  }

  /**
   * The docked timeline's width before the panel's bounds: the one it was dragged to, or,
   * until it has been, one wide enough for every selected camera's icons.
   */
  get _timelineDesired() {
    // A remembered width may be wider than the cameras need, never narrower: every visit
    // opens with the clock clear and each camera's icons showing. Narrower is a drag away.
    const fit = this._timeline.fitWidth(this._store, this._hass?.locale);
    return this._timelineWidth ?? Math.max(fit, this._timelineSaved ?? 0);
  }

  /** The space the list and player share. */
  get _sharedWidth() {
    return sharedWidth(this._panelWidth, this._panelHeight, this._store?.timeline, this._timelineDesired);
  }

  /**
   * Put the current width on the split, held inside what the panel can give.
   *
   * The dragged width is kept as it was asked for rather than overwritten by the clamp, so
   * that narrowing the window and widening it again gives the picture its size back instead
   * of leaving it at whatever the narrow window could spare.
   */
  _applyPlayerWidth() {
    const total = this._sharedWidth;
    const width = clampPlayerWidth(this._playerWidth ?? openingPlayerWidth(total), total);
    this._appliedWidth = width;
    this._split.style.setProperty("--rv-player-width", `${width}px`);
    this._gutter.setAttribute("aria-valuenow", String(width));
    this._gutter.setAttribute("aria-valuemin", String(PLAYER_MIN));
    this._gutter.setAttribute("aria-valuemax", String(Math.max(PLAYER_MIN, total - LIST_MIN)));
  }

  /**
   * Move the divider. `null` puts the player back to the width it opens at.
   *
   * `remember` is off for the frames of a drag: the width worth writing down is the one it
   * was let go at, not the couple of hundred it passed through on the way.
   */
  _setPlayerWidth(width, { remember = true } = {}) {
    this._playerWidth = width === null ? null : clampPlayerWidth(width, this._sharedWidth);
    if (remember) savePlayerWidth(this._playerWidth);
    this._applyPlayerWidth();
  }

  _setTimelineWidth(width) {
    this._timelineWidth = width === null ? null : dockWidth(width, this._panelWidth);
    this._timelineSaved = this._timelineWidth;
    savePlayerWidth(this._timelineWidth, TIMELINE_KEY);
    this._syncTimeline();
    this._applyPlayerWidth();
  }

  /**
   * Drag the divider.
   *
   * The pointer is captured, so the rest of the drag is reported here however far it strays
   * over the list or the video — and dragging left widens the player, which is the pane on
   * the right. Focus follows the grab so the arrow keys can finish the job; `:focus-visible`
   * means that costs a mouse user no focus ring.
   */
  _onGutterDown(event) {
    if (event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    const grip = event.currentTarget;
    const timeline = grip === this._timelineGrip;
    const startX = event.clientX;
    const startWidth = Number(grip.getAttribute("aria-valuenow"));
    grip.setPointerCapture(event.pointerId);
    grip.focus({ preventScroll: true });
    grip.toggleAttribute("dragging", true);
    this.toggleAttribute("resizing", true);

    // Preview the edge on its own layer. Changing either pane's width during
    // the drag makes the timeline, list and player all reflow on every move.
    let frame = null;
    let preview = startWidth;
    const move = (moved) => {
      if (moved.pointerId !== event.pointerId) return;
      const delta = moved.clientX - startX;
      if (!timeline) return this._setPlayerWidth(startWidth - delta, { remember: false });
      preview = dockWidth(startWidth + delta, this._panelWidth);
      frame ??= requestAnimationFrame(() => {
        frame = null;
        grip.style.transform = `translate3d(${preview - startWidth}px,0,0)`;
      });
    };
    const done = (end) => {
      if (end.pointerId !== event.pointerId) return;
      grip.removeEventListener("pointermove", move);
      grip.removeEventListener("pointerup", done);
      grip.removeEventListener("pointercancel", done);
      grip.removeEventListener("lostpointercapture", done);
      grip.removeAttribute("dragging");
      this.removeAttribute("resizing");
      if (!timeline) return savePlayerWidth(this._playerWidth);
      cancelAnimationFrame(frame);
      grip.style.removeProperty("transform");
      if (end.type === "pointerup" && end.clientX !== startX) {
        this._setTimelineWidth(startWidth + end.clientX - startX);
      }
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", done);
    grip.addEventListener("pointercancel", done);
    grip.addEventListener("lostpointercapture", done);
  }

  _onGutterKey(event) {
    const grip = event.currentTarget;
    const timeline = grip === this._timelineGrip;
    const step = (event.shiftKey ? 64 : 16) * (timeline ? 1 : -1);
    const current = Number(grip.getAttribute("aria-valuenow"));
    const width = {
      ArrowLeft: current - step, ArrowRight: current + step,
      Home: Number(grip.getAttribute("aria-valuemin")), End: Number(grip.getAttribute("aria-valuemax")),
    }[event.key];
    if (width === undefined) return;
    event.preventDefault();
    if (timeline) this._setTimelineWidth(width);
    else this._setPlayerWidth(width);
  }

  /**
   * Give the list the screen while it is being read.
   *
   * The decision itself is `fold.js`; all that happens here is handing it a position and
   * putting the answer on the toolbar. Guarded against restating an answer that has not
   * changed, because a scroll reports several times a frame and toggling the attribute is
   * what drives the transition.
   */
  _onListScroll() {
    const collapsed = this._fold.update(this._list.scrollTop);
    if (this._collapsed === collapsed) return;
    this._collapsed = collapsed;
    this._toolbar.toggleAttribute("collapsed", collapsed);
  }

  _closePlayer() {
    this._store.selectEvent(null);
  }

  /** The camera and instant on screen: the playhead, or else the timeline's ruler. */
  _whereAmI() {
    const store = this._store;
    const playing = store?.selectedEvent;
    if (playing) {
      const seconds = this._position?.id === playing.id ? this._position.seconds : 0;
      return { entry_id: playing.entry_id, channel: playing.channel, time: Date.parse(playing.start) + seconds * 1000, playing: true };
    }
    const shown = store?.timeline ? this._timeline.row : null;
    const time = this._timeline.centerTime;
    if (!shown || !Number.isFinite(time)) return null;
    const lane = this._timeline.laneAt?.() || { entry_id: shown.entry_id, channel: shown.channel };
    return { entry_id: lane.entry_id, channel: lane.channel, time, playing: false };
  }

  _doRender() {
    const store = this._store;
    if (!this.isConnected || !store || !this._built) return;

    // Swap between the setup view and the timeline.
    const showSetup = !store.setupDone;
    const wanted = showSetup ? this._picker : this._main;
    if (this._body.firstElementChild !== wanted) {
      this._body.replaceChildren(wanted);
    }

    if (showSetup) {
      this._picker.store = store;
      return;
    }

    this._toolbar.store = store;
    this._list.store = store;

    // Player follows the selection. A selection can disappear when filters change,
    // in which case the player closes rather than showing a clip that is no longer
    // in the list.
    store.whereAmI ??= () => this._whereAmI();
    // Back from a switch between detections and every recording, at the same instant.
    const resumed = store.resumed;
    if (resumed) {
      store.resumed = null;
      if (resumed.seek !== null || resumed.play) this._pendingSeek = { id: resumed.id, seek: resumed.seek, center: true };
      if (!resumed.play) this._rulerAt = resumed.id;
    }
    const selected = store.selectedEvent;
    if (!selected) this._pendingSeek = this._rulerAt ? this._pendingSeek : null;
    this._playerPane.hidden = !selected;
    this._applyLayout();
    const parked = this._rulerAt && !selected ? store.events.find((row) => row.id === this._rulerAt) : null;
    this._rulerAt = null;
    const ruler = store.timeline ? parked || rulerRow(store.events, selected, this._timeline.row) : null;
    this._timeline.update(store, ruler, selected?.id, this._hass?.locale, this._pendingSeek);
    this._player.store = store;
    this._player.api = this._api;
    if (selected) {
      const pending = this._pendingSeek?.id === selected.id ? this._pendingSeek : null;
      this._pendingSeek = null;
      this._player.setEvent(selected, pending?.seek ?? null);
      this._player.syncFromStore();
      // Opening the player changes the list width and can rewrap the rows.
      if (pending) this._list.focusEvent(selected.id, "center");
    } else {
      this._player.setEvent(null);
    }
  }
}

// Guarded: Home Assistant may import this module more than once (after an
// update, or from a cached copy), and a duplicate define() throws and takes the
// whole panel down with it.
if (!customElements.get("reolink-stamina-panel")) customElements.define("reolink-stamina-panel", ReolinkStaminaPanel);
