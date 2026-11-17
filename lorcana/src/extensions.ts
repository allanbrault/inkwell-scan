/**
 * What the `lorcana` CLI adds when its full build is present.
 *
 * The public pipeline (fetch, images, thumbnails, crops, hashes, build) runs
 * on its own. A full build can register more through one module,
 * ./private-extensions.ts, which a public copy of this package does not have:
 * further commands, a request profile for the catalog API, marketplace ids
 * on each built card, and the matching next-step suggestions. Without it the
 * commands are simply absent and the build writes empty `cardmarket` /
 * `tcgplayer` maps, so cards_all.json keeps the same shape.
 *
 * Presence is checked with `existsSync`, not by catching the import: when the
 * module IS there, a mistake inside it must fail loudly, not quietly turn the
 * extensions off.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Command } from 'commander';
import type { LorcanaSettings } from './config/settings';
import type { ProcessedCard } from './commands/build-cards';
import type { CommandSuggestion } from './utils/nextCommands';

/** Marketplace ids for each built card (`cardmarket` / `tcgplayer`, keyed by variant). */
export interface MarketplaceMapper {
  /** A card's ids as first processed from the catalog. */
  map(cardId: string, variants: string[]): Pick<ProcessedCard, 'cardmarket' | 'tcgplayer'>;
  /** Recompute every card's ids once clones, overrides and backfills have settled its variants. */
  recalculate(cards: ProcessedCard[]): void;
}

export interface LorcanaExtensions {
  /** Request profile for the catalog API (replaces settings.api.userAgent). */
  api?: { userAgent: string };
  /**
   * Adds commands at a point of the CLI listing: 'prepare' after crop-finder,
   * 'publish' after build.
   */
  registerCommands(program: Command, slot: 'prepare' | 'publish'): void;
  /** Loads the build's marketplace mapper; `loaded` lines are logged with the other config counts. */
  loadMarketplace(): Promise<{ mapper: MarketplaceMapper; loaded: string[] }>;
  /** The next-step suggestions of the full workflow (replaces the public table). */
  nextCommands: Record<string, CommandSuggestion[]>;
  /** Extra `config --list` lines for the files the extension reads. */
  configListing(settings: LorcanaSettings): string[];
  /**
   * The Chinese catalog fetchers (`fetch --source zh`), in order. Their
   * sources need app request keys, so they are not part of the public build.
   */
  chineseFetchers?: { label: string; fetch(settings: LorcanaSettings, verbose: boolean): Promise<void> }[];
}

/** The public build: no marketplace data, every card gets empty maps. */
export const EMPTY_MARKETPLACE: MarketplaceMapper = {
  map: () => ({ cardmarket: {}, tcgplayer: {} }),
  recalculate: () => {},
};

const EXTENSIONS_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'private-extensions.ts');

let loaded: Promise<LorcanaExtensions | null> | undefined;

/** The full build's extensions, or null when this copy of the package has none. */
export function loadExtensions(): Promise<LorcanaExtensions | null> {
  loaded ??= (async () => {
    if (!existsSync(EXTENSIONS_FILE)) return null;
    const mod = (await import(EXTENSIONS_FILE)) as { extensions?: LorcanaExtensions };
    if (!mod.extensions) throw new Error(`${EXTENSIONS_FILE} exports no \`extensions\``);
    return mod.extensions;
  })();
  return loaded;
}
