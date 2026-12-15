"""Encode queries and camera frames in the same 512-dimensional space on CPU."""

import os
import re

from fastembed import ImageEmbedding, TextEmbedding
from huggingface_hub import snapshot_download
import numpy as np
from PIL import Image, ImageOps

# Spelled-out "remote control" counts only before a vehicle, so a TV remote stays a remote.
_RC = re.compile(
    r"\b(?:rc\b|r/c\b|remote[ -]control(?:led)?(?=\s+(?:toy|car|truck)\b))(?:\s+toy\b)?",
    re.IGNORECASE,
)


# Captions that fit almost any camera frame. Subtracting their mean from a query removes the
# part of every score that only says "this is a photo", which otherwise lets a few busy
# frames rank first for unrelated or nonsense searches.
_GENERIC = ("a photo", "a security camera photo", "an image", "a picture of a place")
_PAD = (123, 117, 104)


def views(frame: Image.Image) -> list[Image.Image]:
    """Return the whole frame plus overlapping square crops along its long side.

    A car at the edge of a widescreen frame is a few pixels once the frame is padded to
    224x224. Full-height squares magnify it by the aspect ratio. 16:9 gives three crops, 4:3
    two, a 32:9 dual-lens panorama five. Square frames get four overlapping quadrants.
    Cost: one encoder pass per view, so a 16:9 frame costs 4x a single embedding (about
    60 ms measured on an M4 Mac mini; a Raspberry Pi 5 is untested, estimated near 1 s).
    """
    width, height = frame.size
    whole = ImageOps.pad(frame, (224, 224), color=_PAD)
    side, length = min(width, height), max(width, height)
    if length < 1.2 * side:
        side = round(0.6 * side)
        return [whole] + [
            frame.crop((x, y, x + side, y + side))
            for x in (0, width - side)
            for y in (0, height - side)
        ]
    count = min(5, round(length / side) + 1)
    offsets = [round(i * (length - side) / (count - 1)) for i in range(count)]
    if width >= height:
        return [whole] + [frame.crop((x, 0, x + side, side)) for x in offsets]
    return [whole] + [frame.crop((0, y, side, y + side)) for y in offsets]


def _weights(name: str, revision: str) -> dict:
    return {
        "model_name": name,
        "specific_model_path": snapshot_download(
            name,
            revision=revision,
            allow_patterns=["*.json", "model.onnx"],
            cache_dir=os.getenv("FASTEMBED_CACHE_PATH"),
        ),
        "threads": 2,
        "providers": ["CPUExecutionProvider"],
    }


class Clip:
    """Keep the paired Qdrant ONNX models loaded between searches."""

    def __init__(self) -> None:
        """Download only at installation, using fixed revisions for vector compatibility."""
        self.images = ImageEmbedding(
            **_weights("Qdrant/clip-ViT-B-32-vision", "e0c24ed0fa57fa3e4f97f30de74c51d944036ace")
        )
        self.texts = TextEmbedding(
            **_weights("Qdrant/clip-ViT-B-32-text", "48ca1db27cb4063eb311ec2aa7f087a808112876")
        )

    def image(self, frame: Image.Image) -> np.ndarray:
        """Embed the padded whole frame and its crops as rows, the whole frame first."""
        return np.stack(list(self.images.embed(views(frame))))

    def neutral(self) -> np.ndarray:
        """Return the mean of the generic captions, computed once."""
        if not hasattr(self, "_neutral"):
            vectors = np.stack(list(self.texts.embed(list(_GENERIC))))
            self._neutral = (vectors / np.linalg.norm(vectors, axis=1, keepdims=True)).mean(axis=0)
        return self._neutral

    def text(self, query: str) -> np.ndarray:
        """Embed the query with the matching text encoder, helped by at most one extra prompt."""
        expanded, abbreviated = _RC.subn("remote controlled toy", query)
        # Keeping "rc" alongside its long form ranked worse than replacing it.
        prompts = [expanded] if abbreviated else [query, f"a photo of {query}"]
        vectors = np.stack(list(self.texts.embed(prompts)))
        mean = (vectors / np.linalg.norm(vectors, axis=1, keepdims=True)).mean(axis=0)
        return mean / np.linalg.norm(mean)
