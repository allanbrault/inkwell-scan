import type { CompiledModel } from "@litertjs/core";
import { compileModel, isGpuFailure, runModel, webGpuAvailable, type InferenceBackend, type OutputTensor } from "../litert-runtime";
import { anchorsToCorners, decodeMasks, denormalizeAnchors, letterboxInput, nonMaxSuppression } from "../detector-tensor";
import { BoundingBox, Detection, DetectorExperiments, ModelState, WorkerInMessage, WorkerOutMessage } from "../detection-types";
import {
  clearAllModelCaches,
  loadModelIntegrityManifest,
} from "../model-cache-manager";
import { modelBasePath, resolveScannerProfile, type ScannerProfile } from "../scanner-profiles";
import { fitDetectionOutline, transformOutline } from "../detection-outline";
import {
  letterboxToOriginal,
  quadFromPoseKeypoints,
  readPoseRow,
  type LetterboxGeometry,
} from "../pose-quad";

// Global error handler for the worker
self.onerror = (message, source, lineno, colno, error) => {
  console.error('[DetectorWorker] Global error:', { message, source, lineno, colno, error });
  postMessage({
    type: 'error',
    message: 'Worker crashed',
    error: error?.message || String(message)
  } as WorkerOutMessage);
  return true; // Prevent default error handling
};

// Handle unhandled promise rejections
self.onunhandledrejection = (event) => {
  console.error('[DetectorWorker] Unhandled promise rejection:', event.reason);
  postMessage({
    type: 'error',
    message: 'Worker promise rejection',
    error: event.reason?.message || String(event.reason)
  } as WorkerOutMessage);
};

let model: ModelState | null = null;
let isModelLoading: boolean = false;
let processingFrame: boolean = false;
let currentBackend: InferenceBackend = 'wasm'; // Track current backend (default to WASM)
// The scanner profile this worker runs (scanner-profiles.ts). Always a
// registry entry: `load_model` carries an id and the worker resolves it here,
// so nothing a page posts can point it at a model outside the registry. The
// profile decides the model URL, the decode head and the confidence filter.
let activeProfile: ScannerProfile = resolveScannerProfile(undefined, { allowExperimental: true });
let frameCount: number = 0; // Track frames for periodic memory checks
let processingTimeSum: number = 0; // Track cumulative processing time
let slowFrameCount: number = 0; // Count frames that take too long
let consecutiveErrors: number = 0; // Track consecutive errors for backoff

// Device and browser detection
const isSafari = (() => {
  try {
    const ua = navigator.userAgent.toLowerCase();
    // Detect Safari (but not Chrome, which also contains "Safari" in UA)
    return /safari/.test(ua) && !/chrome/.test(ua) && !/chromium/.test(ua);
  } catch {
    return false;
  }
})();

const isIOS = (() => {
  try {
    const ua = navigator.userAgent.toLowerCase();
    return /iphone|ipad|ipod/.test(ua);
  } catch {
    return false;
  }
})();

const isMobileDevice = (() => {
  try {
    const ua = navigator.userAgent.toLowerCase();
    const isMobileUA = /iphone|ipad|ipod|android|mobile/i.test(ua);
    // Also check for touch capability and narrow screens
    const isTouchDevice = 'ontouchstart' in window || navigator.maxTouchPoints > 0;
    const isNarrowScreen = typeof window !== 'undefined' && window.innerWidth < 768;
    return isMobileUA || (isTouchDevice && isNarrowScreen);
  } catch {
    return false;
  }
})();

// Adaptive settings based on device type
// The confidence filter is `activeProfile.conf` (0.60 on the default profile,
// pinned by scanner-profiles.test.ts; it was the literal 0.60 here before).
const MAX_DETECTIONS = isMobileDevice ? 4 : 8; // Fewer detections on mobile to reduce load
// Ceiling for a caller-requested cap (ProcessFrameMessage.maxDetections):
// A whole-table scan (a video of a game in progress) holds far more than 8 cards.
const MAX_DETECTIONS_CEILING = 40;
// Note: SLOW_FRAME_THRESHOLD is now calculated dynamically based on maxFps parameter
// For 5fps: threshold = 200ms, for 10fps: threshold = 100ms, etc.
const MAX_CONSECUTIVE_ERRORS = 3; // Max errors before exponential backoff

