import { describe, expect, test } from 'bun:test'
import type { OverlayCard } from '@inkwell/game-catalogs/types'
import { sanitizePrintId } from '../paths'
import { mtgCatalogIndex, mtgFacePrintId, mtgPrintsFromRow, normalizeMtgPrints, type ScryfallArtworkRow } from './mtg'

/** `mtgPrintsFromRow`, when the row is expected to produce prints. */
function printsOf(row: ScryfallArtworkRow, index: Map<string, string>) {
  const result = mtgPrintsFromRow(row, index)
  if (typeof result === 'string') throw new Error(`unexpected skip: ${result}`)
  return result
}

const BOLT_ORACLE = '4457ed35-7c10-48c8-9776-456485fdf070'
const AGADEEM_ORACLE = 'b1f31eee-ba28-4b2d-b7b2-6c5b5b6c5e11'

/**
 * The catalog holds ONE row per oracle card, and its `id` is the Scryfall card
 * id of whichever printing oracle_cards chose — deliberately different from
 * every print uuid below, which is the whole reason the join goes through
 * `extra.oracleId`.
 */
const catalog: OverlayCard[] = [
  {
    id: 'catalog-bolt-id',
    name: 'Lightning Bolt',
    setCode: 'lea',
    setName: 'Limited Edition Alpha',
    number: '161',
    type: 'Instant',
    colors: ['R'],
    imageSmall: 'https://cards.scryfall.io/thumb/front/c/a/catalog-bolt-id.webp',
    imageLarge: 'https://cards.scryfall.io/display/front/c/a/catalog-bolt-id.webp',
    extra: { oracleId: BOLT_ORACLE },
  },
  {
    id: 'catalog-agadeem-id',
    name: "Agadeem's Awakening",
    setCode: 'znr',
    setName: 'Zendikar Rising',
    number: '90',
    type: 'Sorcery',
    colors: ['B'],
    imageSmall: 'https://cards.scryfall.io/thumb/front/c/a/catalog-agadeem-id.webp',
    imageLarge: 'https://cards.scryfall.io/display/front/c/a/catalog-agadeem-id.webp',
    extra: { oracleId: AGADEEM_ORACLE },
  },
]

const boltM10: ScryfallArtworkRow = {
  id: '7673784e-db4b-43a1-8d55-1bb9fc1e284f',
  oracle_id: BOLT_ORACLE,
  name: 'Lightning Bolt',
  layout: 'normal',
  set: 'm10',
  set_name: 'Magic 2010',
  collector_number: '146',
  games: ['paper', 'mtgo'],
  image_uris: {
    small: 'https://cards.scryfall.io/small/front/7/6/bolt-m10.jpg',
    normal: 'https://cards.scryfall.io/normal/front/7/6/bolt-m10.jpg',
    large: 'https://cards.scryfall.io/large/front/7/6/bolt-m10.jpg',
  },
}

/** Same card, different art — the case oracle_cards cannot express. */
const boltLea: ScryfallArtworkRow = {
  ...boltM10,
  id: '5f5a2d1a-0000-4000-8000-000000000001',
  set: 'lea',
  set_name: 'Limited Edition Alpha',
  collector_number: '161',
  image_uris: { normal: 'https://cards.scryfall.io/normal/front/5/f/bolt-lea.jpg' },
}

/** A modal DFC: no root images, both faces carry their own. */
const agadeem: ScryfallArtworkRow = {
  id: 'dfc-print-id',
  oracle_id: AGADEEM_ORACLE,
  name: 'Agadeem’s Awakening // Agadeem, the Undercrypt',
  layout: 'modal_dfc',
  set: 'znr',
  set_name: 'Zendikar Rising',
  collector_number: '90',
  games: ['paper', 'arena'],
  card_faces: [
    { name: "Agadeem's Awakening", image_uris: { normal: 'https://cards.scryfall.io/normal/front/a/g/agadeem.jpg' } },
    { name: 'Agadeem, the Undercrypt', image_uris: { normal: 'https://cards.scryfall.io/normal/back/a/g/agadeem.jpg' } },
  ],
}

