# recognizer: train a game's card recognizer

This directory trains the **learned recognizer** the engine runs (`engine/src/workers/cardEmbeddingWorker.ts`) and builds its **bank**.

- **The model** is a small MobileNetV3-Small network. It takes a straightened card and returns 128 numbers, an embedding. It learns to ignore glare, fingers, sleeves, blur and video compression.
- **The bank** is the embedding of every printing of the game, computed from the card art. Recognizing a card means finding the nearest bank row. The card is named only if that row clearly beats the nearest row of a *different* card. The two thresholds of that rule (`tau`, the score, and `delta`, the margin) are measured on held-out data and stored in the bank.

You train one model per game. Adding a set later only means rebuilding the bank; the model stays the same.

Training data comes from the game's card images you downloaded, used in two ways:

- **A 3D renderer** (`src/`, three.js in headless Chromium) puts the cards on tables, in hands, in sleeves and binders, under glare. It renders close-ups and multi-card scenes, then cuts out each visible card face.
- **2D degradations** of the clean art (`recog/augment.py`): perspective error, occluders, foil, blur, noise and JPEG.

Negatives (card backs, an empty table, hands) are trained to stay away from every card, so the accept rule never names them.

## A bank from a released model

The recognizers measured in the repository README's benchmark are released as downloads (Apache-2.0): `bun run models fetch`, from the repository root, installs them into `demo/public/models/`. A released recognizer comes without its bank, because a bank is the embedding of every printing's art, and the art is yours to download. Building one needs no training, no renders and no GPU. For Riftbound, from the repository root:

```bash
bun run models fetch --only riftbound      # demo/public/models/recog-riftbound-ft2-3e9d3279/
bun run catalogs fetch riftbound
bun run recognition prints riftbound
bun run recognition images riftbound
cd recognizer
uv venv --python 3.12 recog/.venv          # once; the training extras are not needed
uv pip install --python recog/.venv -r recog/pyproject.toml
recog/.venv/bin/python recog/index.py --game riftbound
recog/.venv/bin/python recog/bank.py --game riftbound --release ../demo/public/models/recog-riftbound-ft2-3e9d3279
```

`index.py` lists the printings that have art and groups identical artworks. `bank.py --release` reads the model directory's `weights.pt` (the weights of `model.tflite`, for PyTorch) and `recognizer.json`, embeds every printing like a training run's bank step, and writes `demo/public/riftbound/card_embeddings.v2.bin`, next to `models/`, where the engine fetches it (`--out <file>` writes elsewhere). Riftbound's 1.4k printings take about four minutes on a laptop CPU and half a minute with `--device mps` (Apple Silicon) or `--device cuda`; the time grows with the print count (Pokémon has about 15 times as many, Magic about 37 times, so use the GPU for those). The bank gets:

