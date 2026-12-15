"""How unusual an event is, and the sentence that says why.

Each signal contributes an independent surprisal and they are added together. It is naive
Bayes, the independence assumption is plainly false — an event after dark is more likely to
be at an odd hour — and it works perfectly well for ranking, which is all this is for.

What matters is that adding a signal does not *partition* the history. Conditioning on three
booleans would turn six months into three weeks per bucket and the estimates would collapse;
adding three terms in log space costs nothing in sample size. That is why the design has
terms rather than conditions, and why a new signal can arrive on its own later.

Every contribution is measured against a uniform baseline, so zero means "tells me nothing"
and the sum reads as a log-likelihood ratio rather than an arbitrary number. Positive is
rarer than chance, negative is more common — which makes a breakdown legible to a person
without explaining what a nat is.

The sentence is not decoration. A mark on a row that cannot say why is a machine asking to be
trusted, and this one has not earned that. If a change ever makes the sentence impossible to
generate, the model has become too clever for its own good.
"""

from __future__ import annotations

from dataclasses import dataclass
import math

from ..const import (
    RATE_BINS,
    SCORE_FLOOR,
    SCORE_MIN_DAYS,
    SCORE_MIN_EVENTS,
    SCORE_QUANTILE,
)
from .events import Event
from .rates import (
    Model,
    Profile,
    duration_bucket,
    gap,
    interpolate,
    preceded,
    predecessor_label,
    quantile,
    signal_value,
)
from .shapes import informative

# Below this a term is not worth mentioning in the sentence: it agrees with the model, and
# saying so would bury the one thing that does not.
_WORTH_SAYING = 0.5


@dataclass(slots=True, frozen=True)
class Term:
    """One signal's contribution, and what it was."""

    name: str
    # What this signal actually was, phrased for a person: "02:40", "4h after sunset".
    label: str
    # Positive means rarer than chance, negative means more common. Zero means uninformative.
    contribution: float
    # How many times this has been seen before. A fact for the sentence, not an estimate.
    seen: int
    # The signal's own name, where it has one — a chosen entity is called whatever Home
    # Assistant calls it, while "clock" and "duration" are named by the panel.
    subject: str = ""


@dataclass(slots=True, frozen=True)
class Score:
    """What the model makes of one event."""

    total: float
    # None while this camera is still collecting, which is not the same as zero.
    threshold: float | None
    unusual: bool
    terms: tuple[Term, ...]
    reason: str


def ready(profile: Profile) -> bool:
    """Whether a camera has enough behind it to be compared against itself."""
    return profile.events >= SCORE_MIN_EVENTS and profile.days >= SCORE_MIN_DAYS


def _surprisal(probability: float, categories: int) -> float:
    """Return how much rarer than chance an observation is, in nats."""
    if probability <= 0.0:
        probability = 1e-9
    return -math.log(probability * max(categories, 1))


# What share of days are weekends. The baseline the weekend term is measured against, and the
# whole reason that term needs one of its own: measured against an even split, a household that
# behaves identically all week would report every Saturday as unusual — because a Saturday is
# two days in seven, which is true of every household there has ever been and says nothing
# about any of them. Against this, an even household contributes nothing and only a household
# whose weekend genuinely differs does.
_WEEKEND_SHARE = 2 / 7


def _ratio(probability: float, expected: float) -> float:
    """Return how many times more often than expected something was seen."""
    return max(probability, 1e-9) / max(expected, 1e-9)


_DAY_NAMES = {
    "Mon": "a Monday",
    "Tue": "a Tuesday",
    "Wed": "a Wednesday",
    "Thu": "a Thursday",
    "Fri": "a Friday",
    "Sat": "a Saturday",
    "Sun": "a Sunday",
}


def _clock_time(minute: int) -> str:
    """Render a minute of the day as a clock time."""
    return f"{minute // 60:02d}:{minute % 60:02d}"


# What each phase is called in a sentence. The model still counts minutes from sunset — a
# continuous, seasonal number is what makes the term worth having — but nobody reads a number
# measured from an event nine hours away, and "8h 53m before sunset" for a lunchtime detection
# is how a correct model comes to look broken.
_SOLAR_PHRASES = {
    "dawn": "around sunrise",
    "day": "in daylight",
    "dusk": "around sunset",
    "night": "after dark",
}


