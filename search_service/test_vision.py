"""Exercise optional vision providers without access to cameras, credentials or a network."""

from concurrent.futures import ThreadPoolExecutor
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

import httpx

from search_service.vision import Vision

_FREE = {
    "STAMINA_CF_FREE_PLAN": "true",
    "STAMINA_CF_ACCOUNT_ID": "a" * 32,
    "STAMINA_CF_API_TOKEN": "dummy",
}
_LOCAL = {"STAMINA_OLLAMA_URL": "http://ollama:11434/"}


def _response(data, status=200):
    return httpx.Response(status, json=data, request=httpx.Request("POST", "https://example.org"))


class TestVision(TestCase):
    """Cover provider selection and limits, including concurrent and restarted services."""

    def setUp(self):
        """Use a fresh persistent volume and intercept all outbound requests."""
        self.path = Path(self.enterContext(TemporaryDirectory()))
        self.post = self.enterContext(patch("search_service.vision.httpx.post"))

    def config(self, **env):
        """Create a service using only the given environment."""
        with patch.dict(os.environ, env, clear=True):
            return Vision(self.path)

    def test_disabled(self):
        """Fail closed without explicit free-plan consent, configuration or a valid cap."""
        for env in (
            {},
            {**_FREE, "STAMINA_CF_FREE_PLAN": ""},
            {**_FREE, "STAMINA_CF_API_TOKEN": ""},
            {**_FREE, "STAMINA_CF_ACCOUNT_ID": "../path"},
            {**_FREE, "STAMINA_CF_DAILY_LIMIT": "oops"},
            {**_FREE, "STAMINA_CF_DAILY_LIMIT": "0"},
            {**_LOCAL, "STAMINA_OLLAMA_MODEL": "qwen:cloud"},
            {"STAMINA_OLLAMA_URL": "https://ollama.com"},
        ):
            self.assertEqual(self.config(**env).describe("red car", b"abc"), ("", "clip"))
        self.post.assert_not_called()
        self.assertEqual(list(self.path.iterdir()), [])

    def test_cloud_request(self):
        """Pass a data URL, cap output and keep the cloud credential in its own header."""
        self.post.return_value = _response(
            {"success": True, "result": {"choices": [{"message": {"content": " Yes "}}]}}
        )
        service = self.config(**_FREE, **_LOCAL)
        self.assertEqual(service.describe("car", b"abc"), ("Yes", "cloudflare"))
        self.post.assert_called_once()
        args, kwargs = self.post.call_args
        self.assertTrue(args[0].startswith("https://api.cloudflare.com/client/v4/accounts/"))
        self.assertTrue(args[0].endswith("/ai/run/@cf/mistralai/mistral-small-3.1-24b-instruct"))
        self.assertEqual(kwargs["headers"], {"Authorization": "Bearer dummy"})
        self.assertFalse(kwargs["trust_env"])
        self.assertFalse(kwargs["follow_redirects"])
        parts = kwargs["json"]["messages"][0]["content"]
        self.assertEqual(parts[1]["image_url"]["url"], "data:image/jpeg;base64,YWJj")
        self.assertEqual(kwargs["json"]["max_tokens"], 80)
        self.assertIn("car", parts[0]["text"])

    def test_local_only(self):
        """Send only base64 and a prompt to local Ollama without cloud credentials."""
        self.post.return_value = _response({"response": "A car", "done": True})
        self.assertEqual(self.config(**_LOCAL).describe("car", b"abc"), ("A car", "ollama"))
        args, kwargs = self.post.call_args
        self.assertEqual(args, ("http://ollama:11434/api/generate",))
        self.assertNotIn("headers", kwargs)
        self.assertFalse(kwargs["follow_redirects"])
        self.assertEqual(kwargs["json"]["images"], ["YWJj"])
        self.assertEqual(kwargs["json"]["model"], "moondream")
        self.assertEqual(kwargs["json"]["prompt"], "Does this image show car? Answer yes or no.")
        self.assertFalse(kwargs["json"]["stream"])

    def test_quota_persists(self):
        """A quota error closes Cloudflare until the next UTC day, even after restart."""
        local = _response({"response": "A van"})
        self.post.side_effect = [
            _response({"errors": [{"code": 3036}]}, 429),
            local,
            local,
            _response({"result": "A truck"}),
        ]
        with patch("search_service.vision._today", return_value="2026-12-15") as today:
            for _ in range(2):
                service = self.config(**_FREE, **_LOCAL)
                self.assertEqual(service.describe("van", b"abc"), ("A van", "ollama"))
            today.return_value = "2026-12-16"
            self.assertEqual(service.describe("van", b"abc"), ("A truck", "cloudflare"))
        self.assertEqual(self.post.call_count, 4)

    def test_unavailable(self):
        """Apply the budget even after timeouts. Keep local matches when both providers fail."""
        self.post.side_effect = [
            httpx.ReadTimeout("timeout"),
            _response({"response": "Local"}),
            httpx.ConnectError("Offline"),
        ]
        service = self.config(**_FREE, **_LOCAL, STAMINA_CF_DAILY_LIMIT="1")
        self.assertEqual(service.describe("box", b"abc"), ("Local", "ollama"))
        self.assertEqual(service.describe("box", b"abc"), ("", "clip"))
        self.assertEqual(self.post.call_count, 3)

    def test_quota_error_envelope(self):
        """Recognize Cloudflare's account-limit code even if the HTTP status changes."""
        self.post.return_value = _response({"success": False, "errors": [{"code": 3036}]})
        service = self.config(**_FREE)
        for _ in range(2):
            self.assertEqual(service.describe("van", b"abc"), ("", "clip"))
        self.post.assert_called_once()

    def test_limit_ceiling(self):
        """An operator may lower the cap. A typo must not raise it."""
        service = self.config(**_FREE, STAMINA_CF_DAILY_LIMIT="100000")
        self.post.return_value = _response({"result": {"response": "A cat"}})
        for _ in range(101):
            service.describe("cat", b"abc")
        self.assertEqual(self.post.call_count, 100)

    def test_no_budget_storage(self):
        """Disable cloud requests if the daily cap cannot be enforced."""
        (self.path / "vision-budget.sqlite3").mkdir()
        self.assertEqual(self.config(**_FREE).describe("car", b"abc"), ("", "clip"))
        self.post.assert_not_called()

    def test_parallel_budget(self):
        """Concurrent checks share the same daily limit across service instances."""
        services = [self.config(**_FREE, STAMINA_CF_DAILY_LIMIT="2") for _ in range(8)]
        self.post.return_value = _response({"result": {"response": "A cat"}})
        with ThreadPoolExecutor(max_workers=8) as pool:
            results = list(pool.map(lambda v: v.describe("cat", b"abc"), services))
        self.assertEqual(results.count(("A cat", "cloudflare")), 2)
        self.assertEqual(self.post.call_count, 2)

    def test_no_useful_result(self):
        """Ignore errors, redirects, partial responses and malformed upstream data."""
        for response in (
            _response({"result": "oops"}, 302),
            _response({"success": False, "result": "oops"}),
            _response({"result": {"response": ["oops"]}}),
            _response({"result": {"response": "  "}}),
            httpx.Response(200, text="x", request=httpx.Request("POST", "https://example.org")),
        ):
            self.post.side_effect = [response, _response({"response": "partial", "done": False})]
            service = self.config(**_FREE, **_LOCAL)
            self.assertEqual(service.describe("cat", b"abc"), ("", "clip"))

    def test_local_only_request(self):
        """A local-only check cannot spend quota or send the image to Cloudflare."""
        self.post.return_value = _response({"response": "cat"})
        service = self.config(**_FREE, **_LOCAL)
        self.assertEqual(service.describe("cat", b"abc", False), ("cat", "ollama"))
        self.post.assert_called_once()
        self.assertEqual(self.post.call_args.args[0], "http://ollama:11434/api/generate")
