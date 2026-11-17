/**
 * Hash Thumbnails Command
 *
 * This command generates thumbnail hashes (ThumbHash) from card images and saves them
 * to a dedicated hash-thumbnails.json file. The build command will use this file as
 * the source of truth for thumbnail hashes instead of generating them during build.
 *
 * The default image source paths are derived from settings.paths.imageDir.
 */

import fs from 'fs/promises';
import path from 'path';
import sharp from 'sharp';
import { rgbaToThumbHash } from 'thumbhash';
import type { Command } from 'commander';
import { loadSettings } from '../config/settings';
import { logger } from '../utils/logger';
import { createProgressBar } from '../utils/progress';
import { showNextCommandSuggestions } from '../utils/nextCommands';
import { safeParseArgs } from '../utils/parseArgsHelper';
import { rawArgsCommand } from './rawArgsCommand';

export interface HashThumbnailsOptions {
  'images-path'?: string;
  force?: boolean;
  'dry-run'?: boolean;
  verbose?: boolean;
  help?: boolean;
}

interface HashData {
  generated_at: string;
  source_path: string;
  hashes: Record<string, string>;
}

interface CardInfo {
  id: string;
  imagePath: string;
}

/**
 * Extract the card ID from an image filename ("9-0.jpg" -> "9-0").
 * Returns null for filenames that don't match the expected single-extension
 * pattern (e.g. "1-2.rev.jpg"), mirroring the old inline regex.
 */
export function extractCardIdFromFilename(file: string): string | null {
  const match = file.match(/^([^.]+)\.(jpg|jpeg|png|webp)$/i);
  return match ? match[1]! : null;
}

/**
 * Execute the hash-thumbnails command
 */
