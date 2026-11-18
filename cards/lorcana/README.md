# cards/lorcana

Build Disney Lorcana's card catalog from the official sources, with code only: every card in English, French, German and Italian from Ravensburger's catalog API, and Japanese from Takara Tomy's card list. (Chinese cards, sets 1-9, are not fetched by this build: the only sources need app request keys.) Then download the images, make thumbnails and crops, and hash them. The result is `data/lorcana/output/cards_all.json`, the catalog [`recognition/`](../../recognition) reads for Lorcana.

This is `@inkwell/lorcana-toolkit`, the Lorcana pipeline of [Inkwell Overlay](https://inkwelloverlay.com). Run it from the repository root as `bun run lorcana`. It needs no database and no account. It sits inside [`cards/`](..) because it is the other way to get Lorcana's catalog: `cards/` fetches Lorcana from Lorcast like any other game, and this toolkit builds it from the publisher's own sources, with the translations and its own image steps.

The quicker alternative is Lorcast's community catalog (`bun run catalogs fetch lorcana`, see [`cards/`](..)): one request per set, English only, ids in Lorcast's own scheme for the promo sets. Use this toolkit when you want the official data, the translations, or ids that match Inkwell's.

## Quick start

```bash
bun install
bun run lorcana fetch --source ravensburger   # en, fr, de, it  -> data/lorcana/raw/catalog_<lang>.json
bun run lorcana build --yes                   # -> data/lorcana/output/cards_all.json
bun run lorcana fetch --source jp             # Japanese, matched against cards_all.json
bun run lorcana build --yes                   # again, now with the ja translations
bun run lorcana images                        # card and set images (all languages, a few GB)
```

The Japanese fetch matches each card to an id in an existing `cards_all.json`, so build once before them and once after. To try the pipeline first, cap the download: `bun run lorcana images --limit 50` processes only the first 50 images (English full images first, in catalog order, each with its thumbnail).

Then hash them for the engine, through [`recognition/`](../../recognition):

```bash
bun run recognition prints lorcana            # reads data/lorcana/output/cards_all.json
bun run recognition hashes lorcana            # data/lorcana/recognition/card_hashes_complete.bin
```

`recognition images lorcana` has nothing to download here: Lorcana's prints point straight at the thumbnails this toolkit wrote (`public/lorcana/images/cards/en/thumbnail/<id>.webp`).

## Commands

| Command | What it does |
|---|---|
| `fetch` | Download the raw catalogs. `--source all` (default: Ravensburger + Japanese), `ravensburger` or `jp` (`zh` only in a build that includes the Chinese sources, which this one does not); `--language <en\|fr\|de\|it>` fetches one Ravensburger language. |
| `build` | Turn the raw catalogs into `cards_all.json`, `sets_all.json`, `franchises_all.json`, `artists_all.json`, `dynamic-config.json`, `variant-types.json` and `coconut_cards.json`. Shows a diff against the previous build and asks before writing (`--yes` skips the prompt, `--dry-run` writes nothing). It refuses to overwrite a build that had more translations than the new one (a half-written fetch); `--allow-translation-loss` overrides. |
| `images` | Download card images (full size as WebP, plus 440 px thumbnails), foil masks, variant art and set images. A file whose source URL has not changed is never downloaded again. `--limit <n>`, `--skipFoilMasks`, `--format`, `--width`; `--help` lists them all. |
| `thumbnails` | Regenerate missing thumbnails from the full-size images. |
| `crop`, `crop-finder` | Crop each card to its illustration; `crop-finder` is an interactive terminal tool to choose the crop values. |
| `hash-thumbnails` | ThumbHash placeholders for each card (`data/lorcana/processed/hash-thumbnails.json`), which `build` embeds as `base64_thumbnail`. |
| `generate-card-hashes` | A perceptual-hash database from a directory of card images, with the same primitives as the engine (`recognition/src/image-hashing.ts`). `recognition hashes` is the usual way to build one. |
| `config --list` | Where every file is read from and written to. |

## Files

```
data/lorcana/raw/catalog_<lang>.json          the raw catalogs (en, fr, de, it; ja normalized)
data/lorcana/processed/                       the image source manifest, the ThumbHash file
data/lorcana/output/cards_all.json            the built catalog (+ sets, franchises, artists...)
public/lorcana/images/cards/<lang>/...        card images: full/, thumbnail/, foil masks, variants
public/lorcana/images/sets/<lang>/<set>.jpg   set images
```

None of this belongs in git: the catalogs and images are the publishers' (see below). `data/` is ignored by this repository; keep `public/lorcana/` out of your commits too, or move it with `LORCANA_IMAGE_DIR`. The other locations move with `LORCANA_DATA_DIR`, `LORCANA_OUTPUT_DIR` and `LORCANA_CONFIG_DIR`. `recognition/` honours the same `LORCANA_IMAGE_DIR` and `LORCANA_OUTPUT_DIR`, so point both tools at the same place.

Hand-maintained corrections live in `src/config/`: `card-overrides.json` (fields to fix on a card), `card-errata.json` (official errata, applied until the source carries them), `card-clones.json` (printings the source lacks, cloned from a card it has) and `coconut-cards.json` (the rules text of [Format Coconut] cards). The two clones in `card-clones.json` have no image upstream: their art is read from `data/lorcana/source-images/cards/en/<id>.jpg` (or `.webp`) when you provide it, and skipped with a log line otherwise.

The card shape keeps `cardmarket` and `tcgplayer` fields (marketplace product ids per variant). Inkwell's own build fills them from its marketplace mappings, which are not published; here they are always empty objects, so code written against either build reads the same shape. Inkwell's build also syncs the catalog into its database and updates prices. Neither is part of this repository, and the CLI runs without them.

## Sources, attribution and terms

Disney Lorcana is © Disney and Ravensburger. This project is not affiliated with, endorsed or sponsored by Disney, Ravensburger, or Takara Tomy. Card names, text and images belong to them: fetch them for your own use, follow Ravensburger's Community Code Policy, and do not redistribute the catalogs or the images.

| Language | Source | Notes |
|---|---|---|
| en, fr, de, it | `api.lorcana.ravensburger.com/v3/catalog/<lang>`, the catalog Ravensburger's own app reads; images on its CDN | Public: one unauthenticated request per language (~5 MB each), sent with the User-Agent `inkwell-scan (+https://github.com/allanbrault/inkwell-scan)`. Japanese and Chinese are not served there. |
| ja | Takara Tomy's official Japanese card list (`takaratomy.co.jp/products/disneylorcana`) | About 30 pages of 100 cards (2,816 in November 2026), half a second apart, with the CSRF token the page itself uses. |

## Tests

```bash
bun run --cwd lorcana typecheck
bun run --cwd lorcana test
```

The tests carry their own inline fixtures and never touch the network.

## Licence

Apache License 2.0, see the repository's [LICENSE](../../LICENSE). The card data you fetch is not covered by it. It stays under its publishers' terms above.
