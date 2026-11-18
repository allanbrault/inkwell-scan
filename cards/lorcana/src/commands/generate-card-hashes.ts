/**
 * Generate Card Hashes Command
 *
 * This command generates card hash databases for image recognition.
 * It uses the exact same hash functions as the browser/worker to ensure
 * 100% hash compatibility.
 *
 * The hash functions come from @inkwell/card-recognition/image-hashing, the module
 * the browser engine hashes with. The ImageData/OffscreenCanvas polyfills are
 * installed by installPolyfills(), invoked before hashing, which keeps
 * node-canvas lazily loaded even though the commander factory is imported
 * eagerly.
 */

import { readdir } from 'fs/promises';
import { join, basename } from 'path';
import { existsSync, writeFileSync } from 'fs';
import type { Command } from 'commander';
import { logger } from '../utils/logger';
import { createProgressBar } from '../utils/progress';
import { showNextCommandSuggestions } from '../utils/nextCommands';
import { safeParseArgs } from '../utils/parseArgsHelper';
import { rawArgsCommand } from './rawArgsCommand';

// ==================================================
// IMPORT ACTUAL HASH FUNCTIONS FROM RUNTIME (toolkit copy)
// ==================================================

import {
  rotateImageData,
  zoomImageData,
  cropImageData,
  normalizeImageForHashing,
  HashMode,
  DEFAULT_HASH_SIZE,
  hashImageDataDetailed
} from '@inkwell/card-recognition/image-hashing';

// ==================================================
// POLYFILLS FOR NODE/BUN ENVIRONMENT
// ==================================================

let polyfillsInstalled = false;

async function installPolyfills(): Promise<void> {
  if (polyfillsInstalled) return;
  polyfillsInstalled = true;

  // Polyfill ImageData
  if (typeof globalThis.ImageData === 'undefined') {
    globalThis.ImageData = class ImageData {
      readonly data: Uint8ClampedArray;
      readonly width: number;
      readonly height: number;

      constructor(dataOrWidth: Uint8ClampedArray | number, widthOrHeight: number, height?: number) {
        if (dataOrWidth instanceof Uint8ClampedArray) {
          this.data = dataOrWidth;
          this.width = widthOrHeight;
          this.height = height!;
        } else {
          this.width = dataOrWidth;
          this.height = widthOrHeight;
          this.data = new Uint8ClampedArray(dataOrWidth * widthOrHeight * 4);
        }
      }
    } as any;
  }

  // Polyfill OffscreenCanvas using node-canvas
  if (typeof globalThis.OffscreenCanvas === 'undefined') {
    const { createCanvas } = await import('canvas');

    // Return the actual node-canvas Canvas directly
    // This is necessary because node-canvas's drawImage has strict type checking
    globalThis.OffscreenCanvas = function OffscreenCanvas(width: number, height: number) {
      return createCanvas(width, height);
    } as any;
  }
}

// ==================================================
// TYPES
// ==================================================

export interface GenerateCardHashesOptions {
  input?: string;
  output?: string;
  mode?: string;
  verbose?: boolean;
  help?: boolean;
}

export interface CardHash {
  // Hash content depends on mode:
  // - PHASH_ONLY: contains only pHash
  // - DHASH_ONLY: contains only dHash
  // - DUAL: contains concatenated dHash + pHash
  hash: string;
  hash_flipped: string;
  hash_zoom2: string;
  hash_zoom2_flipped: string;
  hash_zoom4: string;
  hash_zoom4_flipped: string;
  top_hash: string;
  left_hash: string;
}

interface HashDatabase {
  cards: Record<string, CardHash>;
  full_hashes: Record<string, string[]>;
  top_hashes: Record<string, string[]>;
  left_hashes: Record<string, string[]>;
  // Enhanced metadata
  hashMode: 'dhash_only' | 'phash_only' | 'dual' | 'ahash_only';  // Hash generation mode
  hashSize: number;                     // Hash size (e.g., 16, 24)
  hashBitLength: number;                // Total bits (hashSize^2 * algorithms)
  generatedAt: string;                  // ISO timestamp
  version: string;                      // Database version
}

