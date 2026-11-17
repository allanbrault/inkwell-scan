/**
 * Build Cards Command
 * 
 * This command processes raw API data to generate the final cards_all.json file
 * that matches the output of the existing PHP import script. It applies manual
 * overrides and additions, handles translations, and processes images.
 */

import fs from 'fs/promises';
import path from 'path';
import type { Command } from 'commander';
import { rawArgsCommand } from './rawArgsCommand';
import { logger, loadSettings } from '../utils/index';
import type { LorcanaSettings } from '../config/settings';
import { showNextCommandSuggestions } from '../utils/nextCommands';
import { safeParseArgs } from '../utils/parseArgsHelper';
import { generateDiff, formatDiffOutput, promptForConfirmation } from '../utils/diffGenerator';
import { loadImageVersionManifest, stampImageVersions } from '../utils/imageVersion';
import { EMPTY_MARKETPLACE, loadExtensions, type MarketplaceMapper } from '../extensions';

export interface BuildCommandOptions {
  'output-suffix'?: string;
  'dry-run'?: boolean;
  'skip-confirmation'?: boolean;
  'yes'?: boolean;
  'verbose'?: boolean;
  'allow-translation-loss'?: boolean;
}

export interface CardOverride {
  [cardId: string]: Partial<ProcessedCard>;
}

/**
 * One official errata to printed card text (config/card-errata.json).
 * `printed` / `corrected` are substrings of `translations[lang].rules_text`,
 * so an unrelated upstream reword elsewhere in the text doesn't break them.
 */
export interface CardErratum {
  cards: string[];
  source: string;
  texts: Record<string, { printed: string; corrected: string }>;
}

export interface CardErrataResult {
  /** "<cardId>/<lang>" pairs patched this build. */
  applied: string[];
  /** Upstream already carries the corrected wording: the entry can be removed. */
  upstream: string[];
  /** Neither wording found: upstream reworded the text, review the entry. */
  missing: string[];
}

export interface CardClone {
  cloneFrom: string;
  identifier: string;
  variants: string[];
  rarity: string;
  images: Record<string, string | null>;
}

export interface HashData {
  generated_at: string;
  source_path: string;
  hashes: Record<string, string>;
}

export interface FoilInfo {
  type: string;
}

export interface ProcessedCard {
  id: string;
  full_id: string;
  sort_number: number;
  set_rotation_state: string;
  cost: number;
  strength?: number;
  willpower?: number;
  quest_value?: number;
  move_cost?: number | null;
  author?: string;
  type: string;
  colors: string[];
  ink: boolean;
  rarity: string;
  expansions: string[];
  franchises: string[];
  abilities: string[];
  subtypes: string[];
  variants: string[];
  foil: FoilInfo | null;
  cardmarket: Record<string, number>;
  tcgplayer: Record<string, number>;
  base64_thumbnail: string | null;
  translations: Record<string, {
    name: string;
    title: string;
    rules_text: string;
    flavor_text: string;
    image_url: string;
    image_small_url: string;
    foil_mask_url: string | null;
    foil_top_layer_mask_url: string | null;
    variant_images?: Record<string, { image_url: string; image_small_url: string }>;
  }>;
  // Internal field for matching (not exported to final JSON)
  _culture_invariant_id?: number;
}

export interface RawApiResponse {
  cards: {
    actions: any[];
    characters: any[];
    items: any[];
    songs: any[];
    locations?: any[];
  };
  card_sets: any[];
  [key: string]: any;
}

export interface ProcessedSet {
  id: string;
  type: string;
  translations: Record<string, {
    name: string;
    image_url: string;
  }>;
}

export interface ProcessedFranchise {
  name: string;
}

export interface ProcessedArtist {
  name: string;
}

export interface DynamicConfig {
  cardTypes: string[];
  rarities: string[];
  abilities: string[];
  subtypes: string[];
  artists: string[];
  generatedAt: string;
  totalCards: number;
}

export interface VariantType {
  id: string;
  name: string;
  description: string;
}

/** Raw `coconut_cards[]` entry as served by the Ravensburger catalog. */
export interface RawCoconutCard {
  name: string;
  subtitle: string;
  card_detail_url: string;
  card_thumbnail_url: string;
  settings_thumbnail_url: string;
}

/** Curated entry from config/coconut-cards.json. */
export interface CoconutCardConfigEntry {
  associated_card: string;
  author?: string;
  rules_text: string;
  extra_playset_cards?: string[];
}

export interface CoconutCardConfig {
  cards: Record<string, CoconutCardConfigEntry>;
}

/**
 * A [Format Coconut] card. These are NOT playable Lorcana cards: they sit
 * outside the deck, are chosen during deckbuilding, and constrain/augment the
 * deck built around them — so they get their own output file rather than being
 * folded into cards_all.json.
 */
export interface ProcessedCoconutCard {
  /** Stable id, e.g. "coconut-002" (from the image filename number prefix). */
  id: string;
  /** Printed card number within the beta print run, e.g. 2. */
  number: number;
  name: string;
  subtitle: string;
  /** "Name - Subtitle", matching the associated Lorcana card's full name. */
  full_name: string;
  /** Ink colour, derived from the associated Lorcana card. */
  colors: string[];
  author: string | null;
  /** Full name of the Lorcana card this coconut card is associated with. */
  associated_card: string;
  /** Every printing id of the associated card in cards_all.json. */
  associated_card_ids: string[];
  /** Deck may contain this many copies of the associated card (1 for everything else). */
  max_copies_of_associated: number;
  /** Extra card names this coconut card also grants a 4-copy allowance to. */
  extra_playset_cards: string[];
  translations: Record<string, {
    name: string;
    subtitle: string;
    rules_text: string;
    image_url: string;
    image_small_url: string;
    settings_thumbnail_url: string;
  }>;
}

/**
 * Franchise normalization map
 * Maps franchise names that should be merged into a single franchise
 */
const FRANCHISE_NORMALIZATION: Record<string, string> = {
  'Vaiana': 'Vaiana / Moana',
  'Moana': 'Vaiana / Moana',
  'Zootopia': 'Zootopia / Zootropolis',
  'Zootropolis': 'Zootopia / Zootropolis'
};

/**
 * Execute the build command
 */
