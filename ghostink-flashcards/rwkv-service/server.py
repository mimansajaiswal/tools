# /// script
# requires-python = ">=3.13,<3.14"
# dependencies = ["torch>=2.9.1,<3", "numpy<3", "pandas<4", "lmdb", "scikit-learn<2", "tqdm", "tomli", "pyrefly-shape-extensions==1.4.0"]
# ///
"""Local RWKV-Curve scheduling service using the upstream SRS inference model."""
from __future__ import annotations

import argparse
import copy
import hashlib
import json
import math
import sys
from datetime import datetime
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

MAX_BODY = 32 * 1024 * 1024


def validate_event(event):
    if not isinstance(event, dict):
        raise ValueError("Invalid review event")
    for key in ("cardId", "noteId", "deckId"):
        if not isinstance(event.get(key), str) or not event[key] or len(event[key]) > 200:
            raise ValueError(f"Invalid {key}")
    grade = event.get("rating")
    if type(grade) is not int or grade not in (1, 2, 3, 4):
        raise ValueError("Invalid rating")
    at = datetime.fromisoformat(event["at"].replace("Z", "+00:00"))
    if at.tzinfo is None:
        raise ValueError("Review time needs a timezone")
    duration = event.get("ms", 0)
    if not isinstance(duration, (int, float)) or not math.isfinite(duration) or not 0 <= duration <= 600000:
        raise ValueError("Invalid review duration")
    day = event.get("dayOffset")
    if type(day) is not int:
        raise ValueError("Invalid study day")
    return {**event, "timestamp": at.timestamp()}


def prepare_request(payload):
    if payload.get("protocol") != 1 or not isinstance(payload.get("events"), list):
        raise ValueError("Invalid scheduling request")
    retention = payload.get("retention")
    if not isinstance(retention, (int, float)) or not math.isfinite(retention) or not 0.01 <= retention <= 0.99:
        raise ValueError("Invalid retention")
    review = validate_event(payload["review"])
    events = [validate_event(event) for event in payload["events"]]
    if any(event["timestamp"] > review["timestamp"] for event in events):
        raise ValueError("History contains reviews after the current review")
    events.sort(key=lambda event: event["timestamp"])
    return events, review, retention


class Scheduler:
    def __init__(self, benchmark, checkpoint):
        sys.path.insert(0, str(benchmark))
        import numpy as np
        import pandas as pd
        import torch
        from rwkv.run_as_rnn import RNNProcess

        self.np, self.pd, self.torch = np, pd, torch
        torch.set_num_threads(1)
        self.template = RNNProcess(str(checkpoint), torch.device("cpu"), torch.float32)
        self.template.rnn.eval()
        self.checkpoint = hashlib.sha256(checkpoint.read_bytes()).hexdigest()

    def schedule(self, payload):
        events, review, retention = prepare_request(payload)
        # Each request replays a complete timeline. Undo, retries, and service restarts
        # therefore cannot leave shared recurrent states ahead of stored review history.
        process = copy.deepcopy(self.template)
        self.torch.manual_seed(2025)
        identities = {}

        def identity(kind, value):
            return identities.setdefault((kind, value), len(identities) + 1)

        first_day = (events[0] if events else review)["dayOffset"]
        previous = {}
        curves = {}

        def row(event):
            prior = previous.get(event["cardId"])
            seconds = -1 if prior is None else max(0, event["timestamp"] - prior["timestamp"])
            days = -1 if prior is None else max(0, event["dayOffset"] - prior["dayOffset"])
            return self.pd.Series({
                "card_id": identity("card", event["cardId"]),
                "note_id": identity("note", event["noteId"]),
                "deck_id": identity("deck", event["deckId"]),
                # Ghostink has no Anki presets; each deck is one scheduling preset.
                "preset_id": identity("preset", event["deckId"]),
                "day_offset": event["dayOffset"] - first_day,
                "elapsed_days": self.np.float64(days), "elapsed_seconds": self.np.float64(seconds),
                "duration": event.get("ms", 0), "rating": event["rating"],
                # Missing Anki queue metadata is approximated from the prior grade.
                "state": 1 if prior is None else (3 if prior["rating"] == 1 else 2),
            }, dtype=object)

        with self.torch.inference_mode():
            for event in events:
                curves[event["cardId"]] = process.process_row(row(event))
                previous[event["cardId"]] = event
            prior = previous.get(review["cardId"])
            retrievability = 1.0 if prior is None else float(process.predict_func(
                curves[review["cardId"]], max(1, review["timestamp"] - prior["timestamp"])
            ).item())
            curve = process.process_row(row(review))
            # Upstream's residual head is a piecewise linear logit curve and is
            # not guaranteed monotone. Find the first sampled crossing, then bisect.
            max_seconds = 0.5 + (math.exp(process.rnn.point_spread) - 1) * math.exp(process.rnn.max_e - process.rnn.point_spread)
            max_seconds = min(36500 * 86400, max_seconds * (1 - 1e-7))

            def recall(seconds):
                return float(process.predict_func(curve, seconds).item())

            low, high = 1.0, max_seconds
            if recall(low) <= retention:
                high = low
            else:
                for candidate in self.np.geomspace(1, max_seconds, 256):
                    if recall(candidate) <= retention:
                        high = float(candidate)
                        break
                    low = float(candidate)
            for _ in range(40):
                mid = (low + high) / 2
                if recall(mid) > retention:
                    low = mid
                else:
                    high = mid
        interval = (low + high) / 2 / 86400
        if not math.isfinite(interval) or not math.isfinite(retrievability):
            raise ValueError("The model returned a non-finite prediction")
        return {"model": "RWKV-Curve", "checkpoint": self.checkpoint,
                "intervalDays": interval, "retrievability": retrievability}


