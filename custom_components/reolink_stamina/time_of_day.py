"""Read time-of-day phrases out of a visual search and clip windows to them."""

from __future__ import annotations

import datetime as dt
from functools import lru_cache
from itertools import pairwise
import re
import string
from typing import Any

# Local minutes since midnight. An end at or before its start wraps past midnight.
PERIODS: dict[str, tuple[int, int]] = {
    "early morning": (5 * 60, 8 * 60),
    "late morning": (9 * 60, 12 * 60),
    "morning": (5 * 60, 12 * 60),
    "midday": (11 * 60, 13 * 60),
    "noon": (11 * 60, 13 * 60),
    "lunchtime": (11 * 60, 14 * 60),
    "early afternoon": (12 * 60, 15 * 60),
    "late afternoon": (15 * 60, 18 * 60),
    "afternoon": (12 * 60, 18 * 60),
    "early evening": (17 * 60, 19 * 60),
    "late evening": (20 * 60, 23 * 60),
    "evening": (17 * 60, 21 * 60),
    "late night": (0, 5 * 60),
    "midnight": (23 * 60, 1 * 60),
    "overnight": (21 * 60, 5 * 60),
    "nighttime": (21 * 60, 5 * 60),
    "night": (21 * 60, 5 * 60),
    "dawn": (5 * 60, 7 * 60),
    "sunrise": (5 * 60, 7 * 60),
    "dusk": (18 * 60, 21 * 60),
    "sunset": (18 * 60, 21 * 60),
    "daytime": (7 * 60, 19 * 60),
}
_ALIASES = {
    "night time": "nighttime",
    "day time": "daytime",
    "during the day": "daytime",
    "lunch time": "lunchtime",
}
_LEAD = r"(?:(?:in|during|at|around|by|this|the|of|over)\s+)*"
_NAMES = "|".join(
    sorted((re.escape(name) for name in (*PERIODS, *_ALIASES)), key=len, reverse=True)
)
_NAMED = re.compile(rf"\b{_LEAD}(?P<name>{_NAMES})s?\b")
_HOUR = r"(\d{1,2})(?::(\d{2}))?\s*(am|pm)?"
_BETWEEN = re.compile(rf"\b(?:between|from)\s+{_HOUR}\s+(?:and|to|-)\s+{_HOUR}\b")
_BOUND = re.compile(rf"\b(?P<side>after|before|since|until)\s+{_HOUR}\b")
_JOINER = re.compile(r"(?:\s+(?:or|and))+$|^(?:(?:or|and)\s+)+|^(?:or|and)$")


def _minutes(hour: str, minute: str | None, meridiem: str | None, other: str | None) -> int | None:
    value, extra = int(hour), int(minute or 0)
    # "between 3 and 5pm" borrows the meridiem of its partner.
    meridiem = meridiem or other
    if extra > 59 or value > 23 or (meridiem and not 1 <= value <= 12):
        return None
    if meridiem == "pm" and value != 12:
        value += 12
    elif meridiem == "am" and value == 12:
        value = 0
    return value * 60 + extra


