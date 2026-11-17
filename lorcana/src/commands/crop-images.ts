/**
 * Crop Images Command
 *
 * Crops card images to extract the illustration area, creating cropped versions.
 * Supports different crop parameters for location cards (rotated 90 degrees) vs
 * regular cards (characters, actions, items).
 *
 * Card types are read from `<outputDir>/cards_all.json` (settings).
 */

import fs from 'fs/promises';
import path from 'path';
import sharp from 'sharp';
import type { Command } from 'commander';
import { loadSettings } from '../config/settings';
import { logger } from '../utils/logger';
import { createProgressBar } from '../utils/progress';
import { showNextCommandSuggestions } from '../utils/nextCommands';
import { safeParseArgs } from '../utils/parseArgsHelper';
import { rawArgsCommand } from './rawArgsCommand';

export interface CropImagesOptions {
  left: string;
  top: string;
  width: string;
  height: string;
  type?: string;
  force?: boolean;
  'dry-run'?: boolean;
  help?: boolean;
}

interface CropTask {
  cardId: string;
  cardType: string;
  fullPath: string;
  croppedPath: string;
}

interface ProcessingStats {
  cropped: number;
  skipped: number;
  failed: number;
  failedTasks: { task: CropTask; error: string }[];
}

interface CardInfo {
  id: string;
  type: string;
}

// Reference dimensions (official API card size)
const REF_WIDTH = 1101;
const REF_HEIGHT = 1536;
// Location cards are rotated - their reference is swapped
const LOC_REF_WIDTH = 1536;
const LOC_REF_HEIGHT = 1101;

const WEBP_QUALITY = 85;
const CONCURRENCY = 5;

/**
 * Scale reference crop values to a source image's actual dimensions.
 * Pure math extracted from the processing loop for testability — identical
 * rounding/validation semantics to the old inline code.
 */
export function scaleCropToImage(
  ref: { left: number; top: number; width: number; height: number },
  baseRef: { width: number; height: number },
  src: { width: number; height: number }
): { cropLeft: number; cropTop: number; cropWidth: number; cropHeight: number } {
  // Scale crop values based on actual image dimensions
  const scaleX = src.width / baseRef.width;
  const scaleY = src.height / baseRef.height;

  const cropLeft = Math.round(ref.left * scaleX);
  const cropTop = Math.round(ref.top * scaleY);
  const cropWidth = Math.round(ref.width * scaleX);
  const cropHeight = Math.round(ref.height * scaleY);

  // Validate crop dimensions
  if (cropLeft + cropWidth > src.width || cropTop + cropHeight > src.height) {
    throw new Error(`Crop area exceeds image bounds: ${src.width}x${src.height}`);
  }

  return { cropLeft, cropTop, cropWidth, cropHeight };
}

/**
 * Load card data to identify card types
 */
async function loadCardTypes(): Promise<Map<string, string>> {
  const settings = loadSettings();
  const cardsPath = path.join(settings.paths.outputDir, 'cards_all.json');
  const cardsData = await fs.readFile(cardsPath, 'utf-8');
  const cards: CardInfo[] = JSON.parse(cardsData);

  const cardTypes = new Map<string, string>();
  for (const card of cards) {
    cardTypes.set(card.id, card.type);
  }
  return cardTypes;
}

/**
 * Execute the crop images command
 */