/**
 * WebGPU where the browser has a working adapter, else WASM. Memoized: the
 * startup banner and the first load_model both ask.
 */
let bestBackendPromise: Promise<InferenceBackend> | null = null;
function getBestBackend(): Promise<InferenceBackend> {
  bestBackendPromise ??= webGpuAvailable().then((available) => (available ? 'webgpu' : 'wasm'));
  return bestBackendPromise;
}

/** The model input's size, from its `[1, 3, height, width]` shape. */
function resolveModelDimensions(shape: number[]) {
  return { width: shape[3] ?? 640, height: shape[2] ?? 640 };
}

function disposeModel(): void {
  try {
    model?.compiled.delete();
  } catch {
    // Already released with a lost GPU device.
  }
  model = null;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// Lazy load the YOLO model only when requested
async function loadYOLOModel(backend: InferenceBackend | undefined, profile: ScannerProfile): Promise<ModelState> {
  // Determine best backend if not specified
  const targetBackend = backend || await getBestBackend();

  // Inform the main thread that model loading has started
  postMessage({ type: 'status', status: 'loading_model', backend: targetBackend } as WorkerOutMessage);

  try {
    // Ensure the backend is set
    currentBackend = targetBackend;

    console.log(`[Model] Loading profile '${profile.id}' (${profile.modelName}) with ${targetBackend} backend...`);

    // The only place a model URL is built: a registry profile's base path.
    const basePath = modelBasePath(profile);

    // Load integrity manifest for validation (optional, but recommended)
    const integrityManifest = await loadModelIntegrityManifest(basePath);
    if (integrityManifest) {
      console.log(`[Model] Loaded integrity manifest (total size: ${(integrityManifest.totalSize / 1024 / 1024).toFixed(2)} MB)`);
    }

    // iOS Safari has issues with loading large binary shards - implement aggressive retry logic
    const maxRetries = isIOS ? 5 : 2; // More retries for iOS
    let compiled: CompiledModel | null = null;
    let lastError: Error | null = null;
    let cacheCleared = false;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        console.log(`[Model] Load attempt ${attempt}/${maxRetries}...`);

        // Exponential backoff between retries: 1s, 2s, 4s, 8s
        if (attempt > 1) {
          const backoffMs = Math.min(1000 * Math.pow(2, attempt - 2), 8000);
          console.log(`[Model] Waiting ${backoffMs}ms before retry...`);
          await new Promise(resolve => setTimeout(resolve, backoffMs));
        }

        // Strategy changes based on attempt number:
        // Attempt 1: Normal load
        // Attempt 2: Cache-busting query param
        // Attempt 3: Clear Cache API + cache-busting
        // Attempt 4+: Force reload with cache-busting

        let modelUrl = `${basePath}/model.tflite`;
        let cacheMode: RequestCache = 'default';

        if (attempt === 1) {
          // First attempt: try normal load
          cacheMode = 'default';
        } else if (attempt === 2) {
          // Second attempt: cache-busting query param
          modelUrl += `?v=${Date.now()}`;
          cacheMode = 'reload';
          console.log(`[Model] Using cache-busting URL: ${modelUrl}`);
        } else if (attempt === 3 && !cacheCleared) {
          // Third attempt: clear Cache API and try again
          console.log(`[Model] Clearing browser cache for model files...`);
          try {
            await clearAllModelCaches(basePath);
            cacheCleared = true;
            postMessage({
              type: 'status',
              status: 'ios_cache_corruption_detected',
              backend: targetBackend,
              message: 'Cleared corrupted cache entries, retrying...'
            } as WorkerOutMessage);
          } catch (clearError) {
            console.warn(`[Model] Cache clearing failed:`, clearError);
          }
          modelUrl += `?v=${Date.now()}`;
          cacheMode = 'reload';
        } else {
          // Final attempts: force reload with unique cache-buster
          modelUrl += `?v=${Date.now()}&attempt=${attempt}`;
          cacheMode = 'reload';
        }

        const response = await fetch(modelUrl, { cache: cacheMode, credentials: 'same-origin' });
        if (!response.ok) throw new Error(`Model download failed (${response.status} ${modelUrl})`);
        const bytes = new Uint8Array(await response.arrayBuffer());

        // A half-cached file would otherwise fail inside the compiler, or worse, not fail.
        const expected = integrityManifest?.files['model.tflite'];
        if (expected?.sha256 && (await sha256Hex(bytes)) !== expected.sha256) {
          postMessage({
            type: 'status',
            status: 'ios_cache_corruption_detected',
            backend: targetBackend,
            message: 'Model file corrupted in cache, reloading...',
          } as WorkerOutMessage);
          throw new Error(`Model file failed its integrity check (${bytes.length} bytes)`);
        }

        compiled = await compileModel(bytes, targetBackend);

        // Successfully loaded
        console.log(`[Model] Successfully loaded on attempt ${attempt}`);
        break;
      } catch (error) {
        lastError = error as Error;
        console.warn(`[Model] Load attempt ${attempt} failed:`, error);

        if (attempt === maxRetries) {
          throw lastError;
        }
      }
    }

    if (!compiled) {
      throw lastError || new Error('Failed to load model after retries');
    }

    // Shader compilation and weight upload are a one-off, not the first frame's cost.
    const inputShape = Array.from(compiled.getInputDetails()[0]!.shape);
    const pixelCount = inputShape.reduce((product, dimension) => product * dimension, 1);
    const warmup = await runModel(compiled, new Float32Array(pixelCount), inputShape);

    const model: ModelState = { compiled, inputShape, outputShape: warmup.map((output) => output.shape) };

    // The profile's imgsz is descriptive; the input size actually used comes
    // from the model (resolveModelDimensions in processFrame). A mismatch is
    // a registry typo or a swapped export, and worth a warning.
    const loadedDims = resolveModelDimensions(model.inputShape);
    if (loadedDims.width !== profile.imgsz || loadedDims.height !== profile.imgsz) {
      console.warn(
        `[Model] Profile '${profile.id}' documents imgsz ${profile.imgsz} but the loaded model input is ` +
        `${loadedDims.width}x${loadedDims.height}; the loaded shape is what will be used.`
      );
    }

    // Inform the main thread that model loading is complete.
    postMessage({
      type: 'status',
      status: 'model_loaded',
      backend: targetBackend,
    } as WorkerOutMessage);

    return model;
  } catch (error) {
    console.error(`[Model] Error loading with ${targetBackend} backend:`, error);

    // Fallback chain: WebGPU → WASM
    if (targetBackend === 'webgpu') {
      console.log('[Model] WebGPU failed, attempting WASM fallback...');
      postMessage({
        type: 'status',
        status: 'webgpu_failed_fallback_wasm',
        backend: 'wasm'
      } as WorkerOutMessage);

      try {
        return await loadYOLOModel('wasm', profile);
      } catch (wasmError) {
        console.error('[Model] WASM fallback also failed:', wasmError);
        postMessage({
          type: 'error',
          message: 'Failed to load model on WebGPU and WASM backends. Please check your browser compatibility.',
          error: `WebGPU: ${(error as Error).message}, WASM: ${(wasmError as Error).message}`
        } as WorkerOutMessage);
        throw wasmError;
      }
    } else if (targetBackend === 'wasm') {
      // WASM is the final fallback - if it fails, we have no other options
      console.error('[Model] WASM backend failed - no further fallbacks available');
      postMessage({
        type: 'error',
        message: 'Failed to load model on WASM backend. Please try refreshing the page or using a different browser.',
        error: `WASM: ${(error as Error).message}`
      } as WorkerOutMessage);
      throw error;
    } else {
      postMessage({
        type: 'error',
        message: `Failed to load model on ${targetBackend} backend`,
        error: (error as Error).message
      } as WorkerOutMessage);
      throw error;
    }
  }
}

