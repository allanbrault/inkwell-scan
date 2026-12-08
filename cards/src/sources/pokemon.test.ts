import { describe, expect, test } from 'bun:test'
import {
  POKEMON_LANGUAGES,
  normalizePokemon,
  normalizePokemonCard,
  normalizePokemonLanguage,
  pokemonType,
  type TcgdexBriefCard,
  type TcgdexBriefSet,
  type TcgdexCard,
  type TcgdexPayload,
} from './pokemon'

const payload: TcgdexPayload = {
  cards: [
    {
      id: 'sv01-025',
      localId: '025',
      name: 'Charizard ex',
      image: 'https://assets.tcgdex.net/en/sv/sv01/025',
      rarity: 'Double rare',
      category: 'Pokemon',
      hp: 330,
      types: ['Fire'],
      stage: 'Stage2',
      illustrator: 'PLANETA Mochizuki',
      dexId: [6],
      regulationMark: 'G',
      set: { id: 'sv01', name: 'Scarlet & Violet' },
    },
    {
      id: 'sv01-191',
      localId: '191',
      name: 'Rare Candy',
      image: 'https://assets.tcgdex.net/en/sv/sv01/191',
      rarity: 'Uncommon',
      category: 'Trainer',
      types: null,
      illustrator: 'Ryo Ueda',
      trainerType: 'Item',
      set: { id: 'sv01', name: 'Scarlet & Violet' },
    },
    {
      id: 'sve-004',
      localId: '004',
      name: 'Fire Energy',
      image: 'https://assets.tcgdex.net/en/sv/sve/004',
      category: 'Energy',
      types: ['Fire'],
      set: { id: 'sve', name: 'Energies' },
    },
    {
      id: 'exu-%3F',
      localId: '%3F',
      name: 'Unown',
      image: null,
      category: 'Pokemon',
      types: ['Psychic'],
      set: { id: 'exu', name: 'Unseen Forces Unown Collection' },
    },
  ],
  sets: [
    {
      id: 'sv01',
      name: 'Scarlet & Violet',
      releaseDate: '2023-03-31',
      logo: 'https://assets.tcgdex.net/en/sv/sv01/logo',
      tcgOnline: 'SVI',
      serie: { id: 'sv', name: 'Scarlet & Violet' },
      cardCount: { official: 198, total: 258 },
    },
    { id: 'sve', name: 'Energies', releaseDate: '2023-03-31', logo: null, cardCount: { official: 8, total: 8 } },
    { id: 'exu', name: 'Unseen Forces Unown Collection', releaseDate: '2005-08-22' },
    { id: 'A1', name: 'Genetic Apex', releaseDate: '2024-10-30', serie: { id: 'tcgp' } },
    { id: 'sv03', name: 'Obsidian Flames', releaseDate: '2023-08-11', serie: { id: 'sv' } },
  ],
}

const pocketCard: TcgdexCard = {
  id: 'A1-001',
  localId: '001',
  name: 'Bulbasaur',
  image: 'https://assets.tcgdex.net/en/tcgp/A1/001',
  category: 'Pokemon',
  types: ['Grass'],
  set: { id: 'A1', name: 'Genetic Apex' },
}

const obfCard: TcgdexCard = {
  id: 'sv03-125',
  localId: '125',
  name: 'Charizard ex',
  image: 'https://assets.tcgdex.net/en/sv/sv03/125',
  category: 'Pokemon',
  types: ['Darkness'],
  set: { id: 'sv03', name: 'Obsidian Flames' },
}

describe('pokemonType', () => {
  test('accents the Pokémon label and passes the rest through', () => {
    expect(pokemonType('Pokemon')).toBe('Pokémon')
    expect(pokemonType('Trainer')).toBe('Trainer')
    expect(pokemonType('Energy')).toBe('Energy')
  })
})

