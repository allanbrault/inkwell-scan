import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { compact, writeCatalog } from './fetch'
import { parseCatalogFile } from './load'
import { catalogFilePath } from './paths'
import type { GameCatalogFile, OverlayCard } from './types'

const previousRoot = process.env.GAME_CATALOG_DATA_DIR
const root = await mkdtemp(path.join(tmpdir(), 'game-catalogs-'))
process.env.GAME_CATALOG_DATA_DIR = root

afterAll(async () => {
  if (previousRoot === undefined) delete process.env.GAME_CATALOG_DATA_DIR
  else process.env.GAME_CATALOG_DATA_DIR = previousRoot
  await rm(root, { recursive: true, force: true })
})

function card(overrides: Partial<OverlayCard>): OverlayCard {
  return {
    id: 'a',
    name: 'A card',
    setCode: 'OGN',
    setName: 'Origins',
    number: '1',
    type: 'Unit',
    colors: [],
    imageSmall: 'https://cdn.test/a-s.webp',
    imageLarge: 'https://cdn.test/a.webp',
    ...overrides,
  }
}

describe('compact', () => {
  test('drops undefined values and keeps null / false / 0', () => {
    const input: Record<string, unknown> = { a: 1, b: undefined, c: null, d: false, e: 0 }
    expect(compact(input)).toEqual({ a: 1, c: null, d: false, e: 0 })
  })
})

describe('writeCatalog', () => {
  const base: GameCatalogFile = {
    gameId: 'riftbound',
    version: 1,
    fetchedAt: '2026-09-06T00:00:00.000Z',
    source: { name: 'Test', url: 'https://example.test' },
    sets: [{ code: 'OGN', name: 'Origins', releaseDate: '2025-10-31', cardCount: 1 }],
    cards: [],
  }

  test('drops invalid and duplicate cards, then writes a loadable file', async () => {
    const result = await writeCatalog({
      ...base,
      cards: [
        card({ id: 'a' }),
        card({ id: 'a', name: 'Duplicate id' }),
        card({ id: 'b', imageLarge: '' }),
        card({ id: 'c', type: '' }),
        card({ id: 'd', name: 'Second good card' }),
      ],
    })

    expect(result.cards).toBe(2)
    expect(result.duplicates).toBe(1)
    expect(result.invalid).toBe(2)
    expect(result.path).toBe(catalogFilePath('riftbound'))

    const parsed = parseCatalogFile(await Bun.file(result.path).text(), 'riftbound')
    expect(parsed.cards.map((entry) => entry.id)).toEqual(['a', 'd'])
    expect(parsed.sets).toHaveLength(1)
  })

  test('refuses to write an empty catalog', async () => {
    await expect(writeCatalog({ ...base, cards: [card({ id: 'x', name: '' })] })).rejects.toThrow(/empty catalog/)
  })
})
