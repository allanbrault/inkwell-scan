import { describe, expect, test } from 'bun:test'
import {
  championNamesFrom,
  decodeEntities,
  htmlToText,
  normalizeRiftbound,
  normalizeRiftboundCard,
  normalizeRiftboundLanguage,
  normalizeRiftseer,
  normalizeRiftseerCard,
  parseRiftboundCardNo,
  riftboundImageUrl,
  riftboundJoinKey,
  riftboundNumber,
  type PlayLolTcgCard,
  type RiftseerCard,
  type RiotCard,
  type RiotSet,
} from './riftbound'

const IMAGE = 'https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/abc-744x1039.png?accountingTag=RB'

const unit: RiotCard = {
  id: 'ogn-056-298',
  collectorNumber: 56,
  name: 'Adaptatron',
  publicCode: 'OGN-056/298',
  set: { value: { id: 'OGN', label: 'Origins' } },
  cardType: { type: [{ id: 'unit', label: 'Unit' }], superType: [{ id: 'champion', label: 'Champion' }] },
  rarity: { value: { id: 'uncommon', label: 'Uncommon' } },
  domain: { values: [{ id: 'calm', label: 'Calm', icon: { colors: { primary: '#152311', secondary: '#E0FFD6' } } }] },
  cardImage: { url: IMAGE, dimensions: { width: 744, height: 1039 } },
  orientation: 'portrait',
  illustrator: { values: [{ label: 'Kudos Productions' }] },
  energy: { value: { id: 2 } },
  might: { value: { id: 3 } },
  power: { value: { id: 1 } },
  tags: { tags: ['Jayce'] },
  text: { richText: { type: 'html', body: '<p>Deal 1 damage.<br />Draw a card &amp; recycle it.</p>' } },
}

const battlefield: RiotCard = {
  id: 'unl-205-219',
  collectorNumber: 205,
  name: 'Abandoned Hall',
  publicCode: 'UNL-205/219',
  set: { value: { id: 'UNL', label: 'Unleashed' } },
  cardType: { type: [{ id: 'battlefield', label: 'Battlefield' }] },
  // Battlefields are printed landscape and Riot's feed says so in dimensions.
  domain: { values: [{ id: 'colorless', label: 'Colorless' }] },
  cardImage: { url: IMAGE.replace('744x1039', '1039x744'), dimensions: { width: 1039, height: 744 } },
}

const variant: RiotCard = {
  id: 'ven-135a-166',
  collectorNumber: 135,
  name: 'Kennen, Keeper of Balance',
  publicCode: 'VEN-135a/166',
  set: { value: { id: 'VEN', label: 'Vendetta' } },
  cardType: { type: [{ id: 'unit', label: 'Unit' }] },
  cardImage: { url: IMAGE },
}

/** The gallery names a Legend by its title and keeps the champion in the tags. */
const legend: RiotCard = {
  id: 'ven-155-166',
  collectorNumber: 155,
  name: 'Heart of the Tempest',
  publicCode: 'VEN-155/166',
  set: { value: { id: 'VEN', label: 'Vendetta' } },
  cardType: { type: [{ id: 'legend', label: 'Legend' }] },
  // species first, champion last — the order Riot's feed uses
  tags: { tags: ['Yordle', 'Kennen'] },
  domain: { values: [{ id: 'order', label: 'Order' }, { id: 'chaos', label: 'Chaos' }] },
  cardImage: { url: IMAGE },
}

/** Two gallery entries carry only a supertype (they are tokens). */
const typeless: RiotCard = {
  id: 'unl-t04',
  collectorNumber: 4,
  name: 'Buff',
  publicCode: 'UNL-T04',
  set: { value: { id: 'UNL', label: 'Unleashed' } },
  cardType: { type: [], superType: [{ id: 'token', label: 'Token' }] },
  cardImage: { url: IMAGE },
}

const rawSets: RiotSet[] = [
  { id: 'OGN', name: 'Origins', collectorNumberMax: 298 },
  { id: 'UNL', name: 'Unleashed', collectorNumberMax: 219 },
  { id: 'VEN', name: 'Vendetta', collectorNumberMax: 166 },
]

