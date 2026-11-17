/**
 * Fixtures here are transcribed from the sample cards Bandai has actually
 * published (naruto-cardgame.com/images/welcome/...), not invented — so when
 * the real card list appears, the network half can be written against a
 * normalizer that already agrees with the printed cards.
 */
import { describe, expect, test } from 'bun:test'
import { SourcePendingError } from '../fetch'
import {
  NARUTO_CARD_LIST_URL,
  NARUTO_DEFAULT_LIFE,
  fetchNaruto,
  narutoLife,
  narutoNumber,
  narutoSetCode,
  normalizeNaruto,
  normalizeNarutoCard,
  normalizeNarutoSets,
  type NarutoCard,
} from './naruto'

const ART = 'https://www.naruto-cardgame.com/images/welcome/card/en'

/** N-001 Naruto Uzumaki — a Leader, DMG 1 / POW 3 / LIFE 15. */
const leader: NarutoCard = {
  id: 'N-001',
  name: 'Naruto Uzumaki',
  type: 'Leader',
  traits: ['Wind', 'Jinchuriki', 'Hidden Leaf Village', 'Team 7'],
  damage: 1,
  power: 3,
  life: 15,
  effect:
    '[Activate: Main] Flip 1 of your CHAKRA face-down and choose 1 Character: The chosen card gets +3 power during this turn.',
  imageUrl: `${ART}/card01.webp`,
}

/** N-089 Shikamaru Nara — a Character, DMG 1 / POW 6 / HP 4. */
const character: NarutoCard = {
  id: 'N-089',
  name: 'Shikamaru Nara',
  type: 'Character',
  traits: ['Special', 'Hidden Leaf Village', 'Team 10'],
  damage: 1,
  power: 6,
  hp: 4,
  cost: 1,
  effect:
    "[SUPPORT] Shadow Possession Jutsu — CHAKRA 1 — During Your Opponent's Attack: Summon this card and interrupt that attack.",
  artist: 'Yasuhiko Kamezuka',
  imageUrl: `${ART}/card03.webp`,
}

/** N-005 Gamabunta — an EX Character, DMG 2 / POW 10 / HP 8. */
const exCharacter: NarutoCard = {
  id: 'N-005',
  name: 'Gamabunta',
  type: 'EX Character',
  traits: ['Water', 'Toad', 'Mount Myoboku'],
  damage: 2,
  power: 10,
  hp: 8,
  effect: 'Cannot be summoned normally. [Summon Requirement] ...',
  imageUrl: `${ART}/card05.webp`,
}

/** C-001 and S-001 sit outside the 50-card deck and carry no colour. */
const chakra: NarutoCard = {
  id: 'C-001',
  name: 'Chakra Card',
  type: 'Chakra',
  effect: 'When using Chakra, turn this card face-down.',
  imageUrl: `${ART}/card11.webp`,
}

const summon: NarutoCard = {
  id: 'S-001',
  name: 'Summon Card',
  type: 'Summon',
  effect: 'You may rest this card to summon a Character card.',
  imageUrl: `${ART}/card12.webp`,
}

describe('id parsing', () => {
  test('reads the type letter as the set code until a real set prefix ships', () => {
    expect(narutoSetCode('N-001')).toBe('N')
    expect(narutoSetCode('C-001')).toBe('C')
    expect(narutoNumber('N-001')).toBe('001')
  })

  test('handles the set-prefixed ids Bandai uses on every other game', () => {
    expect(narutoSetCode('NR01-001')).toBe('NR01')
    expect(narutoNumber('NR01-001')).toBe('001')
  })

  test('an explicit set code from the card list wins', () => {
    expect(narutoSetCode('N-001', 'nr01')).toBe('NR01')
  })
})

describe('narutoLife', () => {
  test('takes the printed LIFE box', () => {
    expect(narutoLife(leader)).toBe(15)
    expect(narutoLife({ ...leader, life: 12 })).toBe(12)
  })

  test('falls back to the value both spoiled Leaders print', () => {
    expect(narutoLife({ ...leader, life: null })).toBe(NARUTO_DEFAULT_LIFE)
  })

  test('a non-Leader has no life at all', () => {
    expect(narutoLife(character)).toBeNull()
    expect(narutoLife(chakra)).toBeNull()
  })
})

