/**
 * Next Commands Utility
 *
 * Provides functionality to suggest next logical commands after successful command execution
 * based on the numbered workflow order.
 */

export interface CommandSuggestion {
  name: string;
  order: string;
  description: string;
}

/**
 * The public workflow: fetch, prepare images and hashes, build. A full build
 * replaces this table through `setCommandSuggestions` (see ../extensions.ts).
 */
export const PUBLIC_SUGGESTIONS: Record<string, CommandSuggestion[]> = {
  fetch: [
    { name: 'thumbnails', order: '[1.1]', description: 'Generate missing thumbnail images from full-size cards' },
    { name: 'images', order: '[1.2]', description: 'Download card and set images with dedupe' },
    { name: 'hash-thumbnails', order: '[1.4]', description: 'Generate thumbnail hashes from card images' },
    { name: 'build', order: '[2]', description: 'Build processed card data from raw API responses' }
  ],
  thumbnails: [
    { name: 'images', order: '[1.2]', description: 'Download card and set images with dedupe' },
    { name: 'hash-thumbnails', order: '[1.4]', description: 'Generate thumbnail hashes from card images' },
    { name: 'build', order: '[2]', description: 'Build processed card data from raw API responses' }
  ],
  images: [
    { name: 'thumbnails', order: '[1.1]', description: 'Generate missing thumbnail images from full-size cards' },
    { name: 'hash-thumbnails', order: '[1.4]', description: 'Generate thumbnail hashes from card images' },
    { name: 'build', order: '[2]', description: 'Build processed card data from raw API responses' }
  ],
  'hash-thumbnails': [
    { name: 'thumbnails', order: '[1.1]', description: 'Generate missing thumbnail images from full-size cards' },
    { name: 'images', order: '[1.2]', description: 'Download card and set images with dedupe' },
    { name: 'build', order: '[2]', description: 'Build processed card data from raw API responses' }
  ],
  build: [] // No next commands - workflow complete
};

let COMMAND_SUGGESTIONS: Record<string, CommandSuggestion[]> = PUBLIC_SUGGESTIONS;

/** Replace the suggestion table (a full build's workflow has more steps). */
export function setCommandSuggestions(table: Record<string, CommandSuggestion[]>): void {
  COMMAND_SUGGESTIONS = table;
}

/**
 * Display suggested next commands for the given command
 */
export function showNextCommandSuggestions(commandName: string): void {
  const suggestions = COMMAND_SUGGESTIONS[commandName];

  if (!suggestions || suggestions.length === 0) {
    console.log('\n🎉 Workflow complete! All data pipeline steps have been executed.');
    return;
  }

  console.log('\nNext suggested commands:');

  // Find the longest order string for proper alignment
  const maxOrderLength = Math.max(...suggestions.map(s => s.order.length));

  for (const suggestion of suggestions) {
    const orderPadding = ' '.repeat(maxOrderLength - suggestion.order.length);
    console.log(`  ${suggestion.order}${orderPadding} bun lorcana ${suggestion.name.padEnd(12)} ${suggestion.description}`);
  }

  // Add contextual message based on command type
  if (commandName === 'fetch') {
    console.log('\nRun preparation commands (1.1-1.4) in any order, then proceed to build (2).');
  } else if (['thumbnails', 'images', 'map', 'hash-thumbnails'].includes(commandName)) {
    console.log('\nComplete remaining preparation steps or proceed to build processed data.');
  } else {
    console.log('\nContinue with the next step in the data pipeline workflow.');
  }
}

/**
 * Get the list of suggested commands for a given command (for programmatic use)
 */
export function getNextCommandSuggestions(commandName: string): CommandSuggestion[] {
  return COMMAND_SUGGESTIONS[commandName] || [];
}