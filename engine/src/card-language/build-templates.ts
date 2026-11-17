/**
 * Turn a card's reference scans into its stored templates.
 *
 * Shared by the offline generator (in Bun) and the
 * offline bench, so both build templates the one way the worker expects them: the
 * language panel of the **borderless** reference (`regions.ts`), sampled to
 * the layout's template size, high-passed with the runtime's radius,
 * normalized, quantized.
 *
 * ## Fallback art is dropped, not stored
 *
 * A language row that was never printed reuses another language's scan —
 * Italian on a card with no Italian printing carries the English image, and a
 * whole language's references can turn out to be copies of another's. Stored
 * as templates, those would be two identical candidates for every English
 * copy, and every English copy would come out "en or zh": a tie by
 * construction. So a
 * reference whose panel correlates above `duplicateScore` with one already
 * kept (English first, then the rest in the order given) is not stored, and
 * the card simply does not offer that language.
 *
 * ## Every scan is read in the anchor's frame
 *
 * Scans from different sources are trimmed differently — a copy taken from
 * one source can carry a white margin another source's does not. So before a
 * reference is compared or stored, it is aligned to the first kept scan by
 * its *art*, which is the same picture in every language: a scale and shift
 * search over the art region, then the panel is read from where the anchor's
 * panel is. A copy then correlates near 1 with the anchor at template
 * resolution and is dropped; a genuine translation, however close, does not
 * — and its stored template is in the anchor's frame, so the worker compares
 * like with like.
 */

import {
  HIGH_PASS_RADIUS,
  correlate,
  highPass,
  integralImage,
  normalize,
  quantizeProfile,
  sampleProfile,
  toGray,
  type IntegralImage,
} from './profile';
import type { EncodableCardTemplates } from './profile-db';
import {
  BAND_PROFILE_SIZE,
  LANGUAGE_PANEL,
  NAME_BAND,
  PROFILE_SIZE,
  panelBox,
  type FractionBox,
  type ProfileSize,
} from './regions';
import type { CardLayout, OcrImage } from './types';

export interface ReferenceScan {
  language: string;
  /** The borderless reference, any size (the 440x614 thumbnail in practice). */
  image: OcrImage;
}

export interface BuildTemplatesOptions {
  size?: ProfileSize;
  /** Template resolution of the name band; defaults to `BAND_PROFILE_SIZE[layout]`. */
  bandSize?: ProfileSize;
  /** Local-mean radius in template cells; must match the worker's. */
  highPassRadius?: number;
  /** Correlation at template resolution at or above which a reference is another's copy. */
  duplicateScore?: number;
  /** ...and at twice the template resolution; both must hold. */
  duplicateFineScore?: number;
}

export interface DroppedReference {
  language: string;
  duplicateOf: string;
  score: number;
}

export interface BuiltCardTemplates {
  card: EncodableCardTemplates;
  dropped: DroppedReference[];
  /**
   * How much each reference's aligned panel resembles the anchor's, at
   * template resolution (1 for the anchor itself). What the generator's
   * pollution gate reads: a language whose references are mostly copies of
   * another's shows up as one whose references mostly sit near 1.
   */
  similarity: Record<string, number>;
}

/**
 * Correlations at or above which an aligned reference is a copy of one
 * already kept: at template resolution AND at twice it. Both bars are set
 * where no genuine translation reaches, because dropping a real French
 * reference is the expensive mistake — every French copy of that card would
 * then come out "English" with confidence — while keeping a copy only costs
 * a tie. Measured over sets 1, 2 and 5 (2,250 references): the closest
 * genuine translation scored 0.983 / 0.964 (2-7 French, a subtitle and one
 * flavour line), byte copies score 1.000 / 1.000, and re-encoded copies
 * spread from there down to the genuine range — those are handled by the
 * per-language pollution gate in the generator, not here.
 */
export const DEFAULT_DUPLICATE_SCORE = 0.985;
export const DEFAULT_DUPLICATE_FINE_SCORE = 0.97;

/**
 * The art above the panel, in the borderless frame: identical in every
 * language, which is what makes it the right thing to align *by*. Stops
 * above the name banner, inside the frame.
 */
export const ART_BOX: FractionBox = { x: 0.06, y: 0.06, width: 0.88, height: 0.44 };
export const ART_PROFILE = { width: 40, height: 20 };
/** The finer art profile the refinement pass aligns on. */
const ART_PROFILE_FINE = { width: 80, height: 40 };
/** Refinement window around a grid point, in source pixels per axis. */
const ALIGN_REFINE_PIXELS = 3;
/** How many of the best grid scales are refined. */
const ALIGN_REFINE_CANDIDATES = 3;
/** Scale steps tried around the refined alignment. */
const ALIGN_SCALE_REFINE: readonly number[] = [-0.01, -0.005, 0.005, 0.01];