/** Same DFC, but Scryfall only filled in the front face's art. */
const halfImagedDfc: ScryfallArtworkRow = {
  ...agadeem,
  id: 'half-imaged-dfc-id',
  card_faces: [
    { name: "Agadeem's Awakening", image_uris: { normal: 'https://cards.scryfall.io/normal/front/h/a/half.jpg' } },
    { name: 'Agadeem, the Undercrypt' },
  ],
}

/** Faces, but no art on any of them — nothing to hash. */
const imagelessDfc: ScryfallArtworkRow = {
  ...agadeem,
  id: 'imageless-dfc-id',
  card_faces: [{ name: "Agadeem's Awakening" }, { name: 'Agadeem, the Undercrypt' }],
}

/**
 * A split card. Both halves are printed on the SAME side of the cardboard, so
 * Scryfall gives it top-level images as well as faces — one artwork, however
 * many text boxes.
 */
const split: ScryfallArtworkRow = {
  id: 'split-print-id',
  oracle_id: BOLT_ORACLE,
  name: 'Fire // Ice',
  layout: 'split',
  set: 'apc',
  collector_number: '128',
  games: ['paper'],
  image_uris: { normal: 'https://cards.scryfall.io/normal/front/f/i/fire-ice.jpg' },
  card_faces: [{ name: 'Fire' }, { name: 'Ice' }],
}

const digitalBolt: ScryfallArtworkRow = {
  ...boltM10,
  id: 'digital-print-id',
  set: 'ana',
  digital: true,
  games: ['arena'],
}

const arenaOnlyBolt: ScryfallArtworkRow = {
  ...boltM10,
  id: 'arena-only-print-id',
  set: 'anb',
  games: ['arena'],
}

const noImage: ScryfallArtworkRow = {
  id: 'no-image-print-id',
  oracle_id: BOLT_ORACLE,
  name: 'Lightning Bolt',
  layout: 'normal',
  set: 'ced',
  collector_number: '161',
  games: ['paper'],
}

/** A printing of a card the oracle catalog never held. */
const orphan: ScryfallArtworkRow = {
  ...boltM10,
  id: 'orphan-print-id',
  oracle_id: '00000000-0000-4000-8000-00000000dead',
  name: 'Some Un-card',
  set: 'unf',
}

const token: ScryfallArtworkRow = { ...boltM10, id: 'token-print-id', layout: 'token', set: 'tm10' }
/** Secret Lair's back-to-back printings: two real cards, and no oracle_id. */
const reversible: ScryfallArtworkRow = {
  id: 'reversible-print-id',
  name: 'Anje Falkenrath // Anje Falkenrath',
  layout: 'reversible_card',
  set: 'sld',
  set_type: 'box',
  games: ['paper'],
  card_faces: [{ name: 'Anje Falkenrath', image_uris: { normal: 'https://cards.scryfall.io/normal/front/a/n/anje.jpg' } }],
}
const memorabilia: ScryfallArtworkRow = { ...boltM10, id: 'oversized-print-id', set: 'oc16', set_type: 'memorabilia' }

describe('mtgCatalogIndex', () => {
  test('maps oracle id to the catalog card id, not to the print id', () => {
    const index = mtgCatalogIndex(catalog)
    expect(index.get(BOLT_ORACLE)).toBe('catalog-bolt-id')
    expect(index.size).toBe(2)
    // A catalog row with no oracleId simply contributes nothing.
    expect(mtgCatalogIndex([{ ...catalog[0]!, extra: undefined }]).size).toBe(0)
  })
})

