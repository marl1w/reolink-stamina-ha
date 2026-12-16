import { addDays, isoDate, parseIsoDate } from "./format.js";

/** The visible list is already newest first, with the user's filters applied. */
export const SEARCH_LIMIT = 2000;

export function searchScope(store, dates = null) {
  // Apply the overnight cutoff before the event cap. Otherwise today's daytime
  // recordings can push yesterday evening out of a busy multi-camera search.
  const overnight = dates && dates[0] !== dates[1];
  const clock = overnight && new Intl.DateTimeFormat("sv-SE", {
    timeZone: store.api.hass?.config?.time_zone, year: "numeric", month: "2-digit",
    day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
  const rows = new Map();
  for (const row of store.events) {
    if (clock && (clock.format(new Date(row.start)) >= dates[1] + " 05:00" ||
        clock.format(new Date(row.end)) < dates[0] + " 17:00")) continue;
    // A camera toggle may still be waiting for the next subscription.
    if (row.playable && store.isCameraSelected(row.entry_id, row.channel)) rows.set(row.id, row);
    if (rows.size === SEARCH_LIMIT) break;
  }
  return rows;
}

/** A patch can extend the last recording without changing its id. */
export function sameScope(before, after) {
  if (before.size !== after.size) return false;
  for (const [id, row] of before) {
    const current = after.get(id);
    if (!current || row.start !== current.start || row.end !== current.end) return false;
  }
  return true;
}

/** Keep the service's ranking and convert UTC seconds into recording offsets. */
export function rankedMatches(rows, matches) {
  const results = [];
  for (const match of matches) {
    const row = rows.get(match.id);
    if (!row || !Number.isFinite(match.at)) continue;
    const at = match.at * 1000;
    const start = Date.parse(row.start);
    if (at >= start && at < Date.parse(row.end)) {
      results.push({ row, match, seek: Math.floor((at - start) / 1000) });
    }
  }
  return results;
}

/**
 * Split ranked hits into what the service is confident about and the closest of the rest.
 * An older service sends no flag, and everything it returns counts as a match.
 */
export function splitMatches(hits) {
  const sure = [];
  const unsure = [];
  for (const hit of hits) (hit.match.confident === false ? unsure : sure).push(hit);
  return { sure, unsure };
}

const KIND_NAMES = { vehicle: "Vehicle", animal: "Animal", person: "Person", package: "Package", doorbell: "Visitor", face: "Face" };

/** The camera's own detection behind a labelled match, in the panel's words. */
export function matchLabel(match) {
  if (!match.label || !Array.isArray(match.kinds)) return "";
  return match.kinds.map((kind) => KIND_NAMES[kind]).filter(Boolean).join(", ");
}

// Load the calendar days the HA search filter needs, even from an empty Today view.
export function searchDates(query, zone, now = new Date()) {
  const phrase = query.toLowerCase().match(/\b(day before yesterday|yesterday night|last night|last evening|yesterday|today|tonight|this morning|this afternoon|this evening)\b/)?.[0];
  if (!phrase) return null;
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: zone }).format(now);
  const day = parseIsoDate(today);
  const yesterday = isoDate(addDays(day, -1));
  if (phrase === "last night" || phrase === "yesterday night") return [yesterday, today];
  const date = phrase === "day before yesterday" ? isoDate(addDays(day, -2))
    : phrase === "yesterday" || phrase === "last evening" ? yesterday : today;
  return [date, date];
}

export function loadSearchDates(store, [start, end], signal) {
  if (store.startDate !== start || store.endDate !== end) {
    store.setSearchRange(start, end);
  }
  return new Promise((resolve, reject) => {
    const finish = (error) => {
      clearTimeout(timer);
      store.removeEventListener("changed", check);
      signal.removeEventListener("abort", cancel);
      if (error) reject(error);
      else resolve();
    };
    const cancel = () => finish(new Error("Search interrupted"));
    const check = () => {
      if (signal.aborted || store.startDate !== start || store.endDate !== end) cancel();
      // The initial snapshot can precede the first "updating" patch.
      else if (store.buckets.size && [...store.buckets.values()].every(
        (bucket) => (bucket.loaded || bucket.error) && !bucket.updating
      )) finish();
    };
    const timer = setTimeout(cancel, 45000);
    store.addEventListener("changed", check);
    signal.addEventListener("abort", cancel);
    check();
  });
}
