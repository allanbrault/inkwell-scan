/**
 * The orchestration: pixels in, a `LanguageDetection` out.
 *
 * The card is already identified (the hash matcher did that), so this is a
 * comparison, not a search: rectify the detection to the canonical card, cut
 * the language panel out of it, and correlate that panel against the same
 * panel of each reference scan the card has (`profile-db.ts`). The best
 * template wins if it wins clearly; otherwise the answer is unknown.
 *
 * ## Two regions, read in order
 *
 * The name band — name, subtitle, type line — is scored first, at its own
 * finer template (`regions.ts`). It is the largest text on the card and the
 * first thing a translation changes, so on a frame where the rules text has
 * blurred into stripes the band alone often settles the language; when it
 * does, that is the answer. Otherwise the whole panel is scored the same way,
 * and if neither wins clearly the two tables are fused (a mean per language)
 * for a last, medium-at-best verdict. Two clear answers that disagree are a
 * tie, not a coin toss (`decideRegions`).
 *
 * ## The alignment search
 *
 * Three things about the rectified card are uncertain, and each is searched
 * rather than assumed:
 *
 * - **Orientation.** The quad is ordered geometrically, never semantically
 *   (`pose-quad.ts`), so a card held upside down rectifies into a perfectly
 *   good portrait with the panel at the wrong end. Both `0` and `180` are
 *   scored; an upside-down panel correlates with nothing, so the right one
 *   is simply the one with signal.
 * - **Border.** The reference scans are trimmed at the printed frame, the
 *   quad is the physical outline (`regions.ts`). `INSET_CANDIDATES` trims
 *   the nominal border and a little more or less of it, because the
 *   detector's corners are not pixel-exact.
 * - **Shift.** A few pixels either way at the canonical size, to absorb what
 *   is left of the quad error.
 * - **Scale.** Refine the best placements with independent width and height
 *   corrections: a slightly wrong quad need not stretch both axes equally.
 *
 * The search is run once, on the panel, whose furniture (banner, badges, box
 * frames) is the most stable structure on the card. The band is then read
 * off each kept placement (`mapRegion`) with a small shift refinement of its
 * own, rather than searched for separately.
 *
 * Each candidate language takes its best score at the retained placements. That
 * is deliberately generous to the runner-up: the margin the decision is
 * made on compares each language at *its own* best alignment, so a wrong
 * language cannot lose merely because it was scored at the winner's.
 *
 * ## Abstaining
 *
 * Every failure path returns `language: null` rather than a guess — a card
 * with no templates, a quad the warp rejects, a flat panel, a best score
 * under the floor, two languages too close to call. A wrong language pill is
 * worse than no pill: the user reads it, believes it, and files the copy
 * under it. A single frame that abstains is not the end of it, though:
 * `vote.ts` accumulates the region tables over the next frames of the same
 * card and decides again on their mean.
 */

import type { CardLanguageTemplates } from './profile-db';
import {
  HIGH_PASS_RADIUS,
  correlate,
  integralImage,
  panelProfile,
  templateWeights,
  toGray,
  weightedCorrelate,
  type IntegralImage,
} from './profile';
import {
  CARD_BORDER,
  INSET_CANDIDATES,
  LANGUAGE_PANEL,
  NAME_BAND,
  mapRegion,
  panelBox,
  type PixelBox,
} from './regions';
import type { CardOrientation, LanguageDetection, LanguageRegion, OcrInput } from './types';
import { rectifyCard, rotateImage } from './warp';

/** Engine identifier reported on every detection. */
export const TEMPLATE_ENGINE_ID = 'template-v3';

/** The orientations tried. Two is the whole space for a portrait frame. */
export const ORIENTATION_HYPOTHESES: readonly CardOrientation[] = [0, 180];

/**
 * Shifts tried around each inset, in canonical-card pixels, per axis. Steps
 * of 4 px at 480 wide keep the coarse search bounded. The 16 px range
 * covers a displaced text panel even when the outline is accurate enough
 * for artwork recognition. The best placements are then refined below.
 */
