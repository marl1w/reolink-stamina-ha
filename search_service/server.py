"""Serve a bounded local frame index, separate from Home Assistant and its Python environment."""

import asyncio
from base64 import b64decode, b64encode
from concurrent.futures import ThreadPoolExecutor, as_completed
from contextlib import asynccontextmanager, closing, suppress
from hmac import compare_digest
from io import BytesIO
import logging
import os
from pathlib import Path
import re
import sqlite3
from threading import Lock
from time import time
from typing import Annotated

import numpy as np
from PIL import Image
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, ValidationError
from starlette.applications import Starlette
from starlette.exceptions import HTTPException
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from .clip import Clip
from .labels import KIND, arrival_query, query_kinds
from .vision import Vision

Camera = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=160)]
Timestamp = Annotated[int, Field(ge=0, le=2**40)]
Kind = Annotated[str, StringConstraints(pattern=KIND.pattern)]

# 0: one float32 whole-frame vector. 1: float16 rows, the whole frame then its crops.
_LAYOUT = 1
# Robust z-score, per query, that a frame must reach to count as a match without a label.
# Measured on real footage: nonsense queries peaked at 3.4, true cats scored about 5.
_MATCH_Z = 4.5
# The z-score needs a population. Below this many frames every result stays unjudged.
_MIN_POPULATION = 30
_POPULATION = 2000
_VERIFY = 10
_VERIFY_SECONDS = 100


class _Payload(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")


class _Frame(_Payload):
    camera: Camera
    at: Timestamp
    image: str
    kinds: list[Kind] = Field(default_factory=list, max_length=16)


class _Window(_Payload):
    id: str = Field(min_length=1, max_length=256)
    camera: Camera
    start: Timestamp
    end: Timestamp
    # Detection spans from Home Assistant's journal: [first second, last second, kind].
    detections: list[tuple[Timestamp, Timestamp, Kind]] = Field(default_factory=list, max_length=64)


class _Search(_Payload):
    query: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=250)]
    windows: list[_Window] = Field(max_length=5000)
    verify: bool = False
    allow_cloud: bool = False


class _Group(_Payload):
    id: str = Field(min_length=1, max_length=16)
    # Detection spans from Home Assistant's journal: [camera, first second, last second].
    spans: list[tuple[Camera, Timestamp, Timestamp]] = Field(max_length=400)


class _Examples(_Payload):
    groups: list[_Group] = Field(max_length=8)
    limit: int = Field(default=3, ge=1, le=6)


# Examples of one learned pattern should be separate visits, not three stills of one.
_EXAMPLE_GAP = 600


class _Novelty(_Payload):
    # Detection spans: [camera, first second, last second]. One answer per span.
    spans: list[tuple[Camera, Timestamp, Timestamp]] = Field(max_length=2000)


# How unlike a camera's usual view one snapshot is. Each camera's recent whole-frame vectors
# are grouped into a few centroids (day, night, a parked car), and a frame's distance is how
# far it sits from the nearest one. The answer is a rank, not a distance: the share of that
# camera's own recent frames at least as far out, so it means the same on every camera.
_NOVELTY_MIN = 50
_NOVELTY_FRAMES = 2000
_NOVELTY_CENTROIDS = 4
_NOVELTY_TTL = 900


def _unit(vectors: np.ndarray) -> np.ndarray:
    return vectors / np.maximum(np.linalg.norm(vectors, axis=-1, keepdims=True), 1e-9)


def _centroids(vectors: np.ndarray, count: int, rounds: int = 8) -> np.ndarray:
    """Spherical k-means with a deterministic start: the most typical frame, then outliers."""
    centre = _unit(vectors.mean(axis=0))
    chosen = [vectors[int(np.argmax(vectors @ centre))]]
    while len(chosen) < count:
        nearest = (vectors @ np.stack(chosen).T).max(axis=1)
        chosen.append(vectors[int(np.argmin(nearest))])
    centroids = np.stack(chosen)
    for _ in range(rounds):
        nearest = np.argmax(vectors @ centroids.T, axis=1)
        for index in range(count):
            members = vectors[nearest == index]
            if len(members):
                centroids[index] = _unit(members.mean(axis=0))
    return centroids


