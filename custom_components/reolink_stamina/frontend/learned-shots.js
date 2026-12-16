/**
 * Pure helpers for the AI search snapshots in "See what a camera has learned".
 *
 * Kept out of the sheet so they can be tested without a DOM.
 */

export const pad = (hour) => String(hour % 24).padStart(2, "0");

// Snapshots for the busiest few three-hour stretches, or for one hour picked on the chart.
const BAND_HOURS = 3;
const MOST_BANDS = 3;

/** The busiest three-hour bands of a learned clock, in clock order. */
export function busiestBands(clock, hours = BAND_HOURS, most = MOST_BANDS) {
  const bands = [];
  for (let start = 0; start < 24; start += hours) {
    const events = (clock || [])
      .filter((hour) => hour.hour >= start && hour.hour < start + hours)
      .reduce((sum, hour) => sum + hour.events, 0);
    if (events > 0) bands.push({ start, end: start + hours, events });
  }
  return bands
    .sort((left, right) => right.events - left.events)
    .slice(0, most)
    .sort((left, right) => left.start - right.start);
}

/** "Fri, Dec 12, 03:14" from a local ISO time, read as written rather than re-zoned. */
export function shotTime(iso) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(iso || "");
  if (!match) return "";
  const [, year, month, day, hour, minute] = match;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  const label = date.toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
  return `${label}, ${hour}:${minute}`;
}
