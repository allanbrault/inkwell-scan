import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { generateDiff } from './diffGenerator';

// Minimal factories matching the shapes diffGenerator reads from disk.

function makeCard(id: string, overrides: Record<string, any> = {}) {
  return {
    id,
    full_id: `TFC-${id}`,
    sort_number: 1,
    set_rotation_state: 'legal',
    cost: 2,
    strength: 1,
    willpower: 2,
    quest_value: 1,
    move_cost: null,
    author: 'Artist',
    type: 'character',
    colors: ['amber'],
    ink: true,
    rarity: 'common',
    expansions: ['1'],
    franchises: ['Moana'],
    abilities: [],
    subtypes: [],
    variants: ['regular'],
    cardmarket: {},
    tcgplayer: {},
    base64_thumbnail: null,
    translations: {
      en: {
        name: `Card ${id}`,
        title: 'Title',
        rules_text: '',
        flavor_text: '',
        image_url: '',
        image_small_url: '',
      },
    },
    ...overrides,
  };
}

function makeSet(id: string, overrides: Record<string, any> = {}) {
  return {
    id,
    type: 'expansion',
    translations: { en: { name: `Set ${id}`, image_url: '' } },
    ...overrides,
  };
}

function makeConfig(overrides: Record<string, any> = {}) {
  return {
    cardTypes: ['character'],
    rarities: ['common'],
    abilities: [],
    subtypes: [],
    artists: ['Artist'],
    generatedAt: '2026-01-01T00:00:00Z',
    totalCards: 1,
    ...overrides,
  };
}

const variantType = (id: string, name = id, description = `${id} desc`) => ({ id, name, description });

let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lorcana-diff-'));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

async function writeOldFiles(files: Record<string, unknown>) {
  for (const [name, data] of Object.entries(files)) {
    await fs.writeFile(path.join(dir, name), JSON.stringify(data), 'utf-8');
  }
}

