/**
 * A vote across frames of one card.
 *
 * One frame is one draw: a blurred rules box, a glare across the band, a
 * quad two pixels off. The detector abstains on such a frame rather than
 * guess (`detect-language.ts`), and the scanner keeps seeing the card for a
 * second or two after it is registered, so the honest thing to do with a
 * frame that did not settle it is to add the next one. The vote keeps the
 * running mean of each region's score table over the frames it is given and
 * decides on the mean with the same cascade a single frame is decided with.
 * Noise averages out; a real margin does not.
 *
 * It settles the moment the mean is `high` — so a first frame that was
 * already sure costs nothing over today — or when `maxFrames` frames have
 * been counted, whatever the mean then says. A frame with nothing to add (a
 * rejected quad, a flat panel) is not counted; a card with no templates
 * settles at once, since no frame will ever help.
 *
 * Pure and framework-free: the scanner decides when to stop asking for
 * frames (a deadline, the tray going away), this only says what the frames
 * so far add up to.
 */

import {
  DEFAULT_THRESHOLDS,
  decideRegions,
  detectionFromRegions,
  type DetectLanguageThresholds,
  type RegionScoreTables,
  type ScoreTable,
} from './detect-language';
import type { LanguageDetection } from './types';

/**
 * Frames counted before the vote settles regardless. Five is about a second
 * of recognition at the scanner's cadence, and on the bench the mean of
 * five degraded frames answers what a single one leaves unknown.
 */
export const DEFAULT_MAX_VOTE_FRAMES = 5;

export interface LanguageVoteOptions {
  thresholds?: Partial<DetectLanguageThresholds>;
  maxFrames?: number;
}

interface TableSum {
  scores: Record<string, number>;
  orientation: ScoreTable['orientation'];
  inset: number;
}

export class LanguageVote {
  private readonly thresholds: DetectLanguageThresholds;
  private readonly maxFrames: number;
  private readonly panel: TableSum = { scores: {}, orientation: 0, inset: 0 };
  private readonly band: TableSum = { scores: {}, orientation: 0, inset: 0 };
  private counted = 0;
  private hopeless = false;
  private durationMs = 0;

  constructor(options: LanguageVoteOptions = {}) {
    this.thresholds = { ...DEFAULT_THRESHOLDS, ...options.thresholds };
    this.maxFrames = options.maxFrames ?? DEFAULT_MAX_VOTE_FRAMES;
  }

  /** Frames that carried evidence. */
  get frames(): number {
    return this.counted;
  }

  /** Nothing more can change the answer. */
  get settled(): boolean {
    if (this.hopeless) return true;
    if (this.counted === 0) return false;
    if (this.counted >= this.maxFrames) return true;
    return this.verdict().confidence === 'high';
  }

  /** Add one frame's detection. Returns whether the vote is now settled. */
  add(detection: LanguageDetection): boolean {
    this.durationMs += detection.durationMs;
    const regions = detection.evidence.regions;
    if (!regions) {
      if (detection.evidence.reason === 'no_templates') this.hopeless = true;
      return this.settled;
    }
    accumulate(this.panel, regions.panel.scores, detection.evidence.orientation, detection.evidence.inset);
    accumulate(this.band, regions.band.scores, detection.evidence.orientation, detection.evidence.inset);
    this.counted += 1;
    return this.settled;
  }

  /** The mean tables over the frames counted so far. Null before the first. */
  tables(): RegionScoreTables | null {
    if (this.counted === 0) return null;
    return { panel: mean(this.panel, this.counted), band: mean(this.band, this.counted) };
  }

  /** The cascade applied to the mean tables. */
  verdict(): ReturnType<typeof decideRegions> {
    const tables = this.tables();
    if (!tables) {
      const empty: ScoreTable = { scores: {}, bestLanguage: null, orientation: 0, inset: 0 };
      return { language: null, confidence: 'low', margin: 0, decidedBy: 'panel', table: empty };
    }
    return decideRegions(tables, this.thresholds);
  }

  /**
   * The vote as one detection, for whatever consumed a single frame's
   * before. Its evidence is the mean tables; its duration the frames' sum.
   */
  toDetection(): LanguageDetection {
    const tables = this.tables();
    if (!tables) {
      return {
        language: null,
        confidence: 'low',
        evidence: {
          scores: {},
          orientation: 0,
          inset: 0,
          margin: 0,
          reason: this.hopeless ? 'no_templates' : 'no_alignment',
        },
        durationMs: this.durationMs,
        engine: VOTE_ENGINE_ID,
      };
    }
    const detection = detectionFromRegions(tables, this.verdict(), this.durationMs);
    detection.engine = VOTE_ENGINE_ID;
    return detection;
  }
}

/** Engine identifier a voted detection reports. */
export const VOTE_ENGINE_ID = 'template-v3-vote';

function accumulate(sum: TableSum, scores: Record<string, number>, orientation: ScoreTable['orientation'], inset: number): void {
  for (const [code, score] of Object.entries(scores)) sum.scores[code] = (sum.scores[code] ?? 0) + score;
  sum.orientation = orientation;
  sum.inset = inset;
}

function mean(sum: TableSum, frames: number): ScoreTable {
  const scores: Record<string, number> = {};
  let bestLanguage: string | null = null;
  let best = -Infinity;
  for (const [code, total] of Object.entries(sum.scores)) {
    scores[code] = total / frames;
    if (scores[code] > best) {
      best = scores[code];
      bestLanguage = code;
    }
  }
  return { scores, bestLanguage, orientation: sum.orientation, inset: sum.inset };
}
