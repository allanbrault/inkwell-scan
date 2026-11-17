/**
 * Fetch API Command
 *
 * This command fetches and caches raw API responses from the Ravensburger Lorcana API
 * without processing them. This provides a foundation for the build command and allows
 * for offline development.
 *
 * Exported as a commander Command factory (`createFetchCommand`); the raw-args
 * entry point (`executeFetchCommand`) does the parsing.
 */

import type { Command } from 'commander';
import { rawArgsCommand } from './rawArgsCommand';
import { LorcanaApiClient, logger } from '../utils/index';
import { loadExtensions } from '../extensions';
import { loadSettings } from '../config/settings';
import { showNextCommandSuggestions } from '../utils/nextCommands';
import { safeParseArgs } from '../utils/parseArgsHelper';

export interface FetchCommandOptions {
  language?: string;
  source?: string;
  'verbose'?: boolean;
}

export interface ResolvedFetchSources {
  source: string;
  valid: boolean;
  validSources: string[];
  fetchRavensburger: boolean;
  fetchJp: boolean;
  fetchZh: boolean;
}

/**
 * True when this build registers the Chinese fetchers (`--source zh`). They
 * need app request keys, so a public copy of the toolkit has none and does
 * not offer the source.
 */
export async function hasChineseFetchers(): Promise<boolean> {
  return Boolean((await loadExtensions())?.chineseFetchers?.length);
}

/**
 * Determine which sources to fetch. `--language` implies ravensburger.
 * Chinese cards will not be released — ZH endpoints are skipped unless
 * explicitly requested via `--source zh`, which only a build with the
 * Chinese fetchers (`withZh`) accepts.
 */
export function resolveFetchSources(
  options: Pick<FetchCommandOptions, 'language' | 'source'>,
  withZh = true
): ResolvedFetchSources {
  const source = options.language ? 'ravensburger' : (options.source || 'all');
  const validSources = withZh ? ['all', 'ravensburger', 'jp', 'zh'] : ['all', 'ravensburger', 'jp'];
  return {
    source,
    valid: validSources.includes(source),
    validSources,
    fetchRavensburger: source === 'all' || source === 'ravensburger',
    fetchJp: source === 'all' || source === 'jp',
    // Chinese cards will not be released — skip ZH endpoints unless explicitly requested
    fetchZh: source === 'zh',
  };
}

/**
 * Sum card counts across the category arrays of a catalog `cards` record.
 */
export function countCatalogCards(cards: Record<string, unknown>): number {
  return Object
    .values(cards)
    .reduce<number>((sum, category) => {
      return sum + (Array.isArray(category) ? category.length : 0);
    }, 0);
}

/**
 * Core fetch command logic (post-parse).
 */
export async function runFetchCommand(options: FetchCommandOptions & { help?: boolean }): Promise<void> {
  try {
    const withZh = await hasChineseFetchers();

    // Show help if requested
    if (options.help) {
      showFetchHelp(withZh);
      return;
    }

    // Set log level based on verbose flag
    if (options.verbose) {
      logger.info('Verbose mode enabled');
    }

    const apiClient = new LorcanaApiClient();
    const settings = loadSettings();
    const startTime = Date.now();

    // Determine effective source: --language implies ravensburger
    const { source, valid, validSources, fetchRavensburger, fetchJp, fetchZh } = resolveFetchSources(options, withZh);
    if (!valid) {
      logger.error(`Invalid source: ${source}. Must be one of: ${validSources.join(', ')}`);
      process.exit(1);
    }

    // Ravensburger fetch
    if (fetchRavensburger) {
      if (options.language) {
        // Fetch specific language
        logger.info(`Fetching fresh catalog data for language: ${options.language}`);
        const result = await apiClient.fetchCatalog(options.language);

        logger.info(`✓ Fetched and saved raw data for ${options.language}`);

        // Show basic stats
        if (result.data.cards) {
          const totalCards = countCatalogCards(result.data.cards as Record<string, unknown>);
          logger.info(`  Cards: ${totalCards}`);
        }
        if (result.data.card_sets) {
          logger.info(`  Sets: ${result.data.card_sets.length}`);
        }

      } else {
        // Fetch all supported languages
        logger.info('Fetching fresh catalog data for all supported Ravensburger languages...');
        const results = await apiClient.fetchAllCatalogs();

        const languages = Object.keys(results);
        logger.info(`✓ Fetched and saved raw data for ${languages.length} languages`);

        // Show detailed stats for each language
        logger.info(`  Languages and card counts:`);
        let maxCards = 0;
        let totalSets = 0;
        for (const [lang, result] of Object.entries(results)) {
          let cardCount = 0;
          let setCount = 0;

          if (result.data.cards) {
            cardCount = countCatalogCards(result.data.cards as Record<string, unknown>);
            maxCards = Math.max(maxCards, cardCount);
          }
          if (result.data.card_sets) {
            setCount = result.data.card_sets.length;
            totalSets = Math.max(totalSets, setCount);
          }

          logger.info(`    ${lang.toUpperCase()}: ${cardCount} cards, ${setCount} sets`);
        }

        logger.info(`  Total: ${languages.length} Ravensburger languages fetched`);
      }
    }

    // Japanese fetch (Takara Tomy)
    if (fetchJp) {
      try {
        const { fetchJapaneseCards } = await import('./fetch-jp');
        await fetchJapaneseCards(settings, options.verbose || false);
      } catch (error) {
        logger.error('Japanese card fetch failed:', error);
        if (source === 'jp') throw error; // Re-throw if this was the only requested source
      }
    }

    // Chinese fetch — pulls from two sources that are merged at build time:
    //   • Yantootech: official-blessed app data, has rules_text/flavor_text but lags on newer sets
    //   • iyingdi (旅法师营地): more current images and names; covers set 8+ that Yantootech misses
    if (fetchZh) {
      const fetchers = (await loadExtensions())?.chineseFetchers;
      if (!fetchers?.length) {
        const message = 'Chinese sources are not part of this build (they need app request keys)';
        logger.error(message);
        if (source === 'zh') throw new Error(message);
      }
      for (const { label, fetch } of fetchers ?? []) {
        try {
          await fetch(settings, options.verbose || false);
        } catch (error) {
          logger.error(`Chinese card fetch (${label}) failed:`, error);
          if (source === 'zh') throw error;
        }
      }
    }

    const duration = Math.round((Date.now() - startTime) / 1000);
    logger.info(`Raw data fetch completed successfully in ${duration}s`);

    // Show suggested next commands
    showNextCommandSuggestions('fetch');

  } catch (error) {
    logger.error('Fetch command failed:', error);
    process.exit(1);
  }
}

