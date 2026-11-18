# recognition

Turn a game's card list into what the engine's **perceptual-hash matcher** reads, `/<game>/card_hashes_complete.bin`. No training is involved. The pipeline has three stages:

1. **prints**: list every distinct artwork of the game, with the card it resolves to;
2. **images**: download that art and re-encode it (resumable);
3. **hashes**: hash every image into a database the browser matcher loads.

The same print list and art are the input of [`recognizer/`](../recognizer), which trains the learned recognizer, the more robust of the engine's two matchers.

This is `@inkwell/card-recognition`, the pipeline [Inkwell Overlay](https://inkwelloverlay.com) builds its hash databases with. Run it from the repository root as `bun run recognition`.

## Quick start

Riftbound, end to end:

```bash
bun install
bun run catalogs fetch riftbound              # the card list (cards/)
bun run recognition prints riftbound          # the distinct artworks
bun run recognition images riftbound          # download the art (~1.4k images, ~75 MB)
bun run recognition hashes riftbound          # data/riftbound/recognition/card_hashes_complete.bin
```

Then serve `data/riftbound/recognition/card_hashes_complete.bin` as `/riftbound/card_hashes_complete.bin` on the site that runs the engine, and call `setGame('riftbound', { recognizer: 'hash' })`.

Disney Lorcana reads the catalog built from the official sources by [`cards/lorcana/`](../cards/lorcana), whose images are already on disk, so there is nothing to download:

```bash
bun run lorcana fetch --source ravensburger   # see cards/lorcana/ for Japanese
bun run lorcana build --yes                   # data/lorcana/output/cards_all.json
bun run lorcana images                        # cards, thumbnails (add --limit 50 to try it)
bun run recognition prints lorcana
bun run recognition hashes lorcana
```

The quick alternative is the Lorcast API. It is used whenever `cards_all.json` does not exist, or on request with `--source lorcast`, and then works like any other game:

```bash
bun run catalogs fetch lorcana
bun run recognition prints lorcana --source lorcast
bun run recognition images lorcana
bun run recognition hashes lorcana
```

To try the pipeline on a small sample first, add `--limit 100` to `images` and `hashes`.

## Games

| Game | Prints come from | Before `prints` |
|---|---|---|
| `lorcana` | `cards_all.json` from [`cards/lorcana/`](../cards/lorcana), one print per card, its local thumbnail; else the Lorcast catalog | `lorcana build` and `lorcana images` (or `catalogs fetch lorcana`) |
| `riftbound` | the catalog: one print per catalog card | `catalogs fetch riftbound` |
| `onepiece` | the catalog: every parallel and reprint art is its own card | `catalogs fetch onepiece` |
| `swu` | the catalog: Hyperspace, Showcase and Prestige arts are cards of their own | `catalogs fetch swu` |
| `mtg` | Scryfall's `unique_artwork` bulk file, ~48k artworks (MTG reprints one card with many arts) | `catalogs fetch mtg` (prints resolve to its cards) |
| `fab` | the-fab-cube's printings, collapsed to ~10k artworks (a Rainbow Foil is the same picture as its plain printing) | nothing: it downloads the dataset itself |
| `pokemon` | the catalog: every TCGdex card is its own print (~19.8k) | `catalogs fetch pokemon` |
| `yugioh` | the catalog, one print per artwork (~14.6k: a card's alternate arts are prints of their own) | `catalogs fetch yugioh` |

`cyberpunk` is known to the CLI but has no catalog in this repository (see [`cards/`](../cards)). A command for it stops with an error: there is no catalog to read.

A print is a `printId`, which is what a match returns, plus the `cardId` it belongs to. The two are equal everywhere except MTG, Flesh and Blood and Yu-Gi-Oh!, where several artworks share one card.

## Commands

### `prints`: list the artworks

```bash
bun run recognition prints riftbound
bun run recognition prints mtg --force               # re-download the upstream list
bun run recognition prints lorcana --source lorcast  # Lorcana from Lorcast (the default when cards/lorcana/ has built no cards_all.json)
```

`all` also exists for every command and runs each game in turn. Here it ends with an error for the games this repository has no catalog for (see above), after doing the others. `prints` writes the full list every time. `--set` and `--limit` only narrow a single `images` or `hashes` run. They never shrink the stored list.

### `images`: download the art

```bash
bun run recognition images riftbound
bun run recognition images riftbound --limit 100          # a sample
bun run recognition images onepiece --set OP01,OP02       # some sets only
bun run recognition images mtg --image-dir /mnt/art       # somewhere with room (MTG is ~5 GB)
bun run recognition images mtg --prints detector/bench/suites/v2/mtg.json   # only the prints a benchmark suite draws
bun run recognition images riftbound --concurrency 2      # gentler than the default
bun run recognition images riftbound --force              # re-download what is already there
```

Each image is resized to 440 px wide and re-encoded as WebP. The stage is resumable: a file already on disk is skipped, so after an interruption you run the same command again. Requests are spaced per game to stay gentle with each source, for example 100 ms between requests to Scryfall and 150 ms (four at a time) to YGOPRODeck, whose images may be pulled once each and never at a high rate.

### `hashes`: build the database

```bash
bun run recognition hashes riftbound
bun run recognition hashes riftbound --limit 100          # only the first 100 prints
bun run recognition hashes riftbound --out-dir /mnt/hash-dbs   # <dir>/riftbound/card_hashes_complete.json
bun run recognition hashes riftbound --out ./riftbound.json   # one game, one file
bun run recognition hashes riftbound --concurrency 8      # parallel hash workers (default 4)
```

Every image gets eight 256-bit pHashes: the whole card, flipped, zoomed ×2 and ×4 (each also flipped), the top crop (art and title) and the left crop (for landscape cards). Prints with no image on disk are counted as missing and left out. The run is local and is not checkpointed. The output is written atomically, so an interrupted run leaves the previous database intact.

Two files come out:

- `card_hashes_complete.json`, the readable form;
- `card_hashes_complete.bin`, the packed form (about 5× smaller), which the engine fetches. Its format is `engine/src/hash-db-binary.ts`.

Check a packed database from the repository root:

```bash
bun -e "import { decodeHashDatabase } from './engine/src/hash-db-binary.ts'; const db = decodeHashDatabase(await Bun.file('data/riftbound/recognition/card_hashes_complete.bin').bytes()); console.log(Object.keys(db.cards).length, 'cards', db.hashMode, db.hashBitLength, 'bits')"
```

### `languages`: card-language templates

```bash
bun run recognition languages lorcana
bun run recognition languages lorcana --limit 50 --verbose
```

This builds `card_languages.bin`, which the engine uses to tell which printed language a recognized card is (no OCR). It needs a reference scan of each card in each language. Only Lorcana has such a tree today, and it comes from the Lorcana pipeline in [`cards/lorcana/`](../cards/lorcana) (`bun run lorcana images` writes `LORCANA_IMAGE_DIR/cards/<lang>/thumbnail/<id>.webp`, `bun run lorcana build` writes `LORCANA_OUTPUT_DIR/cards_all.json`), not from Lorcast, which is English only. Without those files the command stops and names the missing catalog. A game with per-language art needs one lister in `src/languages.ts`.

### `status`

```bash
bun run recognition status
```

Shows, per game, the print count, the images on disk and their size, the hash database and its packed size, and when the list was built.

## Where the output goes

```
data/<game>/recognition/prints.json                  the print list
data/<game>/recognition/card_hashes_complete.json    the hash database
data/<game>/recognition/card_hashes_complete.bin     its packed form: serve it as /<game>/card_hashes_complete.bin
data/<game>/recognition/card_languages.bin           language templates (Lorcana)
data/recognition-images/<game>/<printId>.webp        the downloaded art
data/<game>/raw/                                     upstream bulk files (MTG's unique_artwork, the FaB dump)
```

`data/` is at the repository root, and it is gitignored. To move things:

| Variable / flag | Moves |
|---|---|
| `GAME_CATALOG_DATA_DIR` | the whole `data/` tree, catalogs included (`cards/` reads it too) |
| `RECOGNITION_IMAGE_DIR` or `--image-dir` | the art (`<dir>/<game>/<printId>.webp`) |
| `RECOGNITION_OUTPUT_DIR` or `--out-dir` | the hash databases (`<dir>/<game>/card_hashes_complete.json` and `.bin`) |

For example, to keep a small run off your main disk:

```bash
export GAME_CATALOG_DATA_DIR=/mnt/scratch/data RECOGNITION_IMAGE_DIR=/mnt/scratch/art
bun run catalogs fetch riftbound
bun run recognition prints riftbound
bun run recognition images riftbound --limit 100
bun run recognition hashes riftbound
```

## Sources, attribution and terms

The art this downloads belongs to each game's publisher. It is fetched to compute hashes, and it is gitignored for a reason: do not commit or redistribute it. A hash database is derived from those images. Publish one only where the source's terms allow it, with the attribution below.

| Game | Images are downloaded from | Attribution and terms |
|---|---|---|
| Disney Lorcana | none with [`cards/lorcana/`](../cards/lorcana)'s catalog (its own downloads, see its README); with `--source lorcast`, `cards.lorcast.io` (Lorcast's digital `normal` rendition, 488×681 AVIF) | Card images from Lorcast. Disney Lorcana is © Disney and Ravensburger, used under the Ravensburger Community Code Policy. The image host publishes no rate limit; the API asks for 50–100 ms between requests. |
| Riftbound | Riot's Sanity CDN (`imageLarge`, a 744 px WebP rendition) | Card images from Riot Games. Riftbound is © Riot Games, under Riot's "Legal Jibber Jabber" fan content policy. |
| Magic: The Gathering | Scryfall's `unique_artwork` bulk data and image CDN | Card images from Scryfall. Magic: The Gathering is © Wizards of the Coast; Scryfall provides its images under the Wizards Fan Content Policy and asks that the artist name and copyright are never cropped, covered or altered. Downloads are spaced 100 ms apart. |
| One Piece | Limitless TCG and optcgapi.com | ONE PIECE CARD GAME © Eiichiro Oda/Shueisha, Toei Animation, Bandai Namco Entertainment Inc. Every available scan carries Bandai's SAMPLE watermark. |
| Star Wars: Unlimited | SWU-DB's card CDN | © & ™ Lucasfilm Ltd. © Fantasy Flight Publishing, Inc. Card data via SWU-DB. |
| Flesh and Blood | Legend Story Studios' image bucket, as listed by the-fab-cube's dump | Card images © Legend Story Studios. No published rate limit, so we keep to 6 parallel requests with 60 ms between them. |
| Pokémon TCG | TCGdex's asset CDN (`assets.tcgdex.net`, the `high.webp` rendition) | Card images from TCGdex (MIT-licensed project). Pokémon TCG is © The Pokémon Company / Nintendo / Creatures / GAME FREAK. No published rate limit; we keep to 25 ms between requests. |
| Yu-Gi-Oh! | `images.ygoprodeck.com/images/cards/<artId>.jpg` (813×1185 JPEG), one file per artwork | Card data from YGOPRODeck; card images © Konami. YGOPRODeck's [API guide](https://ygoprodeck.com/api-guide/) forbids hotlinking and asks that each image be pulled **once** and stored locally, never at a high volume per second (the API itself allows 20 requests a second, and more blocks your IP). This stage does exactly that: at most about six requests a second, four at a time, and a file already on disk is never requested again. If you show the cards anywhere, serve your own copies, never YGOPRODeck's URLs. A print whose art is already in a local image mirror (`CDN_MIRROR_DIR/yugioh/en/full/<artId>.webp`) is read from there and not downloaded. |

## How it fits the engine

The database keeps the exact eight-variant shape the engine's matcher reads (`engine/src/hashing.ts`). The hashing primitives live in one place, [`src/image-hashing.ts`](src/image-hashing.ts), so this CLI and the browser cannot drift. They need an `OffscreenCanvas`, which the CLI provides in Bun with [`canvas`](https://www.npmjs.com/package/canvas) (installed by `bun install`).

To add a game, add one entry in `src/registry.ts` and one `listPrints` under `src/prints/`. No other file knows a game's name.

## Tests

```bash
bun run --cwd recognition typecheck
bun run --cwd recognition test
```

The tests synthesize their own images and never touch the network. Inkwell's own build also runs a parity test against its committed Lorcana database. That database is not in this repository, so the test skips here and says so.

## Licence

Apache License 2.0, see the repository's [LICENSE](../LICENSE). The art you download, and anything derived from it, stays under its publishers' and sources' terms.
