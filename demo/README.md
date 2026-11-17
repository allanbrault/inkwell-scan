# Scan demo

A small page that runs the engine (`engine/`) on a video file or your webcam and draws, live, each card it tracks: its four corners (or its box) and the card it recognized, by id, and by name when you give it the game's card list.

Everything runs in the browser, in Web Workers. Nothing is uploaded.

## Run it

From the repository root:

```bash
bun install
bun run demo          # http://127.0.0.1:4310
```

`bun run demo` copies the LiteRT.js runtime into `demo/public/litert-wasm` first (and runs `bun run --cwd engine vendor:litert` if the engine has not vendored it yet). The page then checks the other files it needs and lists any that are missing, with where each one goes.

Other commands, from `demo/`:

```bash
bun run build         # static build in demo/dist (serve it with any static server)
bun run preview       # serve that build on http://127.0.0.1:4310
bun run typecheck
bun test
```

## What to put in `demo/public/`

The released models install here with one command, from the repository root (the detector is AGPL-3.0, the recognizers Apache-2.0; see each model's `README.md`):

```bash
bun run models fetch                  # every released model, verified, into demo/public/models/<model id>/
bun run models fetch --only riftbound # one game's recognizer; add --detector for the detector
bun run models list                   # which model each game uses, and what is installed
```

Banks, hash databases and card data are not distributed: build them with the rest of this repository for your game (a bank from a released model needs no training, see the recognizer README's "A bank from a released model"), then place them here (the directory is gitignored):

| File | What | Where it comes from |
|---|---|---|
| `litert-wasm/*` | the LiteRT.js runtime | copied by `bun run demo` from `engine/assets/litert-wasm` |
| `models/<detector>/model.tflite` | the card detector | `bun run models fetch` (the default profile's `pc-ft2-last-pose-640`), or `detector/`. The directory name is the scanner profile's (`engine/src/scanner-profiles.ts`); the page's Detector menu shows it |
| `models/<detector>/model-integrity.json` | optional: sizes and hashes, catches a truncated copy | in the released detector; for your own, `bun engine/scripts/write-model-integrity.ts demo/public/models/<detector>` |
| `<game>/card_embeddings.v2.bin` | the game's embedding bank, for the learned recognizer | `recognizer/`: a training run, or `recog/bank.py --release` over a released model, which writes it here. A zero-shot bank, `card_embeddings.zeroshot.v2.bin`, is used when there is no trained one |
| `models/recog-<run>-<sha8>/model.tflite` | the recognizer model the bank was built with | `bun run models fetch`, or `recognizer/`. The bank names this directory; the page shows the exact name |
| `<game>/card_hashes_complete.bin` | the packed perceptual-hash database, for the hash recognizer | `recognition/` |
| `<game>/cards.json` | optional: card names for the labels | `cards/`, the game's catalog file. Without it, labels show card ids |
| `<game>/print-preference.json` | optional: which printing to name when one artwork is printed several times (`{ "ranks": { "<printId>": 0, ... } }`, lower first), e.g. a card's English printing before its Japanese one | your own ranking of the game's print ids |
| `<game>/images/card-back.jpg` (or `.png`, `.webp`) | optional: the game's card back, so a face-down card is reported as a back instead of named | an image of the back, flat and upright |
| `<game>/card-backs.json` | optional: several backs (the physical one, a broadcast or digital render, an old design), as a JSON list of image paths relative to `<game>/` | write it yourself, e.g. `["images/card-back.jpg", "images/card-backs/digital.png"]` |

You need the LiteRT.js runtime, a detector, and either a bank and its model (Recognizer: Learned model) or a hash database (Recognizer: Perceptual hash).

`cards.json` is either the catalog file `cards/` writes (`{ "cards": [...] }`) or a bare array. Each card needs an `id` (the id the recognizer returns) and a `name`; an optional `subtitle` is shown after the name, and the label ends with the card's set code and number when the catalog has them (`setCode`, `number`), or with the id when it is short.

For example, for a game `mygame` with a trained recognizer:

```
demo/public/
  litert-wasm/                         (copied for you)
  models/pc-ft2-last-pose-640/model.tflite
  models/recog-mygame-1-0123abcd/model.tflite
  mygame/card_embeddings.v2.bin
  mygame/cards.json
```

## Using the page

1. Set the **game** id (the directory under `public/`), the **recognizer** and the **detector**, then **Load**. The runtime files panel says what was found; the engine starts only when every required file is there.
2. **Choose a video file**, or **Use the webcam**.
3. Cards get an outline as soon as they are detected: grey while they wait for recognition, green with their id (and name) once recognized, amber when the recognizer could not name them, and light grey, labelled "card back", for a face-down card (or a back drawn on screen) when the game's card back is served (see below).
4. Hover a card to recognize it first.

The status line shows the engine's state (loading, ready with the detector's backend, WebGPU or WASM, or the error), and each scan's timings: frame size, capture, detection, recognition, scans per second.

The URL can preset everything: `?game=mygame&recognizer=hash&profile=<profile id>&video=/clip.mp4` (the video path is a file you put in `public/`).

## When something is missing

The page names the missing file and where it goes. The usual ones:

- **LiteRT.js runtime missing**: run `bun run --cwd engine vendor:litert`, then restart `bun run demo`.
- **Detector model missing**: the Detector menu says which directory it loads, `models/<name>/`. `bun run models fetch --detector` installs the default one; put your own model there, or add a profile for it in `engine/src/scanner-profiles.ts`.
- **No embedding bank**: switch the recognizer to Perceptual hash, or build a bank with `recognizer/` (from a released model: `recog/bank.py --release`).
- **Recognizer model missing**: the bank was built with a model the page cannot find; the exact directory is in the message.

The browser console has the workers' own logs when you need more.