describe('mtgPrintsFromRow', () => {
  const index = mtgCatalogIndex(catalog)

  test('takes image_uris.normal and joins to the catalog card', () => {
    expect(mtgPrintsFromRow(boltM10, index)).toEqual([
      {
        printId: '7673784e-db4b-43a1-8d55-1bb9fc1e284f',
        cardId: 'catalog-bolt-id',
        imageUrl: 'https://cards.scryfall.io/normal/front/7/6/bolt-m10.jpg',
        setCode: 'm10',
        name: 'Lightning Bolt',
      },
    ])
  })

  test('a single-faced card keeps the bare print uuid — the index on disk depends on it', () => {
    const [print] = printsOf(boltM10, index)
    expect(print!.printId).toBe(boltM10.id)
    expect(printsOf(boltM10, index)).toHaveLength(1)
  })

  test('a double-faced card produces one print per face, sharing one cardId', () => {
    const prints = printsOf(agadeem, index)
    expect(prints).toHaveLength(2)
    expect(prints.map((print) => print.printId)).toEqual(['dfc-print-id', 'dfc-print-id:1'])
    expect(prints.map((print) => print.imageUrl)).toEqual([
      'https://cards.scryfall.io/normal/front/a/g/agadeem.jpg',
      'https://cards.scryfall.io/normal/back/a/g/agadeem.jpg',
    ])
    // The face name, not the combined "A // B" — it names the side hashed.
    expect(prints.map((print) => print.name)).toEqual(["Agadeem's Awakening", 'Agadeem, the Undercrypt'])
    // Many artworks, ONE catalog card. That is the printId/cardId split.
    expect(new Set(prints.map((print) => print.cardId))).toEqual(new Set(['catalog-agadeem-id']))
    expect(prints.every((print) => print.setCode === 'znr')).toBe(true)
  })

  test('a split card is one artwork, however many faces it lists', () => {
    // Both halves are on the same side of the cardboard, so the row carries
    // top-level images and the faces are only text boxes.
    const prints = printsOf(split, index)
    expect(prints).toHaveLength(1)
    expect(prints[0]!.printId).toBe('split-print-id')
    expect(prints[0]!.imageUrl).toBe('https://cards.scryfall.io/normal/front/f/i/fire-ice.jpg')
  })

  test('only the faces that carry art become prints', () => {
    const prints = printsOf(halfImagedDfc, index)
    expect(prints).toHaveLength(1)
    expect(prints[0]!.printId).toBe('half-imaged-dfc-id')
    expect(prints[0]!.imageUrl).toBe('https://cards.scryfall.io/normal/front/h/a/half.jpg')
  })

  test('a face printed as the ordinary card back is not a print', () => {
    // Mystery Booster 2 playtest transform card: its second face IS the Magic
    // back, so hashing it named every face-down card on a table.
    const prints = printsOf({ ...agadeem, id: 'c9c1e5c2-8706-4c46-8b25-b045020a3a7f', set: 'mb2' }, index)
    expect(prints.map((print) => print.printId)).toEqual(['c9c1e5c2-8706-4c46-8b25-b045020a3a7f'])
  })

  test('drops what a camera will never see', () => {
    expect(mtgPrintsFromRow(digitalBolt, index)).toBe('digital')
    expect(mtgPrintsFromRow(arenaOnlyBolt, index)).toBe('not_paper')
    expect(mtgPrintsFromRow(token, index)).toBe('layout')
    // Reversible cards have no oracle_id, so they are dropped as a known
    // layout rather than counted as a broken join.
    expect(mtgPrintsFromRow(reversible, index)).toBe('layout')
    expect(mtgPrintsFromRow(memorabilia, index)).toBe('set_type')
    expect(mtgPrintsFromRow(noImage, index)).toBe('no_image')
    // `no_image` now means NO FACE had art, not "no top-level image_uris".
    expect(mtgPrintsFromRow(imagelessDfc, index)).toBe('no_image')
  })

  test('an old row with no games array is still paper', () => {
    const { games: _games, ...noGames } = boltM10
    expect(printsOf(noGames, index)).toHaveLength(1)
  })

  test('a print whose oracle card is absent from the catalog is unmatched', () => {
    expect(mtgPrintsFromRow(orphan, index)).toBe('unmatched')
    // ...and so is a row Scryfall gave no oracle_id at all.
    const { oracle_id: _oracleId, ...noOracle } = boltM10
    expect(mtgPrintsFromRow(noOracle, index)).toBe('unmatched')
  })
})