describe('normalizePokemonCard', () => {
  test('builds both image URLs from the extension-less base', () => {
    const card = normalizePokemonCard(payload.cards[0]!)
    if (typeof card === 'string') throw new Error(`unexpected skip: ${card}`)
    expect(card.imageSmall).toBe('https://assets.tcgdex.net/en/sv/sv01/025/low.webp')
    expect(card.imageLarge).toBe('https://assets.tcgdex.net/en/sv/sv01/025/high.webp')
    expect(card.type).toBe('Pokémon')
    expect(card.colors).toEqual(['fire'])
    expect(card.subtypes).toEqual(['Stage2'])
    expect(card.number).toBe('025')
    expect(card.extra).toEqual({ hp: 330, dexId: ['6'], regulationMark: 'G' })
    expect(card.cost).toBeUndefined()
  })

  test('trainers carry no identity, energies are identityIgnored', () => {
    const trainer = normalizePokemonCard(payload.cards[1]!)
    if (typeof trainer === 'string') throw new Error('unexpected skip')
    expect(trainer.colors).toEqual([])
    expect(trainer.extra).toEqual({ trainerType: 'Item' })

    const energy = normalizePokemonCard(payload.cards[2]!)
    if (typeof energy === 'string') throw new Error('unexpected skip')
    expect(energy.type).toBe('Energy')
    expect(energy.colors).toEqual(['fire'])
    expect(energy.extra?.identityIgnored).toBe(true)
  })

  test('skips the cards TCGdex has no scan for', () => {
    expect(normalizePokemonCard(payload.cards[3]!)).toBe('no_image')
    expect(normalizePokemonCard({ ...payload.cards[0]!, category: null })).toBe('no_category')
    expect(normalizePokemonCard({ ...payload.cards[0]!, set: null })).toBe('no_set')
  })

  test('takes a fallback image for a card TCGdex has no scan for', () => {
    const card = normalizePokemonCard(payload.cards[3]!, { small: 'https://cdn/s.png', large: 'https://cdn/l.png' })
    if (typeof card === 'string') throw new Error('unexpected skip')
    expect(card.imageSmall).toBe('https://cdn/s.png')
    expect(card.imageLarge).toBe('https://cdn/l.png')
    // TCGdex's own scan wins over a fallback.
    const scanned = normalizePokemonCard(payload.cards[0]!, { small: 'https://cdn/s.png', large: 'https://cdn/l.png' })
    if (typeof scanned === 'string') throw new Error('unexpected skip')
    expect(scanned.imageLarge).toEndWith('/high.webp')
  })

  test('drops energy types the app has no identity id for', () => {
    const card = normalizePokemonCard({ ...payload.cards[0]!, types: ['Fire', 'Unknown'] })
    if (typeof card === 'string') throw new Error('unexpected skip')
    expect(card.colors).toEqual(['fire'])
  })
})

describe('normalizePokemon', () => {
  test('joins release dates from the sets query and counts kept cards', () => {
    const { file, skipped } = normalizePokemon(payload, '2026-09-06T00:00:00.000Z')
    expect(file.gameId).toBe('pokemon')
    expect(file.version).toBe(1)
    expect(file.cards).toHaveLength(3)
    expect(skipped.no_image).toBe(1)
    expect(file.sets.map((set) => set.code)).toEqual(['sv01', 'sve'])
    expect(file.sets[0]).toMatchObject({
      releaseDate: '2023-03-31',
      cardCount: 2,
      aliases: ['SVI'],
      iconUrl: 'https://assets.tcgdex.net/en/sv/sv01/logo.webp',
      series: 'Scarlet & Violet',
    })
    expect(Object.keys(file.sets[1]!)).not.toContain('series')
    // No PTCG Live abbreviation upstream -> no aliases key.
    expect(Object.keys(file.sets[1]!)).not.toContain('aliases')
    // No logo upstream -> no iconUrl key at all.
    expect(Object.keys(file.sets[1]!)).not.toContain('iconUrl')
  })

  test('leaves Pokémon TCG Pocket out and adds PTCG Live set codes', () => {
    const { file, skipped } = normalizePokemon(
      { cards: [...payload.cards, pocketCard, obfCard], sets: payload.sets },
      '2026-09-06T00:00:00.000Z',
    )
    expect(skipped.excluded_series).toBe(1)
    expect(file.cards.map((card) => card.id)).not.toContain('A1-001')
    expect(file.sets.map((set) => set.code)).not.toContain('A1')
    // Scarlet & Violet sets have no `tcgOnline` upstream; the static table fills them in.
    expect(file.sets.find((set) => set.code === 'sv03')?.aliases).toEqual(['OBF'])
  })
})

// ---------------------------------------------------------------------------
// Localized catalogs
// ---------------------------------------------------------------------------

/**
 * The base catalog a sidecar overlays. Built through `normalizePokemon` so
 * the ids and English names the language fixtures are compared against are
 * exactly the ones that ship: sv01-025 Charizard ex, sv01-078 Lucario,
 * sv01-191 Rare Candy, sve-004 Fire Energy.
 */
const lucarioCard: TcgdexCard = {
  id: 'sv01-078',
  localId: '078',
  name: 'Lucario',
  image: 'https://assets.tcgdex.net/en/sv/sv01/078',
  category: 'Pokemon',
  types: ['Fighting'],
  set: { id: 'sv01', name: 'Scarlet & Violet' },
}