export const SHIFT_CANDIDATES: readonly number[] = [-16, -12, -8, -4, 0, 4, 8, 12, 16];

export interface DetectLanguageThresholds {
  /**
   * The best score must reach this for any answer. Below it the panel does
   * not look like *any* reference — glare, a card back, a wrong quad.
   */
  minScore: number;
  /** Lead over the runner-up for a `high` answer. */
  marginHigh: number;
  /** Lead over the runner-up for a `medium` answer; less is a tie. */
  marginMedium: number;
  /**
   * When a card has a single template there is no runner-up to beat, so the
   * bar is a score alone: a French copy of a card with only an English
   * reference must still come out unknown, not English.
   */
  soloScore: number;
}

/**
 * Thresholds, measured on an offline bench (reference scans degraded to
 * what the scanner delivers: 240-330 px card widths, blur, noise, lighting
 * gradients, quad jitter; 150 cards, 3,250 queries): 95.6% answered
 * correctly, 0 answered wrongly, 4.4% unknown; the winning margin of a
 * correct answer is 0.28 at the median and 0.14 at the fifth percentile,
 * while the 25 queries whose best template was the wrong language never led
 * by more than 0.084. On real camera footage of French cards (on a playmat,
 * in a binder, under glare) every card came out French at `high`.
 *
 * These decision thresholds are unchanged for template-v2. Its wider search
 * and scale refinement were compared against v1 on 600 synthesized French
 * and English captures using the shipped database (150 cards, 240 px,
 * phone and 4% corner-jitter conditions, seed 42): 584 correct / 0 wrong /
 * 16 unknown, against 531 / 2 / 67 before refinement.
 *
 * The same thresholds apply to the name band and to the fused table in
 * template-v3, measured on the same bench (200 cards, 4,488 queries, seed
 * 7, the bench's own templates so Chinese is included): the cascade answers
 * 95.0% correctly and leaves 4.7% unknown, against 93.9% / 6.1% for the
 * panel alone, and the band decides 56% of the queries by itself. Every
 * wrong answer involves the Chinese templates — a Japanese card read as
 * Chinese by the band on a harsh frame, a "Chinese" reference that was a copy
 * of the English scan read as English — which the shipped database does not
 * contain (the generator's pollution gate drops those); on French, German,
 * Italian and Japanese the cascade is 98.0% correct, 0 wrong, 2.0% unknown, and a
 * vote over three frames of each card (`vote.ts`) 98.5% / 0 / 1.5%.
 */
export const DEFAULT_THRESHOLDS: DetectLanguageThresholds = {
  minScore: 0.35,
  marginHigh: 0.2,
  marginMedium: 0.1,
  soloScore: 0.75,
};

export interface DetectLanguageContext {
  /** The identified card's templates, or null when the database has none. */
  templates: CardLanguageTemplates | null;
  thresholds?: Partial<DetectLanguageThresholds>;
  /** Clock injection, for deterministic tests. Defaults to `performance.now`. */
  now?: () => number;
}

const defaultNow = (): number =>
  typeof performance !== 'undefined' ? performance.now() : Date.now();

function unknown(durationMs: number, reason: 'no_templates' | 'no_alignment'): LanguageDetection {
  return {
    language: null,
    confidence: 'low',
    evidence: { scores: {}, orientation: 0, inset: 0, margin: 0, reason },
    durationMs,
    engine: TEMPLATE_ENGINE_ID,
  };
}

/** Best score per language over the alignment search, plus where the best was. */
export interface ScoreTable {
  scores: Record<string, number>;
  bestLanguage: string | null;
  orientation: CardOrientation;
  inset: number;
}

/** The panel's table and the band's, from one search. */
export interface RegionScoreTables {
  panel: ScoreTable;
  band: ScoreTable;
}

/**
 * How many of the best-aligned candidates each language is scored at. The
 * alignment is chosen by structure — the best plain correlation against any
 * template, a measure the language barely moves because every template
 * shares the panel's furniture — and only the few best alignments are then
 * scored per language on the cells where the languages differ. Scoring every
 * alignment per language would hand the runner-up a "best of 150 noisy
 * draws" it did not earn.
 */
