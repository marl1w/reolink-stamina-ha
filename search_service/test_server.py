"""Exercise the search service without cameras, model downloads or provider calls."""

from base64 import b64decode, b64encode
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from io import BytesIO
import os
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
from threading import Event
from time import time
from unittest import TestCase
from unittest.mock import patch

import numpy as np
from PIL import Image
from starlette.testclient import TestClient

from search_service.server import _vectors, create_app

_TOKEN = "x" * 32
_HEADERS = {"authorization": f"Bearer {_TOKEN}"}


def _frame(at, color="red", camera="front", kinds=None):
    raw = BytesIO()
    Image.new("RGB", (1024, 768), color).save(raw, "JPEG", exif=b"private")
    frame = {"at": at, "camera": camera, "image": b64encode(raw.getvalue()).decode()}
    if kinds is not None:
        frame["kinds"] = kinds
    return frame


def _window(start, end, camera="front", detections=None):
    window = {"id": f"{camera}:{start}", "camera": camera, "start": start, "end": end}
    if detections is not None:
        window["detections"] = detections
    return window


def _axis(*values):
    """Place up to three values on the first axes of a 512-value vector."""
    return np.pad(np.array(values, dtype=np.float32), (0, 512 - len(values)))


def _encode(image):
    """Encode a whole frame and one crop by colour, so tests can reason about scores."""
    color = np.array(image.getpixel((0, 0))) / 255
    return np.stack([_axis(*color), _axis(*color * 0.5)])


