/**
 * Lorcana CLI Configuration Settings
 *
 * The configuration structure and default settings for the Lorcana card data
 * pipeline. Base paths are configurable via environment variables:
 *
 *   LORCANA_CONFIG_DIR  — config JSON files dir      (default: <package>/src/config)
 *   LORCANA_DATA_DIR    — data dir with raw/processed/cache/source-images
 *                                                    (default: <workspace>/data/lorcana)
 *   LORCANA_OUTPUT_DIR  — where cards_all.json etc. go
 *                                                    (default: <workspace>/data/lorcana/output)
 *   LORCANA_IMAGE_DIR   — card and set images dir    (default: <workspace>/public/lorcana/images)
 */

import { existsSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// <package root> = two levels up from src/config
const PACKAGE_ROOT = path.resolve(__dirname, '..', '..');

/**
 * The workspace root `data/` and `public/` hang off: the first ancestor with a
 * `bun.lock`, the same rule the catalogs and recognition tools use, so all
 * three agree wherever this package sits in the tree. Two levels above the
 * package is the fallback for a copy with no lockfile.
 */
function findWorkspaceRoot(from: string): string | null {
  for (let dir = from; ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, 'bun.lock'))) return dir;
    if (path.dirname(dir) === dir) return null;
  }
}

// Card assets and pipeline data live at the workspace root rather than inside
// this package: public/lorcana/images and data/lorcana (raw catalogs,
// processed manifests, source images, built cards_all.json). Every path stays
// overridable with the LORCANA_* env vars.
const REPO_ROOT = findWorkspaceRoot(PACKAGE_ROOT) ?? path.resolve(PACKAGE_ROOT, '..', '..');

export interface LorcanaSettings {
  // File paths
  paths: {
    configDir: string;
    dataDir: string;
    rawDataDir: string;
    processedDataDir: string;
    sourceImagesDir: string; // Committed source images for manual cards (clones)
    cacheDir: string;
    outputDir: string; // Where final cards_all.json goes (data/lorcana/output/)
    imageDir: string; // Shared public images directory (repo-root public/lorcana/images)
  };

  // Configuration files
  configFiles: {
    cardOverrides: string;
    cardErrata: string;
    cardClones: string;
    coconutCards: string;
    coconutImageOverrides: string;
  };

  // Ravensburger catalog API (public, unauthenticated)
  api: {
    catalogUrl: string; // Template URL with {language} placeholder
    userAgent: string;
    cacheTimeout: number; // in milliseconds
    supportedLanguages: string[];
  };

  // Output files
  output: {
    cardsFile: string; // cards_all.json
    setsFile: string; // sets_all.json
    franchisesFile: string; // franchises_all.json
    variantTypesFile: string; // variant-types.json
    coconutCardsFile: string; // coconut_cards.json
  };

  // Processing settings
  processing: {
    enableConflictDetection: boolean;
    logLevel: 'debug' | 'info' | 'warn' | 'error';
    generateThumbnails: boolean;
    preserveExistingThumbnails: boolean;
  };

  // Image settings
  images: {
    basePublicPath: string; // /lorcana/images/cards/
    localPathTemplate: string; // Template for local image paths
    thumbnailSize: number; // Max width for thumbnails
  };
}

function buildSettings(): LorcanaSettings {
  const configDir = process.env.LORCANA_CONFIG_DIR || path.join(PACKAGE_ROOT, 'src', 'config');
  const dataDir = process.env.LORCANA_DATA_DIR || path.join(REPO_ROOT, 'data', 'lorcana');
  const outputDir = process.env.LORCANA_OUTPUT_DIR || path.join(REPO_ROOT, 'data', 'lorcana', 'output');
  const imageDir = process.env.LORCANA_IMAGE_DIR || path.join(REPO_ROOT, 'public', 'lorcana', 'images');

  return {
    paths: {
      configDir,
      dataDir,
      rawDataDir: path.join(dataDir, 'raw'),
      processedDataDir: path.join(dataDir, 'processed'),
      sourceImagesDir: path.join(dataDir, 'source-images'),
      cacheDir: path.join(dataDir, 'cache'),
      outputDir,
      imageDir,
    },

    configFiles: {
      cardOverrides: path.join(configDir, 'card-overrides.json'),
      cardErrata: path.join(configDir, 'card-errata.json'),
      cardClones: path.join(configDir, 'card-clones.json'),
      coconutCards: path.join(configDir, 'coconut-cards.json'),
      coconutImageOverrides: path.join(configDir, 'coconut-image-overrides.json'),
    },

    // The catalog is public: one unauthenticated GET per language.
    api: {
      catalogUrl: 'https://api.lorcana.ravensburger.com/v3/catalog/{language}',
      userAgent: 'inkwell-scan (+https://github.com/allanbrault/inkwell-scan)',
      cacheTimeout: 1000 * 60 * 60, // 1 hour
      supportedLanguages: ['en', 'de', 'fr', 'it'],
    },

    output: {
      cardsFile: 'cards_all.json',
      setsFile: 'sets_all.json',
      franchisesFile: 'franchises_all.json',
      variantTypesFile: 'variant-types.json',
      coconutCardsFile: 'coconut_cards.json',
    },

    processing: {
      enableConflictDetection: true,
      logLevel: 'info',
      generateThumbnails: true,
      preserveExistingThumbnails: true,
    },

    images: {
      basePublicPath: '/lorcana/images/cards/',
      localPathTemplate: '/lorcana/images/cards/{language}/{type}/{cardId}.jpg',
      thumbnailSize: 150,
    },
  };
}

// Default configuration (env resolved at import time)
export const DEFAULT_SETTINGS: LorcanaSettings = buildSettings();

/**
 * Load configuration settings.
 * Re-reads path env vars on each call so tests/callers can override them.
 */
export function loadSettings(): LorcanaSettings {
  return buildSettings();
}
