/**
 * Generate Thumbnails Command
 *
 * Scans all language directories for full-size card images that are missing
 * their corresponding thumbnail images and generates them automatically using
 * the same dimensions and quality as official API thumbnails.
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

export interface GenerateThumbnailsOptions {
  force?: boolean;
  language?: string;
  'dry-run'?: boolean;
  'min-width'?: string;
  'allow-upscale'?: boolean;
  'quality-report'?: boolean;
  help?: boolean;
}

type Language = 'en' | 'fr' | 'it' | 'de';

export interface ThumbnailTask {
  cardId: string;
  language: Language;
  fullPath: string;
  thumbnailPath: string;
  sourceWidth?: number;
  sourceHeight?: number;
}

interface ProcessingStats {
  generated: number;
  skipped: number;
  failed: number;
  skippedSmall: ThumbnailTask[];
  failedTasks: { task: ThumbnailTask; error: string }[];
}

const THUMBNAIL_TARGET_WIDTH = 367;
const THUMBNAIL_JPEG_QUALITY = 85;
const DEFAULT_MIN_WIDTH = 0; // Allow any size by default

/**
 * Execute the generate thumbnails command
 */
export async function executeGenerateThumbnailsCommand(args: string[]): Promise<void> {
  try {
    // Parse command line arguments with safe error handling
    const options = safeParseArgs<GenerateThumbnailsOptions>({
      args,
      options: {
        force: { type: 'boolean', short: 'f', default: false },
        language: { type: 'string', short: 'l' },
        'dry-run': { type: 'boolean', default: false },
        'min-width': { type: 'string' },
        'allow-upscale': { type: 'boolean', default: false },
        'quality-report': { type: 'boolean', short: 'q', default: false },
        help: { type: 'boolean', short: 'h', default: false }
      },
      allowPositionals: false
    }, showHelp);

    // Show help if requested
    if (options.help) {
      showHelp();
      return;
    }

    const settings = loadSettings();
    const imageDir = path.join(settings.paths.imageDir, 'cards');
    const languages = options.language
      ? [options.language as Language]
      : settings.api.supportedLanguages as Language[];

    const minWidth = options['min-width'] ? parseInt(options['min-width'], 10) : DEFAULT_MIN_WIDTH;

    logger.info('Starting thumbnail generation...');
    logger.info(`Image directory: ${imageDir}`);
    logger.info(`Languages: ${languages.join(', ')}`);
    if (minWidth > 0) {
      logger.info(`Min width: ${minWidth}px (strict mode)`);
    } else {
      logger.info('Min width: any size (permissive mode)');
    }

    if (options['dry-run']) {
      logger.info('DRY RUN MODE - No files will be created');
    }
    if (options.force) {
      logger.info('FORCE MODE - Will regenerate existing thumbnails');
    }
    if (options['allow-upscale']) {
      logger.info('UPSCALE MODE - Will upscale small images');
    }

    // Scan for missing thumbnails
    logger.info('Scanning for missing thumbnails...');
    const allTasks: ThumbnailTask[] = [];

    for (const language of languages) {
      const tasks = await scanLanguageDirectory(imageDir, language, options.force || false);
      allTasks.push(...tasks);
      logger.info(`Found ${tasks.length} missing thumbnails for ${language.toUpperCase()}`);
    }

    if (allTasks.length === 0) {
      logger.info('✅ No missing thumbnails found');
      showNextCommandSuggestions('thumbnails');
      return;
    }

    // Analyze source image quality
    logger.info('Analyzing source image quality...');
    const analyzedTasks = await analyzeImageQuality(allTasks);

    if (options['quality-report']) {
      showQualityReport(analyzedTasks, minWidth);
    }

    // Filter tasks based on quality requirements
    const validTasks = filterValidTasks(analyzedTasks, minWidth, options['allow-upscale'] || false);

    if (validTasks.length === 0) {
      logger.warn('⚠ No valid images to process (all too small or failed analysis)');
      showNextCommandSuggestions('thumbnails');
      return;
    }

    logger.info(`Processing ${validTasks.length} thumbnail(s)...`);

    // Process thumbnails
    const stats = options['dry-run']
      ? await dryRunThumbnails(validTasks)
      : await generateThumbnails(validTasks, imageDir);

    // Show final summary
    showSummary(stats, analyzedTasks.length, minWidth, options);

    // Show suggested next commands (only if we had work to do)
    if (stats.generated > 0 || (stats.generated === 0 && allTasks.length === 0)) {
      showNextCommandSuggestions('thumbnails');
    }

  } catch (error) {
    logger.error('Generate thumbnails command failed:', error);
    process.exit(1);
  }
}

/**
 * Scan a language directory for missing thumbnails
 */
