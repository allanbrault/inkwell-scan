/**
 * Constants parity guard.
 *
 * The recognition/detection pipeline was ported from an earlier scanner with
 * the requirement that every tier threshold and tuning constant stays byte-identical.
 * The workers cannot be imported in bun tests (they register self/onmessage
 * handlers at module scope), so this suite asserts the constants directly
 * against the source text. If any of these fail, the pipeline no longer matches
 * the validated production tuning — do not "fix" the test, fix the code.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_HASH_SIZE } from './hashing';
import { DEFAULT_SCANNER_PROFILE, SCANNER_PROFILES, modelBasePath } from './scanner-profiles';
import { DEFAULT_SCAN_PERFORMANCE, SCAN_PERFORMANCE_PRESETS } from './scan-performance';

const read = (rel: string) => Bun.file(join(import.meta.dir, rel)).text();

describe('cardRecognitionWorker constants', () => {
  test('5-tier thresholds are 70/70/75 (256-bit pHash)', async () => {
    const src = await read('./workers/cardRecognitionWorker.ts');
    expect(src).toContain('const FULL_HASH_DISTANCE_THRESHOLD = 70;');
    expect(src).toContain('const PARTIAL_HASH_DISTANCE_THRESHOLD = 70;');
    expect(src).toContain('const PARTIAL_FULL_VALIDATION_THRESHOLD = 75;');
  });

  test('Tier 5 zoom levels are [0, 2, 4] and hash mode is PHASH_ONLY', async () => {
    const src = await read('./workers/cardRecognitionWorker.ts');
    expect(src).toContain('[0, 2, 4], // Zoom levels');
    expect(src).toContain('HashMode.PHASH_ONLY, // Use pHash for better artistic similarity');
    expect(src).toContain('hashImageData(imageData, DEFAULT_HASH_SIZE, HashMode.PHASH_ONLY)');
  });

  test('Tier 4 left/right crop hashes stay DISABLED (location-card false positives)', async () => {
    const src = await read('./workers/cardRecognitionWorker.ts');
    expect(src).toContain('DISABLED: left_hash causes false positives on location cards');
    // The left-crop hashing call must remain commented out
    expect(src).toContain('// const tier4LeftHashResult = hashLocationCardWithTiming(imageData);');
    expect(src).not.toContain('\n    const tier4LeftHashResult = hashLocationCardWithTiming(imageData);');
  });

  test('known /512 similarity quirk is preserved, not silently "fixed"', async () => {
    const src = await read('./workers/cardRecognitionWorker.ts');
    // handleEarlyExitWithMatches reports similarity against 512 bits (existing
    // inconsistency with the 256-bit hash, deliberately preserved for parity)
    expect(src).toContain('bestMatchSimilarity: 100 - (bestMatch.distance / 512) * 100');
    expect(src).toContain('const hashBitLength = 512;');
  });
});

describe('hashing constants', () => {
  test('hash size is 16 (256-bit hashes, 64 hex chars)', () => {
    expect(DEFAULT_HASH_SIZE).toBe(16);
  });

  test('near-match window, normalization size, and DCT size are unchanged', async () => {
    const src = await read('./hashing.ts');
    expect(src).toContain('const NEAR_MATCH_MAX_DISTANCE = 100;');
    expect(src).toContain('const STANDARD_SIZE = 256;');
    expect(src).toContain('const dctSize = 32;');
  });
});

describe('useCardRecognizer constants', () => {
  test('pipeline caps and cache windows are unchanged', async () => {
    const src = await read('./useCardRecognizer.ts');
    expect(src).toContain('const MAX_PIPELINE_ENTRIES = 500;');
    expect(src).toContain('export const RECOGNITION_SUCCESS_COOLDOWN_MS = 300;');
    expect(src).toContain('positionThreshold: number = 0.15');
    expect(src).toContain('sizeThreshold: number = 0.20');
    expect(src).toContain('const minPositionThreshold = 8;');
    expect(src).toContain('const minSizeThreshold = 12;');
  });
});

describe('detectorWorker constants', () => {
  test('NMS parameters and mobile caps are unchanged', async () => {
    const src = await read('./workers/detectorWorker.ts');
    expect(src).toContain('const MAX_DETECTIONS = isMobileDevice ? 4 : 8;');
    expect(src).toContain('nonMaxSuppression(boxes, scores, Math.min(maxDetections, anchorCount), nmsIou, 0.2)');
    expect(src).toContain('clamp(experiments.nmsIou, 0.3, 0.9, 0.45)');
  });

  // The confidence filter moved from a literal to the scanner profile
  // (scanner-profiles.ts). The value is still 0.60 for every ordinary
  // user: scanner-profiles.test.ts pins `scan-default.conf === 0.6`, and this
  // pins that the worker reads exactly that field and nothing else.
  test("confidence filter is the active profile's conf, resolved by the registry", async () => {
    const src = await read('./workers/detectorWorker.ts');
    expect(src).not.toContain('CONFIDENCE_THRESHOLD =');
    expect(src).toContain('clamp(experiments.minScore, 0.2, 1, activeProfile.conf)');
    expect(src).toContain('if (score < minScore) {');
    expect(DEFAULT_SCANNER_PROFILE.conf).toBe(0.6);
    // The worker's own fallback: an unknown or missing id is the default
    // profile, and experimental ids are admitted here because the allowlist,
    // not the flag, is what bounds the worker.
    expect(src).toContain(
      'let activeProfile: ScannerProfile = resolveScannerProfile(undefined, { allowExperimental: true });'
    );
    expect(src).toContain('activeProfile = resolveScannerProfile(profileId, { allowExperimental: true });');
  });

  test('the seg decode is untouched and guarded by the seg head', async () => {
    const src = await read('./workers/detectorWorker.ts');
    expect(src).toContain('segHeight = Math.max(protoHeight * 2, modelHeight);');
    expect(src).toContain('const paddingPercent = 0.1;');
    expect(src).toContain('maskBuffer = decodeMasks(');
    // `protoOutput` rather than `outputs[1]`: the seg exports disagree about
    // output order, so the proto tensor is picked by rank (see the worker).
    expect(src).toContain("if (activeProfile.head === 'seg' && includeMask && protoOutput) {");
  });

  test('the model URL only ever comes from the registry (no MODEL_NAMES, no literal /models/)', async () => {
    const src = await read('./workers/detectorWorker.ts');
    expect(src).not.toContain('MODEL_NAMES');
    expect(src).not.toContain('/models/');
    expect(src).toContain('const basePath = modelBasePath(profile);');
    expect(src).toContain('`${basePath}/model.tflite`');
    // And the default profile yields the directory its model ships in.
    expect(modelBasePath(DEFAULT_SCANNER_PROFILE)).toBe('/models/pc-ft2-last-pose-640');
  });

  test('load_model carries a profile id, not a model name', async () => {
    const src = await read('./workers/detectorWorker.ts');
    expect(src).toContain('loadModel(data.profileId);');
    expect(src).not.toContain('data.modelName');
    const types = await read('./detection-types.ts');
    expect(types).toContain('profileId?: string;');
    expect(types).not.toContain('modelName?: string;');
  });
});

// The pose decode. The TFJS
// pose artifact is `[1, 17, 8400]` -- raw anchors, the seg head's shape with
// keypoints in place of mask coefficients -- so the pose head runs the seg
// branch's transpose, xywh-to-corners and NMS unchanged and only differs in
// what it reads out of the surviving rows. (An earlier version pinned a separate
// end-to-end decode from the ONNX export's `[1, 300, 18]`; onnx2tf does not
// preserve that NMS, and the converted model is the authority.)
describe('detectorWorker pose head', () => {
  test('one transpose, one box conversion and one NMS serve both heads', async () => {
    const src = await read('./workers/detectorWorker.ts');
    expect(src.split('anchorsToCorners(anchors, anchorCount)').length - 1).toBe(1);
    expect(src.split('const selected = nonMaxSuppression(').length - 1).toBe(1);
    // The earlier sibling decode is gone: no second row reader outside the shared loop.
    expect(src).not.toContain('decodePoseDetections');
    // Neither head is switched on before the shared machinery has run.
    const nmsAt = src.indexOf('const selected = nonMaxSuppression(');
    const segGuard = src.indexOf("if (activeProfile.head === 'seg' &&");
    expect(segGuard).toBeGreaterThan(nmsAt);
    // The pose head only reads the NMS survivors' rows, and readPoseRow refuses any width but 17.
    expect(src).toContain("const poseRows = activeProfile.head === 'pose' ? selectedRows(0, channels) : null;");
    // One loop, one confidence filter, one crop, and the quad read out of the
    // same row index the bbox came from.
    expect(src.split('if (score < minScore) {').length - 1).toBe(1);
    expect(src.split('const crop = cropPaddedRegion(pixelData, width, height, bbox);').length - 1).toBe(1);
    expect(src).toContain(
      'quadFromPoseKeypoints(readPoseRow(poseRows, i, poseStride).keypoints, geometry, { x: paddedX, y: paddedY }'
    );
    expect(src).toContain('...(quad ? { quad } : {}),');
    // Both heads share one letterbox inverse.
    expect(src).toContain('letterboxToOriginal(x1, y1, geometry)');
    expect(src).toContain('letterboxToOriginal(x2, y2, geometry)');
  });

  test('every pose profile is quad-warp, and only the default is ungated', () => {
    const pose = SCANNER_PROFILES.filter((p) => p.head === 'pose');
    // A deliberate inventory, not a loose check: adding a pose profile should
    // fail this test once, so the invariants below get looked at for it.
    expect(pose.map((p) => p.id)).toEqual(['set-e-pose-640', 'set-f-pose-640', 'a10-e75-pose-640', 'pc-ft2-last-pose-640']);
    for (const profile of pose) {
      // head and rectify move together -- a pose detection carries a quad and
      // no mask, so the recognizer has nothing to contour-fit.
      expect(profile.rectify).toBe('quad-warp');
      // The experimental flag is what keeps an ordinary user off a profile still
      // being evaluated, or one kept only as a baseline. The default (pc-ft2,
      // a10-e75's fine-tune) is what everyone runs, so it is the one pose
      // profile without the flag.
      expect(Boolean(profile.experimental)).toBe(profile.id !== DEFAULT_SCANNER_PROFILE.id);
    }
    expect(DEFAULT_SCANNER_PROFILE.head).toBe('pose');
    expect(DEFAULT_SCANNER_PROFILE.rectify).toBe('quad-warp');
    expect(DEFAULT_SCANNER_PROFILE.experimental).toBeUndefined();
    // Its seg twin stays experimental: the default moved to one model, not to
    // the whole set-e/set-f generation.
    expect(SCANNER_PROFILES.find((p) => p.id === 'set-e-seg-640')?.experimental).toBe(true);
  });
});

describe('cardRecognitionWorker rectification (quad path is additive)', () => {
  test('the OpenCV mask rectification call is unchanged', async () => {
    const src = await read('./workers/cardRecognitionWorker.ts');
    const collapsed = src.replace(/\s+/g, ' ');
    expect(collapsed).toContain(
      'processCardImage( detection.imageData, detection.mask, { collectDebug: includeProcessedImage } )'
    );
  });

  test('the quad branch is guarded by detection.quad with !detection.mask, in both entry points', async () => {
    const src = await read('./workers/cardRecognitionWorker.ts');
    const collapsed = src.replace(/\s+/g, ' ');
    const branch =
      'detection.quad && !detection.mask ? warpQuadToCard(detection.imageData, detection.quad, { collectDebug: includeProcessedImage }) : processCardImage( detection.imageData, detection.mask, { collectDebug: includeProcessedImage } )';
    // process_detection and collect_debug route by the same payload rule.
    expect(collapsed.split(branch).length - 1).toBe(2);
    // Mask wins when both are present: the seg path never changes.
    expect(src).toContain('const useQuadWarp = Boolean(detection.quad) && !detection.mask;');
  });

  test('the validation guard is additive: every prior condition intact, quad the only new acceptance', async () => {
    const src = await read('./workers/cardRecognitionWorker.ts');
    expect(src).toContain(
      'const hasMask = Boolean(e.data.detection.mask && e.data.detection.mask.data && e.data.detection.mask.data.length > 0);'
    );
    expect(src).toContain(
      'const hasQuad = Array.isArray(e.data.detection.quad) && e.data.detection.quad.length === 4;'
    );
    expect(src).toContain('if (!e.data.detection.skipCleaning && !hasMask && !hasQuad) {');
    // Same failure the seg and fixed-box paths always produced.
    expect(src).toContain("reason: 'no_mask_data',");
  });

  test('warpQuadToCard is a sibling of processCardImage: same target, no refine, no mask, Mats freed in finally', async () => {
    const src = await read('./opencv-card-processing.ts');
    expect(src).toContain('export function warpQuadToCard(');
    expect(src).toContain('export { orderRectanglePoints };');
    const fn = src.slice(src.indexOf('export function warpQuadToCard('));
    expect(fn).toContain('CARD_PROCESSING_CONSTANTS.TARGET_WIDTH');
    expect(fn).toContain('CARD_PROCESSING_CONSTANTS.TARGET_HEIGHT');
    expect(fn).toContain('cv.INTER_LINEAR,');
    expect(fn).toContain('cv.BORDER_REPLICATE,');
    expect(fn).toContain('finalImage = getVerticalImageData(warpedImageData);');
    expect(fn).toContain('recognitionImage: finalImage,');
    expect(fn).not.toContain('refineWarpedCard(');
    expect(fn).not.toContain('boundaryMask');
    expect(fn).not.toContain('copyTo(');
    expect(fn).toContain('} finally {');
    expect(fn).toContain('sourceMat.delete();');
    expect(fn).toContain('transformMatrix?.delete();');
    expect(fn).toContain('resultMat?.delete();');
    // processCardImage stays mask-only (its body ends where warpQuadToCard's doc comment starts).
    const warpDocStart = src.lastIndexOf('/**', src.indexOf('export function warpQuadToCard('));
    const mask = src.slice(src.indexOf('export function processCardImage('), warpDocStart);
    expect(mask).not.toContain('quad');
    expect(mask).toContain("reason: mask && mask.data.length ? 'mask_contour_failed' : 'no_mask_data',");
  });
});

describe('useDetector constants', () => {
  test('motion gating and adaptive cadence are unchanged', async () => {
    const src = await read('./useDetector.ts');
    expect(src).toContain('const MOTION_INTENSITY_THRESHOLD = 0.0125;');
    expect(src).toContain('const DETECTION_INTERVAL_RELAX_FACTOR = 1.35;');
    expect(src).toContain('const DETECTION_INTERVAL_TIGHTEN_FACTOR = 0.85;');
    // MOTION_FORCE_INTERVAL_MS and MAX_DETECTION_INTERVAL_MS are no longer
    // literals here — they are the performance preset's, and 'fast' (the
    // default) still holds the 1000/1200 this has always pinned.
    expect(SCAN_PERFORMANCE_PRESETS.fast.idleRefreshMs).toBe(1000);
    expect(SCAN_PERFORMANCE_PRESETS.fast.maxDetectionIntervalMs).toBe(1200);
    expect(DEFAULT_SCAN_PERFORMANCE).toBe(SCAN_PERFORMANCE_PRESETS.fast);
  });

  test('scan page fresh-ID mode disables stabilization (IOU -1), else hybrid IOU 0.3', async () => {
    const src = await read('./useDetector.ts');
    expect(src).toContain('const IOU_THRESHOLD = requireFreshIds ? -1 : 0.3;');
    expect(src).toContain('const DETECTION_TIMEOUT = 3000;');
  });

  test('the worker is keyed on the profile id and the frame loop waits for isReady', async () => {
    const src = await read('./useDetector.ts');
    // Default parameter is the registry default, so a consumer that passes no
    // profile still runs today's pipeline.
    expect(src).toContain('profile: ScannerProfile = DEFAULT_SCANNER_PROFILE,');
    // A profile change recreates the worker (the worker ignores a second
    // load_model, so re-posting could never switch models).
    expect(src).toContain('}, [profileId]); // one worker per profile');
    expect(src).toContain("workerRef.current.postMessage({ command: 'load_model', profileId });");
    expect(src).not.toContain('modelName');
    // The frame loop must not send frames to a worker that has no model yet.
    expect(src).toContain('if (!isReady) return;');
  });
});

describe('worker set_card_filter contract', () => {
  test('filter rebuilds the active DB in place and dedupes no-op updates', async () => {
    const src = await read('./workers/cardRecognitionWorker.ts');
    expect(src).toContain("case 'set_card_filter':");
    expect(src).toContain('rebuildActiveHashData');
    expect(src).toContain("status: 'filter_updated'");
    // No-op dedupe: identical sets never trigger a rebuild
    expect(src).toContain('if (isUnchanged) {');
    // Tier 1 must filter cached processed-detection hashes by allowedCardIds
    expect(src).toContain('if (allowedCardIds && !allowedCardIds.has(detection.matchedCardId))');
  });
});

// Skipped where the runtime has not been vendored (`bun scripts/vendor-litert-wasm.ts`).
const VENDORED_LITERT = new URL('../assets/litert-wasm/VERSION', import.meta.url);
test.skipIf(!existsSync(VENDORED_LITERT))('the vendored LiteRT runtime is the installed version', async () => {
  const vendored = (await Bun.file(VENDORED_LITERT).text()).trim();
  const installed = (await import('@litertjs/core/package.json')).version;
  expect(vendored).toBe(installed);
});
