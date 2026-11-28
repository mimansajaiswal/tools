"""RWKV protocol checks; set GHOSTINK_RWKV_BENCHMARK for real CPU inference."""
import importlib.util
import json
import os
from pathlib import Path
import threading
import unittest
from urllib.error import HTTPError
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("ghostink_rwkv", ROOT / "ghostink-flashcards/rwkv-service/server.py")
service = importlib.util.module_from_spec(spec)
spec.loader.exec_module(service)


def event(card="card", at="2026-11-14T20:00:00Z", day=20771, grade=3):
    return {"cardId": card, "noteId": card, "deckId": "deck", "at": at, "dayOffset": day, "rating": grade, "ms": 3000}


class ProtocolTests(unittest.TestCase):
    def test_rejects_future_history_and_invalid_retention(self):
        payload = {"protocol": 1, "events": [], "review": event(), "retention": .9}
        service.prepare_request(payload)
        with self.assertRaises(ValueError):
            service.prepare_request({**payload, "retention": float("nan")})
        with self.assertRaises(ValueError):
            service.prepare_request({**payload, "events": [event(at="2026-11-15T20:00:00Z")]})
        with self.assertRaises(ValueError):
            service.validate_event({**event(), "rating": True})

    def test_origin_and_content_type_are_checked_before_inference(self):
        class FakeScheduler:
            checkpoint = "fixture"
            def schedule(self, payload):
                raise AssertionError("Unexpected inference")
        server = service.HTTPServer(("127.0.0.1", 0), service.handler_for(FakeScheduler(), {"https://ghostink.test"}))
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        url = f"http://127.0.0.1:{server.server_port}"
        try:
            response = urlopen(Request(url + "/health", headers={"Origin": "https://ghostink.test"}))
            self.assertEqual(response.headers["Access-Control-Allow-Origin"], "https://ghostink.test")
            self.assertEqual(json.load(response)["model"], "RWKV-Curve")
            with self.assertRaises(HTTPError) as error:
                urlopen(Request(url + "/health", headers={"Origin": "https://untrusted.test"}))
            self.assertEqual(error.exception.code, 403)
            with self.assertRaises(HTTPError) as error:
                urlopen(Request(url + "/schedule", data=b"{}", headers={"Content-Type": "text/plain"}))
            self.assertEqual(error.exception.code, 415)
            response = urlopen(Request(url + "/schedule", method="OPTIONS", headers={"Origin": "https://ghostink.test"}))
            self.assertEqual(response.status, 204)
        finally:
            server.shutdown(); server.server_close(); thread.join()


@unittest.skipUnless(os.environ.get("GHOSTINK_RWKV_BENCHMARK"), "Requires upstream sources and checkpoint")
class RealModelTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        benchmark = Path(os.environ["GHOSTINK_RWKV_BENCHMARK"])
        cls.scheduler = service.Scheduler(benchmark, benchmark / "pretrain/RWKV_trained_on_101_4999.pth")

    def test_real_checkpoint_replay_is_deterministic_and_stateless(self):
        first = {"protocol": 1, "events": [], "review": event(), "retention": .9}
        initial = self.scheduler.schedule(first)
        self.assertEqual(initial["checkpoint"], "82d60a4de2e26b4064b86359874e458d1546c0e9651c5dbdf9b8f449a9b97114")
        self.assertGreater(initial["intervalDays"], 0)
        self.assertLess(initial["intervalDays"], 36500)
        self.assertEqual(initial["retrievability"], 1)
        second = {**first, "events": [event()], "review": event(at="2026-11-15T20:00:00Z", day=20772)}
        later = self.scheduler.schedule(second)
        self.assertGreater(later["retrievability"], 0)
        self.assertLess(later["retrievability"], 1)
        self.assertEqual(self.scheduler.schedule(second), later)
        self.assertEqual(self.scheduler.schedule(first), initial)


if __name__ == "__main__":
    unittest.main()
