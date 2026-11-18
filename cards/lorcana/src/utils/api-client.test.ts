import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { LorcanaApiClient } from './api-client';
import { logger } from './logger';
import { loadSettings } from '../config/settings';
import { loadExtensions } from '../extensions';

let tmp: string;
const savedDataDir = process.env.LORCANA_DATA_DIR;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lorcana-api-'));
  process.env.LORCANA_DATA_DIR = tmp;
  spyOn(logger, 'info').mockImplementation(() => {});
  spyOn(logger, 'debug').mockImplementation(() => {});
});

afterEach(async () => {
  mock.restore();
  if (savedDataDir === undefined) delete process.env.LORCANA_DATA_DIR;
  else process.env.LORCANA_DATA_DIR = savedDataDir;
  await fs.rm(tmp, { recursive: true, force: true });
});

describe('LorcanaApiClient.fetchCatalog', () => {
  test('one unauthenticated GET per language, saved to raw/', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    spyOn(globalThis, 'fetch').mockImplementation((async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ cards: { characters: [] }, card_sets: [] }), { status: 200 });
    }) as unknown as typeof fetch);

    const result = await new LorcanaApiClient().fetchCatalog('fr');

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api.lorcana.ravensburger.com/v3/catalog/fr');
    expect(calls[0]!.init.method).toBe('GET');
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(Object.keys(headers).map(k => k.toLowerCase())).not.toContain('authorization');
    // The public User-Agent, unless a full build registers its own profile.
    const extensions = await loadExtensions();
    const expected = extensions?.api?.userAgent ?? loadSettings().api.userAgent;
    expect(headers['User-Agent'] === expected).toBe(true);
    expect(result.data.card_sets).toEqual([]);
    const saved = JSON.parse(await fs.readFile(path.join(tmp, 'raw', 'catalog_fr.json'), 'utf-8'));
    expect(saved.cards.characters).toEqual([]);
  });

  test('rejects languages the catalog does not serve', async () => {
    spyOn(logger, 'error').mockImplementation(() => {});
    await expect(new LorcanaApiClient().fetchCatalog('ja')).rejects.toThrow('Unsupported language: ja');
  });
});