export async function executeBuildCommand(args: string[]): Promise<void> {
  try {
    // Parse command line arguments with safe error handling
    const options = safeParseArgs<BuildCommandOptions & { help?: boolean }>({
      args,
      options: {
        'output-suffix': {
          type: 'string',
          default: ''
        },
        'dry-run': {
          type: 'boolean',
          default: false
        },
        'skip-confirmation': {
          type: 'boolean',
          default: false
        },
        yes: {
          type: 'boolean',
          short: 'y',
          default: false
        },
        verbose: {
          type: 'boolean',
          short: 'v',
          default: false
        },
        'allow-translation-loss': {
          type: 'boolean',
          default: false
        },
        help: {
          type: 'boolean',
          short: 'h',
          default: false
        }
      },
      allowPositionals: true
    }, showBuildHelp);

    // Show help if requested
    if (options.help) {
      showBuildHelp();
      return;
    }

    // Set log level based on verbose flag
    if (options.verbose) {
      logger.info('Verbose mode enabled');
    }

    if (options['dry-run']) {
      logger.info('DRY RUN MODE - No files will be written');
    }

    const settings = loadSettings();
    const startTime = Date.now();

    logger.info('Starting card data build process...');

    // Step 1: Load configuration files
    logger.info('Loading configuration files...');
    const cardOverrides = await loadCardOverrides();
    const cardClones = await loadCardClones();
    const cardErrata = await loadCardErrata();
    // Marketplace ids come from a full build's extensions; without them every
    // card keeps empty cardmarket / tcgplayer maps.
    const extensions = await loadExtensions();
    const marketplace = extensions ? await extensions.loadMarketplace() : { mapper: EMPTY_MARKETPLACE, loaded: [] };

    logger.info(`Loaded ${Object.keys(cardOverrides).length} card overrides`);
    logger.info(`Loaded ${cardClones.length} card clones`);
    for (const line of marketplace.loaded) logger.info(line);

    // Step 2: Load raw API data
    logger.info('Loading raw API data...');
    const rawData = await loadRawApiData();
    
    // Step 3: Process sets from all languages
    logger.info('Processing sets from all languages...');
    const allSets = await processSetsFromAllLanguages(rawData);
    logger.info(`Processed ${Object.keys(allSets).length} sets with translations`);
    
    // Step 4: Process English cards first (reference language)
    logger.info('Processing English cards (reference language)...');
    const englishCards = await processCardsToNewFormat('en', rawData.en, marketplace.mapper);
    logger.info(`Processed ${englishCards.length} English cards`);

    // Step 5: Process other languages and merge translations  
    const supportedLanguages = ['de', 'fr', 'it'];
    for (const language of supportedLanguages) {
      if (rawData[language]) {
        logger.info(`Processing ${language.toUpperCase()} translations...`);
        const translatedCards = await extractTranslations(language, rawData[language]);
        await mergeTranslations(englishCards, translatedCards, language);
        logger.info(`Merged ${translatedCards.length} ${language.toUpperCase()} translations`);
      } else {
        logger.warn(`No raw data found for language: ${language}`);
      }
    }

    // Step 5b: Merge external translations (JP, ZH) if available
    const externalTranslations = await loadExternalTranslationData(settings);
    for (const [language, cards] of Object.entries(externalTranslations)) {
      mergeExternalTranslations(englishCards, cards, language);
      logger.info(`Merged ${cards.length} ${language.toUpperCase()} external translations`);

      // Validate and sanitize the freshly merged translations. Pass the
      // source cards so validation can fall back to the secondary source
      // (iyingdi) when it clears Yantootech rules as wrong-card content.
      const validationResult = validateExternalTranslations(englishCards, language, cards);
      const totalFixes = validationResult.swapped + validationResult.clearedBoth + validationResult.clearedRules + validationResult.clearedFlavor;
      if (totalFixes > 0 || validationResult.fingerprintMismatches > 0) {
        logger.info(`${language.toUpperCase()} validation: ${validationResult.swapped} swapped, ${validationResult.clearedRules} rules cleared, ${validationResult.clearedFlavor} flavor cleared, ${validationResult.clearedBoth} both cleared, ${validationResult.fingerprintMismatches} fingerprint mismatches (${validationResult.recoveredFromFallback} recovered from fallback)`);
      }
      for (const w of validationResult.warnings) logger.warn(w);
    }

    // Step 6: Process card clones
    let collisionWarnings: string[] = [];
    if (cardClones.length > 0) {
      logger.info(`Processing ${cardClones.length} card clones...`);
      const cloneResult = processCardClones(englishCards, cardClones);
      englishCards.push(...cloneResult.clonedCards);
      collisionWarnings = cloneResult.collisionWarnings;
    }

    // Step 7: Apply manual overrides
    if (Object.keys(cardOverrides).length > 0) {
      logger.info('Applying manual card overrides...');
      const overrideCount = applyCardOverrides(englishCards, cardOverrides);
      logger.info(`Applied overrides to ${overrideCount} cards`);
    }

    // Step 7a: Official errata to printed rules text (self-healing: an entry
    // stops applying once the upstream catalog carries the corrected text)
    if (cardErrata.length > 0) {
      const errata = applyCardErrata(englishCards, cardErrata);
      logger.info(`Applied ${errata.applied.length} errata text patches${errata.applied.length ? ` (${errata.applied.join(', ')})` : ''}`);
      for (const key of errata.upstream) {
        logger.info(`Errata ${key}: upstream catalog already carries the corrected text, remove the entry from card-errata.json`);
      }
      for (const key of errata.missing) {
        logger.warn(`⚠️  Errata ${key}: neither the printed nor the corrected text is in the upstream rules text, review card-errata.json`);
      }
    }

    // Step 7b: Backfill foil variants the API omitted (runs before the
    // marketplace recalculation below so the inferred variant gets its ids too)
    const backfilledFoils = backfillMissingFoilVariants(englishCards);
    if (backfilledFoils > 0) {
      logger.info(`Inferred foil variants for ${backfilledFoils} cards missing them in the API catalog`);
    }

    // Step 8: Recalculate marketplace ids AFTER overrides/additions so variants are final
    marketplace.mapper.recalculate(englishCards);

    // Ensure sort_number reflects our final id using sortOrder logic
    logger.info('Recalculating sort_number using sortOrder logic...');
    recalculateSortNumbers(englishCards);

    // Step 8c: Assert all card ids are unique. Route any collisions through the
    // same channel processCardClones uses so they surface in the diff report.
    const idCounts = new Map<string, number>();
    for (const c of englishCards) {
      idCounts.set(c.id, (idCounts.get(c.id) ?? 0) + 1);
    }
    const duplicateIds = [...idCounts.entries()].filter(([, count]) => count > 1);
    if (duplicateIds.length > 0) {
      for (const [dupId, count] of duplicateIds) {
        const warningMessage =
          `Duplicate card id detected: "${dupId}" appears ${count} times in the built dataset`;
        collisionWarnings.push(warningMessage);
        logger.warn(`⚠️  ${warningMessage}`);
      }
    }

    // Step 9: Normalize franchise names
    logger.info('Normalizing franchise names...');
    normalizeFranchises(englishCards);

    // Step 10: Apply thumbnail hashes from hash-thumbnails.json
    logger.info('Applying thumbnail hashes...');
    await applyThumbnailHashes(englishCards, settings);

    // Step 11: Generate franchises data from processed cards
    logger.info('Generating franchises data...');
    const allFranchises = generateFranchisesData(englishCards);
    logger.info(`Generated ${Object.keys(allFranchises).length} franchises`);

    // Step 12: Generate artists data from processed cards
    logger.info('Generating artists data...');
    const allArtists = generateArtistsData(englishCards);
    logger.info(`Generated ${Object.keys(allArtists).length} artists`);

    // Step 13: Generate dynamic config from processed cards
    logger.info('Generating dynamic configuration...');
    const dynamicConfig = generateDynamicConfigData(englishCards);
    logger.info(`Generated dynamic config with ${dynamicConfig.cardTypes.length} types, ${dynamicConfig.rarities.length} rarities, ${dynamicConfig.artists.length} artists`);

    // Step 14: Generate variant types from processed cards
    logger.info('Generating variant types...');
    const variantTypes = generateVariantTypesData(englishCards);
    logger.info(`Generated ${variantTypes.length} variant types`);

    // Step 14b: Build the [Format Coconut] dataset (separate output — coconut
    // cards are deckbuilding cards, not playable Lorcana cards)
    logger.info('Processing [Format Coconut] cards...');
    const coconutConfig = await loadCoconutConfig();
    const coconutResult = processCoconutCards(rawData, englishCards, coconutConfig);
    for (const warning of coconutResult.warnings) logger.warn(`⚠️  ${warning}`);
    logger.info(`Processed ${coconutResult.cards.length} coconut cards`);

    // Step 14: Clean up internal fields and write output files
    const cleanedCards = englishCards.map(card => {
      const { _culture_invariant_id, ...cleanCard } = card;
      return cleanCard;
    });

    // Step 14b: Content-version every image URL (`?v=<sha8>` from the image
    // source manifest) so a revised image busts the CDN / browser caches
    // without renaming the published file. See utils/imageVersion.ts.
    const imageManifest = await loadImageVersionManifest(settings.paths.processedDataDir);
    if (imageManifest) {
      const stamped = stampImageVersions(cleanedCards, imageManifest) + stampImageVersions(coconutResult.cards, imageManifest);
      logger.info(`Stamped image versions on ${stamped} image URLs`);
    } else {
      logger.warn('No image-source-manifest.json found — image URLs written without ?v= version tags');
    }

    // Step 15: Generate diff and prompt for confirmation
    const outputDir = settings.paths.outputDir;
    const setsArray = Object.values(allSets);
    const franchisesArray = Object.values(allFranchises).sort((a, b) => a.name.localeCompare(b.name));
    const artistsArray = Object.values(allArtists).sort((a, b) => a.name.localeCompare(b.name));

    // Generate diff report
    logger.info('Generating diff report...');
    const diffReport = await generateDiff(
      outputDir,
      cleanedCards,
      setsArray,
      franchisesArray,
      artistsArray,
      dynamicConfig,
      variantTypes,
      collisionWarnings
    );

    // Display diff
    formatDiffOutput(diffReport, options.verbose || false);

    // Handle confirmation based on flags
    let shouldWrite = false;

    if (options['dry-run']) {
      // Dry-run mode: never write files
      logger.info('DRY RUN MODE - No files will be written');
      shouldWrite = false;
    } else if (options['skip-confirmation'] || options['yes']) {
      // Auto-accept changes: write immediately without prompting
      const flagUsed = options['yes'] ? '--yes' : '--skip-confirmation';
      logger.info(`Auto-accepting changes, skipping confirmation prompt (${flagUsed} flag)`);
      shouldWrite = true;
    } else {
      // Default: prompt for confirmation
      shouldWrite = await promptForConfirmation();

      if (!shouldWrite) {
        logger.info('Build cancelled by user');
        process.exit(0);
      }
    }

    if (shouldWrite) {
      const cardsFile = path.join(outputDir, `cards_all.json${options['output-suffix']}`);

      // A language's translations all come from one gitignored catalog file, so
      // a missing or half-written fetch yields a valid-looking build that has
      // quietly dropped thousands of them. Refuse rather than overwrite.
      const previousBuild = await readPreviousBuild(cardsFile);
      if (previousBuild) {
        const losses = checkTranslationCoverage(previousBuild, cleanedCards);
        if (losses.length > 0) {
          logger.error('Translation coverage regressed against the existing cards_all.json:');
          for (const loss of losses) logger.error(`  ${loss}`);
          if (!options['allow-translation-loss']) {
            logger.error('');
            logger.error('This usually means a source catalog in data/lorcana/raw/ is missing or');
            logger.error('was written by an interrupted fetch. Re-run the relevant fetch, e.g.:');
            // zh is the usual one, but only a build with the Chinese fetchers has it.
            const zh = Boolean((await loadExtensions())?.chineseFetchers?.length);
            logger.error(`  bun run lorcana fetch --source ${zh ? 'zh' : 'ravensburger'}`);
            logger.error('Pass --allow-translation-loss to write anyway.');
            throw new Error('Build aborted: translation coverage regressed');
          }
          logger.warn('Writing anyway (--allow-translation-loss)');
        }
      }

      logger.info('Writing output files...');
      await fs.mkdir(outputDir, { recursive: true });

      // Write cards_all.json
      await fs.writeFile(cardsFile, JSON.stringify(cleanedCards, null, 2));
      logger.info(`Written ${cleanedCards.length} cards to: ${cardsFile}`);

      // Write sets_all.json
      const setsFile = path.join(outputDir, `sets_all.json${options['output-suffix']}`);
      await fs.writeFile(setsFile, JSON.stringify(setsArray, null, 2));
      logger.info(`Written ${setsArray.length} sets to: ${setsFile}`);

      // Write franchises_all.json
      const franchisesFile = path.join(outputDir, `franchises_all.json${options['output-suffix']}`);
      await fs.writeFile(franchisesFile, JSON.stringify(franchisesArray, null, 2));
      logger.info(`Written ${franchisesArray.length} franchises to: ${franchisesFile}`);

      // Write artists_all.json
      const artistsFile = path.join(outputDir, `artists_all.json${options['output-suffix']}`);
      await fs.writeFile(artistsFile, JSON.stringify(artistsArray, null, 2));
      logger.info(`Written ${artistsArray.length} artists to: ${artistsFile}`);

      // Write dynamic-config.json
      const configFile = path.join(outputDir, `dynamic-config.json${options['output-suffix']}`);
      await fs.writeFile(configFile, JSON.stringify(dynamicConfig, null, 2));
      logger.info(`Written dynamic config to: ${configFile}`);
      
      // Write variant-types.json
      const variantTypesFile = path.join(outputDir, `variant-types.json${options['output-suffix']}`);
      await fs.writeFile(variantTypesFile, JSON.stringify(variantTypes, null, 2));
      logger.info(`Written ${variantTypes.length} variant types to: ${variantTypesFile}`);

      // Write coconut_cards.json (skipped when the catalog serves none, so the
      // file is never clobbered with an empty list if the beta key disappears)
      if (coconutResult.cards.length > 0) {
        const coconutFile = path.join(outputDir, `${settings.output.coconutCardsFile}${options['output-suffix']}`);
        await fs.writeFile(coconutFile, JSON.stringify(coconutResult.cards, null, 2));
        logger.info(`Written ${coconutResult.cards.length} coconut cards to: ${coconutFile}`);
      }
    }

    const duration = Math.round((Date.now() - startTime) / 1000);
    logger.info(`Build completed successfully in ${duration}s`);

    // Show suggested next commands
    showNextCommandSuggestions('build');

  } catch (error) {
    logger.error('Build command failed:', error);
    process.exit(1);
  }
}

/**
 * Load card overrides from configuration
 */
async function loadCardOverrides(): Promise<CardOverride> {
  const settings = loadSettings();
  try {
    const data = await fs.readFile(settings.configFiles.cardOverrides, 'utf-8');
    const parsed = JSON.parse(data);
    
    // Filter out documentation keys (starting with _)
    const overrides: CardOverride = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (!key.startsWith('_')) {
        overrides[key] = value as Partial<ProcessedCard>;
      }
    }
    
    return overrides;
  } catch (error) {
    logger.warn('Failed to load card overrides, continuing without them:', error);
    return {};
  }
}

/**
 * Load official errata from configuration (card-errata.json)
 */
