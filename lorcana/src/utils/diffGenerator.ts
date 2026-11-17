/**
 * Diff Generator Utility
 *
 * Generates git-style diffs between old and new card data files.
 * Supports detailed field-level comparison for cards, sets, franchises, and other data.
 */

import fs from 'fs/promises';
import path from 'path';
import readline from 'readline';

// Color codes for terminal output
const colors = {
  reset: '\x1b[0m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
};

interface ProcessedCard {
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
  }>;
}

interface ProcessedSet {
  id: string;
  type: string;
  translations: Record<string, {
    name: string;
    image_url: string;
  }>;
}

interface ProcessedFranchise {
  name: string;
}

interface ProcessedArtist {
  name: string;
}

interface DynamicConfig {
  cardTypes: string[];
  rarities: string[];
  abilities: string[];
  subtypes: string[];
  artists: string[];
  generatedAt: string;
  totalCards: number;
}

interface VariantType {
  id: string;
  name: string;
  description: string;
}

interface CardFieldDiff {
  field: string;
  oldValue: any;
  newValue: any;
}

interface CardDiff {
  id: string;
  name: string;
  changes: CardFieldDiff[];
}

interface DiffReport {
  cards: {
    modified: CardDiff[];
    added: ProcessedCard[];
    removed: ProcessedCard[];
  };
  sets: {
    modified: any[];
    added: ProcessedSet[];
    removed: ProcessedSet[];
  };
  franchises: {
    added: ProcessedFranchise[];
    removed: ProcessedFranchise[];
  };
  artists: {
    added: ProcessedArtist[];
    removed: ProcessedArtist[];
  };
  dynamicConfig: {
    changed: boolean;
    changes: CardFieldDiff[];
  };
  variantTypes: {
    added: VariantType[];
    removed: VariantType[];
    modified: any[];
  };
  collisionWarnings: string[];
}

/**
 * Load existing JSON file if it exists
 */
async function loadExistingFile<T>(filePath: string): Promise<T | null> {
  try {
    const data = await fs.readFile(filePath, 'utf-8');
    return JSON.parse(data);
  } catch (error) {
    if ((error as any).code === 'ENOENT') {
      return null; // File doesn't exist yet
    }
    throw error;
  }
}

/**
 * Deep comparison of two values
 */
function isEqual(a: any, b: any): boolean {
  if (a === b) return true;
  if (a == null || b == null) return false;
  if (typeof a !== typeof b) return false;

  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((val, idx) => isEqual(val, b[idx]));
  }

  if (typeof a === 'object' && typeof b === 'object') {
    const keysA = Object.keys(a).sort();
    const keysB = Object.keys(b).sort();
    if (!isEqual(keysA, keysB)) return false;
    return keysA.every(key => isEqual(a[key], b[key]));
  }

  return false;
}

/**
 * Format value for display in diff
 */
function formatValue(value: any): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') return `"${value}"`;
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    if (value.length <= 3) return `[${value.map(formatValue).join(', ')}]`;
    return `[${value.slice(0, 3).map(formatValue).join(', ')}, ... +${value.length - 3} more]`;
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value);
    if (keys.length === 0) return '{}';
    if (keys.length <= 2) {
      return `{${keys.map(k => `${k}: ${formatValue(value[k])}`).join(', ')}}`;
    }
    return `{${keys.slice(0, 2).map(k => `${k}: ${formatValue(value[k])}`).join(', ')}, ... +${keys.length - 2} more}`;
  }
  return String(value);
}

/**
 * Compare two cards and return list of changed fields
 */
function compareCards(oldCard: ProcessedCard, newCard: ProcessedCard): CardFieldDiff[] {
  const changes: CardFieldDiff[] = [];
  const fieldsToCompare: (keyof ProcessedCard)[] = [
    'cost', 'strength', 'willpower', 'quest_value', 'move_cost',
    'author', 'type', 'colors', 'ink', 'rarity', 'expansions',
    'franchises', 'abilities', 'subtypes', 'variants', 'cardmarket', 'tcgplayer',
    'base64_thumbnail', 'translations', 'sort_number', 'set_rotation_state'
  ];

  for (const field of fieldsToCompare) {
    const oldValue = oldCard[field];
    const newValue = newCard[field];

    if (!isEqual(oldValue, newValue)) {
      changes.push({
        field: String(field),
        oldValue,
        newValue
      });
    }
  }

  return changes;
}

