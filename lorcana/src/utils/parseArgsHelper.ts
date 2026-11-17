/**
 * Parse Arguments Helper Utility
 *
 * Provides safe argument parsing with consistent error handling
 * across all Lorcana CLI commands.
 */

import { parseArgs, type ParseArgsConfig } from 'util';
import { logger } from './logger';

/**
 * Safely parse command line arguments with consistent error handling
 *
 * @param config - ParseArgs configuration object
 * @param showHelp - Function to display command-specific help
 * @returns Parsed options object
 * @throws Re-throws non-parsing errors
 *
 * @example
 * ```typescript
 * const options = safeParseArgs<MyOptions>(
 *   {
 *     args,
 *     options: { help: { type: 'boolean' } },
 *     allowPositionals: false
 *   },
 *   showMyCommandHelp
 * );
 * ```
 */
export function safeParseArgs<T>(
  config: ParseArgsConfig,
  showHelp: () => void
): T {
  try {
    const { values } = parseArgs(config);
    return values as T;
  } catch (error: any) {
    // Handle unknown option errors with user-friendly message
    if (error.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') {
      logger.error(`Unknown option: ${error.message}`);
      console.log('');
      showHelp();
      process.exit(1);
    }

    // Handle invalid argument value errors
    if (error.code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE') {
      logger.error(`Invalid option value: ${error.message}`);
      console.log('');
      showHelp();
      process.exit(1);
    }

    // Re-throw other unexpected errors
    throw error;
  }
}