async function loadCardErrata(): Promise<CardErratum[]> {
  const settings = loadSettings();
  try {
    const data = await fs.readFile(settings.configFiles.cardErrata, 'utf-8');
    const parsed = JSON.parse(data);
    return Array.isArray(parsed.errata) ? parsed.errata : [];
  } catch (error) {
    logger.warn('Failed to load card errata, continuing without them:', error);
    return [];
  }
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
 * Process card clones by deep cloning source cards and applying overrides
 */
export function processCardClones(existingCards: ProcessedCard[], clones: CardClone[]): { clonedCards: ProcessedCard[], collisionWarnings: string[] } {
  const clonedCards: ProcessedCard[] = [];
  const collisionWarnings: string[] = [];
  const cardLookup = new Map(existingCards.map(card => [card.id, card]));
  let skippedCount = 0;

  for (const clone of clones) {
    const sourceCard = cardLookup.get(clone.cloneFrom);
    if (!sourceCard) {
      logger.warn(`Clone source not found: ${clone.cloneFrom}`);
      continue;
    }

    // Generate new ID from provided identifier
    const clonedCardId = generateCardId({ card_identifier: clone.identifier });

    // Check if this ID already exists in the raw API data
    if (cardLookup.has(clonedCardId)) {
      const existingCard = cardLookup.get(clonedCardId)!;
      const existingName = existingCard.translations.en?.name || existingCard.id;
      const existingTitle = existingCard.translations.en?.title || '';
      const existingFullName = existingTitle ? `${existingName} - ${existingTitle}` : existingName;

      const warningMessage = `Clone configuration for "${clone.identifier}" collides with existing API card "${clonedCardId}"\n` +
        `  Clone source:  ${clone.cloneFrom} → ${clonedCardId}\n` +
        `  API card:      ${clonedCardId} (${existingFullName})\n` +
        `  \n` +
        `  Action: Skipping clone to avoid overwriting API data\n` +
        `  Fix:    Update card-clones.json to use different identifier`;

      collisionWarnings.push(warningMessage);
      logger.warn(`⚠️  Clone ID collision detected!`);
      logger.warn(`   Clone identifier: "${clone.identifier}"`);
      logger.warn(`   Generated ID: "${clonedCardId}"`);
      logger.warn(`   This ID already exists in the raw API data`);
      logger.warn(`   Source: ${clone.cloneFrom} → ${clonedCardId}`);
      logger.warn(`   Action: Skipping this clone to avoid overwriting existing card`);
      skippedCount++;
      continue;
    }

    // Deep clone the source card (all data inherited)
    const clonedCard: ProcessedCard = JSON.parse(JSON.stringify(sourceCard));

    // Apply the generated ID
    clonedCard.id = clonedCardId;
    clonedCard.full_id = clone.identifier;
    
    // Apply clone-specific overrides
    clonedCard.variants = clone.variants;
    clonedCard.rarity = clone.rarity;
    
    // Regenerate dependent fields with new ID
    clonedCard.sort_number = generateSortOrder(clonedCard.id);
    
    // Update image paths in translations to use new ID, with fallback support
    for (const [lang, translation] of Object.entries(clonedCard.translations)) {
      if (translation && typeof translation === 'object') {
        // Check if this language has a fallback specified in clone config
        const imageConfig = clone.images[lang];
        let targetLang = lang;

        // Handle fallback syntax: @language (e.g. "@en" to fallback to English)
        if (typeof imageConfig === 'string' && imageConfig.startsWith('@')) {
          const fallbackLang = imageConfig.substring(1); // Remove @ prefix
          if (fallbackLang && ['en', 'fr', 'de', 'it'].includes(fallbackLang)) {
            targetLang = fallbackLang;
            logger.debug(`Using fallback language ${fallbackLang} for ${lang} images on card ${clonedCard.id}`);
          }
        }

        translation.image_url = `/lorcana/images/cards/${targetLang}/full/${clonedCard.id}.webp`;
        translation.image_small_url = `/lorcana/images/cards/${targetLang}/thumbnail/${clonedCard.id}.webp`;
        if (translation.foil_mask_url) {
          translation.foil_mask_url = `/lorcana/images/cards/${targetLang}/foil-masks/${clonedCard.id}.webp`;
        }
        if (translation.foil_top_layer_mask_url) {
          translation.foil_top_layer_mask_url = `/lorcana/images/cards/${targetLang}/foil-top-masks/${clonedCard.id}.webp`;
        }
      }
    }
    
    logger.debug(`Cloned card ${clone.cloneFrom} -> ${clonedCard.id}`);
    clonedCards.push(clonedCard);
  }

  // Log summary of clone processing
  if (skippedCount > 0) {
    logger.info(`Processed ${clonedCards.length} clones, skipped ${skippedCount} due to ID collisions`);
  }

  return { clonedCards, collisionWarnings };
}

/**
 * Process sets from all languages to create multi-language set data
 */
export async function processSetsFromAllLanguages(rawData: Record<string, RawApiResponse>): Promise<Record<string, ProcessedSet>> {
  const allSets: Record<string, ProcessedSet> = {};
  
  for (const [language, apiData] of Object.entries(rawData)) {
    if (apiData.card_sets && Array.isArray(apiData.card_sets)) {
      for (const set of apiData.card_sets) {
        const setId = set.id;
        const setType = (set.type || '').toLowerCase() === 'expansion' ? 'expansion' : 'quest';
        
        // Create set translation data
        const setTranslation = {
          name: set.name || '',
          image_url: transformSetImageToLocalPath(set.thumbnail_image_url || '', setId, language)
        };
        
        // If this set already exists in our collection, just add the translation
        if (allSets[setId]) {
          allSets[setId].translations[language] = setTranslation;
        } else {
          // Create a new set entry
          allSets[setId] = {
            id: setId,
            type: setType,
            translations: {
              [language]: setTranslation
            }
          };
        }
      }
    }
  }
  
  return allSets;
}

/**
 * Transform external set image URLs to local paths
 */
export function transformSetImageToLocalPath(externalUrl: string, setId: string, language: string): string {
  if (!externalUrl || !isValidUrl(externalUrl)) {
    return externalUrl; // Return as-is if not a valid URL
  }

  return `/lorcana/images/sets/${language}/${setId}.jpg`;
}

/**
 * Check if a string is a valid URL
 */
function isValidUrl(str: string): boolean {
  try {
    new URL(str);
    return true;
  } catch {
    return false;
  }
}

/**
 * Load raw API data from all cached language files
 */
async function loadRawApiData(): Promise<Record<string, RawApiResponse>> {
  const settings = loadSettings();
  const rawData: Record<string, RawApiResponse> = {};
  
  const languages = ['en', 'de', 'fr', 'it'];
  for (const language of languages) {
    try {
      const filePath = path.join(settings.paths.rawDataDir, `catalog_${language}.json`);
      const data = await fs.readFile(filePath, 'utf-8');
      const parsed = JSON.parse(data);
      
      // Extract the actual data (might be wrapped in response structure)
      rawData[language] = parsed.data || parsed;
      logger.debug(`Loaded raw data for ${language}: ${Object.keys(rawData[language].cards).length} card categories`);
    } catch (error) {
      logger.warn(`Failed to load raw data for ${language}:`, error);
    }
  }
  
  return rawData;
}

/**
 * Load the curated [Format Coconut] config (rules text + associations).
 */
async function loadCoconutConfig(): Promise<CoconutCardConfig> {
  const settings = loadSettings();
  try {
    const data = await fs.readFile(settings.configFiles.coconutCards, 'utf-8');
    return JSON.parse(data) as CoconutCardConfig;
  } catch (error) {
    logger.warn('No coconut-cards.json config found, coconut cards will be skipped:', error);
    return { cards: {} };
  }
}

/**
 * Loose name key used to match a coconut card to its Lorcana card.
 * Ravensburger ships soft hyphens inside some coconut names ("Poca­hontas")
 * and quotes the subtitle, so both sides are stripped to alphanumerics.
 */
export function coconutNameKey(name: string, subtitle: string): string {
  return `${name}|${subtitle}`
    .normalize('NFKC')
    .replace(/­/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9|]/g, '');
}

/** Extract the printed number that prefixes every coconut image filename. */
export function coconutNumberFromUrl(url: string): string | null {
  const file = url.split('/').pop() ?? '';
  const match = file.match(/^(\d{3})_/);
  return match ? match[1]! : null;
}

/**
 * Build the [Format Coconut] dataset.
 *
 * The catalog only gives us name/subtitle/images, so rules text and the
 * associated Lorcana card come from config/coconut-cards.json. The ink colour
 * is derived from the associated card rather than transcribed (it always
 * matches, and deriving it keeps the config free of duplicated truth).
 *
 * Coconut images are byte-identical across locales during the beta (the image
 * filename is the SHA-1 of its content), so non-EN translations point at the EN
 * asset path whenever the hash matches — the same dedup the card images use.
 *
 * Emitted paths sit under cards/{lang}/coconut/ so they inherit every rule
 * keyed on the .../images/cards/ prefix (ignore entries, image hosting).
 */
export function processCoconutCards(
  rawData: Record<string, RawApiResponse>,
  englishCards: ProcessedCard[],
  config: CoconutCardConfig
): { cards: ProcessedCoconutCard[]; warnings: string[] } {
  const warnings: string[] = [];
  const rawEn: RawCoconutCard[] | undefined = rawData.en?.coconut_cards;
  if (!Array.isArray(rawEn) || rawEn.length === 0) {
    return { cards: [], warnings };
  }

  // Index every Lorcana printing by its full name so associations resolve to
  // all printings (enchanted / promo variants included).
  const cardsByName = new Map<string, ProcessedCard[]>();
  for (const card of englishCards) {
    const en = card.translations.en;
    if (!en) continue;
    const key = coconutNameKey(en.name, en.title ?? '');
    const bucket = cardsByName.get(key);
    if (bucket) bucket.push(card);
    else cardsByName.set(key, [card]);
  }

  const languages = ['en', 'de', 'fr', 'it'];
  const results: ProcessedCoconutCard[] = [];

  for (const raw of rawEn) {
    const number = coconutNumberFromUrl(raw.card_detail_url);
    if (!number) {
      warnings.push(`Coconut card "${raw.name}" has an unparseable image URL: ${raw.card_detail_url}`);
      continue;
    }

    const entry = config.cards[number];
    if (!entry) {
      warnings.push(
        `Coconut card ${number} (${raw.name} ${raw.subtitle}) has no entry in coconut-cards.json — ` +
        `add its rules text and associated card, then rebuild`
      );
      continue;
    }

    // Associations are configured by full name; fall back to the coconut card's
    // own name + subtitle, which matches for every beta card.
    const subtitle = raw.subtitle.replace(/^[“"”]|[“"”]$/g, '');
    const associated = entry.associated_card;
    const associatedKey = associated.includes(' - ')
      ? coconutNameKey(associated.split(' - ')[0]!, associated.split(' - ').slice(1).join(' - '))
      : coconutNameKey(raw.name, subtitle);
    const printings = cardsByName.get(associatedKey) ?? [];
    if (printings.length === 0) {
      warnings.push(`Coconut card ${number} references unknown Lorcana card "${associated}"`);
    }

    const colors = printings[0]?.colors ?? [];
    const id = `coconut-${number}`;

    const translations: ProcessedCoconutCard['translations'] = {};
    const enDetail = raw.card_detail_url;
    const enThumb = raw.card_thumbnail_url;
    const enSettings = raw.settings_thumbnail_url;

    for (const language of languages) {
      const localized: RawCoconutCard[] | undefined = rawData[language]?.coconut_cards;
      const match = localized?.find(c => coconutNumberFromUrl(c.card_detail_url) === number);
      if (!match && language !== 'en') continue;
      const source = match ?? raw;

      // Same filename hash => same bytes => the downloader kept only the EN copy.
      const imageLang = (url: string, enUrl: string) =>
        url.split('/').pop() === enUrl.split('/').pop() ? 'en' : language;

      translations[language] = {
        name: source.name.replace(/­/g, ''),
        subtitle: source.subtitle.replace(/^[“"”]|[“"”]$/g, ''),
        // The catalog carries no localized rules text for coconut cards during
        // the beta — every locale falls back to the transcribed English text.
        rules_text: entry.rules_text,
        image_url: `/lorcana/images/cards/${imageLang(source.card_detail_url, enDetail)}/coconut/full/${id}.webp`,
        image_small_url: `/lorcana/images/cards/${imageLang(source.card_thumbnail_url, enThumb)}/coconut/thumbnail/${id}.webp`,
        settings_thumbnail_url: `/lorcana/images/cards/${imageLang(source.settings_thumbnail_url, enSettings)}/coconut/settings/${id}.webp`,
      };
    }

    results.push({
      id,
      number: parseInt(number, 10),
      name: raw.name.replace(/­/g, ''),
      subtitle,
      full_name: subtitle ? `${raw.name.replace(/­/g, '')} - ${subtitle}` : raw.name.replace(/­/g, ''),
      colors,
      author: entry.author ?? null,
      associated_card: associated,
      associated_card_ids: printings.map(p => p.id),
      max_copies_of_associated: 4,
      extra_playset_cards: entry.extra_playset_cards ?? [],
      translations,
    });
  }

  // Flag configured cards the catalog no longer serves, so stale entries surface.
  for (const number of Object.keys(config.cards)) {
    if (!results.some(r => r.id === `coconut-${number}`)) {
      const stillInCatalog = rawEn.some(c => coconutNumberFromUrl(c.card_detail_url) === number);
      if (!stillInCatalog) {
        warnings.push(`coconut-cards.json has entry ${number} but the catalog no longer lists it`);
      }
    }
  }

  results.sort((a, b) => a.number - b.number);
  return { cards: results, warnings };
}

/**
 * Process cards from English API data and transform to new format
 */