class _Usual:
    """What one camera usually looks like, and how far its own frames stray from it."""

    def __init__(self, vectors: np.ndarray):
        vectors = _unit(vectors)
        count = max(1, min(_NOVELTY_CENTROIDS, len(vectors) // _NOVELTY_MIN))
        self.centroids = _centroids(vectors, count)
        self.reference = np.sort(self.distance(vectors))
        self.built = time()

    def distance(self, vectors: np.ndarray) -> np.ndarray:
        return 1.0 - (_unit(vectors) @ self.centroids.T).max(axis=-1)

    def tail(self, vector: np.ndarray) -> float:
        """Share of this camera's recent frames at least this far from usual, smoothed."""
        distance = float(self.distance(vector[None, :])[0])
        further = len(self.reference) - int(np.searchsorted(self.reference, distance, "left"))
        return (further + 1) / (len(self.reference) + 1)


def _thumbnail(encoded: str) -> tuple[Image.Image, bytes]:
    """Return the frame for CLIP and a smaller JPEG to keep."""
    try:
        raw = b64decode(encoded, validate=True)
        if len(raw) > 4 * 1024**2:
            raise HTTPException(413)
        with Image.open(BytesIO(raw), formats=["JPEG"]) as source:
            if source.width * source.height > 16_000_000:
                raise HTTPException(413)
            source.thumbnail((640, 640))
            image = source.convert("RGB")
        # Re-encoding also drops camera metadata before any external model sees the frame.
        image.info.clear()
        # CLIP sees the 640px frame. The 320px copy keeps a week of busy cameras near
        # 330 MB and is still enough for the result list and the vision check.
        stored = image.copy()
        stored.thumbnail((320, 320))
        buffer = BytesIO()
        stored.save(buffer, "JPEG", quality=65, optimize=True)
        return image, buffer.getvalue()
    except (OSError, ValueError, Image.DecompressionBombError) as error:
        raise HTTPException(400, "Invalid JPEG") from error


def _vectors(blob: bytes, layout: int) -> np.ndarray:
    if layout == 0:
        return np.frombuffer(blob, dtype="<f4").reshape(1, -1)
    return np.frombuffer(blob, dtype="<f2").reshape(-1, 512).astype(np.float32)


def _answer(match: dict) -> int:
    """Read the yes or no the vision prompt asks for: 1, -1, or 0 for anything else."""
    first = re.match(r"\W*([a-z]+)", match["description"].lower())
    return {"yes": 1, "no": -1}.get(first.group(1) if first else "", 0)


class _Scale:
    """Median and spread of one view's scores over recent frames, for a robust z-score."""

    def __init__(self, scores: list[float]):
        self.ready = len(scores) >= _MIN_POPULATION
        values = np.array(scores or [0.0])
        self.median = float(np.median(values))
        spread = 1.4826 * float(np.median(np.abs(values - self.median)))
        self.spread = max(spread, 0.25 * float(values.std()), 1e-6)

    def z(self, score: float) -> float:
        return (score - self.median) / self.spread


def _arrival_bonus(kind: str, at: int, score: float, kinds: set[str], prior: tuple | None) -> float:
    """Rank a new detection above a lingering object, without changing confidence."""
    # A person already beside a vehicle often means loading or leaving. For a
    # package, a person in the same or preceding frame supports a drop-off.
    nearby = prior is not None and 0 < at - prior[0] <= 120
    person = "person" in kinds or (nearby and "person" in prior[2])
    bonus = 0.0
    if person:
        bonus = 0.5 if kind == "package" else -1.0
    if nearby:
        _, before, previous = prior
        if kind in previous:
            bonus -= 1.0
        elif kind not in kinds:
            # Without labels, a rise in similarity is the only appearance signal.
            bonus += max(-0.5, min(0.5, score - before))
    return bonus


class _Index:
    def __init__(self, path: Path, retention: int, model: Clip, vision: Vision):
        self.path = path
        self.retention = retention
        self.model = model
        self.vision = vision
        self.encoding = Lock()
        self.verifying = Lock()
        self.usual: dict[str, _Usual] = {}
        path.touch(mode=0o600, exist_ok=True)
        with closing(sqlite3.connect(path)) as db, db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS frames (
                    camera TEXT NOT NULL, at INTEGER NOT NULL, vector BLOB NOT NULL,
                    jpeg BLOB NOT NULL, PRIMARY KEY(camera, at)
                );
                CREATE INDEX IF NOT EXISTS expiry ON frames(at);
            """)
            columns = {row[1] for row in db.execute("PRAGMA table_info(frames)")}
            # Rows from before labels keep an empty kind list and the old vector layout.
            if "kinds" not in columns:
                db.execute("ALTER TABLE frames ADD COLUMN kinds TEXT NOT NULL DEFAULT ''")
            if "layout" not in columns:
                db.execute("ALTER TABLE frames ADD COLUMN layout INTEGER NOT NULL DEFAULT 0")
            # Without a partial index each batch rescans all previously migrated images.
            db.execute(
                f"CREATE INDEX IF NOT EXISTS old_frames ON frames(layout) WHERE layout < {_LAYOUT}"
            )
        self.expire()

    def expire(self) -> None:
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("PRAGMA secure_delete=ON")
            db.execute("DELETE FROM frames WHERE at < ?", (int(time()) - self.retention,))

    def reembed(self) -> int:
        """Bring older rows to the current vector layout from their saved JPEGs."""
        done = 0
        while True:
            with closing(sqlite3.connect(self.path)) as db:
                rows = db.execute(
                    "SELECT camera, at, jpeg FROM frames WHERE layout < ? LIMIT 32", (_LAYOUT,)
                ).fetchall()
            if not rows:
                return done
            for camera, at, jpeg in rows:
                try:
                    with Image.open(BytesIO(jpeg)) as source, self.encoding:
                        vector = self.model.image(source.convert("RGB")).astype("<f2").tobytes()
                except (OSError, ValueError):
                    vector = None
                with closing(sqlite3.connect(self.path)) as db, db:
                    if vector is None:
                        # An image that no longer decodes can neither be searched nor shown.
                        db.execute(
                            "DELETE FROM frames WHERE camera=? AND at=? AND layout < ?",
                            (camera, at, _LAYOUT),
                        )
                        continue
                    # A frame indexed again meanwhile already has the new layout.
                    db.execute(
                        "UPDATE frames SET vector=?, layout=? "
                        "WHERE camera=? AND at=? AND layout < ?",
                        (vector, _LAYOUT, camera, at, _LAYOUT),
                    )
                done += 1

    def add(self, frame: _Frame) -> dict:
        now = int(time())
        if not now - self.retention <= frame.at <= now + 60:
            raise HTTPException(400, "Timestamp outside retention period")
        with self.encoding:
            image, jpeg = _thumbnail(frame.image)
            vector = self.model.image(image).astype("<f2").tobytes()
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute(
                "INSERT OR REPLACE INTO frames (camera, at, vector, jpeg, kinds, layout) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (frame.camera, frame.at, vector, jpeg, ",".join(sorted(set(frame.kinds))), _LAYOUT),
            )
        return {"indexed": True}

    def search(self, request: _Search) -> dict:
        if len({w.id for w in request.windows}) != len(request.windows) or any(
            w.start > w.end for w in request.windows
        ):
            raise HTTPException(400, "Invalid windows")
        if not request.windows:
            return {
                "matches": [],
                "indexed": 0,
                "provider": "clip",
                "judged": False,
                "confident": 0,
            }
        prompt, arrival = arrival_query(request.query)
        with self.encoding:
            text = self.model.text(prompt)
            query = text - self.model.neutral()
        wanted = {arrival} if arrival else query_kinds(request.query)

        def scores(vectors: np.ndarray) -> tuple[float, float | None]:
            values = vectors @ query
            return float(values[0]), float(values[1:].max()) if len(values) > 1 else None

        cutoff = int(time()) - self.retention
        ranked = []
        with closing(sqlite3.connect(self.path)) as db:
            # Keep a single read snapshot so the top results refer to the same images we scored.
            db.execute("BEGIN")
            # Judge each score against this query's scores on recent frames from every
            # camera, separately for whole frames and crops, which score higher on average.
            whole, crops = [], []
            # Most searches include the recent frames we just scored. Reuse only the
            # two scalar scores per frame, keeping this bounded by _POPULATION.
            recent = {}
            for camera, at, vector, layout in db.execute(
                "SELECT camera, at, vector, layout FROM frames WHERE at >= ? "
                "ORDER BY at DESC LIMIT ?",
                (cutoff, _POPULATION),
            ):
                full, crop = scores(_vectors(vector, layout))
                recent[camera, at] = (full, crop)
                whole.append(full)
                if crop is not None:
                    crops.append(crop)
            whole_scale, crop_scale = _Scale(whole), _Scale(crops)
            judged = whole_scale.ready
            comparisons = 0
            # Compare only frames the caller can search, in camera and time order.
            previous = {}
            windows = request.windows
            if arrival:
                windows = sorted(windows, key=lambda w: (w.camera, w.start))
            for window in windows:
                if window.end < cutoff:
                    continue
                rows = db.execute(
                    "SELECT at, vector, layout, kinds FROM frames "
                    "WHERE camera=? AND at BETWEEN ? AND ? ORDER BY at",
                    (window.camera, max(window.start, cutoff), window.end),
                )
                best = None
                for at, vector, layout, stored in rows:
                    comparisons += 1
                    if comparisons > 100_000:
                        raise HTTPException(413, "Narrow the search range")
                    full, crop = recent.get((window.camera, at)) or scores(_vectors(vector, layout))
                    z = whole_scale.z(full)
                    if crop is not None and crop_scale.ready:
                        z = max(z, crop_scale.z(crop))
                    kinds = set(filter(None, stored.split(",")))
                    kinds.update(k for first, last, k in window.detections if first <= at <= last)
                    labelled = bool(wanted & kinds)
                    rank = z
                    if arrival:
                        prior = previous.get(window.camera)
                        # A strong still of a parked car says little about arrival.
                        # For confirmed objects, give the sequence equal weight.
                        rank = z * (0.5 if labelled else 1.0)
                        rank += _arrival_bonus(arrival, at, z, kinds, prior)
                        if prior is None or at > prior[0]:
                            previous[window.camera] = (at, z, kinds)
                    candidate = (labelled, rank, z, at, sorted(kinds))
                    if best is None or candidate[:2] > best[:2]:
                        best = candidate
                if best:
                    ranked.append((*best, window))
            ranked.sort(key=lambda item: item[:2], reverse=True)
            matches = [
                {
                    "id": window.id,
                    "at": at,
                    "score": round(z, 3),
                    "kinds": kinds,
                    "label": labelled,
                    "confident": labelled or not judged or z >= _MATCH_Z,
                    "description": "",
                    "provider": "clip",
                    "_camera": window.camera,
                }
                for labelled, _, z, at, kinds, window in ranked
            ]
            frames = []
            if request.verify:
                frames = [
                    db.execute(
                        "SELECT jpeg FROM frames WHERE camera=? AND at=?", (m["_camera"], m["at"])
                    ).fetchone()[0]
                    for m in matches[:_VERIFY]
                ]
        for match in matches:
            del match["_camera"]
        # A slow caption request must never hold a database transaction or block local search.
        if frames and self.verifying.acquire(blocking=False):
            try:
                self._verify(request, matches[:_VERIFY], frames)
            finally:
                self.verifying.release()
        # Verification can outlast a frame's retention even after the read transaction ends.
        cutoff = int(time()) - self.retention
        matches = [match for match in matches if match["at"] >= cutoff]
        checked = {m["provider"] for m in matches[:_VERIFY]}
        provider = "mixed" if len(checked) > 1 else next(iter(checked), "clip")
        for match in matches:
            answer = _answer(match) if match["provider"] != "clip" else 0
            if answer:
                match["confident"] = answer > 0
        # Stable sort keeps the label and CLIP order within each group.
        matches.sort(
            key=lambda m: (m["confident"], _answer(m) if m["provider"] != "clip" else 0),
            reverse=True,
        )
        sure = [m for m in matches if m["confident"]]
        unsure = [m for m in matches if not m["confident"]]
        return {
            "matches": sure[:20] + unsure[:5],
            "indexed": len(matches),
            "provider": provider,
            "judged": judged,
            "confident": len(sure),
        }

    def examples(self, request: _Examples) -> dict:
        """Return a few saved frames per group of detection spans, newest visits first.

        One frame per span, its earliest, so an example shows the moment a sensor fired.
        Spans on separate days come first, then the rest, so a pattern is shown across the
        week rather than as one busy evening.
        """
        cutoff = int(time()) - self.retention
        groups = []
        with closing(sqlite3.connect(self.path)) as db:
            db.execute("BEGIN")
            for group in request.groups:
                spans = sorted(group.spans, key=lambda span: span[1], reverse=True)
                found: list[tuple[str, int, bytes]] = []
                days: set[int] = set()
                for distinct in (True, False):
                    for camera, first, last in spans:
                        if len(found) >= request.limit:
                            break
                        if distinct and first // 86400 in days:
                            continue
                        row = db.execute(
                            "SELECT at, jpeg FROM frames WHERE camera=? AND at BETWEEN ? AND ? "
                            "ORDER BY at LIMIT 1",
                            (camera, max(first, cutoff), last),
                        ).fetchone()
                        if row and not any(
                            camera == taken and abs(row[0] - at) < _EXAMPLE_GAP
                            for taken, at, _ in found
                        ):
                            found.append((camera, row[0], row[1]))
                            days.add(first // 86400)
                found.sort(key=lambda item: (item[1], item[0]), reverse=True)
                groups.append(
                    {
                        "id": group.id,
                        "images": [
                            {"camera": camera, "at": at, "jpeg": b64encode(jpeg).decode("ascii")}
                            for camera, at, jpeg in found
                        ],
                    }
                )
        return {"groups": groups}

    def _usual(self, db: sqlite3.Connection, camera: str, cutoff: int) -> _Usual | None:
        """Return the camera's usual view, rebuilt at most every _NOVELTY_TTL seconds."""
        known = self.usual.get(camera)
        if known is not None and time() - known.built < _NOVELTY_TTL:
            return known
        rows = db.execute(
            "SELECT vector, layout FROM frames WHERE camera=? AND at >= ? ORDER BY at DESC LIMIT ?",
            (camera, cutoff, _NOVELTY_FRAMES),
        ).fetchall()
        if len(rows) < _NOVELTY_MIN:
            self.usual.pop(camera, None)
            return None
        usual = _Usual(np.stack([_vectors(vector, layout)[0] for vector, layout in rows]))
        self.usual[camera] = usual
        return usual

    def novelty(self, request: _Novelty) -> dict:
        """Return, per span, how unusual its first saved frame looks for its camera.

        None where the span has no frame or the camera has fewer than _NOVELTY_MIN recent
        frames to compare with. A tail of 0.5 is an ordinary frame for that camera; 0.01
        means only one recent frame in a hundred strayed as far.
        """
        cutoff = int(time()) - self.retention
        answers: list[float | None] = []
        # A camera below the minimum has no cached model. Read its history once even
        # when all 2,000 spans belong to it, then retry on the next request.
        models: dict[str, _Usual | None] = {}
        with closing(sqlite3.connect(self.path)) as db:
            db.execute("BEGIN")
            for camera, first, last in request.spans:
                if camera not in models:
                    models[camera] = self._usual(db, camera, cutoff)
                usual = models[camera]
                row = (
                    db.execute(
                        "SELECT vector, layout FROM frames WHERE camera=? AND at BETWEEN ? AND ? "
                        "ORDER BY at LIMIT 1",
                        (camera, max(first, cutoff), last),
                    ).fetchone()
                    if usual is not None
                    else None
                )
                answers.append(None if row is None else round(usual.tail(_vectors(*row)[0]), 4))
        return {"tails": answers}

    def _verify(self, request: _Search, matches: list[dict], frames: list[bytes]) -> None:
        """Check a few frames at a time and keep whatever finishes before the deadline."""

        def check(at: int, jpeg: bytes) -> tuple[str, str]:
            # Waiting behind slow checks must not send an expired still to a provider.
            if at < int(time()) - self.retention:
                return "", "clip"
            return self.vision.describe(request.query, jpeg, request.allow_cloud)

        pool = ThreadPoolExecutor(3)
        jobs = {
            pool.submit(check, match["at"], jpeg): match
            for match, jpeg in zip(matches, frames, strict=True)
        }
        try:
            for job in as_completed(jobs, timeout=_VERIFY_SECONDS):
                try:
                    description, provider = job.result()
                except Exception:
                    continue
                jobs[job].update(description=description, provider=provider)
        except TimeoutError:
            pass
        finally:
            pool.shutdown(wait=False, cancel_futures=True)


async def _cleanup(index: _Index) -> None:
    while True:
        await asyncio.sleep(900)
        try:
            await asyncio.to_thread(index.expire)
        except sqlite3.Error:
            logging.getLogger(__name__).warning("Frame cleanup failed. Retrying in 15 minutes")


async def _reembed(index: _Index) -> None:
    try:
        count = await asyncio.to_thread(index.reembed)
    except (sqlite3.Error, OSError):
        logging.getLogger(__name__).warning("Could not update older frames. Retrying on restart")
        return
    if count:
        logging.getLogger(__name__).info("Updated %s older frames to the current layout", count)


def create_app() -> Starlette:
    """Load models once and create the authenticated service."""
    token = os.getenv("STAMINA_SEARCH_TOKEN", "")
    if len(token) < 32 or not token.isascii() or not token.isprintable() or " " in token:
        raise ValueError("Set STAMINA_SEARCH_TOKEN to at least 32 non-space ASCII characters")
    retention = int(os.getenv("STAMINA_RETENTION_DAYS", "7"))
    if not 1 <= retention <= 30:
        raise ValueError("STAMINA_RETENTION_DAYS must be between 1 and 30")
    folder = Path(os.getenv("STAMINA_DATA_DIR", "/data"))
    folder.mkdir(mode=0o700, exist_ok=True, parents=True)
    index = _Index(folder / "frames.sqlite", retention * 86400, Clip(), Vision(folder))

    @asynccontextmanager
    async def lifespan(app):
        tasks = [asyncio.create_task(_cleanup(index)), asyncio.create_task(_reembed(index))]
        try:
            yield
        finally:
            for task in tasks:
                task.cancel()
            for task in tasks:
                with suppress(asyncio.CancelledError):
                    await task

    async def handle(request: Request):
        if not compare_digest(
            request.headers.get("authorization", "").encode(), f"Bearer {token}".encode()
        ):
            raise HTTPException(401)
        if request.url.path == "/status":
            return JSONResponse(
                {
                    "cloud_configured": index.vision.cloud_configured,
                    "daily_limit": index.vision.daily_limit,
                }
            )
        body = bytearray()
        try:
            async with asyncio.timeout(15):
                async for chunk in request.stream():
                    if len(body) + len(chunk) > 6 * 1024**2:
                        raise HTTPException(413)
                    body.extend(chunk)
        except TimeoutError as error:
            raise HTTPException(408) from error
        try:
            if request.url.path == "/index":
                result = await asyncio.to_thread(index.add, _Frame.model_validate_json(body))
            elif request.url.path == "/novelty":
                result = await asyncio.to_thread(index.novelty, _Novelty.model_validate_json(body))
            elif request.url.path == "/examples":
                result = await asyncio.to_thread(
                    index.examples, _Examples.model_validate_json(body)
                )
            else:
                result = await asyncio.to_thread(index.search, _Search.model_validate_json(body))
        except ValidationError as error:
            raise HTTPException(400, "Invalid request") from error
        return JSONResponse(result)

    app = Starlette(
        routes=[
            Route(path, handle, methods=["POST"])
            for path in ("/index", "/search", "/examples", "/novelty", "/status")
        ],
        lifespan=lifespan,
    )
    app.state.index = index
    return app