describe('generateDiff', () => {
  test('with no existing files everything is reported as added', async () => {
    const cards = [makeCard('1-1')] as any[];
    const sets = [makeSet('1')] as any[];
    const report = await generateDiff(
      dir,
      cards,
      sets,
      [{ name: 'Moana' }],
      [{ name: 'Artist' }],
      makeConfig() as any,
      [variantType('regular')],
      [],
    );

    expect(report.cards.added).toEqual(cards);
    expect(report.cards.modified).toEqual([]);
    expect(report.cards.removed).toEqual([]);
    expect(report.sets.added).toEqual(sets);
    expect(report.franchises.added).toEqual([{ name: 'Moana' }]);
    expect(report.artists.added).toEqual([{ name: 'Artist' }]);
    expect(report.dynamicConfig.changed).toBe(true);
    expect(report.dynamicConfig.changes).toEqual([
      { field: 'created', oldValue: null, newValue: makeConfig() },
    ]);
    expect(report.variantTypes.added).toEqual([variantType('regular')]);
    expect(report.collisionWarnings).toEqual([]);
  });

  test('detects modified, added, and removed cards with field-level changes', async () => {
    await writeOldFiles({
      'cards_all.json': [makeCard('1-1'), makeCard('1-2')],
    });

    const modified = makeCard('1-1', { cost: 5, colors: ['ruby'] });
    const added = makeCard('1-3');
    const report = await generateDiff(
      dir, [modified, added] as any[], [] as any[], [], [], makeConfig() as any, [], [],
    );

    expect(report.cards.added.map((c: any) => c.id)).toEqual(['1-3']);
    expect(report.cards.removed.map((c: any) => c.id)).toEqual(['1-2']);
    expect(report.cards.modified.length).toBe(1);
    const cardDiff = report.cards.modified[0];
    expect(cardDiff.id).toBe('1-1');
    expect(cardDiff.name).toBe('Card 1-1 - Title');
    expect(cardDiff.changes).toEqual([
      { field: 'cost', oldValue: 2, newValue: 5 },
      { field: 'colors', oldValue: ['amber'], newValue: ['ruby'] },
    ]);
  });

  test('identical cards produce no diff', async () => {
    await writeOldFiles({ 'cards_all.json': [makeCard('1-1')] });
    const report = await generateDiff(
      dir, [makeCard('1-1')] as any[], [] as any[], [], [], makeConfig() as any, [], [],
    );
    expect(report.cards.modified).toEqual([]);
    expect(report.cards.added).toEqual([]);
    expect(report.cards.removed).toEqual([]);
  });

  test('detects set type and translation changes', async () => {
    await writeOldFiles({ 'sets_all.json': [makeSet('1'), makeSet('2')] });

    const changedSet = makeSet('1', { type: 'promo' });
    const report = await generateDiff(
      dir, [] as any[], [changedSet, makeSet('3')] as any[], [], [], makeConfig() as any, [], [],
    );

    expect(report.sets.added.map((s: any) => s.id)).toEqual(['3']);
    expect(report.sets.removed.map((s: any) => s.id)).toEqual(['2']);
    expect(report.sets.modified).toEqual([
      {
        id: '1',
        name: 'Set 1',
        changes: [{ field: 'type', oldValue: 'expansion', newValue: 'promo' }],
      },
    ]);
  });

  test('detects franchise and artist additions/removals', async () => {
    await writeOldFiles({
      'franchises_all.json': [{ name: 'Moana' }, { name: 'Mulan' }],
      'artists_all.json': [{ name: 'Old Artist' }],
    });

    const report = await generateDiff(
      dir, [] as any[], [] as any[],
      [{ name: 'Moana' }, { name: 'Frozen' }],
      [{ name: 'New Artist' }],
      makeConfig() as any, [], [],
    );

    expect(report.franchises.added).toEqual([{ name: 'Frozen' }]);
    expect(report.franchises.removed).toEqual([{ name: 'Mulan' }]);
    expect(report.artists.added).toEqual([{ name: 'New Artist' }]);
    expect(report.artists.removed).toEqual([{ name: 'Old Artist' }]);
  });

  test('detects dynamic config field changes including totalCards', async () => {
    await writeOldFiles({ 'dynamic-config.json': makeConfig() });

    const newConfig = makeConfig({ totalCards: 2, rarities: ['common', 'rare'] });
    const report = await generateDiff(
      dir, [] as any[], [] as any[], [], [], newConfig as any, [], [],
    );

    expect(report.dynamicConfig.changed).toBe(true);
    expect(report.dynamicConfig.changes).toEqual([
      { field: 'totalCards', oldValue: 1, newValue: 2 },
      { field: 'rarities', oldValue: ['common'], newValue: ['common', 'rare'] },
    ]);
  });

  test('unchanged dynamic config is not flagged (generatedAt ignored)', async () => {
    await writeOldFiles({ 'dynamic-config.json': makeConfig() });
    const report = await generateDiff(
      dir, [] as any[], [] as any[], [], [],
      makeConfig({ generatedAt: '2026-02-02T00:00:00Z' }) as any, [], [],
    );
    expect(report.dynamicConfig.changed).toBe(false);
    expect(report.dynamicConfig.changes).toEqual([]);
  });

  test('detects variant type add/remove/modify', async () => {
    await writeOldFiles({
      'variant-types.json': [variantType('regular'), variantType('foil')],
    });

    const report = await generateDiff(
      dir, [] as any[], [] as any[], [], [], makeConfig() as any,
      [variantType('regular', 'Regular (renamed)', 'new desc'), variantType('enchanted')],
      [],
    );

    expect(report.variantTypes.added).toEqual([variantType('enchanted')]);
    expect(report.variantTypes.removed).toEqual([variantType('foil')]);
    expect(report.variantTypes.modified).toEqual([
      {
        id: 'regular',
        oldName: 'regular',
        newName: 'Regular (renamed)',
        oldDescription: 'regular desc',
        newDescription: 'new desc',
      },
    ]);
  });

  test('passes collision warnings through unchanged', async () => {
    const warnings = ['clone collision: 1-1 vs 1-204'];
    const report = await generateDiff(
      dir, [] as any[], [] as any[], [], [], makeConfig() as any, [], warnings,
    );
    expect(report.collisionWarnings).toEqual(warnings);
  });
});