export async function processCardsToNewFormat(language: string, apiData: RawApiResponse, marketplace: MarketplaceMapper = EMPTY_MARKETPLACE): Promise<ProcessedCard[]> {
  const processedCards: ProcessedCard[] = [];
  
  // Process each category separately to preserve type information (like PHP)
  const cardCategories: Array<[string, any[]]> = [
    ['character', apiData.cards.characters || []],
    ['action', apiData.cards.actions || []],
    ['item', apiData.cards.items || []],
    ['action', apiData.cards.songs || []],  // Songs are actions with 'Song' subtype
    ['location', apiData.cards.locations || []]  // Add locations if they exist
  ];
  
  for (const [cardType, categoryCards] of cardCategories) {
    for (const rawCard of categoryCards) {
      const id = generateCardId(rawCard);
      // For the Vaiana English variant, also make full_id unique
      const isVaianaVariant = rawCard.card_identifier === '26/P2 EN 7' && rawCard.name === 'Vaiana';
      const full_id = isVaianaVariant
        ? `${rawCard.card_identifier} (Vaiana)`
        : (rawCard.card_identifier || '');
      const processedCard: ProcessedCard = {
        id,
        full_id,
        // Compute sort_number using the same logic as previous sortOrder
        sort_number: generateSortOrder(id),
        set_rotation_state: rawCard.set_rotation_state || 'Unknown',
        cost: rawCard.ink_cost || 0,
        strength: rawCard.strength,
        willpower: rawCard.willpower,
        quest_value: rawCard.quest_value,
        move_cost: rawCard.move_cost || null,
        author: rawCard.author || '',
        type: getCardTypeFromRawDataWithCategory(rawCard, cardType),
        colors: transformColors(rawCard.magic_ink_colors || []),
        ink: rawCard.ink_convertible ?? true,
        rarity: transformRarity(rawCard.rarity || ''),
        expansions: rawCard.card_sets || [],
        franchises: extractFranchises(rawCard.searchable_keywords || []),
        abilities: rawCard.abilities || [],
        subtypes: rawCard.subtypes || [],
        variants: extractVariants(rawCard.variants || [], rawCard.rarity),
        foil: extractFoilInfo(rawCard.variants || []),
        ...marketplace.map(id, extractVariants(rawCard.variants || [], rawCard.rarity)),
        base64_thumbnail: null, // Default to null, will be generated if requested
        translations: {
          [language]: {
            name: rawCard.name || '',
            title: rawCard.subtitle || '',
            rules_text: rawCard.rules_text || '',
            flavor_text: rawCard.flavor_text || '',
            image_url: `/lorcana/images/cards/${language}/full/${id}.webp`,
            image_small_url: `/lorcana/images/cards/${language}/thumbnail/${id}.webp`,
            foil_mask_url: hasFoilMask(rawCard.variants || [])
              ? `/lorcana/images/cards/${language}/foil-masks/${id}.webp`
              : null,
            foil_top_layer_mask_url: hasFoilTopLayerMask(rawCard.variants || [])
              ? `/lorcana/images/cards/${language}/foil-top-masks/${id}.webp`
              : null,
            ...((): { variant_images?: Record<string, { image_url: string; image_small_url: string }> } => {
              const v = extractVariantImagesByLanguage(rawCard.variants || [], language, id);
              return v ? { variant_images: v } : {};
            })(),
          }
        },
        _culture_invariant_id: rawCard.culture_invariant_id
      };
      
      processedCards.push(processedCard);
    }
  }
  
  return processedCards;
}

/**
 * Extract translations from other language API data
 */
async function extractTranslations(language: string, apiData: RawApiResponse): Promise<any[]> {
  const translations: any[] = [];
  
  // Combine all card categories
  for (const [category, categoryCards] of Object.entries(apiData.cards)) {
    if (Array.isArray(categoryCards)) {
      translations.push(...categoryCards);
    }
  }
  
  return translations;
}

/**
 * Extract language code from API image URL
 */