describe('mtgFacePrintId', () => {
  const uuid = '7673784e-db4b-43a1-8d55-1bb9fc1e284f'

  test('face 0 is the bare uuid, later faces are suffixed', () => {
    expect(mtgFacePrintId(uuid, 0)).toBe(uuid)
    expect(mtgFacePrintId(uuid, 1)).toBe(`${uuid}:1`)
    expect(mtgFacePrintId(uuid, 2)).toBe(`${uuid}:2`)
  })

  test('face-qualified ids sanitize to distinct filenames', () => {
    // The downloader writes `sanitizePrintId(printId).webp`, so distinct ids
    // are not enough — the FILENAMES have to stay distinct too.
    const ids = [mtgFacePrintId(uuid, 0), mtgFacePrintId(uuid, 1), mtgFacePrintId(uuid, 2)]
    const files = ids.map((id) => sanitizePrintId(id))
    expect(files).toEqual([uuid, `${uuid}_1`, `${uuid}_2`])
    expect(new Set(files).size).toBe(ids.length)
    // A bare Scryfall uuid holds no '_', so a suffixed name can never be
    // mistaken for another print's bare one.
    expect(sanitizePrintId(uuid)).toBe(uuid)
    expect(files[1]).not.toBe(sanitizePrintId(uuid))
  })
})

describe('normalizeMtgPrints', () => {
  test('many printIds share one cardId — the whole point of unique_artwork', () => {
    const { prints, matchedRows, unmatched, skipped } = normalizeMtgPrints([boltM10, boltLea, agadeem], catalog)
    // Three rows, four artworks: the DFC contributes both of its sides.
    expect(prints).toHaveLength(4)
    expect(matchedRows).toBe(3)
    expect(unmatched).toBe(0)
    expect(skipped).toBe(0)
    expect(new Set(prints.map((print) => print.cardId)).size).toBe(2)
    expect(prints[0]!.printId).not.toBe(prints[0]!.cardId)
    expect(prints[0]!.cardId).toBe(prints[1]!.cardId)
    expect(prints[0]!.printId).not.toBe(prints[1]!.printId)
    // Print ids are unique — they are the hash database's keys — and so are the
    // files they land in.
    expect(new Set(prints.map((print) => print.printId)).size).toBe(4)
    expect(new Set(prints.map((print) => sanitizePrintId(print.printId))).size).toBe(4)
  })

  test('counts every drop instead of losing it', () => {
    const rows = [boltM10, digitalBolt, arenaOnlyBolt, token, memorabilia, noImage, imagelessDfc, orphan]
    const { prints, matchedRows, unmatched, skipped, skippedByReason } = normalizeMtgPrints(rows, catalog)
    expect(prints.map((print) => print.printId)).toEqual([boltM10.id])
    expect(matchedRows).toBe(1)
    expect(unmatched).toBe(1)
    expect(skipped).toBe(6)
    expect(skippedByReason).toEqual({ digital: 1, not_paper: 1, layout: 1, set_type: 1, no_image: 2 })
    // Every row lands in exactly one bucket.
    expect(matchedRows + skipped + unmatched).toBe(rows.length)
  })

  test('sets filter matches the Scryfall set code case-insensitively', () => {
    const rows = [boltM10, boltLea, agadeem]
    expect(normalizeMtgPrints(rows, catalog, { sets: ['LEA'] }).prints.map((p) => p.printId)).toEqual([boltLea.id])
    expect(normalizeMtgPrints(rows, catalog, { sets: ['znr', 'm10'] }).prints).toHaveLength(3)
    // A filtered-out row is not a skip: it was never asked for.
    expect(normalizeMtgPrints(rows, catalog, { sets: ['lea'] }).skipped).toBe(0)
    expect(normalizeMtgPrints(rows, catalog, { sets: [] }).prints).toHaveLength(4)
  })

  test('limit stops the walk', () => {
    expect(normalizeMtgPrints([boltM10, boltLea, agadeem], catalog, { limit: 2 }).prints).toHaveLength(2)
    expect(normalizeMtgPrints([boltM10], catalog, { limit: 0 }).prints).toEqual([])
    // Rows past the limit are never inspected, so nothing after it is counted.
    expect(normalizeMtgPrints([boltM10, orphan], catalog, { limit: 1 }).unmatched).toBe(0)
    // A hard cap stays hard even when the row it lands on has two faces.
    expect(normalizeMtgPrints([agadeem], catalog, { limit: 1 }).prints.map((p) => p.printId)).toEqual(['dfc-print-id'])
  })
})
