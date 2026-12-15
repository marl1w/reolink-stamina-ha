"""Keeping a model built, and answering questions against it.

Rebuilt from the whole journal rather than updated in place, once a night. That sounds
wasteful and is the opposite: a model that is only ever added to can never un-learn a
constant that turned out to be wrong, whereas one rebuilt from raw transitions picks up a
changed merge window, a changed bandwidth or a changed bucketing the very next night, across
every event ever collected. It is a linear pass in plain Python, it happens while the
household is asleep, and it runs in an executor thread so the event loop never waits on it.

Scoring an event is then a handful of lookups, which is why reads get *cheaper* as history
grows rather than more expensive.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
import datetime as dt
import logging
import time

from homeassistant.core import CALLBACK_TYPE, HomeAssistant, callback
from homeassistant.helpers.event import async_track_time_change
from homeassistant.util import dt as dt_util

from ..const import (
    DEFAULT_RELEVANCE_SCOPE,
    DEFAULT_RELEVANCE_SENSITIVITY,
    RELEVANCE_SENSITIVITY_FLOORS,
)
from .events import Event, derive
from .journal import Journal, Transition
from .rates import Model, build, preceded
from .score import Score, calibrate, ready, routine, score

_LOGGER = logging.getLogger(__name__)

# Not on the hour. Every integration in the world rebuilds something at 03:00, and this one
# has no reason to join them.
_REBUILD_HOUR = 3
_REBUILD_MINUTE = 17

# How far behind a window to read, so the first event in it has a predecessor. An hour is
# generous for a doorway and still a small read; where nothing fired in that hour, "nothing
# fired before this" is the honest answer rather than an artefact of where the window starts.
_LEAD_IN = 3600.0


class Analysis:
    """The current model, and the events it was built from."""

    def __init__(
        self,
        hass: HomeAssistant,
        journal: Journal,
        *,
        sensitivity: str = DEFAULT_RELEVANCE_SENSITIVITY,
        scope: str = DEFAULT_RELEVANCE_SCOPE,
    ) -> None:
        """Prepare an analysis, without building anything yet."""
        self._hass = hass
        self._journal = journal
        # Which cameras may be compared with each other. Held here and stamped onto every
        # model built, so the scope a score was measured under travels with it.
        self._scope = scope
        # The word the user chose, resolved here rather than stored as a number: retuning what
        # "balanced" means then reaches everybody who picked it, on the next rebuild.
        self._floor = RELEVANCE_SENSITIVITY_FLOORS.get(
            sensitivity, RELEVANCE_SENSITIVITY_FLOORS[DEFAULT_RELEVANCE_SENSITIVITY]
        )
        self._model = Model(scope=scope)
        self._events: list[Event] = []
        self._cancel: CALLBACK_TYPE | None = None

    @property
    def model(self) -> Model:
        """Return the model as it was last built."""
        return self._model

    @property
    def events(self) -> list[Event]:
        """Return the events the model was built from, oldest first."""
        return self._events

    def async_schedule(self) -> None:
        """Rebuild nightly.

        The scheduled action has to be a `@callback`, and a bare lambda is not one. Home
        Assistant decides how to run an action from what it is: a coroutine function is
        awaited, a callback is called on the event loop, and anything else -- a plain lambda
        included -- is handed to an executor thread. `async_create_task` from an executor
        thread is precisely what `helpers.frame` reports as unsafe, and it did, nightly at
        the rebuild hour:

            RuntimeError: Detected that custom integration 'reolink_stamina' calls
            hass.async_create_task from a thread other than the event loop

        Declaring the callback puts the call back on the loop. Named rather than a lambda
        because `@callback` is a decorator and the name is what says the thread it runs on
        was chosen rather than inherited.
        """
        self.async_cancel()

        @callback
        def _async_rebuild_now(_now: dt.datetime) -> None:
            """Start the rebuild on the event loop, and do not wait for it."""
            self._hass.async_create_task(self.async_rebuild())

        self._cancel = async_track_time_change(
            self._hass,
            _async_rebuild_now,
            hour=_REBUILD_HOUR,
            minute=_REBUILD_MINUTE,
            second=0,
        )

    def async_cancel(self) -> None:
        """Stop rebuilding."""
        if self._cancel is not None:
            self._cancel()
            self._cancel = None

    async def async_rebuild(self) -> Model:
        """Read the whole journal and learn from it again."""
        transitions = await self._journal.async_transitions()
        if not transitions:
            self._model, self._events = Model(scope=self._scope), []
            return self._model

        # Off the event loop. The pass is linear, but linear in months of a busy recorder is
        # seconds of arithmetic, and it runs at every setup and reload as well as at night.
        # Nothing in it touches Home Assistant state beyond the configured location the solar
        # clock reads, which is a plain attribute and safe from any thread.
        events, model = await self._hass.async_add_executor_job(self._learn, transitions)

        self._model, self._events = model, events
        _LOGGER.debug(
            "Relevance model rebuilt from %s transitions into %s events across %s cameras "
            "in %s comparison group(s), scope %s",
            len(transitions),
            len(events),
            len(model.per_camera),
            len(model.pooled),
            self._scope,
        )
        return model

    def _learn(self, transitions: list[Transition]) -> tuple[list[Event], Model]:
        """Fold transitions into events and learn a model from them, in an executor thread."""
        events = derive(self._hass, transitions)
        model = build(events, now=time.time(), scope=self._scope)
        calibrate(model, events, floor=self._floor)
        return events, model

    @callback
    def routine(self, camera: str, kind: str) -> bool | None:
        """Whether a detection starting now is everyday here, or None if it cannot say yet.

        A lookup against the model as last built, never a rebuild, so it is safe to call on
        the event loop the moment a sensor turns on. See `score.routine`.
        """
        now = dt_util.now()
        return routine(self._model, camera, kind, now.hour * 60 + now.minute)

    def state(self, camera: str) -> str:
        """Return what the panel should say about this camera.

        Three answers, and the third is the one that gets forgotten: a camera can have months
        of days behind it and still too few detections to compare anything against.
        """
        profile = self._model.per_camera.get(camera)
        if profile is None or profile.events == 0:
            return "collecting"
        if ready(profile):
            return "active"
        return "collecting" if profile.days < 14.0 else "too_few_events"

    def coverage(self, camera: str) -> dict[str, float | int]:
        """Return how much is behind a camera, for the panel to say so plainly."""
        profile = self._model.per_camera.get(camera)
        if profile is None:
            return {"days": 0.0, "events": 0}
        return {"days": round(profile.days, 1), "events": profile.events}

    async def async_window(
        self,
        *,
        since: float,
        until: float,
        camera: str | None = None,
        names: dict[str, str] | None = None,
        labels: dict[str, str] | None = None,
        novelty: Callable[[list[Event]], Awaitable[dict[tuple[str, float], float]]] | None = None,
    ) -> list[tuple[Event, Score]]:
        """Score the events in a window, oldest first.

        Read from the journal rather than from the events the model was built from. The two
        are not the same thing and the difference is a whole day wide: the model is rebuilt
        overnight, so anything that happened since — this afternoon's detections, and every
        signal switched on this morning — was invisible until the next rebuild. What the
        panel shows must be what the journal holds *now*; only the rates it is compared
        against are allowed to be a night old, and those genuinely want a night of settling.

        The read reaches back past `since`, because the predecessor term needs whatever fired
        before the window opened. Slicing at the boundary would tell every window that nothing
        preceded it, which is a strong signal and a wrong one.

        Answers even while a camera is still collecting. The scores are meaningless then and
        `unusual` is false for all of them, but *what was collected* is not meaningless at all:
        showing it is what makes the feature worth installing on the first day rather than in
        a fortnight.
        """
        # Every camera, not just the one asked about: the predecessor term is "what fired
        # before this, within this camera's pool", and a camera-filtered read would answer a
        # different question. Which pool that is depends on the scope, and narrowing the read
        # to match would only trade a filter for a lookup.
        transitions = await self._journal.async_transitions(since=since - _LEAD_IN, until=until)
        events = derive(self._hass, transitions)

        wanted = [
            (event, previous)
            for event, previous in preceded(events, scope=self._model.scope)
            if since <= event.started_at < until and (camera is None or event.camera == camera)
        ]
        # The optional visual term, asked for in one request. `novelty` must never raise and
        # answers {} when the search host is down, so scoring goes on without the term.
        tails = await novelty([event for event, _ in wanted]) if novelty and wanted else {}
        return [
            (
                event,
                score(
                    event,
                    self._model,
                    previous=previous,
                    names=names,
                    labels=labels,
                    novelty=tails.get((event.camera, event.started_at)),
                ),
            )
            for event, previous in wanted
        ]