async function scanLanguageDirectory(
  imageDir: string,
  language: Language,
  force: boolean
): Promise<ThumbnailTask[]> {
  const fullDir = path.join(imageDir, language, 'full');
  const thumbnailDir = path.join(imageDir, language, 'thumbnail');

  try {
    // Check if directories exist
    await fs.access(fullDir);
  } catch {
    logger.warn(`Full image directory not found: ${fullDir}`);
    return [];
  }

  const tasks: ThumbnailTask[] = [];
  const fullImages = await fs.readdir(fullDir);

  for (const filename of fullImages) {
    if (!filename.endsWith('.jpg')) continue;

    const cardId = path.basename(filename, '.jpg');
    const fullPath = path.join(fullDir, filename);
    const thumbnailPath = path.join(thumbnailDir, filename);

    // Check if thumbnail exists (unless force mode)
    if (!force) {
      try {
        await fs.access(thumbnailPath);
        continue; // Thumbnail exists, skip
      } catch {
        // Thumbnail doesn't exist, add to tasks
      }
    }

    tasks.push({
      cardId,
      language,
      fullPath,
      thumbnailPath
    });
  }

  return tasks;
}

/**
 * Analyze source image quality and dimensions
 */
async function analyzeImageQuality(tasks: ThumbnailTask[]): Promise<ThumbnailTask[]> {
  const analyzedTasks: ThumbnailTask[] = [];

  for (const task of tasks) {
    try {
      const metadata = await sharp(task.fullPath).metadata();
      analyzedTasks.push({
        ...task,
        sourceWidth: metadata.width,
        sourceHeight: metadata.height
      });
    } catch (error) {
      logger.warn(`Failed to analyze ${task.cardId} [${task.language}]: ${(error as Error).message}`);
      analyzedTasks.push(task); // Add without dimensions (will be filtered out)
    }
  }

  return analyzedTasks;
}

/**
 * Filter tasks based on quality requirements
 */
export function filterValidTasks(
  tasks: ThumbnailTask[],
  minWidth: number,
  allowUpscale: boolean
): ThumbnailTask[] {
  const validTasks: ThumbnailTask[] = [];
  let smallImageCount = 0;

  for (const task of tasks) {
    // Must have dimensions from analysis
    if (!task.sourceWidth || !task.sourceHeight) {
      logger.warn(`⚠ Skipping ${task.cardId} [${task.language}]: Failed to analyze image`);
      continue;
    }

    // Check minimum width requirement (only if minWidth > 0)
    if (minWidth > 0 && task.sourceWidth < minWidth && !allowUpscale) {
      logger.warn(`⚠ Skipping ${task.cardId} [${task.language}]: Too small (${task.sourceWidth}px < ${minWidth}px)`);
      continue;
    }

    // Warn about small images but still process them
    if (task.sourceWidth < THUMBNAIL_TARGET_WIDTH) {
      logger.warn(`⚠ Small image ${task.cardId} [${task.language}]: ${task.sourceWidth}px (ideal: ${THUMBNAIL_TARGET_WIDTH}px+)`);
      smallImageCount++;
    }

    validTasks.push(task);
  }

  if (smallImageCount > 0) {
    logger.info(`📏 Processing ${smallImageCount} small image(s) - thumbnails will maintain original quality`);
  }

  return validTasks;
}

/**
 * Generate thumbnails from valid tasks
 */
async function generateThumbnails(
  tasks: ThumbnailTask[],
  _imageDir: string
): Promise<ProcessingStats> {
  const stats: ProcessingStats = {
    generated: 0,
    skipped: 0,
    failed: 0,
    skippedSmall: [],
    failedTasks: []
  };

  const bar = createProgressBar('Generating', { extra: 'Generated:{generated}, Failed:{failed}' });
  bar.start(tasks.length, 0, { generated: 0, failed: 0 });

  // Process tasks with concurrency limit
  const CONCURRENCY = 5;
  for (let i = 0; i < tasks.length; i += CONCURRENCY) {
    const batch = tasks.slice(i, i + CONCURRENCY);

    const batchPromises = batch.map(async (task) => {
      try {
        // Ensure thumbnail directory exists
        await fs.mkdir(path.dirname(task.thumbnailPath), { recursive: true });

        // Generate thumbnail
        await sharp(task.fullPath)
          .resize({
            width: THUMBNAIL_TARGET_WIDTH,
            fit: 'inside',
            withoutEnlargement: true
          })
          .jpeg({ quality: THUMBNAIL_JPEG_QUALITY })
          .toFile(task.thumbnailPath);

        stats.generated++;
        return { success: true, task };
      } catch (error) {
        stats.failed++;
        const errorMsg = (error as Error).message;
        stats.failedTasks.push({ task, error: errorMsg });
        return { success: false, task, error: errorMsg };
      }
    });

    await Promise.all(batchPromises);
    bar.update(Math.min(i + CONCURRENCY, tasks.length), {
      generated: stats.generated,
      failed: stats.failed
    });
  }

  bar.stop();
  return stats;
}

/**
 * Dry run simulation
 */
