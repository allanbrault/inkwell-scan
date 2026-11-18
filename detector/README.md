# detector

Train the card detector the engine runs: a small model that finds every
**face-up trading card** in a photo, a webcam frame or a stream, and gives back
its four corners.

The hard part of a card detector is not the network, it is the data: nobody has
fifty thousand labelled photographs of card tables. So this directory renders
them. A three.js scene puts card art on tables, playmats, binders and broadcast
overlays under varied lighting (sleeved, foiled, fanned, stacked, overlapped,
blurred, tilted, clipped by the frame, held in a hand) and writes pixel-perfect
labels for free, because it knows where every card is. If you have hand-labelled
real frames, they are folded in on top and the model is scored on them.

```
assets/cards/       three.js renderer          Ultralytics
card art     -->    ~5-10 img/s         -->    YOLO26n pose (4 corners)   -->  best.pt
(bun run cards)     labels: pose/seg/obb       YOLO26n seg  (mask)             best.onnx
                                                                               model.tflite  (the engine's)
your real frames    hand labels         -->    eval on your real test sets -->  metrics.md
(optional)
```

One command runs the whole thing on Apple Silicon (MPS), NVIDIA (CUDA) or plain
CPU:

```bash
bun run pipeline configs/smoke.yaml
```

**Licence: AGPL-3.0** ([LICENSE](LICENSE)), unlike the rest of this repository
(Apache-2.0). This directory trains with [Ultralytics
YOLO](https://github.com/ultralytics/ultralytics), which is AGPL-3.0, and the
models it produces are Ultralytics models. Read Ultralytics' licensing terms
before you ship one.

---

## Quick start

From a clone of this repository, on a machine with nothing installed:

```bash
cd detector
bash scripts/bootstrap.sh --smoke
```

That installs [bun](https://bun.sh) and [uv](https://docs.astral.sh/uv/) if they
are missing, installs the bun dependencies, creates the python venv
(`train/.venv`, python 3.12, with the LiteRT export extra), fetches chromium and
the YOLO26 base weights, downloads ~2 100 card artworks from seven games' own
public sources, prints the doctor table, and then runs `configs/smoke.yaml`:
60 renders, one epoch on CPU, the exports, in about two minutes. It is
re-runnable: every step that is already done is skipped.

`bash scripts/bootstrap.sh --per-game 40 --smoke` downloads 40 artworks per game
instead of 300, which is all the smoke run uses.

Needs python 3.10-3.13 (uv fetches one if you have none), ~3 GB of disk for the
venv, and ~20 GB more for a real run. `ffmpeg` only if you cut frames out of
video.

Then the real thing:

```bash
bun run cards --per-game 1500            # ~10k artworks, ~1 GB -- more art, better model
bun run pipeline configs/gpu-8gb.yaml    # one 8 GB NVIDIA card, ~6-9 h
```

`dist/<run>/` is the deliverable:

| file | what it is |
|---|---|
| `model.tflite` | **what the engine loads**: LiteRT, fp32, raw head (see below) |
| `best.pt` | the trained checkpoint |
| `best.onnx` | ONNX, NMS-free (`nms=False`), onnxslim'd |
| `best.mlpackage` | Core ML, when `export.coreml: true` |
| `metrics.md`, `metrics.json`, `eval-<imgsz>.json`, `sheets/` | the scores on your real test frames, when you have some |
| `config.yaml`, `resolved-config.json` | exactly what produced this run |
| `run.json` | git sha, hardware, torch device, chromium GPU string, per-stage timings |
| `model-integrity.json` | sha256 and size of every file in the bundle |
| `results.csv`, `args.yaml` | Ultralytics' own record of the run |

## Using the model in the engine

The engine's detector worker fetches `/models/<detector>/model.tflite`:

```bash
mkdir -p <your app>/public/models/my-detector-640
cp dist/<run>/model.tflite <your app>/public/models/my-detector-640/
```

then add a scanner profile for it in `engine/src/scanner-profiles.ts` (or serve
it under the default profile's directory name). A pose model is a profile with
`head: 'pose'`, `rectify: 'quad-warp'`, `imgsz` set to the export size, and a
`conf` cut (0.6 is a good start). The model's integrity manifest is optional;
the worker skips the check when there is none.

What the engine expects, and what the export guarantees (`train/export_litert.py`
prints the shapes and refuses anything else):

- input `[1, 3, imgsz, imgsz]`, NCHW, RGB in `[0, 1]`, letterboxed;
- output the **raw head**, `[1, 17, 8400]` for a pose model at 640: 4 box values,
  1 class score, then 4 keypoints x (x, y, visibility) in **TL, TR, BR, BL**
  order. It is exported with `end2end=False` and `nms=False`: the engine runs its
  own NMS, and YOLO26's end-to-end head would emit post-NMS rows instead;
- geometry **normalized** to the input (Ultralytics' LiteRT export divides it by
  the input size); the ONNX export's geometry is in pixels.

To redo the export of any checkpoint at any size:

```bash
bun run export:litert runs/<run>-pose/weights/best.pt --imgsz 640
# the same thing with the Ultralytics CLI:
train/.venv/bin/yolo export model=<best.pt> format=litert imgsz=640 nms=False end2end=False
```

### The released detector

The detector measured in the repository README's benchmark,
`pc-ft2-last-pose-640`, is released as a download under **AGPL-3.0**:
`bun run models fetch --detector` (from the repository root) installs it into
`demo/public/models/pc-ft2-last-pose-640/`, the directory of the engine's
default scanner profile. The archive holds `model.tflite` (the LiteRT export
above), its `model-integrity.json`, a model card (`README.md`: how it was
trained, its benchmark row) and the licence. Its PyTorch checkpoint is not
released: to fine-tune, train your own here. It is an Ultralytics model, so
shipping it in an application brings the AGPL-3.0's obligations, unless you
hold an Ultralytics Enterprise licence. It was trained on the publishers' card
art and is meant for fan and non-commercial use.

Ultralytics supports the LiteRT export on macOS and Linux x86-64. Elsewhere,
`bun run setup` warns that the `litert` extra did not install, the pipeline's
`litert` stage says so and carries on, and you export the `.tflite` on another
machine from `best.pt`.

## The inputs

`assets/` is gitignored except its README and `surfaces/`: card art belongs to
its publishers, and frames to whoever recorded them. The three surface textures
were generated for this project (their prompts are in
`assets/surfaces/prompts.json`) and are committed because the benchmark's
scenes depend on them.

| input | how you get it | without it |
|---|---|---|
| `assets/cards/<game>/` | **`bun run cards`**: Scryfall, TCGdex, Lorcast, SWU-DB, the-fab-cube, punk-records and Riot's gallery feed | nothing renders; this is the one required input |
| `assets/surfaces/` | committed | renders still work, with procedural surfaces |
| `assets/backgrounds/`, `card-back.jpg`, `foil-masks/` | supply your own, see [assets/README.md](assets/README.md); `bun run bench:backgrounds` fetches the benchmark's set of COCO photos | renders still work, without photos and with a generated card back |
| `assets/real/frames/` + `assets/real/labels/` | your own frames, labelled with `bun run label`; see [Scoring on real frames](#scoring-on-real-frames) | the model is trained on renders only and **eval is skipped** |

`bun run cards --list` shows each source and what is already on disk. The sample
is deterministic (the index is sorted and strided), so `--per-game 1500` spans
every set the game ever printed and two machines asked for the same number get
the same files. The renderer samples `render.pool` textures per game directory,
so there is no point downloading far past that number unless you also raise
`pool`. `bun run cards` writes `assets/cards/SOURCES.md`, naming each game's
source and rights holder: the art is downloaded to be photographed by the
renderer, and it stays out of git.

To move the inputs to another machine (say, a GPU server), `bash
scripts/pack-assets.sh` tars everything except the card art, which the far side
downloads itself; `--unpack <file>` on the far side.

## Scoring on real frames

A model trained on renders alone works, but only real frames tell you how well.
The pipeline scores a run on **hand-labelled real frames** when it finds some,
and skips eval with a message when it does not.

1. Put frames in `assets/real/frames/<set>/*.jpg`, **one directory per
   recording** (one video, one photo shoot). From video:
   `bun run frames <dir-of-clips>` cuts one frame every 2 s, at most 40 per clip.
2. Label them: `bun run label` opens a browser tool on `http://localhost:3190`.
   Press `a` over each corner of a face-up card, in the card's own TL, TR, BR,
   BL order (or click them); drag a corner to fix it, `x` deletes a card, `u`
   undoes, `0` marks a frame empty (a real negative, which is kept), `Space`
   saves and moves on. It writes
   `assets/real/labels/<set>/<frame>.json` (pixel corners, TL, TR, BR, BL) and
   the matching Ultralytics `.txt`.
   With a model already trained, `bun run seed-labels <weights>
   assets/real/frames --out assets/real/pred.json` pre-fills the tool with its
   predictions, so you correct instead of draw.
3. Choose which sets are the **test** sets, and name them in your config:

   ```yaml
   real:
     test_sets: [my-table-video, my-phone-shoot]
   ```

   Test sets never reach training; every other labelled set is trained on
   (oversampled `real.oversample` times). `train/real_split.py` holds a frozen
   default list, which names the maintainer's own sets and matches none of
   yours, so without `test_sets` every frame of yours is a training frame and
   there is nothing to score. `bun run split --test-sets my-table-video
   my-phone-shoot` prints the split those names give.

The split is **by set, never by frame**: consecutive frames of one recording are
near-duplicates, and a frame-level split leaks the test set into training and
reports a fantasy score. Pick the test sets once and keep them.

## The label definition (do not drift from this)

The renderer, the label tool and the metrics all agree on it:

- A card is labelled **only when its printed face is visible to the camera**.
- **Card backs are not cards.** Sleeved backs, deck stacks, discard piles and
  the fan a player holds towards themselves are rendered (they occlude, they
  cast shadows) but never labelled. The switch is `LABEL_BACKS` in
  `datagen/render/src/page/scene.ts`, and it is `false`.
- **A card image inside a broadcast overlay IS a card**: a featured-card panel
  or a decklist strip is a face-up printed card as far as the model is
  concerned. Card art printed on a playmat, a poster, a screen or a deck box is
  **not**.
- **Corner order is TL, TR, BR, BL of the card itself**, not of the screen, so a
  consumer can warp the quad straight back to an upright card.
- A real frame labelled `empty` is a real negative and is kept.
- **Binder close-ups** label only complete card faces inside the frame; cropped
  neighbours remain visible context.

Every labelled instance in a render's `meta/<id>.json` also records the art it
wears, as `cardId: "<game>/<basename>"`, so a render is ground truth for the
whole recognition chain, not just the detector. Filter out `faceDown` instances
and low visible fractions (`visPx`) before scoring a recognizer on it.

## When a render dies

A headless Chromium cannot render an unbounded number of these scenes: its GPU
process eventually stops handing out WebGL contexts, at a sample count that
depends on whatever else is using the GPU (measured on one M3 Pro: ~4500 samples
on an idle machine, ~140 on a loaded one). **A renderer whose context has died
draws solid black frames**, and a black frame has no visible cards, so a naive
renderer labels it a true negative. Three things stop that:

- **The page reports its own GL health** with every sample, and the CLI refuses
  any sample whose page saw a lost context or a shader error. `bun run
  test:render` kills a context on purpose and asserts the report flips.
- **Pages and the browser are recycled** every `page_recycle` (400) and
  `browser_recycle` (2000) samples.
- **A dead render is resumed, not restarted.** Specs are a pure function of the
  seed and the count, so the pipeline keeps starting processes while each one
  makes progress, and refuses to hand a short set downstream.

If a render still cannot finish, lower `render.workers`. Rendering is
deterministic and portable: render where it is fastest and copy
`data/renders/<run>/` to the GPU box; the pipeline skips a stage whose output
exists.

---

## The card benchmark

`bench/` measures the whole scanner, detector and recognizer together, on
synthetic scenes where every card's identity, corners and visible fraction are
known exactly. The numbers in the repository README ("Benchmark and
performance") come from it, on the frozen suite **v2**.

A scene is addressed by `(seed, game, preset, index)`. The ten presets
(`bench/presets.ts`) are the situations a scanner meets: a single card on a
desk, held, or held up to a webcam; a binder page; a casual table, with or
without a fanned hand; a tournament table under a stream camera; piles; hard
conditions. A scene draws its cards by index into the game's sorted print list,
so a fresh suite depends on your catalog. A **frozen** suite does not:
`bench/suites/v2/` records, per game, the length of the print list v2 drew from
and the prints at the indexes its scenes draw (with their ids and names), so
`--suite v2` draws exactly the same cards on any machine. It holds no frames
and no art.

What a frozen scene depends on, and what happens without it:

| input | without it |
|---|---|
| the frozen draws (`bench/suites/v2/`) and the renderer | committed |
| `assets/surfaces/` | committed; `bench:render --suite` refuses to start without them, because whether they exist decides part of each scene's layout |
| the art of each drawn print | that card is drawn as a blank grey card and its faces are not scored |
| the background photos | a plain stand-in: same layout and labels, other pixels |
| the game's card back | a generated back: same layout and labels, other pixels |

From the repository root, for one game, Riftbound here:

```bash
# 1. the cards: catalog, print list, art
bun run catalogs fetch riftbound
bun run recognition prints riftbound
bun run recognition images riftbound          # into data/recognition-images/

# 2. the background photos (COCO 2017 images, fetched by id)
bun run --cwd detector bench:backgrounds

# 3. render the suite: frames + ground truth into data/bench/v2/ (gitignored)
bun run --cwd detector bench:render --suite v2 --games riftbound

# 4. put the models in demo/public/: the released ones (`bun run models fetch`,
#    then the game's bank, see recognizer/README.md) reproduce the README's rows;
#    or your own (see demo/README.md). Serve the demo in another terminal; its
#    page bench.html is the engine harness
bun run demo
bun run --cwd detector bench:run --suite data/bench/v2 --label mine

# 5. score
bun run --cwd detector bench:score --suite data/bench/v2 --runs mine
```

`--per 3` renders only the first 3 scenes of each preset, `--presets
competition,overlap` some presets. `bench:run` writes
`<suite>/runs/<label>/<game>.jsonl`, one line per frame with the tracks of the
last of 6 scans, and resumes where it stopped; `--recognizer hash` runs the
perceptual-hash database instead of the learned recognizer, `--bank zeroshot`
the zero-shot bank, `--profile <id>` another scanner profile, `--workers N`
several pages in parallel. Its `run.json` records, per game, what the
harness served: the detector's and recognizer's SHA-256, and the bank's
SHA-256, accept rule and fingerprint (`recognizer/recog/bank.py --release`
writes one: the model's hash, the sorted print ids and the art's hashes), so
a run says whether it measured the same files as another, or as the README;
`bench:score` prints the fingerprints and copies `run.json` into its output.
`bench:score --runs a,b` puts two runs side by side
with a paired bootstrap of the difference; `--level print|card|name` sets what
counts as the right card (default `card`). At the card level a face's card is
the one your own print list files its print under (`--card-ids local`, the
default), the id space your recognizer's bank answers in; `--card-ids suite`
uses the suite's ids as rendered. For Lorcana, build the catalog with
`cards/lorcana/` (see the repository README): the Lorcast print list lacks some of
the prints v2 draws.

Where things are, all overridable from the environment or a `.env` next to
`package.json`: `BENCH_DATA_DIR` (the print lists, default the repository's
`data/`), `RECOGNITION_IMAGE_DIR` (the art, default `data/recognition-images`),
`BENCH_CARD_BACKS_DIR` (card backs at `<dir>/<game>/images/card-back.jpg`,
default `demo/public`), `BENCH_HARNESS` (the engine page, default
`http://127.0.0.1:4310/bench.html`).

`bun run bench:freeze --name <name> --seed <n> --per <n>` freezes a new suite
from your own catalogs; `--truth <rendered suite>` checks it against a render.
A new renderer or new presets make a new suite name: never re-freeze one that
has published numbers.

## Commands

Run them from `detector/`; every path resolves from there, whatever your cwd.

| command | what it does |
|---|---|
| `bash scripts/bootstrap.sh` | **from a bare machine**: installs bun and uv if missing, then setup + cards + doctor. `--per-game N`, `--no-cards`, `--smoke` |
| `bun run setup` | bun deps, `train/.venv` via uv (with the `litert` extra), playwright chromium, YOLO26 base weights. Re-runnable; `--extras coreml`, `--no-litert`, `--force` recreates the venv |
| `bun run doctor` | hardware + dependency table: bun, uv, python, torch device (cuda/mps/cpu), chromium's actual WebGL renderer, ffmpeg, assets, weights. Exits 1 if anything required is missing |
| `bun run cards [games...]` | card art from each game's public source into `assets/cards/<game>/` (`--per-game N`, `--all`, `--list`, `--refresh`, `--dry-run`). Resumable, deterministic |
| `bun run render --count 10000 --out data/renders/x` | the renderer alone (`--seed`, `--scenario`, `--mix '{"table":50,...}'`, `--pool`, `--workers`, `--gallery`, `--stats`, `--profile`) |
| `bun run dataset data/renders/x --name x --real` | renders to Ultralytics `pose`/`seg` datasets, real frames merged in |
| `bun run train x pose 150 640` | one training run (env: `BATCH`, `DEVICE`, `WORKERS`, `MODEL`, `EXTRA`) |
| `bun run export runs/x-pose/weights/best.pt 640` | ONNX (`COREML=1` also writes `.mlpackage`) |
| `bun run export:litert runs/x-pose/weights/best.pt --imgsz 640` | `best.tflite` for the engine, shapes checked |
| `bun run eval runs/x-pose/weights/best.pt --imgsz 640 --test-sets a b` | score against your real test sets; markdown table + conf sweep |
| `bun run sheets <weights> assets/real/frames --out eval/x` | annotated contact sheets, 16 tiles per sheet |
| `bun run bench x` | 1 epoch per task, timed: cost a long run before starting it |
| `bun run label` | the browser labelling tool on `http://localhost:3190` |
| `bun run seed-labels <weights> assets/real/frames --out assets/real/pred.json` | pre-fill the label tool with a model's predictions |
| `bun run frames <clips-dir>` | ffmpeg: clips to `assets/real/frames/<clip>/0001.jpg` |
| `bun run split --test-sets a b` | print the real train/test split |
| `bun run pipeline configs/x.yaml` | **all of the above, in order** (`--force [stages]`, `--dry-run`) |
| `bun run bench:render --suite v2` | render the frozen benchmark suite v2 (or `--seed N --per N` for a fresh one); see [The card benchmark](#the-card-benchmark) |
| `bun run bench:run --suite <dir> --label <name>` | run the scan engine over a rendered suite, through the demo's `bench.html` |
| `bun run bench:score --suite <dir> --runs <name>[,<name>]` | score runs: per game and preset, pooled, and a paired comparison |
| `bun run bench:lab` | browse benchmark scenes in the browser on `http://127.0.0.1:4180` |
| `bun run bench:backgrounds`, `bun run bench:freeze --name <name>` | fetch a frozen suite's background photos; freeze a new suite from your catalogs |
| `bun run check`, `bun run test:unit`, `bun run test:render` | offline checks: configs parse and the page bundles; the dataset builder's tests (system python); the renderer's GL-health test (needs chromium) |

## Configuration

A config is one YAML file. Every key has a default, so the shortest working
config is `run: my-run`. [`configs/example.yaml`](configs/example.yaml) is the
fully annotated example. The rest of `configs/` is ready to run:

| config | for | cost |
|---|---|---|
| `configs/smoke.yaml` | proving a machine works: 60 renders, 1 epoch at 320 on **CPU**, exported at 640 | ~2 min |
| `configs/apple-silicon.yaml` | an Apple-silicon night: 25k renders, 8 h time-boxed MPS training (the one to copy for CPU) | ~10 h |
| `configs/gpu-8gb.yaml` | one 8 GB NVIDIA card: 25k renders, 150 epochs, batch 16 | ~6-9 h |
| `configs/gpu-24gb.yaml` | one 24 GB card: 50k renders, 150 epochs, batch 64 | ~6-9 h |
| `configs/multi-gpu.yaml` | two 32 GB cards over DDP: 50k renders, 300 epochs, batch 128 | ~one night |

The GPU configs carry their reasoning in comments: why `task: pose` and not
`both`, why `time_hours` is deliberately unset, what `batch` costs in VRAM.

| key | default | meaning |
|---|---|---|
| `run` | file name | names the dataset, the run dir and `dist/<run>/` |
| `seed` | `1234` | renderer RNG. Same seed + same assets = same scenes |
| `render.count` | `1000` | images to render. `0` reuses whatever is on disk |
| `render.out` | `data/renders/<run>` | where the renders land |
| `render.extra_sources` | `[]` | other render-shaped folders (`images/` + `labels-<task>/`) merged into the dataset |
| `render.scenario` | `mix` | or one of `table broadcast single webcam binder stack negative hardtail` |
| `render.mix` | built-in | per-scenario weights; a scenario left out gets **0** |
| `render.gallery` | `12` | first N images also written as previews + contact sheets |
| `render.pool` | `300` | card textures sampled per `assets/cards/<game>/` directory |
| `render.workers` | `1` | concurrent browser pages; try `2` on a GPU, at the cost of memory |
| `render.shards` | `1` | renderer processes; past ~9 img/s one process is the bottleneck |
| `render.page_recycle`, `render.browser_recycle` | `400`, `2000` | retire a page / the browser after N samples (see "When a render dies") |
| `render.stats` | `true` | write `stats.json` (card-width histogram, per-scenario counts, GPU string) |
| `real.labels` | `assets/real/labels` | hand labels to merge in. `null` = synthetic only |
| `real.frames` | `assets/real/frames` | the images those labels point at |
| `real.oversample` | `6` | copies of each real TRAIN frame, so a hundred real frames weigh something against 50k renders |
| `real.test_sets` | `null` | **your** test sets. `null` = the frozen list in `train/real_split.py` |
| `train.task` | `pose` | `pose`, `seg` or `both` |
| `train.model` | `null` | `null` = `yolo26n-pose.pt` / `yolo26n-seg.pt`. Any Ultralytics checkpoint works |
| `train.imgsz` | `640` | training resolution |
| `train.epochs` | `100` | upper bound when `time_hours` is set |
| `train.time_hours` | `null` | wall-clock budget; Ultralytics fits the LR schedule to it |
| `train.batch` | `16` | 16 ~ 5.4 GB at 640; 64 wants a 24 GB card |
| `train.device` | `auto` | `auto` picks **cuda > mps > cpu**; or `cuda`, `0`, `'0,1'`, `mps`, `cpu` |
| `train.workers` | `4` | DataLoader workers |
| `train.extra` | `''` | raw `yolo` args, e.g. `'patience=30 dropout=0.1'` |
| `export.onnx` | `true` | ONNX, `nms=False` |
| `export.litert` | `true` | `model.tflite` for the engine (needs the `litert` extra; a failure is reported, not fatal) |
| `export.coreml` | `false` | needs `bun run setup --extras coreml` |
| `export.half` | `true` | fp16 ONNX, with an automatic fp32 retry |
| `export.imgsz` | `null` | `null` = `train.imgsz` |
| `eval.imgsz` | `[train.imgsz]` | one forward pass per size |
| `eval.conf` | `0.25` | reporting threshold; the conf sweep re-scores 0.25 to 0.70 anyway |
| `eval.split` | `test` | `test`, `train` or `all` |
| `eval.iou` | `0.5` | IoU for a true positive |
| `eval.sheets` | `true` | contact sheets into `dist/<run>/sheets/` |
| `eval.sheet_max_per_set` | `8` | frames per set on the sheets |
| `dist` | `dist` | bundles land in `<dist>/<run>/` |

Unknown keys, wrong types and impossible values are **rejected before anything
runs**, with the offending key named; the resolved config is printed at the top
of every run and saved to `dist/<run>/resolved-config.json`. `--dry-run` stops
right after that.

Stages are `render -> prepare -> train -> export -> litert -> eval`. A stage
whose output exists is skipped, so an interrupted pipeline picks up where it
stopped; `--force` (all stages) or `--force render,train` re-runs them.

```
data/renders/<run>/     images/ labels-pose/ labels-seg/ labels-obb/ meta/ preview/ stats.json
data/datasets/<run>/    pose/ and seg/ Ultralytics trees (hardlinked, so ~free) + manifest.json
runs/<run>-<task>/      Ultralytics run dir: weights/, results.csv, plots
dist/<run>/             the bundle you ship
```

## On a CUDA server

Native, which is what the configs are tuned for:

```bash
cd detector
bash scripts/bootstrap.sh --per-game 1500
bun run doctor                           # torch MUST say cuda, and name your card
bun run pipeline configs/gpu-8gb.yaml    # or gpu-24gb.yaml, or multi-gpu.yaml
```

If `bun run doctor` says `cpu` on an NVIDIA box, the CPU torch wheel got
installed. Blackwell (sm_120) cards also need a torch built against CUDA 12.8 or
newer; an older wheel finds the card and then dies at the first kernel with `no
kernel image is available for execution on the device`. Either way:

```bash
VIRTUAL_ENV=train/.venv uv pip install --force-reinstall \
  --index-url https://download.pytorch.org/whl/cu128 torch torchvision
```

Or in a container (Ultralytics' CUDA image plus bun, uv and chromium; needs the
NVIDIA container toolkit):

```bash
cd detector
docker compose build
docker compose run --rm card-detector bun run doctor
docker compose run --rm card-detector bun run cards --per-game 1500
docker compose run --rm card-detector bun run pipeline configs/gpu-24gb.yaml
```

`assets/`, `data/`, `runs/` and `dist/` are bind mounts, so artefacts outlive the
container. Two caveats: the image does not install the `litert` extra (it would
pull its own torch next to the image's CUDA build), so export `model.tflite` from
`dist/<run>/best.pt` outside the container; and the container setup has not been
re-tested since this directory moved into this repository. If the container's
chromium has no GPU, the renderer falls back to SwiftShader (~10x slower);
rendering on a workstation and copying `data/renders/<run>/` over is usually
better.

## Hardware notes

Measured on an **M3 Pro (11 cores, 39 GB)**:

| stage | throughput |
|---|---|
| renderer, 1 / 2 / 4 workers | 5.2 / 8.5 / 9.6 images/s (byte-identical output whatever the count) |
| YOLO26n-pose training, MPS, imgsz 640, batch 16 | ~9 min/epoch per 10k images |
| YOLO26n-seg training, MPS | ~10% slower than pose |
| peak unified memory | ~5.4 GB at batch 16 / 640 |

So an 8 h Apple-silicon night buys ~14 epochs at 25k images, which is why
`configs/apple-silicon.yaml` passes `time_hours`. **CUDA is the whole
difference**: a single 24 GB card runs this roughly 8-15x faster than MPS and
takes batch 64 at 640, which turns "14 epochs overnight" into "150 epochs
overnight". Rules of thumb:

- `batch` 16 -> 12 GB, 32 -> 16 GB, 64 -> 24 GB at imgsz 640. Halve for 960.
- `device: '0,1'` trains on two GPUs (quoted: bare `0,1` is not a YAML string).
  Ultralytics spawns one process per GPU, and `batch` is the **total**.
- On `CUDA out of memory`, drop `batch` before you drop `imgsz`.
- CPU training works, ~50x slower than a GPU: smoke tests only.
- The renderer wants a **GPU-backed chromium**. `bun run doctor` prints the
  actual WebGL renderer string; SwiftShader or llvmpipe means software.

## What to change to improve the model

In rough order of return on effort, as measured during development:

1. **Train longer, on a GPU.** Epochs, not data volume and not capacity, were the
   binding constraint of every short run. 150 epochs of `yolo26n` beat 20 of
   `yolo26s`; move to `s` (`train.model`) only once `n` plateaus.
2. **Aim at corner error, not F1.** A quad a few percent off scores a perfect
   true positive at IoU 0.5 and still breaks recognition, which warps the card
   from its corners. `eval_real.py` reports `corner % mean`; treat it as the
   headline.
3. **More real labels, drawn rather than corrected.** A couple of hundred
   hand-labelled frames beat tens of thousands of extra renders. Keep a whole
   recording in one set directory.
4. **Fix the scenario mix.** `render.mix` is the model's whole world view. If it
   fails on binders, raise `binder`; if it sees cards on empty tables, raise
   `negative`. `stats.json` reports the card-width histogram after letterboxing:
   if your target is 30 px cards on a stream and the histogram peaks at 200 px,
   the renders are the problem, not the network.
5. **New scenarios.** `datagen/render/src/scenarios.ts` holds the weights, sizes
   and card budgets; `datagen/render/src/page/scene.ts` builds the scenes.

Two things measurement ruled out: a higher `imgsz` (960 scored the same as 640
at half the throughput), and a seg head for recognition (given a *perfect* mask,
a rectify-and-recognize chain identified 42% of cards against 72% for a
four-corner quad, so ship pose).

## Invariants (breaking one silently ruins the model)

1. The **label definition** above, enforced in `datagen/render/src/page/scene.ts`.
2. **Corner order TL, TR, BR, BL**: the renderer, the label tool, `prepare_dataset.py`,
   `eval_real.py` and the engine all assume it.
3. **The test split is by set**, and fixed once chosen.
4. **Determinism.** `seed` + assets fully determine the renders. No
   `Math.random()`, `Date.now()` or unordered directory iteration in
   `datagen/render/src/`.
5. **Augmentations that break a card stay off**: `fliplr`, `flipud`, `degrees`,
   `mixup`, `copy_paste` are 0 in `train/train.sh`. A mirrored card reads
   backwards and its corner order flips.
6. **Exports are NMS-free**, and the LiteRT export keeps the raw head: the engine
   runs its own NMS.
7. **Empty label files are legal**: a negative frame is training signal.
8. **No package.json script named `prepare`, `install` or `postinstall`**: bun
   runs those during `bun install`, before the venv exists. The dataset builder
   is `bun run dataset` for that reason.

## Troubleshooting

| symptom | cause / fix |
|---|---|
| `no card images under assets/cards` | `bun run cards --per-game 300`, or drop images in yourself (`assets/README.md`) |
| `bun run cards`: one game's index fails | that source changed or is down. The others are independent: name them (`bun run cards mtg pokemon fab`) and open an issue |
| `SKIP eval:pose -- no labelled real frames` | expected without real frames: the model is trained and exported. See [Scoring on real frames](#scoring-on-real-frames) |
| `no labelled frames for that split` | you have labelled frames, but none in a test set: set `real.test_sets` |
| `LiteRT export failed: the litert extra is not installed` | `bun run setup --extras litert` (macOS or Linux x86-64), then `bun run export:litert <best.pt> --imgsz 640` |
| NVIDIA 50-series: `no kernel image is available` | torch predates sm_120: reinstall from the cu128 index (see "On a CUDA server") |
| renderer prints a SwiftShader/llvmpipe GPU string | no GPU-backed chromium: install a real GL driver, or accept ~10x slower renders. `SOFTWARE_GL=1` makes it explicit |
| `chromium not found` | `bunx playwright-core install chromium`, or `export CHROMIUM_PATH=/usr/bin/chromium` |
| `no python venv at train/.venv` | `bun run setup` |
| training deadlocks in Docker | shared memory: `shm_size` (already in the compose file) or lower `train.workers` |
| `no card back at assets/card-back.jpg` | a warning: the renderer draws a generated back. Backs are never labelled |
| MPS: `index_put_with_accumulate_mps has no deterministic implementation` | harmless Ultralytics warning on Apple silicon |
| a stage keeps re-running | it did not produce its output; look for the real error above it |
| interrupted run | run it again: finished stages are skipped |

## Layout

```
pipeline/run.ts         THE entry point: config -> render -> prepare -> train -> export -> eval -> dist/
configs/                smoke, apple-silicon, gpu-8gb, gpu-24gb, multi-gpu; example.yaml documents every key

datagen/                MAKE THE DATA
  fetch-cards.ts        card art from each game's public source (bun run cards)
  extract-frames.sh     ffmpeg: clips -> assets/real/frames/<clip>/
  render/               three.js scene generator (chromium via playwright-core)
    src/cli.ts          drives the browser, writes images + labels + stats
    src/scenarios.ts    scenario weights, frame sizes, card budgets, the RNG
    src/page/scene.ts   the scene itself, and THE LABEL DEFINITION
    src/chromium.ts     where chromium is and which GL flags it gets
    models/generic-hand the WebXR generic hand meshes (MIT)
  label/                browser labelling tool (server.ts + index.html)

train/                  TRAIN AND SCORE THE MODEL (python, uv venv in train/.venv)
  paths.py              every path + the auto device pick
  prepare_dataset.py    renders + real frames -> Ultralytics datasets
  real_split.py         the real train/test split
  train.sh export.sh export_litert.py bench.sh
  eval_real.py          detection F1 + corner error on the real test sets
  predict_sheet.py compare_sheets.py predict_json.py

bench/                  THE CARD BENCHMARK
  presets.ts suite.ts   the ten presets; a scene as a pure function of its address
  catalog.ts            where the print lists, art and card backs are
  frozen.ts freeze.ts   frozen suites; suites/v2/ is the one the README reports
  render.ts server.ts   render a suite; the local server the renderer and the lab use
  backgrounds.ts        fetch a suite's COCO background photos
  lab/                  the browser lab (bench:lab)
  score/                run_engine.ts (the engine over a suite), score.ts, to_crops.py

scripts/                bootstrap.sh, setup.ts, doctor.ts, pack-assets.sh, py.ts
assets/                 INPUTS, gitignored except README.md and surfaces/
data/ runs/ dist/       OUTPUTS, gitignored
Dockerfile docker-compose.yml
```

The code is AGPL-3.0 ([LICENSE](LICENSE)). The card art, photographs and video
frames it consumes are not covered by it, and none of them are in this
repository.
