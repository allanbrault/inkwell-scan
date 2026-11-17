// What the benchmark draws cards from: each game's recognition print index
// (`bun run recognition prints <game>`, data/<game>/recognition/prints.json),
// so a scene's ground truth is the same print id the recognizer banks answer
// with. Only prints whose art is on disk are drawn; the rest are counted, not
// fatal. A frozen suite (bench/suites/<name>/, see frozen.ts) carries its own
// draws instead and only needs the art.
//
// Where things are, each overridable from the environment (or a .env file
// next to package.json, which bun loads):
//   BENCH_DATA_DIR        the data root holding <game>/recognition/prints.json
//                         (default: $GAME_CATALOG_DATA_DIR, else data/ at the
//                         repository root, where `bun run recognition` writes)
//   RECOGNITION_IMAGE_DIR the card art, <root>/<game>/<printId>.webp
//                         (default: <data root>/recognition-images, the
//                         recognition pipeline's own default)
//   BENCH_CARD_BACKS_DIR  card backs at <dir>/<game>/images/card-back.{jpg,png,webp}
//                         (default: demo/public, where the demo reads them)
//   CARD_DETECTOR_ASSETS  the renderer's inputs (default: assets/)
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { imageSize } from '../datagen/render/src/image-size';

export const ROOT = resolve(import.meta.dir, '..');
/** The repository this detector/ sits in. */
const REPO = resolve(ROOT, '..');
export const DATA_DIR = resolve(process.env.BENCH_DATA_DIR || process.env.GAME_CATALOG_DATA_DIR || join(REPO, 'data'));
export const BACKS_DIR = resolve(process.env.BENCH_CARD_BACKS_DIR || join(REPO, 'demo', 'public'));
export const ASSETS = resolve(process.env.CARD_DETECTOR_ASSETS ?? join(ROOT, 'assets'));
const CACHE = join(ROOT, 'bench', '.cache');

/** Games with a recognizer (One Piece ships `cardRecognition: false`). */
export const GAMES = ['lorcana', 'riftbound', 'pokemon', 'mtg', 'swu', 'fab', 'yugioh'] as const;
export type BaseGame = (typeof GAMES)[number];

/**
 * Variant pools: a base game's prints (its index, its bank, its ground truth)
 * drawn with other art, e.g. `pokemon-fr`, the French printings of the cards
 * TCGdex has French scans for, at <imageRoot>/pokemon-fr/<printId>.webp. A
 * scene of a variant pool is scored as its base game: the engine runs the base
 * game's bank. Never part of `--games all`; asked for by name.
 */
export const VARIANTS = {
  'pokemon-fr': { game: 'pokemon', dir: 'pokemon-fr', label: 'Pokemon (French)' },
} as const satisfies Record<string, { game: BaseGame; dir: string; label: string }>;
export type Game = BaseGame | keyof typeof VARIANTS;
export const POOLS = [...GAMES, ...Object.keys(VARIANTS)] as Game[];
export const isPool = (g: string | null | undefined): g is Game => !!g && (POOLS as string[]).includes(g);
/** The game whose bank and print index a pool uses. */
export const baseGame = (g: Game): BaseGame => (g in VARIANTS ? VARIANTS[g as keyof typeof VARIANTS].game : g as BaseGame);

export const GAME_LABELS: Record<Game, string> = {
  lorcana: 'Lorcana', riftbound: 'Riftbound', pokemon: 'Pokemon', mtg: 'Magic', swu: 'Star Wars Unlimited',
  fab: 'Flesh and Blood', yugioh: 'Yu-Gi-Oh!', 'pokemon-fr': VARIANTS['pokemon-fr'].label,
};

/** Games that print some cards landscape; only these pay for the header scan. */
const LANDSCAPE_GAMES = new Set<Game>(['lorcana', 'riftbound', 'swu']);

export interface Print {
  printId: string;
  cardId: string;
  name: string;
  set: string;
  file: string;
}

export interface GameCatalog {
  game: Game;
  prints: Print[];
  /** Index into prints: cards printed landscape (battlefields, locations, bases). */
  landscape: number[];
  /** Index into prints: cards a table lays in a row (Riftbound's runes). */
  rows: number[];
  back: string | null;
  indexed: number;
  missing: number;
}

export function imageRoot(): string {
  return resolve(process.env.RECOGNITION_IMAGE_DIR || join(DATA_DIR, 'recognition-images'));
}

/** The recognition pipeline's sanitizePrintId (recognition/src/paths.ts): the download stage's file name. */
const sanitize = (id: string) => id.replace(/[^A-Za-z0-9._-]/g, '_');

/**
 * `PRINT_PATH_MAP="from=>to;from2=>to2"`: rewrite the absolute paths a print
 * index carries (art a print index points at directly, e.g. a local image
 * mirror) on a machine that keeps them elsewhere.
 */
