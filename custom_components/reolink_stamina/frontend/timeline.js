import { sortTriggers, triggerMeta } from "./format.js";

export function timelineClocks({ language, time_format: format } = {}) {
  const locale = format === "system" ? undefined : language;
  const options = { hour: "numeric", minute: "2-digit" };
  if (format === "am_pm" || format === "24") options.hourCycle = format === "am_pm" ? "h12" : "h23";
  return {
    clock: new Intl.DateTimeFormat(locale, options),
    seconds: new Intl.DateTimeFormat(locale, { ...options, second: "2-digit" }),
    date: new Intl.DateTimeFormat(language, { month: "short", day: "numeric" }),
  };
}

// All arithmetic uses instants. A recorder can change UTC offset within one day.
export function cameraTrack(events, selected) {
  return events
    .filter((row) => row.entry_id === selected.entry_id && row.channel === selected.channel && row.playable)
    .map((row) => ({ row, start: Date.parse(row.start), end: Date.parse(row.end) }))
    .filter(({ start, end }) => end > start)
    .sort((a, b) => b.start - a.start);
}

/** Match the picker order, including selected cameras with no footage in this range. */
export function cameraLanes(store) {
  const groups = new Map();
  for (const row of store.events) {
    const key = store.cameraKey(row.entry_id, row.channel);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const lanes = [];
  for (const device of store.usableDevices) {
    const entry = device.entry_id;
    for (const camera of device.cameras) {
      if (!store.isCameraSelected(entry, camera.channel)) continue;
      const key = store.cameraKey(entry, camera.channel);
      const rows = cameraTrack(groups.get(key) || [], { entry_id: entry, channel: camera.channel });
      lanes.push({ key, entry_id: entry, channel: camera.channel, name: camera.name, rows, blocks: coverage(rows, store.allRecordings), hits: detectionHits(rows) });
    }
  }
  return lanes;
}

/** How many lanes the timeline draws: every selected camera, with footage or without. */
export function selectedCameraCount(store) {
  let count = 0;
  for (const device of store.usableDevices) {
    for (const camera of device.cameras) if (store.isCameraSelected(device.entry_id, camera.channel)) count++;
  }
  return count;
}

/** A lane this wide or wider shows each event's icon; a narrower one shows dots. */
export const LANE_DOT = 18;
/** The pitch a lane is given when the column is sized to fit the cameras. */
export const LANE_FIT = 22;
/** Wider than this and a lane only adds empty space. */
export const LANE_MAX = 32;
const LANE_RIGHT = 4;
const LANE_LEFT = 8;

/**
 * Where `count` side-by-side lanes go in a column `width` wide: `{start, pitch, thickness}`.
 *
 * Anchored to the right edge so the clock labels on the left keep a clear strip. `clear`
 * lists the strips to try keeping, widest first; the first that still leaves every lane wide
 * enough for its icon wins. When none does, the lanes take the whole column again and run
 * under the labels. Recording bars thicken with the room each lane has, and stay thin while
 * the markers are dots. `max` caps the pitch; a phone's full-screen timeline lifts it so the
 * lanes, and the fingers aiming at them, get all the width there is.
 */
export function laneLayout(width, count, clear = [], max = LANE_MAX) {
  let pitch = null;
  for (const reserve of clear) {
    const fits = (width - reserve - LANE_RIGHT) / count;
    if (fits >= LANE_DOT) {
      pitch = Math.min(max, fits);
      break;
    }
  }
  pitch ??= Math.max(1, Math.min(LANE_FIT, (width - LANE_LEFT - LANE_RIGHT) / count));
  const thickness = pitch < LANE_DOT ? Math.min(4, pitch * 0.65)
    : Math.min(max > LANE_MAX ? 14 : 10, Math.max(4, Math.round(pitch * 0.3)));
  return { start: width - LANE_RIGHT - count * pitch, pitch, thickness };
}

/** The column width that fits `count` lanes at full icon size beside a `reserve` label strip. */
export function lanesWidth(count, reserve) {
  return Math.ceil(reserve + count * LANE_FIT + LANE_RIGHT);
}

export function recordingAt(track, time) {
  // At a shared boundary the new segment owns the first frame.
  return track.find(({ start, end }) => start <= time && time < end);
}

/**
 * Which recording the ruler is drawn around. The one playing, if any; otherwise the one it
 * already showed, so that opening the timeline plays nothing and new rows do not move it.
 */
export function rulerRow(events, selected, previous) {
  if (selected?.playable) return selected;
  const playable = events.filter((row) => row.playable);
  return (
    playable.find((row) => row.id === previous?.id) ||
    playable.find((row) => row.entry_id === previous?.entry_id && row.channel === previous?.channel) ||
    playable[0] ||
    null
  );
}

const ZOOM_KEY = "reolink_stamina.timeline_zoom";
export const ZOOM_MINUTES = [1, 5, 15, 30, 60, 180, 360, 720];
const OPENING_ZOOM = 2;

export function readZoom() {
  try {
    const saved = localStorage.getItem(ZOOM_KEY);
    const zoom = Number(saved);
    return saved !== null && ZOOM_MINUTES[zoom] ? zoom : OPENING_ZOOM;
  } catch {
    return OPENING_ZOOM;
  }
}

export function saveZoom(zoom) {
  try {
    localStorage.setItem(ZOOM_KEY, String(zoom));
  } catch {
    // Private browsing or a full quota: the zoom simply starts over next time.
  }
}

/**
 * The bars to draw, as `{start, end}`. Events each keep their own, so their heights read as
 * durations; continuous footage joins only where files touch or overlap, so that whatever is
 * painted can be seeked to. `track` is newest first.
 */
export function coverage(track, continuous) {
  const blocks = [];
  for (const { start, end } of track) {
    // One long file can bridge several shorter files already on the track.
    let until = end;
    while (continuous && blocks.length && until >= blocks.at(-1).start) {
      until = Math.max(until, blocks.pop().end);
    }
    blocks.push({ start, end: until });
  }
  return blocks;
}

/**
 * Every detection on a track, newest first, as `{time, kind, row, offset, exact}`.
 *
 * `row.moments` holds the seconds into the row each kind fired. A kind without them (a cache
 * written before they were kept, or a flag only the recorder raised) is placed at the row's
 * start and marked inexact, so the ruler never claims a time it does not know. Scheduled
 * footage is not a detection, so it gets no hit.
 */
export function detectionHits(track) {
  const hits = [];
  for (const { start, end, row } of track) {
    const moments = row.moments || {};
    const kinds = new Set([...(row.kinds || row.triggers || []), ...Object.keys(moments)]);
    kinds.delete("timer");
    for (const kind of kinds) {
      const known = (moments[kind] || []).filter((offset) => Number.isFinite(offset) && offset >= 0);
      if (!known.length) hits.push({ time: start, kind, row, offset: 0, exact: false });
      for (const offset of known) {
        hits.push({ time: Math.min(start + offset * 1000, end - 1), kind, row, offset, exact: true });
      }
    }
  }
  return hits.sort((a, b) => b.time - a.time || triggerMeta(a.kind).rank - triggerMeta(b.kind).rank);
}

/**
 * Hits grouped into tags down the ruler. `top` maps an instant to pixels; a hit closer than
 * `spacing` to the first in the tag above joins it, and the tag then leads with its most
 * significant hit, the earliest of those. `first` and `last` are the pixel span the tag's
 * hits cover, `pos` its middle. Only hits between `min` and `max` are looked at: this runs
 * on every frame of a drag.
 */
export function detectionTags(hits, top, spacing, min = -Infinity, max = Infinity) {
  const tags = [];
  for (const hit of hits) {
    const pos = top(hit.time);
    // Newest first, so positions only grow from here.
    if (pos > max) break;
    if (pos < min) continue;
    let tag = tags.at(-1);
    if (!tag || pos - tag.first >= spacing) tags.push((tag = { first: pos, hits: [], kinds: [] }));
    else if (triggerMeta(hit.kind).rank > triggerMeta(tag.hit.kind).rank) {
      tag.hits.push(hit);
      tag.last = pos;
      continue;
    }
    tag.hit = hit;
    tag.hits.push(hit);
    tag.last = pos;
  }
  for (const tag of tags) {
    tag.pos = (tag.first + tag.last) / 2;
    tag.row = tag.hit.row;
    tag.kinds = sortTriggers(new Set(tag.hits.map((hit) => hit.kind)));
    tag.exact = tag.hits.every((hit) => hit.exact);
  }
  return tags;
}

/**
 * Where each tag's icon goes, as the pixel of its top edge: centred on its instants where it
 * can be, pushed apart where it cannot, and kept inside `0..height`. The connector drawn
 * from the bar is what keeps a pushed icon pointing at its time. Holds only for as many
 * tags as fit; `layoutTags` makes sure that is all it is given.
 */
export function placeTags(positions, size, height, gap = 2) {
  const tops = positions.map((pos) => pos - size / 2);
  for (let i = 0; i < tops.length; i++) {
    tops[i] = Math.max(tops[i], gap, i ? tops[i - 1] + size + gap : -Infinity);
  }
  for (let i = tops.length - 1; i >= 0; i--) {
    tops[i] = Math.min(tops[i], height - size - gap, i < tops.length - 1 ? tops[i + 1] - size - gap : Infinity);
  }
  return tops;
}

/**
 * The tags to draw in a view `height` pixels tall, each with its `top`. Hits closer than
 * `spacing` share a tag; where even that leaves more tags than the column can stack, the
 * spacing widens until they fit, so a busy stretch on a short screen becomes fewer, fuller
 * tags rather than icons piled on each other or pushed out of view.
 */
export function layoutTags(hits, top, { size, height, spacing = size + 2, gap = 2 }) {
  const room = Math.max(1, Math.floor((height - gap) / (size + gap)));
  let tags;
  for (let wide = spacing; ; wide *= 2) {
    tags = detectionTags(hits, top, wide, -size, height + size)
      .filter((tag) => tag.pos >= -size / 2 && tag.pos <= height + size / 2);
    if (tags.length <= room || wide > height * 4) break;
  }
  tags = tags.slice(0, room);
  const tops = placeTags(tags.map((tag) => tag.pos), size, height, gap);
  tags.forEach((tag, i) => (tag.top = tops[i]));
  return tags;
}

/** The configured pre-roll for a row in seconds, or a few seconds where it has none. */
export function leadFor(row) {
  const seconds = typeof row.pre_roll === "number" ? row.pre_roll : row.pre_roll?.seconds;
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 30) : 3;
}

/**
 * Where to open a hit's recording, in seconds into it, or `null` to leave it to the player.
 * A known instant opens just before itself, by the row's pre-roll, every time: asking the
 * player to find it again would hang on a second history lookup that can come back empty.
 * A hit whose time is not known opens the recording from where it always did.
 */
export function hitSeek(hit) {
  if (!hit.exact) return hit.row.all_recordings ? 0 : null;
  return Math.max(0, Math.floor(hit.offset - leadFor(hit.row)));
}

export function timeAt(center, pixelsBelow, msPerPixel) {
  return center - pixelsBelow * msPerPixel;
}