// ==================================================
// IMAGE LOADING
// ==================================================

/**
 * Load image from disk using Sharp (supports all formats including WebP)
 * Converts to raw pixel data and creates ImageData
 */
async function loadImageAsImageData(imagePath: string): Promise<ImageData> {
  const sharp = (await import('sharp')).default;

  // Load image using Sharp (supports JPG, PNG, WebP, etc.)
  const image = sharp(imagePath);
  const metadata = await image.metadata();

  if (!metadata.width || !metadata.height) {
    throw new Error('Failed to get image dimensions');
  }

  // Get raw RGBA pixel data
  const { data, info } = await image
    .ensureAlpha() // Ensure we have an alpha channel
    .raw()
    .toBuffer({ resolveWithObject: true });

  // Create ImageData from raw pixel data
  return new ImageData(
    new Uint8ClampedArray(data),
    info.width,
    info.height
  ) as ImageData;
}

// ==================================================
// HASH GENERATION (USING RUNTIME FUNCTIONS)
// ==================================================

/**
 * Generate all hash variants for a card using EXACT runtime functions
 * @param imagePath - Path to card image
 * @param hashMode - Hash generation mode (PHASH_ONLY, DHASH_ONLY, or DUAL)
 */
async function generateCardHashes(
  imagePath: string,
  hashMode: HashMode = HashMode.PHASH_ONLY
): Promise<CardHash> {
  // Load image as ImageData (same format as browser)
  const imageData = await loadImageAsImageData(imagePath);

  // Normalize to 512×512 FIRST to ensure consistency across environments
  const normalized = normalizeImageForHashing(imageData);

  // Use EXACT same functions as browser/worker
  // Use hashImageDataDetailed to get structured hash results
  const hashResult = hashImageDataDetailed(normalized, DEFAULT_HASH_SIZE, hashMode);
  const hash = hashResult.combined || hashResult.phash || hashResult.dhash || hashResult.ahash || '';

  const flippedImageData = rotateImageData(normalized, 180);
  const hashFlippedResult = hashImageDataDetailed(flippedImageData, DEFAULT_HASH_SIZE, hashMode);
  const hash_flipped = hashFlippedResult.combined || hashFlippedResult.phash || hashFlippedResult.dhash || hashFlippedResult.ahash || '';

  const zoom2ImageData = zoomImageData(normalized, 2);
  const hashZoom2Result = hashImageDataDetailed(zoom2ImageData, DEFAULT_HASH_SIZE, hashMode);
  const hash_zoom2 = hashZoom2Result.combined || hashZoom2Result.phash || hashZoom2Result.dhash || hashZoom2Result.ahash || '';

  const zoom2FlippedImageData = rotateImageData(zoom2ImageData, 180);
  const hashZoom2FlippedResult = hashImageDataDetailed(zoom2FlippedImageData, DEFAULT_HASH_SIZE, hashMode);
  const hash_zoom2_flipped = hashZoom2FlippedResult.combined || hashZoom2FlippedResult.phash || hashZoom2FlippedResult.dhash || hashZoom2FlippedResult.ahash || '';

  const zoom4ImageData = zoomImageData(normalized, 4);
  const hashZoom4Result = hashImageDataDetailed(zoom4ImageData, DEFAULT_HASH_SIZE, hashMode);
  const hash_zoom4 = hashZoom4Result.combined || hashZoom4Result.phash || hashZoom4Result.dhash || hashZoom4Result.ahash || '';

  const zoom4FlippedImageData = rotateImageData(zoom4ImageData, 180);
  const hashZoom4FlippedResult = hashImageDataDetailed(zoom4FlippedImageData, DEFAULT_HASH_SIZE, hashMode);
  const hash_zoom4_flipped = hashZoom4FlippedResult.combined || hashZoom4FlippedResult.phash || hashZoom4FlippedResult.dhash || hashZoom4FlippedResult.ahash || '';

  // Partial hashes (top 66.8% for normal cards)
  const topCroppedImageData = cropImageData(normalized, 1, 250 / 367);
  const hashTopResult = hashImageDataDetailed(topCroppedImageData, DEFAULT_HASH_SIZE, hashMode);
  const top_hash = hashTopResult.combined || hashTopResult.phash || hashTopResult.dhash || hashTopResult.ahash || '';

  // Partial hashes (left 68.1% for location cards)
  const leftCroppedImageData = cropImageData(normalized, 342 / 512, 1);
  const hashLeftResult = hashImageDataDetailed(leftCroppedImageData, DEFAULT_HASH_SIZE, hashMode);
  const left_hash = hashLeftResult.combined || hashLeftResult.phash || hashLeftResult.dhash || hashLeftResult.ahash || '';

  return {
    hash,
    hash_flipped,
    hash_zoom2,
    hash_zoom2_flipped,
    hash_zoom4,
    hash_zoom4_flipped,
    top_hash,
    left_hash
  };
}