class SearchTest(TestCase):
    """Run authenticated and invalid requests through the actual ASGI routes."""

    def setUp(self):
        """Provide a deterministic color encoder and fresh storage."""
        self.folder = Path(self.enterContext(TemporaryDirectory()))
        self.enterContext(
            patch.dict(
                os.environ,
                STAMINA_SEARCH_TOKEN=_TOKEN,
                STAMINA_DATA_DIR=str(self.folder),
                STAMINA_RETENTION_DAYS="1",
            )
        )
        self.vision = self.enterContext(patch("search_service.server.Vision")).return_value
        self.model = model = self.enterContext(patch("search_service.server.Clip")).return_value
        model.image.side_effect = _encode
        model.text.return_value = _axis(1)
        model.neutral.return_value = _axis()
        self.client = self.enterContext(TestClient(create_app(), headers=_HEADERS))
        self.at = int(time()) - 100

    def _add(self, at, color="red", camera="front", kinds=None):
        result = self.client.post("/index", json=_frame(at, color, camera, kinds))
        self.assertEqual(result.json(), {"indexed": True})

    def _search(self, windows, verify=False, query="red"):
        return self.client.post(
            "/search", json={"query": query, "windows": windows, "verify": verify}
        ).json()

    def test_arrivals(self):
        """A fresh parcel outranks a lingering one across adjacent recording windows."""
        t = self.at
        self._add(t, "blue", kinds=["person"])
        self._add(t + 4, "red", kinds=["package"])
        self._add(t + 8, "red", kinds=["package"])
        self._add(t + 9, "blue", camera="other", kinds=["doorbell"])
        windows = [_window(t + 8, t + 8), _window(t, t + 4), _window(t, t + 9, "other")]
        hits = self._search(windows, query="packages delivered")["matches"]
        self.assertEqual(hits[0]["at"], t + 4)
        self.assertFalse(hits[-1]["label"])
        self.assertIn("package", self.model.text.call_args.args[0])
        self.assertEqual(self._search(windows, query="package")["matches"][0]["at"], t + 8)

    def test_car_arrival(self):
        """A car with someone already beside it is weaker evidence of arrival."""
        t = self.at
        self._add(t, "red", kinds=["vehicle", "person"])
        self._add(t + 5, "red", camera="other", kinds=["vehicle"])
        hits = self._search([_window(t, t), _window(t, t + 5, "other")], query="car arrive")
        self.assertEqual(hits["matches"][0]["at"], t + 5)

    def test_status(self):
        """Only the paired client can check whether Cloudflare is configured."""
        self.vision.cloud_configured = True
        self.vision.daily_limit = 60
        resp = self.client.post("/status", json={})
        self.assertEqual(resp.json(), {"cloud_configured": True, "daily_limit": 60})
        self.assertEqual(
            self.client.post("/status", headers={"Authorization": ""}).status_code, 401
        )
        self.vision.describe.assert_not_called()

    def test_invalid(self):
        """Require real credentials and reject oversized or malformed input without echoing it."""
        with patch.dict(os.environ, STAMINA_SEARCH_TOKEN="short"), self.assertRaises(ValueError):
            create_app()
        for path in ("/index", "/search"):
            response = self.client.post(path, headers={"authorization": "Bearer bad"})
            self.assertEqual(response.status_code, 401)
        result = self.client.post(
            "/index", json={"at": self.at, "camera": "front", "image": "secret"}
        )
        self.assertEqual(result.status_code, 400)
        self.assertNotIn("secret", result.text)
        self.assertEqual(
            self.client.post("/index", content=b"x" * (6 * 1024**2 + 1)).status_code, 413
        )
        self.assertEqual(self.client.post("/index", json=_frame(self.at - 86400)).status_code, 400)
        for windows in ([_window(1, 0)], [_window(1, 2)] * 2, [_window(1, 2)] * 5001):
            result = self.client.post("/search", json={"query": "red", "windows": windows})
            self.assertEqual(result.status_code, 400)

    def test_large_window_list_reuses_recent_scores(self):
        """Score a frame once even when it belongs to both the sample and a window."""
        self.assertEqual(self._search([])["indexed"], 0)
        self.model.text.assert_not_called()
        self._add(self.at)
        windows = [_window(i, i) for i in range(self.at - 4999, self.at + 1)]
        with patch("search_service.server._vectors", wraps=_vectors) as decode:
            result = self._search(windows, query="猫")
        self.assertEqual(result["indexed"], 1)
        self.assertEqual(result["matches"][0]["at"], self.at)
        decode.assert_called_once()

    def test_persistence_and_scope(self):
        """Choose the best frame per requested clip, enforce bounds and expire on restart."""
        t = self.at
        self._add(t, "blue")
        self._add(t + 1)
        self._add(t + 2, camera="back")
        self._add(t + 3)
        self._add(t + 3, "blue")
        windows = [_window(t, t + 1), _window(t + 2, t + 2), _window(t + 3, t + 3)]
        self.client = self.enterContext(TestClient(create_app(), headers=_HEADERS))
        result = self._search(windows)
        self.assertEqual(result["indexed"], 2)
        self.assertEqual([m["at"] for m in result["matches"]], [t + 1, t + 3])
        self.assertEqual(result["provider"], "clip")
        # Too few frames to judge a match, so every result stays as before.
        self.assertFalse(result["judged"])
        self.assertTrue(all(m["confident"] for m in result["matches"]))
        self.vision.describe.assert_not_called()
        with patch("search_service.server.time", return_value=t + 86404):
            create_app()
        with closing(sqlite3.connect(self.folder / "frames.sqlite")) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM frames").fetchone()[0], 0)

    def test_verification(self):
        """Check the top ten, strip metadata and preserve CLIP results through a provider error."""
        windows = []
        for t in range(self.at, self.at + 14):
            self._add(t)
            windows.append(_window(t, t))
        self.vision.describe.side_effect = [("yes", "cloudflare"), RuntimeError()] + [
            ("Yes, a red frame.", "ollama")
        ] * 8
        result = self._search(windows, True)
        self.assertEqual(result["indexed"], 14)
        self.assertEqual(len(result["matches"]), 14)
        self.assertEqual(result["provider"], "mixed")
        self.assertEqual(self.vision.describe.call_count, 10)
        self.assertEqual(sum(m["provider"] == "clip" for m in result["matches"]), 5)
        for call in self.vision.describe.call_args_list:
            self.assertIs(call.args[2], False)
            with Image.open(BytesIO(call.args[1])) as image:
                self.assertEqual(image.size, (320, 240))
                self.assertNotIn("exif", image.info)
        self.vision.describe.side_effect = None
        self.vision.describe.return_value = ("yes", "cloudflare")
        self.client.post(
            "/search",
            json={"query": "red", "windows": windows[:1], "verify": True, "allow_cloud": True},
        )
        self.assertIs(self.vision.describe.call_args.args[2], True)

    def test_checked_ranking(self):
        """A yes from either model confirms a frame and a no rules it out."""
        windows = []
        for t in range(self.at, self.at + 5):
            self._add(t)
            windows.append(_window(t, t))
        self.vision.describe.side_effect = [
            ("NO: Empty", "cloudflare"),
            ("Maybe a toy", "cloudflare"),
            ("YES: Truck", "cloudflare"),
            ("no", "ollama"),
            ("Yes.", "ollama"),
        ]
        result = self._search(windows, True)
        self.assertEqual(
            [(m["description"], m["confident"]) for m in result["matches"]],
            [
                ("YES: Truck", True),
                ("Yes.", True),
                ("Maybe a toy", True),
                ("NO: Empty", False),
                ("no", False),
            ],
        )
        self.assertEqual(result["confident"], 3)

    def test_cutoff(self):
        """Judge each query against recent frames and say plainly when nothing stands out."""
        t = self.at - 50
        for offset in range(40):
            self._add(t + offset, (20 + offset % 7, 20, 30 + offset % 5))
        self._add(t + 40, "red")
        windows = [_window(t, t + 40)] + [_window(t + 41 + i, t + 41 + i) for i in range(3)]
        result = self._search([_window(t + i, t + i) for i in range(41)])
        self.assertTrue(result["judged"])
        self.assertEqual(result["confident"], 1)
        self.assertEqual(result["matches"][0]["at"], t + 40)
        self.assertTrue(result["matches"][0]["confident"])
        self.assertFalse(result["matches"][1]["confident"])
        self.assertEqual(len(result["matches"]), 6)
        self.assertEqual(self._search(windows)["indexed"], 1)
        # A query no frame resembles returns its closest frames, none of them confident.
        self.model.text.return_value = -_axis(1, 1, 1)
        result = self._search([_window(t + i, t + i) for i in range(41)], query="giraffe")
        self.assertTrue(result["judged"])
        self.assertEqual(result["confident"], 0)
        self.assertEqual(len(result["matches"]), 5)
        self.assertFalse(any(m["confident"] for m in result["matches"]))

    def test_labels(self):
        """Frames the camera labelled with the query's kind rank first, then by CLIP."""
        t = self.at
        self._add(t, "red", kinds=["person"])
        self._add(t + 1, (90, 0, 0), kinds=["vehicle", "vehicle"])
        self._add(t + 2, (60, 0, 0))
        windows = [_window(t + i, t + i) for i in range(3)]
        result = self._search(windows, query="red car")
        self.assertEqual([m["at"] for m in result["matches"]], [t + 1, t, t + 2])
        self.assertEqual(result["matches"][0]["kinds"], ["vehicle"])
        self.assertTrue(result["matches"][0]["label"])
        # A query without label words keeps the plain CLIP order.
        self.assertEqual([m["at"] for m in self._search(windows)["matches"]], [t, t + 1, t + 2])
        # Older frames take their kind from the journal spans Home Assistant sends.
        windows[2]["detections"] = [[t - 3, t + 4, "vehicle"], [t + 3, t + 9, "animal"]]
        result = self._search(windows, query="red car")
        self.assertEqual([m["at"] for m in result["matches"]], [t + 1, t + 2, t])
        self.assertEqual(result["matches"][1]["kinds"], ["vehicle"])
        # Within one recording, a labelled frame beats a closer unlabelled one.
        self._add(t + 5, "red")
        self._add(t + 6, (30, 0, 0), kinds=["animal"])
        result = self._search([_window(t + 5, t + 6)], query="red cat")
        self.assertEqual(result["matches"][0]["at"], t + 6)
        with closing(sqlite3.connect(self.folder / "frames.sqlite")) as db:
            self.assertEqual(
                db.execute("SELECT kinds FROM frames WHERE at=?", (t + 1,)).fetchone(),
                ("vehicle",),
            )
        bad = _frame(t + 7, kinds=["Vehicle; DROP"])
        self.assertEqual(self.client.post("/index", json=bad).status_code, 400)

    def test_migration(self):
        """Keep rows from the first schema, mark their kind unknown and re-embed them."""
        folder = self.folder / "old"
        folder.mkdir()
        self.enterContext(patch.dict(os.environ, STAMINA_DATA_DIR=str(folder)))
        path = folder / "frames.sqlite"
        raw = BytesIO()
        Image.new("RGB", (640, 360), "red").save(raw, "JPEG")
        with closing(sqlite3.connect(path)) as db, db:
            db.execute(
                "CREATE TABLE frames (camera TEXT NOT NULL, at INTEGER NOT NULL, "
                "vector BLOB NOT NULL, jpeg BLOB NOT NULL, PRIMARY KEY(camera, at))"
            )
            for at, jpeg in ((self.at, raw.getvalue()), (self.at + 1, b"broken")):
                vector = _axis(0.5).astype("<f4").tobytes()
                db.execute("INSERT INTO frames VALUES ('front', ?, ?, ?)", (at, vector, jpeg))
        app = create_app()
        with closing(sqlite3.connect(path)) as db:
            self.assertEqual(
                db.execute("SELECT kinds, layout FROM frames ORDER BY at").fetchall(),
                [("", 0), ("", 0)],
            )
        # Rows stay searchable in the old layout until the startup update reaches them.
        result = TestClient(app, headers=_HEADERS).post(
            "/search", json={"query": "red", "windows": [_window(self.at, self.at + 1)]}
        )
        self.assertEqual(result.json()["indexed"], 1)
        self.assertEqual(app.state.index.reembed(), 1)
        with closing(sqlite3.connect(path)) as db:
            self.assertEqual(
                db.execute("SELECT at, kinds, layout, length(vector) FROM frames").fetchall(),
                [(self.at, "", 1, 2 * 512 * 2)],
            )

    def test_slow_verification(self):
        """Let writes and searches proceed when the captioner is busy."""
        started, release = Event(), Event()

        def describe(*args):
            started.set()
            release.wait(5)
            return "red", "ollama"

        self.vision.describe.side_effect = describe
        self._add(self.at)
        windows = [_window(self.at, self.at)]
        with ThreadPoolExecutor(1) as pool:
            future = pool.submit(self._search, windows, True)
            try:
                self.assertTrue(started.wait(2))
                self._add(self.at + 1)
                self.assertEqual(self._search(windows, True)["provider"], "clip")
                self.assertFalse(future.done())
            finally:
                release.set()
            self.assertEqual(future.result()["provider"], "ollama")

    def test_verification_respects_expiry(self):
        """Drop expired frames both before dispatch and after a slow check."""
        self._add(self.at)
        index = self.client.app.state.index
        with patch("search_service.server.time", return_value=self.at + 86401):
            index._verify(None, [{"at": self.at}], [b"expired"])
        self.vision.describe.assert_not_called()
        with patch("search_service.server.time", return_value=self.at + 86400) as clock:

            def check(*args):
                clock.return_value += 1
                return "yes", "ollama"

            self.vision.describe.side_effect = check
            result = self._search([_window(self.at, self.at)], True)
        self.vision.describe.assert_called_once()
        self.assertEqual(result["matches"], [])
        self.assertEqual(result["indexed"], 0)

    def test_quiet_camera_history_is_read_once(self):
        """The absence of a model is reusable within one SQLite snapshot."""
        index = self.client.app.state.index
        spans = [["front", self.at, self.at]] * 2000
        with patch.object(index, "_usual", wraps=index._usual) as usual:
            result = self.client.post("/novelty", json={"spans": spans})
        self.assertEqual(result.json()["tails"], [None] * 2000)
        usual.assert_called_once()

    def test_examples_pick_one_frame_per_visit(self):
        """Saved frames for a learned pattern come one per visit, newest first."""
        # Retention is one day in these tests, so keep everything inside it.
        at = self.at - 7000
        for offset in (0, 2, 5):
            self._add(at + offset, "red")
        self._add(at + 1000, "blue")
        self._add(at + 5000, "green")
        self._add(at + 5000, "green", camera="back")
        request = {
            "groups": [
                {
                    "id": "0",
                    "spans": [
                        ["front", at - 1, at + 8],
                        ["front", at + 999, at + 1009],
                        ["front", at + 4999, at + 5009],
                        ["back", at + 4999, at + 5009],
                        ["front", at + 6000, at + 6010],
                    ],
                },
                {"id": "1", "spans": []},
            ],
            "limit": 3,
        }
        result = self.client.post("/examples", json=request).json()
        first, empty = result["groups"]
        self.assertEqual(empty, {"id": "1", "images": []})
        found = [(image["camera"], image["at"]) for image in first["images"]]
        # Newest first and one per span: the first of the three stills at `at`, never all
        # three, and the span with no saved frame is skipped.
        self.assertEqual(found, [("front", at + 5000), ("back", at + 5000), ("front", at + 1000)])
        with Image.open(BytesIO(b64decode(first["images"][0]["jpeg"]))) as im:
            self.assertLessEqual(max(im.size), 320)

    def test_examples_skip_stills_of_the_same_visit(self):
        """Stills minutes apart on one camera are one visit, not several examples."""
        at = self.at - 3000
        for offset in (0, 2, 5, 300):
            self._add(at + offset)
        spans = [
            ["front", at - 1, at + 8],
            ["front", at + 299, at + 309],
            ["front", at - 600, at + 1],
        ]
        result = self.client.post(
            "/examples", json={"groups": [{"id": "a", "spans": spans}], "limit": 3}
        ).json()
        # Two spans five minutes apart on one camera are one visit; the newer one is shown.
        self.assertEqual([image["at"] for image in result["groups"][0]["images"]], [at + 300])

    def test_examples_validate_and_authenticate(self):
        """Examples need the token and a sane limit."""
        self.assertEqual(
            self.client.post("/examples", json={"groups": [], "limit": 9}).status_code, 400
        )
        self.assertEqual(
            self.client.post(
                "/examples", json={"groups": []}, headers={"authorization": "x"}
            ).status_code,
            401,
        )

    def test_novelty_ranks_a_frame_against_its_camera(self):
        """A frame unlike the camera's usual view has a small tail; a usual one does not."""
        at = self.at - 20000
        for index in range(60):
            self._add(at + index * 60, (200 + index % 40, 10, 10))
        self._add(at + 5000, "blue")
        self._add(at + 6000, "blue", camera="quiet")
        spans = [
            ["front", at + 4999, at + 5009],
            ["front", at - 1, at + 8],
            ["front", at + 9000, at + 9010],
            ["quiet", at + 5999, at + 6009],
        ]
        tails = self.client.post("/novelty", json={"spans": spans}).json()["tails"]
        unusual, usual, empty, quiet = tails
        self.assertLess(unusual, 0.05)
        self.assertGreater(usual, 0.2)
        # No frame in the span, and a camera with too little to compare against.
        self.assertIsNone(empty)
        self.assertIsNone(quiet)
        self.assertEqual(self.client.post("/novelty", json={"spans": [["x"]]}).status_code, 400)
