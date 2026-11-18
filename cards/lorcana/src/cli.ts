#!/usr/bin/env bun
/**
 * `lorcana` — Unified command-line interface for Lorcana card data management.
 *
 * Built on commander. Each subcommand is a raw-args passthrough (see
 * rawArgsCommand), so every command parses its own flags and prints its own
 * help.
 *
 * Sharp/canvas-dependent commands (thumbnails, hash-thumbnails, crop,
 * crop-finder) are lazy-imported inside their action handlers, so commands
 * that never touch images never load native image libraries.
 * `generate-card-hashes` lazy-loads sharp/canvas internally, so its factory is
 * safe to import eagerly.
 *
 * A full build adds commands and hooks through ./extensions.ts; this copy runs
 * the public pipeline (fetch, images, thumbnails, crops, hashes, build)
 * without them.
 */
import { Command } from 'commander';
import { loadSettings } from './config/settings';
import { rawArgsCommand } from './commands/rawArgsCommand';
import { createFetchCommand } from './commands/fetch-api';
import { createImagesCommand } from './commands/download-images';
import { createGenerateCardHashesCommand } from './commands/generate-card-hashes';
import { createBuildCommand } from './commands/build-cards';
import { loadExtensions } from './extensions';
import { setCommandSuggestions } from './utils/nextCommands';

const VERSION = '1.0.0';
const CLI_NAME = 'lorcana';

const program = new Command();

/** The full build's commands and hooks, or null in a public copy (./extensions.ts). */
const extensions = await loadExtensions();
if (extensions) setCommandSuggestions(extensions.nextCommands);

program
  .name(CLI_NAME)
  .description('Unified command-line interface for Lorcana card data management')
  .version(VERSION, '-v, --version', 'Show version information');

// -- Utility commands ---------------------------------------------------------

program
  .command('version')
  .description('Show version information')
  .action(() => {
    console.log(`${CLI_NAME} version ${VERSION}`);
  });

program
  .command('config')
  .description('Show configuration file locations')
  .option('--list', 'Show all configuration file locations')
  .action((options: { list?: boolean }) => {
    const settings = loadSettings();

    if (options.list) {
      console.log('Configuration File Locations:');
      console.log('');
      console.log('Config Files:');
      console.log(`  Card Overrides:           ${settings.configFiles.cardOverrides}`);
      console.log(`  Card Clones:              ${settings.configFiles.cardClones}`);
      for (const line of extensions?.configListing(settings) ?? []) console.log(line);
      console.log('');
      console.log('Directories:');
      console.log(`  Config Dir:     ${settings.paths.configDir}`);
      console.log(`  Data Dir:       ${settings.paths.dataDir}`);
      console.log(`  Raw Data:       ${settings.paths.rawDataDir}`);
      console.log(`  Processed Data: ${settings.paths.processedDataDir}`);
      console.log(`  Cache:          ${settings.paths.cacheDir}`);
    } else {
      console.log('Configuration Commands:');
      console.log('  --list    Show all configuration file locations');
      console.log('');
      console.log('Example:');
      console.log(`  bun lorcana config --list`);
    }
  });

// -- Pipeline commands (in workflow order) ------------------------------------

program.addCommand(createFetchCommand());

// Lazy-load sharp-dependent commands to avoid loading sharp in production when not needed
program.addCommand(
  rawArgsCommand(
    'thumbnails',
    '[1.1] Generate missing thumbnail images from full-size cards',
    async (args: string[]) => {
      const { executeGenerateThumbnailsCommand } = await import('./commands/generate-thumbnails');
      return executeGenerateThumbnailsCommand(args);
    }
  )
);

program.addCommand(createImagesCommand());

program.addCommand(
  rawArgsCommand(
    'crop',
    '[1.2.5] Crop card images to extract illustrations',
    async (args: string[]) => {
      const { executeCropImagesCommand } = await import('./commands/crop-images');
      return executeCropImagesCommand(args);
    }
  )
);

// Interactive helper for finding the crop values `crop` takes.
program.addCommand(
  rawArgsCommand(
    'crop-finder',
    'Interactive terminal tool to find crop values for card illustrations',
    async (args: string[]) => {
      const { executeCropFinderCommand } = await import('./commands/crop-finder');
      return executeCropFinderCommand(args);
    }
  )
);

extensions?.registerCommands(program, 'prepare');

program.addCommand(
  rawArgsCommand(
    'hash-thumbnails',
    '[1.4] Generate thumbnail hashes from card images',
    async (args: string[]) => {
      const { executeHashThumbnailsCommand } = await import('./commands/hash-thumbnails');
      return executeHashThumbnailsCommand(args);
    }
  )
);

program.addCommand(createGenerateCardHashesCommand());
program.addCommand(createBuildCommand());
extensions?.registerCommands(program, 'publish');

// -- Entrypoint --------------------------------------------------------------

if ((import.meta as { main?: boolean }).main) {
  if (process.argv.length <= 2) {
    // No arguments: print help and exit 0.
    program.outputHelp();
    process.exit(0);
  }

  try {
    await program.parseAsync(process.argv);
  } catch (error) {
    console.error(`Error executing command '${process.argv[2]}':`, error);
    process.exit(1);
  }
}

export { program };