export const ALIGNMENTS_SCORED = 4;

const REFINE_SCALES = [0.96, 1, 1.04] as const;
const REFINE_SHIFTS = [-2, 0, 2] as const;

/**
 * Shifts tried for the band around each kept panel placement, in canonical
 * pixels per axis. The panel's placement is already within a couple of
 * pixels; the band is a third of its height, so the same error is a larger
 * share of a text line and is worth a small, cheap search of its own.
 */
export const BAND_REFINE_SHIFTS: readonly number[] = [-4, -2, 0, 2, 4];

interface Alignment {
  profile: Float32Array;
  integral: IntegralImage;
  box: PixelBox;
  structure: number;
  orientation: CardOrientation;
  inset: number;
  /** The trace record for this alignment, when the caller asked for one. */
  trace?: AlignmentTrace;
}

/**
 * One panel placement the alignment search tried. Written only when a
 * `ScoreTrace` is passed; a dev page can draw every one of them on the
 * rectified card.
 */
export interface AlignmentTrace {
  orientation: CardOrientation;
  /** The `INSET_CANDIDATES` multiple of `CARD_BORDER` this placement trimmed. */
  insetScale: number;
  insetX: number;
  insetY: number;
  dx: number;
  dy: number;
  /** The panel box, in pixels of the card at `orientation`. */
  box: PixelBox;
  /** Best plain correlation against any of the card's templates; null for a flat panel. */
  structure: number | null;
  /** Among the `ALIGNMENTS_SCORED` best, so it was scored per language. */
  kept: boolean;
}

export interface TopAlignmentTrace {
  alignment: AlignmentTrace;
  /** The query's normalized panel profile at this placement. */
  profile: Float32Array;
  /** Weighted panel correlation per language at this placement. */
  scores: Record<string, number>;
  /** The band box read off this placement, after its own shift refinement. Null for a flat band. */
  bandBox: PixelBox | null;
  /** The query's normalized band profile there. */
  bandProfile: Float32Array | null;
  /** Weighted band correlation per language at this placement. */
  bandScores: Record<string, number>;
}

/**
 * Everything the search looked at, in the order it looked. Pass an empty one
 * in `ScoreOptions.trace` and `scoreRegions` fills it in place.
 */
export interface ScoreTrace {
  alignments: AlignmentTrace[];
  /** The per-cell panel weights the languages were scored under. */
  weights: Float32Array | null;
  /** The per-cell band weights. */
  bandWeights: Float32Array | null;
  /**
   * The kept alignments, best *panel* structure first. The band decides at
   * whichever of them its own scores peak, which is often not `top[0]`.
   */
  top: TopAlignmentTrace[];
}

export function emptyScoreTrace(): ScoreTrace {
  return { alignments: [], weights: null, bandWeights: null, top: [] };
}

export { HIGH_PASS_RADIUS };

export interface ScoreOptions {
  /** Overrides {@link HIGH_PASS_RADIUS}; the templates must have been built with the same. */
  highPassRadius?: number;
  /** Overrides the weight floor of `templateWeights`. */
  weightFloor?: number;
  /** Filled in place with every alignment tried and the per-language scores. */
  trace?: ScoreTrace;
}

/**
 * Score every template of both regions over the alignment search. Exported
 * for the bench, which sweeps thresholds over these tables without
 * re-running the search, and for the dev page.
 */
