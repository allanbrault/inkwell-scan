// Sampling distributions for synthetic card scenes. Pure functions of an RNG.
//
// `recog` is not part of the detector mix: it is the recognizer's scenario (one
// named card close to the lens, with defects over it), only ever asked for by
// name with `--scenario recog`. See the README.
export type Scenario = 'table' | 'broadcast' | 'single' | 'webcam' | 'binder' | 'stack' | 'negative' | 'hardtail' | 'recog';

export const SCENARIOS: Scenario[] = ['table', 'broadcast', 'single', 'webcam', 'binder', 'stack', 'negative', 'hardtail'];

/** Mix weights (they sum to 100 so the numbers read as percentages). */
export const MIX: Record<Scenario, number> = {
  table: 20, broadcast: 20, single: 18, binder: 13, webcam: 12, stack: 5, negative: 9, hardtail: 3, recog: 0,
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

/**
 * `--scenario recog-scenes`: detector scenes, filled with one game's prints
 * and cut into a crop per visible face. This is where the recognizer sees
 * small cards (25-130 px across), neighbours at the edge of the crop and a
 * stream's compression. Webcam / negative / hardtail are left out: the close-up
 * `recog` scenario already covers a held card, and they label too few faces.
 */
export const RECOG_SCENE_MIX: Partial<Record<Scenario, number>> = {
  table: 35, broadcast: 30, binder: 15, stack: 10, single: 10,
};

export function pickScenario(r: () => number, mode: string): Scenario {
  if (mode === 'recog-scenes') {
    let x = r() * 100;
    for (const [s, w] of Object.entries(RECOG_SCENE_MIX) as [Scenario, number][]) { x -= w; if (x < 0) return s; }
    return 'table';
  }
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
  /** The print id this art belongs to, carried into the annotation as `art`. */
  key?: string;
}

export interface SampleSpec {
  id: string;
  seed: number;
  scenario: Scenario;
  width: number;
  height: number;
  cards: CardAsset[];      // texture pool for this sample
  backUrl: string;
  bgPhotoUrls: string[];   // photos usable as a mat print or a blurred backdrop
  preview: boolean;
  /** recog only: re-sample until the target shows at least this much of its face. */
  minVisible?: number;
  /** recog-scenes: crop every labelled face of a known print, not just a target. */
  cropAll?: boolean;
  /** recog-scenes: smallest card, in frame pixels across, worth a crop. */
  minPx?: number;
}

export function sizeFor(s: Scenario): [number, number] {
  if (s === 'broadcast') return [1920, 1080];   // a stream is 1080p, always
  if (s === 'binder') return [720, 960];
  if (s === 'single') return [720, 960];   // phone held over a desk, portrait
  if (s === 'recog') return [600, 800];    // cropped to the target card anyway
  return [1280, 720];                      // table, stack, webcam, negative, hardtail
}

/** How many distinct card textures a sample needs (upper bound). */
export function cardBudget(s: Scenario): number {
  if (s === 'negative') return 0;
  if (s === 'webcam') return 2;
  if (s === 'hardtail') return 4;
  if (s === 'single') return 3;
  if (s === 'recog') return 4;             // the target, an overlapping card, a mat print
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
