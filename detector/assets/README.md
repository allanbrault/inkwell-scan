# assets/ -- the inputs

Everything here is gitignored except this file and `surfaces/`: card art
belongs to its publishers, photographs and video frames to whoever took them,
and the whole tree is several GB at full size.

```bash
bun run cards --per-game 300                 # card art, from each game's own public source
bash scripts/pack-assets.sh --unpack <tar>   # everything else, from a machine that has it
```

`bun run cards` covers the only REQUIRED input. Everything else is optional; the
real frames and their labels are what eval scores on. The layout:

```
assets/
  cards/<game>/*.webp|jpg|png    card faces, one directory per game. The
                                 directory names are free-form: the renderer
                                 samples `--pool` images from EACH of them, so
                                 six games of 300 gives an 1800-texture pool.
                                 A flat assets/cards/*.webp also works.
  card-back.jpg                  ONE card back, drawn on every face-down card,
                                 deck stack, discard pile and held fan.
  foil-masks/<id>.webp           optional. A greyscale mask whose file name
                                 matches a card in cards/<game>/ exactly; where
                                 it is white the renderer adds a foil sheen.
  backgrounds/*.jpg              photos used as playmat prints, posters and
                                 blurred backdrops. 100+ is plenty.
                                 `bun run bench:backgrounds` fetches the
                                 benchmark's own set, COCO 2017 photos.
  surfaces/oak.webp|fabric.webp|coast.webp
                                 table and playmat textures, generated for this
                                 project and committed (prompts.json has the
                                 prompts). Without them the renderer draws
                                 procedural surfaces.
  real/
    frames/<set>/*.jpg           real photographs/video frames. One directory
                                 per RECORDING ("set") -- the train/test split
                                 is by set, so frames from one shoot must never
                                 be spread across two directories.
    labels/<set>/<frame>.json    hand labels: {"status":"done"|"empty",
                                 "cards":[{"corners":[[x,y],[x,y],[x,y],[x,y]]}]}
                                 in PIXELS, corner order TL,TR,BR,BL.
    labels/<set>/<frame>.txt     the same quads as Ultralytics pose lines
                                 (written by the label tool; do not hand-edit).
    pred.json                    optional. {"<set>/<frame>.jpg": {"w","h",
                                 "cards":[{"corners","conf"}]}} -- predictions
                                 the label tool pre-fills so a human corrects
                                 instead of drawing. `bun run seed-labels`
                                 writes it.
```

`$CARD_DETECTOR_ASSETS` points every tool at another assets directory.

## Where to get each piece

| piece | source |
|---|---|
| card art | **`bun run cards`**: Scryfall (mtg), TCGdex (pokemon), Lorcast (lorcana), SWU-DB (swu), the-fab-cube (fab), punk-records (onepiece), Riot's gallery feed (riftbound). Or any card-image dump you are allowed to use, one directory per game |
| card back | a photo or scan of the back of the game you target |
| foil masks | optional; without them no foil sheen is drawn |
| backgrounds | any photo set (wood, felt, carpet, desks, rooms), or `bun run bench:backgrounds` for the benchmark's COCO photos (each keeps its Flickr author's licence) |
| real frames | `bun run frames <dir-of-clips>` over gameplay recordings, plus stills |
| real labels | `bun run label`: draw or correct quads in the browser |

## The rules that matter

* **A set is one recording.** The train/test split holds out whole sets,
  because consecutive frames of one game are near-duplicates and a frame-level
  split reports a fantasy score. Name your test sets in the config
  (`real.test_sets`); see "Scoring on real frames" in the detector README.
* **Only face-up cards are labelled.** Card backs are rendered but never
  labelled; a card image printed inside a broadcast overlay IS a card; card art
  on a playmat, poster, screen or deck box is NOT.
* **Corner order is TL, TR, BR, BL** -- of the card, not of the screen. A
  rotated card's "TL" is the corner nearest its own top-left, so a consumer can
  warp the quad back to an upright card.
* A frame with `"status": "empty"` is a real negative and is kept: a table of
  face-down stacks the model must not call a card.
* **The downloaded art is not yours or ours.** `bun run cards` writes
  `cards/SOURCES.md` next to the files, naming each game's source and rights
  holder. It is downloaded to be photographed by the renderer, and it stays
  gitignored.