/** Scales tried when aligning a reference to the anchor (1 = as stored). */
export const ALIGN_SCALES: readonly number[] = [
  1, 0.98, 0.96, 0.94, 0.92, 0.9, 0.88, 0.86, 1.02, 1.04, 1.06,
];
/** Shift search around the best scale, in art-profile cells per axis. */
const ALIGN_SHIFT_CELLS = 3;
/** Below this art correlation the alignment is not trusted and the scan is read as stored. */
const ALIGN_MIN_SCORE = 0.5;

/** How a reference maps onto the anchor's frame: read it `scale` times smaller, shifted. */
export interface Alignment {
  scale: number;
  dx: number;
  dy: number;
  score: number;
}

export const IDENTITY_ALIGNMENT: Alignment = { scale: 1, dx: 0, dy: 0, score: 1 };

function boxAt(
  box: FractionBox,
  integral: IntegralImage,
  alignment: Alignment,
): { x: number; y: number; width: number; height: number } {
  // A scale below 1 reads the panel off a card that sits inside a margin (a
  // scan padded with white); above 1, off one trimmed inside the frame.
  const inset = (1 - alignment.scale) / 2;
  const at = panelBox(box, integral.width, integral.height, inset, inset);
  return { x: at.x + alignment.dx, y: at.y + alignment.dy, width: at.width, height: at.height };
}

export function profileAt(
  integral: IntegralImage,
  box: FractionBox,
  width: number,
  height: number,
  radius: number,
  alignment: Alignment,
): Float32Array | null {
  const at = boxAt(box, integral, alignment);
  return normalize(highPass(sampleProfile(integral, at, width, height), width, height, radius));
}

/** The two art profiles of the anchor the alignment is measured against. */
export interface AnchorArt {
  coarse: Float32Array;
  fine: Float32Array;
}

export function anchorArtOf(integral: IntegralImage): AnchorArt | null {
  const coarse = profileAt(integral, ART_BOX, ART_PROFILE.width, ART_PROFILE.height, 2, IDENTITY_ALIGNMENT);
  const fine = profileAt(integral, ART_BOX, ART_PROFILE_FINE.width, ART_PROFILE_FINE.height, 4, IDENTITY_ALIGNMENT);
  return coarse && fine ? { coarse, fine } : null;
}

/**
 * Find how a scan sits relative to the anchor by matching their art: a grid
 * over scale and shift on a coarse art profile, then a pixel-by-pixel
 * refinement of the best few scales on a finer one. Two scans from one
 * source come out at the identity; a copy from another source, padded with
 * a margin, comes out at its scale and offset — and its panel is then read
 * from exactly where the anchor's panel is. The refinement matters: a panel
 * two pixels off its template loses a fifth of its correlation.
 */
export function alignToAnchor(integral: IntegralImage, anchor: AnchorArt): Alignment {
  const cellX = integral.width / ART_PROFILE.width;
  const cellY = integral.height / ART_PROFILE.height;
  const scoreAt = (alignment: Alignment): number => {
    const profile = profileAt(integral, ART_BOX, ART_PROFILE.width, ART_PROFILE.height, 2, alignment);
    return profile ? correlate(profile, anchor.coarse) : -1;
  };
  const fineScoreAt = (alignment: Alignment): number => {
    const profile = profileAt(integral, ART_BOX, ART_PROFILE_FINE.width, ART_PROFILE_FINE.height, 4, alignment);
    return profile ? correlate(profile, anchor.fine) : -1;
  };

  // The scale and shift are searched jointly: a margin is both, and at the
  // coarse art profile a wrong scale with the right shift scores almost as
  // well as the truth, so the scale cannot be settled first.
  const grid: Alignment[] = [];
  for (const scale of ALIGN_SCALES) {
    let bestAtScale: Alignment | null = null;
    for (let sy = -ALIGN_SHIFT_CELLS; sy <= ALIGN_SHIFT_CELLS; sy++) {
      for (let sx = -ALIGN_SHIFT_CELLS; sx <= ALIGN_SHIFT_CELLS; sx++) {
        const candidate = { scale, dx: sx * cellX * 0.5, dy: sy * cellY * 0.5, score: 0 };
        candidate.score = scoreAt(candidate);
        if (!bestAtScale || candidate.score > bestAtScale.score) bestAtScale = candidate;
      }
    }
    if (bestAtScale) grid.push(bestAtScale);
  }
  grid.sort((a, b) => b.score - a.score);
  if (grid.length === 0 || grid[0].score < ALIGN_MIN_SCORE) {
    return { ...IDENTITY_ALIGNMENT, score: grid[0]?.score ?? -1 };
  }

  // Refine the best few scales to the pixel on the finer art profile; the
  // finer profile is what separates the true scale from its neighbours.
  let refined: Alignment | null = null;
  for (const start of grid.slice(0, ALIGN_REFINE_CANDIDATES)) {
    for (let dy = -ALIGN_REFINE_PIXELS; dy <= ALIGN_REFINE_PIXELS; dy++) {
      for (let dx = -ALIGN_REFINE_PIXELS; dx <= ALIGN_REFINE_PIXELS; dx++) {
        const candidate = { scale: start.scale, dx: Math.round(start.dx) + dx, dy: Math.round(start.dy) + dy, score: 0 };
        candidate.score = fineScoreAt(candidate);
        if (!refined || candidate.score > refined.score) refined = candidate;
      }
    }
  }
  if (!refined) return { ...IDENTITY_ALIGNMENT, score: grid[0].score };

  // And the scale, between the grid's steps: a copy re-encoded at a size
  // one percent off the grid is otherwise read a few pixels off at the
  // panel's far edge.
  let best: Alignment = refined;
  for (const delta of ALIGN_SCALE_REFINE) {
    const candidate = { ...best, scale: refined.scale + delta, score: 0 };
    candidate.score = fineScoreAt(candidate);
    if (candidate.score > best.score) best = candidate;
  }
  return best;
}

