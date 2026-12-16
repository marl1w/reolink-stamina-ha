"""Check which prompts a search query turns into, without loading model weights."""

from unittest import TestCase

import numpy as np
from PIL import Image

from search_service.clip import Clip, views


class _Encoder:
    """Give each new prompt its own unnormalized axis and record every batch."""

    def __init__(self):
        self.batches = []

    def embed(self, prompts):
        self.batches.append(list(prompts))
        for axis, _ in enumerate(prompts):
            yield np.eye(512, dtype=np.float32)[axis] * (axis + 2)


class QueryExpansionTest(TestCase):
    """Run the real text method against a recording encoder."""

    def setUp(self):
        """Skip __init__ so no weights are downloaded."""
        self.clip = Clip.__new__(Clip)
        self.clip.texts = _Encoder()

    def _prompts(self, query):
        self.clip.text(query)
        return self.clip.texts.batches[-1]

    def test_rc_is_spelled_out(self):
        """CLIP reads the abbreviation poorly, so only the long form is encoded."""
        for query, expected in {
            "kids playing with rc truck": "kids playing with remote controlled toy truck",
            "RC car": "remote controlled toy car",
            "r/c buggy": "remote controlled toy buggy",
            "rc toy truck": "remote controlled toy truck",
            "remote control toy truck": "remote controlled toy truck",
            "red remote-controlled car": "red remote controlled toy car",
        }.items():
            self.assertEqual(self._prompts(query), [expected])

    def test_other_queries_add_one_photo_prompt(self):
        """Keep the user's words and add a single caption-style variant."""
        for query in ("cat", "arc welder", "orc costume", "tv remote control"):
            self.assertEqual(self._prompts(query), [query, f"a photo of {query}"])

    def test_vector_contract(self):
        """Return one unit-length 512-value vector from a single encoder batch."""
        vector = self.clip.text("cat")
        self.assertEqual(vector.shape, (512,))
        self.assertEqual(vector.dtype, np.float32)
        self.assertAlmostEqual(float(np.linalg.norm(vector)), 1, places=6)
        self.assertAlmostEqual(float(vector[0]), float(vector[1]), places=6)
        self.assertEqual(len(self.clip.texts.batches), 1)


class ViewsTest(TestCase):
    """Crop geometry for the camera shapes Reolink ships, without model weights."""

    def test_crops_follow_the_long_side(self):
        """Full-height squares for widescreen, quadrants for square frames."""
        for size, crops in {
            (640, 360): [(0, 0, 360, 360), (140, 0, 500, 360), (280, 0, 640, 360)],
            (640, 480): [(0, 0, 480, 480), (160, 0, 640, 480)],
            (1536, 432): 5,
            (480, 640): [(0, 0, 480, 480), (0, 160, 480, 640)],
            (500, 500): [
                (0, 0, 300, 300),
                (0, 200, 300, 500),
                (200, 0, 500, 300),
                (200, 200, 500, 500),
            ],
        }.items():
            frame = Image.new("RGB", size)
            frame.crop = lambda box: box
            result = views(frame)
            self.assertEqual(result[0].size, (224, 224))
            boxes = result[1:]
            if isinstance(crops, int):
                self.assertEqual(len(boxes), crops)
            else:
                self.assertEqual(boxes, crops)