export async function executeHashThumbnailsCommand(args: string[]): Promise<void> {
  try {
    // Parse command line arguments with safe error handling
    const options = safeParseArgs<HashThumbnailsOptions>({
      args,
      options: {
        'images-path': {
          type: 'string',
          default: undefined
        },
        force: {
          type: 'boolean',
          short: 'f',
          default: false
        },
        'dry-run': {
          type: 'boolean',
          default: false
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
    }, showHashThumbnailsHelp);

    // Show help if requested
    if (options.help) {
      showHashThumbnailsHelp();
      return;
    }

    const settings = loadSettings();
    const startTime = Date.now();

    logger.info('Starting thumbnail hash generation...');

    // Resolve image path
    const imagePath = await resolveImagePath(options['images-path']);
    logger.info(`Using image source: ${imagePath}`);

    if (options['dry-run']) {
      logger.info('DRY RUN MODE - No files will be created');
    }
    if (options.force) {
      logger.info('FORCE MODE - Will regenerate all hashes');
    }

    // Load existing hashes if not forcing regeneration
    const outputPath = path.join(settings.paths.processedDataDir, 'hash-thumbnails.json');
    const existingHashes: Record<string, string> = {};

    if (!options.force) {
      try {
        const existingData: HashData = JSON.parse(await fs.readFile(outputPath, 'utf-8'));
        Object.assign(existingHashes, existingData.hashes);
        logger.info(`Loaded ${Object.keys(existingHashes).length} existing hashes`);
      } catch {
        logger.info('No existing hash file found, will generate all hashes');
      }
    }

    // Scan for card images
    logger.info('Scanning for card images...');
    const cardImages = await scanForCardImages(imagePath);

    if (cardImages.length === 0) {
      logger.error('No card images found in the specified directory');
      logger.info('💡 Run "bun lorcana thumbnails" first to generate thumbnail images');
      return;
    }

    logger.info(`Found ${cardImages.length} card images`);

    // Filter cards that need hash generation
    const cardsToProcess = cardImages.filter(card =>
      options.force || !existingHashes[card.id]
    );

    if (cardsToProcess.length === 0) {
      logger.info('✅ All cards already have hashes (use --force to regenerate)');
      showNextCommandSuggestions('hash-thumbnails');
      return;
    }

    logger.info(`Processing ${cardsToProcess.length} card(s) for hash generation...`);

    // Generate hashes
    const newHashes: Record<string, string> = { ...existingHashes };
    let generatedCount = 0;
    let failedCount = 0;
    const failedCards: string[] = [];

    if (!options['dry-run']) {
      const bar = createProgressBar('Generating hashes', { extra: 'Failed:{failed}' });
      bar.start(cardsToProcess.length, 0, { failed: 0 });

      for (const [index, card] of cardsToProcess.entries()) {
        try {
          const thumbHash = await generateThumbHashFromImage(card.imagePath);
          if (thumbHash) {
            newHashes[card.id] = `thumbhash:${thumbHash}`;
            generatedCount++;
          } else {
            failedCards.push(card.id);
            failedCount++;
          }
        } catch (error) {
          logger.warn(`Failed to generate hash for ${card.id}:`, error);
          failedCards.push(card.id);
          failedCount++;
        }

        bar.update(index + 1, { failed: failedCount });
      }

      bar.stop();
    } else {
      // Dry run mode
      logger.info(`DRY RUN: Would generate hashes for ${cardsToProcess.length} cards`);
      generatedCount = cardsToProcess.length;
    }

    // Save hash data
    const hashData: HashData = {
      generated_at: new Date().toISOString(),
      source_path: imagePath,
      hashes: newHashes
    };

    if (!options['dry-run']) {
      // Ensure the output directory exists
      const outputDir = path.dirname(outputPath);
      await fs.mkdir(outputDir, { recursive: true });

      await fs.writeFile(outputPath, JSON.stringify(hashData, null, 2));
      logger.info(`✅ Saved ${Object.keys(newHashes).length} hashes to ${outputPath}`);
    } else {
      logger.info(`DRY RUN: Would save to ${outputPath}`);
    }

    // Show summary
    const duration = Math.round((Date.now() - startTime) / 1000);
    const totalExisting = Object.keys(existingHashes).length;

    logger.info('\n📋 Summary:');
    if (options['dry-run']) {
      logger.info(`📋 DRY RUN: Would generate ${generatedCount} new hashes`);
    } else {
      logger.info(`✅ Generated: ${generatedCount} new hashes`);
    }

    if (totalExisting > 0 && !options.force) {
      logger.info(`📦 Preserved: ${totalExisting} existing hashes`);
    }

    if (failedCount > 0) {
      logger.error(`❌ Failed: ${failedCount} cards`);
      for (const cardId of failedCards.slice(0, 3)) {
        logger.error(`   ${cardId}`);
      }
      if (failedCards.length > 3) {
        logger.error(`   ... and ${failedCards.length - 3} more`);
      }
    }

    logger.info(`Hash generation completed in ${duration}s`);

    // Show suggested next commands
    showNextCommandSuggestions('hash-thumbnails');

  } catch (error) {
    logger.error('Hash thumbnails command failed:', error);
    process.exit(1);
  }
}

/**
 * Resolve the image path to use for hash generation
 */
async function resolveImagePath(customPath?: string): Promise<string> {
  if (customPath) {
    // Validate custom path
    try {
      await fs.access(customPath);
      const stats = await fs.stat(customPath);
      if (!stats.isDirectory()) {
        throw new Error(`Custom path is not a directory: ${customPath}`);
      }

      // Check if directory has image files
      const files = await fs.readdir(customPath);
      const imageFiles = files.filter(file =>
        /\.(jpg|jpeg|png|webp)$/i.test(file)
      );

      if (imageFiles.length === 0) {
        throw new Error(
          `Custom path exists but contains no image files: ${customPath}\n` +
          `Expected image formats: .jpg, .jpeg, .png, .webp`
        );
      }

      logger.info(`Found ${imageFiles.length} image files in custom path: ${customPath}`);
      return customPath;
    } catch (error) {
      if ((error as any).code === 'ENOENT') {
        throw new Error(`Custom images path does not exist: ${customPath}`);
      } else {
        throw error; // Re-throw the detailed error from above
      }
    }
  }

  // Try default paths in order of preference
  // (old code: <cwd>/public/lorcana/images/... — now derived from settings)
  const imageDirRoot = loadSettings().paths.imageDir;
  const defaultPaths = [
    path.join(imageDirRoot, 'cards', 'en', 'thumbnail'),
    path.join(imageDirRoot, 'cards', 'en', 'full')
  ];

  const checkedPaths: string[] = [];

  for (const defaultPath of defaultPaths) {
    checkedPaths.push(defaultPath);
    try {
      await fs.access(defaultPath);
      const stats = await fs.stat(defaultPath);
      if (stats.isDirectory()) {
        // Check if directory has image files
        const files = await fs.readdir(defaultPath);
        const imageFiles = files.filter(file =>
          /\.(jpg|jpeg|png|webp)$/i.test(file)
        );

        if (imageFiles.length > 0) {
          logger.info(`Found ${imageFiles.length} image files in: ${defaultPath}`);
          return defaultPath;
        } else {
          logger.warn(`Directory exists but contains no image files: ${defaultPath}`);
        }
      }
    } catch {
      // Directory doesn't exist, continue to next path
    }
  }

  // Create helpful error message
  const relativePaths = checkedPaths.map(p => path.relative(process.cwd(), p));
  throw new Error(
    `No thumbnail images found in any of the expected locations:\n` +
    relativePaths.map(p => `  • ${p}`).join('\n') + '\n\n' +
    `To resolve this issue:\n` +
    `  1. Generate thumbnails: bun lorcana thumbnails\n` +
    `  2. Or specify custom path: bun lorcana hash-thumbnails --images-path /path/to/images\n` +
    `  3. Or check if thumbnails exist in a different location\n\n` +
    `Make sure you're running this command from the project root directory.`
  );
}

/**
 * Scan directory for card images and extract card IDs
 */
async function scanForCardImages(imagePath: string): Promise<CardInfo[]> {
  const cards: CardInfo[] = [];

  try {
    const files = await fs.readdir(imagePath);
    const imageFiles = files.filter(file =>
      /\.(jpg|jpeg|png|webp)$/i.test(file)
    );

    for (const file of imageFiles) {
      // Extract card ID from filename (assuming format like "9-0.jpg")
      const cardId = extractCardIdFromFilename(file);
      if (cardId) {
        cards.push({
          id: cardId,
          imagePath: path.join(imagePath, file)
        });
      }
    }
  } catch (error) {
    throw new Error(`Failed to scan image directory: ${error}`);
  }

  return cards;
}

/**
 * Generate ThumbHash from image file
 */
async function generateThumbHashFromImage(imagePath: string): Promise<string | null> {
  try {
    // Load and convert image to RGBA
    const { data, info } = await sharp(imagePath)
      .resize(100, 100, { fit: 'inside', withoutEnlargement: true })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    // Ensure we have RGBA data
    if (info.channels !== 4) {
      throw new Error(`Expected RGBA with 4 channels, got ${info.channels}`);
    }

    // Generate ThumbHash
    const rgba = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const binaryThumbHash = rgbaToThumbHash(info.width, info.height, rgba);

    // Convert to base64
    const thumbHash = Buffer.from(binaryThumbHash).toString('base64');

    return thumbHash;
  } catch (error) {
    logger.warn(`Failed to process image ${imagePath}:`, error);
    return null;
  }
}

/**
 * Show help for the hash-thumbnails command
 */
function showHashThumbnailsHelp(): void {
  console.log('lorcana-cli hash-thumbnails - Generate thumbnail hashes from card images');
  console.log('');
  console.log('Usage:');
  console.log('  bun lorcana hash-thumbnails [options]');
  console.log('');
  console.log('Options:');
  console.log('  --images-path <path>     Use custom image directory');
  console.log('  -f, --force              Regenerate all hashes (ignore existing)');
  console.log('  --dry-run                Preview what would be generated');
  console.log('  -v, --verbose            Enable verbose logging');
  console.log('  -h, --help               Show this help message');
  console.log('');
  console.log('Examples:');
  console.log('  bun lorcana hash-thumbnails                    # Use default thumbnail directory');
  console.log('  bun lorcana hash-thumbnails --force            # Regenerate all hashes');
  console.log('  bun lorcana hash-thumbnails --dry-run          # Preview generation');
  console.log('  bun lorcana hash-thumbnails --images-path /custom/path');
  console.log('');
  console.log('Default Image Sources (in order of preference):');
  console.log('  1. public/lorcana/images/cards/en/thumbnail    (preferred)');
  console.log('  2. public/lorcana/images/cards/en/full          (fallback)');
  console.log('');
  console.log('Output:');
  console.log('  Creates hash-thumbnails.json in processed data directory');
  console.log('  Used by build command to apply hashes to card data');
}

/** Commander factory — description matches the old lorcana-cli registration. */
export function createHashThumbnailsCommand(): Command {
  return rawArgsCommand(
    'hash-thumbnails',
    '[1.4] Generate thumbnail hashes from card images',
    executeHashThumbnailsCommand
  );
}
