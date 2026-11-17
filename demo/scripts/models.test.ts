import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fetchModels, isInstalled, loadManifest, selectModels, sha256, type ModelManifest, type ReleasedModel } from './models'

const work = mkdtempSync(join(tmpdir(), 'models-test-'))
afterAll(() => rmSync(work, { recursive: true, force: true }))

const enc = (s: string) => new TextEncoder().encode(s)

/** A model whose archive is written into `from`, with the manifest entry that describes it. */
async function fixture(from: string, id: string, kind: ReleasedModel['kind'], files: Record<string, string>, extra: Record<string, string> = {}) {
  const entries = Object.fromEntries(Object.entries({ ...files, ...extra }).map(([p, s]) => [`${id}/${p}`, s]))
  const archive = await new Bun.Archive(entries, { compress: 'gzip' }).bytes()
  writeFileSync(join(from, `${id}.tar.gz`), archive)
  const model: ReleasedModel = {
    id, kind, licence: kind === 'detector' ? 'AGPL-3.0-only' : 'Apache-2.0', release: 'models-test', asset: `${id}.tar.gz`,
    sha256: sha256(archive), size: archive.byteLength, dir: id,
    files: Object.entries(files).map(([path, s]) => ({ path, size: enc(s).byteLength, sha256: sha256(enc(s)) })),
  }
  return model
}

describe('models', () => {
  test('the committed manifest lists the detector and a model for every game recipe', () => {
    const manifest = loadManifest()
    expect(manifest.models.some((m) => m.kind === 'detector')).toBe(true)
    for (const [game, recipe] of Object.entries(manifest.banks)) {
      const model = manifest.models.find((m) => m.id === recipe.model)
      expect(model?.kind).toBe('recognizer')
      expect(model?.games).toContain(game)
    }
    for (const m of manifest.models) {
      expect(m.sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(m.files.map((f) => f.path)).toContain('model.tflite')
    }
  })

  test('selects by id or game, adds the detector, and defaults to everything', () => {
    const manifest = loadManifest()
    const rift = manifest.banks.riftbound!.model
    expect(selectModels(manifest, ['riftbound'], false).map((m) => m.id)).toEqual([rift])
    expect(selectModels(manifest, ['riftbound'], true).map((m) => m.kind).sort()).toEqual(['detector', 'recognizer'])
    expect(selectModels(manifest, [], true).every((m) => m.kind === 'detector')).toBe(true)
    expect(selectModels(manifest, [], false)).toHaveLength(manifest.models.length)
    expect(() => selectModels(manifest, ['no-such-game'], false)).toThrow('not a released model or game')
  })

  test('installs from a folder, verifies, then skips what is already there', async () => {
    const from = mkdtempSync(join(work, 'from-'))
    const dest = join(work, 'dest-a')
    const det = await fixture(from, 'det-1', 'detector', { 'model.tflite': 'detector weights', LICENSE: 'agpl' })
    const rec = await fixture(from, 'recog-x-0123abcd', 'recognizer', { 'model.tflite': 'recognizer weights', 'weights.pt': 'pt' })
    const manifest: ModelManifest = { repository: 'https://example.invalid/repo', models: [det, { ...rec, games: ['x'] }], banks: {} }
    const logs: string[] = []
    const first = await fetchModels(manifest, { dest, from, log: (l) => logs.push(l) })
    expect(first.installed).toEqual(['det-1', 'recog-x-0123abcd'])
    expect(readFileSync(join(dest, 'recog-x-0123abcd/weights.pt'), 'utf8')).toBe('pt')
    expect(isInstalled(det, dest)).toBe(true)
    const again = await fetchModels(manifest, { dest, from, log: () => {} })
    expect(again.skipped).toEqual(['det-1', 'recog-x-0123abcd'])
    writeFileSync(join(dest, 'det-1/model.tflite'), 'truncated')
    expect(isInstalled(det, dest)).toBe(false)
    const repaired = await fetchModels(manifest, { dest, from, log: () => {} })
    expect(repaired.installed).toEqual(['det-1'])
  })

  test('refuses an archive that differs from the manifest', async () => {
    const from = mkdtempSync(join(work, 'from-'))
    const det = await fixture(from, 'det-2', 'detector', { 'model.tflite': 'a' })
    writeFileSync(join(from, 'det-2.tar.gz'), 'not the archive')
    const manifest: ModelManifest = { repository: 'https://example.invalid/repo', models: [det], banks: {} }
    expect(fetchModels(manifest, { dest: join(work, 'dest-b'), from, log: () => {} })).rejects.toThrow('not the released archive')
  })

  test('refuses an entry the manifest does not list', async () => {
    const from = mkdtempSync(join(work, 'from-'))
    const det = await fixture(from, 'det-3', 'detector', { 'model.tflite': 'a' }, { '../escape.txt': 'x' })
    const manifest: ModelManifest = { repository: 'https://example.invalid/repo', models: [det], banks: {} }
    expect(fetchModels(manifest, { dest: join(work, 'dest-c'), from, log: () => {} })).rejects.toThrow('unexpected entry')
  })
})
