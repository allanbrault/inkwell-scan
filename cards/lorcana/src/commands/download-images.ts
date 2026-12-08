/**
 * Download Images Command (TypeScript)
 *
 * Downloads card images and set images for the Lorcana CLI.
 *
 * Updated behavior: Download EN images for all cards, and for other
 * languages only download images whose URLs differ from EN (skip duplicates).
 * No symlinks/copies are created for duplicates. Set images still download
 * per-language if a URL exists in translations.
 */

import fs from 'fs/promises';
import fscb from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import { pathToFileURL } from 'url';
import sharp from 'sharp';
import type { Command } from 'commander';
import { loadSettings } from '../config/settings';
import { logger } from '../utils/logger';
import { createProgressBar, averageMbps } from '../utils/progress';
import { showNextCommandSuggestions } from '../utils/nextCommands';
import { safeParseArgs } from '../utils/parseArgsHelper';
import { rawArgsCommand } from './rawArgsCommand';

export interface DownloadImagesOptions {
  force?: boolean;
  help?: boolean;
  format?: 'jpg' | 'webp' | 'both';
  webpQuality?: number;
  width?: number; // Max width for full images (default: 1101px, keeps smaller images as-is)
  generateThumbnails?: boolean; // Generate thumbnails from full images
  thumbnailWidth?: number; // Max width for thumbnails (default: 440px)
  thumbnailQuality?: number; // Thumbnail quality (default: 90)
  skipFoilMasks?: boolean; // Skip downloading foil mask images
  foilMaskScale?: number; // Scale factor for foil mask dimensions (0.1–1.0, default 1.0)
  foilMaskQuality?: number; // WebP quality for foil masks (0–100, default 95)
  limit?: number; // Process at most this many download tasks (a trial run)
}

type Language = 'en' | 'fr' | 'it' | 'de' | 'ja' | 'zh';
type ImageType = 'full' | 'thumbnail' | 'set' | 'foil-mask' | 'foil-top-mask' | 'coconut';
const ALL_IMAGE_TYPES: Set<ImageType> = new Set(['full', 'thumbnail', 'set', 'foil-mask', 'foil-top-mask', 'coconut']);

// ============================================================
// Source-image version manifest (old versions are archived, never lost)
// ============================================================
// Maps each DOWNLOADED output image (path relative to settings.paths.imageDir,
// `.jpg`-normalized) to the source URL it came from. Ravensburger embeds a
// content SHA-1 in every image filename, so a changed URL means the card was
// revised (art, rules text, watermark…). When that happens the previous
// file(s) — plus the thumbnail derived from a full image — are MOVED into an
// `archive/` subtree keyed by the old content hash, e.g.
//   public/lorcana/images/cards/en/full/3-98.webp
//     -> public/lorcana/images/cards/archive/en/full/3-98.fa038890.webp
// The archive sits under the same .../images/cards/ prefix as the current
// images, so wherever those are hosted the archived versions stay addressable
// beside them (e.g. lorcana/archive/en/full/3-98.fa038890.webp).
//
// Derived thumbnails (generated from full images, not downloaded) are NOT
// tracked — the full image's URL is the change signal, and its archive step
// carries the old thumbnail along.
//
// Bootstrap: entries are adopted (recorded without archiving) the first time
// an existing file is visited, so a pre-manifest tree is assumed current.
const IMAGE_MANIFEST_FILENAME = 'image-source-manifest.json';
let imageManifest: Record<string, string> = {};
let imageManifestPath = '';
let imageManifestDirty = false;
let archivedVersionCount = 0;
let restoredVersionCount = 0;

export function manifestKey(imageDir: string, filePath: string): string {
  return path.relative(imageDir, filePath).split(path.sep).join('/').replace(/\.webp$/, '.jpg');
}

/**
 * Manifest value for a source URL: just its filename. The RB content SHA-1 is
 * part of the filename, so any content change changes the value — and the
 * manifest (committed to git) stays a third of the size of full URLs.
 */
export function manifestValue(url: string): string {
  return url.split('/').pop() || url;
}

async function loadImageManifest(processedDataDir: string): Promise<void> {
  imageManifestPath = path.join(processedDataDir, IMAGE_MANIFEST_FILENAME);
  try {
    imageManifest = JSON.parse(await fs.readFile(imageManifestPath, 'utf-8'));
  } catch {
    imageManifest = {};
  }
}

async function saveImageManifest(): Promise<void> {
  if (!imageManifestDirty || !imageManifestPath) return;
  await fs.mkdir(path.dirname(imageManifestPath), { recursive: true });
  await fs.writeFile(imageManifestPath, JSON.stringify(imageManifest, null, 1));
  imageManifestDirty = false;
}

/** Short identifier for an old version: the RB content SHA-1 prefix, or a hash of the URL. */
export function oldVersionSuffix(oldUrl: string): string {
  const match = oldUrl.match(/_([0-9a-f]{40})\./i);
  if (match) return match[1]!.slice(0, 8);
  return createHash('sha1').update(oldUrl).digest('hex').slice(0, 8);
}

/** cards/en/full/3-98.webp -> cards/archive/en/full/3-98.<suffix>.webp (same top-level prefix, CDN-visible). */
export function archivePathFor(imageDir: string, filePath: string, suffix: string): string {
  const parts = path.relative(imageDir, filePath).split(path.sep);
  const ext = path.extname(filePath);
  const base = path.basename(filePath, ext);
  return path.join(imageDir, parts[0]!, 'archive', ...parts.slice(1, -1), `${base}.${suffix}${ext}`);
}

/**
 * Move every on-disk representation of an image (.jpg/.webp, and for full
 * images the derived thumbnail) into the archive tree before a new version
 * overwrites it. Idempotent: if this old version was already archived, the
 * current copy is simply removed so the new download can land.
 */