/**
 * Compare two sets and return list of changed fields
 */
function compareSets(oldSet: ProcessedSet, newSet: ProcessedSet): CardFieldDiff[] {
  const changes: CardFieldDiff[] = [];

  if (oldSet.type !== newSet.type) {
    changes.push({ field: 'type', oldValue: oldSet.type, newValue: newSet.type });
  }

  if (!isEqual(oldSet.translations, newSet.translations)) {
    changes.push({
      field: 'translations',
      oldValue: oldSet.translations,
      newValue: newSet.translations
    });
  }

  return changes;
}

/**
 * Generate comprehensive diff report
 */
export async function generateDiff(
  outputDir: string,
  newCards: ProcessedCard[],
  newSets: ProcessedSet[],
  newFranchises: ProcessedFranchise[],
  newArtists: ProcessedArtist[],
  newConfig: DynamicConfig,
  newVariantTypes: VariantType[],
  collisionWarnings: string[]
): Promise<DiffReport> {
  // Load existing files
  const oldCards = await loadExistingFile<ProcessedCard[]>(path.join(outputDir, 'cards_all.json'));
  const oldSets = await loadExistingFile<ProcessedSet[]>(path.join(outputDir, 'sets_all.json'));
  const oldFranchises = await loadExistingFile<ProcessedFranchise[]>(path.join(outputDir, 'franchises_all.json'));
  const oldArtists = await loadExistingFile<ProcessedArtist[]>(path.join(outputDir, 'artists_all.json'));
  const oldConfig = await loadExistingFile<DynamicConfig>(path.join(outputDir, 'dynamic-config.json'));
  const oldVariantTypes = await loadExistingFile<VariantType[]>(path.join(outputDir, 'variant-types.json'));

  const report: DiffReport = {
    cards: { modified: [], added: [], removed: [] },
    sets: { modified: [], added: [], removed: [] },
    franchises: { added: [], removed: [] },
    artists: { added: [], removed: [] },
    dynamicConfig: { changed: false, changes: [] },
    variantTypes: { added: [], removed: [], modified: [] },
    collisionWarnings
  };

  // Compare cards
  if (oldCards) {
    const oldCardMap = new Map(oldCards.map(c => [c.id, c]));
    const newCardMap = new Map(newCards.map(c => [c.id, c]));

    // Find modified and added cards
    for (const newCard of newCards) {
      const oldCard = oldCardMap.get(newCard.id);
      if (!oldCard) {
        report.cards.added.push(newCard);
      } else {
        const changes = compareCards(oldCard, newCard);
        if (changes.length > 0) {
          const cardName = newCard.translations.en?.name || newCard.id;
          const cardTitle = newCard.translations.en?.title || '';
          const fullName = cardTitle ? `${cardName} - ${cardTitle}` : cardName;
          report.cards.modified.push({
            id: newCard.id,
            name: fullName,
            changes
          });
        }
      }
    }

    // Find removed cards
    for (const oldCard of oldCards) {
      if (!newCardMap.has(oldCard.id)) {
        report.cards.removed.push(oldCard);
      }
    }
  } else {
    // No old cards, all are new
    report.cards.added = newCards;
  }

  // Compare sets
  if (oldSets) {
    const oldSetMap = new Map(oldSets.map(s => [s.id, s]));
    const newSetMap = new Map(newSets.map(s => [s.id, s]));

    for (const newSet of newSets) {
      const oldSet = oldSetMap.get(newSet.id);
      if (!oldSet) {
        report.sets.added.push(newSet);
      } else {
        const changes = compareSets(oldSet, newSet);
        if (changes.length > 0) {
          report.sets.modified.push({
            id: newSet.id,
            name: newSet.translations.en?.name || newSet.id,
            changes
          });
        }
      }
    }

    for (const oldSet of oldSets) {
      if (!newSetMap.has(oldSet.id)) {
        report.sets.removed.push(oldSet);
      }
    }
  } else {
    report.sets.added = newSets;
  }

  // Compare franchises
  if (oldFranchises) {
    const oldFranchiseSet = new Set(oldFranchises.map(f => f.name));
    const newFranchiseSet = new Set(newFranchises.map(f => f.name));

    for (const franchise of newFranchises) {
      if (!oldFranchiseSet.has(franchise.name)) {
        report.franchises.added.push(franchise);
      }
    }

    for (const franchise of oldFranchises) {
      if (!newFranchiseSet.has(franchise.name)) {
        report.franchises.removed.push(franchise);
      }
    }
  } else {
    report.franchises.added = newFranchises;
  }

  // Compare artists
  if (oldArtists) {
    const oldArtistSet = new Set(oldArtists.map(a => a.name));
    const newArtistSet = new Set(newArtists.map(a => a.name));

    for (const artist of newArtists) {
      if (!oldArtistSet.has(artist.name)) {
        report.artists.added.push(artist);
      }
    }

    for (const artist of oldArtists) {
      if (!newArtistSet.has(artist.name)) {
        report.artists.removed.push(artist);
      }
    }
  } else {
    report.artists.added = newArtists;
  }

  // Compare dynamic config
  if (oldConfig) {
    const configChanges: CardFieldDiff[] = [];

    if (oldConfig.totalCards !== newConfig.totalCards) {
      configChanges.push({
        field: 'totalCards',
        oldValue: oldConfig.totalCards,
        newValue: newConfig.totalCards
      });
    }

    const fieldsToCompare: (keyof DynamicConfig)[] = ['cardTypes', 'rarities', 'abilities', 'subtypes', 'artists'];
    for (const field of fieldsToCompare) {
      if (!isEqual(oldConfig[field], newConfig[field])) {
        configChanges.push({
          field: String(field),
          oldValue: oldConfig[field],
          newValue: newConfig[field]
        });
      }
    }

    if (configChanges.length > 0) {
      report.dynamicConfig.changed = true;
      report.dynamicConfig.changes = configChanges;
    }
  } else {
    report.dynamicConfig.changed = true;
    report.dynamicConfig.changes = [
      { field: 'created', oldValue: null, newValue: newConfig }
    ];
  }

  // Compare variant types
  if (oldVariantTypes) {
    const oldVariantMap = new Map(oldVariantTypes.map(v => [v.id, v]));
    const newVariantMap = new Map(newVariantTypes.map(v => [v.id, v]));

    for (const newVariant of newVariantTypes) {
      const oldVariant = oldVariantMap.get(newVariant.id);
      if (!oldVariant) {
        report.variantTypes.added.push(newVariant);
      } else if (!isEqual(oldVariant, newVariant)) {
        report.variantTypes.modified.push({
          id: newVariant.id,
          oldName: oldVariant.name,
          newName: newVariant.name,
          oldDescription: oldVariant.description,
          newDescription: newVariant.description
        });
      }
    }

    for (const oldVariant of oldVariantTypes) {
      if (!newVariantMap.has(oldVariant.id)) {
        report.variantTypes.removed.push(oldVariant);
      }
    }
  } else {
    report.variantTypes.added = newVariantTypes;
  }

  return report;
}