export function scoreRegions(
  input: OcrInput,
  templates: CardLanguageTemplates,
  options: ScoreOptions = {},
): RegionScoreTables | null {
  const card = rectifyCard(input);
  if (!card) return null;

  const { layout, languages, profiles, bands, size, bandSize } = templates;
  if (languages.length === 0) return null;
  const radius = options.highPassRadius ?? HIGH_PASS_RADIUS;
  const weights = templateWeights(profiles, options.weightFloor);
  const bandWeights = templateWeights(bands, options.weightFloor);
  const trace = options.trace;
  if (trace) {
    trace.weights = weights;
    trace.bandWeights = bandWeights;
  }

  // Pass 1: every alignment, ranked by how well the panel's structure lines
  // up with the card's templates.
  const top: Alignment[] = [];
  for (const orientation of ORIENTATION_HYPOTHESES) {
    const oriented = orientation === 0 ? card : rotateImage(card, orientation);
    const integral = integralImage(toGray(oriented));

    for (const insetScale of INSET_CANDIDATES) {
      const insetX = CARD_BORDER.x * insetScale;
      const insetY = CARD_BORDER.y * insetScale;
      const base = panelBox(LANGUAGE_PANEL[layout], oriented.width, oriented.height, insetX, insetY);

      for (const dy of SHIFT_CANDIDATES) {
        for (const dx of SHIFT_CANDIDATES) {
          const box = { x: base.x + dx, y: base.y + dy, width: base.width, height: base.height };
          const record: AlignmentTrace | undefined = trace
            ? { orientation, insetScale, insetX, insetY, dx, dy, box, structure: null, kept: false }
            : undefined;
          if (trace && record) trace.alignments.push(record);

          const profile = panelProfile(integral, box, size.width, size.height, radius);
          if (!profile) continue;

          let structure = -Infinity;
          for (const template of profiles) structure = Math.max(structure, correlate(profile, template));
          if (record) record.structure = structure;

          if (top.length < ALIGNMENTS_SCORED || structure > top[top.length - 1].structure) {
            top.push({ profile, integral, box, structure, orientation, inset: insetX, trace: record });
            top.sort((a, b) => b.structure - a.structure);
            if (top.length > ALIGNMENTS_SCORED) top.pop();
          }
        }
      }
    }
  }
  // A quad can stretch one axis more than the other. The border search ties
  // both axes together, so refine the best placements with independent panel
  // scales and half-step shifts before comparing the languages.
  const seeds = [...top];
  for (const seed of seeds) {
    for (const scaleX of REFINE_SCALES) {
      for (const scaleY of REFINE_SCALES) {
        for (const dy of REFINE_SHIFTS) {
          for (const dx of REFINE_SHIFTS) {
            if (scaleX === 1 && scaleY === 1 && dx === 0 && dy === 0) continue;
            const box = {
              x: seed.box.x + (seed.box.width * (1 - scaleX)) / 2 + dx,
              y: seed.box.y + (seed.box.height * (1 - scaleY)) / 2 + dy,
              width: seed.box.width * scaleX,
              height: seed.box.height * scaleY,
            };
            const profile = panelProfile(seed.integral, box, size.width, size.height, radius);
            if (!profile) continue;
            let structure = -Infinity;
            for (const template of profiles) structure = Math.max(structure, correlate(profile, template));
            const record = seed.trace ? {
              ...seed.trace, box, dx: seed.trace.dx + dx, dy: seed.trace.dy + dy, structure, kept: false,
            } : undefined;
            if (trace && record) trace.alignments.push(record);
            if (structure > top[top.length - 1].structure) {
              top.push({ ...seed, profile, box, structure, trace: record });
              top.sort((a, b) => b.structure - a.structure);
              top.pop();
            }
          }
        }
      }
    }
  }
  if (top.length === 0) return null;
  if (trace) {
    trace.top = top.map((alignment) => {
      const record = alignment.trace!;
      record.kept = true;
      return { alignment: record, profile: alignment.profile, scores: {}, bandBox: null, bandProfile: null, bandScores: {} };
    });
  }

  // The band at each kept placement: read off the panel's frame, then
  // nudged by a few pixels to where its own structure peaks.
  const bandAt: Array<{ box: PixelBox; profile: Float32Array } | null> = top.map((alignment, k) => {
    const nominal = mapRegion(LANGUAGE_PANEL[layout], alignment.box, NAME_BAND[layout]);
    let best: { box: PixelBox; profile: Float32Array; structure: number } | null = null;
    for (const dy of BAND_REFINE_SHIFTS) {
      for (const dx of BAND_REFINE_SHIFTS) {
        const box = { x: nominal.x + dx, y: nominal.y + dy, width: nominal.width, height: nominal.height };
        const profile = panelProfile(alignment.integral, box, bandSize.width, bandSize.height, radius);
        if (!profile) continue;
        let structure = -Infinity;
        for (const template of bands) structure = Math.max(structure, correlate(profile, template));
        if (!best || structure > best.structure) best = { box, profile, structure };
      }
    }
    if (trace && best) {
      trace.top[k].bandBox = best.box;
      trace.top[k].bandProfile = best.profile;
    }
    return best ? { box: best.box, profile: best.profile } : null;
  });

  // Pass 2: the languages, at those alignments only, on the cells where the
  // languages actually differ.
  const panel = scoreLanguages(languages, top, profiles, weights, (k, code, score) => {
    if (trace) trace.top[k].scores[code] = score;
  });
  const band = scoreLanguages(
    languages,
    top.map((alignment, k) => (bandAt[k] ? { ...alignment, profile: bandAt[k]!.profile } : null)),
    bands,
    bandWeights,
    (k, code, score) => {
      if (trace) trace.top[k].bandScores[code] = score;
    },
  );

  if (!panel) return null;
  return { panel, band: band ?? { scores: {}, bestLanguage: null, orientation: panel.orientation, inset: panel.inset } };
}