def _solar_phrase(phase: str | None, offset: int) -> str:
    """Render where the sun was as something a person would say."""
    named = _SOLAR_PHRASES.get(phase or "")
    if named is not None:
        return named
    # No location configured, or a latitude where the sun does not rise or set that day. The
    # offset is all there is, so it is what gets said.
    if offset == 0:
        return "at sunset"
    hours, minutes = divmod(abs(offset), 60)
    if hours and minutes:
        span = f"{hours}h {minutes}m"
    elif hours:
        span = f"{hours}h"
    else:
        span = f"{minutes}m"
    return f"{span} {'after' if offset > 0 else 'before'} sunset"


def _ordinal(number: int) -> str:
    """Render a small counting number as 1st, 2nd, 3rd."""
    if 10 <= number % 100 <= 20:
        suffix = "th"
    else:
        suffix = {1: "st", 2: "nd", 3: "rd"}.get(number % 10, "th")
    return f"{number}{suffix}"


def _span(days: float) -> str:
    """Render how long a camera has been watched, roughly and readably."""
    if days >= 60:
        return f"{round(days / 30)} months"
    if days >= 14:
        return f"{round(days / 7)} weeks"
    return f"{max(1, round(days))} days"


def _kind_surprisal(model: Model, camera: str, kind: str) -> float | None:
    """Return how rare this kind of thing is on this camera, or None where it says nothing.

    Measured against this camera's own mix, backing off to the pool's. A camera facing a
    street sees people all day and a bedroom camera does not, and neither fact should be
    imported into the other.

    None where a camera has only ever seen one kind: its probability is 1, so the surprisal
    is a *constant* negative subtracted from every score that camera ever produces. The same
    trap the configured signals already guard against, and it costs nothing to notice here.
    """
    own, pool = model.marginal(camera)
    if len(own.kinds.weights) <= 1:
        return None
    many = max(len(own.kinds.weights), len(pool.kinds.weights), 2)
    return _surprisal(
        interpolate(
            own.kinds.probability(kind, categories=many),
            pool.kinds.probability(kind, categories=many),
            own.weight,
        ),
        many,
    )


def _clock_surprisal(model: Model, camera: str, kind: str, minute: int) -> float:
    """Return how rare this hour is for this kind on this camera, backing off to the pool."""
    specific, broader, overall = model.blended(camera, kind)
    return _surprisal(
        interpolate(
            specific.clock.probability(minute),
            interpolate(
                broader.clock.probability(minute),
                overall.clock.probability(minute),
                broader.weight,
            ),
            specific.weight,
        ),
        RATE_BINS,
    )


# At or below this, a detection's kind and hour together are no rarer than chance for its
# camera: the same bar every term is drawn against, so "routine" means what zero means in
# the breakdown. See `routine`.
ROUTINE_AT_MOST = 0.0


def routine(model: Model, camera: str, kind: str, minute: int) -> bool | None:
    """Whether a detection starting now is everyday for this camera, kind and time of day.

    Used to decide how many stills visual search takes, while the sensor is still on, so it
    has to be cheap enough for the event loop: two terms of the scorer, each a few lookups in
    the model built last night. Nothing is derived, read from disk or rebuilt here.

    Only the kind and the clock, because they are all that is known at the instant a sensor
    turns on: the duration has not happened yet and the predecessor needs the journal. Summed
    the same way the scorer sums them, so routine here and an ordinary breakdown in the
    sheet are the same judgement.

    None while the camera is not ready (see `ready`): before that every surprisal is noise,
    and the caller should do whatever it does when it knows nothing.
    """
    if not ready(model.per_camera.get(camera, Profile())):
        return None
    surprisal = _clock_surprisal(model, camera, kind, minute)
    surprisal += _kind_surprisal(model, camera, kind) or 0.0
    return surprisal <= ROUTINE_AT_MOST