export async function archiveOldVersions(imageDir: string, filePath: string, oldUrl: string, isFullImage: boolean): Promise<void> {
  const suffix = oldVersionSuffix(oldUrl);
  const candidates = ['.jpg', '.webp'].map(ext => filePath.replace(/\.(jpg|webp)$/, ext));
  if (isFullImage) {
    const thumbBase = filePath.replace(/\/full(-[^/]+)?\//, (_m, variant) => `/thumbnail${variant || ''}/`);
    candidates.push(...['.jpg', '.webp'].map(ext => thumbBase.replace(/\.(jpg|webp)$/, ext)));
  }
  for (const existing of candidates) {
    if (!fscb.existsSync(existing)) continue;
    const dest = archivePathFor(imageDir, existing, suffix);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    if (fscb.existsSync(dest)) {
      await fs.unlink(existing);
      continue;
    }
    await fs.rename(existing, dest);
    archivedVersionCount++;
    logger.info(`  Archived old version: ${path.relative(imageDir, dest)}`);
  }
}

/**
 * Generate a full image's derived thumbnail if it isn't already on disk.
 * Returns true when one was written. Shared by the up-to-date path and the
 * archive-restore path, which both land a full image without a thumbnail.
 */
async function ensureDerivedThumbnail(fullPath: string, thumbnailWidth: number, thumbnailQuality: number): Promise<boolean> {
  const thumbnailPath = fullPath.replace(/\/full(-[^/]+)?\//, (_m, suffix) => `/thumbnail${suffix || ''}/`).replace(/\.jpg$/, '.webp');
  if (fscb.existsSync(thumbnailPath)) return false;
  const webpSource = fullPath.replace(/\.jpg$/, '.webp');
  const source = fscb.existsSync(webpSource) ? webpSource : fullPath;
  if (!fscb.existsSync(source)) return false;

  await ensureDir(thumbnailPath);
  const meta = await sharp(source).metadata();
  if ((meta.width || 0) > thumbnailWidth) {
    await sharp(source)
      .resize(thumbnailWidth, null, { fit: 'inside', kernel: 'lanczos3', withoutEnlargement: true })
      .webp({ quality: thumbnailQuality })
      .toFile(thumbnailPath);
  } else {
    await sharp(source).webp({ quality: thumbnailQuality }).toFile(thumbnailPath);
  }
  return true;
}

/**
 * Inverse of archiveOldVersions: the archive doubles as a version cache. If
 * the version a card now points at was archived by an earlier run — a source
 * that flip-flopped between providers, or a revision that got reverted — move
 * it back instead of re-downloading it. Returns true when the primary file was
 * restored; only then are its derived files (a full image's thumbnail) brought
 * back too, since those were generated from that exact version.
 *
 * Never clobbers a file that is still on disk; the caller archives the old
 * version first, which is what frees the path.
 */
export async function restoreArchivedVersion(imageDir: string, filePath: string, newValue: string, isFullImage: boolean): Promise<boolean> {
  const suffix = oldVersionSuffix(newValue);
  const moveBack = async (target: string): Promise<boolean> => {
    const archived = archivePathFor(imageDir, target, suffix);
    if (!fscb.existsSync(archived) || fscb.existsSync(target)) return false;
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.rename(archived, target);
    restoredVersionCount++;
    return true;
  };

  let restored = false;
  for (const target of ['.jpg', '.webp'].map(ext => filePath.replace(/\.(jpg|webp)$/, ext))) {
    if (await moveBack(target)) restored = true;
  }
  if (!restored || !isFullImage) return restored;

  const thumbBase = filePath.replace(/\/full(-[^/]+)?\//, (_m, variant) => `/thumbnail${variant || ''}/`);
  for (const target of ['.jpg', '.webp'].map(ext => thumbBase.replace(/\.(jpg|webp)$/, ext))) {
    await moveBack(target);
  }
  return true;
}

/**
 * Existence check that also treats a CHANGED source URL as "not up to date",
 * so the type gets re-enumerated and the per-file logic can archive+refresh.
 * Files with no manifest entry are adopted as current (bootstrap).
 * Pass no URL for derived files (generated thumbnails) — existence only.
 */
function imageUpToDate(imageDir: string, basePath: string, url: string | undefined, format: 'jpg' | 'webp' | 'both'): boolean {
  if (!checkFileExists(basePath, format)) return false;
  if (!url) return true;
  const key = manifestKey(imageDir, basePath);
  const stored = imageManifest[key];
  if (stored === undefined) {
    imageManifest[key] = manifestValue(url);
    imageManifestDirty = true;
    return true;
  }
  return stored === manifestValue(url);
}

interface FormattedCard {
  id: string;
  image_url: string;
  image_small_url: string;
}

interface DownloadTask {
  url: string;
  filePath: string;
  type: ImageType;
  language: Language;
  cardId?: string;
  setId?: string | number;
  sourceFilePath?: string; // for symlink/copy
  duplicate?: boolean;
}

interface CardClone {
  cloneFrom: string;
  identifier: string;
  variants: string[];
  rarity: string;
  images: Record<string, string | null>;
}

export async function executeDownloadImagesCommand(args: string[]): Promise<void> {
  const opts = safeParseArgs<DownloadImagesOptions>({
    args,
    options: {
      force: { type: 'boolean', short: 'f', default: false },
      help: { type: 'boolean', short: 'h', default: false },
      format: { type: 'string', default: 'webp' }, // Changed default to webp
      webpQuality: { type: 'string', default: '85' },
      width: { type: 'string', default: '1101' }, // Default max width for full images
      generateThumbnails: { type: 'boolean', default: true }, // Default to true
      thumbnailWidth: { type: 'string', default: '440' }, // Default max width for thumbnails
      thumbnailQuality: { type: 'string', default: '85' },
      skipFoilMasks: { type: 'boolean', default: false },
      foilMaskScale: { type: 'string', default: '1.0' },
      foilMaskQuality: { type: 'string', default: '95' },
      limit: { type: 'string' },
    },
    allowPositionals: false,
  }, showHelp);

  // Parse and validate format option
  const format = opts.format as 'jpg' | 'webp' | 'both';
  if (!['jpg', 'webp', 'both'].includes(format)) {
    logger.error(`Invalid format: ${opts.format}. Must be 'jpg', 'webp', or 'both'.`);
    return;
  }

  // Parse and validate WebP quality
  const webpQuality = parseInt(String(opts.webpQuality), 10);
  if (isNaN(webpQuality) || webpQuality < 0 || webpQuality > 100) {
    logger.error(`Invalid webp-quality: ${opts.webpQuality}. Must be 0-100.`);
    return;
  }

  // Parse and validate width option
  const width = parseInt(String(opts.width || '1101'), 10);
  if (isNaN(width) || width <= 0 || width > 10000) {
    logger.error(`Invalid width: ${opts.width}. Must be > 0 and <= 10000 pixels.`);
    return;
  }

  // Parse thumbnail options
  const generateThumbnails = opts.generateThumbnails !== false; // Default true
  const thumbnailWidth = parseInt(String(opts.thumbnailWidth || '440'), 10);
  if (isNaN(thumbnailWidth) || thumbnailWidth <= 0 || thumbnailWidth > 10000) {
    logger.error(`Invalid thumbnail-width: ${opts.thumbnailWidth}. Must be > 0 and <= 10000 pixels.`);
    return;
  }

  const thumbnailQuality = parseInt(String(opts.thumbnailQuality || '90'), 10);
  if (isNaN(thumbnailQuality) || thumbnailQuality < 0 || thumbnailQuality > 100) {
    logger.error(`Invalid thumbnail-quality: ${opts.thumbnailQuality}. Must be 0-100.`);
    return;
  }

  // Parse and validate foil mask scale
  const foilMaskScale = parseFloat(String(opts.foilMaskScale || '1.0'));
  if (isNaN(foilMaskScale) || foilMaskScale < 0.1 || foilMaskScale > 1.0) {
    logger.error(`Invalid foilMaskScale: ${opts.foilMaskScale}. Must be 0.1-1.0.`);
    return;
  }

  // Parse and validate foil mask quality
  const foilMaskQuality = parseInt(String(opts.foilMaskQuality || '95'), 10);
  if (isNaN(foilMaskQuality) || foilMaskQuality < 0 || foilMaskQuality > 100) {
    logger.error(`Invalid foilMaskQuality: ${opts.foilMaskQuality}. Must be 0-100.`);
    return;
  }

  // Parse the optional task cap (a trial run: the first N downloads only)
  let limit: number | undefined;
  if (opts.limit !== undefined) {
    limit = parseInt(String(opts.limit), 10);
    if (isNaN(limit) || limit <= 0) {
      logger.error(`Invalid limit: ${opts.limit}. Must be a positive integer.`);
      return;
    }
  }

  if (opts.help) {
    showHelp();
    return;
  }

  const settings = loadSettings();
  await loadImageManifest(settings.paths.processedDataDir);
  const coconutImageOverrides = await loadCoconutImageOverrides(settings.configFiles.coconutImageOverrides);
  const GAME_ID = 'lorcana';
  const CARDS_OUTPUT_DIR = path.join(settings.paths.imageDir, 'cards');
  const SETS_OUTPUT_DIR = path.join(settings.paths.imageDir, 'sets');
  const languages = [...settings.api.supportedLanguages] as Language[];
  const CONCURRENCY = 10;

  // Auto-detect external languages from raw data files. ZH has two possible
  // sources (Yantootech + iyingdi); presence of either enables the language.
  const externalLangs: Array<{ lang: Language; files: string[] }> = [
    { lang: 'ja', files: ['catalog_ja.json'] },
    { lang: 'zh', files: ['catalog_zh.json', 'catalog_zh_iyingdi.json'] },
  ];
  for (const { lang, files } of externalLangs) {
    const found = files.find(f => fscb.existsSync(path.join(settings.paths.rawDataDir, f)));
    if (found && !languages.includes(lang)) {
      languages.push(lang);
      logger.info(`Auto-detected ${lang.toUpperCase()} language from ${found}`);
    }
  }

  logger.info(`Starting optimized multi-language image download for ${GAME_ID}...`);
  logger.info(`Cards output directory: ${CARDS_OUTPUT_DIR}`);
  logger.info(`Sets output directory: ${SETS_OUTPUT_DIR}`);
  logger.info(`Concurrent downloads: ${CONCURRENCY}`);
  logger.info(`Languages: ${languages.join(', ')}`);

  // Process card clones FIRST (before existence check) - generates missing thumbnails and symlinks
  // This ensures clone images are always processed even if regular images already exist
  await processCloneImages(CARDS_OUTPUT_DIR, languages);

  // External languages that use normalized catalog format instead of Ravensburger format
  const EXTERNAL_LANGUAGES: Set<Language> = new Set(['ja', 'zh']);

  let missingTypes: Set<ImageType>;

  if (!opts.force) {
    missingTypes = await checkImagesExist(CARDS_OUTPUT_DIR, SETS_OUTPUT_DIR, languages, format, EXTERNAL_LANGUAGES, settings);
    if (missingTypes.size === 0) {
      // Adopted manifest entries (first manifest-aware run) still need saving.
      await saveImageManifest();
      logger.info('Card and set images already exist, match their source URLs, and appear complete.');
      logger.info('Use --force to re-download all images.');
      showNextCommandSuggestions('images');
      return;
    }
    logger.info(`Missing image types: ${[...missingTypes].join(', ')}`);
    logger.info('Starting download for missing types...');
  } else {
    missingTypes = new Set(ALL_IMAGE_TYPES);
    logger.info('Force download requested - downloading all images...');
  }

  // Apply --skipFoilMasks flag
  if (opts.skipFoilMasks) {
    missingTypes.delete('foil-mask');
    missingTypes.delete('foil-top-mask');
    logger.info('Skipping foil mask downloads (--skipFoilMasks)');
    if (missingTypes.size === 0) {
      logger.info('Nothing left to download after applying skip flags.');
      showNextCommandSuggestions('images');
      return;
    }
  }

  // Load sets data for set image downloads
  const setsData = await loadSetsData();

  // Load cards for all languages
  const allCardsData: Record<Language, FormattedCard[]> = {} as any;
  for (const language of languages) {
    if (EXTERNAL_LANGUAGES.has(language)) {
      // Load from normalized external catalog format
      const extCards = await loadExternalCatalog(language, settings);
      if (extCards.length > 0) {
        allCardsData[language] = extCards;
        logger.info(`Found ${extCards.length} cards for ${language} (external catalog)`);
      }
    } else {
      logger.info(`Loading cached catalog for language: ${language}`);
      const data = await loadRawCatalog(language);
      if (!data || !data.cards) {
        logger.warn(`Missing or invalid raw catalog for ${language}. Run 'bun lorcana fetch' first.`);
        continue;
      }
      const cards = processAllCards(data);
      logger.info(`Found ${cards.length} cards for ${language}`);
      allCardsData[language] = cards;
    }
  }

  // Build tasks: download EN for all, and other languages only if URL differs from EN
  let totalDownloadTasks: DownloadTask[] = [];
  const duplicateStats: { total: number; byLanguage: Record<string, number> } = { total: 0, byLanguage: {} };

  const englishFullUrls = new Set<string>();
  const englishThumbUrls = new Set<string>();
  if (allCardsData['en']) {
    for (const card of allCardsData['en']) {
      if (card.image_url) englishFullUrls.add(card.image_url);
      if (card.image_small_url) englishThumbUrls.add(card.image_small_url);
    }
  }

  // Track seen card IDs per language to avoid duplicates (API sometimes returns same card_identifier twice)
  const seenCardIds: Record<string, Set<string>> = {};
  for (const lang of languages) {
    seenCardIds[lang] = new Set();
  }

  // Build card image tasks only if full or thumbnail images are needed
  // When generateThumbnails is true, full tasks also generate thumbnails,
  // so we need full tasks if either full or thumbnail is missing
  const needsFullTasks = missingTypes.has('full') || (missingTypes.has('thumbnail') && generateThumbnails);
  const needsThumbTasks = missingTypes.has('thumbnail') && !generateThumbnails;

  if (needsFullTasks || needsThumbTasks) {
    // English tasks
    if (allCardsData['en']) {
      logger.info('Processing English cards...');
      let enDuplicates = 0;
      for (const card of allCardsData['en']) {
        // Skip duplicate card IDs within the same language
        if (seenCardIds['en']!.has(card.id)) {
          enDuplicates++;
          continue;
        }
        seenCardIds['en']!.add(card.id);

        if (needsFullTasks) {
          const fullPath = path.join(CARDS_OUTPUT_DIR, 'en', 'full', `${card.id}.jpg`);
          totalDownloadTasks.push({ url: card.image_url, filePath: fullPath, type: 'full', language: 'en', cardId: card.id });
        }
        if (needsThumbTasks) {
          const thumbPath = path.join(CARDS_OUTPUT_DIR, 'en', 'thumbnail', `${card.id}.jpg`);
          totalDownloadTasks.push({ url: card.image_small_url, filePath: thumbPath, type: 'thumbnail', language: 'en', cardId: card.id });
        }
      }
      if (enDuplicates > 0) {
        logger.info(`  Skipped ${enDuplicates} duplicate card ID(s) in EN`);
      }
    }

    // Other languages: add tasks only for URLs not present in English (for Ravensburger)
    // External languages (JP, ZH) always create tasks — different CDNs, no EN dedup
    for (const language of languages.filter(l => l !== 'en')) {
      const cards = allCardsData[language];
      if (!cards) continue;
      duplicateStats.byLanguage[language] = 0;
      let langDuplicates = 0;
      const isExternal = EXTERNAL_LANGUAGES.has(language);
      logger.info(`Processing ${language} cards${isExternal ? ' (external source, no EN dedup)' : ' with EN deduplication'}...`);
      for (const card of cards) {
        // Skip duplicate card IDs within the same language
        if (seenCardIds[language]!.has(card.id)) {
          langDuplicates++;
          continue;
        }
        seenCardIds[language]!.add(card.id);

        if (needsFullTasks) {
          if (!isExternal && card.image_url && englishFullUrls.has(card.image_url)) {
            duplicateStats.total++;
            duplicateStats.byLanguage[language]! += 1;
          } else if (card.image_url) {
            const fullPath = path.join(CARDS_OUTPUT_DIR, language, 'full', `${card.id}.jpg`);
            totalDownloadTasks.push({ url: card.image_url, filePath: fullPath, type: 'full', language, cardId: card.id });
          }
        }
        if (needsThumbTasks) {
          if (!isExternal && card.image_small_url && englishThumbUrls.has(card.image_small_url)) {
            duplicateStats.total++;
            duplicateStats.byLanguage[language]! += 1;
          } else if (card.image_small_url) {
            const thumbPath = path.join(CARDS_OUTPUT_DIR, language, 'thumbnail', `${card.id}.jpg`);
            totalDownloadTasks.push({ url: card.image_small_url, filePath: thumbPath, type: 'thumbnail', language, cardId: card.id });
          }
        }
      }
      if (langDuplicates > 0) {
        logger.info(`  Skipped ${langDuplicates} duplicate card ID(s) in ${language}`);
      }
    }
  }

  // Variant full images (alt-art foil printings — Set 12 Snow White / Seven Dwarfs etc.)
  // Per-language, deduped against EN URL set. External catalogs (ja/zh) do not expose variants.
  let variantImageTaskCount = 0;
  if (needsFullTasks) {
    logger.info('Processing variant full images (alt-art foils)...');
    const enVariantUrls = new Set<string>();

    for (const language of languages) {
      if (EXTERNAL_LANGUAGES.has(language)) continue;
      const rawCatalog = await loadRawCatalog(language);
      if (!rawCatalog) continue;
      const variantImages = extractVariantFullImages(rawCatalog);

      if (language === 'en') {
        for (const v of variantImages) {
          enVariantUrls.add(v.url);
          totalDownloadTasks.push({
            url: v.url,
            filePath: path.join(CARDS_OUTPUT_DIR, 'en', `full-${v.variant}`, `${v.cardId}.jpg`),
            type: 'full',
            language: 'en' as Language,
            cardId: v.cardId,
          });
          variantImageTaskCount++;
        }
      } else {
        for (const v of variantImages) {
          if (enVariantUrls.has(v.url)) continue;
          totalDownloadTasks.push({
            url: v.url,
            filePath: path.join(CARDS_OUTPUT_DIR, language, `full-${v.variant}`, `${v.cardId}.jpg`),
            type: 'full',
            language,
            cardId: v.cardId,
          });
          variantImageTaskCount++;
        }
      }
    }
    logger.info(`Found ${variantImageTaskCount} variant full images to download`);
  }

  // Set images
  const setDownloadTasks: DownloadTask[] = [];
  if (missingTypes.has('set') && setsData.length > 0) {
    logger.info('Processing set images...');
    for (const set of setsData) {
      for (const language of languages) {
        const url = set.translations?.[language]?.image_url;
        if (url && typeof url === 'string' && url.startsWith('http')) {
          const setImagePath = path.join(SETS_OUTPUT_DIR, language, `${set.id}.jpg`);
          setDownloadTasks.push({ url, filePath: setImagePath, type: 'set', language, setId: set.id });
        }
      }
    }
    logger.info(`Found ${setDownloadTasks.length} set images to download`);
    totalDownloadTasks = totalDownloadTasks.concat(setDownloadTasks);
  }

  // Foil mask tasks — per language, with EN dedup
  let foilMaskTaskCount = 0;
  if (missingTypes.has('foil-mask')) {
    logger.info('Processing foil mask images...');
    const enFoilMaskUrls = new Set<string>();

    for (const language of languages) {
      const rawCatalog = await loadRawCatalog(language);
      if (!rawCatalog) continue;
      const foilMasks = extractFoilMasks(rawCatalog);

      if (language === 'en') {
        for (const mask of foilMasks) {
          enFoilMaskUrls.add(mask.maskUrl);
          totalDownloadTasks.push({
            url: mask.maskUrl,
            filePath: path.join(CARDS_OUTPUT_DIR, 'en', 'foil-masks', `${mask.cardId}.jpg`),
            type: 'foil-mask', language: 'en' as Language, cardId: mask.cardId,
          });
          foilMaskTaskCount++;
        }
      } else {
        for (const mask of foilMasks) {
          if (!enFoilMaskUrls.has(mask.maskUrl)) {
            totalDownloadTasks.push({
              url: mask.maskUrl,
              filePath: path.join(CARDS_OUTPUT_DIR, language, 'foil-masks', `${mask.cardId}.jpg`),
              type: 'foil-mask', language, cardId: mask.cardId,
            });
            foilMaskTaskCount++;
          }
        }
      }
    }
    logger.info(`Found ${foilMaskTaskCount} foil mask images to download`);
  }

  // Top layer masks — per language, with EN dedup
  let topMaskTaskCount = 0;
  if (missingTypes.has('foil-top-mask')) {
    logger.info('Processing foil top-layer mask images...');
    const enTopMaskUrls = new Set<string>();

    for (const language of languages) {
      const rawCatalog = await loadRawCatalog(language);
      if (!rawCatalog) continue;
      const foilMasks = extractFoilMasks(rawCatalog);

      if (language === 'en') {
        for (const mask of foilMasks) {
          if (mask.topMaskUrl) {
            enTopMaskUrls.add(mask.topMaskUrl);
            totalDownloadTasks.push({
              url: mask.topMaskUrl,
              filePath: path.join(CARDS_OUTPUT_DIR, 'en', 'foil-top-masks', `${mask.cardId}.jpg`),
              type: 'foil-top-mask', language: 'en' as Language, cardId: mask.cardId,
            });
            topMaskTaskCount++;
          }
        }
      } else {
        for (const mask of foilMasks) {
          if (mask.topMaskUrl && !enTopMaskUrls.has(mask.topMaskUrl)) {
            totalDownloadTasks.push({
              url: mask.topMaskUrl,
              filePath: path.join(CARDS_OUTPUT_DIR, language, 'foil-top-masks', `${mask.cardId}.jpg`),
              type: 'foil-top-mask', language, cardId: mask.cardId,
            });
            topMaskTaskCount++;
          }
        }
      }
    }
    logger.info(`Found ${topMaskTaskCount} foil top-layer mask images to download`);
  }

  // [Format Coconut] images — detail / thumbnail / settings-thumbnail per card.
  // They live under cards/{lang}/coconut/ rather than a sibling top-level dir so
  // they inherit every rule keyed on that prefix (the `.gitignore` entry for
  // public/lorcana/images/cards/*, and image hosting that rewrites paths
  // matching /{gameId}/images/cards/).
  //
  // Coconut filenames are the SHA-1 of the image bytes, so a non-EN locale that
  // serves the same hash is byte-identical and is skipped (build-cards points
  // those translations at the EN asset).
  let coconutTaskCount = 0;
  if (missingTypes.has('coconut')) {
    logger.info('Processing [Format Coconut] images...');
    const enCoconutHashes = new Set<string>();

    for (const language of languages) {
      if (EXTERNAL_LANGUAGES.has(language)) continue;
      const rawCatalog = await loadRawCatalog(language);
      const coconutCards = extractCoconutImages(rawCatalog);
      if (language === 'en') {
        const { applied, stale } = applyCoconutImageOverrides(coconutCards, coconutImageOverrides, settings.paths.sourceImagesDir);
        if (applied.length > 0) logger.info(`  Local coconut faces (coconut-image-overrides.json): ${applied.join(', ')}`);
        for (const num of stale) {
          logger.warn(`  Coconut ${num}: the catalog now serves a new image, remove its entry from coconut-image-overrides.json`);
        }
      }

      for (const entry of coconutCards) {
        for (const asset of entry.assets) {
          if (language === 'en') {
            enCoconutHashes.add(asset.hash);
          } else if (enCoconutHashes.has(asset.hash)) {
            duplicateStats.total++;
            duplicateStats.byLanguage[language] = (duplicateStats.byLanguage[language] ?? 0) + 1;
            continue;
          }
          totalDownloadTasks.push({
            url: asset.url,
            filePath: path.join(CARDS_OUTPUT_DIR, language, 'coconut', asset.kind, `${entry.id}.jpg`),
            type: 'coconut',
            language,
            cardId: entry.id,
          });
          coconutTaskCount++;
        }
      }
    }
    logger.info(`Found ${coconutTaskCount} coconut images to download`);
  }

  // --limit: keep the first N tasks. English full images come first, in
  // catalog order, which is also cards_all.json's order.
  if (limit !== undefined && totalDownloadTasks.length > limit) {
    logger.info(`Limiting to the first ${limit} of ${totalDownloadTasks.length} images (--limit)`);
    totalDownloadTasks = totalDownloadTasks.slice(0, limit);
    setDownloadTasks.splice(0, setDownloadTasks.length, ...setDownloadTasks.filter(t => totalDownloadTasks.includes(t)));
  }

  logger.info(`Starting processing of ${totalDownloadTasks.length} total images...`);
  logger.info(`- Card images (including unique non-EN): ${totalDownloadTasks.length - setDownloadTasks.length}`);
  logger.info(`- Set images: ${setDownloadTasks.length}`);
  logger.info(`- Skipped duplicates vs EN: ${duplicateStats.total}`);
  logger.info('This will create card images in:');
  for (const language of languages) {
    logger.info(`- ${path.join(CARDS_OUTPUT_DIR, language, 'full')}/`);
    logger.info(`- ${path.join(CARDS_OUTPUT_DIR, language, 'thumbnail')}/`);
  }
  if (setDownloadTasks.length > 0) {
    logger.info('This will create set images in:');
    for (const language of languages) {
      logger.info(`- ${path.join(SETS_OUTPUT_DIR, language)}/`);
    }
  }

  const bar = createProgressBar('Downloading', { showMbps: true });
  bar.start(totalDownloadTasks.length, 0, { downloaded: 0, failed: 0, mbps: '0.00' });

  const startTime = Date.now();
  const result = await downloadWithLimit(totalDownloadTasks, CONCURRENCY, (delta) => {
    const mbps = averageMbps(delta.bytesSoFar, startTime);
    bar.update(delta.processedSoFar, {
      downloaded: delta.downloadedSoFar,
      failed: delta.failedSoFar,
      mbps,
    });
  }, { forceOverwrite: opts.force, format, webpQuality, width, generateThumbnails, thumbnailWidth, thumbnailQuality, foilMaskScale, foilMaskQuality, imageDir: settings.paths.imageDir });
  const endTime = Date.now();
  bar.stop();

  logger.info('Processing completed!');
  await saveImageManifest();

  logger.info(`Total files processed: ${totalDownloadTasks.length}`);
  logger.info(`- Downloaded: ${result.downloaded} files`);
  if (restoredVersionCount > 0) {
    logger.info(`- Restored from archive: ${restoredVersionCount} file(s) (previously archived version, no re-download)`);
  }
  if (archivedVersionCount > 0) {
    logger.info(`- Archived old versions: ${archivedVersionCount} file(s) (under */archive/, kept so old URLs keep resolving)`);
  }
  // No symlinks/copies are created in the new logic
  logger.info(`Total time: ${((endTime - startTime) / 1000).toFixed(2)} seconds`);
  logger.info(`Average: ${(totalDownloadTasks.length / ((endTime - startTime) / 1000)).toFixed(2)} files/second`);

  // Show suggested next commands
  showNextCommandSuggestions('images');
}

function showHelp() {
  console.log('lorcana-cli images - Download card and set images with smart WebP conversion');
  console.log('');
  console.log('Usage:');
  console.log('  bun lorcana images [options]');
  console.log('');
  console.log('NEW DEFAULTS (optimized workflow):');
  console.log('  - Format: WebP (was: jpg)');
  console.log('  - Max width: 1101px for full images (keeps smaller images as-is)');
  console.log('  - Generate thumbnails: true (from full images at 440px width)');
  console.log('  - Clone cards: Processed automatically (JPG thumbnails + symlinks)');
  console.log('  - Result: Downloads full JPEGs, converts to WebP@1101px, generates WebP thumbnails@440px');
  console.log('');
  console.log('Options:');
  console.log('  --force, -f                  Force re-download all images even if they exist');
  console.log('  --format <format>            Image format: jpg, webp, or both (default: webp)');
  console.log('  --webpQuality <num>          WebP quality 0-100 for full images (default: 90)');
  console.log('  --width <pixels>             Max width for full images (default: 1101px)');
  console.log('                               Images smaller than this are kept as-is');
  console.log('  --generateThumbnails         Generate thumbnails from full images (default: true)');
  console.log('  --thumbnailWidth <pixels>    Max width for thumbnails (default: 440px)');
  console.log('  --thumbnailQuality <num>     Thumbnail WebP quality (default: 90)');
  console.log('  --skipFoilMasks              Skip downloading foil mask images');
  console.log('  --foilMaskScale <num>        Scale factor for foil mask dimensions 0.1-1.0 (default: 1.0)');
  console.log('                               CSS mask-size:cover handles any resolution, so smaller is fine');
  console.log('  --foilMaskQuality <num>      WebP quality for foil masks 0-100 (default: 95)');
  console.log('  --limit <n>                  Process only the first n images (a trial run)');
  console.log('  --help, -h                   Show help');
  console.log('');
  console.log('Examples:');
  console.log('  # Use smart defaults (RECOMMENDED)');
  console.log('  bun lorcana images');
  console.log('');
  console.log('  # Download as JPEG only (legacy)');
  console.log('  bun lorcana images --format=jpg --generateThumbnails=false');
  console.log('');
  console.log('  # Custom full size and thumbnail size');
  console.log('  bun lorcana images --width=1500 --thumbnailWidth=600');
  console.log('');
  console.log('  # Smaller foil masks for reduced bandwidth');
  console.log('  bun lorcana images --foilMaskScale=0.5 --foilMaskQuality=90');
}

export function getImageExtensions(format: 'jpg' | 'webp' | 'both'): string[] {
  if (format === 'both') return ['.jpg', '.webp'];
  return format === 'webp' ? ['.webp'] : ['.jpg'];
}

function checkFileExists(basePath: string, format: 'jpg' | 'webp' | 'both'): boolean {
  const exts = getImageExtensions(format);
  if (format === 'both') {
    // For 'both', require BOTH files to exist
    return exts.every(ext => fscb.existsSync(basePath.replace(/\.(jpg|webp)$/, ext)));
  } else {
    // For single format, check that format
    return exts.some(ext => fscb.existsSync(basePath.replace(/\.(jpg|webp)$/, ext)));
  }
}

async function checkImagesExist(cardsDir: string, setsDir: string, languages: Language[], format: 'jpg' | 'webp' | 'both', externalLanguages: Set<Language>, settings: ReturnType<typeof loadSettings>): Promise<Set<ImageType>> {
  const missingTypes = new Set<ImageType>();
  const imageDirRoot = settings.paths.imageDir;
  const coconutImageOverrides = await loadCoconutImageOverrides(settings.configFiles.coconutImageOverrides);
  // Downloaded images compare against their manifest URL too, so a REVISED
  // card (new content hash in the source URL) re-enters the pipeline and gets
  // archived + refreshed. Derived thumbnails stay existence-only.
  const upToDate = (basePath: string, url?: string) => imageUpToDate(imageDirRoot, basePath, url, format);

  // Helper: load cards for any language (Ravensburger or external)
  async function loadCardsForLang(lang: Language): Promise<FormattedCard[]> {
    if (externalLanguages.has(lang)) {
      return loadExternalCatalog(lang, settings);
    }
    const data = await loadRawCatalog(lang);
    if (!data?.cards) return [];
    return processAllCards(data);
  }

  try {
    logger.info('Checking expected card and set images from cached catalogs...');

    // Load EN catalog
    const enData = await loadRawCatalog('en');
    if (!enData || !enData.cards) {
      logger.warn(`  Raw catalog not found for en. Run 'bun lorcana fetch'.`);
      return new Set(ALL_IMAGE_TYPES);
    }
    const enCards = processAllCards(enData);
    const englishFullUrls = new Set<string>(enCards.map(c => c.image_url).filter(Boolean));
    const englishThumbUrls = new Set<string>(enCards.map(c => c.image_small_url).filter(Boolean));

    // --- Check full images ---
    {
      const fullDir = path.join(cardsDir, 'en', 'full');
      if (!fscb.existsSync(fullDir)) {
        missingTypes.add('full');
      } else {
        for (const card of enCards) {
          if (!upToDate(path.join(fullDir, `${card.id}.jpg`), card.image_url)) {
            missingTypes.add('full');
            break;
          }
        }
      }
      // Check non-EN full images (only if EN passed — short-circuit)
      if (!missingTypes.has('full')) {
        for (const lang of languages.filter(l => l !== 'en')) {
          const isExternal = externalLanguages.has(lang);
          const cards = await loadCardsForLang(lang);
          for (const card of cards) {
            // External languages always need their own images (no EN dedup)
            if (isExternal || (card.image_url && !englishFullUrls.has(card.image_url))) {
              if (!upToDate(path.join(cardsDir, lang, 'full', `${card.id}.jpg`), card.image_url)) {
                missingTypes.add('full');
                break;
              }
            }
          }
          if (missingTypes.has('full')) break;
        }
      }
      // Check variant full images (alt-art foils) — short-circuit on first miss
      if (!missingTypes.has('full')) {
        const enVariantUrls = new Set<string>();
        for (const lang of languages) {
          if (externalLanguages.has(lang)) continue;
          const rawCatalog = await loadRawCatalog(lang);
          if (!rawCatalog) continue;
          const variantImages = extractVariantFullImages(rawCatalog);
          for (const v of variantImages) {
            if (lang === 'en') {
              enVariantUrls.add(v.url);
            } else if (enVariantUrls.has(v.url)) {
              continue;
            }
            if (!upToDate(path.join(cardsDir, lang, `full-${v.variant}`, `${v.cardId}.jpg`), v.url)) {
              missingTypes.add('full');
              break;
            }
          }
          if (missingTypes.has('full')) break;
        }
      }
    }

    // --- Check thumbnail images ---
    {
      const thumbDir = path.join(cardsDir, 'en', 'thumbnail');
      if (!fscb.existsSync(thumbDir)) {
        missingTypes.add('thumbnail');
      } else {
        for (const card of enCards) {
          if (!checkFileExists(path.join(thumbDir, `${card.id}.jpg`), format)) {
            missingTypes.add('thumbnail');
            break;
          }
        }
      }
      if (!missingTypes.has('thumbnail')) {
        for (const lang of languages.filter(l => l !== 'en')) {
          const isExternal = externalLanguages.has(lang);
          const cards = await loadCardsForLang(lang);
          for (const card of cards) {
            if (isExternal || (card.image_small_url && !englishThumbUrls.has(card.image_small_url))) {
              if (!checkFileExists(path.join(cardsDir, lang, 'thumbnail', `${card.id}.jpg`), format)) {
                missingTypes.add('thumbnail');
                break;
              }
            }
          }
          if (missingTypes.has('thumbnail')) break;
        }
      }
    }

    // --- Check set images ---
    {
      const setsData = await loadSetsData();
      for (const set of setsData) {
        if (missingTypes.has('set')) break;
        for (const lang of languages) {
          const url = set.translations?.[lang]?.image_url;
          if (url && typeof url === 'string' && url.startsWith('http')) {
            if (!upToDate(path.join(setsDir, lang, `${set.id}.jpg`), url)) {
              missingTypes.add('set');
              break;
            }
          }
        }
      }
    }

    // --- Check foil mask and foil top-layer mask images ---
    {
      const enFoilMaskUrlsCheck = new Set<string>();
      const enTopMaskUrlsCheck = new Set<string>();

      for (const lang of languages) {
        if (missingTypes.has('foil-mask') && missingTypes.has('foil-top-mask')) break;
        const rawCatalog = await loadRawCatalog(lang);
        if (!rawCatalog) continue;
        const foilMasks = extractFoilMasks(rawCatalog);

        if (lang === 'en') {
          for (const mask of foilMasks) {
            enFoilMaskUrlsCheck.add(mask.maskUrl);
            if (!missingTypes.has('foil-mask')) {
              if (!upToDate(path.join(cardsDir, 'en', 'foil-masks', `${mask.cardId}.jpg`), mask.maskUrl)) {
                missingTypes.add('foil-mask');
              }
            }
            if (mask.topMaskUrl) {
              enTopMaskUrlsCheck.add(mask.topMaskUrl);
              if (!missingTypes.has('foil-top-mask')) {
                if (!upToDate(path.join(cardsDir, 'en', 'foil-top-masks', `${mask.cardId}.jpg`), mask.topMaskUrl)) {
                  missingTypes.add('foil-top-mask');
                }
              }
            }
          }
        } else {
          for (const mask of foilMasks) {
            if (!missingTypes.has('foil-mask') && !enFoilMaskUrlsCheck.has(mask.maskUrl)) {
              if (!upToDate(path.join(cardsDir, lang, 'foil-masks', `${mask.cardId}.jpg`), mask.maskUrl)) {
                missingTypes.add('foil-mask');
              }
            }
            if (!missingTypes.has('foil-top-mask') && mask.topMaskUrl && !enTopMaskUrlsCheck.has(mask.topMaskUrl)) {
              if (!upToDate(path.join(cardsDir, lang, 'foil-top-masks', `${mask.cardId}.jpg`), mask.topMaskUrl)) {
                missingTypes.add('foil-top-mask');
              }
            }
            if (missingTypes.has('foil-mask') && missingTypes.has('foil-top-mask')) break;
          }
        }
      }
    }

    // --- Check [Format Coconut] images ---
    {
      const enCoconutHashes = new Set<string>();
      for (const lang of languages) {
        if (missingTypes.has('coconut')) break;
        if (externalLanguages.has(lang)) continue;
        const rawCatalog = await loadRawCatalog(lang);
        const coconutCards = extractCoconutImages(rawCatalog);
        if (lang === 'en') applyCoconutImageOverrides(coconutCards, coconutImageOverrides, settings.paths.sourceImagesDir);
        for (const entry of coconutCards) {
          for (const asset of entry.assets) {
            if (lang === 'en') {
              enCoconutHashes.add(asset.hash);
            } else if (enCoconutHashes.has(asset.hash)) {
              continue;
            }
            if (!upToDate(path.join(cardsDir, lang, 'coconut', asset.kind, `${entry.id}.jpg`), asset.url)) {
              missingTypes.add('coconut');
              break;
            }
          }
          if (missingTypes.has('coconut')) break;
        }
      }
    }

    if (missingTypes.size > 0) {
      logger.info(`  Missing image types: ${[...missingTypes].join(', ')}`);
    } else {
      logger.info('  All expected images exist on disk');
    }

    return missingTypes;
  } catch (e: any) {
    logger.warn(`  Error checking images: ${e.message}`);
    return new Set(ALL_IMAGE_TYPES);
  }
}

export function processAllCards(data: any): FormattedCard[] {
  const types = ['characters', 'actions', 'items', 'locations', 'songs'];
  const out: FormattedCard[] = [];
  for (const key of types) {
    const arr = data.cards?.[key];
    if (!Array.isArray(arr)) continue;
    for (const card of arr) {
      try {
        const id = generateCardId(card.card_identifier || '', card.name, card.culture_invariant_id);
        out.push({ id, image_url: card.variants?.[0]?.detail_image_url || '', image_small_url: card.thumbnail_url || '' });
      } catch (e) {
        logger.warn(`Error processing card ${card.card_identifier}: ${(e as Error).message}`);
      }
    }
  }
  return out;
}

/**
 * Extract variant full images (alt-art foil printings — variants whose
 * detail_image_url differs from variants[0]). Returns one entry per
 * differing non-base variant.
 */
export function extractVariantFullImages(data: any): { cardId: string; variant: string; url: string }[] {
  const types = ['characters', 'actions', 'items', 'locations', 'songs'];
  const out: { cardId: string; variant: string; url: string }[] = [];
  for (const key of types) {
    const arr = data.cards?.[key];
    if (!Array.isArray(arr)) continue;
    for (const card of arr) {
      try {
        const id = generateCardId(card.card_identifier || '', card.name, card.culture_invariant_id);
        const variants = card.variants || [];
        if (variants.length < 2) continue;
        const baseUrl = variants[0]?.detail_image_url;
        if (!baseUrl) continue;
        for (let i = 1; i < variants.length; i++) {
          const v = variants[i];
          if (!v?.foil_type || v.foil_type === 'None') continue;
          if (!v.detail_image_url || v.detail_image_url === baseUrl) continue;
          const variantKey = String(v.foil_type)
            .replace(/([A-Z])/g, '_$1')
            .toLowerCase()
            .replace(/^_/, '');
          out.push({ cardId: id, variant: variantKey, url: v.detail_image_url });
        }
      } catch {
        /* skip */
      }
    }
  }
  return out;
}

/**
 * [Format Coconut] image assets from a raw catalog.
 *
 * The catalog serves three images per coconut card. Their filenames are
 * `<number>_<sha1>.jpg`, so the number gives us a stable id and the sha1 gives
 * us an exact cross-locale dedup key.
 */
export function extractCoconutImages(data: any): {
  id: string;
  assets: { kind: 'full' | 'thumbnail' | 'settings'; url: string; hash: string }[];
}[] {
  const entries = data?.coconut_cards;
  if (!Array.isArray(entries)) return [];

  const out: { id: string; assets: { kind: 'full' | 'thumbnail' | 'settings'; url: string; hash: string }[] }[] = [];
  for (const entry of entries) {
    const sources: { kind: 'full' | 'thumbnail' | 'settings'; url: unknown }[] = [
      { kind: 'full', url: entry?.card_detail_url },
      { kind: 'thumbnail', url: entry?.card_thumbnail_url },
      { kind: 'settings', url: entry?.settings_thumbnail_url },
    ];

    let id: string | null = null;
    const assets: { kind: 'full' | 'thumbnail' | 'settings'; url: string; hash: string }[] = [];
    for (const source of sources) {
      if (typeof source.url !== 'string' || !source.url.startsWith('http')) continue;
      const file = source.url.split('/').pop() ?? '';
      const match = file.match(/^(\d{3})_([0-9a-f]+)\./);
      if (!match) {
        logger.warn(`Unexpected coconut image filename, skipping: ${file}`);
        continue;
      }
      id ??= `coconut-${match[1]}`;
      assets.push({ kind: source.kind, url: source.url, hash: match[2]! });
    }

    if (id && assets.length > 0) out.push({ id, assets });
  }
  return out;
}

type CoconutImageEntry = ReturnType<typeof extractCoconutImages>[number];
type CoconutAssetKind = CoconutImageEntry['assets'][number]['kind'];

/** config/coconut-image-overrides.json entry, keyed by the 3-digit coconut number. */
export interface CoconutImageOverride {
  /** Catalog full-image filename this override replaces. Once the catalog serves another, it stops applying. */
  replaces: string;
  /** Replacement filenames under <sourceImagesDir>/coconut/en/<kind>/ (`<number>_<sha1>.jpg`). */
  files: Partial<Record<CoconutAssetKind, string>>;
  note?: string;
}

export async function loadCoconutImageOverrides(file: string): Promise<Record<string, CoconutImageOverride>> {
  try {
    const parsed = JSON.parse(await fs.readFile(file, 'utf-8'));
    return (parsed?.cards ?? {}) as Record<string, CoconutImageOverride>;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw e;
  }
}

/**
 * Point the EN assets of revised coconut cards at committed local faces while
 * the catalog still serves the stale image (`replaces`). Only the URL changes:
 * the dedup `hash` stays the catalog's, so other locales serving that same
 * stale file keep deduping onto the EN asset. Returns the numbers whose
 * override no longer applies because the catalog moved on (remove those entries).
 */
export function applyCoconutImageOverrides(
  entries: CoconutImageEntry[],
  overrides: Record<string, CoconutImageOverride>,
  sourceImagesDir: string,
): { applied: string[]; stale: string[] } {
  const applied: string[] = [];
  const stale: string[] = [];
  for (const entry of entries) {
    const num = entry.id.replace(/^coconut-/, '');
    const override = overrides[num];
    if (!override) continue;
    const full = entry.assets.find(a => a.kind === 'full');
    if (!full || manifestValue(full.url) !== override.replaces) {
      stale.push(num);
      continue;
    }
    for (const asset of entry.assets) {
      const file = override.files[asset.kind];
      if (!file) continue;
      asset.url = pathToFileURL(path.join(sourceImagesDir, 'coconut', 'en', asset.kind, file)).href;
    }
    applied.push(num);
  }
  return { applied, stale };
}

export function extractFoilMasks(data: any): { cardId: string; maskUrl: string; topMaskUrl: string | null }[] {
  const types = ['characters', 'actions', 'items', 'locations', 'songs'];
  const out: { cardId: string; maskUrl: string; topMaskUrl: string | null }[] = [];
  const seen = new Set<string>();
  for (const key of types) {
    const arr = data.cards?.[key];
    if (!Array.isArray(arr)) continue;
    for (const card of arr) {
      try {
        const id = generateCardId(card.card_identifier || '', card.name, card.culture_invariant_id);
        if (seen.has(id)) continue;
        for (const variant of (card.variants || [])) {
          if (!variant.foil_type || variant.foil_type === 'None' || !variant.foil_mask_url) continue;
          seen.add(id);
          out.push({ cardId: id, maskUrl: variant.foil_mask_url, topMaskUrl: variant.foil_top_layer_mask_url || null });
          break;
        }
      } catch { /* skip */ }
    }
  }
  return out;
}

export function generateCardId(identifier: string, name?: string, cultureInvariantId?: number): string {
  let baseId = '';

  let m = identifier.match(/^(\d+TFC)\s+[A-Z]{2}\s+(\d+)\/([A-Z]\d+)$/);
  if (m) {
    const tfc = m[1];
    const cardNumber = m[2];
    const specialSet = m[3];
    baseId = `${tfc}-${specialSet}-${cardNumber}`;
  }
  if (!baseId) {
    m = identifier.match(/^(\d+[a-z]?)\/(?:\d+)\s+[A-Z]{2}\s+Q(\d+)$/);
    if (m) {
      const cardNumber = m[1];
      const questNum = m[2];
      baseId = `Q${questNum}-${cardNumber}`;
    }
  }
  if (!baseId) {
    // Special-set code allows multiple leading letters (e.g. PD1), not just one,
    // and a trailing number is optional — "DIS" has none, unlike P1/D23/CC1/PD1.
    // MUST stay in sync with generateCardId() in build-cards.ts: a mismatch means
    // the built card points at an image filename this script never wrote (404).
    m = identifier.match(/^(\d+[A-Za-z]?)\/(?:(\d+)|([A-Z]+\d*))\s+[A-Z]{2}\s+(\d+)$/);
    if (m) {
      const cardNumber = m[1];
      const specialSet = m[3] || null;
      const setNumber = m[4];
      baseId = specialSet ? `${setNumber}-${specialSet}-${cardNumber}` : `${setNumber}-${cardNumber}`;
    }
  }

  // Same fallback as build-cards.ts: a card published without a number (the
  // quest3 Vine Tendril is "EN Q3") is keyed by its culture_invariant_id, so the
  // image lands under the id the built card points at.
  if (!baseId && cultureInvariantId != null) baseId = String(cultureInvariantId);
  if (!baseId) {
    throw new Error(`Invalid card identifier format: ${identifier}`);
  }

  // Special case: English-only Vaiana promo card (26/P2 EN 7 with name "Vaiana")
  // This is a unique European-English print where the card uses "Vaiana" instead of "Moana"
  // We append -V to distinguish it from the regular Moana version (7-P2-26)
  if (identifier === '26/P2 EN 7' && name === 'Vaiana') {
    return `${baseId}-V`;
  }

  return baseId;
}

async function loadSetsData(): Promise<any[]> {
  const settings = loadSettings();
  const setsPath = path.join(settings.paths.outputDir, 'sets_all.json');
  try {
    const content = await fs.readFile(setsPath, 'utf-8');
    const json = JSON.parse(content);
    logger.info(`Loaded ${json.length} sets from sets_all.json`);
    return Array.isArray(json) ? json : [];
  } catch {
    logger.warn('sets_all.json not found, skipping set image downloads');
    return [];
  }
}

async function loadRawCatalog(language: string): Promise<any | null> {
  const settings = loadSettings();
  const filePath = path.join(settings.paths.rawDataDir, `catalog_${language}.json`);
  try {
    const text = await fs.readFile(filePath, 'utf-8');
    const json = JSON.parse(text);
    // Some files may wrap the data
    return json?.data || json;
  } catch {
    return null;
  }
}

/**
 * Load external catalog (ja/zh) in normalized format and return as FormattedCard[]
 */
async function loadExternalCatalog(language: string, settings: ReturnType<typeof loadSettings>): Promise<FormattedCard[]> {
  // ZH pulls from two sources; iyingdi is more current and takes precedence per card_id.
  const files = language === 'zh'
    ? ['catalog_zh.json', 'catalog_zh_iyingdi.json']
    : [`catalog_${language}.json`];

  const byId = new Map<string, FormattedCard>();
  let anyLoaded = false;

  for (const file of files) {
    const filePath = path.join(settings.paths.rawDataDir, file);
    try {
      const text = await fs.readFile(filePath, 'utf-8');
      const json = JSON.parse(text);
      if (!json.cards || !Array.isArray(json.cards)) continue;
      anyLoaded = true;
      for (const c of json.cards as Array<{ card_id: string; image_url?: string; image_small_url?: string }>) {
        if (!c.image_url) continue;
        // Later files in the list override earlier ones
        byId.set(c.card_id, {
          id: c.card_id,
          image_url: c.image_url,
          image_small_url: c.image_small_url || '',
        });
      }
    } catch {
      // File doesn't exist or is invalid — try next
    }
  }

  if (!anyLoaded) {
    logger.warn(`External catalog not found for ${language}. Run 'bun lorcana fetch --source ${language === 'ja' ? 'jp' : 'zh'}' first.`);
    return [];
  }
  return [...byId.values()];
}

async function ensureDir(filePath: string) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
}

type ProgressDelta = {
  processedSoFar: number;
  downloadedSoFar: number;
  failedSoFar: number;
  bytesSoFar: number;
};


async function downloadWithLimit(
  tasks: DownloadTask[],
  concurrency: number,
  onProgress?: (delta: ProgressDelta) => void,
  options?: {
    forceOverwrite?: boolean;
    format?: 'jpg' | 'webp' | 'both';
    webpQuality?: number;
    width?: number;
    generateThumbnails?: boolean;
    thumbnailWidth?: number;
    thumbnailQuality?: number;
    foilMaskScale?: number;
    foilMaskQuality?: number;
    imageDir?: string;
  }
) {
  let downloaded = 0;
  let failed = 0;
  let processed = 0;
  let downloadedBytes = 0;
  const results: Array<{ ok: boolean; path: string }> = [];
  const force = options?.forceOverwrite === true;
  const format = options?.format || 'webp';
  const webpQuality = options?.webpQuality || 90;
  const width = options?.width || 1101;
  const generateThumbnails = options?.generateThumbnails !== false; // Default true
  const thumbnailWidth = options?.thumbnailWidth || 440;
  const thumbnailQuality = options?.thumbnailQuality || 90;
  const foilMaskScale = options?.foilMaskScale ?? 1.0;
  const foilMaskQuality = options?.foilMaskQuality || 95;
  const imageDir = options?.imageDir || loadSettings().paths.imageDir;

  for (let i = 0; i < tasks.length; i += concurrency) {
    const batch = tasks.slice(i, i + concurrency);
    const batchResults = await Promise.all(batch.map(async (task) => {
      try {
        await ensureDir(task.filePath);

        // Determine target file path(s) based on format
        const webpPath = task.filePath.replace(/\.jpg$/, '.webp');

        const key = manifestKey(imageDir, task.filePath);
        const storedUrl = imageManifest[key];
        const newValue = manifestValue(task.url);
        const fileExists = checkFileExists(task.filePath, format);

        // A different stored source filename means Ravensburger revised this
        // image — archive the old version (and, for full images, its derived
        // thumbnail) before the new one lands. Old versions are never lost.
        if (fileExists && storedUrl !== undefined && storedUrl !== newValue) {
          await archiveOldVersions(imageDir, task.filePath, storedUrl, task.type === 'full');
        }

        // A version this card previously pointed at is still in the archive, so
        // a flip-flop (a source that regressed and was corrected, a reverted
        // revision) costs a rename rather than a re-download.
        if (!force && (!fileExists || storedUrl !== newValue)
            && await restoreArchivedVersion(imageDir, task.filePath, newValue, task.type === 'full')) {
          imageManifest[key] = newValue;
          imageManifestDirty = true;
          if (generateThumbnails && task.type === 'full' && (format === 'webp' || format === 'both')) {
            if (await ensureDerivedThumbnail(task.filePath, thumbnailWidth, thumbnailQuality)) downloaded++;
          }
          return { ok: true, path: task.filePath };
        }

        // Skip if exists and the source URL is unchanged (a file with no
        // manifest entry is adopted as current) unless forcing re-download
        if (!force && fileExists && (storedUrl === undefined || storedUrl === newValue)) {
          if (storedUrl === undefined) {
            imageManifest[key] = newValue;
            imageManifestDirty = true;
          }
          // Full image exists but thumbnail may still need generating
          if (generateThumbnails && task.type === 'full' && (format === 'webp' || format === 'both')) {
            if (await ensureDerivedThumbnail(task.filePath, thumbnailWidth, thumbnailQuality)) downloaded++;
          }
          return { ok: true, path: task.filePath };
        }


        // Download JPEG via fetch (with TLS override for Yantootech CDN)
        const fetchOptions: RequestInit = {};
        if (task.url.includes('card.yantootech.com')) {
          // @ts-expect-error bun-specific TLS option
          fetchOptions.tls = { rejectUnauthorized: false };
        }
        const res = await fetch(task.url, fetchOptions);
        if (!res.ok) throw new Error(`HTTP ${res.status}: ${task.url}`);
        const ab = await res.arrayBuffer();
        const buf = Buffer.from(ab);

        // Write JPEG (needed even if converting to WebP)
        await fs.writeFile(task.filePath, buf);
        downloadedBytes += buf.length;
        downloaded++;

        // Convert to WebP if needed
        if (format === 'webp' || format === 'both') {
          const isFoilMask = task.type === 'foil-mask' || task.type === 'foil-top-mask';

          if (isFoilMask) {
            // Foil masks: optionally downscale (CSS mask-size:cover handles any resolution)
            if (foilMaskScale < 1.0) {
              const maskMeta = await sharp(task.filePath).metadata();
              const origWidth = maskMeta.width || 0;
              const scaledWidth = Math.round(origWidth * foilMaskScale);
              if (origWidth > 0 && scaledWidth > 0) {
                await sharp(task.filePath)
                  .resize(scaledWidth, null, { fit: 'inside', kernel: 'lanczos3', withoutEnlargement: true })
                  .webp({ quality: foilMaskQuality })
                  .toFile(webpPath);
              } else {
                await sharp(task.filePath)
                  .webp({ quality: foilMaskQuality })
                  .toFile(webpPath);
              }
            } else {
              // Scale 1.0: just convert format at configured quality
              await sharp(task.filePath)
                .webp({ quality: foilMaskQuality })
                .toFile(webpPath);
            }
          } else {
            const sharpInstance = sharp(task.filePath);
            const metadata = await sharpInstance.metadata();
            const currentWidth = metadata.width || 0;

            // Smart resize: only if image is LARGER than target width
            if (currentWidth > width) {
              await sharpInstance
                .resize(width, null, {
                  fit: 'inside', // Maintain aspect ratio
                  kernel: 'lanczos3', // High-quality downsampling
                  withoutEnlargement: true, // Never enlarge
                })
                .webp({ quality: webpQuality })
                .toFile(webpPath);
            } else {
              // Image is smaller or equal to target, just convert format
              await sharpInstance
                .webp({ quality: webpQuality })
                .toFile(webpPath);
            }

            // Generate thumbnail from full image if requested
            if (generateThumbnails && task.type === 'full') {
              const thumbnailPath = task.filePath.replace(/\/full(-[^/]+)?\//, (_m, suffix) => `/thumbnail${suffix || ''}/`).replace(/\.jpg$/, '.webp');
              await ensureDir(thumbnailPath);

              const thumbMetadata = await sharp(task.filePath).metadata();
              const thumbCurrentWidth = thumbMetadata.width || 0;

              // Smart resize: only if image is LARGER than target width
              if (thumbCurrentWidth > thumbnailWidth) {
                await sharp(task.filePath)
                  .resize(thumbnailWidth, null, {
                    fit: 'inside',
                    kernel: 'lanczos3',
                    withoutEnlargement: true,
                  })
                  .webp({ quality: thumbnailQuality })
                  .toFile(thumbnailPath);
              } else {
                // Image is smaller, just convert format
                await sharp(task.filePath)
                  .webp({ quality: thumbnailQuality })
                  .toFile(thumbnailPath);
              }
            }
          }

          // Delete JPEG if format is 'webp' only (not 'both')
          if (format === 'webp') {
            await fs.unlink(task.filePath);
          }
        }

        if (imageManifest[key] !== newValue) {
          imageManifest[key] = newValue;
          imageManifestDirty = true;
        }

        return { ok: true, path: task.filePath };
      } catch (e) {
        failed++;
        logger.warn(`Failed processing ${task.type} ${task.language} ${task.cardId || task.setId || ''}: ${(e as Error).message}`);
        return { ok: false, path: task.filePath };
      } finally {
        processed++;
        onProgress?.({
          processedSoFar: processed,
          downloadedSoFar: downloaded,
          failedSoFar: failed,
          bytesSoFar: downloadedBytes,
        });
      }
    }));
    results.push(...batchResults);
  }
  return { results, downloaded };
}

/**
 * Load card clones from configuration
 */
async function loadCardClones(): Promise<CardClone[]> {
  const settings = loadSettings();
  try {
    const data = await fs.readFile(settings.configFiles.cardClones, 'utf-8');
    const parsed = JSON.parse(data);

    // Look for clones array or use the parsed data if it's already an array
    return Array.isArray(parsed) ? parsed : (parsed.clones || []);
  } catch (error) {
    logger.warn('Failed to load card clones, continuing without them:', error);
    return [];
  }
}


/**
 * Process card clones for image download/generation
 * Clone images follow the same pattern as regular cards:
 * - Read source images from committed source-images directory (JPG or WebP)
 * - Convert to WebP full-size (1101px max) at output directory
 * - Generate WebP thumbnail (440px max) at output directory
 *
 * Source images are stored in: <dataDir>/source-images/cards/{lang}/
 * Output images go to: public/lorcana/images/cards/{lang}/full/ and /thumbnail/
 */
async function processCloneImages(cardsOutputDir: string, languages: Language[]): Promise<void> {
  logger.info('Processing card clone images...');

  const settings = loadSettings();
  const sourceImagesDir = settings.paths.sourceImagesDir;

  const cardClones = await loadCardClones();
  if (cardClones.length === 0) {
    logger.info('No card clones found to process');
    return;
  }

  logger.info(`Found ${cardClones.length} card clone(s) to process`);
  logger.info(`Source images directory: ${sourceImagesDir}`);
  let processed = 0;
  let thumbnailsGenerated = 0;

  for (const clone of cardClones) {
    const generatedId = generateCardId(clone.identifier);
    logger.info(`Processing clone: ${clone.cloneFrom} -> ${generatedId} (${clone.identifier})`);

    for (const [lang, imageUrl] of Object.entries(clone.images)) {
      const language = lang as Language;
      if (!languages.includes(language)) {
        continue; // Skip unsupported languages
      }

      const outputFullPath = path.join(cardsOutputDir, language, 'full', `${generatedId}.webp`);
      const outputThumbPath = path.join(cardsOutputDir, language, 'thumbnail', `${generatedId}.webp`);

      // Handle manual images (null URL) - look in source-images directory
      if (imageUrl === null) {
        // Check for source file in committed source-images directory (prefer JPG over WebP)
        const sourceJpgPath = path.join(sourceImagesDir, 'cards', language, `${generatedId}.jpg`);
        const sourceWebpPath = path.join(sourceImagesDir, 'cards', language, `${generatedId}.webp`);

        const sourceJpgExists = fscb.existsSync(sourceJpgPath);
        const sourceWebpExists = fscb.existsSync(sourceWebpPath);

        // Determine source file (prefer JPG for better quality conversion)
        let sourceFile: string | null = null;
        let sourceFormat: string | null = null;

        if (sourceJpgExists) {
          sourceFile = sourceJpgPath;
          sourceFormat = 'JPG';
        } else if (sourceWebpExists) {
          sourceFile = sourceWebpPath;
          sourceFormat = 'WebP';
        }

        // Fallback: check output directory for backward compatibility (legacy manual images)
        if (!sourceFile) {
          const legacyJpgPath = path.join(cardsOutputDir, language, 'full', `${generatedId}.jpg`);
          const legacyWebpPath = path.join(cardsOutputDir, language, 'full', `${generatedId}.webp`);

          if (fscb.existsSync(legacyJpgPath)) {
            sourceFile = legacyJpgPath;
            sourceFormat = 'JPG (legacy)';
            logger.info(`  → Found legacy source at output dir - consider moving to source-images/`);
          } else if (fscb.existsSync(legacyWebpPath)) {
            sourceFile = legacyWebpPath;
            sourceFormat = 'WebP (legacy)';
            logger.info(`  → Found legacy source at output dir - consider moving to source-images/`);
          }
        }

        if (sourceFile) {
          logger.info(`✓ Clone ${generatedId} [${language}]: Found source image (${sourceFormat})`);

          // Generate WebP full image at output directory
          if (!fscb.existsSync(outputFullPath)) {
            try {
              await ensureDir(outputFullPath);

              // Generate WebP at 1101px max width (smart resize)
              const metadata = await sharp(sourceFile).metadata();
              const currentWidth = metadata.width || 0;

              if (currentWidth > 1101) {
                await sharp(sourceFile)
                  .resize(1101, null, {
                    fit: 'inside',
                    kernel: 'lanczos3',
                    withoutEnlargement: true,
                  })
                  .webp({ quality: 90 })
                  .toFile(outputFullPath);
              } else {
                // Image is smaller, just convert format
                await sharp(sourceFile)
                  .webp({ quality: 90 })
                  .toFile(outputFullPath);
              }

              logger.info(`  → Generated WebP full image: ${outputFullPath}`);
            } catch (e) {
              logger.warn(`  → Failed to generate WebP full: ${(e as Error).message}`);
            }
          } else {
            logger.info(`  → WebP full image already exists`);
          }

          // Generate WebP thumbnail from source file if it doesn't exist
          if (!fscb.existsSync(outputThumbPath)) {
            try {
              await ensureDir(outputThumbPath);

              // Generate WebP thumbnail at 440px max width (smart resize)
              const metadata = await sharp(sourceFile).metadata();
              const currentWidth = metadata.width || 0;

              if (currentWidth > 440) {
                await sharp(sourceFile)
                  .resize(440, null, {
                    fit: 'inside',
                    kernel: 'lanczos3',
                    withoutEnlargement: true,
                  })
                  .webp({ quality: 85 })
                  .toFile(outputThumbPath);
              } else {
                // Image is smaller, just convert format
                await sharp(sourceFile)
                  .webp({ quality: 85 })
                  .toFile(outputThumbPath);
              }

              thumbnailsGenerated++;
              logger.info(`  → Generated WebP thumbnail: ${outputThumbPath}`);
            } catch (e) {
              logger.warn(`  → Failed to generate thumbnail: ${(e as Error).message}`);
            }
          } else {
            logger.info(`  → WebP thumbnail already exists`);
          }
          processed++;
        } else {
          logger.warn(`⚠ Clone ${generatedId} [${language}]: Manual source image needed at:`);
          logger.warn(`    ${sourceJpgPath} (preferred)`);
          logger.warn(`    or ${sourceWebpPath}`);
        }
      }
      // Handle URL-based images (future use)
      else if (typeof imageUrl === 'string' && imageUrl.startsWith('http')) {
        logger.info(`✓ Clone ${generatedId} [${language}]: URL provided: ${imageUrl}`);
        logger.warn(`  → URL-based clone download not yet implemented`);
        // TODO: Add to download queue if needed in the future
      }
    }
  }

  logger.info('Finished processing card clone images');
  logger.info(`  Processed: ${processed} manual clones`);
  logger.info(`  Generated: ${thumbnailsGenerated} WebP thumbnails`);
}

/** Commander factory — description matches the old lorcana-cli registration. */
export function createImagesCommand(): Command {
  return rawArgsCommand(
    'images',
    '[1.2] Download card and set images with dedupe',
    executeDownloadImagesCommand
  );
}