function scoreLanguages(
  languages: string[],
  placements: Array<Alignment | null>,
  templates: Float32Array[],
  weights: Float32Array,
  record: (placement: number, language: string, score: number) => void,
): ScoreTable | null {
  const first = placements.find((placement) => placement !== null);
  if (!first) return null;
  const scores: Record<string, number> = {};
  let bestLanguage: string | null = null;
  let bestScore = -Infinity;
  let bestAlignment = first;
  for (let i = 0; i < languages.length; i++) {
    let best = -1;
    let bestAt = first;
    for (let k = 0; k < placements.length; k++) {
      const alignment = placements[k];
      if (!alignment) continue;
      const score = weightedCorrelate(alignment.profile, templates[i], weights);
      record(k, languages[i], score);
      if (score > best) {
        best = score;
        bestAt = alignment;
      }
    }
    scores[languages[i]] = best;
    if (best > bestScore) {
      bestScore = best;
      bestLanguage = languages[i];
      bestAlignment = bestAt;
    }
  }
  return { scores, bestLanguage, orientation: bestAlignment.orientation, inset: bestAlignment.inset };
}

export interface Verdict {
  language: string | null;
  confidence: LanguageDetection['confidence'];
  ambiguous?: string[];
  margin: number;
}

/** Apply the thresholds to one score table. Pure; the bench sweeps it. */
export function decide(table: ScoreTable, thresholds: DetectLanguageThresholds): Verdict {
  const ranked = Object.entries(table.scores).sort((a, b) => b[1] - a[1]);
  const best = ranked[0];
  if (!best) return { language: null, confidence: 'low', margin: 0 };

  const [language, score] = best;
  if (ranked.length === 1) {
    return score >= thresholds.soloScore
      ? { language, confidence: 'medium', margin: score }
      : { language: null, confidence: 'low', margin: score };
  }

  const runnerUp = ranked[1][1];
  const margin = score - runnerUp;
  if (score < thresholds.minScore) return { language: null, confidence: 'low', margin };
  if (margin >= thresholds.marginHigh) return { language, confidence: 'high', margin };
  if (margin >= thresholds.marginMedium) return { language, confidence: 'medium', margin };

  const ambiguous = ranked
    .filter(([, candidate]) => score - candidate < thresholds.marginMedium)
    .map(([code]) => code);
  return { language: null, confidence: 'low', ambiguous, margin };
}

/** The mean of two tables per language: the fused last opinion. */
export function fuseTables(a: ScoreTable, b: ScoreTable): ScoreTable {
  const scores: Record<string, number> = {};
  let bestLanguage: string | null = null;
  let bestScore = -Infinity;
  for (const [code, score] of Object.entries(a.scores)) {
    const other = b.scores[code];
    const fused = other === undefined ? score : (score + other) / 2;
    scores[code] = fused;
    if (fused > bestScore) {
      bestScore = fused;
      bestLanguage = code;
    }
  }
  return { scores, bestLanguage, orientation: a.orientation, inset: a.inset };
}