def _terms(
    event: Event,
    previous: Event | None,
    model: Model,
    names: dict[str, str],
    labels: dict[str, str] | None = None,
) -> list[Term]:
    """Return every signal's contribution to how unusual this event is."""
    labels = labels or {}
    specific, broader, overall = model.blended(event.camera, event.kind)

    def blend(pick) -> float:
        """Fall back from this camera and kind, to the kind across its pool, to the pool."""
        return interpolate(
            pick(specific),
            interpolate(pick(broader), pick(overall), broader.weight),
            specific.weight,
        )

    terms: list[Term] = []

    # What it was. Every other term is measured against a profile the kind was used to
    # select, so none of them can say that a person here is rare — they all answer "given a
    # person, how odd is the hour". This is the missing first factor, and adding it makes the
    # sum a likelihood of the whole event rather than of its attributes given its kind. It is
    # not double counting: P(person here) x P(this hour | person here) is the chain rule, and
    # the model was previously dropping the left half on the floor.
    kind_surprisal = _kind_surprisal(model, event.camera, event.kind)
    if kind_surprisal is not None:
        terms.append(
            Term(
                name="kind",
                label=event.kind.replace("_", " ").capitalize(),
                contribution=kind_surprisal,
                seen=model.marginal(event.camera)[0].kinds.count(event.kind),
            )
        )

    terms.append(
        Term(
            name="clock",
            label=_clock_time(event.minute_of_day),
            contribution=_clock_surprisal(model, event.camera, event.kind, event.minute_of_day),
            seen=specific.clock.nearby(event.minute_of_day),
        )
    )

    if event.solar_offset is not None:
        offset = event.solar_offset
        terms.append(
            Term(
                name="solar",
                label=_solar_phrase(event.solar_phase, offset),
                contribution=_surprisal(
                    blend(lambda p: p.solar.probability(offset % 1440)), RATE_BINS
                ),
                seen=specific.solar.nearby(offset % 1440),
            )
        )

    bucket = duration_bucket(event.duration)
    categories = max(len(specific.duration.weights), len(overall.duration.weights), 2)
    terms.append(
        Term(
            name="duration",
            label=bucket,
            contribution=_surprisal(
                blend(lambda p: p.duration.probability(bucket, categories=categories)),
                categories,
            ),
            seen=specific.duration.count(bucket),
        )
    )

    # What the other cameras were doing. The absent case is the interesting one: something at
    # the back that never appeared at the front did not use the approach route.
    #
    # Said with the time between them, because "after Balcone Nord" on its own is not
    # checkable. The reader goes looking for that camera in the timeline and finds its
    # nearest row forty minutes earlier — because the detection that actually preceded this
    # was motion, and the timeline hides motion unless asked. The gap is what turns a claim
    # they cannot verify into one they can: a second is obviously the same person, and if the
    # row they can see is forty minutes back then it plainly is not the row being named.
    #
    # Display only. `predecessor_label` above is what gets counted, and it is unchanged —
    # putting a continuous number into a counted label would give every event a category of
    # its own, which is the one thing the bucketing exists to prevent.
    label = predecessor_label(event, previous)
    if label == "none":
        phrase = "nothing fired first"
    else:
        who = names.get(previous.camera, "another camera")
        since_previous = round(gap(event, previous))
        # Zero means they overlapped: several cameras seeing the same person at once, which is
        # most of what a house full of cameras records. "0s after" reads as a rounding error.
        phrase = f"alongside {who}" if since_previous == 0 else f"{since_previous}s after {who}"
    categories = max(len(specific.predecessor.weights), len(overall.predecessor.weights), 2)
    terms.append(
        Term(
            name="predecessor",
            label=phrase,
            contribution=_surprisal(
                blend(lambda p: p.predecessor.probability(label, categories=categories)),
                categories,
            ),
            seen=specific.predecessor.count(label),
        )
    )

    # Which day it was, at whichever granularity this camera has earned.
    #
    # Two tables, blended by how much the seven-day one has behind it, so a busy gate is judged
    # against Sundays and a quiet garden against weekends — with no threshold at which one
    # becomes the other. Blended as *ratios to expectation* rather than as probabilities,
    # because the two are not on the same scale: p(Sunday) is around a seventh and p(weekend)
    # around two, and averaging those two numbers would mean nothing at all.
    group = "weekend" if event.is_weekend else "weekday"
    coarse = _ratio(
        blend(lambda p, was=group: p.weekend.probability(was, categories=2)),
        _WEEKEND_SHARE if event.is_weekend else 1 - _WEEKEND_SHARE,
    )
    exact = _ratio(
        blend(lambda p, was=event.day_of_week: p.day_of_week.probability(was, categories=7)),
        1 / 7,
    )
    terms.append(
        Term(
            name="weekend",
            # The day itself, whichever table did the deciding: it is true either way, and
            # "on a Sunday" reads better than a granularity the reader did not ask about.
            label=_DAY_NAMES.get(
                event.day_of_week, "a weekend" if event.is_weekend else "a weekday"
            ),
            contribution=-math.log(
                max(interpolate(exact, coarse, specific.day_of_week.total / 7.0), 1e-9)
            ),
            seen=specific.day_of_week.count(event.day_of_week) or specific.weekend.count(group),
        )
    )

    # Whatever else the user asked to be counted. Absent is a value in its own right rather
    # than a gap: a signal added six months in was genuinely unknown before that, and
    # silently skipping those events would shift every count that mentions it.
    seen = dict(event.context)
    for entity_id in sorted(set(specific.signals) | set(seen)):
        # A signal that has only ever read `unknown` is not a signal. A siren that has never
        # fired, or an entity Home Assistant has disabled, has one category — so its
        # probability is 1 and its surprisal is a *constant* negative, subtracted from every
        # score on that camera for ever. It cost nothing to notice and it moved the line.
        distribution = specific.signals.get(entity_id)
        if distribution is not None and not informative(distribution):
            continue
        # Through the same function the training pass used. A numeric signal is counted as the
        # band its reading fell in, and training recording "12 to 18" while scoring looked up
        # "14.2" would mean no numeric signal ever matched anything it had learned.
        value = signal_value(entity_id, seen.get(entity_id, "unknown"), model)
        categories = max(len(distribution.weights) if distribution else 0, 2)
        terms.append(
            Term(
                name="signal",
                subject=labels.get(entity_id, entity_id),
                label=value,
                contribution=_surprisal(
                    # Bound as defaults, not captured: a lambda built in a loop that reads
                    # the loop variable sees whatever it holds when the lambda finally runs,
                    # which here is the last signal for every one of them.
                    blend(
                        lambda p, key=entity_id, was=value, many=categories: (
                            p.signals[key].probability(was, categories=many)
                            if key in p.signals
                            else 1.0 / many
                        )
                    ),
                    categories,
                ),
                seen=distribution.count(value) if distribution else 0,
            )
        )

    return terms