// Initialize model
async function loadModel(profileId: unknown): Promise<void> {
  // One model per worker lifetime: a second load_model is ignored, which is
  // why useDetector recreates the worker when the profile changes instead of
  // re-posting. activeProfile therefore always describes the loaded model.
  if (model || isModelLoading) return;

  isModelLoading = true;
  // Resolve by id, in the worker, against the registry. Unknown ids fall back
  // to the default profile; experimental ones are allowed here because the
  // main thread already applied the opt-in gate and the allowlist is what
  // actually bounds what can be fetched.
  activeProfile = resolveScannerProfile(profileId, { allowExperimental: true });

  try {
    // Use best backend for platform (auto-selects WASM for Safari/iOS)
    model = await loadYOLOModel(undefined, activeProfile);

    console.log(`[Model] Initialized successfully with ${currentBackend} backend`);

  } catch (error) {
    console.error('[Model] Loading failed:', error);
  }

  isModelLoading = false;
}

function mapBoxToOriginal(
  box: [number, number, number, number],
  scaleX: number,
  scaleY: number,
  padLeft: number,
  padTop: number,
  originalWidth: number,
  originalHeight: number
): BoundingBox | null {
  const [y1, x1, y2, x2] = box;

  // One letterbox inverse for boxes and (on the pose head) keypoints.
  const geometry: LetterboxGeometry = { scaleX, scaleY, padLeft, padTop };
  const { x: x1Original, y: y1Original } = letterboxToOriginal(x1, y1, geometry);
  const { x: x2Original, y: y2Original } = letterboxToOriginal(x2, y2, geometry);

  if (!Number.isFinite(x1Original) || !Number.isFinite(x2Original) ||
      !Number.isFinite(y1Original) || !Number.isFinite(y2Original)) {
    return null;
  }

  const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);

  const clampedX1 = clamp(x1Original, 0, originalWidth);
  const clampedY1 = clamp(y1Original, 0, originalHeight);
  const clampedX2 = clamp(x2Original, 0, originalWidth);
  const clampedY2 = clamp(y2Original, 0, originalHeight);

  const width = clampedX2 - clampedX1;
  const height = clampedY2 - clampedY1;

  if (width < 1 || height < 1) {
    return null;
  }

  const x = Math.max(0, Math.min(Math.round(clampedX1), originalWidth - 1));
  const y = Math.max(0, Math.min(Math.round(clampedY1), originalHeight - 1));
  const adjustedWidth = Math.max(1, Math.min(Math.round(width), originalWidth - x));
  const adjustedHeight = Math.max(1, Math.min(Math.round(height), originalHeight - y));

  return {
    x,
    y,
    width: adjustedWidth,
    height: adjustedHeight,
  };
}