export interface RegionVerdict extends Verdict {
  decidedBy: LanguageRegion;
  /** The table the verdict was read off. */
  table: ScoreTable;
}

/**
 * The cascade: the band if it is sure, else the panel if it is sure, else
 * the panel if it leans at all, else the two fused for a last look — which
 * can reach `medium` at best, since a fused margin is the mean of two
 * margins neither of which reached `high`. Two sure answers that disagree
 * cannot both be right, so they are reported as a tie rather than letting
 * the band win by order.
 *
 * The band decides alone only when it is sure. Measured on the bench, the
 * band by itself answers three quarters of the queries and is wrong on one
 * percent at `medium`, while the panel by itself answers 94% and is never
 * wrong; so a `medium` band never outranks the panel, and a `medium` panel
 * is taken as is rather than diluted by a band that saw less. Fusing is for
 * the query neither region can call: two leans the same way add up.
 */
export function decideRegions(tables: RegionScoreTables, thresholds: DetectLanguageThresholds): RegionVerdict {
  const hasBand = Object.keys(tables.band.scores).length > 0;
  const band = hasBand ? decide(tables.band, thresholds) : null;
  const panel = decide(tables.panel, thresholds);

  if (band?.confidence === 'high' && panel.confidence === 'high' && band.language !== panel.language) {
    const ambiguous = [band.language!, panel.language!];
    return { language: null, confidence: 'low', ambiguous, margin: 0, decidedBy: 'fused', table: fuseTables(tables.band, tables.panel) };
  }
  if (band?.confidence === 'high') return { ...band, decidedBy: 'band', table: tables.band };
  if (panel.confidence === 'high' || panel.confidence === 'medium' || !band) {
    return { ...panel, decidedBy: 'panel', table: tables.panel };
  }

  const fused = fuseTables(tables.band, tables.panel);
  return { ...decide(fused, thresholds), decidedBy: 'fused', table: fused };
}

function marginOf(table: ScoreTable): number {
  const ranked = Object.values(table.scores).sort((a, b) => b - a);
  return ranked.length > 1 ? ranked[0] - ranked[1] : (ranked[0] ?? 0);
}

/** A `LanguageDetection` from region tables and their verdict, minus timing. */
export function detectionFromRegions(
  tables: RegionScoreTables,
  verdict: RegionVerdict,
  durationMs: number,
): LanguageDetection {
  const detection: LanguageDetection = {
    language: verdict.language,
    confidence: verdict.confidence,
    evidence: {
      scores: verdict.table.scores,
      orientation: verdict.table.orientation,
      inset: verdict.table.inset,
      margin: verdict.margin,
      decidedBy: verdict.decidedBy,
      regions: {
        panel: { scores: tables.panel.scores, margin: marginOf(tables.panel) },
        band: { scores: tables.band.scores, margin: marginOf(tables.band) },
      },
    },
    durationMs,
    engine: TEMPLATE_ENGINE_ID,
  };
  if (verdict.ambiguous) detection.ambiguous = verdict.ambiguous;
  return detection;
}

/**
 * Detect the printed language of one already-identified card.
 *
 * Returns `language: null` whenever the evidence does not separate the
 * candidates; see the module header.
 */
export function detectCardLanguage(input: OcrInput, ctx: DetectLanguageContext): LanguageDetection {
  const now = ctx.now ?? defaultNow;
  const started = now();
  const thresholds: DetectLanguageThresholds = { ...DEFAULT_THRESHOLDS, ...ctx.thresholds };

  if (!ctx.templates) return unknown(now() - started, 'no_templates');

  let tables: RegionScoreTables | null;
  try {
    tables = scoreRegions(input, ctx.templates);
  } catch {
    tables = null;
  }
  if (!tables) return unknown(now() - started, 'no_alignment');

  const verdict = decideRegions(tables, thresholds);
  return detectionFromRegions(tables, verdict, now() - started);
}
