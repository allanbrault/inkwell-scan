import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'fs';
import path from 'path';
import { loadSettings, DEFAULT_SETTINGS } from './settings';

const PACKAGE_ROOT = path.resolve(import.meta.dir, '..', '..');
// Assets and pipeline data live at the workspace root (the directory holding
// bun.lock) rather than inside this package.
function workspaceRoot(from: string): string {
  for (let dir = from; ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, 'bun.lock'))) return dir;
    if (path.dirname(dir) === dir) return path.resolve(from, '..', '..');
  }
}
const REPO_ROOT = workspaceRoot(PACKAGE_ROOT);
const DATA_ROOT = path.join(REPO_ROOT, 'data', 'lorcana');

const ENV_KEYS = [
  'LORCANA_CONFIG_DIR',
  'LORCANA_DATA_DIR',
  'LORCANA_OUTPUT_DIR',
  'LORCANA_IMAGE_DIR',
] as const;

const savedEnv: Record<string, string | undefined> = {};
for (const key of ENV_KEYS) savedEnv[key] = process.env[key];

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

function clearEnv() {
  for (const key of ENV_KEYS) delete process.env[key];
}

describe('loadSettings defaults', () => {
  test('config stays in the package; data and assets default to the shared repo-root trees', () => {
    clearEnv();
    const s = loadSettings();
    expect(s.paths.configDir).toBe(path.join(PACKAGE_ROOT, 'src', 'config'));
    expect(s.paths.dataDir).toBe(DATA_ROOT);
    expect(s.paths.rawDataDir).toBe(path.join(DATA_ROOT, 'raw'));
    expect(s.paths.processedDataDir).toBe(path.join(DATA_ROOT, 'processed'));
    expect(s.paths.sourceImagesDir).toBe(path.join(DATA_ROOT, 'source-images'));
    expect(s.paths.cacheDir).toBe(path.join(DATA_ROOT, 'cache'));
    expect(s.paths.outputDir).toBe(path.join(DATA_ROOT, 'output'));
    expect(s.paths.imageDir).toBe(path.join(REPO_ROOT, 'public', 'lorcana', 'images'));
  });

  test('config file paths keep the old file names inside configDir', () => {
    clearEnv();
    const s = loadSettings();
    expect(s.configFiles.cardOverrides).toBe(path.join(s.paths.configDir, 'card-overrides.json'));
    expect(s.configFiles.cardErrata).toBe(path.join(s.paths.configDir, 'card-errata.json'));
    expect(s.configFiles.cardClones).toBe(path.join(s.paths.configDir, 'card-clones.json'));
    expect(s.configFiles.coconutCards).toBe(path.join(s.paths.configDir, 'coconut-cards.json'));
  });

  test('api, output, processing, and image settings', () => {
    clearEnv();
    const s = loadSettings();
    expect(s.api.userAgent).toBe('inkwell-scan (+https://github.com/allanbrault/inkwell-scan)');
    expect(s.api.catalogUrl).toBe('https://api.lorcana.ravensburger.com/v3/catalog/{language}');
    expect(s.api.supportedLanguages).toEqual(['en', 'de', 'fr', 'it']);
    expect(s.api.cacheTimeout).toBe(1000 * 60 * 60);
    expect(s.output).toEqual({
      cardsFile: 'cards_all.json',
      setsFile: 'sets_all.json',
      franchisesFile: 'franchises_all.json',
      variantTypesFile: 'variant-types.json',
      coconutCardsFile: 'coconut_cards.json',
    });
    expect(s.processing).toEqual({
      enableConflictDetection: true,
      logLevel: 'info',
      generateThumbnails: true,
      preserveExistingThumbnails: true,
    });
    expect(s.images).toEqual({
      basePublicPath: '/lorcana/images/cards/',
      localPathTemplate: '/lorcana/images/cards/{language}/{type}/{cardId}.jpg',
      thumbnailSize: 150,
    });
  });
});

describe('loadSettings env overrides', () => {
  test('LORCANA_DATA_DIR moves all derived data paths', () => {
    clearEnv();
    process.env.LORCANA_DATA_DIR = '/custom/data';
    const s = loadSettings();
    expect(s.paths.dataDir).toBe('/custom/data');
    expect(s.paths.rawDataDir).toBe('/custom/data/raw');
    expect(s.paths.processedDataDir).toBe('/custom/data/processed');
    expect(s.paths.sourceImagesDir).toBe('/custom/data/source-images');
    expect(s.paths.cacheDir).toBe('/custom/data/cache');
    // Unrelated paths keep defaults
    expect(s.paths.outputDir).toBe(path.join(DATA_ROOT, 'output'));
  });

  test('LORCANA_CONFIG_DIR moves config files too', () => {
    clearEnv();
    process.env.LORCANA_CONFIG_DIR = '/custom/config';
    const s = loadSettings();
    expect(s.paths.configDir).toBe('/custom/config');
    expect(s.configFiles.cardClones).toBe('/custom/config/card-clones.json');
  });

  test('LORCANA_OUTPUT_DIR and LORCANA_IMAGE_DIR override independently', () => {
    clearEnv();
    process.env.LORCANA_OUTPUT_DIR = '/repo/src/games/lorcana';
    process.env.LORCANA_IMAGE_DIR = '/repo/public/lorcana/images';
    const s = loadSettings();
    expect(s.paths.outputDir).toBe('/repo/src/games/lorcana');
    expect(s.paths.imageDir).toBe('/repo/public/lorcana/images');
  });
});

describe('DEFAULT_SETTINGS', () => {
  test('exposes the same structure as loadSettings', () => {
    expect(Object.keys(DEFAULT_SETTINGS).sort()).toEqual(
      ['api', 'configFiles', 'images', 'output', 'paths', 'processing'],
    );
  });
});