- the released model's name, so the engine loads its `model.tflite`;
- the accept rule, grouping and crop the README's benchmark row was measured with, from `recognizer.json`, instead of an evaluation (Riftbound's reads the detection's box and retries the quarter turns);
- a `fingerprint` of its inputs: the model's hash, the sorted print ids and every art file's SHA-256. The same inputs give a byte-identical bank: the views are seeded by print id, the build time is left out, and it runs on the CPU unless you pass `--device mps` or `cuda` (repeatable too, on one machine, but possibly different from the CPU's bank in the last bits). The benchmark runner records the fingerprint in each run's `run.json`.

Which model each game uses (`bun run models list`; `bun run models fetch --only <game>` fetches the right one):

| Game | Model | Accept rule (tau, delta) | Groups | Crop |
|---|---|---|---|---|
| `lorcana` | `recog-lorcana-8h-24201bcd` | 0.56, 0 | art | quad warp |
| `riftbound` | `recog-riftbound-ft2-3e9d3279` | 0.62, 0.09 | name | box, quarter-turn retry |
| `pokemon` | `recog-pokemon-ft2-5937c850` | 0.53, 0 | art | quad warp |
| `swu` | `recog-swu-ft2-0d3b890d` | 0.6, 0.05 | name | quad warp |
| `fab` | `recog-fab-ft2-33734167` | 0.6, 0.05 | name | quad warp |
| `mtg` | `recog-lorcana-8h-24201bcd` (zero-shot) | 0.6, 0.05 | card | quad warp |
| `yugioh` | `recog-lorcana-8h-24201bcd` (zero-shot) | 0.6, 0.05 | card | quad warp |

- For Lorcana, build the catalog with [`cards/lorcana/`](../cards/lorcana/README.md) (see the repository README's benchmark notes), then `bun run recognition prints lorcana`.
- For Pokémon, join reprints of one artwork into one group afterwards, as in [section 6](#6-adding-a-new-set-later): `recog/.venv/bin/python recog/art_reprints.py --game pokemon --bank ../demo/public/pokemon/card_embeddings.v2.bin`.
- Another game can use any released model zero-shot: without a released rule for the game, `bank.py --release` says so and uses tau 0.6, delta 0.05 and the game's own grouping.
- A new set later: fetch its cards and art, then re-run `index.py` and `bank.py --release`.
- To fine-tune from a released model, pass its weights to `--init`: `TRAIN_ARGS="--init ../demo/public/models/recog-lorcana-8h-24201bcd/weights.pt"` (see [section 7](#7-fine-tuning-from-another-games-model)).

The released models were trained on the publishers' card art and are meant for fan and non-commercial use; each one's `README.md` says how it was trained.

## Contents

1. [Prerequisites](#1-prerequisites)
2. [The card list and the art](#2-the-card-list-and-the-art)
3. [The Python environment](#3-the-python-environment)
4. [A 10-minute rehearsal, then a real run](#4-a-10-minute-rehearsal-then-a-real-run)
5. [Outputs, and where the engine wants them](#5-outputs-and-where-the-engine-wants-them)
6. [Adding a new set later](#6-adding-a-new-set-later)
7. [Fine-tuning from another game's model](#7-fine-tuning-from-another-games-model)
8. [Reference](#reference)

All commands below run from the repository root unless they start with `cd recognizer`.

## 1. Prerequisites

| What | Why |
|---|---|
| [Bun](https://bun.sh) 1.4+ | the card tools, the renderer, the pHash baseline |
| [uv](https://docs.astral.sh/uv/) | the Python environment (it fetches Python 3.12 itself) |
| Chromium for Playwright | the renderer runs three.js in headless Chromium (installed below) |
| A GPU is strongly recommended | Apple Silicon (MPS) or an NVIDIA card (CUDA). The CPU works for the rehearsal and is slow for a real run. |

Install once:

```bash
bun install
cd recognizer && bunx playwright-core install chromium-headless-shell && cd ..
```

On Linux, Chromium also needs its system libraries: `bunx playwright-core install-deps chromium-headless-shell` (needs root). The renderer uses the GPU through ANGLE (Metal on a Mac, EGL on Linux). If the render log warns that WebGL fell back to SwiftShader, rendering works but is about 10x slower. `SOFTWARE_GL=1` forces that software path on a machine with no GPU.

**Disk**, roughly:

| What | Size |
|---|---|
| Python environment (PyTorch, OpenCV, ONNX, LiteRT converter) | 1.6 GB |
| Card art | about 55 KB a printing: Riftbound's 1.4k ~80 MB, Lorcana's ~3k ~200 MB, MTG's artworks several GB |
| Renders (`recog/work/<game>/renders*`) | about 50 KB a crop: a real Riftbound run (`PER_CARD=8`, `SCENES=1500`) is ~23k crops, about 1.2 GB |
| Art cache (`recog/work/<game>/artcache/`, every printing's art decoded once) | about 240 KB a printing: Riftbound ~340 MB |
| A run (checkpoints, evaluation crops, exports) | 100-300 MB |

Everything generated goes under `recognizer/recog/work/` (gitignored). Point `RECOG_WORK_DIR` at another disk to keep it elsewhere.

**Time**, roughly, on an Apple Silicon laptop (M3 Pro): the rehearsal takes under 10 minutes. A real run is what you give it: `HOURS` is the training budget (6-8 h is a good first model), plus the rendering, which ran at about 3 close-ups a second per shard and 1.5 scenes (8-10 faces each) a second per shard. A first Riftbound run renders in well under an hour.

## 2. The card list and the art

The recognizer reads the same files as the rest of the repository: the catalog under `data/<game>/`, the print list `data/<game>/recognition/prints.json`, and one image a printing under `data/recognition-images/<game>/`.

```bash
bun run catalogs fetch riftbound        # the game's card catalog
bun run recognition prints riftbound    # one row per printing, with its image URL
bun run recognition images riftbound    # download the art (resumable)
```

`bun run recognition images <game> --limit 300` downloads only the first 300 printings, which is enough for the rehearsal. The recognizer trains on the printings that have art on disk and ignores the rest.

To keep the art on another disk, set `RECOGNITION_IMAGE_DIR=/path/to/images` for these commands and for the training below. To move the whole data tree, set `GAME_CATALOG_DATA_DIR`.

Game ids: `lorcana`, `riftbound`, `pokemon`, `mtg`, `onepiece`, `swu`, `fab`, `yugioh`.

## 3. The Python environment

```bash
cd recognizer
uv venv --python 3.12 recog/.venv
uv pip install --python recog/.venv -r recog/pyproject.toml --extra litert
recog/.venv/bin/python -m unittest discover -s recog -p 'test_*.py'   # 37 tests, a few seconds
```

The `litert` extra adds the converter that writes `model.tflite`, the format the engine loads. On an NVIDIA machine, check that `recog/.venv/bin/python -c "import torch; print(torch.cuda.is_available())"` prints `True`; if not, see pytorch.org for the build that matches your driver. The `coreml` extra (`COREML=1`, an iOS Core ML package) is optional. The TFJS export (`TFJS=1`, `export.py --tfjs`) is not supported in this repository: the engine loads `model.tflite`.

The tests use synthetic data only: the bank format, the matcher and its calibration, the augmentations, the batch sampler, the losses and the model.

## 4. A 10-minute rehearsal, then a real run

`recog/run.sh <game> [run-name]` runs every step in order: index, render, train, bank, eval, export. Each step is resumable, and you can stop and re-run it at any time.

First a rehearsal, every step at tiny sizes, to check that the whole chain works on your machine:

```bash
cd recognizer
HOURS=0.05 COUNT=100 SCENES=10 LITERT=1 bash recog/run.sh riftbound rehearsal
head -40 recog/work/riftbound/runs/rehearsal/report.md
```

Its numbers mean nothing: three minutes of training on a few hundred cards. What matters is that it ends with `=== done` and that `recog/work/riftbound/runs/rehearsal/web/` holds a model and a bank.

Then the real run. Download all the art first (`bun run recognition images <game>` without `--limit`):

```bash
cd recognizer
HOURS=6 PER_CARD=8 SCENES=1500 SHARDS=3 LITERT=1 bash recog/run.sh riftbound
```

Without a run name, the run is called `<game>-<date>`.

**Watch the render speed** in `recog/work/<game>/render-0.log` and `render-scenes-0.log` during the first minutes. If rendering would take too long, stop it with Ctrl-C and train on what exists: rendering resumes where it stopped. Renders are optional, because every printing also gets 2D views of its art. `STEPS=index,train,bank,eval,export` with no renders at all is a valid first run.

### The knobs (environment variables)

| Variable | Default | What it does |
|---|---|---|
| `HOURS` | 8 | the training budget. The learning-rate schedule is fitted to it, so training ends when the time does |
| `PER_CARD` | 12 | close-up renders per printing |
| `COUNT` | | total close-up renders instead of `PER_CARD`: the first `COUNT` of the same seeded sequence, so a rehearsal's renders are the real run's first ones |
| `SCENES` | 1500 | multi-card scenes, each cut into one crop per visible face (small cards, the video case). `0` turns them off |
| `SHARDS` | 2 | parallel render processes (each one is a headless Chromium) |
| `STEPS` | all | a comma-separated subset of `prints,index,render,train,bank,eval,export` |
| `DEVICE` | auto | `cuda`, `mps` or `cpu` |
| `WORKERS` | 8 | data-loader processes. Training is usually bound by these CPU augmentations, not the GPU |
| `TRAIN_ARGS` | | extra `recog/train.py` arguments, e.g. `--init <best.pt>` (section 7) |
| `LITERT` | 0 | `1` also writes the engine's `model.tflite` (section 5) |
| `COREML` | 0 | `1` also writes an iOS Core ML package (needs the `coreml` extra) |
| `REAL` | | a folder of your own labelled photos to evaluate on ([Reference](#a-real-photo-set)) |
| `PHASH_LIMIT` | 1000 | crops per set for the pHash baseline |
| `RECOG_WORK_DIR` | `recog/work` | where everything generated goes |
| `CARD_SYNTH_BACKGROUNDS` | `data/backgrounds` | a folder of `.jpg` photos the renderer may use as backdrops (optional) |
| `CARD_SYNTH_BACK` | | an image of the game's card back for the renderer. Without one it paints a plain generated back |
| `RECOG_CARD_BACKS` | | a folder with `<game>/*.jpg` card backs for the 2D negatives (optional; sleeved backs are generated anyway) |

Every step can also run alone. The Python scripts print their options with `--help` (`recog/index.py`, `recog/train.py`, `recog/bank.py`, `recog/evaluate.py`, `recog/export.py`, `recog/export_litert.py`). The renderer's options are listed at the top of `src/cli.ts`.

### What the evaluation reports

`report.md` scores the model on query sets it was not trained on:

| Set | Queries |
|---|---|
| render-seen | held-out close-ups of cards it trained on |
| render-unseen | close-ups of the **holdout** cards, which it never trained on: the honest answer to "will a new set work without retraining?" |
| scene-seen, scene-unseen | the same, for faces cut from scenes: small cards |
| art-seen, art-unseen | 2D degradations of the art |
| negative | card backs, table, hands: any name shown on one is a wrong name |

Each set reports two numbers: **named right** (shown and right, over all queries) and **wrong of shown** (shown and wrong, over shown). It also reports top-1 and the abstain rate. The accept rule is calibrated on render-seen plus the negatives, for at most 1% wrong of shown.

If the game has a perceptual-hash database (`bun run recognition hashes <game>`), the report also scores the pHash matcher on the very same crops, side by side. Without one, that baseline is skipped with a note.

## 5. Outputs, and where the engine wants them

A run writes everything into `recog/work/<game>/runs/<run>/`:

| File | What |
|---|---|
| `best.pt`, `last.pt` | PyTorch checkpoints: the best by validation, and the latest (`--resume` continues it) |
| `config.json`, `metrics.jsonl` | the run's arguments, and its loss and validation history |
| `card_embeddings.bin` | **the bank**: one row per printing, the accept rule and the model's name in its metadata (the IWEB format, `recog/bankio.py`; read by `engine/src/embedding-bank.ts`) |
| `accept.json`, `eval.json`, `report.md`, `eval-crops/` | the calibrated accept rule, the scores, the readable report, the crops the baseline scored |
| `embedder.onnx`, `embedder.meta.json` | the model as ONNX (checked against PyTorch), and its input contract |
| `web/` | with `LITERT=1`: the files to serve, laid out as the engine fetches them |

`web/` is laid out like your site's root:

```
web/models/recog-<run>-<sha8>/model.tflite    the model
web/<game>/card_embeddings.v2.bin             the bank
```

Copy both into your app's `public/` directory, so they are served at `/models/recog-<run>-<sha8>/model.tflite` and `/<game>/card_embeddings.v2.bin`.

- The engine looks for `/<game>/card_embeddings.v2.bin` (`engine/src/game-assets.ts`). When that file exists, it uses the learned recognizer for the game; without it, the game falls back to the hash database (`engine/src/recognizer-engine.ts`).
- The bank names its model directory. The engine reads the model's run name and checkpoint hash from the bank's metadata and fetches `/models/recog-<run>-<first 8 characters of the hash>/model.tflite`. So a bank and its model always travel together.
- Treat a published model directory as immutable. A retrained model gets a new hash, and so a new directory.

Without `LITERT=1`, or after you change the bank, make `web/` again with:

```bash
cd recognizer
recog/.venv/bin/python recog/export_litert.py --game <game> --run <run>
```

It converts `best.pt`, checks the result against `embedder.onnx`, and copies the current bank beside it. It refuses when the bank was built with another checkpoint (say, after more training): rebuild the bank first (`STEPS=bank,eval`), so the bank names the model it ships with.

## 6. Adding a new set later

The model does not need retraining for new cards: rebuild the bank. Fetch the new cards and their art, then re-run the index, the bank and the evaluation on the same run:

```bash
bun run catalogs fetch riftbound
bun run recognition prints riftbound --force
bun run recognition images riftbound
cd recognizer
STEPS=index,bank,eval,export LITERT=1 bash recog/run.sh riftbound <run>
```

`bank` re-embeds every printing with the run's `best.pt`. `eval` measures the accept rule again and writes it into the new bank. The model's hash is unchanged, so the model directory keeps its name. Only `card_embeddings.v2.bin` changes on your site.

For Pokémon, one more step joins reprints that show the same artwork in a new frame into one group. Run it after `run.sh`, then make `web/` again:

```bash
cd recognizer
recog/.venv/bin/python recog/art_reprints.py --game pokemon --bank recog/work/pokemon/runs/<run>/card_embeddings.bin
# optional: re-check every existing group picture by picture (split wrong merges, join missed ones)
recog/.venv/bin/python recog/art_groups_audit.py check --game pokemon --bank recog/work/pokemon/runs/<run>/card_embeddings.bin --out recog/work/pokemon/audit
recog/.venv/bin/python recog/art_groups_audit.py apply --game pokemon --bank recog/work/pokemon/runs/<run>/card_embeddings.bin --corrected recog/work/pokemon/audit/artgroups-corrected.json
recog/.venv/bin/python recog/export_litert.py --game pokemon --run <run>
```

## 7. Fine-tuning from another game's model

A model trained on one game is a much better start than ImageNet for another: a card is a card. Pass the first game's checkpoint with `--init`:

```bash
cd recognizer
HOURS=3 PER_CARD=8 SCENES=1000 LITERT=1 \
  TRAIN_ARGS="--init recog/work/lorcana/runs/<run>/best.pt" \
  bash recog/run.sh riftbound riftbound-ft
```

The embedder starts from those weights. The classification head is new, since the classes are this game's. Backbone and embedding size must match (`--backbone`, `--dim`; the defaults always do). A fine-tune usually needs fewer hours than a first run.

## Reference

### The pipeline

| Step | Script | What it does |
|---|---|---|
| prints | `bun run recognition prints <game>` | the print list (run only if it is missing) |
| index | `recog/index.py` | the printings with art; **identity groups** (near-duplicate art, so a reprint never competes with its original); a 3% **holdout** of groups never trained on |
| render | `bun src/cli.ts --scenario recog` | one card close to the lens: flat, picked up or held, with fingers, an overlapping card, a sleeve, foil, a hot spot, a tilt |
| render | `bun src/cli.ts --scenario recog-scenes` | tables, binders, stacks and broadcast-style scenes, cut into one crop per visible face |
| train | `recog/train.py` | MobileNetV3-Small (ImageNet init) to 128-d: ArcFace over identity groups, an InfoNCE term pulling every degraded view to its card's clean art, and a hinge keeping negatives under 0.55 of every card |
| bank | `recog/bank.py` | one row per printing: the mean of its clean art and 7 mild views. Rows are grouped at the game's card level (`recog/identity.py`), so an alternate art is not a rival of its own card |
| eval | `recog/evaluate.py` + `recog/phash_baseline.ts` | the scores, the calibrated accept rule, the pHash baseline |
| export | `recog/export.py`, `recog/export_litert.py` | ONNX, then `model.tflite` |

### The runtime contract

What the engine does with the model (also written to every run's `embedder.meta.json`):

1. Warp the detector's four corners to an upright 240x334 card.
2. Resize it to 160x224 (area interpolation), RGB float in [0, 1]. The ImageNet normalisation is inside the model.
3. Embed the card **and** its 180-degree turn: the detector's corner order is geometric, so a card can come out upside down.
4. Show the best bank row only when `score >= tau` and its margin over the best row of another card is `>= delta`.

The bank's metadata can also ask for the **box** crop (`cropMode: "box"`): the detection's box squashed to the card, tried at the four quarter turns (`rotationRetry`). See `engine/src/embedding-crop.ts`.

### A real-photo set

Synthetic scores rank models. Only real photos tell you how well one works in your setting. `REAL=<dir>` (or `evaluate.py --real <dir>`) reads `<dir>/labels.jsonl`, one line per card:

```json
{"image": "IMG_0412.jpg", "corners": [[x,y],[x,y],[x,y],[x,y]], "printId": "unl-131-219"}
```

- `corners` are the card's top-left, top-right, bottom-right and bottom-left corners as printed, in image pixels.
- Without `corners`, the image is taken as an already upright photo of the card.
- `printId` is the id in `prints.json`.

A few hundred phone photos across sets, sleeves and lighting is enough. `evaluate.py --calibrate --calibrate-on real` then sets the accept rule on them.

### Real detector crops (advanced)

If you run your own detector on labelled real frames, `recog/realcrops.py` describes a crop-set format, a `labels.jsonl` of 240x334 crops cut the way the engine cuts them (the quad warp and the box crop of each detection), with whole recordings marked `holdout`. With such a set:

- `train.py --real-crops <dir>` mixes the crops into training;
- `recog/calibrate_real.py` sets the accept rule and the crop mode on the held-out crops, and `--write` stores them in the bank;
- `recog/accept_sweep.py` prints the trade-off around a rule.

Building such a set is up to you. Nothing here labels frames.

### Files

```
recog/work/<game>/index.json                    identity groups + holdout
recog/work/<game>/artcache/                     the art resized once, for the data loader
recog/work/<game>/renders/{crops,meta}/         close-up renders (resumable)
recog/work/<game>/renders-scenes/{crops,meta}/  faces cut from scenes (resumable)
recog/work/<game>/runs/<run>/                   see section 5
```

## Licence

Apache-2.0, like the rest of the repository except `detector/`. This directory imports no Ultralytics code. Card images belong to their publishers. Train on images you are allowed to use, and check before you publish a model or a bank derived from them.
