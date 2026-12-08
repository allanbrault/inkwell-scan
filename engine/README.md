# Inkwell scan engine

Finds trading cards in a camera feed, a screen capture or a video stream and says which card each one is. Runs entirely in the browser.

This is the engine behind the card scanners of [Inkwell Overlay](https://inkwelloverlay.com): the collection scanner, the room manager's recognition tab and the Inkwell Peek browser extension all run this code.

> No npm package yet, and no model weights in the git tree (see [Assets](#assets)). The code is complete and tested; running it end to end needs a detector model and a recognizer or hash database for your game, which the rest of this repository builds. The trained models are released as downloads: `bun run models fetch` from the repository root.

## What it does

- **Detection.** A pose/segmentation detector (LiteRT.js, WebGPU with a WASM fallback) finds every card in a frame and its four corners, even when cards are rotated or partly covered.
- **Recognition**, two interchangeable matchers behind the same worker messages:
  - a **learned recognizer**: an embedding model plus a per-game embedding bank (`src/embedding-bank.ts`, the IWEB format);
  - a **perceptual-hash matcher** (pHash over the full card and art crops, `src/hashing.ts`, packed databases in `src/hash-db-binary.ts`), which needs no training at all.
- **Tracking and voting.** Cards are tracked between scans (`src/scan-engine/tracker.ts`) with a recognition budget per scan. A named card is re-checked now and then, so a card swapped under a stable box is noticed, and each card's identity is a vote over frames (`src/scan-engine/vote.ts`). Covered cards have their occluders painted out before they are embedded, and a card the whole frame could not name gets a zoomed second look.
- **Which printing (optional).** When a card's picture is printed in several sets and the reads cannot tell those prints apart, a track says so (`printChoice`) instead of naming one of them; turned on per game with `setPrintChoice` (`src/print-choice.ts`, rule read from the bank's metadata).
- **Card language.** Tells which printed language a recognized card is in by template matching the name band and text panel against the card's own reference scans. No OCR (`src/card-language/`).
- **Hand pointing (optional).** MediaPipe / TF.js hand models detect which card a finger points at (`src/pointing/`).

All heavy work runs in module Web Workers (`src/workers/`), so the page stays responsive.

## Layout

```
src/scan-engine/   ScanEngine: detector + recognizer workers, tracker, vote
src/workers/       detectorWorker, cardEmbeddingWorker, cardRecognitionWorker, cardLanguageWorker
src/card-language/ language detection (regions, profiles, templates, vote)
src/use*.ts        React hooks: useScanEngine, useCamera, useWakeLock, ...
src/pointing/      hand-pointing models (optional)
scripts/           vendor-litert-wasm.ts, write-model-integrity.ts
```

## Getting started

From the repository root, `bun install`; then in `engine/`:

```bash
bun run typecheck
bun test
bun run vendor:litert   # copies LiteRT.js's WASM runtime into engine/assets/litert-wasm
```

The sources are TypeScript modules meant to be bundled by your app (Vite works out of the box). The workers fetch their files from fixed URLs on your site:

| URL | What |
|---|---|
| `/models/<model-name>/model.tflite` | detector and recognizer models (`src/scanner-profiles.ts`) |
| `/litert-wasm/...` | the LiteRT.js runtime from `bun run vendor:litert` |
| `/<game>/card_hashes_complete.bin` | packed hash database for the hash matcher |
| `/<game>/card_embeddings.v2.bin` | embedding bank for the learned recognizer (it names its model directory) |
| `/<game>/card_languages.bin` | language templates (optional) |

`ScanEngine` (`src/scan-engine/engine.ts`) takes its workers from the caller (`SCAN_CORE_WORKERS` in `src/scan-engine/workers.ts` for a normal app). `useScanEngine` drives it from a `<video>` element.

## Main entry points

| Import | What |
|---|---|
| `@inkwell/scan-core/scan-engine/engine` | `ScanEngine`: one frame in, every tracked card out (`scan`, `recognize`, `setGame`) |
| `@inkwell/scan-core/scan-engine/workers` | `SCAN_CORE_WORKERS`, the default detector and recognizer workers |
| `@inkwell/scan-core/useScanEngine` | the React hook that drives `ScanEngine` from a `<video>` or `<canvas>` |
| `@inkwell/scan-core/useCamera`, `useWakeLock` | camera selection and lifecycle, keeping the screen on |
| `@inkwell/scan-core/scanner-profiles` | the detector profiles (model directory, pose or segmentation head, confidence) |
| `@inkwell/scan-core/useLanguageDetection` | the printed language of recognized cards (optional) |
| `@inkwell/scan-core/embedding-bank`, `hash-db-binary` | the bank and hash-database formats (readers and encoders) |

Usage examples, with React and without, are in the [repository README](../README.md#using-the-engine-in-a-web-app).

## Assets

Not in this repository, on purpose:

- **Detector and recognizer models.** Released separately, as downloads attached to a GitHub release (`bun run models fetch`, listed in `models.json` at the repository root), each with its own licence: the detector is a fine-tuned Ultralytics YOLO model under AGPL-3.0, the recognizers are Apache-2.0. Or train your own with `detector/` and `recognizer/`.
- **Hash databases, embedding banks and language templates.** These are derived from card images. You build them for your game from images you are allowed to use.
- **The LiteRT and MediaPipe runtimes.** Reproducible from npm (`bun run vendor:litert`; MediaPipe's WASM ships in `@mediapipe/tasks-vision`).

## Licence

Apache License 2.0, see the repository's [LICENSE](../LICENSE) and [NOTICE](../NOTICE).