def handler_for(scheduler, origins):
    class Handler(BaseHTTPRequestHandler):
        def allowed(self):
            origin = self.headers.get("Origin")
            return origin is None or origin in origins

        def reply(self, status, body):
            data = json.dumps(body, allow_nan=False).encode()
            self.send_response(status)
            origin = self.headers.get("Origin")
            if origin in origins:
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Vary", "Origin")
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(data)

        def do_OPTIONS(self):
            if not self.allowed():
                return self.reply(403, {"error": "Origin not allowed"})
            self.send_response(204)
            self.send_header("Access-Control-Allow-Origin", self.headers.get("Origin", ""))
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.send_header("Access-Control-Allow-Private-Network", "true")
            self.end_headers()

        def do_GET(self):
            if not self.allowed():
                return self.reply(403, {"error": "Origin not allowed"})
            if self.path != "/health":
                return self.reply(404, {"error": "Not found"})
            self.reply(200, {"model": "RWKV-Curve", "protocol": 1, "checkpoint": scheduler.checkpoint})

        def do_POST(self):
            if not self.allowed():
                return self.reply(403, {"error": "Origin not allowed"})
            if self.path != "/schedule":
                return self.reply(404, {"error": "Not found"})
            if self.headers.get_content_type() != "application/json":
                return self.reply(415, {"error": "JSON required"})
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= MAX_BODY:
                    return self.reply(413, {"error": "Request too large or empty"})
                payload = json.loads(self.rfile.read(length))
                result = scheduler.schedule(payload)
            except (ValueError, KeyError, TypeError, AttributeError) as error:
                return self.reply(400, {"error": str(error)})
            except Exception:
                self.log_error("RWKV inference failed")
                return self.reply(500, {"error": "RWKV inference failed"})
            self.reply(200, result)

    return Handler


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--benchmark", type=Path, required=True)
    parser.add_argument("--checkpoint", type=Path, required=True)
    parser.add_argument("--allow-origin", action="append", required=True)
    parser.add_argument("--port", type=int, default=8766)
    args = parser.parse_args()
    scheduler = Scheduler(args.benchmark.resolve(), args.checkpoint.resolve())
    server = HTTPServer(("127.0.0.1", args.port), handler_for(scheduler, set(args.allow_origin)))
    print(f"RWKV-Curve ready at http://127.0.0.1:{args.port}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
