/**
 * Shared shapes for card-language detection.
 *
 * The question this module answers is narrow on purpose: the hash matcher has
 * already said *which* card is in front of the camera, and every card's art
 * exists as a reference scan in each language it was printed in. So "what
 * language is this copy" is not a reading problem — it is "which of this
 * card's own reference scans does the text panel look like", a comparison
 * among at most six candidates that works at hash resolution, where no OCR
 * of a 6 px footer ever could.
 *
 * Everything here is plain data. The modules under `card-language/` run in
 * three places — the main thread, a worker, and bun tests — and only the
 * first two have `ImageData`, so pixels travel as `OcrImage`, a structural
 * subset of `ImageData` a test can build from a `Uint8ClampedArray` with no
 * canvas and no DOM. A real `ImageData` satisfies `OcrImage`, so callers pass
 * one unchanged.
 */

import type { Quad } from '../pose-quad';

/**
 * RGBA pixels, row-major, four bytes per pixel, `width * height * 4` long.
 * Structurally compatible with `ImageData`.
 */
export interface OcrImage {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

/**
 * The pixels detection starts from, in the two shapes the scanner can supply.
 *
 * - `quad`: the pose profile's detection — a frame crop plus the card's four
 *   corners in that crop's coordinates. The card is rectified by warping the
 *   quad, which removes the perspective as well as the crop padding.
 * - `fixed`: the fixed-box profile — the crop *is* the card, so it is only
 *   resized to the canonical size.
 *
 * Segmentation-mask detections are deliberately absent: a mask crop keeps
 * both padding and perspective, so a plain resize would misplace the text
 * panel, and there is no quad to warp. They get no detection.
 */
export type OcrInput =
  | { kind: 'quad'; imageData: OcrImage; quad: Quad }
  | { kind: 'fixed'; imageData: OcrImage };

/**
 * Which printed layout the card uses. Lorcana prints characters, actions,
 * items and songs in one portrait layout; locations are the landscape
 * exception. Both are handled in the same canonical portrait frame — a
 * location's reference scan is stored turned on its side exactly the way the
 * quad warp turns a landscape card (see `regions.ts`).
 */
export type CardLayout = 'portrait' | 'location';

/**
 * Clockwise rotation applied to the whole rectified card before the text
 * panel is cut, in degrees. The warp yields a portrait card but cannot know
 * which end is up (`pose-quad.ts` orders corners geometrically, never
 * semantically), so readable orientation is a hypothesis: `0` and `180` are
 * both scored and the better one wins. `90` / `270` exist for the rotation
 * helper and are never a detection result.
 */
export type CardOrientation = 0 | 90 | 180 | 270;

/**
 * Which region a decision was read off: the name band alone, the whole
 * panel alone, or the two fused when neither settled it by itself
 * (`decideRegions` in `detect-language.ts`).
 */
export type LanguageRegion = 'band' | 'panel' | 'fused';

/** One region's best score per language and the lead of its winner. */
export interface RegionEvidence {
  scores: Record<string, number>;
  margin: number;
}

/**
 * The result of one detection attempt. `language: null` means "unknown" —
 * abstaining is always allowed and is the correct answer whenever the
 * evidence does not separate the candidates.
 */
export interface LanguageDetection {
  /** Detected language code, or null when unknown / abstained. */
  language: string | null;
  confidence: 'high' | 'medium' | 'low';
  /** The candidates that tied, e.g. `['en', 'it']`, when they did. */
  ambiguous?: string[];
  evidence: {
    /**
     * Best template score per candidate language, 0..1 (a zero-mean
     * normalized cross-correlation; identical panels score 1, unrelated ones
     * near 0), from the region the decision was made on. Empty when the
     * card has no templates.
     */
    scores: Record<string, number>;
    /** The orientation the winning alignment was read at. */
    orientation: CardOrientation;
    /** Fraction of the card width the winning alignment trimmed as border. */
    inset: number;
    /** Best score minus the runner-up's, the number the decision is made on. */
    margin: number;
    /** Which region decided. Absent when the card has no templates. */
    decidedBy?: LanguageRegion;
    /**
     * Why an unknown carries no scores at all: the card has no templates
     * (no frame will ever help), or this frame could not be aligned (a
     * rejected quad, a flat panel — the next frame may).
     */
    reason?: 'no_templates' | 'no_alignment';
    /**
     * Every region's own table, so a vote across frames (`vote.ts`) can
     * accumulate them separately and re-decide. Absent when the card has no
     * templates or the search found nothing.
     */
    regions?: { panel: RegionEvidence; band: RegionEvidence };
  };
  durationMs: number;
  /** Engine identifier, e.g. `template-v3`. */
  engine: string;
}