/**
 * Execute the fetch command (legacy raw-args entry point)
 */
export async function executeFetchCommand(args: string[]): Promise<void> {
  try {
    const withZh = await hasChineseFetchers();
    // Parse command line arguments with safe error handling
    const options = safeParseArgs<FetchCommandOptions & { help?: boolean }>({
      args,
      options: {
        language: {
          type: 'string',
          short: 'l',
          default: undefined
        },
        source: {
          type: 'string',
          short: 's',
          default: undefined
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
      allowPositionals: true
    }, () => showFetchHelp(withZh));

    await runFetchCommand(options);
  } catch (error) {
    logger.error('Fetch command failed:', error);
    process.exit(1);
  }
}

/**
 * Commander Command factory for the fetch command.
 * Registered by the CLI integration step (not wired in cli.ts yet).
 *
 * Uses the shared raw-args adapter so flag parsing, help output, and error
 * handling stay byte-compatible with the legacy CLI (safeParseArgs handles
 * -l/--language, -s/--source, -v/--verbose, -h/--help).
 */
export function createFetchCommand(): Command {
  return rawArgsCommand(
    'fetch',
    '[1] Fetch and cache API data from Ravensburger',
    executeFetchCommand
  );
}

/**
 * Show help for the fetch command. The zh lines only in a build with the
 * Chinese fetchers (`withZh`).
 */
export function showFetchHelp(withZh = true): void {
  console.log('lorcana-cli fetch - Fetch fresh card data from all sources');
  console.log('');
  console.log('Usage:');
  console.log('  bun lorcana fetch [options]');
  console.log('');
  console.log('Sources:');
  console.log('  Ravensburger API (en, de, fr, it), Takara Tomy (ja)');
  if (withZh) {
    console.log('  zh (sets 1-9): only in a build that registers the Chinese fetchers; skipped by');
    console.log('        default, use --source zh to fetch them explicitly.');
  }
  console.log('');
  console.log('Options:');
  console.log('  -l, --language <lang>   Fetch specific Ravensburger language (en, de, fr, it)');
  console.log(`  -s, --source <source>   Fetch specific source: all (default), ravensburger, jp${withZh ? ', zh' : ''}`);
  console.log('  -v, --verbose           Enable verbose logging');
  console.log('  -h, --help              Show this help message');
  console.log('');
  console.log('Examples:');
  console.log(withZh
    ? '  bun lorcana fetch                        # Fetch Ravensburger + JP (ZH skipped by default)'
    : '  bun lorcana fetch                        # Fetch Ravensburger + JP');
  console.log('  bun lorcana fetch --source ravensburger   # Fetch Ravensburger only');
  console.log('  bun lorcana fetch --source jp             # Fetch Japanese only');
  if (withZh) console.log('  bun lorcana fetch --source zh             # Fetch Chinese only');
  console.log('  bun lorcana fetch --language en           # Fetch English from Ravensburger');
  console.log('  bun lorcana fetch --verbose               # Show detailed progress');
  console.log('');
  console.log('Output:');
  console.log('  Raw API data is saved to data/raw/ for processing by the build command.');
  console.log('  JP data:    catalog_ja.json (normalized)');
  if (withZh) console.log('  ZH data:    catalog_zh*.json when fetched; merged at build time');
}