export async function executeCropImagesCommand(args: string[]): Promise<void> {
  try {
    // Parse command line arguments with safe error handling
    const options = safeParseArgs<CropImagesOptions>({
      args,
      options: {
        left: { type: 'string', default: '0' },
        top: { type: 'string', default: '0' },
        width: { type: 'string' },
        height: { type: 'string' },
        type: { type: 'string', short: 't' },
        force: { type: 'boolean', short: 'f', default: false },
        'dry-run': { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false }
      },
      allowPositionals: false
    }, showHelp);

    // Show help if requested
    if (options.help) {
      showHelp();
      return;
    }

    // Validate required options
    if (!options.width || !options.height) {
      logger.error('Missing required options: --width and --height are required');
      logger.info('Use --help for usage information');
      process.exit(1);
    }

    const refLeft = parseInt(options.left, 10);
    const refTop = parseInt(options.top, 10);
    const refWidth = parseInt(options.width, 10);
    const refHeight = parseInt(options.height, 10);

    // Validate type filter
    const typeFilter = options.type?.toLowerCase();
    if (typeFilter && !['location', 'non-location', 'all'].includes(typeFilter)) {
      logger.error('Invalid --type value. Use: location, non-location, or all');
      process.exit(1);
    }

    // Determine if we're processing locations (rotated) or regular cards
    const isLocationCrop = typeFilter === 'location';
    const baseRefWidth = isLocationCrop ? LOC_REF_WIDTH : REF_WIDTH;
    const baseRefHeight = isLocationCrop ? LOC_REF_HEIGHT : REF_HEIGHT;

    // Calculate reference right/bottom margins
    const refRight = baseRefWidth - refLeft - refWidth;
    const refBottom = baseRefHeight - refTop - refHeight;

    if (refRight < 0 || refBottom < 0) {
      logger.error(`Invalid crop dimensions: crop area exceeds reference image size (${baseRefWidth}x${baseRefHeight})`);
      process.exit(1);
    }

    const settings = loadSettings();
    const imageDir = path.join(settings.paths.imageDir, 'cards');

    // Source from English full images
    const sourceDir = path.join(imageDir, 'en', 'full');

    // Output to shared cropped folder
    const croppedDir = path.join(imageDir, 'cropped');

    logger.info('Starting image cropping...');
    logger.info(`Source directory: ${sourceDir}`);
    logger.info(`Output directory: ${croppedDir}`);
    logger.info(`Card type filter: ${typeFilter || 'all'}`);
    logger.info(`Reference size: ${baseRefWidth}x${baseRefHeight} (${isLocationCrop ? 'location/rotated' : 'standard'})`);
    logger.info(`Crop area: left=${refLeft}, top=${refTop}, width=${refWidth}, height=${refHeight}`);

    if (options['dry-run']) {
      logger.info('DRY RUN MODE - No files will be created');
    }
    if (options.force) {
      logger.info('FORCE MODE - Will regenerate existing cropped images');
    }

    // Load card types
    logger.info('Loading card type data...');
    const cardTypes = await loadCardTypes();
    logger.info(`Loaded ${cardTypes.size} card type mappings`);

    // Count by type
    const locationCount = [...cardTypes.values()].filter(t => t === 'location').length;
    const nonLocationCount = cardTypes.size - locationCount;
    logger.info(`  Locations: ${locationCount}, Non-locations: ${nonLocationCount}`);

    // Ensure cropped directory exists
    if (!options['dry-run']) {
      await fs.mkdir(croppedDir, { recursive: true });
    }

    // Check if source directory exists
    try {
      await fs.access(sourceDir);
    } catch {
      logger.error(`Source directory not found: ${sourceDir}`);
      process.exit(1);
    }

    // Collect all tasks
    const tasks: CropTask[] = [];

    // Get all webp files in source directory
    const files = await fs.readdir(sourceDir);
    const webpFiles = files.filter(f => f.endsWith('.webp'));

    for (const file of webpFiles) {
      const cardId = file.replace('.webp', '');
      const cardType = cardTypes.get(cardId) || 'unknown';

      // Filter by type if specified
      if (typeFilter === 'location' && cardType !== 'location') continue;
      if (typeFilter === 'non-location' && cardType === 'location') continue;

      const fullPath = path.join(sourceDir, file);
      const croppedPath = path.join(croppedDir, file);

      // Skip if cropped already exists (unless force mode)
      if (!options.force) {
        try {
          await fs.access(croppedPath);
          continue; // Skip - already exists
        } catch {
          // File doesn't exist, add to tasks
        }
      }

      tasks.push({
        cardId,
        cardType,
        fullPath,
        croppedPath
      });
    }

    if (tasks.length === 0) {
      logger.info('No images to crop (all already processed or no matching source images found)');
      return;
    }

    logger.info(`Found ${tasks.length} images to crop`);

    if (options['dry-run']) {
      logger.info('DRY RUN: Would crop the following images:');
      for (const task of tasks.slice(0, 10)) {
        logger.info(`  ${task.cardId} (${task.cardType})`);
      }
      if (tasks.length > 10) {
        logger.info(`  ... and ${tasks.length - 10} more`);
      }
      return;
    }

    // Process tasks with progress bar
    const bar = createProgressBar('Cropping', {
      extra: 'Cropped:{cropped}, Skipped:{skipped}, Failed:{failed}'
    });
    bar.start(tasks.length, 0, { cropped: 0, skipped: 0, failed: 0 });

    const stats: ProcessingStats = {
      cropped: 0,
      skipped: 0,
      failed: 0,
      failedTasks: []
    };

    // Process in batches for concurrency control
    for (let i = 0; i < tasks.length; i += CONCURRENCY) {
      const batch = tasks.slice(i, i + CONCURRENCY);
      const batchPromises = batch.map(async (task) => {
        try {
          // Get source image dimensions
          const metadata = await sharp(task.fullPath).metadata();
          const srcWidth = metadata.width || baseRefWidth;
          const srcHeight = metadata.height || baseRefHeight;

          // Scale crop values based on actual image dimensions (throws if out of bounds)
          const { cropLeft, cropTop, cropWidth, cropHeight } = scaleCropToImage(
            { left: refLeft, top: refTop, width: refWidth, height: refHeight },
            { width: baseRefWidth, height: baseRefHeight },
            { width: srcWidth, height: srcHeight }
          );

          // Perform the crop
          await sharp(task.fullPath)
            .extract({
              left: cropLeft,
              top: cropTop,
              width: cropWidth,
              height: cropHeight
            })
            .webp({ quality: WEBP_QUALITY })
            .toFile(task.croppedPath);

          stats.cropped++;
        } catch (error) {
          stats.failed++;
          stats.failedTasks.push({
            task,
            error: error instanceof Error ? error.message : String(error)
          });
        }
      });

      await Promise.all(batchPromises);
      bar.update(Math.min(i + CONCURRENCY, tasks.length), {
        cropped: stats.cropped,
        skipped: stats.skipped,
        failed: stats.failed
      });
    }

    bar.stop();

    // Summary
    logger.info('');
    logger.info('Cropping complete:');
    logger.info(`  Cropped: ${stats.cropped}`);
    logger.info(`  Skipped: ${stats.skipped}`);
    logger.info(`  Failed:  ${stats.failed}`);

    if (stats.failedTasks.length > 0) {
      logger.warn('');
      logger.warn('Failed tasks:');
      for (const { task, error } of stats.failedTasks.slice(0, 10)) {
        logger.warn(`  ${task.cardId}: ${error}`);
      }
      if (stats.failedTasks.length > 10) {
        logger.warn(`  ... and ${stats.failedTasks.length - 10} more`);
      }
    }

    showNextCommandSuggestions('crop');
  } catch (error) {
    logger.error('Crop images failed:', error);
    process.exit(1);
  }
}

