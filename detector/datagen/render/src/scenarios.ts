// Sampling distributions for synthetic card scenes. Pure functions of an RNG.
export type Scenario = 'table' | 'broadcast' | 'single' | 'webcam' | 'binder' | 'stack' | 'negative' | 'hardtail';

export const SCENARIOS: Scenario[] = ['table', 'broadcast', 'single', 'webcam', 'binder', 'stack', 'negative', 'hardtail'];

/** Mix weights (they sum to 100 so the numbers read as percentages). */
export const MIX: Record<Scenario, number> = {
  table: 20, broadcast: 20, single: 18, binder: 13, webcam: 12, stack: 5, negative: 9, hardtail: 3,
};

export function mulberry32(seed: number) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export const rr = (r: () => number, a: number, b: number) => a + (b - a) * r();
export const ri = (r: () => number, a: number, b: number) => Math.floor(rr(r, a, b + 1));
export const pick = <T,>(r: () => number, xs: T[]): T => xs[Math.floor(r() * xs.length) % xs.length];
export const chance = (r: () => number, p: number) => r() < p;
export const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);

export function pickScenario(r: () => number, mode: string): Scenario {
  if (mode !== 'mix') return mode as Scenario;
  const total = SCENARIOS.reduce((s, k) => s + MIX[k], 0);
  let x = r() * total;
  for (const s of SCENARIOS) { x -= MIX[s]; if (x < 0) return s; }
  return 'table';
}

export interface CardAsset {
  url: string;
  /** Lorcana foil mask (same id) when one exists on disk, else null. */
  foilMask: string | null;
  /**
   * Which card art this is, as `<game>/<basename without extension>` -- stable
   * across machines and runs, unlike `url`, which is a served path.
   *
   * The renderer knows the answer to "which card is this" for free, so it
   * writes it into meta/<id>.json next to the geometry. That turns a render
   * into ground truth for the whole downstream chain -- rectify the quad, hash
   * the result, look it up, compare to this -- and not just for the detector.
   * Optional so callers that do not care (the demo) need not supply it.
   */
  cardId?: string;
}

/**
 * Coin flips a caller can pin, by name. The renderer still draws the flip (so
 * every later draw, and every existing seed's scene, is unchanged) and then
 * takes the pinned value instead. The benchmark's presets are built on this:
 * "a binder seen from afar" is `binder` with `closeup: false`.
 */
export type SceneKnob = 'handFan' | 'held' | 'neighbour' | 'palm' | 'closeup';

export interface SampleSpec {
  id: string;
  seed: number;
  scenario: Scenario;
  width: number;
  height: number;
  cards: CardAsset[];      // texture pool for this sample
  /**
   * Cards printed landscape (Riftbound battlefields, Lorcana locations), for
   * the slid stacks a table scene lays a unit or two over. Drawn from every
   * landscape file on disk, not the per-game pool: they are a few percent of
   * any game, and a pool of 300 holds a handful.
   */
  bases?: CardAsset[];
  /** Cards laid side by side in a row (Riftbound runes), from assets/cards/rows.json. */
  rows?: CardAsset[];
  backUrl: string;
  bgPhotoUrls: string[];   // photos usable as a mat print or a blurred backdrop
  /** Purpose-built surface maps, kept separate from arbitrary background photos. */
  surfaceUrls?: { wood?: string; fabric?: string; playmat?: string };
  preview: boolean;
  force?: Partial<Record<SceneKnob, boolean>>;
}

export function sizeFor(s: Scenario): [number, number] {
  if (s === 'broadcast') return [1920, 1080];   // a stream is 1080p, always
  if (s === 'binder') return [720, 960];
  if (s === 'single') return [720, 960];   // phone held over a desk, portrait
  return [1280, 720];                      // table, stack, webcam, negative, hardtail
}

/** How many distinct card textures a sample needs (upper bound). */
export function cardBudget(s: Scenario): number {
  if (s === 'negative') return 0;
  if (s === 'webcam') return 2;
  if (s === 'hardtail') return 4;
  if (s === 'single') return 3;
  if (s === 'binder') return 10;
  if (s === 'stack') return 16;
  if (s === 'broadcast') return 72;        // table + a hand fan + the overlay's own cards
  return 48;                               // table
}

/** Pixel-width histogram buckets, measured after letterbox to 640. */
export const WIDTH_BUCKETS: [string, number, number][] = [
  ['<25', 0, 25], ['25-40', 25, 40], ['40-60', 40, 60], ['60-100', 60, 100],
  ['100-200', 100, 200], ['200-400', 200, 400], ['>400', 400, Infinity],
];
