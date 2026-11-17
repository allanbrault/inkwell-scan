// A benchmark scene is addressed by (seed, game, preset, index) and is a pure
// function of that address and the game's catalog: the same address renders
// the same scene on any machine, in any order, alone or in a batch. A fixed
// suite is one seed; a fresh random one is another seed.
//
// The catalog is part of the identity too -- a print added to a game's index
// changes which cards a scene draws -- so a rendered suite records each game's
// catalog fingerprint, and two runs are only comparable when those match. A
// frozen suite (frozen.ts) pins the draws themselves, so it renders the same
// scenes whatever the catalog has become.
//
// So are the renderer's inputs under assets/: whether the surface textures and
// the background photos exist decides some of the scene's coin flips, so a
// scene rendered without them is laid out differently, not just textured
// differently. The photos' and card art's pixels, and the card back, only
// change pixels.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { cardBudget, mulberry32, sizeFor, type CardAsset, type SampleSpec } from '../datagen/render/src/scenarios';
import { ASSETS, type Game, type GameCatalog, type Print } from './catalog';
import { presetById } from './presets';

export interface SceneTruth {
  printId: string;
  cardId: string;
  name: string;
  set: string;
  /** No art for this print on this machine: drawn as a blank card, never scored. */
  noArt?: true;
}

/**
 * Turns a local file into the URL the page fetches it from (the bench
 * server's /asset route). A missing file gets a stand-in of its kind: a blank
 * card or photo, or for a card back nothing (the renderer then draws its
 * procedural back), so the scene keeps its layout.
 */
export type AssetUrl = (path: string | null, kind: 'card' | 'photo' | 'back' | 'surface') => string;

export interface BenchScene {
  /** `<seed>/<game>/<preset>/<index>`, the scene's address. */
  key: string;
  game: Game;
  preset: string;
  index: number;
  spec: SampleSpec;
  /** Ground truth for every card the scene may show, by the renderer's cardId (`<game>/<printId>`). */
  truth: Record<string, SceneTruth>;
}

/** FNV-1a, 32 bit: a stable seed per address. */
export function sceneSeed(key: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) { h ^= key.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}

export function catalogFingerprint(cat: GameCatalog): string {
  const h = createHash('sha256');
  for (const p of cat.prints) h.update(p.printId + '\n');
  return h.digest('hex').slice(0, 12);
}

const IMG_RE = /\.(webp|jpe?g|png|avif)$/i;
export const BG_DIR = join(ASSETS, 'backgrounds');
/** The background photos on disk, by file name, sorted: a scene draws by index into this list. */
export const BACKGROUNDS = existsSync(BG_DIR) ? readdirSync(BG_DIR).filter((f) => IMG_RE.test(f)).sort() : [];
export const SURFACE_FILES = { wood: 'oak.webp', fabric: 'fabric.webp', playmat: 'coast.webp' } as const;
export type SurfaceKey = keyof typeof SURFACE_FILES;
/** The surface textures on disk. */
export const SURFACES = Object.fromEntries(
  (Object.entries(SURFACE_FILES) as [SurfaceKey, string][])
    .map(([k, f]) => [k, join(ASSETS, 'surfaces', f)])
    .filter(([, f]) => existsSync(f)),
) as Partial<Record<SurfaceKey, string>>;
const FALLBACK_BACK = join(ASSETS, 'card-back.jpg');

/**
 * `asset` turns a local path into the URL the page fetches it from (the lab
 * server's /asset route), so the same spec builder serves the lab and the CLI.
 * `backgrounds` is the photo list a scene draws from, by file name under
 * assets/backgrounds (a frozen suite passes its own, and a name missing on
 * this machine is drawn as a stand-in).
 */
export function buildScene(cat: GameCatalog, seed: number, presetId: string, index: number,
  asset: AssetUrl, preview = false, backgrounds: string[] = BACKGROUNDS): BenchScene {
  const preset = presetById.get(presetId);
  if (!preset) throw new Error(`unknown preset ${presetId}`);
  if (!cat.prints.length) throw new Error(`${cat.game}: no print has art on disk`);
  const key = `${seed}/${cat.game}/${presetId}/${index}`;
  const s = sceneSeed(key);
  const r = mulberry32(s ^ 0x9e3779b9);
  const draw = (from: number[] | null) => {
    const i = from ? from[Math.floor(r() * from.length)] : Math.floor(r() * cat.prints.length);
    return cat.prints[i];
  };
  const truth: Record<string, SceneTruth> = {};
  const toAsset = (p: Print): CardAsset => {
    const cardId = `${cat.game}/${p.printId}`;
    truth[cardId] = { printId: p.printId, cardId: p.cardId, name: p.name, set: p.set, ...(p.file ? {} : { noArt: true as const }) };
    return { url: asset(p.file || null, 'card'), foilMask: null, cardId };
  };
  const [width, height] = sizeFor(preset.scenario);
  const cards = Array.from({ length: cardBudget(preset.scenario) }, () => toAsset(draw(null)));
  const bases = cat.landscape.length ? Array.from({ length: 4 }, () => toAsset(draw(cat.landscape))) : [];
  const rows = cat.rows.length ? Array.from({ length: 3 }, () => toAsset(draw(cat.rows))) : [];
  const bgPhotoUrls = backgrounds.length
    ? Array.from({ length: 3 }, () => asset(join(BG_DIR, backgrounds[Math.floor(r() * backgrounds.length)]), 'photo')) : [];
  const surfaceUrls = Object.fromEntries(Object.entries(SURFACES).map(([k, f]) => [k, asset(f, 'surface')]));
  const spec: SampleSpec = {
    id: key.replaceAll('/', '-'), seed: s, scenario: preset.scenario, width, height,
    cards, bases, rows, backUrl: asset(cat.back ?? FALLBACK_BACK, 'back'), bgPhotoUrls, surfaceUrls, preview,
    ...(preset.force ? { force: preset.force } : {}),
  };
  return { key, game: cat.game, preset: presetId, index, spec, truth };
}