// ==================================================
// REVERSE INDEX BUILDING
// ==================================================

export function buildReverseIndexes(cards: Record<string, CardHash>) {
  const full_hashes: Record<string, string[]> = {};
  const top_hashes: Record<string, string[]> = {};
  const left_hashes: Record<string, string[]> = {};

  for (const [cardId, hashes] of Object.entries(cards)) {
    // Index all full hash variants
    const fullHashVariants = [
      hashes.hash,
      hashes.hash_flipped,
      hashes.hash_zoom2,
      hashes.hash_zoom2_flipped,
      hashes.hash_zoom4,
      hashes.hash_zoom4_flipped
    ];

    for (const hash of fullHashVariants) {
      if (!full_hashes[hash]) {
        full_hashes[hash] = [];
      }
      if (!full_hashes[hash].includes(cardId)) {
        full_hashes[hash].push(cardId);
      }
    }

    // Index top hash
    if (!top_hashes[hashes.top_hash]) {
      top_hashes[hashes.top_hash] = [];
    }
    if (!top_hashes[hashes.top_hash]!.includes(cardId)) {
      top_hashes[hashes.top_hash]!.push(cardId);
    }

    // Index left hash
    if (!left_hashes[hashes.left_hash]) {
      left_hashes[hashes.left_hash] = [];
    }
    if (!left_hashes[hashes.left_hash]!.includes(cardId)) {
      left_hashes[hashes.left_hash]!.push(cardId);
    }
  }

  return { full_hashes, top_hashes, left_hashes };
}

// ==================================================
// MAIN GENERATION FUNCTION
// ==================================================