const languageBase = normalizePokemon(
  { cards: [...payload.cards, lucarioCard], sets: payload.sets },
  '2026-09-06T00:00:00.000Z',
).file

const frenchCards: TcgdexBriefCard[] = [
  // Localized name and localized art.
  { id: 'sv01-025', localId: '025', name: 'Dracaufeu ex', image: 'https://assets.tcgdex.net/fr/sv/sv01/025' },
  // Same name in both languages, but the scan is still a French file.
  { id: 'sv01-078', localId: '078', name: 'Lucario', image: 'https://assets.tcgdex.net/fr/sv/sv01/078' },
  // No `image` key at all — TCGdex has no French scan, only the name.
  { id: 'sve-004', localId: '004', name: 'Énergie Feu' },
  // Nothing to override: same name, no scan.
  { id: 'sv01-191', localId: '191', name: 'Rare Candy' },
  // The base catalog dropped this one (no English scan).
  { id: 'exu-!', localId: '!', name: 'Zarbi' },
]

const frenchSets: TcgdexBriefSet[] = [
  { id: 'sv01', name: 'Écarlate et Violet' },
  // Identical to the English name -> not worth storing.
  { id: 'sve', name: 'Energies' },
  // Not in the base catalog (TCG Pocket) -> ignored.
  { id: 'A1', name: 'Puissance Génétique' },
]

describe('POKEMON_LANGUAGES', () => {
  test('lists the localized languages only, never the base one', () => {
    expect(POKEMON_LANGUAGES).toEqual(['fr', 'de', 'es', 'it', 'pt'])
    expect(POKEMON_LANGUAGES).not.toContain('en')
  })
})

describe('normalizePokemonLanguage', () => {
  const { file, skipped } = normalizePokemonLanguage(
    'fr',
    frenchCards,
    frenchSets,
    languageBase,
    '2026-09-06T12:00:00.000Z',
    new Set(),
  )

  test('describes itself as a pokemon sidecar for the language', () => {
    expect(file.gameId).toBe('pokemon')
    expect(file.version).toBe(1)
    expect(file.language).toBe('fr')
    expect(file.fetchedAt).toBe('2026-09-06T12:00:00.000Z')
    expect(file.source.name).toBe('TCGdex')
  })

  test('overrides the name and both image URLs of a localized card', () => {
    expect(file.cards['sv01-025']).toEqual({
      name: 'Dracaufeu ex',
      imageSmall: 'https://assets.tcgdex.net/fr/sv/sv01/025/low.webp',
      imageLarge: 'https://assets.tcgdex.net/fr/sv/sv01/025/high.webp',
    })
  })

  test('keeps the localized art when the name reads the same in both languages', () => {
    const lucario = file.cards['sv01-078']
    expect(lucario?.imageLarge).toBe('https://assets.tcgdex.net/fr/sv/sv01/078/high.webp')
    expect(Object.keys(lucario ?? {})).not.toContain('name')
  })

  test('localizes the name alone when the language has no scan', () => {
    expect(file.cards['sve-004']).toEqual({ name: 'Énergie Feu' })
  })

  test('keeps a card that overrides nothing as an empty entry: it is printed in the language', () => {
    expect(file.cards['sv01-191']).toEqual({})
  })

  test('drops ids the base catalog has not got', () => {
    expect(Object.keys(file.cards)).not.toContain('exu-!')
    expect(skipped.not_in_catalog).toBe(1)
  })

  test('adds the cards of a set released in the language that TCGdex does not list', () => {
    const { file: withSets, fromSets } = normalizePokemonLanguage(
      'fr',
      frenchCards.filter((card) => card.id !== 'sv01-078'),
      frenchSets,
      languageBase,
      '2026-09-06T12:00:00.000Z',
      new Set(['sv01']),
    )
    expect(withSets.cards['sv01-078']).toEqual({})
    expect(withSets.cards['sv01-025']?.name).toBe('Dracaufeu ex')
    expect(fromSets).toBe(1)
  })

  test('carries the localized set names the base catalog knows a code for', () => {
    expect(file.sets).toEqual({ sv01: 'Écarlate et Violet' })
  })

  test('omits the sets map entirely when no set name is localized', () => {
    const { file: bare } = normalizePokemonLanguage('fr', frenchCards, [], languageBase, '2026-09-06T12:00:00.000Z', new Set())
    expect(Object.keys(bare)).not.toContain('sets')
  })
})
