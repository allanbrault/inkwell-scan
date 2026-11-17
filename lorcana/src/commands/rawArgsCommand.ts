/**
 * Commander adapter for legacy raw-args commands.
 *
 * The old lorcana-cli dispatched `bun lorcana <name> [flags…]` by passing the
 * raw flag tokens straight to each command's execute function, which parses
 * them itself with `safeParseArgs` (util.parseArgs). To keep flag semantics,
 * help output, and error handling byte-compatible, the commander Command
 * produced here does NOT declare the flags — it collects all tokens verbatim
 * and forwards them to the legacy executor:
 *
 * - `helpOption(false)` lets `--help`/`-h` flow through to the command's own
 *   help printer instead of commander's.
 * - `allowUnknownOption()` turns every flag into a pass-through token.
 *   Commander switches to "unknown" collection at the first option-like token
 *   and keeps original ordering from there, so the executor sees the same
 *   argv slice the old CLI passed.
 */

import { Command } from 'commander';

export function rawArgsCommand(
  name: string,
  description: string,
  handler: (args: string[]) => Promise<void> | void
): Command {
  return new Command(name)
    .description(description)
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .argument('[args...]')
    .action(async (args: string[]) => {
      await handler(args ?? []);
    });
}