function extractLanguageFromApiUrl(apiUrl: string): string {
  // Extract language from URLs like: https://api.lorcana.ravensburger.com/images/en/set9/142_...jpg
  const match = apiUrl.match(/\/images\/([a-z]{2})\//);
  return match ? match[1] : 'en'; // fallback to 'en' if no match
}

/**
 * Merge translations from other languages into processed cards
 */
export async function mergeTranslations(processedCards: ProcessedCard[], translatedCards: any[], language: string): Promise<void> {
  // Create a lookup map for translated cards by culture_invariant_id
  const translationMap = new Map();
  for (const card of translatedCards) {
    translationMap.set(card.culture_invariant_id, card);
  }
  
  // We need to also store the culture_invariant_id when processing English cards
  // For now, let's match by card_identifier (full_id)
  let matchedCount = 0;
  
  for (const card of processedCards) {
    // Try to find matching translation by culture_invariant_id first
    let matchingTranslation = translationMap.get(card._culture_invariant_id);
    
    // If not found, try to match by card_identifier
    if (!matchingTranslation) {
      matchingTranslation = translatedCards.find(t => t.card_identifier === card.full_id);
    }
    
    if (matchingTranslation) {
      // Extract image URLs from different possible fields in the translation data
      let fullImageUrl = '';
      let thumbnailUrl = '';

      // Check for image_url and image_small_url first (if they exist)
      if (matchingTranslation.image_url) {
        fullImageUrl = `/lorcana/images/cards/${extractLanguageFromApiUrl(matchingTranslation.image_url)}/full/${card.id}.webp`;
      } else if (matchingTranslation.variants && matchingTranslation.variants.length > 0) {
        // Fallback to variants[0].detail_image_url
        const firstVariant = matchingTranslation.variants[0];
        if (firstVariant.detail_image_url) {
          fullImageUrl = `/lorcana/images/cards/${extractLanguageFromApiUrl(firstVariant.detail_image_url)}/full/${card.id}.webp`;
        }
      }

      if (matchingTranslation.image_small_url) {
        thumbnailUrl = `/lorcana/images/cards/${extractLanguageFromApiUrl(matchingTranslation.image_small_url)}/thumbnail/${card.id}.webp`;
      } else if (matchingTranslation.thumbnail_url) {
        // Fallback to thumbnail_url
        thumbnailUrl = `/lorcana/images/cards/${extractLanguageFromApiUrl(matchingTranslation.thumbnail_url)}/thumbnail/${card.id}.webp`;
      }

      const variantImages = extractVariantImagesByLanguage(
        matchingTranslation.variants || [],
        language,
        card.id
      );

      card.translations[language] = {
        name: matchingTranslation.name || '',
        title: matchingTranslation.subtitle || '',
        rules_text: matchingTranslation.rules_text || '',
        flavor_text: matchingTranslation.flavor_text || '',
        image_url: fullImageUrl,
        image_small_url: thumbnailUrl,
        foil_mask_url: hasFoilMask(matchingTranslation.variants || [])
          ? `/lorcana/images/cards/${language}/foil-masks/${card.id}.webp`
          : (card.translations['en']?.foil_mask_url ?? null),
        foil_top_layer_mask_url: hasFoilTopLayerMask(matchingTranslation.variants || [])
          ? `/lorcana/images/cards/${language}/foil-top-masks/${card.id}.webp`
          : (card.translations['en']?.foil_top_layer_mask_url ?? null),
        ...(variantImages ? { variant_images: variantImages } : {}),
      };
      matchedCount++;
    } else {
      logger.debug(`No ${language.toUpperCase()} translation found for card ${card.id} (${card.full_id})`);
    }
  }
  
  logger.debug(`Matched ${matchedCount}/${processedCards.length} ${language.toUpperCase()} translations`);
}

type ExternalTranslationCard = {
  card_id: string;
  name: string;
  title: string;
  rules_text: string;
  flavor_text: string;
  image_url: string;
  image_small_url: string;
  // Optional fallback rules/flavor from a secondary source (e.g. iyingdi),
  // used by validation when the primary source's rules_text is cleared as
  // wrong-card content.
  fallback_rules_text?: string;
  fallback_flavor_text?: string;
};

async function readCatalogFile(settings: LorcanaSettings, file: string): Promise<ExternalTranslationCard[] | null> {
  const filePath = path.join(settings.paths.rawDataDir, file);
  try {
    const data = await fs.readFile(filePath, 'utf-8');
    const parsed = JSON.parse(data);
    if (parsed.cards && Array.isArray(parsed.cards)) return parsed.cards as ExternalTranslationCard[];
    return null;
  } catch {
    return null;
  }
}

/**
 * For ZH we have two sources:
 *  - catalog_zh.json (Yantootech): rules_text/flavor_text but lags on newer sets
 *  - catalog_zh_iyingdi.json (iyingdi): more current images/names, no rules_text
 *
 * Merge per card_id with iyingdi as the primary source for fields it provides
 * (name/title/image_url/image_small_url), falling back to Yantootech for everything
 * else — chiefly rules_text and flavor_text.
 */
export function mergeZhSources(yantootech: ExternalTranslationCard[] | null, iyingdi: ExternalTranslationCard[] | null): ExternalTranslationCard[] {
  const byId = new Map<string, ExternalTranslationCard>();
  // Seed with Yantootech (gives us rules/flavor text)
  if (yantootech) {
    for (const c of yantootech) byId.set(c.card_id, { ...c });
  }
  // Overlay iyingdi: it has the more current image/name.
  //
  // Rules/flavor preference: Yantootech preserves the `\Ability\` and `{S}/{I}`
  // token markup we use elsewhere; iyingdi exposes rules_text via its detail
  // endpoint as plain prose (no `<>` keyword markers, no token glyphs). When
  // both sources provide rules text, prefer Yantootech but keep iyingdi as a
  // fallback for the validation step — if Yantootech's rules turn out to be
  // wrong-card content (caught by fingerprint check), we'll swap iyingdi in.
  //
  // iyingdi's rules field sometimes bundles rules+flavor together (split by
  // \n\n with the flavor portion starting with a quotation mark). Split here
  // so each text ends up in the right field.
  if (iyingdi) {
    for (const c of iyingdi) {
      const existing = byId.get(c.card_id);
      const { rules: iRules, flavor: iFlavor } = splitIyingdiRulesAndFlavor(c.rules_text || '');
      const iFlavorFinal = iFlavor || c.flavor_text || '';
      byId.set(c.card_id, {
        card_id: c.card_id,
        name: c.name || existing?.name || '',
        title: c.title || existing?.title || '',
        rules_text: (existing?.rules_text || '') || iRules,
        flavor_text: (existing?.flavor_text || '') || iFlavorFinal,
        image_url: c.image_url || existing?.image_url || '',
        image_small_url: c.image_small_url || existing?.image_small_url || '',
        // Stash iyingdi rules/flavor so validation can fall back when the
        // primary Yantootech values are cleared as wrong-card content.
        fallback_rules_text: iRules,
        fallback_flavor_text: iFlavorFinal,
      });
    }
  }
  return [...byId.values()];
}

/**
 * iyingdi's "规则" detail field sometimes bundles rules text + flavor quote
 * together, separated by a blank line, with the flavor quote starting with a
 * CJK or English opening quotation mark. Split into rules + flavor; treat a
 * lone leading-quote text as flavor-only (some cards have no rules).
 */
export function splitIyingdiRulesAndFlavor(text: string): { rules: string; flavor: string } {
  const t = (text || '').trim();
  if (!t) return { rules: '', flavor: '' };
  const QUOTE_START = /^[“‘"'「『]/;
  const sepIdx = t.indexOf('\n\n');
  let rules = '';
  let flavor = '';
  if (sepIdx !== -1) {
    const before = t.slice(0, sepIdx).trim();
    const after = t.slice(sepIdx + 2).trim();
    if (QUOTE_START.test(after) && !QUOTE_START.test(before)) {
      rules = before; flavor = after;
    } else if (QUOTE_START.test(before) && !QUOTE_START.test(after)) {
      rules = after; flavor = before;
    } else {
      rules = t;
    }
  } else if (QUOTE_START.test(t) && !containsGameMechanics(t)) {
    flavor = t;
  } else {
    rules = t;
  }
  return { rules: normalizeIyingdiRulesText(rules), flavor };
}

/**
 * iyingdi rules text arrives as plain Chinese prose: keyword names like
 * "辅助" or "灵活" appear bare, stat references use Chinese words ("力量",
 * "意志力", "费"), and there are no `\Ability\` delimiters. This converts
 * the high-signal parts to our wire format — `<Keyword>` and `{S}/{W}/{L}/{I}`
 * tokens — so downstream consumers can parse the text the same way they
 * parse Yantootech / Ravensburger-API rules.
 *
 * Ability-name backslash wrapping (`\Name\`) is NOT applied: iyingdi runs
 * multiple abilities together without separators, and detecting ability
 * boundaries inside mid-sentence CJK runs is unreliable without a per-card
 * ability dictionary. The token/keyword markup remains useful even so.
 */
const ZH_KEYWORD_NAMES = [
  '鲁莽', '灵活', '速击', '护卫', '辅助', '转形', '歌手',
  '挑战者', '抗性', '强化', '远程', '潜行', '消失', '宿主',
];

export function normalizeIyingdiRulesText(text: string): string {
  if (!text) return '';
  let out = text;

  // Wrap recognized keywords with <…> (skip if already wrapped). Longest names
  // first so "挑战者" wins over a hypothetical "挑战" subword.
  //
  // Two contexts qualify a Chinese word as a Lorcana keyword (vs. an ordinary
  // word like "辅助" meaning "auxiliary"):
  //   1) Token boundaries on both sides (non-CJK before and after) — e.g.
  //      isolated occurrences in stat formulas
  //   2) Immediately followed by a parenthetical explanation `（…）` —
  //      Yantootech writes `<辅助>（每当…）`, so iyingdi's `辅助（每当…）`
  //      identifies the same construct unambiguously.
  const ordered = [...ZH_KEYWORD_NAMES].sort((a, b) => b.length - a.length);
  for (const kw of ordered) {
    const reBound = new RegExp(`(?<![<\\\\\\u4e00-\\u9fff])${kw}(?![>\\\\\\u4e00-\\u9fff])`, 'g');
    out = out.replace(reBound, `<${kw}>`);
    const reParen = new RegExp(`(?<![<\\\\])${kw}(?=（)`, 'g');
    out = out.replace(reParen, `<${kw}>`);
  }

  // Stat tokens. Yantootech-format: "+1 {S}", "支付 N {I}", etc.
  // Conservative replacements that only fire on unambiguous contexts.
  out = out.replace(/力量/g, ' {S}');
  out = out.replace(/意志力/g, ' {W}');
  // "+N费" / "N费" → "N {I}" but only when standalone (not part of "费用")
  out = out.replace(/(\+?\d+)\s*费(?!用)/g, '$1 {I}');
  // "力竭" stays as a verb (no token); only the bare "{E}" symbol is used in
  // game text for exert as an action cost, which iyingdi doesn't render.

  // Collapse double spaces that accumulate from token insertion
  out = out.replace(/  +/g, ' ').trim();

  return out;
}

/**
 * Compare per-language translation coverage between the previous cards_all.json
 * and the one about to be written.
 *
 * Each language's translations come from a single normalized catalog file, and
 * those files are gitignored and fetched separately. A missing or half-written
 * catalog therefore produces a build that is structurally valid but silently
 * drops thousands of translations — which is how a killed iyingdi fetch once
 * removed every ZH card in set 8. Returns one message per language that fell
 * below the floor; an empty array means the build is safe to write.
 */
export function checkTranslationCoverage(
  previousCards: Array<{ id: string; translations?: Record<string, unknown> }>,
  nextCards: Array<{ id: string; translations?: Record<string, unknown> }>,
  minRatio = 0.9
): string[] {
  const countByLang = (cards: Array<{ translations?: Record<string, unknown> }>) => {
    const counts = new Map<string, number>();
    for (const card of cards) {
      for (const lang of Object.keys(card.translations || {})) {
        counts.set(lang, (counts.get(lang) || 0) + 1);
      }
    }
    return counts;
  };

  const before = countByLang(previousCards);
  const after = countByLang(nextCards);
  const messages: string[] = [];

  for (const [lang, previousCount] of [...before.entries()].sort()) {
    if (previousCount === 0) continue;
    const nextCount = after.get(lang) || 0;
    // Floor of at least 1: a language that vanishes completely must always be
    // flagged, even when its previous count was small enough that the ratio
    // rounds down to zero.
    const floor = Math.max(1, Math.floor(previousCount * minRatio));
    if (nextCount < floor) {
      messages.push(
        `${lang}: ${nextCount} cards, down from ${previousCount} ` +
          `(below the ${Math.round(minRatio * 100)}% floor of ${floor})`
      );
    }
  }

  return messages;
}

/** Read the previously built cards_all.json, or null when absent/unreadable. */
async function readPreviousBuild(
  cardsFile: string
): Promise<Array<{ id: string; translations?: Record<string, unknown> }> | null> {
  try {
    const text = await fs.readFile(cardsFile, 'utf-8');
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Load external translation data (JP, ZH) from normalized catalog files if they exist.
 * For ZH, both catalog_zh.json (Yantootech) and catalog_zh_iyingdi.json (iyingdi) are
 * loaded and merged.
 */
async function loadExternalTranslationData(settings: LorcanaSettings): Promise<Record<string, Array<ExternalTranslationCard>>> {
  const result: Record<string, ExternalTranslationCard[]> = {};

  const ja = await readCatalogFile(settings, 'catalog_ja.json');
  if (ja) {
    result['ja'] = ja;
    logger.info(`Loaded ${ja.length} JA external translations from catalog_ja.json`);
  } else {
    logger.debug('No external translation file found: catalog_ja.json');
  }

  const zhYanto = await readCatalogFile(settings, 'catalog_zh.json');
  const zhIyingdi = await readCatalogFile(settings, 'catalog_zh_iyingdi.json');
  if (zhYanto || zhIyingdi) {
    if (zhYanto) logger.info(`Loaded ${zhYanto.length} ZH translations from catalog_zh.json (Yantootech)`);
    if (zhIyingdi) logger.info(`Loaded ${zhIyingdi.length} ZH translations from catalog_zh_iyingdi.json (iyingdi)`);
    const merged = mergeZhSources(zhYanto, zhIyingdi);
    result['zh'] = merged;
    logger.info(`Merged ZH sources → ${merged.length} unique cards`);
  } else {
    logger.debug('No external translation files found for ZH');
  }

  return result;
}

/**
 * Detect Lorcana game mechanic markers that appear in rules_text but never in legitimate flavor_text:
 * - \AbilityName\ — backslash-delimited ability names
 * - {E}, {I}, {S}, {W}, {L} — game token symbols
 * - <Keyword>(explanation) or <Keyword>（explanation） — keyword with parenthetical
 */
export function containsGameMechanics(text: string): boolean {
  if (!text) return false;
  if (/\\[^\\]+\\/.test(text)) return true;
  if (/\{[EISWL]\}/.test(text)) return true;
  if (/<[^>]+>\s*[（(]/.test(text)) return true;
  return false;
}

/**
 * Build a structural fingerprint of a rules_text useful for cross-language
 * comparison. Returns counts of:
 *  - named abilities (\Name\)
 *  - keyword markers (<Keyword>)
 *  - ink/lore/strength/willpower/exert tokens ({E},{I},{S},{W},{L})
 *  - sentence count
 * Two languages describing the same card should produce nearly identical
 * fingerprints; a divergence here is a strong signal of wrong-card data.
 */
function rulesFingerprint(text: string): { abilities: number; keywords: number; tokens: number } {
  if (!text) return { abilities: 0, keywords: 0, tokens: 0 };
  const abilities = (text.match(/\\[^\\]+\\/g) || []).length;
  const keywords = (text.match(/<[^>]+>/g) || []).length;
  const tokens = (text.match(/\{[EISWL]\}/g) || []).length;
  return { abilities, keywords, tokens };
}

/**
 * Translation table for Lorcana keyword markers. Used by the cross-language
 * fingerprint check: if a non-EN translation contains `<X>`, the corresponding
 * English keyword should appear somewhere in the EN rules_text. If none match,
 * the translation is from a different card.
 */
const ZH_TO_EN_KEYWORDS: Record<string, string[]> = {
  '鲁莽': ['Reckless'],
  '灵活': ['Evasive'],
  '速击': ['Rush'],
  '护卫': ['Bodyguard'],
  '辅助': ['Support'],
  '转形': ['Shift'],
  '歌手': ['Singer'],
  '挑战者': ['Challenger'],
  '抗性': ['Resist'],
  '强化': ['Boost'],
  '远程': ['Long-Range'],
  '潜行': ['Ward', 'Sneaky'],
  '消失': ['Vanish'],
  '宿主': ['Universal'],
};

export function extractKeywordsToken(text: string): string[] {
  if (!text) return [];
  const out: string[] = [];
  const re = /<([^>]+)>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) out.push(m[1].trim());
  return out;
}

/**
 * Merge external translations (JP, ZH) into processed cards by card_id
 */
export function mergeExternalTranslations(
  processedCards: ProcessedCard[],
  externalCards: Array<{ card_id: string; name: string; title: string; rules_text: string; flavor_text: string; image_url: string; image_small_url: string }>,
  language: string
): void {
  // Build lookup by card_id
  const lookup = new Map<string, typeof externalCards[0]>();
  for (const card of externalCards) {
    lookup.set(card.card_id, card);
  }

  let matchedCount = 0;
  for (const card of processedCards) {
    const ext = lookup.get(card.id);
    if (!ext) continue;

    // Build local image paths
    const imageUrl = ext.image_url
      ? `/lorcana/images/cards/${language}/full/${card.id}.webp`
      : (card.translations['en']?.image_url ?? '');
    const imageSmallUrl = ext.image_url
      ? `/lorcana/images/cards/${language}/thumbnail/${card.id}.webp`
      : (card.translations['en']?.image_small_url ?? '');

    card.translations[language] = {
      name: ext.name || '',
      title: ext.title || '',
      rules_text: ext.rules_text || '',
      flavor_text: ext.flavor_text || '',
      image_url: imageUrl,
      image_small_url: imageSmallUrl,
      // Foil masks: fall back to EN
      foil_mask_url: card.translations['en']?.foil_mask_url ?? null,
      foil_top_layer_mask_url: card.translations['en']?.foil_top_layer_mask_url ?? null,
    };
    matchedCount++;
  }

  logger.debug(`Matched ${matchedCount}/${processedCards.length} ${language.toUpperCase()} external translations`);
}

/**
 * Validate and sanitize external translations by detecting swapped/wrong-card data.
 * Operates on processedCards after merge, uses EN translation as reference.
 */
export function validateExternalTranslations(
  processedCards: ProcessedCard[],
  language: string,
  sourceCards?: ExternalTranslationCard[]
): { swapped: number; clearedRules: number; clearedFlavor: number; clearedBoth: number; warnings: string[]; fingerprintMismatches: number; recoveredFromFallback: number } {
  const result = { swapped: 0, clearedRules: 0, clearedFlavor: 0, clearedBoth: 0, warnings: [] as string[], fingerprintMismatches: 0, recoveredFromFallback: 0 };

  const fallbackByCardId = new Map<string, { rules: string; flavor: string }>();
  if (sourceCards) {
    for (const sc of sourceCards) {
      fallbackByCardId.set(sc.card_id, {
        rules: sc.fallback_rules_text || '',
        flavor: sc.fallback_flavor_text || '',
      });
    }
  }

  for (const card of processedCards) {
    const ext = card.translations[language];
    const en = card.translations['en'];
    if (!ext || !en) continue;

    const extRules = ext.rules_text || '';
    const extFlavor = ext.flavor_text || '';
    const enRules = en.rules_text || '';
    const enFlavor = en.flavor_text || '';

    const flavorHasMechanics = containsGameMechanics(extFlavor);
    const rulesHasMechanics = containsGameMechanics(extRules);

    // Swap detection: flavor contains mechanics but rules does not
    if (flavorHasMechanics && !rulesHasMechanics) {
      ext.rules_text = extFlavor;
      ext.flavor_text = extRules;
      result.swapped++;
      logger.debug(`${language.toUpperCase()} ${card.id}: swapped rules_text <-> flavor_text`);

      // Post-swap structural checks
      const swappedRules = ext.rules_text;
      const swappedFlavor = ext.flavor_text;
      let clearedRules = false;
      let clearedFlavor = false;

      // EN has no rules but ext now has rules after swap → wrong-card mechanics
      if (!enRules && swappedRules) {
        ext.rules_text = '';
        clearedRules = true;
      }
      // EN has no flavor but ext now has flavor after swap → wrong-card flavor
      if (!enFlavor && swappedFlavor) {
        ext.flavor_text = '';
        clearedFlavor = true;
      }

      if (clearedRules && clearedFlavor) {
        result.clearedBoth++;
        logger.debug(`${language.toUpperCase()} ${card.id}: cleared both fields (wrong-card data)`);
      } else if (clearedRules) {
        result.clearedRules++;
        logger.debug(`${language.toUpperCase()} ${card.id}: cleared rules_text (wrong-card mechanics)`);
      } else if (clearedFlavor) {
        result.clearedFlavor++;
        logger.debug(`${language.toUpperCase()} ${card.id}: cleared flavor_text (wrong-card flavor)`);
      }
    } else {
      // No-swap structural checks
      // EN has rules but ext has empty rules AND ext has non-empty flavor → wrong-card flavor
      if (enRules && !extRules && extFlavor) {
        ext.flavor_text = '';
        result.clearedFlavor++;
        logger.debug(`${language.toUpperCase()} ${card.id}: cleared flavor_text (wrong-card flavor, missing rules)`);
      }
      // EN has no rules but ext has rules with mechanics → wrong-card mechanics
      if (!enRules && extRules && rulesHasMechanics) {
        ext.rules_text = '';
        result.clearedRules++;
        logger.debug(`${language.toUpperCase()} ${card.id}: cleared rules_text (wrong-card mechanics)`);
      }
    }

    // Cross-language fingerprint check: catch wrong-card mappings where the
    // external rules_text describes a different physical card.
    //
    // Lorcana <Keyword> markers (e.g. <Rush>, <Evasive>) are universal game
    // mechanics. If a non-EN translation contains keyword markers, the EN
    // text for the SAME card should mention the corresponding English keyword
    // somewhere (whether wrapped in `<>` or as plain text — translation
    // styles vary). If none of the external-language keywords map to any
    // mention in EN, this slot was populated with a different card's rules.
    const finalRules = ext.rules_text || '';
    if (enRules && finalRules && language === 'zh') {
      const zhKeywords = extractKeywordsToken(finalRules);
      if (zhKeywords.length > 0) {
        const enLower = enRules.toLowerCase();
        let anyMatched = false;
        let unknownAll = true;
        for (const zhKw of zhKeywords) {
          const enEquivs = ZH_TO_EN_KEYWORDS[zhKw];
          if (!enEquivs) continue;
          unknownAll = false;
          if (enEquivs.some(e => enLower.includes(e.toLowerCase()))) {
            anyMatched = true;
            break;
          }
        }
        if (!unknownAll && !anyMatched) {
          result.fingerprintMismatches++;
          // Try the fallback (iyingdi) source before clearing entirely. Only
          // accept it if it doesn't itself fail the same keyword check.
          const fb = fallbackByCardId.get(card.id);
          const fbRules = fb?.rules || '';
          let fbOk = !!fbRules;
          if (fbOk) {
            const fbKeywords = extractKeywordsToken(fbRules);
            if (fbKeywords.length > 0) {
              fbOk = fbKeywords.some(kw => {
                const eqs = ZH_TO_EN_KEYWORDS[kw];
                return !eqs || eqs.some(e => enLower.includes(e.toLowerCase()));
              });
            }
          }
          if (fbOk) {
            ext.rules_text = fbRules;
            result.recoveredFromFallback++;
            result.warnings.push(`${language.toUpperCase()} ${card.id} (${en.name}): swapped wrong-card rules for fallback (iyingdi) source.`);
          } else {
            ext.rules_text = '';
            result.clearedRules++;
            result.warnings.push(`${language.toUpperCase()} ${card.id} (${en.name}): rules_text keywords [${zhKeywords.join(', ')}] do not appear in EN rules. Cleared.`);
          }
        }
      }
    }
  }

  return result;
}

/**
 * Apply manual card overrides to processed cards
 */
export function applyCardOverrides(cards: ProcessedCard[], overrides: CardOverride): number {
  let overrideCount = 0;
  
  for (const card of cards) {
    if (overrides[card.id]) {
      // Apply overrides to this card
      Object.assign(card, overrides[card.id]);
      overrideCount++;
      logger.debug(`Applied overrides to card: ${card.id}`);
    }
  }
  
  return overrideCount;
}

/**
 * Apply official errata to the cards' rules text, per language. A patch only
 * happens while the upstream text still shows the printed wording: once the
 * catalog carries the corrected text the entry is reported as `upstream`
 * (safe to delete), and a text with neither wording is reported as `missing`.
 */
export function applyCardErrata(cards: ProcessedCard[], errata: CardErratum[]): CardErrataResult {
  const result: CardErrataResult = { applied: [], upstream: [], missing: [] };
  const byId = new Map(cards.map(card => [card.id, card]));

  for (const erratum of errata) {
    for (const cardId of erratum.cards) {
      const card = byId.get(cardId);
      for (const [lang, { printed, corrected }] of Object.entries(erratum.texts)) {
        const key = `${cardId}/${lang}`;
        const translation = card?.translations[lang];
        if (!translation?.rules_text) {
          result.missing.push(key);
        } else if (translation.rules_text.includes(corrected)) {
          result.upstream.push(key);
        } else if (translation.rules_text.includes(printed)) {
          translation.rules_text = translation.rules_text.replace(printed, corrected);
          result.applied.push(key);
        } else {
          result.missing.push(key);
        }
      }
    }
  }

  return result;
}

// Helper functions for data transformation

/**
 * Generate card ID from raw card data
 */
export function generateCardId(rawCard: any): string {
  // Build the card id exactly like the PHP importer (import-cards.php)
  // Supported patterns from PHP:
  // - TFC:           "1TFC EN 2/P1"        -> "1TFC-P1-2"
  // - Quest:         "1/31 EN Q1"          -> "Q1-1"
  // - Regular:       "1/204 EN 1"          -> "1-1"
  // - With variant:  "4a/204 EN 3"         -> "3-4a"
  // - Promo:         "8/P1 EN 1"           -> "1-P1-8"
  // - Promo upper:   "24A/P2 EN 7"         -> "7-P2-24A"
  // - Special set:   "1/D23 EN 1"          -> "1-D23-1"
  // - Letters-only:  "1/DIS EN 4"          -> "4-DIS-1"
  const identifier = rawCard.card_identifier || '';
  let baseId = '';

  // TFC format: (\d+TFC) [A-Z]{2} (\d+)/([A-Z]\d+)
  let m = identifier.match(/^(\d+TFC)\s+[A-Z]{2}\s+(\d+)\/([A-Z]\d+)$/);
  if (m) {
    const tfc = m[1];
    const cardNumber = m[2];
    const specialSet = m[3];
    baseId = `${tfc}-${specialSet}-${cardNumber}`;
  }

  // Quest card: (\d+[a-z]?)\/(?:\d+) [A-Z]{2} Q(\d+)
  if (!baseId) {
    m = identifier.match(/^(\d+[a-z]?)\/(?:\d+)\s+[A-Z]{2}\s+Q(\d+)$/);
    if (m) {
      const cardNumber = m[1];
      const questNum = m[2];
      baseId = `Q${questNum}-${cardNumber}`;
    }
  }

  // General pattern (regular or special within set):
  // (\d+[A-Za-z]?)\/(?:(\d+)|([A-Z]+\d*)) [A-Z]{2} (\d+)
  // Special-set code allows multiple leading letters (e.g. PD1), not just one,
  // and a trailing number is optional — "DIS" has none, unlike P1/D23/CC1/PD1.
  if (!baseId) {
    m = identifier.match(/^(\d+[A-Za-z]?)\/(?:(\d+)|([A-Z]+\d*))\s+[A-Z]{2}\s+(\d+)$/);
    if (m) {
      const cardNumber = m[1];
      const specialSet = m[3] || null; // e.g., P1, D23, PD1
      const setNumber = m[4];
      baseId = specialSet ? `${setNumber}-${specialSet}-${cardNumber}` : `${setNumber}-${cardNumber}`;
    }
  }

  // Fallback to culture_invariant_id if available (avoid throwing in TS pipeline)
  if (!baseId) {
    baseId = rawCard.culture_invariant_id?.toString() || 'unknown';
    logger.warn(
      `generateCardId: could not parse card_identifier "${identifier}" ` +
      `(culture_invariant_id=${rawCard.culture_invariant_id ?? 'none'}); ` +
      `falling back to id "${baseId}"`
    );
  }

  // Special case: English-only Vaiana promo card (26/P2 EN 7 with name "Vaiana")
  // This is a unique European-English print where the card uses "Vaiana" instead of "Moana"
  // We append -V to distinguish it from the regular Moana version (7-P2-26)
  if (identifier === '26/P2 EN 7' && rawCard.name === 'Vaiana') {
    return `${baseId}-V`;
  }

  return baseId;
}

/**
 * Generate sort number with new logic
 */
function getSortNumber(rawCard: any): number {
  // Use API-provided sort_number when available to mirror PHP behavior
  if (typeof rawCard.sort_number === 'number' && !Number.isNaN(rawCard.sort_number)) {
    return rawCard.sort_number;
  }
  // Fallback to a deterministic order derived from identifier
  return fallbackSortNumberFromIdentifier(rawCard);
}

function fallbackSortNumberFromIdentifier(rawCard: any): number {
  const identifier = rawCard.card_identifier || '';
  // Try to extract numbers in "{card}/{...} EN {set}"
  const m = identifier.match(/^(\d+)\/\d+\s+\w+\s+(\d+)$/);
  if (m) {
    const [, cardNum, setNum] = m;
    // Keep it compact; this is only a fallback
    return parseInt(setNum, 10) * 100000 + parseInt(cardNum, 10);
  }
  return typeof rawCard.culture_invariant_id === 'number' ? rawCard.culture_invariant_id : 0;
}

export function generateSortOrder(cardId: string): number {
  // Letter to number mapping for suffixes and special set codes
  const letterToNumber: Record<string, number> = {
    A: 1, B: 2, C: 3, D: 4, E: 5, F: 6, G: 7, H: 8, I: 9, J: 10,
    K: 11, L: 12, M: 13, N: 14, O: 15, P: 16, Q: 17, R: 18, S: 19, T: 20,
    U: 21, V: 22, W: 23, X: 24, Y: 25, Z: 26
  };

  // Encode a special-set letter run (e.g. "P", "PD") into a bounded numeric
  // code that always stays within a single set's sort range.
  // - Single letter: preserves the historical 1-26 mapping (no regression).
  // - Multi-letter (e.g. "PD"): deterministically folded into a reserved band
  //   (27-99) that sorts after all single-letter codes while remaining < 100 so
  //   it never overflows the per-letter multiplier into the next set's range.
  const encodeLetters = (letters: string): number => {
    const upper = (letters || '').toUpperCase();
    if (upper.length === 0) return 0;
    if (upper.length === 1) return letterToNumber[upper] ?? 0;
    let code = 0;
    for (const ch of upper) {
      code = code * 26 + (letterToNumber[ch] ?? 0);
    }
    return 27 + (code % 73); // 27..99, always above single-letter codes
  };

  // Extract trailing letter suffix from card number (e.g., "24A" -> {num: 24, suffix: 1})
  const parseCardNumWithSuffix = (cardNumStr: string): { num: number; suffix: number } => {
    const match = cardNumStr.match(/^(\d+)([A-Za-z])?$/);
    if (match) {
      const num = parseInt(match[1], 10);
      const suffixLetter = match[2]?.toUpperCase();
      const suffix = suffixLetter ? (letterToNumber[suffixLetter] ?? 0) : 0;
      return { num, suffix };
    }
    return { num: parseInt(cardNumStr, 10) || 0, suffix: 0 };
  };

  const parts = (cardId || '').split('-');
  if (parts.length === 2) {
    const firstPart = parts[0];
    const { num: cardNum, suffix } = parseCardNumWithSuffix(parts[1]);
    if (/^\d+$/.test(firstPart)) {
      // Regular card: "N-cardNum" or "N-cardNumX" (e.g., "3-4", "3-4a")
      // cardNum * 100 leaves room for up to 99 letter variants per card
      const setNum = parseInt(firstPart, 10);
      return setNum * 100_000_000 + cardNum * 100 + suffix;
    } else {
      // Standalone special set: "SpecialSet-cardNum" (e.g., "Q1-1")
      const m = firstPart.match(/^([A-Z]+)(\d+)$/);
      if (m) {
        const specialNum = parseInt(m[2], 10);
        const letterCode = encodeLetters(m[1]);
        return 99 * 100_000_000 + letterCode * 10_000_000 + specialNum * 100_000 + cardNum * 100 + suffix;
      }
    }
  } else if (parts.length === 3) {
    // "N-SpecialType-cardNum" (e.g., "7-P2-24A" => set=7, special=P2, card=24, suffix=A)
    const setNum = parseInt(parts[0], 10);
    const specialType = parts[1];
    const { num: cardNum, suffix } = parseCardNumWithSuffix(parts[2]);
    const m = specialType.match(/^([A-Z]+)(\d+)$/);
    if (m) {
      const specialNum = parseInt(m[2], 10);
      const letterCode = encodeLetters(m[1]);
      return setNum * 100_000_000 + letterCode * 1_000_000 + specialNum * 100_000 + cardNum * 100 + suffix;
    }
  } else if (parts.length === 4) {
    // "N-SpecialType-cardNum-Suffix" (e.g., "7-P2-26-V" => variant of 7-P2-26)
    const setNum = parseInt(parts[0], 10);
    const specialType = parts[1];
    const { num: cardNum, suffix: cardSuffix } = parseCardNumWithSuffix(parts[2]);
    const extraSuffix = parts[3];
    const m = specialType.match(/^([A-Z]+)(\d+)$/);
    if (m) {
      const specialNum = parseInt(m[2], 10);
      const letterCode = encodeLetters(m[1]);
      // Base sort order same as 3-part, plus extra suffix offset
      // Extra suffix comes after any card number suffix (e.g., 24A-V sorts after 24A)
      const extraSuffixCode = letterToNumber[extraSuffix.charAt(0).toUpperCase() as keyof typeof letterToNumber] ?? 1;
      const baseSort = setNum * 100_000_000 + letterCode * 1_000_000 + specialNum * 100_000 + cardNum * 100;
      return baseSort + cardSuffix + extraSuffixCode + 50; // +50 ensures 4-part sorts after 3-part variants
    }
  }
  // Fallback similar to PHP high number + hash
  const base = 99_999_999_000;
  const hash = simpleCrc32(cardId) % 1_000_000;
  return base + hash;
}

function simpleCrc32(str: string): number {
  // Simple CRC32 implementation for deterministic fallback
  let crc = 0 ^ -1;
  for (let i = 0; i < str.length; i++) {
    let c = str.charCodeAt(i);
    crc = (crc >>> 8) ^ CRC32_TABLE[(crc ^ c) & 0xff];
  }
  return (crc ^ -1) >>> 0;
}

// Precompute CRC table
const CRC32_TABLE = (() => {
  const table = new Array<number>(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/**
 * Transform card type to lowercase
 */
function transformCardType(rawType: string): string {
  return rawType.toLowerCase();
}

/**
 * Get card type from the raw card data with category information
 * Note: Songs are actions with the 'Song' subtype, not a separate type
 */
function getCardTypeFromRawDataWithCategory(rawCard: any, category: string): string {
  // Check explicit card_type field
  if (rawCard.card_type) {
    return rawCard.card_type.toLowerCase();
  }

  // Use the category from the API structure
  return category;
}

/**
 * Get card type from the raw card data (legacy function for backward compatibility)
 */
function getCardTypeFromRawData(rawCard: any): string {
  return getCardTypeFromRawDataWithCategory(rawCard, 'character');
}

/**
 * Transform magic ink colors to lowercase color array
 */
function transformColors(rawColors: string[]): string[] {
  return rawColors.map(color => color.toLowerCase());
}

/**
 * Transform rarity to lowercase
 */
function transformRarity(rawRarity: string): string {
  return rawRarity.toLowerCase();
}

/**
 * Extract franchises from searchable keywords
 */
function extractFranchises(keywords: string[]): string[] {
  // Franchises are typically in the searchable_keywords array
  return keywords || [];
}

/**
 * Convert foil type to snake_case (matches PHP logic)
 */
export function convertFoilTypeToSnakeCase(foilType: string): string {
  // Convert camelCase/PascalCase to snake_case (e.g., "RainbowPillars" -> "rainbow_pillars")
  return foilType
    .replace(/([A-Z])/g, '_$1')
    .toLowerCase()
    .replace(/^_/, ''); // Remove leading underscore
}

/**
 * Rarities that always ship a foil printing in a booster set. `special`
 * (promos, Illumineer's Quest cards) legitimately has none, and
 * enchanted/epic/iconic are foil-only so they always carry a foil variant.
 */
const FOIL_EXPECTED_RARITIES = new Set(['common', 'uncommon', 'rare', 'super', 'legendary']);

/**
 * Backfill foil variants the Ravensburger catalog forgot to publish.
 *
 * The API occasionally ships a card with nothing but its `Regular` variant even
 * though a foil printing exists — set 13's 205-207 (added late in the release)
 * are the known case. A foil-less card is not just cosmetically wrong
 * downstream: consumers treat "no foil variant" as "this card cannot be foil",
 * so it disappears from foil collections/shops and can never be granted.
 *
 * The inferred foil type is the dominant one among the card's own expansions
 * (Silver for every booster set so far), so alt-foil sets stay correct. The
 * foil mask URL stays null — the API has none to give — which renderers treat
 * as "shine the whole card". Once Ravensburger publishes the real variant, the
 * API data wins and this backfill becomes a no-op for that card.
 */
export function backfillMissingFoilVariants(cards: ProcessedCard[]): number {
  // Learn each expansion's foil type from the cards the API *did* ship foil data for.
  const foilTypesByExpansion = new Map<string, Map<string, number>>();
  for (const card of cards) {
    if (!card.foil?.type) continue;
    for (const expansion of card.expansions || []) {
      const counts = foilTypesByExpansion.get(expansion) || new Map<string, number>();
      counts.set(card.foil.type, (counts.get(card.foil.type) || 0) + 1);
      foilTypesByExpansion.set(expansion, counts);
    }
  }

  const dominantFoilType = (expansions: string[]): string | null => {
    let best: string | null = null;
    let bestCount = 0;
    for (const expansion of expansions || []) {
      for (const [foilType, count] of foilTypesByExpansion.get(expansion) || []) {
        if (count > bestCount) {
          best = foilType;
          bestCount = count;
        }
      }
    }
    return best;
  };

  let backfilled = 0;
  for (const card of cards) {
    if (!FOIL_EXPECTED_RARITIES.has(card.rarity)) continue;
    if ((card.variants || []).some((v) => v !== 'regular')) continue;

    const foilType = dominantFoilType(card.expansions);
    if (!foilType) {
      logger.warn(
        `⚠️  ${card.id} (${card.translations?.en?.name ?? '?'}) has no foil variant and no sibling card to infer one from — left as regular-only`
      );
      continue;
    }

    card.variants = [...(card.variants || ['regular']), convertFoilTypeToSnakeCase(foilType)];
    card.foil = { type: foilType };
    backfilled++;
    logger.warn(
      `⚠️  ${card.id} (${card.translations?.en?.name ?? '?'}, ${card.rarity}) has no foil variant in the API catalog — inferred "${foilType}" (no foil mask available)`
    );
  }

  return backfilled;
}

/**
 * Extract variant names from variant objects (matches PHP logic)
 */
export function extractVariants(rawVariants: any[], rarity?: string): string[] {
  const variants: string[] = [];
  let hasRegularVariant = false;
  const foilVariants: string[] = [];
  const rarityUpper = rarity ? rarity.toUpperCase() : '';
  
  // Process all variants (matches PHP foreach loop)
  for (const variant of rawVariants) {
    if (!variant.variant_id) continue;
    
    if (variant.variant_id === 'Regular') {
      if (!variant.foil_type || variant.foil_type === 'None') {
        // Regular variant without foil = normal card
        hasRegularVariant = true;
      } else {
        // Regular variant with foil_type = convert to snake_case
        const foilType = convertFoilTypeToSnakeCase(variant.foil_type);
        foilVariants.push(foilType);
      }
    } else if (variant.variant_id === 'Foiled' || variant.variant_id === 'StarterFoil') {
      // Foiled/StarterFoil variants always imply regular version exists too
      hasRegularVariant = true;
      if (variant.foil_type && variant.foil_type !== 'None') {
        const foilType = convertFoilTypeToSnakeCase(variant.foil_type);
        foilVariants.push(foilType);
      }
    }
  }
  
  // Build final variants array (matches PHP logic)
  // EPIC and ENCHANTED cards are foil-only, never include 'regular'
  if (rarityUpper === 'EPIC' || rarityUpper === 'ENCHANTED') {
    return foilVariants.length > 0 ? [...new Set(foilVariants)] : ['regular']; // Fallback
  } else {
    // For other rarities, include regular if it exists
    const finalVariants: string[] = [];
    if (hasRegularVariant) {
      finalVariants.push('regular');
    }
    finalVariants.push(...foilVariants);
    
    // Remove duplicates and ensure we have at least one variant
    const uniqueVariants = [...new Set(finalVariants)];
    return uniqueVariants.length > 0 ? uniqueVariants : ['regular']; // Fallback
  }
}

/**
 * Extract language-independent foil info from variant objects
 */
export function extractFoilInfo(rawVariants: any[]): FoilInfo | null {
  for (const variant of rawVariants) {
    if (!variant.foil_type || variant.foil_type === 'None') continue;
    if (!variant.foil_mask_url) continue;
    return {
      type: variant.foil_type,
    };
  }
  return null;
}

/**
 * Check if a card has a foil top layer mask in its variants
 */
export function hasFoilTopLayerMask(rawVariants: any[]): boolean {
  return rawVariants.some(v => v.foil_type && v.foil_type !== 'None' && v.foil_top_layer_mask_url);
}

/**
 * Check if a card has foil mask data in its variants
 */
export function hasFoilMask(rawVariants: any[]): boolean {
  return rawVariants.some(v => v.foil_type && v.foil_type !== 'None' && v.foil_mask_url);
}

/**
 * Build a per-language variant_images map for variants whose detail_image_url
 * differs from the base (variants[0]) — i.e. alt-art foil printings such as
 * the Set 12 Snow White / Seven Dwarfs silver foils. Returns null when no
 * variant has a distinct image so the field stays out of cards_all.json.
 */
export function extractVariantImagesByLanguage(
  rawVariants: any[],
  language: string,
  cardId: string
): Record<string, { image_url: string; image_small_url: string }> | null {
  if (!Array.isArray(rawVariants) || rawVariants.length < 2) return null;
  const baseUrl = rawVariants[0]?.detail_image_url;
  if (!baseUrl) return null;
  const out: Record<string, { image_url: string; image_small_url: string }> = {};
  for (let i = 1; i < rawVariants.length; i++) {
    const v = rawVariants[i];
    if (!v?.foil_type || v.foil_type === 'None') continue;
    if (!v.detail_image_url || v.detail_image_url === baseUrl) continue;
    const key = convertFoilTypeToSnakeCase(v.foil_type);
    out[key] = {
      image_url: `/lorcana/images/cards/${language}/full-${key}/${cardId}.webp`,
      image_small_url: `/lorcana/images/cards/${language}/thumbnail-${key}/${cardId}.webp`,
    };
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Recalculate sort_number for all cards using the generateSortOrder(id) logic
 */
function recalculateSortNumbers(cards: ProcessedCard[]): void {
  for (const card of cards) {
    card.sort_number = generateSortOrder(card.id);
  }
}

/**
 * Apply thumbnail hashes from hash-thumbnails.json file to cards
 */
async function applyThumbnailHashes(cards: ProcessedCard[], settings: any): Promise<void> {
  const hashFilePath = path.join(settings.paths.processedDataDir, 'hash-thumbnails.json');

  try {
    const hashFileContent = await fs.readFile(hashFilePath, 'utf-8');
    const hashData: HashData = JSON.parse(hashFileContent);

    let appliedCount = 0;
    let missingCount = 0;
    const missingCards: string[] = [];

    logger.info(`Loading hashes from: ${hashFilePath}`);
    logger.info(`Hash source: ${hashData.source_path}`);
    logger.info(`Generated at: ${hashData.generated_at}`);

    for (const card of cards) {
      const hash = hashData.hashes[card.id];
      if (hash) {
        card.base64_thumbnail = hash;
        appliedCount++;
      } else {
        card.base64_thumbnail = null;
        missingCards.push(card.id);
        missingCount++;
      }
    }

    logger.info(`Thumbnail hashes: ${appliedCount} applied, ${missingCount} missing`);

    if (missingCount > 0) {
      logger.warn(`Missing hashes for ${missingCount} cards:`);
      for (const cardId of missingCards.slice(0, 5)) { // Show first 5
        logger.warn(`  - ${cardId}`);
      }
      if (missingCards.length > 5) {
        logger.warn(`  ... and ${missingCards.length - 5} more`);
      }
      logger.info(`💡 Run 'bun lorcana hash-thumbnails' to generate missing thumbnail hashes`);
    }

  } catch (error) {
    if ((error as any).code === 'ENOENT') {
      logger.warn('No hash-thumbnails.json found, setting all hashes to null');
      logger.info(`💡 Run 'bun lorcana hash-thumbnails' to generate thumbnail hashes`);
    } else {
      logger.error('Failed to load hash-thumbnails.json:', error);
      logger.warn('Setting all thumbnail hashes to null');
    }

    // Set all cards to null hashes
    for (const card of cards) {
      card.base64_thumbnail = null;
    }
  }
}

/**
 * Normalize franchise names according to the FRANCHISE_NORMALIZATION map
 * This ensures consistent franchise naming across all cards
 */
export function normalizeFranchises(cards: ProcessedCard[]): void {
  let normalizedCount = 0;

  for (const card of cards) {
    if (card.franchises && Array.isArray(card.franchises)) {
      const originalFranchises = [...card.franchises];
      card.franchises = card.franchises.map(franchise =>
        FRANCHISE_NORMALIZATION[franchise] || franchise
      );

      // Check if any franchises were normalized
      if (JSON.stringify(originalFranchises) !== JSON.stringify(card.franchises)) {
        normalizedCount++;
      }
    }
  }

  logger.info(`Normalized franchises on ${normalizedCount} cards`);
}

/**
 * Generate franchises data from processed cards (matches PHP processFranchises function)
 */
export function generateFranchisesData(cards: ProcessedCard[]): Record<string, ProcessedFranchise> {
  const allFranchises: Record<string, ProcessedFranchise> = {};

  for (const card of cards) {
    if (card.franchises && Array.isArray(card.franchises)) {
      for (const franchiseName of card.franchises) {
        if (!franchiseName || typeof franchiseName !== 'string') continue;

        // Simple franchise entry with just the name (matches PHP structure)
        if (!allFranchises[franchiseName]) {
          allFranchises[franchiseName] = {
            name: franchiseName
          };
        }
      }
    }
  }

  return allFranchises;
}

/**
 * Generate artists data from processed cards
 * Handles multiple artists separated by " / "
 */
export function generateArtistsData(cards: ProcessedCard[]): Record<string, ProcessedArtist> {
  const allArtists: Record<string, ProcessedArtist> = {};

  for (const card of cards) {
    if (card.author && typeof card.author === 'string') {
      // Split by " / " to handle multiple artists per card
      const artists = card.author.split(' / ').map(a => a.trim());

      for (const artistName of artists) {
        if (!artistName) continue;

        // Simple artist entry with just the name
        if (!allArtists[artistName]) {
          allArtists[artistName] = {
            name: artistName
          };
        }
      }
    }
  }

  return allArtists;
}

/**
 * Generate dynamic config data from processed cards (matches PHP generateDynamicConfig function)
 */
export function generateDynamicConfigData(cards: ProcessedCard[]): DynamicConfig {
  // Extract unique values for dynamic config
  const cardTypes = new Set<string>();
  const rarities = new Set<string>();
  const abilities = new Set<string>();
  const subtypes = new Set<string>();
  const artists = new Set<string>();

  for (const card of cards) {
    // Extract card types
    if (card.type) {
      cardTypes.add(card.type);
    }

    // Extract rarities
    if (card.rarity) {
      rarities.add(card.rarity);
    }

    // Extract abilities
    if (card.abilities && Array.isArray(card.abilities)) {
      for (const ability of card.abilities) {
        if (ability && typeof ability === 'string') {
          abilities.add(ability);
        }
      }
    }

    // Extract subtypes
    if (card.subtypes && Array.isArray(card.subtypes)) {
      for (const subtype of card.subtypes) {
        if (subtype && typeof subtype === 'string') {
          subtypes.add(subtype);
        }
      }
    }

    // Extract artists (split by " / " to handle multiple artists)
    if (card.author && typeof card.author === 'string') {
      const authorNames = card.author.split(' / ').map(a => a.trim());
      for (const artistName of authorNames) {
        if (artistName) {
          artists.add(artistName);
        }
      }
    }
  }

  // Convert to sorted arrays and capitalize appropriately
  const sortedCardTypes = Array.from(cardTypes).sort().map(type =>
    type.charAt(0).toUpperCase() + type.slice(1) // Capitalize first letter
  );

  const sortedRarities = Array.from(rarities).sort().map(rarity =>
    // Transform rarities to match display format
    rarity.split('_').map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ')
  );

  const sortedAbilities = Array.from(abilities).sort();
  const sortedSubtypes = Array.from(subtypes).sort();
  const sortedArtists = Array.from(artists).sort();

  return {
    cardTypes: sortedCardTypes,
    rarities: sortedRarities,
    abilities: sortedAbilities,
    subtypes: sortedSubtypes,
    artists: sortedArtists,
    generatedAt: new Date().toISOString(),
    totalCards: cards.length
  };
}

/**
 * Generate variant types data from processed cards (matches PHP generateVariantTypes function)
 */
export function generateVariantTypesData(cards: ProcessedCard[]): VariantType[] {
  // Collect all unique variants from cards
  const allVariants = new Set<string>();
  for (const card of cards) {
    if (card.variants && Array.isArray(card.variants)) {
      for (const variant of card.variants) {
        if (variant && typeof variant === 'string') {
          allVariants.add(variant);
        }
      }
    }
  }
  
  // Define variant type information (matches PHP variantTypeMap)
  const variantTypeMap: Record<string, { name: string; description: string }> = {
    regular: {
      name: 'Regular',
      description: 'Standard non-foil version of the card'
    },
    silver: {
      name: 'Silver Foil',
      description: 'Standard foil version with silver foiling'
    },
    rainbow_pillars: {
      name: 'Rainbow Pillars',
      description: 'Special foil treatment with rainbow pillar effect'
    },
    satin: {
      name: 'Satin Foil',
      description: 'Epic rarity foil with satin finish'
    },
    magma: {
      name: 'Magma Foil',
      description: 'Enchanted rarity foil with magma effect'
    },
    lava: {
      name: 'Lava Foil',
      description: 'Special foil treatment with lava effect'
    },
    sea_wave: {
      name: 'Sea Wave',
      description: 'Legendary foil treatment with sea wave pattern'
    },
    vertical_wave: {
      name: 'Vertical Wave',
      description: 'Special foil treatment with vertical wave pattern'
    },
    tempest: {
      name: 'Tempest Foil',
      description: 'Challenge card foil with tempest effect'
    },
    lore: {
      name: 'Lore Foil',
      description: 'Special foil treatment with lore effect'
    },
    glitter: {
      name: 'Glitter Foil',
      description: 'Special foil treatment with glitter effect'
    },
    free_form2: {
      name: 'Free Form',
      description: 'Special foil treatment with free form pattern'
    },
    gold: {
      name: 'Gold Foil',
      description: 'Special foil treatment with gold effect'
    }
  };
  
  // Build variant types array for found variants
  const variantTypes: VariantType[] = [];
  const foundVariants = Array.from(allVariants).sort(); // Sort alphabetically
  
  for (const variantId of foundVariants) {
    if (variantTypeMap[variantId]) {
      variantTypes.push({
        id: variantId,
        name: variantTypeMap[variantId].name,
        description: variantTypeMap[variantId].description
      });
    } else {
      // Handle unknown variants with a default format
      const displayName = variantId.split('_').map(word => 
        word.charAt(0).toUpperCase() + word.slice(1)
      ).join(' ');
      variantTypes.push({
        id: variantId,
        name: displayName,
        description: `Special foil treatment: ${displayName}`
      });
    }
  }
  
  return variantTypes;
}

/**
 * Show help for the build command
 */
function showBuildHelp(): void {
  console.log('lorcana-cli build - Build processed card data from raw API responses');
  console.log('');
  console.log('Usage:');
  console.log('  bun lorcana build [options]');
  console.log('');
  console.log('Default Behavior:');
  console.log('  The build command now shows a git-style diff of all changes and prompts');
  console.log('  for confirmation before writing files. This prevents accidental overwrites');
  console.log('  from API changes or config conflicts.');
  console.log('');
  console.log('Options:');
  console.log('  --output-suffix <suffix>     Append suffix to output filenames');
  console.log('  --allow-translation-loss     Write even if a language lost >10% of its translations');
  console.log('  --dry-run                    Show diff without writing files (no prompt)');
  console.log('  --skip-confirmation          Skip confirmation prompt and write immediately');
  console.log('  -y, --yes                    Auto-accept changes and write immediately (alias for --skip-confirmation)');
  console.log('  -v, --verbose                Enable verbose logging and detailed diffs');
  console.log('  -h, --help                   Show this help message');
  console.log('');
  console.log('Examples:');
  console.log('  bun lorcana build                           # Show diff and prompt for confirmation');
  console.log('  bun lorcana build --dry-run                 # Preview changes without writing');
  console.log('  bun lorcana build --skip-confirmation       # Write immediately (CI/automated workflows)');
  console.log('  bun lorcana build --yes                     # Auto-accept changes and write immediately');
  console.log('  bun lorcana build --verbose                 # Show detailed field-level diffs');
  console.log('  bun lorcana build --output-suffix .new      # Save with .new suffix');
  console.log('');
  console.log('Input:');
  console.log('  Raw API data from data/raw/catalog_*.json (generated by fetch command)');
  console.log('  Configuration from config/ (overrides, additions, mappings)');
  console.log('');
  console.log('Output:');
  console.log('  cards_all.json          - Processed card data with translations');
  console.log('  sets_all.json           - Set/expansion data with translations');
  console.log('  franchises_all.json     - Franchise/theme data');
  console.log('  artists_all.json        - Artist/illustrator data');
  console.log('  dynamic-config.json     - Card statistics (types, rarities, abilities, artists, etc.)');
  console.log('  variant-types.json      - Variant type definitions with descriptions');
  console.log('  coconut_cards.json      - [Format Coconut] cards (rules text from config/coconut-cards.json)');
  console.log('  All files written to src/games/lorcana/');
  console.log('');
  console.log('Diff Report Features:');
  console.log('  - Git-style diff with + (added), - (removed), ~ (modified)');
  console.log('  - Field-level comparison showing exact value changes');
  console.log('  - Collision warnings for card-clones.json conflicts');
  console.log('  - Summary counts for all data types');
  console.log('  - Color-coded output for better readability');
}

/**
 * Commander factory for the `build` command. Raw argv passthrough — all flag
 * parsing, help output and behavior live in executeBuildCommand.
 */
export function createBuildCommand(): Command {
  return rawArgsCommand(
    'build',
    '[2] Build processed card data from raw API responses',
    executeBuildCommand,
  );
}