describe('legend names', () => {
  test('a Legend is named by its champion with the printed title as subtitle', () => {
    const card = normalizeRiftboundCard(legend, { transformImages: false })
    if (typeof card === 'string') throw new Error(`unexpected skip: ${card}`)
    expect(card.name).toBe('Kennen')
    expect(card.subtitle).toBe('Heart of the Tempest')
    expect(card.type).toBe('Legend')
    expect(card.colors).toEqual(['order', 'chaos'])
    expect(card.subtypes).toEqual(['Yordle', 'Kennen'])
  })

  test('the champion tag is the one a "Champion, Title" unit names, whatever its position', () => {
    const champions = championNamesFrom(['Kennen, Keeper of Balance', 'Adaptatron', 'Rhasa the Sunderer'])
    expect([...champions]).toEqual(['Kennen'])
    const swapped: RiotCard = { ...legend, tags: { tags: ['Kennen', 'Yordle'] } }
    const card = normalizeRiftboundCard(swapped, { transformImages: false, championNames: champions })
    if (typeof card === 'string') throw new Error(`unexpected skip: ${card}`)
    expect(card.name).toBe('Kennen')
    // The file-level normalizer derives the champion set from the other cards itself.
    const { file } = normalizeRiftbound([swapped, variant], rawSets, '2026-09-06T00:00:00.000Z', { transformImages: false })
    expect(file.cards.find((c) => c.id === 'ven-155-166')?.name).toBe('Kennen')
  })

  test('a Riftseer "Champion - Title" legend splits the same way', () => {
    const card = normalizeRiftseerCard({
      id: 'x',
      name: 'Kennen - Heart of the Tempest',
      collector_number: '155',
      set: { set_code: 'VEN', set_name: 'Vendetta' },
      classification: { type: 'Legend', domains: ['Order', 'Chaos'] },
      media: { media_urls: { large: IMAGE } },
    })
    if (typeof card === 'string') throw new Error(`unexpected skip: ${card}`)
    expect(card.name).toBe('Kennen')
    expect(card.subtitle).toBe('Heart of the Tempest')
  })
})

describe('html helpers', () => {
  test('decodes named and numeric entities', () => {
    expect(decodeEntities('a &amp; b &#39;c&#39; &#x2014; d &unknownentity;')).toBe("a & b 'c' — d &unknownentity;")
  })

  test('turns rich text into plain text with newlines', () => {
    expect(htmlToText('<p>One.<br />Two.</p><p>Three &amp; four.</p>')).toBe('One.\nTwo.\nThree & four.')
  })
})

describe('riftboundNumber', () => {
  test('takes the printed number so variants do not collide', () => {
    expect(riftboundNumber('VEN-135a/166', 'VEN', 135)).toBe('135a')
    expect(riftboundNumber('OGN-056/298', 'OGN', 56)).toBe('056')
    expect(riftboundNumber('UNL-T04', 'UNL', 4)).toBe('T04')
    expect(riftboundNumber('SFD-227*/221', 'SFD', 227)).toBe('227*')
    expect(riftboundNumber(undefined, 'OGN', 56)).toBe('56')
  })
})

describe('riftboundImageUrl', () => {
  test('replaces the query with a Sanity webp transform', () => {
    expect(riftboundImageUrl(IMAGE, 744, 85)).toBe(
      'https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/abc-744x1039.png?w=744&fm=webp&q=85',
    )
    expect(riftboundImageUrl(IMAGE, 320, 80)).toContain('?w=320&fm=webp&q=80')
  })
})