interface PaddedCrop {
  x: number;
  y: number;
  width: number;
  height: number;
  // Explicitly ArrayBuffer-backed: `ImageData`'s constructor rejects a
  // SharedArrayBuffer-typed array, and a bare Uint8ClampedArray widens to one.
  data: Uint8ClampedArray<ArrayBuffer>;
}

/**
 * Cut the 10%-padded crop around a bbox out of the frame. Shared by both
 * heads: the mask path resamples its mask into exactly this rectangle, and
 * the pose path expresses its quad relative to its top-left corner.
 */
function cropPaddedRegion(
  pixelData: Uint8ClampedArray,
  frameWidth: number,
  frameHeight: number,
  bbox: BoundingBox
): PaddedCrop | null {
  const paddingPercent = 0.1;
  const paddingX = Math.floor(bbox.width * paddingPercent);
  const paddingY = Math.floor(bbox.height * paddingPercent);

  const paddedX = Math.max(0, bbox.x - paddingX);
  const paddedY = Math.max(0, bbox.y - paddingY);
  const paddedWidth = Math.min(bbox.width + paddingX * 2, frameWidth - paddedX);
  const paddedHeight = Math.min(bbox.height + paddingY * 2, frameHeight - paddedY);

  if (paddedWidth <= 0 || paddedHeight <= 0) {
    return null;
  }

  // Use efficient TypedArray operations for pixel extraction
  const croppedData = new Uint8ClampedArray(paddedWidth * paddedHeight * 4);
  const cropStride = paddedWidth * 4;
  const sourceStride = frameWidth * 4;

  // Batch copy entire rows for better performance
  for (let row = 0; row < paddedHeight; row++) {
    const sourceStart = (paddedY + row) * sourceStride + paddedX * 4;
    const targetStart = row * cropStride;
    croppedData.set(pixelData.subarray(sourceStart, sourceStart + cropStride), targetStart);
  }

  return { x: paddedX, y: paddedY, width: paddedWidth, height: paddedHeight, data: croppedData };
}

