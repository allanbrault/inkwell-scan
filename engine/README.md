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
- **The precise check (optional).** For such a card, compares its photo with each candidate printing's catalog picture where they differ, the set symbol and number, and gives a percentage per printing: "Auto" when the set number names one with a clear lead, "Likely" above a lower threshold, otherwise ranked for the user to choose (`src/print-check.ts`, see [below](#which-printing-the-precise-check)).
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
| `@inkwell/scan-core/print-check` | the precise check: `runPrintCheck`, the bank rule (`parsePrintCheckRule`), percent labels |

Usage examples, with React and without, are in the [repository README](../README.md#using-the-engine-in-a-web-app).

## Which printing: the precise check

A reprint often shows the same picture as the original, so the recognizer cannot tell the printings apart: with `setPrintChoice` on, such a track carries a `printChoice` with its candidate printings and the recognizer's mean score for each. A bank without a `printChoice` rule in its metadata (any bank you build yourself, unless you add one) only does that with `setPrintChoice(game, true, { alwaysAsk: true })`: every printing of the picture is then a candidate. The precise check then looks at a sub-section of the card, the set symbol and collector number:

1. Every candidate's catalog picture is aligned into the first one's frame, and for each pair of printings the pixels where they differ become a mask.
2. The photo of the scanned card is aligned to them (outside those masks), and each 24 px cell under a mask scores the photo against each candidate. The cells inside the set-number zone (`src/card-zones.ts`) are the evidence.
3. The bank's `printCheck` rule turns the evidence, the alignment quality and the recognizer's scores into one probability per printing. The shown top is the decision: at or above `pAuto` the scanner files that printing ("Auto"), from `pGuess` up it is the likely printing ("Likely"), below it the user chooses among the printings, ranked. The recognizer alone never files "Auto": without set-number evidence, or when the set number does not clearly name the top (`autoMargin`), the top is capped at `unconfirmedCap`.

It runs in the embedding worker, off the main thread: a few hundred milliseconds for two or three candidates, most of it aligning the catalog pictures, which the worker keeps for the last few candidate sets (`candidates`). From the React hook:

```ts
const { checkPrint, getRecognitionProposal } = useScanEngine(/* ... */)

const proposal = getRecognitionProposal(cardId)        // the crop that named the card
const outcome = await checkPrint({
  detection: proposal?.snapshot ?? null,               // the worker warps its corners upright
  quarterTurns: proposal?.quarterTurns,                // the look that named it (0, or 2 upside down)
  references,                                          // each candidate's catalog picture (RGBA, any size), candidate order
  candidates: choice.candidates.map((c) => c.printId), // reuses the aligned references for this set
  scores: choice.candidates.map((c) => c.score),
  setNumber: setNumberZone(game, sets),                // src/card-zones.ts
  layout: setNumberLayout(game, sets),
})
// outcome: { probabilities, autoIndex, guessIndex, unconfirmed, ... } or null (no rule for this bank)
// printPercentLabels(outcome.probabilities): "75%", "<1%", ">99%", adding up to 100
```

`ScanEngine.checkPrint` is the same without React; `runPrintCheck` is the pure function (images already at 440x614).

The rule lives in the embedding bank's metadata, key `printCheck`; without it `checkPrint` answers null and the check is off for that game. Pass `rule` in the request to try one without rebuilding the bank. A malformed rule is ignored, never an error. The rule the Pokémon scanner runs, fitted on synthetic tracks and checked on phone photos:

```json
{
  "scorer": "ncc-luma", "zone": "setNumber",
  "alpha": 25.77532642299112, "bSet": 27.22553812954806,
  "qmin": 0.6, "gmin": 0.5, "minTiles": 8,
  "autoGuard": 0.5, "pStar": 0.97, "autoLayouts": ["band", "left", "right"],
  "tempered": { "alpha": 5.803589825299816, "bSet": 25.19302016242539, "alphaEmbed": 7.4884985423499675, "guardLow": 0.5, "guardHigh": 0.9 },
  "pGuess": 0.6, "pAuto": 0.8, "autoMargin": 0.5, "unconfirmedCap": 0.75
}
```

`alpha` and `bSet` weigh the recognizer's score gap and the set-number evidence; `qmin`, `gmin` and `minTiles` gate the alignment; `tempered` is the model fitted on independent pictures (the evidence counts in proportion to the alignment guard). The images must show upright cards; an upside-down photo aligns nowhere and gets the recognizer-only percentages, which is why the request carries `quarterTurns`.

## Assets

Not in this repository, on purpose:

- **Detector and recognizer models.** Released separately, as downloads attached to a GitHub release (`bun run models fetch`, listed in `models.json` at the repository root), each with its own licence: the detector is a fine-tuned Ultralytics YOLO model under AGPL-3.0, the recognizers are Apache-2.0. Or train your own with `detector/` and `recognizer/`.
- **Hash databases, embedding banks and language templates.** These are derived from card images. You build them for your game from images you are allowed to use.
- **The LiteRT and MediaPipe runtimes.** Reproducible from npm (`bun run vendor:litert`; MediaPipe's WASM ships in `@mediapipe/tasks-vision`).

## Licence

Apache License 2.0, see the repository's [LICENSE](../LICENSE) and [NOTICE](../NOTICE).
