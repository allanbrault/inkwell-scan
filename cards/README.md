# cards

Fetch a trading card game's card list from its public source and write it as one normalized JSON file: every printing with its id, name, set, number, type, rules text and image URLs. Everything else in this repository starts from that list. [`recognition/`](../recognition) turns it into a print list and a hash database, and the recognizer and the detector render and train on its art.

This is `@inkwell/game-catalogs`, the catalog layer of [Inkwell Overlay](https://inkwelloverlay.com). Run it from the repository root as `bun run catalogs`.

## Games

| Game | Id | Source |
|---|---|---|
| Disney Lorcana | `lorcana` | [Lorcast](https://lorcast.com) API (the official sources, with translations: [`lorcana/`](../lorcana)) |
| Riftbound | `riftbound` | Riot Games' public card-gallery feed (fallback: [Riftseer](https://riftseer.com)) |
| Magic: The Gathering | `mtg` | [Scryfall](https://scryfall.com) bulk data |
| One Piece Card Game | `onepiece` | [Punk Records](https://github.com/buhbbl/punk-records) dataset; images from Limitless TCG and optcgapi |
| Star Wars: Unlimited | `swu` | [SWU-DB](https://www.swu-db.com) API, with SWUAPI's set list |
| Flesh and Blood | `fab` | [the-fab-cube/flesh-and-blood-cards](https://github.com/the-fab-cube/flesh-and-blood-cards) dataset |
| Pokémon TCG | `pokemon` | [TCGdex](https://tcgdex.dev) API; printings from TCGdex's [cards-database](https://github.com/tcgdex/cards-database) |
| Yu-Gi-Oh! | `yugioh` | [YGOPRODeck](https://ygoprodeck.com/api-guide/) API v7; see its image rules below |
| Naruto | `naruto` | wired up, but the publisher has released no card list yet: `fetch` reports it as pending |

Inkwell's own build adds a price build, a Cyberpunk TCG catalog and a few extras to these games: images from marketplaces for the ~1.6k Pokémon cards TCGdex has no scan of (they are left out here), Japan's own Pokémon cards, marketplace product ids on MTG printings, and Yu-Gi-Oh! art re-hosted on its own CDN. Those depend on commercial price APIs or on Inkwell's infrastructure, so they are not part of this repository. The CLI runs without them.

## Commands

### `fetch`: download a catalog

```bash
bun run catalogs fetch riftbound          # one game
bun run catalogs fetch all                # every game above except lorcana
bun run catalogs fetch lorcana            # Lorcana from Lorcast (never part of `all`; `bun run lorcana` builds it from the official sources)
bun run catalogs fetch mtg --force        # ignore the cached raw download too
bun run catalogs fetch all --if-missing   # only the games not on disk yet
bun run catalogs fetch riftbound --source riftseer   # the fallback upstream
bun run catalogs fetch fab --source <git ref>        # pin the dataset to a commit or tag
bun run catalogs fetch swu --source SOR,SHD          # only these sets
bun run catalogs fetch mtg --lang fr,de   # also write language sidecars ('all' for every one)
bun run catalogs fetch all --quiet        # only print the summary
```

For `mtg`, `fab`, `pokemon` and `yugioh`, `fetch` also writes the game's printings file (see `printings` below).

Languages each source can produce with `--lang`:

| Game | Languages |
|---|---|
| riftbound | `zhs` (Simplified Chinese, from the licensed publisher's site, playloltcg.com) |
| mtg | `es fr de it pt ja ko ru zhs zht` (one pass over Scryfall's ~390 MB `all_cards` bulk file yields them all, so ask for them together) |
| onepiece | `ja fr zht th` |
| fab | `fr de es it ja` (from Legend Story Studios' Card Vault) |
| pokemon | `fr de es it pt` (TCGdex's per-language card lists) |
| yugioh | `fr de it pt ja` (names only: YGOPRODeck's art is English in every language) |
| swu, lorcana | English only |

### `printings`: every paper printing of each card

```bash
bun run catalogs printings mtg            # one game: mtg | fab | pokemon | yugioh
bun run catalogs printings all
```

A catalog has one row per card. For these four games a card stands for several printings (MTG reprints, FaB editions and foilings, Yu-Gi-Oh! set codes and rarities, Pokémon reverse holos, ball patterns and stamps), and `printings` writes them all to `data/<game>/output/printings.json` against the catalog on disk, each with an artwork key (`art`): two printings with the same key show the same picture. It reads the raw files `fetch` already cached (MTG: Scryfall's `default_cards`, ~80 MB; FaB: the dataset; Yu-Gi-Oh!: the card list), except Pokémon, which downloads TCGdex's cards-database tarball (~15 MB, cached for a day). Fetch the catalog first. Printings carry no prices or marketplace ids.

### `status`: what is on disk

```bash
bun run catalogs status
```

### `inspect`: search a fetched catalog

```bash
bun run catalogs inspect riftbound "jinx"
bun run catalogs inspect lorcana "Ariel" --limit 3
bun run catalogs inspect mtg "bolt" --lang fr    # as the French sidecar renders it
```

Prints the matching cards as JSON. It is the quickest way to check what a source returned.

## Where the output goes

```
data/<game>/output/cards.json           the catalog
data/<game>/output/cards.<lang>.json    a language sidecar: only what the language changes, by card id
data/<game>/output/printings.json       every paper printing (mtg, fab, pokemon, yugioh)
data/<game>/raw/                        raw downloads, reused for 6 hours (pass --force to refresh)
data/lorcana/output/cards_lorcast.json  the Lorcana catalog from Lorcast
data/lorcana/raw/lorcast-cards.json     Lorcast's raw responses, reused for 24 hours
```

`data/` is at the repository root, and it is gitignored. Set `GAME_CATALOG_DATA_DIR` to put it somewhere else, for example a larger drive:

```bash
GAME_CATALOG_DATA_DIR=/mnt/cards/data bun run catalogs fetch riftbound
```

`recognition/` reads the same variable, so point both at the same tree.

## The card shape

Every game is normalized to one `OverlayCard` (`src/types.ts`):

```ts
{
  id: 'unl-131-219',       // stable within the game
  name: 'Abandon',
  subtitle?: string,       // Lorcana's version line, an MTG back face...
  setCode: 'UNL', setName: 'Unleashed', number: '131',
  rarity?: string, type: 'Spell', subtypes?: string[],
  cost?: number | null,
  colors: ['chaos'],       // the game's identity: Riftbound domains, MTG colours, Lorcana inks...
  text?: string, artist?: string,
  imageSmall: 'https://…', // absolute URLs on the source's CDN
  imageLarge: 'https://…',
  extra?: { … },           // per-game fields (might, hp, legalities...)
}
```

Images are never downloaded here. A catalog carries URLs on the source's own CDN. `recognition images <game>` downloads the art when you need it. Yu-Gi-Oh!'s URLs are on YGOPRODeck, which forbids hotlinking: download each image once and serve your own copy (see below), never display them from its host.

Each game is one module in `src/sources/`. It has a network half and a pure `normalize<Game>` half, and the tests exercise the pure half with inline fixtures. The tests never touch the network. When a source changes shape, fix its normalizer and add a fixture.

## Sources, attribution and terms

Card names, text and images belong to their publishers. This project is not affiliated with, endorsed or sponsored by any of them. Each catalog file records its source and an attribution line in its `source` field. Show that line wherever you display the cards, and read the source's terms before you use its data for more than personal use.

| Game | What is fetched | Attribution and terms |
|---|---|---|
| Disney Lorcana | `api.lorcast.com/v0/sets` and `/sets/<code>/cards`; images on `cards.lorcast.io` | Card data and images from Lorcast. Disney Lorcana is © Disney and Ravensburger; Lorcast uses them under the [Ravensburger Community Code Policy](https://lorcast.com/docs/api). Lorcast asks for 50–100 ms between API requests (we wait 100 ms) and for downloads to be cached for at least 24 hours (we do). The API is in beta and may change. |
| Riftbound | Riot's public card-gallery feed (`content.publishing.riotgames.com`, the feed playriftbound.com reads); images on Riot's Sanity CDN | Card data and images from Riot Games. Riftbound is © Riot Games, under Riot's "Legal Jibber Jabber" fan content policy. `--source riftseer` reads api.riftseer.com, a community mirror. `--lang zhs` reads the licensed Chinese publisher's site, whose CDN is hosted in mainland China and slow elsewhere. |
| Magic: The Gathering | Scryfall's `oracle_cards` and `default_cards` bulk files and `/sets` | Card data and images from Scryfall. Magic: The Gathering is © Wizards of the Coast; Scryfall provides its data under the [Wizards Fan Content Policy](https://company.wizards.com/en/legal/fancontentpolicy). Follow [Scryfall's guidelines](https://scryfall.com/docs/api): never paywall the data, do not simply republish it, and do not crop, cover or alter the artist name and copyright on card images. Its API allows 10 requests a second ([rate limits](https://scryfall.com/docs/api/rate-limits)); the bulk files and images are on `*.scryfall.io`, which has none. |
| One Piece | The Punk Records dataset (generated from Bandai's card list); images from Limitless TCG and optcgapi.com | ONE PIECE CARD GAME © Eiichiro Oda/Shueisha, Toei Animation, Bandai Namco Entertainment Inc. Bandai's own image host blocks cross-origin use, and every available scan carries Bandai's SAMPLE watermark. |
| Star Wars: Unlimited | `api.swu-db.com/cards/<set>` and `api.swuapi.com/metas/sets` | Card data via SWU-DB and SWUAPI. © & ™ Lucasfilm Ltd. © Fantasy Flight Publishing, Inc. The publisher's own site forbids scrapers in its terms of use, so it is not used. |
| Flesh and Blood | the-fab-cube's JSON dump on GitHub; `--lang` reads `api.cardvault.fabtcg.com` | Card data from the-fab-cube/flesh-and-blood-cards, free to use per its README. Card images and localized data © Legend Story Studios. LSS's asset terms forbid their logos in third-party apps, so set icons are never fetched. |
| Pokémon TCG | one GraphQL request to `api.tcgdex.net/v2/graphql` (cards and sets); `--lang` reads `api.tcgdex.net/v2/<lang>/cards` and `/sets`; `printings` reads the `tcgdex/cards-database` tarball from GitHub; images on `assets.tcgdex.net` | Card data and images from TCGdex, whose API and database are open source under the MIT licence. Pokémon TCG is © The Pokémon Company / Nintendo / Creatures / GAME FREAK. Cards TCGdex lists without a scan are left out, and TCGdex Pocket cards are excluded. |
| Yu-Gi-Oh! | `db.ygoprodeck.com/api/v7/cardinfo.php?misc=yes` and `cardsets.php` (three requests for the whole pool); `--lang` adds one `cardinfo.php?language=<lang>` per language; image URLs on `images.ygoprodeck.com` | Card data from YGOPRODeck. Card images © Konami. YGOPRODeck's [API guide](https://ygoprodeck.com/api-guide/) sets the rules, and this CLI follows them: the API allows 20 requests a second (more blocks your IP for an hour), and data must be downloaded and stored locally rather than re-requested, which the 6-hour raw cache does. Images: "Do not continually hotlink images directly from this site. Please download and re-host the images yourself", pull each image once and store it locally, and never at a high rate, or your IP is blacklisted. So the catalog's image URLs are for a one-time download (`recognition images yugioh` does that, about six requests a second, and never asks again for a file it has), not for a page. |

## Tests

```bash
bun run --cwd cards typecheck
bun run --cwd cards test
```

## Licence

Apache License 2.0, see the repository's [LICENSE](../LICENSE). The card data you fetch is not covered by it. It stays under its publishers' and sources' terms above.