def parse_time_of_day(query: str) -> tuple[str, list[tuple[int, int]]]:
    """Return the query without its time phrases and the local ranges they name."""
    # Only English keywords need folding. Unicode lowercasing can change string length
    # (for example dotted capital I), shifting the slices into the original query.
    text = query.translate(str.maketrans(string.ascii_uppercase, string.ascii_lowercase))
    ranges: list[tuple[int, int]] = []
    spans: list[tuple[int, int]] = []
    for match in _BETWEEN.finditer(text):
        h1, m1, p1, h2, m2, p2 = match.groups()
        first, last = _minutes(h1, m1, p1, p2), _minutes(h2, m2, p2, p1)
        # A bare "between 3 and 5" is more likely a count than a time.
        if not (p1 or p2 or m1 or m2):
            continue
        if first is not None and last is not None and first != last:
            ranges.append((first, last))
            spans.append(match.span())
    for match in _BOUND.finditer(text):
        if any(a <= match.start() < b for a, b in spans):
            continue
        side, hour, minute, meridiem = match.groups()
        value = _minutes(hour, minute, meridiem, None)
        if (
            value is None
            or not (meridiem or minute)
            or (value == 0 and side in ("before", "until"))
        ):
            continue
        # Open bounds stop at midnight; "after 10pm" means late that evening.
        ranges.append((value, 0) if side in ("after", "since") else (0, value))
        spans.append(match.span())
    for match in _NAMED.finditer(text):
        if any(a <= match.start() < b for a, b in spans):
            continue
        name = match["name"]
        ranges.append(PERIODS[_ALIASES.get(name, name)])
        spans.append(match.span())
    if not ranges:
        return query.strip(), []
    kept, cursor = [], 0
    for start, end in sorted(spans):
        kept.append(query[cursor:start])
        cursor = end
    kept.append(query[cursor:])
    cleaned = " ".join(" ".join(kept).split())
    # Drop joiners left behind by "morning or evening" and trailing punctuation.
    cleaned = _JOINER.sub("", cleaned).strip(" ,.;-")
    return cleaned, ranges


@lru_cache(maxsize=512)
def _local_bounds(day: dt.date, start: int, end: int, zone: dt.tzinfo) -> list[tuple[int, int]]:
    """Intersect wall-clock ranges with each constant-offset part of the local day."""
    midnight = dt.datetime.combine(day, dt.time(), zone)
    first = int(midnight.timestamp())
    stop = int((midnight + dt.timedelta(days=1)).timestamp())
    # Mapping an ambiguous or missing wall time directly to a timestamp would lose
    # the second occurrence in autumn or include a different hour in spring.
    cuts = [first, stop]
    if stop - first != 86400:
        low, high = first, stop
        offset = dt.datetime.fromtimestamp(first, zone).utcoffset()
        while high - low > 1:
            mid = (low + high) // 2
            if dt.datetime.fromtimestamp(mid, zone).utcoffset() == offset:
                low = mid
            else:
                high = mid
        cuts.insert(1, high)
    periods = [(start, end)] if end > start else [(start, 1440), (0, end)]
    pieces = []
    for low, high in pairwise(cuts):
        local = dt.datetime.fromtimestamp(low, zone)
        origin = low - (local.hour * 3600 + local.minute * 60 + local.second)
        for begin, finish in periods:
            pieces.append((max(low, origin + begin * 60), min(high, origin + finish * 60)))
    return pieces


def clip_window(
    window: dict[str, Any], ranges: list[tuple[int, int]], zone: dt.tzinfo
) -> dict[str, Any] | None:
    """Keep the longest stretch of an inclusive window that falls inside a range."""
    first, last = window["start"], window["end"]
    begin = dt.datetime.fromtimestamp(first, zone).date()
    stop = dt.datetime.fromtimestamp(last, zone).date()
    pieces = []
    day = begin
    while day <= stop:
        for start, end in ranges:
            for low, high in _local_bounds(day, start, end, zone):
                low, high = max(first, low), min(last, high - 1)
                if low <= high:
                    pieces.append((low, high))
        day += dt.timedelta(days=1)
    if not pieces:
        return None
    merged: list[list[int]] = []
    for low, high in sorted(pieces):
        if merged and low <= merged[-1][1] + 1:
            merged[-1][1] = max(merged[-1][1], high)
        else:
            merged.append([low, high])
    # The index needs one window per recording, so pick its longest matching run.
    low, high = max(merged, key=lambda run: (run[1] - run[0], -run[0]))
    return {**window, "start": low, "end": high}


def filter_windows(
    windows: list[dict[str, Any]], ranges: list[tuple[int, int]], zone: dt.tzinfo
) -> list[dict[str, Any]]:
    """Clip every window to the requested local times and drop the misses."""
    if not ranges:
        return windows
    return [clipped for window in windows if (clipped := clip_window(window, ranges, zone))]