describe('normalizeNarutoCard', () => {
  test("a Leader's box is Life, never a cost", () => {
    const card = normalizeNarutoCard(leader)
    if (typeof card === 'string') throw new Error(card)
    expect(card).toMatchObject({
      id: 'N-001',
      name: 'Naruto Uzumaki',
      setCode: 'N',
      number: '001',
      type: 'Leader',
      cost: null,
      subtypes: ['Wind', 'Jinchuriki', 'Hidden Leaf Village', 'Team 7'],
    })
    expect(card.extra).toMatchObject({ damage: 1, power: 3, life: 15 })
  })

  test('a Character keeps DMG / POW / HP and its cost', () => {
    const card = normalizeNarutoCard(character)
    if (typeof card === 'string') throw new Error(card)
    expect(card.cost).toBe(1)
    expect(card.extra).toMatchObject({ damage: 1, power: 6, hp: 4 })
    expect(card.extra?.life).toBeUndefined()
    expect(card.artist).toBe('Yasuhiko Kamezuka')
  })

  test('an EX Character is its own type, not a Character', () => {
    const card = normalizeNarutoCard(exCharacter)
    if (typeof card === 'string') throw new Error(card)
    expect(card.type).toBe('EX Character')
    expect(card.extra?.hp).toBe(8)
  })

  test('Chakra and Summon cards can never be a deck identity', () => {
    for (const raw of [chakra, summon]) {
      const card = normalizeNarutoCard(raw)
      if (typeof card === 'string') throw new Error(card)
      expect(card.extra?.identityIgnored).toBe(true)
      expect(card.colors).toEqual([])
    }
  })

  test('colours stay empty until Bandai names them', () => {
    const card = normalizeNarutoCard(leader)
    if (typeof card === 'string') throw new Error(card)
    expect(card.colors).toEqual([])
  })

  test('a colour the card list eventually publishes is carried through lowercased', () => {
    const card = normalizeNarutoCard({ ...leader, colors: ['Red'] })
    if (typeof card === 'string') throw new Error(card)
    expect(card.colors).toEqual(['red'])
  })

  test('rejects a row with no id, name or art', () => {
    expect(normalizeNarutoCard({ ...leader, id: '' })).toBe('no_id')
    expect(normalizeNarutoCard({ ...leader, name: ' ' })).toBe('no_name')
    expect(normalizeNarutoCard({ ...leader, imageUrl: null })).toBe('no_image')
  })
})

describe('normalizeNarutoSets', () => {
  test('counts the cards behind each set code', () => {
    const cards = [leader, character, chakra]
      .map((card) => normalizeNarutoCard(card))
      .filter((card): card is Exclude<typeof card, string> => typeof card !== 'string')
    expect(normalizeNarutoSets(cards)).toEqual([
      { code: 'C', name: 'C', cardCount: 1 },
      { code: 'N', name: 'N', cardCount: 2 },
    ])
  })
})

describe('normalizeNaruto', () => {
  test('builds a catalog file from the spoiled cards', () => {
    const { file, skipped } = normalizeNaruto([leader, character, exCharacter, chakra, summon])
    expect(file.gameId).toBe('naruto')
    expect(file.cards).toHaveLength(5)
    expect(file.sets.map((set) => set.code)).toEqual(['C', 'N', 'S'])
    expect(skipped).toEqual({ no_id: 0, no_name: 0, no_image: 0 })
  })
})

describe('fetchNaruto', () => {
  test('reports the upstream as pending rather than inventing a catalog', async () => {
    // No network: whichever way the check goes, the answer is the same class
    // of error, so `catalogs fetch all` skips the game instead of failing.
    const error = await fetchNaruto().then(
      () => null,
      (thrown: unknown) => thrown,
    )
    expect(error).toBeInstanceOf(SourcePendingError)
    expect((error as SourcePendingError).gameId).toBe('naruto')
    expect((error as SourcePendingError).waitingFor).toContain(NARUTO_CARD_LIST_URL)
  })
})
