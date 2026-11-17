// Frozen suites: a suite's draws, committed, so it renders the same scenes on
// any machine whatever its catalogs have become.
//
// A scene draws its cards by index into a game's sorted print list (suite.ts),
// so a suite is pinned by each list's LENGTH plus the entries at the indexes
// its scenes draw, and the landscape and row index lists. That is what
// bench/suites/<name>/<game>.json holds -- a few thousand prints per game, not
// the whole catalog -- with each drawn print's ground truth (print id, card
// id, name, set). bench/suites/<name>/suite.json holds the rest of the
// identity: seed, scenes per preset, games, presets, the renderer commit, the
// background photo names a scene draws from, and the surface textures it
// needs.
//
// Art is found by print id on this machine (catalog.ts artFile). A print with
// no art is drawn as a blank card and its faces are never scored.
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ROOT, artFile, cardBack, isPool, type Game, type GameCatalog, type Print } from './catalog';
import type { SurfaceKey } from './suite';

/** One drawn print: [printId, cardId, name, set]. */
export type FrozenPrint = [string, string, string, string];

export interface FrozenManifest {
  name: string;
  seed: number;
  per: number;
  games: Game[];
  presets: string[];
  /** The commit of the renderer that drew the original frames, in the repository the suite was frozen from. */
  renderer: string;
  /** Surface textures under assets/surfaces the scenes were rendered with; required. */
  surfaces: SurfaceKey[];
  /** Every photo under assets/backgrounds at render time, sorted: scenes draw by index into it. */
  backgrounds: string[];
  /** Per game: the print list's length and fingerprint, and how many prints the scenes draw. */
  catalogs: Record<string, { prints: number; fingerprint: string; drawn: number }>;
  /** Labelled faces in the original render, when known. */
  faces?: number;
}

export interface FrozenGame {
  game: Game;
  /** The length of the print list the scenes drew from. */
  prints: number;
  fingerprint: string;
  /** Indexes of landscape prints (battlefields, locations, bases), as the draw saw them. */
  landscape: number[];
  /** Indexes of the prints a table lays in a row (Riftbound's runes). */
  rows: number[];
  /** The prints at the indexes the scenes draw, by index. */
  drawn: Record<string, FrozenPrint>;
}

export const SUITES_DIR = join(ROOT, 'bench', 'suites');

/** `v2` is bench/suites/v2; anything with a slash is a directory. */
export function frozenDir(nameOrPath: string): string {
  return nameOrPath.includes('/') ? resolve(nameOrPath) : join(SUITES_DIR, nameOrPath);
}

export function loadManifest(nameOrPath: string): { dir: string; manifest: FrozenManifest } {
  const dir = frozenDir(nameOrPath);
  const f = join(dir, 'suite.json');
  if (!existsSync(f)) throw new Error(`no frozen suite at ${dir} (expected suite.json)`);
  return { dir, manifest: JSON.parse(readFileSync(f, 'utf8')) as FrozenManifest };
}

/**
 * A frozen game as a catalog buildScene can draw from: a sparse print list of
 * the original length, filled at the drawn indexes. `file` is the art on this
 * machine, or '' when there is none.
 */
export function frozenCatalog(dir: string, game: Game): GameCatalog & { noArt: string[] } {
  if (!isPool(game)) throw new Error(`unknown game ${game}`);
  const f = join(dir, `${game}.json`);
  if (!existsSync(f)) throw new Error(`frozen suite ${dir} has no ${game}.json`);
  const fg = JSON.parse(readFileSync(f, 'utf8')) as FrozenGame;
  const prints: Print[] = new Array(fg.prints);
  const noArt: string[] = [];
  for (const [i, [printId, cardId, name, set]] of Object.entries(fg.drawn)) {
    const file = artFile(game, printId);
    if (!file) noArt.push(printId);
    prints[Number(i)] = { printId, cardId, name, set, file: file ?? '' };
  }
  return { game, prints, landscape: fg.landscape, rows: fg.rows, back: cardBack(game), indexed: fg.prints, missing: noArt.length, noArt };
}

/** One drawn print per line: readable diffs, and no pretty-printing blow-up. */
export function stringifyFrozenGame(fg: FrozenGame): string {
  const drawn = Object.entries(fg.drawn).map(([i, p]) => `    ${JSON.stringify(i)}: ${JSON.stringify(p)}`).join(',\n');
  return `{
  "game": ${JSON.stringify(fg.game)},
  "prints": ${fg.prints},
  "fingerprint": ${JSON.stringify(fg.fingerprint)},
  "landscape": ${JSON.stringify(fg.landscape)},
  "rows": ${JSON.stringify(fg.rows)},
  "drawn": {
${drawn}
  }
}
`;
}