function showHelp(): void {
  console.log('lorcana-cli crop - Crop card images to extract illustrations');
  console.log('');
  console.log('Usage:');
  console.log('  bun lorcana crop --width <px> --height <px> [options]');
  console.log('');
  console.log('Required Options:');
  console.log('  --width <px>       Crop width in reference pixels');
  console.log('  --height <px>      Crop height in reference pixels');
  console.log('');
  console.log('Optional:');
  console.log('  --left <px>        Left margin in reference pixels (default: 0)');
  console.log('  --top <px>         Top margin in reference pixels (default: 0)');
  console.log('  -t, --type <type>  Filter by card type: location, non-location, all (default: all)');
  console.log('  -f, --force        Regenerate existing cropped images');
  console.log('  --dry-run          Show what would be done without making changes');
  console.log('  -h, --help         Show this help message');
  console.log('');
  console.log('Reference Sizes:');
  console.log('  Non-location cards: 1101 x 1536 (portrait)');
  console.log('  Location cards:     1536 x 1101 (landscape, rotated 90°)');
  console.log('');
  console.log('Output Directory:');
  console.log('  All cards: /public/lorcana/images/cards/cropped/');
  console.log('');
  console.log('Examples:');
  console.log('  # Crop non-location cards (characters, actions, items)');
  console.log('  bun lorcana crop --type non-location --left 50 --top 50 --width 1001 --height 756');
  console.log('');
  console.log('  # Crop location cards (rotated 90°)');
  console.log('  bun lorcana crop --type location --left 50 --top 50 --width 1436 --height 500');
  console.log('');
  console.log('  # Preview what would be cropped');
  console.log('  bun lorcana crop --type non-location --width 1001 --height 756 --dry-run');
  console.log('');
  console.log('Use the crop-finder tool to determine crop values:');
  console.log('  bun lorcana crop-finder');
}

/** Commander factory — description matches the old lorcana-cli registration. */
export function createCropCommand(): Command {
  return rawArgsCommand(
    'crop',
    '[1.2.5] Crop card images to extract illustrations',
    executeCropImagesCommand
  );
}