export const PATH_MAP: [string, string][] = (process.env.PRINT_PATH_MAP ?? '').split(';').filter(Boolean)
  .map((pair) => pair.split('=>') as [string, string]);
const remap = (f: string) => { for (const [a, b] of PATH_MAP) if (f.startsWith(a)) return b + f.slice(a.length); return f; };

function printFile(game: Game, p: { printId: string; localPath?: string }): string {
  if (game in VARIANTS) return join(imageRoot(), VARIANTS[game as keyof typeof VARIANTS].dir, `${sanitize(p.printId)}.webp`);
  if (p.localPath) p = { ...p, localPath: remap(p.localPath) };
  if (p.localPath) {
    // Lorcana's index points at the 440 px thumbnails; the renderer can afford the full scan.
    const full = p.localPath.replace('/thumbnail/', '/full/');
    return game === 'lorcana' && existsSync(full) ? full : p.localPath;
  }
  return join(imageRoot(), game, `${sanitize(p.printId)}.webp`);
}

export function cardBack(game: Game): string | null {
  for (const ext of ['jpg', 'png', 'webp']) {
    const f = join(BACKS_DIR, baseGame(game), 'images', `card-back.${ext}`);
    if (existsSync(f)) return f;
  }
  return null;
}

type IndexPrint = { printId: string; cardId: string; name: string; setCode?: string; localPath?: string };

export const printIndexPath = (game: Game) => join(DATA_DIR, baseGame(game), 'recognition', 'prints.json');

const indexes = new Map<BaseGame, IndexPrint[] | null>();
/** A game's print index, or null when there is none on this machine. */
export function readPrintIndex(game: Game): IndexPrint[] | null {
  const g = baseGame(game);
  if (!indexes.has(g)) {
    const f = printIndexPath(g);
    indexes.set(g, existsSync(f) ? (JSON.parse(readFileSync(f, 'utf8')) as { prints: IndexPrint[] }).prints : null);
  }
  return indexes.get(g)!;
}

const byId = new Map<BaseGame, Map<string, IndexPrint>>();
/**
 * Where a print's art is on this machine, by print id alone: the file the
 * local print index points at when it names one, else the recognition image
 * root's <game>/<printId>.webp. Null when neither exists (a frozen suite's
 * print this machine has no art for).
 */
export function artFile(game: Game, printId: string): string | null {
  const g = baseGame(game);
  if (!byId.has(g)) byId.set(g, new Map((readPrintIndex(g) ?? []).map((p) => [p.printId, p])));
  const local = game in VARIANTS ? undefined : byId.get(g)!.get(printId);
  const f = printFile(game, local ?? { printId });
  return existsSync(f) ? f : null;
}

/** Landscape prints, cached on disk: a header read per file is cheap, 50k of them on a USB disk is not. */
function landscapeIds(game: Game, prints: Print[]): Set<string> {
  if (!LANDSCAPE_GAMES.has(game)) return new Set();
  const file = join(CACHE, `${game}-landscape.json`);
  if (existsSync(file)) {
    const c = JSON.parse(readFileSync(file, 'utf8')) as { count: number; ids: string[] };
    if (c.count === prints.length) return new Set(c.ids);
  }
  const ids = prints.filter((p) => {
    const s = imageSize(p.file);
    return !!s && s.width > s.height;
  }).map((p) => p.printId);
  mkdirSync(CACHE, { recursive: true });
  writeFileSync(file, JSON.stringify({ count: prints.length, ids }));
  return new Set(ids);
}

const loaded = new Map<Game, GameCatalog>();

export function loadGame(game: Game): GameCatalog {
  const hit = loaded.get(game);
  if (hit) return hit;
  const index = readPrintIndex(game);
  if (!index) throw new Error(`no print index at ${printIndexPath(game)} -- run: bun run recognition prints ${baseGame(game)} (or set BENCH_DATA_DIR)`);
  const prints: Print[] = [];
  let missing = 0;
  for (const p of index) {
    const file = printFile(game, p);
    if (!existsSync(file)) { missing++; continue; }
    prints.push({ printId: p.printId, cardId: p.cardId, name: p.name, set: p.setCode ?? '', file });
  }
  // Sorted, so a scene is a function of the print ids on disk, not of the index's order.
  prints.sort((a, b) => (a.printId < b.printId ? -1 : a.printId > b.printId ? 1 : 0));
  const land = landscapeIds(game, prints);
  const cat: GameCatalog = {
    game, prints,
    landscape: prints.flatMap((p, i) => (land.has(p.printId) ? [i] : [])),
    rows: game === 'riftbound' ? prints.flatMap((p, i) => (/^\w+ Rune$/.test(p.name) ? [i] : [])) : [],
    back: cardBack(game),
    indexed: index.length, missing,
  };
  loaded.set(game, cat);
  return cat;
}