async function dryRunThumbnails(tasks: ThumbnailTask[]): Promise<ProcessingStats> {
  const stats: ProcessingStats = {
    generated: tasks.length,
    skipped: 0,
    failed: 0,
    skippedSmall: [],
    failedTasks: []
  };

  logger.info('DRY RUN: Would generate the following thumbnails:');
  for (const task of tasks) {
    const size = task.sourceWidth && task.sourceHeight
      ? `${task.sourceWidth}x${task.sourceHeight}`
      : 'unknown';
    logger.info(`  ${task.cardId} [${task.language}] (${size})`);
  }

  return stats;
}

/**
 * Show quality report
 */
function showQualityReport(tasks: ThumbnailTask[], minWidth: number): void {
  logger.info('📊 Image Quality Analysis:');
  console.log('┌─────────────┬────────────┬──────────────┬────────────┐');
  console.log('│ Card ID     │ Language   │ Source Size  │ Status     │');
  console.log('├─────────────┼────────────┼──────────────┼────────────┤');

  for (const task of tasks) {
    const cardId = task.cardId.padEnd(11);
    const language = task.language.padEnd(10);

    if (!task.sourceWidth || !task.sourceHeight) {
      const sourceSize = 'Failed'.padEnd(12);
      console.log(`│ ${cardId} │ ${language} │ ${sourceSize} │ ❌ Error   │`);
    } else {
      const sourceSize = `${task.sourceWidth}x${task.sourceHeight}`.padEnd(12);
      const status = task.sourceWidth >= minWidth
        ? '✅ Good   '
        : task.sourceWidth >= THUMBNAIL_TARGET_WIDTH
        ? '⚠ Small  '
        : '❌ Too small';
      console.log(`│ ${cardId} │ ${language} │ ${sourceSize} │ ${status} │`);
    }
  }

  console.log('└─────────────┴────────────┴──────────────┴────────────┘');
}

/**
 * Show final summary
 */
function showSummary(
  stats: ProcessingStats,
  totalScanned: number,
  minWidth: number,
  options: GenerateThumbnailsOptions
): void {
  const allowUpscale = options['allow-upscale'] || false;

  logger.info('\n📋 Summary:');

  if (options['dry-run']) {
    logger.info(`📋 DRY RUN: Would generate ${stats.generated} thumbnails`);
  } else {
    logger.info(`✅ Generated: ${stats.generated} thumbnails`);
  }

  const skippedSmall = totalScanned - stats.generated - stats.failed;
  if (skippedSmall > 0) {
    logger.warn(`⚠ Skipped (too small): ${skippedSmall} images (< ${minWidth}px wide)`);
    if (!allowUpscale) {
      logger.info('   Use --allow-upscale to process small images');
    }
  }

  if (stats.failed > 0) {
    logger.error(`❌ Failed: ${stats.failed} images`);
    for (const { task, error } of stats.failedTasks.slice(0, 3)) {
      logger.error(`   ${task.cardId} [${task.language}]: ${error}`);
    }
    if (stats.failedTasks.length > 3) {
      logger.error(`   ... and ${stats.failedTasks.length - 3} more`);
    }
  }

  if (!options['quality-report'] && totalScanned > 5) {
    logger.info('💡 Use --quality-report for detailed size analysis');
  }
}

/**
 * Show help information
 */
function showHelp(): void {
  console.log('lorcana-cli thumbnails - Generate missing thumbnail images from full-size cards');
  console.log('');
  console.log('Usage:');
  console.log('  bun lorcana thumbnails [options]');
  console.log('');
  console.log('Options:');
  console.log('  -f, --force              Regenerate existing thumbnails');
  console.log('  -l, --language <lang>    Process specific language only (en, fr, de, it)');
  console.log('  --dry-run                Show what would be generated without creating files');
  console.log('  --min-width <pixels>     Minimum source width required (default: any size)');
  console.log('  --allow-upscale          Allow upscaling images smaller than target size');
  console.log('  -q, --quality-report     Show detailed size analysis of all source images');
  console.log('  -h, --help               Show this help message');
  console.log('');
  console.log('Examples:');
  console.log('  bun lorcana thumbnails                    # Generate all missing thumbnails');
  console.log('  bun lorcana thumbnails --dry-run          # Preview what would be generated');
  console.log('  bun lorcana thumbnails --quality-report   # Show detailed analysis');
  console.log('  bun lorcana thumbnails -l en --force      # Regenerate all English thumbnails');
  console.log('  bun lorcana thumbnails --allow-upscale    # Allow processing small images');
  console.log('');
  console.log('Thumbnail Specifications:');
  console.log('  Target width: 367px (maintains aspect ratio)');
  console.log('  Format: JPEG with 85% quality');
  console.log('  Expected size: ~367x512px for standard cards');
  console.log('');
  console.log('Quality Control:');
  console.log('  By default, thumbnails are generated for any valid image regardless of size');
  console.log('  Use --min-width to enforce strict quality requirements');
  console.log('  Use --quality-report to analyze source image dimensions before processing');
}

/** Commander factory — description matches the old lorcana-cli registration. */
export function createThumbnailsCommand(): Command {
  return rawArgsCommand(
    'thumbnails',
    '[1.1] Generate missing thumbnail images from full-size cards',
    executeGenerateThumbnailsCommand
  );
}