def novelty_term(tail: float) -> Term:
    """Return the optional visual term: how unlike this camera's usual view a snapshot looks.

    Not counted from the journal like every other term. It comes from the AI search index,
    only when the user turned it on, and `tail` is the share of the camera's own recent
    snapshots that strayed at least as far from its usual view (see the search service).

    Its surprisal is -log(tail) - 1. Over a camera's own snapshots `tail` is uniform, and the
    mean of -log of a uniform share is exactly 1, so the term averages zero: it moves odd
    frames up and ordinary ones down without shifting the scale the nightly thresholds were
    calibrated on, which is why it can be left out of calibration. Floored at -1, where a
    snapshot is as ordinary as this camera gets.
    """
    tail = min(max(tail, 1e-4), 1.0)
    stranger = min(99, round((1.0 - tail) * 100))
    return Term(
        name="novelty",
        label=f"stranger than {stranger}% of recent snapshots",
        contribution=-math.log(tail) - 1.0,
        seen=0,
        subject="Looks (AI search)",
    )


def total(event: Event, previous: Event | None, model: Model) -> float:
    """Return only the number.

    Calibration walks the entire history on every rebuild and has no use for the sentences,
    which cost more to assemble than the arithmetic they describe.
    """
    return sum(term.contribution for term in _terms(event, previous, model, {}))


def score(
    event: Event,
    model: Model,
    *,
    previous: Event | None,
    names: dict[str, str] | None = None,
    labels: dict[str, str] | None = None,
    novelty: float | None = None,
) -> Score:
    """Return how unusual this event is, and the sentence that says why.

    `novelty` is the optional visual signal from the AI search index (see `novelty_term`),
    or None where it is off, the search host did not answer, or the snapshot is missing. The
    term is then simply absent, which is what every other score looks like.

    `previous` is the event before this one across every camera, and it is required rather
    than defaulted for a reason worth stating: the threshold is calibrated over a particular
    set of terms, so scoring against a *different* set compares two things measured on
    different scales, and nothing would ever be marked. Making the caller say `None` — which
    means "nothing fired first", a real and telling signal — is what stops that being a
    mistake anyone can make quietly.
    """
    names = names or {}
    terms = _terms(event, previous, model, names, labels)
    if novelty is not None:
        terms.append(novelty_term(novelty))
    summed = sum(term.contribution for term in terms)
    threshold = model.thresholds.get(event.camera)
    # The stricter of the two, and reported as such: the panel draws the line it was actually
    # measured against, so a gauge showing a score just past its camera's threshold but short
    # of the floor does not look like a mark that failed to appear.
    against = None if threshold is None else max(threshold, model.floor)
    return Score(
        total=summed,
        threshold=against,
        unusual=against is not None and summed > against,
        terms=tuple(terms),
        reason=_reason(event, terms, model.profile(event.camera, event.kind), names),
    )


