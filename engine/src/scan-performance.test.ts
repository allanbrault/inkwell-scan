/**
 * Scan performance modes.
 *
 * The load-bearing property is that 'fast' is byte-for-byte the pacing the
 * scanner ran before this setting existed: the detector's old module constants
 * (MOTION_FORCE_INTERVAL_MS = 1000, MAX_DETECTION_INTERVAL_MS = 1200), its
 * 5fps cadence, and no recognition throttle at all. If those drift, every
 * untouched install silently changes behaviour.
 */
import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import {
  DEFAULT_SCAN_PERFORMANCE,
  DEFAULT_SCAN_PERFORMANCE_MODE,
  SCAN_PERFORMANCE_MODES,
  SCAN_PERFORMANCE_PRESETS,
  detectionIntervalMs,
  resolveScanPerformance,
} from './scan-performance';

const read = (rel: string) => Bun.file(join(import.meta.dir, rel)).text();

describe('scan performance presets', () => {
  test("'fast' is exactly the pre-existing pacing, and is the default", () => {
    expect(DEFAULT_SCAN_PERFORMANCE_MODE).toBe('fast');
    expect(DEFAULT_SCAN_PERFORMANCE).toBe(SCAN_PERFORMANCE_PRESETS.fast);
    expect(SCAN_PERFORMANCE_PRESETS.fast.detectionFps).toBe(5);
    expect(detectionIntervalMs(SCAN_PERFORMANCE_PRESETS.fast)).toBe(1000 / 5);
    expect(SCAN_PERFORMANCE_PRESETS.fast.idleRefreshMs).toBe(1000);
    expect(SCAN_PERFORMANCE_PRESETS.fast.maxDetectionIntervalMs).toBe(1200);
    // No dispatch throttle: back-to-back recognition, as it always was.
    expect(SCAN_PERFORMANCE_PRESETS.fast.recognitionIntervalMs).toBe(0);
  });

  test('every mode is strictly slower than the one above it', () => {
    const [slow, medium, fast] = SCAN_PERFORMANCE_MODES.map((m) => SCAN_PERFORMANCE_PRESETS[m]);
    expect(SCAN_PERFORMANCE_MODES).toEqual(['slow', 'medium', 'fast']);
    expect(slow.detectionFps).toBeLessThan(medium.detectionFps);
    expect(medium.detectionFps).toBeLessThan(fast.detectionFps);
    expect(slow.recognitionIntervalMs).toBeGreaterThan(medium.recognitionIntervalMs);
    expect(medium.recognitionIntervalMs).toBeGreaterThan(fast.recognitionIntervalMs);
    expect(slow.idleRefreshMs).toBeGreaterThan(medium.idleRefreshMs);
    expect(medium.idleRefreshMs).toBeGreaterThan(fast.idleRefreshMs);
  });

  test('the adaptive ceiling is never below the mode it belongs to', () => {
    // maxDetectionIntervalMs below the mode's own interval would make the
    // clamp in useDetector a no-op and pin the backoff to the floor.
    for (const mode of SCAN_PERFORMANCE_MODES) {
      const preset = SCAN_PERFORMANCE_PRESETS[mode];
      expect(preset.maxDetectionIntervalMs).toBeGreaterThanOrEqual(detectionIntervalMs(preset));
      expect(preset.idleRefreshMs).toBeGreaterThanOrEqual(detectionIntervalMs(preset));
    }
  });

  test('a stale, empty or junk stored value resolves to the default', () => {
    expect(resolveScanPerformance('slow').id).toBe('slow');
    expect(resolveScanPerformance('medium').id).toBe('medium');
    expect(resolveScanPerformance(null)).toBe(DEFAULT_SCAN_PERFORMANCE);
    expect(resolveScanPerformance(undefined)).toBe(DEFAULT_SCAN_PERFORMANCE);
    expect(resolveScanPerformance('')).toBe(DEFAULT_SCAN_PERFORMANCE);
    expect(resolveScanPerformance('turbo')).toBe(DEFAULT_SCAN_PERFORMANCE);
  });
});

describe('the hooks actually read the pacing', () => {
  test('useDetector takes its idle/ceiling constants from the preset', async () => {
    const src = await read('./useDetector.ts');
    // Both were module constants; a literal reappearing means the control is
    // wired to nothing on that half of the loop.
    expect(src).not.toContain('const MOTION_FORCE_INTERVAL_MS = 1000;');
    expect(src).not.toContain('const MAX_DETECTION_INTERVAL_MS = 1200;');
    expect(src).toContain('const MOTION_FORCE_INTERVAL_MS = pacing.idleRefreshMs;');
    expect(src).toContain('const MAX_DETECTION_INTERVAL_MS = pacing.maxDetectionIntervalMs;');
    expect(src).toContain('pacing: ScanPacing = DEFAULT_SCAN_PERFORMANCE');
  });

  test('the motion sample is stamped on every sample, not only on a send', async () => {
    // The reason a still camera was never idle: the sample is a getImageData
    // plus a per-pixel luma loop, and it ran on every animation frame until
    // something moved.
    const src = await read('./useDetector.ts');
    expect(src).toContain(
      'previousMotionFrameRef.current = currentLuma;\n          lastDetectionProcessTimeRef.current = currentTime;'
    );
  });

  test('useCardRecognizer throttles at dispatch and a success cannot shorten it', async () => {
    const src = await read('./useCardRecognizer.ts');
    expect(src).toContain('recognitionIntervalMs: number = 0');
    expect(src).toContain('const throttleMs = recognitionIntervalRef.current;');
    expect(src).toContain(
      'const cooldownTarget = Math.max(\n                recognitionCooldownUntilRef.current,'
    );
  });
});