describe('normalizeRiftboundCard', () => {
  test('maps a unit, its domain and its rich text', () => {
    const card = normalizeRiftboundCard(unit)
    if (typeof card === 'string') throw new Error(`unexpected skip: ${card}`)
    expect(card.id).toBe('ogn-056-298')
    expect(card.setCode).toBe('OGN')
    expect(card.number).toBe('056')
    expect(card.type).toBe('Unit')
    expect(card.rarity).toBe('Uncommon')
    expect(card.colors).toEqual(['calm'])
    expect(card.cost).toBe(2)
    expect(card.subtypes).toEqual(['Champion', 'Jayce'])
    expect(card.artist).toBe('Kudos Productions')
    expect(card.text).toBe('Deal 1 damage.\nDraw a card & recycle it.')
    expect(card.imageLarge).toContain('?w=744&fm=webp&q=85')
    expect(card.imageSmall).toContain('?w=320&fm=webp&q=80')
    expect(card.extra).toMatchObject({ publicCode: 'OGN-056/298', might: 3, power: 1, orientation: 'portrait', domainHex: '#152311' })
    expect(card.extra?.identityIgnored).toBeUndefined()
  })

  test('battlefields are landscape, colorless and identityIgnored', () => {
    const card = normalizeRiftboundCard(battlefield)
    if (typeof card === 'string') throw new Error('unexpected skip')
    expect(card.type).toBe('Battlefield')
    // 'colorless' is not one of the six domains, so it is not an identity.
    expect(card.colors).toEqual([])
    expect(card.extra?.orientation).toBe('landscape')
    expect(card.extra?.identityIgnored).toBe(true)
  })

  test('falls back to the supertype when the gallery entry has no card type', () => {
    const card = normalizeRiftboundCard(typeless)
    if (typeof card === 'string') throw new Error('unexpected skip')
    expect(card.type).toBe('Token')
    expect(card.number).toBe('T04')
  })

  test('keeps the raw PNG when the CDN transform is unavailable', () => {
    const card = normalizeRiftboundCard(unit, { transformImages: false })
    if (typeof card === 'string') throw new Error('unexpected skip')
    expect(card.imageLarge).toBe(IMAGE)
    expect(card.imageSmall).toBe(IMAGE)
  })

  test('skips entries with no image or no set', () => {
    expect(normalizeRiftboundCard({ ...unit, cardImage: undefined })).toBe('no_image')
    expect(normalizeRiftboundCard({ ...unit, set: undefined })).toBe('no_set')
    expect(normalizeRiftboundCard({ ...unit, cardType: { type: [] } })).toBe('no_type')
  })
})

describe('normalizeRiftbound', () => {
  test('fills release dates the Riot sets feed does not carry', () => {
    const { file } = normalizeRiftbound([unit, battlefield, variant, typeless], rawSets, '2026-09-06T00:00:00.000Z')
    expect(file.gameId).toBe('riftbound')
    expect(file.source.name).toContain('Riot')
    expect(file.cards).toHaveLength(4)
    expect(file.sets.map((set) => set.code)).toEqual(['VEN', 'UNL', 'OGN'])
    expect(file.sets[0]).toMatchObject({ name: 'Vendetta', releaseDate: '2026-07-31', cardCount: 1 })
    expect(file.sets[2]).toMatchObject({ releaseDate: '2025-10-31' })
  })
})

describe('normalizeRiftseer (fallback source)', () => {
  const seer: RiftseerCard = {
    id: '69bc5bd8d308c64675ca8816',
    name: 'Annie - Fiery',
    collector_number: '1',
    external_ids: { riftbound_id: 'ogs-001-024' },
    set: { set_code: 'OGS', set_name: 'Origins: Proving Grounds', published_on: '2025-10-31' },
    attributes: { energy: 5, might: 4, power: 1 },
    classification: { type: 'Unit', supertype: 'Champion', rarity: 'Epic', tags: ['Annie', 'Noxus'], domains: ['Fury'] },
    text: { plain: 'Your spells and abilities deal 1 Bonus Damage.' },
    artist: 'Polar Engine Studio',
    media: {
      orientation: 'portrait',
      media_urls: {
        small: 'https://img.riftseer.com/cards/69bc/small.webp',
        normal: 'https://img.riftseer.com/cards/69bc/normal.webp',
        large: 'https://img.riftseer.com/cards/69bc/large.webp',
      },
    },
  }

  test("keeps Riot's card id so the two upstreams agree", () => {
    const card = normalizeRiftseerCard(seer)
    if (typeof card === 'string') throw new Error('unexpected skip')
    expect(card.id).toBe('ogs-001-024')
    expect(card.colors).toEqual(['fury'])
    expect(card.cost).toBe(5)
    expect(card.type).toBe('Unit')
    expect(card.subtypes).toEqual(['Champion', 'Annie', 'Noxus'])
    expect(card.imageLarge).toBe('https://img.riftseer.com/cards/69bc/large.webp')
  })

  test('builds the same file shape from the riftseer sets endpoint', () => {
    const { file } = normalizeRiftseer(
      [seer],
      [{ setCode: 'OGS', setName: 'Origins: Proving Grounds', cardCount: 24, publishedOn: '2025-10-31' }],
      '2026-09-06T00:00:00.000Z',
    )
    expect(file.gameId).toBe('riftbound')
    expect(file.version).toBe(1)
    expect(file.source.name).toBe('Riftseer')
    expect(file.sets).toEqual([
      { code: 'OGS', name: 'Origins: Proving Grounds', releaseDate: '2025-10-31', cardCount: 1 },
    ])
  })
})