/**
 * Build one card's templates. Returns null when no reference yields a usable
 * (non-flat) profile. `en` is always kept first when present, so a fallback
 * copy is dropped in favour of the original rather than the other way round.
 */
export function buildCardTemplates(
  cardId: string,
  layout: CardLayout,
  references: ReferenceScan[],
  options: BuildTemplatesOptions = {},
): BuiltCardTemplates | null {
  const size = options.size ?? PROFILE_SIZE[layout];
  const bandSize = options.bandSize ?? BAND_PROFILE_SIZE[layout];
  const radius = options.highPassRadius ?? HIGH_PASS_RADIUS;
  const duplicateScore = options.duplicateScore ?? DEFAULT_DUPLICATE_SCORE;
  const duplicateFineScore = options.duplicateFineScore ?? DEFAULT_DUPLICATE_FINE_SCORE;

  const ordered = [...references].sort((a, b) => Number(b.language === 'en') - Number(a.language === 'en'));
  const templates: Record<string, Uint8Array> = {};
  const bands: Record<string, Uint8Array> = {};
  const kept: Array<{ language: string; coarse: Float32Array; fine: Float32Array }> = [];
  const dropped: DroppedReference[] = [];
  const similarity: Record<string, number> = {};

  let anchorArt: AnchorArt | null = null;
  for (const reference of ordered) {
    const integral = integralImage(toGray(reference.image));

    // Every scan is read in the anchor's frame (the first one kept, English
    // when there is one): aligned by the art, which is the same picture in
    // every language, so a trim or a margin that differs between sources
    // moves neither the duplicate check nor the stored template.
    const alignment = anchorArt ? alignToAnchor(integral, anchorArt) : IDENTITY_ALIGNMENT;
    const coarse = profileAt(integral, LANGUAGE_PANEL[layout], size.width, size.height, radius, alignment);
    const fine = profileAt(integral, LANGUAGE_PANEL[layout], size.width * 2, size.height * 2, radius * 2, alignment);
    if (!coarse || !fine) continue;

    // Copy of something already kept? At the aligned position a copy
    // correlates near 1 at both resolutions; a translation, however close,
    // does not at both.
    let duplicateOf: DroppedReference | null = null;
    for (const previous of kept) {
      const score = correlate(coarse, previous.coarse);
      if (previous === kept[0]) similarity[reference.language] = score;
      if (score >= duplicateScore && correlate(fine, previous.fine) >= duplicateFineScore) {
        duplicateOf = { language: reference.language, duplicateOf: previous.language, score };
        break;
      }
    }
    if (kept.length === 0) similarity[reference.language] = 1;
    if (duplicateOf) {
      dropped.push(duplicateOf);
      continue;
    }

    if (!anchorArt) anchorArt = anchorArtOf(integral);
    kept.push({ language: reference.language, coarse, fine });
    templates[reference.language] = quantizeProfile(coarse);
    // The name band, read in the same aligned frame. The duplicate check
    // above is the panel's alone: a band that is a copy of another's while
    // the panel is not is a card whose name is not translated, which is
    // exactly what the band's weights and the panel's second opinion are for.
    // A flat band (nothing printed there) stores as all-equal cells, which
    // correlate 0 with everything and so never decide anything.
    const band =
      profileAt(integral, NAME_BAND[layout], bandSize.width, bandSize.height, radius, alignment) ??
      new Float32Array(bandSize.width * bandSize.height);
    bands[reference.language] = quantizeProfile(band);
  }

  if (kept.length === 0) return null;
  return { card: { cardId, layout, templates, bands }, dropped, similarity };
}
