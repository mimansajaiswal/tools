# RWKV-Curve for Ghostink

Ghostink can use FSRS 7 entirely in the browser. RWKV-Curve is an optional neural scheduler using the pretrained spaced-repetition model from [srs-benchmark](https://github.com/open-spaced-repetition/srs-benchmark/tree/4ddb9fd9d6d7888ea52fc721d5ab0e6dd7a5e877/rwkv). It can run in the browser or through a desktop CPU service. A language-model RWKV checkpoint cannot replace this SRS checkpoint.

## Use RWKV on a phone or computer

Choose **Algorithm → FSRS**, **Memory model → RWKV-Curve**, and **Run RWKV → On this device** in the deck settings. Import a converted `ghostink-rwkv.onnx` file while online, wait for **Model installed on this device**, and save. Then review normally. No Python service is needed during browser reviews.

Import the same file once in each browser/device where you study. On a phone, save the model in Files/Downloads and select it with **Import browser model**. The model is about 13.3 MiB; the first import also caches about 14.2 MiB of ONNX Runtime Web 1.31.1. Runtime files come from jsDelivr. Neither model weights nor review history are uploaded by the import or browser inference.

The model stays in IndexedDB, and the runtime stays in the app's browser cache. Reviews can run offline after installation and an initial online load of the app. Clearing site data or browser storage eviction removes those assets; import again if needed. Import in the browser or installed PWA that you actually use, since storage can differ between them. The deck's model selection and checkpoint identifier sync through Notion; the model file does not. A device without the selected checkpoint reports that it needs the model instead of applying another scheduler.

Browser inference uses a worker and the single-threaded WebAssembly CPU backend. It does not require WebGPU, a local server, or cloud hosting. [ONNX Runtime's browser support table](https://onnxruntime.ai/docs/get-started/with-javascript/web.html) lists WebAssembly support for Android browsers and Safari on iOS. Actual iOS and Android hardware remains to be tested; a phone-sized desktop viewport does not establish device compatibility or memory performance.

## Convert the pretrained model once

A converted model file is not bundled with the repository. Someone with a desktop can export it once and reuse that file on their devices. Install [uv](https://docs.astral.sh/uv/getting-started/installation/) and Git. From the tools repository root:

```sh
git clone --filter=blob:none --no-checkout https://github.com/open-spaced-repetition/srs-benchmark.git /tmp/ghostink-srs-benchmark
git -C /tmp/ghostink-srs-benchmark checkout 4ddb9fd9d6d7888ea52fc721d5ab0e6dd7a5e877

uv run ghostink-flashcards/rwkv-service/export_browser_model.py \
  --benchmark /tmp/ghostink-srs-benchmark \
  --checkpoint /tmp/ghostink-srs-benchmark/pretrain/RWKV_trained_on_101_4999.pth \
  --output /tmp/ghostink-rwkv.onnx
```

The exporter loads the SRS checkpoint on CPU, exports one recurrent step, embeds the feature/state/curve contract, and compares three ONNX recurrent steps with PyTorch. The output includes only inference weights, not learner data. A generic RWKV language model is incompatible. The browser rejects ONNX files without the Ghostink export contract.

## Optional desktop service

The existing service mode is still available. Run:

```sh
uv run ghostink-flashcards/rwkv-service/server.py \
  --benchmark /tmp/ghostink-srs-benchmark \
  --checkpoint /tmp/ghostink-srs-benchmark/pretrain/RWKV_trained_on_101_4999.pth \
  --allow-origin https://mimansajaiswal.github.io
```

Use the exact Ghostink origin for `--allow-origin`, without a path or trailing slash. For local development, use `--allow-origin http://127.0.0.1:8765`. Repeat the flag for another origin. Select **Run RWKV → Local service**, keep the service URL `http://127.0.0.1:8766`, select **Test connection**, and save. CPU inference does not require the benchmark's CUDA extension or a training dataset.

Service mode requires the service to run on the device where you study. A phone cannot use a computer's service through `127.0.0.1`, which always refers to the current device. Use browser mode on phones. Unversioned service configurations retain service mode; they do not switch automatically.

## Scheduling and persistence

- Existing decks keep FSRS 6, their 21 weights, retention, history, and due dates. New FSRS decks default to FSRS 7. Select FSRS 7 in an existing deck to use it on subsequent reviews.
- FSRS 7 stores its 34 weights in `srsConfig.fsrs.weights7`. FSRS 6 weights remain in `srsConfig.fsrs.weights`. The model choice and settings sync through the existing Notion **SRS Config** property. No Notion schema changes are required.
- Changing a model does not reschedule cards. FSRS 7 replays each card's available history before its next review. Its dual-trace memory state is separate from the legacy state and syncs through **SRS State**. Reviews within one day use fractional days and can produce minute or hour intervals.
- An explicit algorithm reset starts a fresh memory state while retaining review history for analytics. Subsequent scheduling replays only reviews after that reset.
- In service mode, requests contain chronological review times, grades, durations, study-day numbers, and card/note/deck identifiers across the collection. They do not contain questions, answers, notes, AI keys, or Notion credentials. Cloze children share their parent's note identifier; each deck maps to one preset.
- Browser mode replays the available collection timeline after initialization, then processes new reviews incrementally in the worker. History edits, undo, ID changes, or failed saves invalidate that timeline and cause replay. Reload reconstructs memory from persisted history. The optional service replays the full timeline for each request and keeps no review database. Neither mode treats an uncommitted model update as a stored learner review.
- If RWKV fails, Ghostink restores the card's prior state and retains the rating controls. It does not apply a different model's interval. Restoring a card without review history does not reconstruct its original memory; reviewed cards with no usable history cannot switch to FSRS 7 or RWKV.

## Experimental limits

RWKV-Curve uses the actual pretrained checkpoint. Browser mode uses a verified ONNX export of the upstream recurrent CPU implementation. Its residual curve is not guaranteed to decrease at every instant. Both modes find the first crossing on a 256-point logarithmic grid and refines that bracket to the requested retention. Search stops at the upstream head's time horizon (about 41 years).

Ghostink history lacks some Anki features. Queue state is approximated as learning for the first review, relearning after Again, and review otherwise. Missing durations are zero. Presets map to decks, and study days are reconstructed in the browser's current timezone with the 04:00 boundary. These assumptions mean benchmark accuracy does not establish accuracy for Ghostink. This integration supports inference, not RWKV training or personalization. Large collections can require substantial replay time and memory on phones; hardware benchmarks remain outstanding.

FSRS 7 follows the [34-weight dual-trace reference](https://open-spaced-repetition.github.io/ts-fsrs/guide/model/fsrs-7). FSRS 6 parameters and memory states cannot be directly converted to FSRS 7. The browser optimizer evaluates the selected model with that model's weights; its local search is not the upstream gradient-based trainer.

## Validation

The reference fixture in `tests/fixtures/ghostink-rwkv-reference.json` was generated from the pinned CPU model and identifies the checkpoint SHA-256. Feature tests cover multiple cards, shared notes, different decks, and elapsed days. The optional WebAssembly worker test checks incremental review, replay, undo, and failed-save recovery against that fixture:

```sh
GHOSTINK_RWKV_ONNX=/tmp/ghostink-rwkv.onnx \
GHOSTINK_ORT_DIST=/path/to/onnxruntime-web/dist \
node --test tests/ghostink-rwkv-browser.test.cjs
```

The runtime directory must contain `ort.wasm.min.mjs`, `ort-wasm-simd-threaded.mjs`, and `ort-wasm-simd-threaded.wasm` from npm package `onnxruntime-web@1.31.1`.

Browser QA has covered model import, a scheduled review, undo, and a fresh offline reload followed by another review at a 390 × 844 viewport. This does not cover real mobile hardware or live Notion synchronization.

## Check the service

```sh
curl http://127.0.0.1:8766/health
```

The response identifies `RWKV-Curve`, protocol version `1`, and the SHA-256 of the loaded checkpoint. Requests from browser origins that were not explicitly allowed receive HTTP 403.