describe('parseRiftboundCardNo', () => {
  test('accepts both separators the Chinese source mixes', () => {
    // '·' is U+00B7 (OGN/OGS/SFD/VEN) and '-' is ASCII (UNL).
    expect(parseRiftboundCardNo('OGN·001/298')).toEqual({ setCode: 'OGN', number: '001' })
    expect(parseRiftboundCardNo('UNL-001/219')).toEqual({ setCode: 'UNL', number: '001' })
    // Two UNL tokens use the dot anyway, so neither separator implies a set.
    expect(parseRiftboundCardNo('UNL·T01')).toEqual({ setCode: 'UNL', number: 'T01' })
  })

  test('keeps the star and the variant letter, drops the set total', () => {
    expect(parseRiftboundCardNo('SFD·223*/221')).toEqual({ setCode: 'SFD', number: '223*' })
    expect(parseRiftboundCardNo('UNL-226*/219')).toEqual({ setCode: 'UNL', number: '226*' })
    expect(parseRiftboundCardNo('SFD·020a/221')).toEqual({ setCode: 'SFD', number: '020a' })
    expect(parseRiftboundCardNo('VEN·189*')).toEqual({ setCode: 'VEN', number: '189*' })
  })

  test('handles the bare and rune forms VEN prints without a total', () => {
    expect(parseRiftboundCardNo('VEN·001')).toEqual({ setCode: 'VEN', number: '001' })
    expect(parseRiftboundCardNo('UNL-R01a')).toEqual({ setCode: 'UNL', number: 'R01a' })
    expect(parseRiftboundCardNo('VEN·R01')).toEqual({ setCode: 'VEN', number: 'R01' })
    expect(parseRiftboundCardNo('VEN·019a')).toEqual({ setCode: 'VEN', number: '019a' })
  })

  test('drops the treatment suffix printed after the set total', () => {
    expect(parseRiftboundCardNo('SFD·082b/221·P')).toEqual({ setCode: 'SFD', number: '082b' })
    expect(parseRiftboundCardNo('SGN·003/003·P·SC')).toEqual({ setCode: 'SGN', number: '003' })
  })

  test('returns null rather than guessing at an unknown shape', () => {
    expect(parseRiftboundCardNo(undefined)).toBeNull()
    expect(parseRiftboundCardNo('')).toBeNull()
    expect(parseRiftboundCardNo('OGN001')).toBeNull()
  })
})

describe('riftboundJoinKey', () => {
  test('compares set and number on the same footing, whatever the padding', () => {
    expect(riftboundJoinKey('ogn', '056')).toBe(riftboundJoinKey('OGN', '56'))
    expect(riftboundJoinKey('SFD', '020a')).toBe(riftboundJoinKey('sfd', '20A'))
    // Different cards must stay different keys.
    expect(riftboundJoinKey('SFD', '227')).not.toBe(riftboundJoinKey('SFD', '227*'))
    expect(riftboundJoinKey('OGN', '056')).not.toBe(riftboundJoinKey('UNL', '056'))
  })
})

