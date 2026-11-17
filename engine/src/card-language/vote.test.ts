import { describe, expect, test } from 'bun:test';
import { DEFAULT_THRESHOLDS, TEMPLATE_ENGINE_ID } from './detect-language';
import type { LanguageDetection, RegionEvidence } from './types';
import { DEFAULT_MAX_VOTE_FRAMES, LanguageVote, VOTE_ENGINE_ID } from './vote';

function region(scores: Record<string, number>): RegionEvidence {
  const ranked = Object.values(scores).sort((a, b) => b - a);
  return { scores, margin: ranked.length > 1 ? ranked[0] - ranked[1] : (ranked[0] ?? 0) };
}

/** A frame's detection with the given region tables; the verdict fields do not matter to the vote. */
function frame(band: Record<string, number>, panel: Record<string, number>, durationMs = 10): LanguageDetection {
  return {
    language: null,
    confidence: 'low',
    evidence: {
      scores: panel,
      orientation: 0,
      inset: 0.035,
      margin: 0,
      decidedBy: 'fused',
      regions: { band: region(band), panel: region(panel) },
    },
    durationMs,
    engine: TEMPLATE_ENGINE_ID,
  };
}

function blank(reason: 'no_templates' | 'no_alignment'): LanguageDetection {
  return {
    language: null,
    confidence: 'low',
    evidence: { scores: {}, orientation: 0, inset: 0, margin: 0, reason },
    durationMs: 3,
    engine: TEMPLATE_ENGINE_ID,
  };
}

describe('LanguageVote', () => {
  test('a first frame that is sure settles at once', () => {
    const vote = new LanguageVote();
    expect(vote.add(frame({ fr: 0.9, en: 0.5 }, { fr: 0.6, en: 0.55 }))).toBe(true);
    expect(vote.frames).toBe(1);
    const detection = vote.toDetection();
    expect(detection).toMatchObject({ language: 'fr', confidence: 'high', engine: VOTE_ENGINE_ID });
    expect(detection.evidence.decidedBy).toBe('band');
  });

  test('noisy frames that lean the same way add up to an answer one of them could not give', () => {
    const vote = new LanguageVote();
    // Each frame alone: band margin 0.08 (a tie), panel margin 0.08 (a tie),
    // fused margin 0.08 — unknown. Their mean keeps the margin but the
    // decision is then made on the fused mean, which crosses medium once a
    // couple of slightly better frames come in.
    expect(vote.add(frame({ fr: 0.7, en: 0.62 }, { fr: 0.66, en: 0.58 }))).toBe(false);
    expect(vote.toDetection().language).toBeNull();
    expect(vote.add(frame({ fr: 0.78, en: 0.6 }, { fr: 0.7, en: 0.56 }))).toBe(false);
    expect(vote.add(frame({ fr: 0.8, en: 0.62 }, { fr: 0.72, en: 0.55 }))).toBe(false);
    const detection = vote.toDetection();
    expect(detection.language).toBe('fr');
    expect(detection.confidence).toBe('medium');
    expect(vote.frames).toBe(3);
    // The evidence is the mean: fr band (0.7 + 0.78 + 0.8) / 3.
    expect(detection.evidence.regions!.band.scores.fr).toBeCloseTo(0.76, 6);
    expect(detection.durationMs).toBe(30);
  });

  test('frames that disagree cancel out to unknown rather than letting the last one win', () => {
    const vote = new LanguageVote({ maxFrames: 2 });
    vote.add(frame({ fr: 0.9, en: 0.5 }, { fr: 0.9, en: 0.5 }));
    // The first frame settled the vote as high; the caller would normally
    // stop here. A second, opposite frame is still accounted for honestly.
    expect(vote.add(frame({ en: 0.9, fr: 0.5 }, { en: 0.9, fr: 0.5 }))).toBe(true);
    expect(vote.toDetection().language).toBeNull();
  });

  test('settles after maxFrames whatever the mean says', () => {
    const vote = new LanguageVote({ maxFrames: 3 });
    for (let i = 0; i < 2; i++) {
      expect(vote.add(frame({ fr: 0.6, en: 0.58 }, { fr: 0.6, en: 0.58 }))).toBe(false);
    }
    expect(vote.add(frame({ fr: 0.6, en: 0.58 }, { fr: 0.6, en: 0.58 }))).toBe(true);
    expect(vote.settled).toBe(true);
    const detection = vote.toDetection();
    expect(detection.language).toBeNull();
    expect(detection.ambiguous).toEqual(['fr', 'en']);
  });

  test('a frame that could not be aligned is not counted and does not settle anything', () => {
    const vote = new LanguageVote();
    expect(vote.add(blank('no_alignment'))).toBe(false);
    expect(vote.frames).toBe(0);
    expect(vote.settled).toBe(false);
    const detection = vote.toDetection();
    expect(detection.language).toBeNull();
    expect(detection.evidence.reason).toBe('no_alignment');
    expect(detection.durationMs).toBe(3);
  });

  test('a card with no templates settles at once: no frame will help', () => {
    const vote = new LanguageVote();
    expect(vote.add(blank('no_templates'))).toBe(true);
    expect(vote.frames).toBe(0);
    expect(vote.toDetection().evidence.reason).toBe('no_templates');
  });

  test('an empty vote is unsettled and unknown', () => {
    const vote = new LanguageVote();
    expect(vote.settled).toBe(false);
    expect(vote.tables()).toBeNull();
    expect(vote.verdict().language).toBeNull();
    expect(vote.toDetection().evidence.reason).toBe('no_alignment');
  });

  test('uses the thresholds it is given', () => {
    const strict = new LanguageVote({ thresholds: { ...DEFAULT_THRESHOLDS, marginHigh: 0.5 } });
    expect(strict.add(frame({ fr: 0.9, en: 0.5 }, { fr: 0.9, en: 0.5 }))).toBe(false);
    expect(strict.toDetection().confidence).toBe('medium');
    expect(DEFAULT_MAX_VOTE_FRAMES).toBeGreaterThan(1);
  });
});