def _reason(event: Event, terms: list[Term], profile: Profile, names: dict[str, str]) -> str:
    """Build the sentence a person reads instead of the numbers.

    The largest one or two contributions, and a count that is a fact rather than an estimate.
    Nothing here is generated from the score itself: if the model cannot say which signal made
    an event stand out, there is no sentence to show and none is invented.
    """
    subject = names.get(event.camera, "This camera")
    kind = event.kind.replace("_", " ").capitalize()

    ranked = sorted(terms, key=lambda term: term.contribution, reverse=True)
    leading = [term for term in ranked if term.contribution >= _WORTH_SAYING][:2]
    if not leading:
        return f"{kind} at {_clock_time(event.minute_of_day)} — usual for {subject}."

    head = leading[0]
    if head.name == "novelty":
        # A picture has no count of occurrences behind it, so the fact it states is the rank.
        sentence = f"{kind} on {subject} looks unlike what this camera usually sees, {head.label}"
        if len(leading) > 1:
            sentence += f", and {_phrase(leading[1], lead=False)}"
        return f"{sentence}."
    opening = f"{kind} {_phrase(head)}"

    # The count includes this one, which is how a person counts.
    occurrence = _ordinal(head.seen + 1)
    span = _span(profile.days) if profile.days else "the record so far"
    sentence = f"{opening} on {subject} — {occurrence} time in {span}"

    if len(leading) > 1:
        sentence += f", and {_phrase(leading[1], lead=False)}"
    return f"{sentence}."


def _phrase(term: Term, *, lead: bool = True) -> str:
    """Render one signal as part of a sentence rather than as a label.

    The labels are written for the breakdown, where each sits in its own row and needs no
    grammar. Dropped into prose they read badly — "Person with after Gate", "and 04:41" —
    and the sentence is the whole feature's credibility, so each kind of signal gets the
    words that make it a phrase.

    `lead` says whether this is the phrase the sentence opens on or the one appended after
    "and". Only the kind term needs to know: the opening already names the kind, so it has to
    finish that clause, while the tail is a clause of its own and has to stand up alone.
    """
    if term.name == "kind":
        # The sentence already opens with the kind, so repeating it reads as a stutter.
        # "Person at all on the Balcone Nord" is the claim, and it is the right one — but
        # ", and at all" appended to another clause is too clipped to parse.
        return "at all" if lead else "rarely seen here"
    if term.name == "clock":
        return f"at {term.label}"
    if term.name == "solar":
        return term.label
    if term.name == "duration":
        return f"lasting {term.label}"
    if term.name == "weekend":
        return f"on {term.label}"
    if term.name == "predecessor":
        # Already a phrase in all of its forms: "nothing fired first", "3s after Gate",
        # "alongside Gate".
        return term.label
    if term.name == "novelty":
        return "looks unlike what this camera usually sees"
    if term.name == "signal" and term.subject:
        # A chosen signal has a name of its own, and the state alone is meaningless in a
        # sentence: "with armed_away" says nothing about what was armed.
        return f"with {term.subject} {term.label}"
    return f"with {term.label}"


def calibrate(
    model: Model,
    events: list[Event],
    *,
    share: float = SCORE_QUANTILE,
    floor: float = SCORE_FLOOR,
) -> None:
    """Work out how high a score has to be before it is worth marking.

    Two numbers, and an event has to clear both.

    The *quantile* is per camera, over that camera's own history, because surprisal is not on
    a portable scale: the same figure means different things on a camera with two hundred
    events and one with twenty thousand. It stops a chatty camera flooding the list.

    The *floor* is absolute, and it is the one that says a mark means something. Measured on a
    real installation — nine cameras, a fortnight, 5,659 events — the per-camera thresholds at
    the 0.95 quantile ran from -0.63 to 0.45, median 0.05. A negative threshold marks events
    that were *more* likely than chance, which is how a person seen for the seventh time in
    ten days came to be called unusual. Only 4.6% of all events scored above zero at all.

    Cameras without enough behind them get no threshold at all, which is what the panel reads
    as "still collecting" — deliberately not the same as a threshold of zero.
    """
    scores: dict[str, list[float]] = {}
    for event, previous in preceded(events, scope=model.scope):
        scores.setdefault(event.camera, []).append(total(event, previous, model))

    model.thresholds = {
        camera: quantile(values, share)
        for camera, values in scores.items()
        if ready(model.per_camera.get(camera, Profile()))
    }
    model.floor = floor