describe('normalizeRiftboundLanguage (zhs sidecar)', () => {
  /** The base catalog the sidecar overlays: a unit, a Legend and a token. */
  const { file: baseFile } = normalizeRiftbound(
    [unit, legend, typeless],
    rawSets,
    '2026-09-06T00:00:00.000Z',
    { transformImages: false },
  )

  const CN_IMAGE = 'https://cdn.playloltcg.com/lol/card/20250731/bd5a53.png'

  /** OGN·056 joins the `unit` fixture above (OGN-056/298). */
  const cnUnit: PlayLolTcgCard = {
    id: 31205,
    cardNo: 'OGN·056/298',
    cardName: '灼焰飞龙',
    subTitle: '',
    hero: '',
    cardCategoryList: ['unit'],
    frontImage: CN_IMAGE,
  }

  /** VEN·155 joins the `legend` fixture; the champion is in `hero`, not `cardName`. */
  const cnLegend: PlayLolTcgCard = {
    cardNo: 'VEN·155',
    cardName: '风暴之心',
    subTitle: '',
    hero: '凯南',
    cardCategoryList: ['legendary'],
    frontImage: CN_IMAGE,
  }

  /** A CN-exclusive set code; there is no base card to overlay. */
  const cnExclusive: PlayLolTcgCard = {
    cardNo: 'ARC-001/006',
    cardName: '双城之战',
    cardCategoryList: ['unit'],
    frontImage: CN_IMAGE,
  }

  test('joins on the printed (set, number) and overlays the base card id', () => {
    const { file } = normalizeRiftboundLanguage('zhs', [cnUnit], baseFile, '2026-09-06T00:00:00.000Z')
    expect(file.gameId).toBe('riftbound')
    expect(file.version).toBe(1)
    expect(file.language).toBe('zhs')
    expect(file.source.url).toBe('https://playloltcg.com')
    // Keyed by OUR card id, not by anything the Chinese source knows.
    expect(Object.keys(file.cards)).toEqual(['ogn-056-298'])
    expect(file.cards['ogn-056-298']?.name).toBe('灼焰飞龙')
  })

  test('sets both image fields from the single frontImage URL', () => {
    const { file } = normalizeRiftboundLanguage('zhs', [cnUnit], baseFile)
    const translation = file.cards['ogn-056-298']
    expect(translation?.imageSmall).toBe(CN_IMAGE)
    expect(translation?.imageLarge).toBe(CN_IMAGE)
  })

  test('omits the subtitle when the source leaves it empty', () => {
    const { file } = normalizeRiftboundLanguage('zhs', [cnUnit], baseFile)
    expect(file.cards['ogn-056-298']).not.toHaveProperty('subtitle')
  })

  test('carries a non-empty subtitle through', () => {
    const { file } = normalizeRiftboundLanguage('zhs', [{ ...cnUnit, subTitle: '巨龙' }], baseFile)
    expect(file.cards['ogn-056-298']?.subtitle).toBe('巨龙')
  })

  test('splits a Legend the way the English half does: champion, then title', () => {
    const { file } = normalizeRiftboundLanguage('zhs', [cnLegend], baseFile)
    // The base card is name 'Kennen' / subtitle 'Heart of the Tempest'.
    expect(file.cards['ven-155-166']).toMatchObject({ name: '凯南', subtitle: '风暴之心' })
  })

  test("a Legend's extra line joins the title the way the gallery prints it", () => {
    const starter: PlayLolTcgCard = { ...cnLegend, subTitle: '入门' }
    const { file } = normalizeRiftboundLanguage('zhs', [starter], baseFile)
    expect(file.cards['ven-155-166']?.subtitle).toBe('风暴之心 - 入门')
  })

  test('skips CN-exclusive cards instead of inventing base cards', () => {
    const { file, skipped } = normalizeRiftboundLanguage('zhs', [cnUnit, cnExclusive], baseFile)
    expect(Object.keys(file.cards)).toEqual(['ogn-056-298'])
    expect(skipped.not_in_catalog).toBe(1)
    expect(skipped.unparsed_number).toBe(0)
  })

  test('counts a row whose cardNo it cannot parse', () => {
    const { file, skipped } = normalizeRiftboundLanguage('zhs', [{ ...cnUnit, cardNo: 'nonsense' }], baseFile)
    expect(skipped.unparsed_number).toBe(1)
    expect(Object.keys(file.cards)).toHaveLength(0)
  })

  test('the base catalog pads its numbers and the join still lands', () => {
    // 'OGN·56' would be the same card as the base file's '056'.
    const { file } = normalizeRiftboundLanguage('zhs', [{ ...cnUnit, cardNo: 'OGN·56' }], baseFile)
    expect(file.cards['ogn-056-298']?.name).toBe('灼焰飞龙')
  })

  test('emits no localized set names', () => {
    // getProductList returns products, not sets — see the normalizer's comment.
    const { file } = normalizeRiftboundLanguage('zhs', [cnUnit], baseFile)
    expect(file.sets).toBeUndefined()
  })
})
