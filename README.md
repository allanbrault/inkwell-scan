# Inkwell scan

<p align="center"><a href="docs/media/hero.mp4"><img src="docs/media/hero.gif" alt="The demo page boxing and naming the cards on Disney Lorcana, Riftbound, Magic: The Gathering, Pokémon and Flesh and Blood tables from tournament broadcasts" width="600"></a></p>

<p align="center"><sub>The <a href="demo/"><code>demo/</code></a> page on recent tournament broadcasts of Disney Lorcana, Riftbound, Magic: The Gathering, Pokémon and Flesh and Blood (cropped to the table): 8 to 21 cards found and named per frame, live in the browser, detector on WebGPU, ~10 scans/s. Click for the MP4.<br>Footage: Disney Lorcana Challenge Ghent 2026 (Ravensburger), a Riftbound Showdown Series broadcast, Magic: The Gathering Pro Tour Secrets of Strixhaven (Wizards of the Coast), 2026 Pokémon World Championships (Play! Pokémon) and Flesh and Blood Pro Tour Las Vegas (Legend Story Studios); the footage belongs to their producers.</sub></p>

Point a camera, a screen capture or a stream at a table of trading cards, and get back every card's position and name, live, in the browser.

Inkwell scan is the card-scanning stack behind [Inkwell Overlay](https://inkwelloverlay.com), a stream overlay and collection tool for trading card games. The same engine runs three very different scanners there:

- a **collection scanner**: a phone camera held over one card at a time;
- **stream recognition**: a broadcast frame with a dozen small, overlapping cards on two players' boards;
- a **browser extension**: hover a card in a video to see it full size.

This repository is the part of that stack that is not specific to Inkwell: the engine that runs in the browser, and the tools that build everything it needs for a game: card lists, art, a detector and a recognizer.

> **No card images or card databases are distributed, and no model weights are in the git tree.** This repository ships the tools: you fetch a game's cards from its public sources and train the models yourself, on your own machine. The trained models measured in the [benchmark](#benchmark-and-performance) are released separately, as downloads attached to a GitHub release: `bun run models fetch` installs them (see [Quick start](#quick-start)), and you build each game's bank from your own copy of its art. Everything below runs from a fresh clone. The exceptions are small: the demo clips in `docs/media/`, the benchmark's frozen lists of the cards its scenes draw (`detector/bench/suites/`), and `lorcana/`'s build configuration files such as `coconut-cards.json`.

## Contents

- [How it works](#how-it-works)
- [Quick start](#quick-start)
- [End to end: from nothing to a working scanner](#end-to-end-from-nothing-to-a-working-scanner)
- [The parts](#the-parts)
- [Using the engine in a web app](#using-the-engine-in-a-web-app)
- [What the engine needs at runtime](#what-the-engine-needs-at-runtime)
- [Supporting a new game](#supporting-a-new-game)
- [Benchmark and performance](#benchmark-and-performance)
- [Contributing](#contributing)
- [Licences](#licences)

## How it works

Scanning a frame is two questions, answered by two models:

1. **Where are the cards?** A small detector (a YOLO pose or segmentation model) finds every card in the frame, with its four corners when it can see them. It is game-agnostic: a card is a card.
2. **Which card is this one?** Each card is cut out, straightened to a flat rectangle, and recognized by one of two interchangeable matchers:
   - a **learned recognizer**: a MobileNetV3 model turns the card into 128 numbers, which are compared against a **bank** holding the same 128 numbers for every printing of the game. It is robust to glare, sleeves, fingers and blur. You train one model per game; adding a new set later only means rebuilding the bank.
   - a **perceptual-hash matcher**: a pHash of the card and of crops of its art, looked up in a hash database. No training at all, less robust.

Around those two models, the engine does what makes it usable on real video:

- **Tracking.** A card that stays put is not recognized again every frame. Each card gets a track, a recognition budget is spent per scan on the tracks that need it (the card under the cursor or the frame centre first), and named cards are re-checked now and then so a card swapped under a stable box is noticed.
- **Voting.** A card's name is a vote over several frames, not one frame's guess.
- **Occlusion.** Cards lying on top of a card are painted out before it is recognized.
- **Zoom.** A card the whole frame was too small to name gets a second, zoomed look.
- **Card language** (optional). For a game printed in several languages, the printed language of a recognized card is found by comparing its text regions with the card's own reference scans in each language. No OCR.

Everything runs on the device, in Web Workers: [LiteRT.js](https://ai.google.dev/edge/litert) runs the models (WebGPU, with a WASM fallback) and OpenCV.js does the image geometry. Nothing is sent to a server.

```
 video frame
     |
     v
 detector worker ------------ "7 cards, here are their corners"
     |
     v
 tracker --------------------- which cards need a (re)look this scan?
     |
     v
 cut + straighten + paint out occluders
     |
     v
 recognizer worker ---------- learned bank or hash DB: "card X, 0.94"
     |
     v
 per-card vote -------------- { track id, corners, card id } for each card
```

## Quick start

Requires [Bun](https://bun.sh) 1.4 or newer.

```bash
git clone https://github.com/allanbrault/inkwell-scan.git
cd inkwell-scan
bun install
bun run typecheck
bun run test
```

The tests cover every part's logic with synthetic data (geometry, decoding, tracking, voting, the database formats, the catalog parsers); they need no network, no models and no GPU.

### The fast path: the released models

The detector and the five recognizers measured in the [benchmark](#benchmark-and-performance) are released as downloads (release `models-2026-11`; the detector is AGPL-3.0, the recognizers Apache-2.0, see [Licences](#licences)). With them, a working scanner for Riftbound needs no training, only the card art its bank is built from:

```bash
bun run models fetch                      # the detector and the recognizers, verified, into demo/public/models/

bun run catalogs fetch riftbound          # the card list, the print list and the art (~1.4k images, ~75 MB)
bun run recognition prints riftbound
bun run recognition images riftbound

cd recognizer                             # the bank: every printing's embedding (Python 3.12 and uv)
uv venv --python 3.12 recog/.venv
uv pip install --python recog/.venv -r recog/pyproject.toml
recog/.venv/bin/python recog/index.py --game riftbound
recog/.venv/bin/python recog/bank.py --game riftbound --release ../demo/public/models/recog-riftbound-ft2-3e9d3279
cd ..

bun run demo                              # http://127.0.0.1:4310: pick a video or the webcam
```

`bank.py --release` writes `demo/public/riftbound/card_embeddings.v2.bin` with the accept rule and crop the benchmark measured, in about four minutes on a laptop CPU (half a minute with `--device mps` on Apple Silicon, or `--device cuda`). `bun run models list` shows which model each game uses (Magic and Yu-Gi-Oh! run the Lorcana model over their own banks), and `bun run models fetch --only <game>` fetches just that one; the [recognizer README](recognizer/README.md#a-bank-from-a-released-model) has the details. To train your own models instead, read on.

## End to end: from nothing to a working scanner

The shortest path to models of your own, for Riftbound, on one machine. Each step has its own README with the details and the options. (To use the released models instead of training, see [the fast path](#the-fast-path-the-released-models).)

**1. Fetch the cards and their art** ([cards/](cards/README.md), [recognition/](recognition/README.md))

```bash
bun run catalogs fetch riftbound          # the card list, from the game's public source
bun run recognition prints riftbound      # one entry per distinct artwork
bun run recognition images riftbound      # download the art (~1.4k images, ~75 MB)
```

**2a. The quick recognizer: a hash database** (no training, a few seconds)

```bash
bun run recognition hashes riftbound      # data/riftbound/recognition/card_hashes_complete.bin
```

**2b. Or the better one: train a learned recognizer** ([recognizer/](recognizer/README.md), Python 3.12 and [uv](https://docs.astral.sh/uv/))

```bash
cd recognizer
bunx playwright-core install chromium-headless-shell
uv venv --python 3.12 recog/.venv
uv pip install --python recog/.venv -r recog/pyproject.toml --extra litert
HOURS=0.05 COUNT=100 SCENES=10 LITERT=1 bash recog/run.sh riftbound rehearsal   # ~10 min rehearsal
HOURS=6 PER_CARD=8 SCENES=1500 SHARDS=3 LITERT=1 bash recog/run.sh riftbound    # the real run
cd ..
```

The first run is a rehearsal: every step at a tiny size, to check the chain on your machine. `rehearsal` is only its run name, and its scores mean nothing. The second is the real run, named `riftbound-<date>`.

`recog/run.sh` runs these steps in order. Each one resumes where it stopped, and `STEPS=` picks a subset.

1. **index**: lists the prints that have art and groups near-identical artworks. 3% of the groups stay out of training, to test on cards the model has never seen.
2. **render**: a three.js scene in headless Chromium, driven by Playwright, photographs the cards. Close-ups (`PER_CARD` per print, or `COUNT` in all) show one card flat, held, or held up to the lens. They add sleeves, fingers and hands, an overlapping card, playmats, glare, foil, camera angles and room light. One in eight is also blurred, noisy and dark. Scenes (`SCENES`) are tables, binders and stacks, cut into one crop per visible card, for small cards. `SHARDS` browsers render at once.
3. **train**: a MobileNetV3-Small, starting from ImageNet weights, learns to turn a card image into 128 numbers, an embedding. It sees the renders and 2D degradations of the clean art. The loss pulls views of one card together and towards its clean art, and keeps card backs, tables and hands away from every card. `HOURS` is the training time. `TRAIN_ARGS="--init <best.pt>"` fine-tunes another game's model instead.
4. **bank**: embeds every print from its clean art into `card_embeddings.bin`, one row per print (the IWEB format). A new set means rebuilding the bank, not retraining.
5. **eval**: scores held-out crops and non-cards, and picks the accept rule: a minimum score and a margin over the nearest other card, for at most 1% wrong of the names shown. The rule goes into the bank, the scores into `report.md`.
6. **export**: writes ONNX, then with `LITERT=1` the `model.tflite` the engine loads. The model and the bank land in `recognizer/recog/work/riftbound/runs/<run>/web/`, laid out as the engine fetches them.

Training uses an NVIDIA GPU, else Apple Silicon, else the CPU, which suits only the rehearsal. On an Apple Silicon laptop the rehearsal takes under 10 minutes. The real run takes its 6 training hours plus under an hour of rendering, and about 3.5 GB of disk.

**3. Train the card detector** ([detector/](detector/README.md), AGPL-3.0)

```bash
cd detector
bash scripts/bootstrap.sh --smoke          # installs everything, renders, trains a tiny model on CPU (~2 min)
bun run pipeline configs/apple-silicon.yaml   # or gpu-8gb.yaml / gpu-24gb.yaml / multi-gpu.yaml: a real model
cd ..
```

One detector works for most games: it learns what a card looks like, not which card it is. The deliverable is `detector/dist/<run>/model.tflite`.

**4. Try it** ([demo/](demo/README.md))

Copy the files into `demo/public/` (the demo README has the exact layout; `bun run models fetch` puts the released models there), then:

```bash
bun run demo                               # http://127.0.0.1:4310: pick a video or the webcam
```

**5. Use it in your app** with the engine, below.

## The parts

| Directory | What it does | Main commands | Licence |
|---|---|---|---|
| [`cards/`](cards/README.md) | fetch a game's catalog from its public source, for all eight games: Disney Lorcana (from Lorcast), Riftbound, Magic, One Piece, Star Wars: Unlimited, Flesh and Blood, Pokémon, Yu-Gi-Oh!; every printing of Magic, Flesh and Blood, Pokémon and Yu-Gi-Oh! cards | `bun run catalogs fetch <game>` | Apache-2.0 |
| [`lorcana/`](lorcana/README.md) | optional, Lorcana only: build its catalog from the official sources instead (Ravensburger en/fr/de/it, Takara Tomy ja), then its images, thumbnails and hashes | `bun run lorcana fetch\|build\|images` | Apache-2.0 |
| [`recognition/`](recognition/README.md) | list each distinct artwork, download the art, build the hash database and card-language templates | `bun run recognition prints\|images\|hashes\|languages <game>` | Apache-2.0 |
| [`recognizer/`](recognizer/README.md) | render training crops in 3D, train the embedding model, build the bank, export `model.tflite` | `bash recog/run.sh <game> [run]` | Apache-2.0 |
| [`detector/`](detector/README.md) | render synthetic table scenes, train the YOLO detector, export `model.tflite` | `bun run pipeline configs/<config>.yaml` | **AGPL-3.0** |
| [`engine/`](engine/README.md) | run detection, recognition, tracking and card language in the browser | a library: `ScanEngine`, `useScanEngine` | Apache-2.0 |
| [`demo/`](demo/README.md) | a page to try your models on a video or a webcam | `bun run demo` | Apache-2.0 |
| `vendor/` | small shared modules (card types) | | Apache-2.0 |

Lorcana is one of the eight games, and `cards/` fetches it like the others. It also has a directory of its own because it was Inkwell's first game, and its pipeline grew further than Lorcast's data goes: the publisher's own catalog in English, French, German and Italian, Japanese from a second source, and its own image and thumbnail steps. `recognition/` reads that catalog when you have built it, and the Lorcast one otherwise. The Lorcana pipeline is expected to merge into the shared catalog tools.

## Using the engine in a web app

The engine is TypeScript source meant to be bundled by your app. [Vite](https://vite.dev) works as is; the workers are referenced with `new URL(..., import.meta.url)`, which the bundler turns into worker chunks. There is no npm package yet: clone this repository into your own workspaces (or add it as a git submodule), add its `engine` and `vendor/*` directories to your workspaces, and import `@inkwell/scan-core/...`.

### With React

`useScanEngine` drives the whole engine from a `<video>` (or `<canvas>`) element:

```tsx
import { useRef } from 'react'
import { useScanEngine } from '@inkwell/scan-core/useScanEngine'

export function Scanner() {
  const videoRef = useRef<HTMLVideoElement>(null)
  const { tracks, isReady } = useScanEngine(videoRef, {
    gameId: 'lorcana',   // assets are fetched from /lorcana/...
    enabled: true,       // scan while true
    focusCenter: true,   // recognize the card nearest the centre first
  })

  return (
    <>
      <video ref={videoRef} autoPlay playsInline muted />
      {!isReady && <p>Loading models...</p>}
      <ul>
        {tracks.map((t) => (
          <li key={t.id}>{t.cardId ?? 'recognizing...'}</li>
        ))}
      </ul>
    </>
  )
}
```

`useCamera` (camera selection and lifecycle) and `useWakeLock` are there too.

### Without React

`ScanEngine` takes one frame at a time and returns every card it is tracking:

```ts
import { ScanEngine } from '@inkwell/scan-core/scan-engine/engine'
import { SCAN_CORE_WORKERS } from '@inkwell/scan-core/scan-engine/workers'

const engine = new ScanEngine({
  workers: SCAN_CORE_WORKERS,               // the engine's own detector and recognizer workers
  onStatus: (status) => console.log(status), // loading -> ready (with the backend) or error
})
await engine.setGame('lorcana', { recognizer: 'embedding' }) // or 'hash'

const canvas = new OffscreenCanvas(video.videoWidth, video.videoHeight)
const context = canvas.getContext('2d')!
context.drawImage(video, 0, 0)
const frame = context.getImageData(0, 0, canvas.width, canvas.height)

const { tracks } = await engine.scan(frame.data.buffer, canvas.width, canvas.height, {
  focus: { x: canvas.width / 2, y: canvas.height / 2 }, // optional: this card first
})
for (const track of tracks) {
  console.log(track.id, track.cardId, track.bbox, track.quad) // cardId is null until named
}

engine.dispose() // when done
```

Call `scan` again for the next frame (scans are serialized; the frame buffer is transferred to the worker). `engine.recognize(detection)` names a single crop you cut yourself, for a fixed-box scanner.

## What the engine needs at runtime

The workers fetch their files from fixed paths on your site. Serve them from your app's `public/` directory:

| Path | What | How to get it |
|---|---|---|
| `/models/<detector>/model.tflite` | the card detector | `detector/`: `dist/<run>/model.tflite`, or the released one (`bun run models fetch`) |
| `/models/<detector>/model-integrity.json` | sizes and hashes, to catch truncated downloads | `bun engine/scripts/write-model-integrity.ts <dir>` |
| `/models/recog-<run>-<sha8>/model.tflite` | a game's learned recognizer | `recognizer/`: `runs/<run>/web/models/`, or a released one (`bun run models fetch`) |
| `/<game>/card_embeddings.v2.bin` | the game's bank, which names its recognizer directory | `recognizer/`: `runs/<run>/web/<game>/`, or `recog/bank.py --release` over a released model |
| `/<game>/card_hashes_complete.bin` | hash database, used when a game has no bank | `bun run recognition hashes <game>` |
| `/<game>/card_languages.bin` | card-language templates (optional) | `bun run recognition languages <game>` |
| `/litert-wasm/*` | the LiteRT.js runtime | `bun run --cwd engine vendor:litert`, then copy `engine/assets/litert-wasm` |

The detector a scan uses is a **scanner profile** (`engine/src/scanner-profiles.ts`): an id, the model directory, the model type (pose or segmentation), its confidence cut. Profiles are an allowlist; to use your own detector, add a profile for it or serve it under the default profile's directory name.

## Supporting a new game

Nothing in the engine is specific to one game. A game is a directory of files on your site (`/<game>/...`) and an id you pass to `setGame` / `gameId`. The detector is shared; what a game needs is its card list and art (`cards/`, `recognition/`) and a recognizer: a hash database, or a trained model and its bank (`recognizer/`). A game whose cards look like another's can start from that game's recognizer and fine-tune it (see the recognizer README).

To add a source for a game the tools do not fetch yet, add a fetcher under `cards/src/sources/` and a print list under `recognition/src/prints/`; the existing games are the examples. A new game goes in `cards/`, not in a directory of its own like `lorcana/` (see the note under [The parts](#the-parts)).

Inkwell runs this stack for Disney Lorcana, Riftbound, Pokémon, Magic: The Gathering, Star Wars: Unlimited, Flesh and Blood, One Piece and Yu-Gi-Oh!. `cards/` fetches all eight; for Lorcana, [`lorcana/`](lorcana/README.md) can build a fuller catalog from the official sources instead. Inkwell's own build adds a few extras that are not published: marketplace scans for the Pokémon cards TCGdex has none of, Japan's own Pokémon cards, and Yu-Gi-Oh! art re-hosted on Inkwell's CDN.

## Benchmark and performance

### Browser support

- Runs in current Chrome, Edge, Firefox and Safari, desktop and iOS.
- WebGPU is used when available and falls back to WASM. On WASM, scanning is slower but works the same.
- The engine needs module Web Workers and `OffscreenCanvas`.
- On phones, scanning back-to-back keeps the GPU busy and warms the device. The React hook takes an `intervalMs` to pace it.

### Accuracy

These numbers were measured with Inkwell's own trained models, which are released as downloads (`bun run models fetch`, release `models-2026-11`), each game's bank built from Inkwell's copy of the art. They show what the pipeline reaches when trained as described above; models you train will score differently.

The benchmark is a set of synthetic scenes rendered with the detector's three.js renderer (`detector/datagen/render`), so every card's identity, corners and visible fraction are known exactly. A scene is a pure function of its address, `(seed, game, preset, index)`, and of the game's print list. Suite v2 is frozen in this repository (`detector/bench/suites/v2/`): for each game it records the print list's length and the prints its scenes draw, so it renders the same cards in the same layouts on any machine, whatever the catalogs have become since. Its tools are in `detector/bench/` (see [The card benchmark](detector/README.md#the-card-benchmark)).

Suite **v2**: seed `1`, 7 games x 10 presets x 20 scenes = 1,400 frames, 8,868 labelled card faces, 7,339 of them scored. Each frame is scanned 6 times from a fresh engine state, as on a paused video, and the tracks of the last scan are scored. A face is scored when at least half of it is visible and it is at least 32 px wide. Detections are matched to faces at box IoU 0.5 or more. Each scored face ends as **right** (found and named as its card), **wrong** (found and named as another card), **silent** (found, no name shown) or **missed** (not found). Identity is the card, not the printing (for Magic, the oracle id). A **phantom** is a name shown on something that is not a scored card (a card back, a deck box, the mat).

| Game | Recognizer | Scored faces | Found | Right | Wrong | Silent | Phantom names per frame | Right, mean over presets |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| Disney Lorcana | `lorcana-8h` | 1,037 | 98.3% | 88.6% | 2.4% | 7.2% | 0.01 | 79.3% |
| Riftbound | `riftbound-ft2` | 1,147 | 97.7% | 90.3% | 5.7% | 1.7% | 0.04 | 87.6% |
| Pokémon | `pokemon-ft2` | 1,057 | 98.6% | 91.2% | 3.2% | 4.2% | 0.03 | 84.6% |
| Magic: The Gathering | `lorcana-8h`, Magic bank | 1,050 | 98.7% | 89.2% | 1.0% | 8.4% | 0.02 | 81.5% |
| Star Wars: Unlimited | `swu-ft2` | 990 | 98.0% | 88.7% | 2.5% | 6.8% | 0.01 | 84.2% |
| Flesh and Blood | `fab-ft2` | 1,072 | 98.7% | 89.4% | 3.5% | 5.8% | 0.01 | 86.1% |
| Yu-Gi-Oh! | `lorcana-8h`, Yu-Gi-Oh! bank | 986 | 98.5% | 87.7% | 1.5% | 9.2% | 0.09 | 79.2% |
| **All** | | **7,339** | **98.3%** | **89.3%** | **2.9%** | **6.1%** | **0.03** | **83.2%** |

Found, right, wrong and silent pool every scored face of a game. The last column is the benchmark's headline score: the right rate of each preset, averaged over the presets, so a preset with 40 faces weighs as much as one with 2,500. Its counterpart for wrong names is 2.2% over all games.

By preset, all games pooled:

| Preset | What it shows | Scored faces | Right | Wrong | Silent | Missed |
|---|---|---:|---:|---:|---:|---:|
| `single-desk` | one card lying on a desk or a playmat | 140 | 97.9% | 1.4% | 0.7% | 0.0% |
| `single-held` | one card picked up in a thumb grip, tilted towards the lens | 151 | 62.3% | 0.7% | 33.1% | 4.0% |
| `single-webcam` | one card held up to a webcam | 140 | 95.7% | 2.1% | 2.1% | 0.0% |
| `binder-closeup` | a binder page framed on one pocket | 140 | 97.1% | 2.1% | 0.7% | 0.0% |
| `binder-page` | a whole nine-pocket binder page | 831 | 98.2% | 1.0% | 0.8% | 0.0% |
| `table-casual` | a game on a kitchen table, from a phone or a webcam | 1,456 | 88.8% | 4.1% | 4.8% | 2.3% |
| `table-hand` | the same, with a fanned hand held face up | 1,569 | 87.3% | 3.4% | 7.7% | 1.7% |
| `competition` | a tournament table under a fixed stream camera | 2,564 | 89.2% | 3.1% | 5.9% | 1.7% |
| `overlap` | piles of cards, partly hidden | 305 | 91.8% | 0.7% | 7.5% | 0.0% |
| `hard` | low light, dark sleeves, steep angles, cards half out of frame, blur | 43 | 23.3% | 4.7% | 44.2% | 27.9% |

**Learned recognizer or hash database.** The same comparison on the earlier suite **v1** (seed `1`, the same 1,400 addresses rendered with an earlier version of the renderer, 7,301 scored faces), with the engine as it was on 2026-10-30 before its box-crop fallback for detections without corners, so the learned row is lower than in the table above:

| Recognizer | Right | Wrong | Silent | Right, mean over presets | Wrong, mean over presets |
|---|---:|---:|---:|---:|---:|
| learned recognizer and bank | 87.5% | 2.6% | 8.1% | 74.6% | 1.5% |
| perceptual-hash database | 58.0% | 8.1% | 32.1% | 50.5% | 7.0% |

**What was measured.** The detector is `pc-ft2-last-pose-640`, the engine's default scanner profile. Recognizers, by the model directory each bank names: `recog-lorcana-8h-24201bcd` (Disney Lorcana, and the bank-only Magic and Yu-Gi-Oh! setups, which run the Lorcana model over their own banks), `recog-riftbound-ft2-3e9d3279`, `recog-pokemon-ft2-5937c850`, `recog-swu-ft2-0d3b890d`, `recog-fab-ft2-33734167`. The scenes draw their cards from each game's print list: 3,558 Disney Lorcana, 1,395 Riftbound, 19,665 Pokémon, 50,062 Magic, 2,387 Star Wars: Unlimited, 9,947 Flesh and Blood and 14,573 Yu-Gi-Oh! prints. Both suites were scored on 2026-10-30, with the engine of that day running the models' TensorFlow.js export. The engine has since moved to LiteRT.js (2026-11-08) with the same weights, and its workers are tested against the TensorFlow.js outputs. Several banks have since been rebuilt with newer sets, with the same models.

### How to re-run it

Rendering the frames and running the engine need Chromium: `bunx playwright-core install chromium-headless-shell`, or an installed Google Chrome.

The frames and the card art are not in this repository: the commands below download each game's art from its public source and render the frames on your machine. Run them from the repository root, per game (`lorcana`, `riftbound`, `pokemon`, `mtg`, `swu`, `fab`, `yugioh`; Riftbound shown):

```bash
bun install

# 1. The cards: the catalog, the print list, and the art of the prints the suite draws
bun run catalogs fetch riftbound
bun run recognition prints riftbound
bun run recognition images riftbound --prints detector/bench/suites/v2/riftbound.json

# 2. The background photos (COCO 2017 images, fetched by id), then the frames:
#    detector/data/bench/v2/<game>/<preset>/<index>.jpg and .json (ground truth)
bun run --cwd detector bench:backgrounds
bun run --cwd detector bench:render --suite v2 --games riftbound

# 3. The models in demo/public/: the released ones and the game's bank built from
#    them reproduce the rows above (or put your own there, see demo/README.md)
bun run models fetch --only riftbound --detector
(cd recognizer && recog/.venv/bin/python recog/index.py --game riftbound \
  && recog/.venv/bin/python recog/bank.py --game riftbound --release ../demo/public/models/recog-riftbound-ft2-3e9d3279)

#    then the demo, in another terminal: its page bench.html is the engine the runner drives
bun run demo

# 4. Run the engine over every frame (6 scans each), then score
bun run --cwd detector bench:run --suite data/bench/v2 --label mine
bun run --cwd detector bench:score --suite data/bench/v2 --runs mine
```

`bench:score` prints the two tables above (pooled by game and by preset) and the per game and preset cells, and writes `score-card.json` next to the run. `bench:run` records in the run's `run.json` what it measured, per game: the detector's and recognizer's SHA-256 and the bank's fingerprint. Two runs side by side, `--runs mine,other`, adds a paired bootstrap of the difference. `--per 3` renders only the first 3 scenes of each preset, for a quick look; the full suite is 1,400 frames, about 10 minutes to render on a laptop GPU.

Per game:

- **Disney Lorcana:** build the catalog with [`lorcana/`](lorcana) instead of the first three commands: `bun run lorcana fetch --source ravensburger`, `bun run lorcana build --yes`, `bun run lorcana images` (every card's art, a few GB), then `bun run recognition prints lorcana`. Its print list holds every print the suite draws. The quicker Lorcast route (`catalogs fetch lorcana`, `recognition prints lorcana --source lorcast`) lacks 199 of them, 84 of the 1,037 scored faces.
- **Flesh and Blood:** no `catalogs fetch`; `recognition prints fab` downloads its own dataset, which holds every print the suite draws.
- **Magic:** the full art is about 5 GB, which `--prints` avoids. For 93 drawn prints (32 scored faces) the suite's card id is not the one the public catalog gives today. The scorer therefore checks a face's card through your own print list (`--card-ids local`, the default), the same id space your recognizer's bank answers in; `--card-ids suite` scores against the ids as rendered.
- **Pokémon, Riftbound, Star Wars: Unlimited:** the public print lists hold every print the suite draws.
- **Yu-Gi-Oh!:** 21 drawn prints have since left the catalog (3 of the 986 scored faces); see below.

What is the same on your machine and what is not:

- **The same:** which cards each scene draws, their corners, visible fractions and labels, so the scored faces are the ones above. The renderer and the three surface textures (`detector/assets/surfaces`, generated for this project) are in the repository; `bench:render --suite v2` refuses to run without the textures, because whether they exist changes the layout of every scene.
- **Other pixels, same labels:** the card art comes from the public sources at their own resolution, the COCO photos are the originals rather than the re-encoded copies the suite was rendered with, and the card backs are yours to supply (`demo/public/<game>/images/card-back.jpg`; without one the renderer draws a generated back). Seven of the suite's 135 background photos are photos of publisher playmats and are not published; 199 of the 1,400 scenes may show one, and get a plain stand-in instead.
- **Not scored:** a drawn print whose art is not available on your machine is rendered as a blank card and left out of the score: for suite v2, the 21 Yu-Gi-Oh! prints above, and anything a source has removed since 2026-11-17, when every game's public print list was checked against the suite. `bench:render` lists every print it has no art for, and `bench:score` says how many faces it left out.
- **The models:** `bun run models fetch` installs the ones measured above, and `bank.py --release` builds each game's bank with the accept rule and crop its row was measured with (the [recognizer README](recognizer/README.md#a-bank-from-a-released-model) has the command per game). The bank is built from your copy of the art, so it is not byte-identical to the one measured: it records a fingerprint of its inputs (the model's hash, the sorted print ids, every art file's SHA-256), and two runs whose `run.json` show the same fingerprint used the same bank. With models of your own, your numbers are your models' numbers, scored on the same faces with the same rules.

### Speed

Measured on an Apple M3 Pro laptop, headless Chrome 156, LiteRT.js, through the engine's own workers, on one 1280x720 frame showing 10 cards, on 2026-11-08:

| Step | WebGPU | WASM fallback |
|---|---:|---:|
| Detector (`pc-ft2-last-pose-640`), one frame, median of 12 | 18.7 ms | 116.1 ms |
| Recognizer (`recog-lorcana-8h-24201bcd`), the frame's 10 cards one after another, including straightening each card | 86 ms | 107 ms |

A scan does not recognize every card: the tracker spends a per-scan recognition budget on the cards that need it, so a scan usually costs one detector pass and a few recognizer passes. Only this one machine was measured: no Windows or Linux machine, no discrete GPU and no phone.

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md): this repository is exported from Inkwell's main repository, so accepted pull requests are squash-merged here and then synced back, with your authorship kept. Please report security issues privately, see [SECURITY.md](SECURITY.md).

## Licences

- Everything is under the Apache License 2.0 ([LICENSE](LICENSE), [NOTICE](NOTICE)), except `detector/`, which is AGPL-3.0 ([detector/LICENSE](detector/LICENSE)) because it trains with Ultralytics YOLO. Models you train with it carry Ultralytics' terms.
- The released models (`bun run models fetch`; downloads attached to the GitHub release, not in the git tree) carry their own licence file: the detector `pc-ft2-last-pose-640` is AGPL-3.0, an Ultralytics model like any `detector/` trains; the recognizers are Apache-2.0. They were trained on the card art the publishers make public, and are meant for fan, personal and non-commercial use: what you build with them stays subject to each publisher's terms for its art and names. Each model's `README.md` says how it was trained.
- The tools download card data and images from each game's public sources; each source's terms apply to what you download (see the cards and recognition READMEs).
- `docs/media/` is not covered by this repository's licences: its clips show excerpts of tournament broadcasts, whose footage and card art belong to their producers and publishers, and are shown only to demonstrate the software. To ask for a clip's removal, use the private reporting link in [SECURITY.md](SECURITY.md).
- Card games, card names and card images belong to their publishers. This project is not affiliated with, endorsed or sponsored by Disney, Ravensburger, Wizards of the Coast, Riot Games, The Pokémon Company, Konami, Bandai, Fantasy Flight Games, Legend Story Studios or any other card game publisher.