/**
 * Format and display the diff report
 */
export function formatDiffOutput(report: DiffReport, verbose: boolean = false): void {
  const hasChanges =
    report.cards.modified.length > 0 ||
    report.cards.added.length > 0 ||
    report.cards.removed.length > 0 ||
    report.sets.modified.length > 0 ||
    report.sets.added.length > 0 ||
    report.sets.removed.length > 0 ||
    report.franchises.added.length > 0 ||
    report.franchises.removed.length > 0 ||
    report.artists.added.length > 0 ||
    report.artists.removed.length > 0 ||
    report.dynamicConfig.changed ||
    report.variantTypes.added.length > 0 ||
    report.variantTypes.removed.length > 0 ||
    report.variantTypes.modified.length > 0;

  if (!hasChanges && report.collisionWarnings.length === 0) {
    console.log(`\n${colors.green}${colors.bold}✓ No changes detected${colors.reset}`);
    console.log(`${colors.dim}All output files are up to date.${colors.reset}\n`);
    return;
  }

  // Print header
  console.log(`\n${colors.bold}${'═'.repeat(65)}${colors.reset}`);
  console.log(`${colors.cyan}${colors.bold}📊 CHANGES SUMMARY${colors.reset}`);
  console.log(`${colors.bold}${'═'.repeat(65)}${colors.reset}\n`);

  // Summary
  const cardSummary = [
    report.cards.modified.length > 0 ? `${colors.yellow}${report.cards.modified.length} modified${colors.reset}` : null,
    report.cards.added.length > 0 ? `${colors.green}${report.cards.added.length} added${colors.reset}` : null,
    report.cards.removed.length > 0 ? `${colors.red}${report.cards.removed.length} removed${colors.reset}` : null
  ].filter(Boolean).join(', ') || `${colors.dim}No changes${colors.reset}`;

  const setSummary = [
    report.sets.modified.length > 0 ? `${colors.yellow}${report.sets.modified.length} modified${colors.reset}` : null,
    report.sets.added.length > 0 ? `${colors.green}${report.sets.added.length} added${colors.reset}` : null,
    report.sets.removed.length > 0 ? `${colors.red}${report.sets.removed.length} removed${colors.reset}` : null
  ].filter(Boolean).join(', ') || `${colors.dim}No changes${colors.reset}`;

  const franchiseSummary = [
    report.franchises.added.length > 0 ? `${colors.green}${report.franchises.added.length} added${colors.reset}` : null,
    report.franchises.removed.length > 0 ? `${colors.red}${report.franchises.removed.length} removed${colors.reset}` : null
  ].filter(Boolean).join(', ') || `${colors.dim}No changes${colors.reset}`;

  const artistSummary = [
    report.artists.added.length > 0 ? `${colors.green}${report.artists.added.length} added${colors.reset}` : null,
    report.artists.removed.length > 0 ? `${colors.red}${report.artists.removed.length} removed${colors.reset}` : null
  ].filter(Boolean).join(', ') || `${colors.dim}No changes${colors.reset}`;

  const configSummary = report.dynamicConfig.changed
    ? `${colors.yellow}${report.dynamicConfig.changes.length} fields changed${colors.reset}`
    : `${colors.dim}No changes${colors.reset}`;

  const variantSummary = [
    report.variantTypes.added.length > 0 ? `${colors.green}${report.variantTypes.added.length} added${colors.reset}` : null,
    report.variantTypes.removed.length > 0 ? `${colors.red}${report.variantTypes.removed.length} removed${colors.reset}` : null,
    report.variantTypes.modified.length > 0 ? `${colors.yellow}${report.variantTypes.modified.length} modified${colors.reset}` : null
  ].filter(Boolean).join(', ') || `${colors.dim}No changes${colors.reset}`;

  console.log(`${colors.bold}Cards:${colors.reset}          ${cardSummary}`);
  console.log(`${colors.bold}Sets:${colors.reset}           ${setSummary}`);
  console.log(`${colors.bold}Franchises:${colors.reset}     ${franchiseSummary}`);
  console.log(`${colors.bold}Artists:${colors.reset}        ${artistSummary}`);
  console.log(`${colors.bold}Config:${colors.reset}         ${configSummary}`);
  console.log(`${colors.bold}Variant Types:${colors.reset}  ${variantSummary}`);

  if (report.collisionWarnings.length > 0) {
    console.log(`\n${colors.red}${colors.bold}⚠️  WARNINGS:${colors.reset} ${report.collisionWarnings.length} card-clone collision(s) detected`);
  }

  // Detailed changes
  console.log(`\n${colors.bold}${'═'.repeat(65)}${colors.reset}`);
  console.log(`${colors.cyan}${colors.bold}📝 DETAILED CHANGES${colors.reset}`);
  console.log(`${colors.bold}${'═'.repeat(65)}${colors.reset}\n`);

  // Cards modified
  if (report.cards.modified.length > 0) {
    console.log(`${colors.bold}${colors.yellow}[CARDS MODIFIED]${colors.reset} ${colors.dim}(showing first 10 of ${report.cards.modified.length})${colors.reset}\n`);

    const cardsToShow = verbose ? report.cards.modified : report.cards.modified.slice(0, 10);
    for (const card of cardsToShow) {
      console.log(`${colors.bold}Card: ${card.id}${colors.reset} ${colors.dim}(${card.name})${colors.reset}`);
      for (const change of card.changes) {
        const oldVal = formatValue(change.oldValue);
        const newVal = formatValue(change.newValue);
        console.log(`  ${colors.yellow}~${colors.reset} ${colors.bold}${change.field}:${colors.reset} ${colors.red}${oldVal}${colors.reset} ${colors.dim}→${colors.reset} ${colors.green}${newVal}${colors.reset}`);
      }
      console.log('');
    }

    if (!verbose && report.cards.modified.length > 10) {
      console.log(`${colors.dim}... and ${report.cards.modified.length - 10} more modified cards${colors.reset}\n`);
    }
  }

  // Cards added
  if (report.cards.added.length > 0) {
    console.log(`${colors.bold}${colors.green}[CARDS ADDED]${colors.reset}\n`);

    const cardsToShow = verbose ? report.cards.added : report.cards.added.slice(0, 10);
    for (const card of cardsToShow) {
      const cardName = card.translations.en?.name || card.id;
      const cardTitle = card.translations.en?.title || '';
      const fullName = cardTitle ? `${cardName} - ${cardTitle}` : cardName;
      console.log(`${colors.green}+${colors.reset} ${colors.bold}${card.id}${colors.reset} ${colors.dim}(${fullName})${colors.reset}`);
    }

    if (!verbose && report.cards.added.length > 10) {
      console.log(`${colors.dim}... and ${report.cards.added.length - 10} more added cards${colors.reset}`);
    }
    console.log('');
  }

  // Cards removed
  if (report.cards.removed.length > 0) {
    console.log(`${colors.bold}${colors.red}[CARDS REMOVED]${colors.reset}\n`);

    const cardsToShow = verbose ? report.cards.removed : report.cards.removed.slice(0, 10);
    for (const card of cardsToShow) {
      const cardName = card.translations.en?.name || card.id;
      const cardTitle = card.translations.en?.title || '';
      const fullName = cardTitle ? `${cardName} - ${cardTitle}` : cardName;
      console.log(`${colors.red}-${colors.reset} ${colors.bold}${card.id}${colors.reset} ${colors.dim}(${fullName})${colors.reset}`);
    }

    if (!verbose && report.cards.removed.length > 10) {
      console.log(`${colors.dim}... and ${report.cards.removed.length - 10} more removed cards${colors.reset}`);
    }
    console.log('');
  }

  // Sets modified
  if (report.sets.modified.length > 0) {
    console.log(`${colors.bold}${colors.yellow}[SETS MODIFIED]${colors.reset}\n`);
    for (const set of report.sets.modified) {
      console.log(`${colors.bold}Set: ${set.id}${colors.reset} ${colors.dim}(${set.name})${colors.reset}`);
      for (const change of set.changes) {
        const oldVal = formatValue(change.oldValue);
        const newVal = formatValue(change.newValue);
        console.log(`  ${colors.yellow}~${colors.reset} ${colors.bold}${change.field}:${colors.reset} ${colors.red}${oldVal}${colors.reset} ${colors.dim}→${colors.reset} ${colors.green}${newVal}${colors.reset}`);
      }
      console.log('');
    }
  }

  // Sets added/removed
  if (report.sets.added.length > 0) {
    console.log(`${colors.bold}${colors.green}[SETS ADDED]${colors.reset}\n`);
    for (const set of report.sets.added) {
      const setName = set.translations.en?.name || set.id;
      console.log(`${colors.green}+${colors.reset} ${colors.bold}${set.id}${colors.reset} ${colors.dim}(${setName})${colors.reset}`);
    }
    console.log('');
  }

  if (report.sets.removed.length > 0) {
    console.log(`${colors.bold}${colors.red}[SETS REMOVED]${colors.reset}\n`);
    for (const set of report.sets.removed) {
      const setName = set.translations.en?.name || set.id;
      console.log(`${colors.red}-${colors.reset} ${colors.bold}${set.id}${colors.reset} ${colors.dim}(${setName})${colors.reset}`);
    }
    console.log('');
  }

  // Franchises added/removed
  if (report.franchises.added.length > 0) {
    console.log(`${colors.bold}${colors.green}[FRANCHISES ADDED]${colors.reset}\n`);
    for (const franchise of report.franchises.added) {
      console.log(`${colors.green}+${colors.reset} ${franchise.name}`);
    }
    console.log('');
  }

  if (report.franchises.removed.length > 0) {
    console.log(`${colors.bold}${colors.red}[FRANCHISES REMOVED]${colors.reset}\n`);
    for (const franchise of report.franchises.removed) {
      console.log(`${colors.red}-${colors.reset} ${franchise.name}`);
    }
    console.log('');
  }

  // Artists added/removed
  if (report.artists.added.length > 0) {
    console.log(`${colors.bold}${colors.green}[ARTISTS ADDED]${colors.reset}\n`);
    for (const artist of report.artists.added) {
      console.log(`${colors.green}+${colors.reset} ${artist.name}`);
    }
    console.log('');
  }

  if (report.artists.removed.length > 0) {
    console.log(`${colors.bold}${colors.red}[ARTISTS REMOVED]${colors.reset}\n`);
    for (const artist of report.artists.removed) {
      console.log(`${colors.red}-${colors.reset} ${artist.name}`);
    }
    console.log('');
  }

  // Dynamic config changes
  if (report.dynamicConfig.changed) {
    console.log(`${colors.bold}${colors.yellow}[DYNAMIC CONFIG CHANGES]${colors.reset}\n`);
    for (const change of report.dynamicConfig.changes) {
      if (change.oldValue === null) {
        console.log(`${colors.green}+${colors.reset} ${colors.bold}Config created${colors.reset}`);
      } else {
        const oldVal = formatValue(change.oldValue);
        const newVal = formatValue(change.newValue);
        console.log(`  ${colors.yellow}~${colors.reset} ${colors.bold}${change.field}:${colors.reset} ${colors.red}${oldVal}${colors.reset} ${colors.dim}→${colors.reset} ${colors.green}${newVal}${colors.reset}`);
      }
    }
    console.log('');
  }

  // Variant types changes
  if (report.variantTypes.added.length > 0) {
    console.log(`${colors.bold}${colors.green}[VARIANT TYPES ADDED]${colors.reset}\n`);
    for (const variant of report.variantTypes.added) {
      console.log(`${colors.green}+${colors.reset} ${colors.bold}${variant.id}${colors.reset} ${colors.dim}(${variant.name})${colors.reset}`);
    }
    console.log('');
  }

  if (report.variantTypes.removed.length > 0) {
    console.log(`${colors.bold}${colors.red}[VARIANT TYPES REMOVED]${colors.reset}\n`);
    for (const variant of report.variantTypes.removed) {
      console.log(`${colors.red}-${colors.reset} ${colors.bold}${variant.id}${colors.reset} ${colors.dim}(${variant.name})${colors.reset}`);
    }
    console.log('');
  }

  if (report.variantTypes.modified.length > 0) {
    console.log(`${colors.bold}${colors.yellow}[VARIANT TYPES MODIFIED]${colors.reset}\n`);
    for (const variant of report.variantTypes.modified) {
      console.log(`${colors.bold}Variant: ${variant.id}${colors.reset}`);
      if (variant.oldName !== variant.newName) {
        console.log(`  ${colors.yellow}~${colors.reset} ${colors.bold}name:${colors.reset} ${colors.red}${variant.oldName}${colors.reset} ${colors.dim}→${colors.reset} ${colors.green}${variant.newName}${colors.reset}`);
      }
      if (variant.oldDescription !== variant.newDescription) {
        console.log(`  ${colors.yellow}~${colors.reset} ${colors.bold}description:${colors.reset} ${colors.red}"${variant.oldDescription}"${colors.reset} ${colors.dim}→${colors.reset} ${colors.green}"${variant.newDescription}"${colors.reset}`);
      }
      console.log('');
    }
  }

  // Collision warnings
  if (report.collisionWarnings.length > 0) {
    console.log(`${colors.bold}${'═'.repeat(65)}${colors.reset}\n`);
    console.log(`${colors.red}${colors.bold}⚠️  [COLLISION WARNINGS]${colors.reset}\n`);
    for (const warning of report.collisionWarnings) {
      console.log(`${colors.red}${warning}${colors.reset}\n`);
    }
  }

  console.log(`${colors.bold}${'═'.repeat(65)}${colors.reset}\n`);
}

/**
 * Prompt user for confirmation
 */
export async function promptForConfirmation(): Promise<boolean> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });

  return new Promise((resolve) => {
    rl.question(`${colors.bold}Apply these changes?${colors.reset} ${colors.dim}(y/n)${colors.reset}: `, (answer) => {
      rl.close();
      const normalized = answer.trim().toLowerCase();
      resolve(normalized === 'y' || normalized === 'yes');
    });
  });
}