async function generateHashDatabase(inputDir: string, outputPath: string, hashMode: HashMode = HashMode.PHASH_ONLY) {
  const hashModeLabel = hashMode === HashMode.PHASH_ONLY ? 'pHash only' :
    hashMode === HashMode.DHASH_ONLY ? 'dHash only' :
      hashMode === HashMode.DUAL ? 'Dual (dHash + pHash)' :
        'aHash only';

  logger.info('🎴 Card Hash Generator');
  logger.info('================================================================');
  logger.info(`Input directory: ${inputDir}`);
  logger.info(`Output file: ${outputPath}`);
  logger.info(`Hash mode: ${hashModeLabel}`);
  logger.info('');
  logger.info('✨ Using EXACT same hash functions as browser/worker');
  logger.info('📐 Hash size: 16×16 (256 bits) for tolerance to alignment issues');
  logger.info('⚡ Fast generation with ~20% tolerance for better matching');
  logger.info('');

  // Check input directory exists
  if (!existsSync(inputDir)) {
    logger.error(`Input directory does not exist: ${inputDir}`);
    process.exit(1);
  }

  // Get all image files
  const files = await readdir(inputDir);
  const imageFiles = files.filter(f => f.endsWith('.jpg') || f.endsWith('.jpeg') || f.endsWith('.png') || f.endsWith('.webp'));

  logger.info(`📂 Found ${imageFiles.length} card images`);
  logger.info('');

  const cards: Record<string, CardHash> = {};
  let processed = 0;
  const startTime = Date.now();

  // Create progress bar
  const bar = createProgressBar('Processing cards');
  bar.start(imageFiles.length, 0);

  // Process each card image
  for (const file of imageFiles) {
    const cardId = basename(file, '.jpg').replace('.jpeg', '').replace('.png', '').replace('.webp', '');
    const imagePath = join(inputDir, file);

    try {
      const hashes = await generateCardHashes(imagePath, hashMode);
      cards[cardId] = hashes;

      processed++;
      bar.update(processed);

      // Show first card hash for verification
      if (processed === 1) {
        bar.stop();
        logger.info('');
        logger.info(`📋 First card (${cardId}):`);
        logger.info(`   Hash: ${hashes.hash}`);
        logger.info(`   Length: ${hashes.hash.length} chars (${hashes.hash.length * 4} bits)`);
        logger.info('');
        bar.start(imageFiles.length, processed);
      }

    } catch (error) {
      logger.error(`Error processing ${file}: ${error}`);
    }
  }

  bar.stop();

  logger.info('');
  logger.info('🔗 Sorting cards alphabetically...');

  // Sort cards by ID (A-Z) for consistent, deterministic output
  const sortedCards: Record<string, CardHash> = {};
  const sortedCardIds = Object.keys(cards).sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  for (const cardId of sortedCardIds) {
    sortedCards[cardId] = cards[cardId]!;
  }

  logger.info('🔗 Building reverse indexes...');

  // Build reverse indexes
  const { full_hashes, top_hashes, left_hashes } = buildReverseIndexes(sortedCards);

  // Calculate bit length based on hash mode
  const algorithmsCount = hashMode === HashMode.DUAL ? 2 : 1;
  const hashBitLength = DEFAULT_HASH_SIZE * DEFAULT_HASH_SIZE * algorithmsCount;

  const database: HashDatabase = {
    cards: sortedCards,
    full_hashes,
    top_hashes,
    left_hashes,
    hashMode: hashMode as 'dhash_only' | 'phash_only' | 'dual' | 'ahash_only',
    hashSize: DEFAULT_HASH_SIZE,
    hashBitLength,
    generatedAt: new Date().toISOString(),
    version: '2.0.0'
  };

  // Write output file
  logger.info(`💾 Writing database to ${outputPath}...`);
  writeFileSync(outputPath, JSON.stringify(database, null, 2));

  const totalTime = Math.round((Date.now() - startTime) / 1000);
  const avgTimePerCard = Math.round(totalTime * 1000 / imageFiles.length);

  logger.info('');
  logger.info('✅ Hash database generated successfully!');
  logger.info('');
  logger.info('📊 Statistics:');
  logger.info(`   Cards processed: ${Object.keys(cards).length}`);
  logger.info(`   Hash size: ${database.hashSize}×${database.hashSize} (${database.hashBitLength} bits)`);
  logger.info(`   Hash mode: ${database.hashMode}`);
  logger.info(`   Database version: ${database.version}`);
  logger.info(`   Full hash entries: ${Object.keys(full_hashes).length}`);
  logger.info(`   Top hash entries: ${Object.keys(top_hashes).length}`);
  logger.info(`   Left hash entries: ${Object.keys(left_hashes).length}`);
  logger.info(`   Total time: ${totalTime}s`);
  logger.info(`   Average per card: ${avgTimePerCard}ms`);
  logger.info('');
}

// ==================================================
// COMMAND EXECUTION
// ==================================================