// Process a video frame
async function processFrame(
  imageData: ArrayBuffer,
  width: number,
  height: number,
  timestamp: number,
  includeMask: boolean = false,
  maxFps: number = 10, // Default to 10fps if not provided
  maxDetections: number = MAX_DETECTIONS,
  experiments: DetectorExperiments = {}
): Promise<void> {
  const frameStartTime = Date.now();
  const clamp = (value: number | undefined, min: number, max: number, fallback: number) =>
    typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
  const minScore = clamp(experiments.minScore, 0.2, 1, activeProfile.conf);
  const nmsIou = clamp(experiments.nmsIou, 0.3, 0.9, 0.45);

  if (!model) {
    postMessage({
      type: 'error',
      message: 'Model not loaded',
      error: 'Please load the model before processing frames',
    } as WorkerOutMessage);
    return;
  }

  if (processingFrame) {
    postMessage({
      type: 'detections',
      detections: [],
      timestamp,
    } as WorkerOutMessage);
    return;
  }

  processingFrame = true;
  frameCount++;

  try {
    const pixelData = new Uint8ClampedArray(imageData);
    const { width: modelWidth, height: modelHeight } = resolveModelDimensions(model.inputShape);
    const { data: input, scaleX, scaleY, padLeft, padTop } = letterboxInput(pixelData, width, height, modelWidth, modelHeight);

    let outputs: OutputTensor[];
    try {
      outputs = await runModel(model.compiled, input, model.inputShape);
    } catch (executionError) {
      if (currentBackend !== 'webgpu' || !isGpuFailure(executionError)) throw executionError;
      console.error('[WEBGPU] Execution error detected, reloading on WASM:', executionError);
      disposeModel();
      postMessage({
        type: 'status',
        status: 'switched_to_wasm',
        backend: 'wasm',
        reason: 'WebGPU error during inference',
      } as WorkerOutMessage);
      model = await loadYOLOModel('wasm', activeProfile);
      outputs = await runModel(model.compiled, input, model.inputShape);
    }

    // Output order is not part of the export, so pick by rank: anchors are
    // `[1, C, 8400]`, a seg head's protos `[1, 32, 160, 160]`.
    const anchorOutput = outputs.find((output) => output.shape.length === 3) ?? outputs[0]!;
    const protoOutput = outputs.find((output) => output.shape.length === 4) ?? null;

    const detections: Detection[] = [];

    // Both heads emit `[1, C, 8400]` channels-first anchors -- C = 37 for seg
    // (xywh box, score, 32 mask coefficients) and 17 for pose (xywh box,
    // score, 4 keypoints x (x, y, conf)) -- so one conversion and one NMS
    // serve both. The heads part only in what they read out of the surviving
    // rows: mask protos for seg, keypoints for pose (pose-quad.ts).
    const channels = anchorOutput.shape[1]!;
    const anchorCount = anchorOutput.shape[2]!;
    const anchors = anchorOutput.data;
    denormalizeAnchors(anchors, channels, anchorCount, activeProfile.head, modelWidth, modelHeight);

    const boxes = anchorsToCorners(anchors, anchorCount);
    const scores = anchors.subarray(4 * anchorCount, 5 * anchorCount);
    const selected = nonMaxSuppression(boxes, scores, Math.min(maxDetections, anchorCount), nmsIou, 0.2);

    if (selected.length > 0) {
      const detectionCount = selected.length;
      const detectionBuffer = new Float32Array(detectionCount * 6);
      selected.forEach((anchor, index) => {
        detectionBuffer.set(boxes.subarray(anchor * 4, anchor * 4 + 4), index * 6);
        detectionBuffer[index * 6 + 4] = scores[anchor]!;
      });

      // A row of `[C]` values for each selected anchor.
      const selectedRows = (firstChannel: number, stride: number) => {
        const rows = new Float32Array(detectionCount * stride);
        selected.forEach((anchor, index) => {
          for (let channel = 0; channel < stride; channel += 1) {
            rows[index * stride + channel] = anchors[(firstChannel + channel) * anchorCount + anchor]!;
          }
        });
        return rows;
      };

      let maskBuffer: Float32Array | null = null;
      let segWidth = 0;
      let segHeight = 0;

      // Only a seg head has mask protos to decode; a pose head emits a quad.
      if (activeProfile.head === 'seg' && includeMask && protoOutput) {
        const [, maskChannels, protoHeight, protoWidth] = protoOutput.shape as [number, number, number, number];
        segHeight = Math.max(protoHeight * 2, modelHeight);
        segWidth = Math.max(protoWidth * 2, modelWidth);
        maskBuffer = decodeMasks(
          selectedRows(5, maskChannels),
          detectionCount,
          protoOutput.data,
          maskChannels,
          protoHeight,
          protoWidth,
          segHeight,
          segWidth,
        );
      }

      // Pose head: the NMS survivors' whole rows (box, score, four keypoints).
      // readPoseRow refuses any other row width, so a seg model behind a pose
      // profile fails loudly here.
      const poseStride = activeProfile.head === 'pose' ? channels : 0;
      const poseRows = activeProfile.head === 'pose' ? selectedRows(0, channels) : null;

      // The letterbox that produced the model input: the keypoint inverse is
      // the same one mapBoxToOriginal applies to every box edge.
      const geometry: LetterboxGeometry = { scaleX, scaleY, padLeft, padTop };

      const maskScaleX = segWidth > 0 ? segWidth / modelWidth : 0;
      const maskScaleY = segHeight > 0 ? segHeight / modelHeight : 0;

      for (let i = 0; i < detectionCount; i++) {
        const offset = i * 6;
        const y1 = detectionBuffer[offset];
        const x1 = detectionBuffer[offset + 1];
        const y2 = detectionBuffer[offset + 2];
        const x2 = detectionBuffer[offset + 3];
        const score = detectionBuffer[offset + 4];

        if (score < minScore) {
          continue;
        }

        const bbox = mapBoxToOriginal([y1, x1, y2, x2], scaleX, scaleY, padLeft, padTop, width, height);
        if (!bbox) {
          continue;
        }

        const crop = cropPaddedRegion(pixelData, width, height, bbox);
        if (!crop) {
          continue;
        }
        const { x: paddedX, y: paddedY, width: paddedWidth, height: paddedHeight, data: croppedData } = crop;

        let maskPayload: Detection['mask'];
        if (maskBuffer && segWidth > 0 && segHeight > 0) {
          const maskData = new Float32Array(paddedWidth * paddedHeight);
          let destIndex = 0;
          for (let row = 0; row < paddedHeight; row++) {
            const modelY = (paddedY + row) * scaleY + padTop;
            const sampleY = Math.min(segHeight - 1, Math.max(0, modelY * maskScaleY));
            const y0 = Math.floor(sampleY);
            const y1 = Math.min(segHeight - 1, y0 + 1);
            const yLerp = sampleY - y0;

            for (let col = 0; col < paddedWidth; col++) {
              const modelX = (paddedX + col) * scaleX + padLeft;
              const sampleX = Math.min(segWidth - 1, Math.max(0, modelX * maskScaleX));
              const x0 = Math.floor(sampleX);
              const x1 = Math.min(segWidth - 1, x0 + 1);
              const xLerp = sampleX - x0;

              const baseIndex = i * segWidth * segHeight;
              const topLeft = maskBuffer[baseIndex + y0 * segWidth + x0];
              const topRight = maskBuffer[baseIndex + y0 * segWidth + x1];
              const bottomLeft = maskBuffer[baseIndex + y1 * segWidth + x0];
              const bottomRight = maskBuffer[baseIndex + y1 * segWidth + x1];

              const top = topLeft + (topRight - topLeft) * xLerp;
              const bottom = bottomLeft + (bottomRight - bottomLeft) * xLerp;
              const value = top + (bottom - top) * yLerp;

              maskData[destIndex++] = value;
            }
          }

          maskPayload = {
            data: maskData,
            width: paddedWidth,
            height: paddedHeight,
          };
        }

        // Pose head: this row's four corners in crop coordinates and canonical
        // order, or null when a corner was under the visibility cut (one
        // hidden corner is inferred instead with `inferHiddenCorner`). The
        // detection is still emitted, and the recognizer fails it as
        // unrectifiable rather than warping from a corner the model never saw.
        const quad = poseRows
          ? quadFromPoseKeypoints(readPoseRow(poseRows, i, poseStride).keypoints, geometry, { x: paddedX, y: paddedY }, activeProfile.cornerMinConfidence, experiments.inferHiddenCorner === true)
          : null;

        const cropOutline = fitDetectionOutline(maskPayload, quad ?? undefined);

        detections.push({
          id: `card_${timestamp}_${i}`,
          bbox,
          ...(cropOutline ? { outline: transformOutline(cropOutline, 1, paddedX, paddedY) } : {}),
          score,
          mask: maskPayload,
          ...(quad ? { quad } : {}),
          imageData: new ImageData(croppedData, paddedWidth, paddedHeight),
          timestamp,
        });
      }
    }

    // Successful processing - reset error counter
    consecutiveErrors = 0;

    // Track performance
    const processingTime = Date.now() - frameStartTime;
    processingTimeSum += processingTime;

    // Calculate dynamic threshold based on configured FPS
    // If running at 5fps, allow up to 200ms per frame; at 10fps allow 100ms, etc.
    const slowFrameThreshold = 1000 / maxFps;
    if (processingTime > slowFrameThreshold) {
      slowFrameCount++;
      // debug, not warn: a slow frame is a measurement, not a fault, and a
      // warning lands on chrome://extensions as an error for a browser
      // extension, whose WASM fallback is slow by design.
      console.debug(`[Performance] Slow frame: ${processingTime}ms (threshold: ${slowFrameThreshold}ms for ${maxFps}fps)`);
    }

    postMessage({
      type: 'detections',
      detections,
      timestamp,
    } as WorkerOutMessage);
  } catch (error) {
    consecutiveErrors++;
    console.error(`Error during model inference (consecutive: ${consecutiveErrors}):`, error);

    postMessage({
      type: 'error',
      message: 'Error during model inference',
      error: (error as Error).message,
      telemetry: { consecutiveErrors, backend: currentBackend, isMobile: isMobileDevice },
    } as WorkerOutMessage);

    // Implement exponential backoff if too many consecutive errors
    if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
      const backoffTime = Math.min(1000 * Math.pow(2, consecutiveErrors - MAX_CONSECUTIVE_ERRORS), 5000);
      console.warn(`[Backoff] Too many consecutive errors, waiting ${backoffTime}ms before processing next frame`);
      await new Promise(resolve => setTimeout(resolve, backoffTime));
    }
  } finally {
    processingFrame = false;

    // Track total processing time including cleanup
    const totalFrameTime = Date.now() - frameStartTime;
    const slowFrameThreshold = 1000 / maxFps;
    if (totalFrameTime > slowFrameThreshold * 1.5) {
      console.debug(`[Performance] Very slow frame (total): ${totalFrameTime}ms (threshold: ${slowFrameThreshold * 1.5}ms for ${maxFps}fps)`);
    }
  }
}
// Log startup configuration
(async () => {
  try {
    const preferredBackend = await getBestBackend();
    console.log('[DetectorWorker] Initialized', {
      deviceType: isMobileDevice ? 'mobile' : 'desktop',
      isSafari,
      isIOS,
      preferredBackend,
      maxDetections: MAX_DETECTIONS,
    });
  } catch (initError) {
    console.error('[DetectorWorker] Initialization error:', initError);
    postMessage({
      type: 'error',
      message: 'Worker initialization failed',
      error: (initError as Error).message
    } as WorkerOutMessage);
  }
})();

// Handle messages from main thread
onmessage = (e: MessageEvent<WorkerInMessage>) => {
  try {
    const data = e.data;

    switch (data.command) {
      case 'load_model':
        loadModel(data.profileId);
        break;

      case 'process_frame':
        processFrame(
          data.imageData,
          data.width,
          data.height,
          data.timestamp,
          Boolean(data.includeMask),
          data.maxFps || 10, // Default to 10fps if not provided
          typeof data.maxDetections === 'number' && data.maxDetections > 0
            ? Math.min(Math.floor(data.maxDetections), MAX_DETECTIONS_CEILING)
            : MAX_DETECTIONS,
          data.experiments
        );
        break;

      case 'terminate':
        // Clean up resources
        disposeModel();

        // Model terminated
        break;
    }
  } catch (messageError) {
    console.error('[DetectorWorker] Message handling error:', messageError);
    postMessage({
      type: 'error',
      message: 'Worker message handling failed',
      error: (messageError as Error).message
    } as WorkerOutMessage);
  }
};