/**
 * Execute the generate-card-hashes command
 */
export async function executeGenerateCardHashesCommand(args: string[]): Promise<void> {
  try {
    // Parse command line arguments with safe error handling
    const options = safeParseArgs<GenerateCardHashesOptions>({
      args,
      options: {
        input: {
          type: 'string',
          short: 'i',
          default: undefined
        },
        output: {
          type: 'string',
          short: 'o',
          default: undefined
        },
        mode: {
          type: 'string',
          short: 'm',
          default: 'phash_only'
        },
        verbose: {
          type: 'boolean',
          short: 'v',
          default: false
        },
        help: {
          type: 'boolean',
          short: 'h',
          default: false
        }
      },
      allowPositionals: false
    }, showGenerateCardHashesHelp);

    // Show help if requested
    if (options.help) {
      showGenerateCardHashesHelp();
      return;
    }

    // Validate required arguments
    if (!options.input || !options.output) {
      logger.error('Missing required arguments: --input and --output are required');
      logger.info('');
      showGenerateCardHashesHelp();
      process.exit(1);
    }

    // Parse hash mode
    let hashMode: HashMode;
    switch (options.mode?.toLowerCase()) {
      case 'phash_only':
        hashMode = HashMode.PHASH_ONLY;
        break;
      case 'dhash_only':
        hashMode = HashMode.DHASH_ONLY;
        break;
      case 'dual':
        hashMode = HashMode.DUAL;
        break;
      case 'ahash_only':
        hashMode = HashMode.AHASH_ONLY;
        break;
      default:
        logger.error(`Invalid hash mode: ${options.mode}`);
        logger.error('Valid modes: phash_only, dhash_only, dual, ahash_only');
        process.exit(1);
    }

    // Install ImageData/OffscreenCanvas polyfills before any hashing
    await installPolyfills();

    // Run the generator
    await generateHashDatabase(options.input, options.output, hashMode);

    // Show suggested next commands
    showNextCommandSuggestions('generate-card-hashes');

  } catch (error) {
    logger.error('Generate card hashes command failed:', error);
    process.exit(1);
  }
}

/**
 * Show help for the generate-card-hashes command
 */
function showGenerateCardHashesHelp(): void {
  console.log('lorcana-cli generate-card-hashes - Generate card hash database for image recognition');
  console.log('');
  console.log('Usage:');
  console.log('  bun lorcana generate-card-hashes [options]');
  console.log('');
  console.log('Options:');
  console.log('  -i, --input <dir>     Input directory with card images (required)');
  console.log('  -o, --output <file>   Output JSON file path (required)');
  console.log('  -m, --mode <mode>     Hash mode: phash_only (default), dhash_only, dual, ahash_only');
  console.log('  -v, --verbose         Enable verbose logging');
  console.log('  -h, --help            Show this help message');
  console.log('');
  console.log('Hash Modes:');
  console.log('  phash_only  - Perceptual hash only (best for artistic similarity, default)');
  console.log('  dhash_only  - Difference hash only (fast, good for alignment)');
  console.log('  dual        - Both dHash + pHash (best accuracy, slower)');
  console.log('  ahash_only  - Average hash only (fastest, less accurate)');
  console.log('');
  console.log('Examples:');
  console.log('  bun lorcana generate-card-hashes --input public/lorcana/images/cards/en/thumbnail --output public/lorcana/card_hashes_complete.json');
  console.log('  bun lorcana generate-card-hashes -i ./thumbnails -o ./hashes.json --mode dual');
  console.log('');
  console.log('Supported Image Formats:');
  console.log('  .jpg, .jpeg, .png, .webp');
}

/** Commander factory — description matches the old lorcana-cli registration. */
export function createGenerateCardHashesCommand(): Command {
  return rawArgsCommand(
    'generate-card-hashes',
    '[1.5] Generate card hash database for image recognition',
    executeGenerateCardHashesCommand
  );
}
