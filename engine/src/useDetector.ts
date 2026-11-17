import { useState, useEffect, useRef, useCallback } from 'react';
import { BoundingBox, Detection, WorkerOutMessage } from './detection-types';
import { transformOutline } from './detection-outline';
import { detectionLogger } from './detection-logger';
import { createDetectorStats, type DetectorStats } from './debug-metrics';
import { DEFAULT_SCANNER_PROFILE, type ScannerProfile } from './scanner-profiles';
import { DEFAULT_SCAN_PERFORMANCE, type ScanPacing } from './scan-performance';

interface DetectorResult {
  detections: Detection[];
  isReady: boolean;
  isProcessing: boolean;
  error: string | null;
  clearDetections: () => void;
  loadModel: () => void;
  inferenceFps: number;
  backend: string | null;
  /**
   * Snapshot of the worker-lifetime counters (debug panels). A copy of a ref,
   * so reading it never re-renders anything and costs nothing until asked:
   * the counters themselves are incremented on events the hook already
   * handles (a reply, an error, the watchdog) and are reset with the worker.
   */
  readStats: () => DetectorStats;
  resetStats: () => void;
}

// Motion detection tuning — balances sensitivity vs. spurious GPU work
const MOTION_CANVAS_WIDTH = 160; // downscaled width for motion sampling
const MOTION_INTENSITY_THRESHOLD = 0.0125; // fraction of max possible diff (0-1)
const DETECTION_INTERVAL_RELAX_FACTOR = 1.35; // how much cooldown we add when slow
const DETECTION_INTERVAL_TIGHTEN_FACTOR = 0.85; // how aggressively we speed back up
const MAX_DETECTION_DIMENSION = 1440; // downscale large frames to keep inference fast

export interface FrameTransform {
  width: number;
  height: number;
  scale: number;
  offsetX: number;
  offsetY: number;
}

// Helper function to calculate IOU (Intersection Over Union) between two bounding boxes
const calculateIOU = (box1: { x: number, y: number, width: number, height: number },
                     box2: { x: number, y: number, width: number, height: number }): number => {
  // Calculate intersection coordinates
  const xMin = Math.max(box1.x, box2.x);
  const yMin = Math.max(box1.y, box2.y);
  const xMax = Math.min(box1.x + box1.width, box2.x + box2.width);
  const yMax = Math.min(box1.y + box1.height, box2.y + box2.height);

  // Check if there is an intersection
  if (xMax < xMin || yMax < yMin) {
    return 0;
  }

  // Calculate intersection area
  const intersectionArea = (xMax - xMin) * (yMax - yMin);

  // Calculate union area
  const box1Area = box1.width * box1.height;
  const box2Area = box2.width * box2.height;
  const unionArea = box1Area + box2Area - intersectionArea;

  return intersectionArea / unionArea;
}

// Helper function to calculate center distance between two bounding boxes (normalized by average box size)
const calculateCenterDistance = (box1: { x: number, y: number, width: number, height: number },
                                 box2: { x: number, y: number, width: number, height: number }): number => {
  const center1X = box1.x + box1.width / 2;
  const center1Y = box1.y + box1.height / 2;
  const center2X = box2.x + box2.width / 2;
  const center2Y = box2.y + box2.height / 2;

  const distance = Math.sqrt(Math.pow(center2X - center1X, 2) + Math.pow(center2Y - center1Y, 2));

  // Normalize by average box size (diagonal)
  const avgDiagonal = (Math.sqrt(box1.width ** 2 + box1.height ** 2) + Math.sqrt(box2.width ** 2 + box2.height ** 2)) / 2;

  return distance / avgDiagonal;
}

export function useDetector(
  sourceRef: React.RefObject<HTMLVideoElement | HTMLCanvasElement>,
  DETECTION_PROCESS_INTERVAL: number = 1000 / 5, // Process detections at 5fps (200ms interval)
  requireFreshIds: boolean = false, // When true, uses stricter criteria for detection stability to ensure fresh recognition
  frameCropRatio: number = 1, // When < 1, crops to centered region before inference
  includeMasks: boolean = true, // Toggle segmentation mask generation in detector worker
  // Scanner profile (model + decode head + confidence). The worker is keyed on
  // profile.id: changing it tears the worker down and builds a fresh one, which
  // is the only way a different model ever loads (the worker ignores a second
  // load_model). Defaults to the registry's default profile, i.e. what every
  // caller ran before profiles existed.
  profile: ScannerProfile = DEFAULT_SCANNER_PROFILE,
  maxFps: number = 5, // Maximum FPS for detection (default 5fps)
  // How long the loop is allowed to coast (scan-performance.ts). These two
  // were module constants until the scan page gained a slow/medium/fast
  // control; the default is the 'fast' preset, i.e. the values they held.
  // The per-frame cadence itself is still DETECTION_PROCESS_INTERVAL/maxFps —
  // a caller derives all four from one preset.
  pacing: ScanPacing = DEFAULT_SCAN_PERFORMANCE
): DetectorResult {
  const profileId = profile.id;
  const MOTION_FORCE_INTERVAL_MS = pacing.idleRefreshMs; // always run at least this often
  const MAX_DETECTION_INTERVAL_MS = pacing.maxDetectionIntervalMs; // slowest adaptive cadence
  const MIN_DETECTION_INTERVAL_MS = 1000 / maxFps; // Calculate min interval from max FPS
  const MAX_DETECTION_FPS = maxFps;
  const [detections, setDetections] = useState<Detection[]>([]);
  const [isReady, setIsReady] = useState<boolean>(false);
  const [isProcessing, setIsProcessing] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [inferenceFps, setInferenceFps] = useState<number>(0);
  const [modelLoaded, setModelLoaded] = useState<boolean>(false);
  const [loadedProfileId, setLoadedProfileId] = useState<string>('');
  const [backend, setBackend] = useState<string | null>(null);
  
  const workerRef = useRef<Worker | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const scaledCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const motionCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const animationFrameRef = useRef<number | null>(null);
  const processingTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  
  // Refs for detection stabilization
  const stableDetectionsRef = useRef<Detection[]>([]);
  const lastUpdateTimeRef = useRef<number>(0);
  const updateDebounceRef = useRef<NodeJS.Timeout | null>(null);
  const lastDetectionProcessTimeRef = useRef<number>(0);
  const lastDetectionSentTimeRef = useRef<number>(0);
  const previousMotionFrameRef = useRef<Uint8Array | null>(null);
  const currentDetectionIntervalRef = useRef<number>(DETECTION_PROCESS_INTERVAL);
  const lastInferenceDurationRef = useRef<number>(0);
  const frameTransformRef = useRef<(FrameTransform & { sourceWidth: number; sourceHeight: number }) | null>(null);
  // "Slow" is measured against the cadence the caller asked for, the same
  // threshold the worker logs its own slow frames against.
  const statsRef = useRef<DetectorStats>(createDetectorStats(MIN_DETECTION_INTERVAL_MS, performance.now()));
  const readStats = useCallback((): DetectorStats => ({ ...statsRef.current }), []);
  const resetStats = useCallback(() => {
    statsRef.current = createDetectorStats(statsRef.current.slowThresholdMs, performance.now());
  }, []);
  
  // Constants for detection stabilization
  const IOU_THRESHOLD = requireFreshIds ? -1 : 0.3; // 30% overlap - very forgiving for stationary cards with bbox jitter
  const MIN_UPDATE_INTERVAL = 1000 / 5;  // Minimum time between UI updates (ms) - 5fps for smooth bounding boxes
  const DETECTION_TIMEOUT = 3000;   // Time to keep a detection alive without seeing it (ms) - 3 seconds to prevent ID churn
  
  // Create a canvas element for video processing
  useEffect(() => {
    canvasRef.current = document.createElement('canvas');
    motionCanvasRef.current = document.createElement('canvas');
    scaledCanvasRef.current = document.createElement('canvas');
    return () => {
      canvasRef.current = null;
      motionCanvasRef.current = null;
      scaledCanvasRef.current = null;
    };
  }, []);

  // Function to update stable detections based on new detections
  const updateStableDetections = useCallback((newDetections: Detection[]) => {
    const currentTime = performance.now();
    const updatedDetections: Detection[] = [];
    const matchedIndices = new Set<number>();
    
    
    // Skip stabilization entirely when requireFreshIds is true
    if (!requireFreshIds) {
      // First, try to match new detections with existing stable ones
      stableDetectionsRef.current.forEach(stableDetection => {
        // Skip if this detection has timed out
        if (stableDetection.timestamp &&
            currentTime - stableDetection.timestamp > DETECTION_TIMEOUT) {
          const age = currentTime - stableDetection.timestamp;
          detectionLogger.detectionTimeout(stableDetection.id, age);
          return;
        }

        // Find the best matching new detection using hybrid IOU + center distance approach
        let bestMatchIndex = -1;
        let bestMatchScore = 0;

        newDetections.forEach((newDetection, index) => {
          if (matchedIndices.has(index)) return; // Skip if already matched

          const iou = calculateIOU(stableDetection.bbox, newDetection.bbox);
          const centerDist = calculateCenterDistance(stableDetection.bbox, newDetection.bbox);

          // Hybrid scoring: IOU is primary, but center distance is used as fallback
          // A detection is a match if:
          // 1. IOU > threshold (boxes overlap significantly), OR
          // 2. Center distance < 0.5 (centers are close, even if boxes don't overlap much due to size changes)
          const isMatch = iou > IOU_THRESHOLD || centerDist < 0.5;

          if (isMatch) {
            // Score combines IOU (weighted 70%) and inverse center distance (weighted 30%)
            const score = (iou * 0.7) + ((1 - Math.min(centerDist, 1)) * 0.3);
            if (score > bestMatchScore) {
              bestMatchIndex = index;
              bestMatchScore = score;
            }
          }
        });

        if (bestMatchIndex >= 0) {
          // Update the stable detection with new data but keep the ID
          const newDetection = newDetections[bestMatchIndex];
          detectionLogger.detectionStabilized(stableDetection.id, bestMatchScore);
          updatedDetections.push({
            ...newDetection,
            id: stableDetection.id // Keep the stable ID
          });
          matchedIndices.add(bestMatchIndex);
        } else if (currentTime - (stableDetection.timestamp || 0) < DETECTION_TIMEOUT) {
          // Keep the detection alive if it hasn't timed out
          // Note: We keep the old bbox here, which may drift over time, but the timeout
          // of 3 seconds should prevent excessive drift accumulation
          updatedDetections.push(stableDetection);
        }
      });
    } else {
      // Clear old stable detections since we want fresh IDs for everything
      stableDetectionsRef.current = [];
    }
    
    // Add new detections that weren't matched (when requireFreshIds: true, none will be matched)
    newDetections.forEach((newDetection, index) => {
      if (!matchedIndices.has(index)) {
        detectionLogger.detectionCreated(newDetection.id, newDetection.score, newDetection.bbox);
        updatedDetections.push(newDetection);
      }
    });
    
    // Update the stable detections ref
    stableDetectionsRef.current = updatedDetections;
    
    // Debounce the UI update to prevent flickering
    if (updateDebounceRef.current) {
      clearTimeout(updateDebounceRef.current);
    }
    
    const timeSinceLastUpdate = currentTime - lastUpdateTimeRef.current;
    if (timeSinceLastUpdate >= MIN_UPDATE_INTERVAL) {
      // Update immediately if enough time has passed
      setDetections([...updatedDetections]);
      lastUpdateTimeRef.current = currentTime;
    } else {
      // Otherwise, debounce the update
      updateDebounceRef.current = setTimeout(() => {
        setDetections([...stableDetectionsRef.current]);
        lastUpdateTimeRef.current = performance.now();
        updateDebounceRef.current = null;
      }, MIN_UPDATE_INTERVAL - timeSinceLastUpdate);
    }
  }, [requireFreshIds]);

  // Function to clear all detections
  const clearDetections = useCallback(() => {
    // Log removal of all detections
    stableDetectionsRef.current.forEach(detection => {
      detectionLogger.detectionRemoved(detection.id, 'manual_clear');
    });
    
    // Clear the detections state
    setDetections([]);
    setInferenceFps(0);
    
    // Clear the stable detections ref
    stableDetectionsRef.current = [];
    
    // Reset the last update time
    lastUpdateTimeRef.current = 0;
    
    // Clear any pending update debounce
    if (updateDebounceRef.current) {
      clearTimeout(updateDebounceRef.current);
      updateDebounceRef.current = null;
    }
  }, []);

  // Function to load the model on demand
  const loadModel = useCallback(() => {
    if (!workerRef.current) return;

    // Check if we need to reload due to a profile change
    const needsReload = !modelLoaded || loadedProfileId !== profileId;
    if (!needsReload) return;

    // Reset states when switching profiles
    if (loadedProfileId !== profileId) {
      setIsReady(false);
      setModelLoaded(false);
      clearDetections();
    }

    // The worker resolves the id against the registry itself; an id it does
    // not know loads the default profile.
    workerRef.current.postMessage({ command: 'load_model', profileId });
  }, [modelLoaded, profileId, loadedProfileId, clearDetections]);

  // Create the detector worker — once per profile. The cleanup below terminates
  // the worker and resets every piece of state, so a profile change is a full
  // teardown and rebuild: the new worker's onmessage closure sees the new
  // profile, and the frame loop (gated on isReady) stays parked until the new
  // worker reports model_loaded. Re-running the WebGPU probe on each switch is
  // the accepted cost; only a privileged user ever switches.
  useEffect(() => {
    // Don't create worker if one already exists
    if (workerRef.current) return;
    
    try {
      // Create worker with TypeScript support
      workerRef.current = new Worker(
        new URL('./workers/detectorWorker.ts', import.meta.url),
        { type: 'module' }
      );

      // Set up message handler
      workerRef.current.onmessage = (e: MessageEvent<WorkerOutMessage>) => {
        const data = e.data;
        
        // Clear processing timeout on any worker message
        if (processingTimeoutRef.current) {
          clearTimeout(processingTimeoutRef.current);
          processingTimeoutRef.current = null;
        }
        
        switch (data.type) {
          case 'detections':
            // Log detection performance
            const detectionCount = data.detections.length;
            if (detectionCount > 0) {
              detectionLogger.performanceMetric('detector', 'detections_per_frame', detectionCount, 'count');
            }

            const inferenceDuration = performance.now() - data.timestamp;
            lastInferenceDurationRef.current = inferenceDuration;
            detectionLogger.performanceMetric('detector', 'inference_duration_ms', inferenceDuration, 'ms');
            // A frame sent before the current stats window belongs to the
            // previous run (see DetectorStats.since).
            if (data.timestamp >= statsRef.current.since) {
              const stats = statsRef.current;
              stats.framesReturned++;
              stats.detectionsTotal += detectionCount;
              if (detectionCount === 0) stats.emptyFrames++;
              stats.inferenceMsTotal += inferenceDuration;
              stats.lastInferenceMs = inferenceDuration;
              if (inferenceDuration > stats.slowThresholdMs) stats.slowFrames++;
              stats.consecutiveErrors = 0;
            }

            // Adapt detection cadence to device capabilities
            const previousInterval = currentDetectionIntervalRef.current;
            let nextInterval = previousInterval;
            const minInterval = Math.max(MIN_DETECTION_INTERVAL_MS, DETECTION_PROCESS_INTERVAL);
            const maxInterval = Math.max(MAX_DETECTION_INTERVAL_MS, DETECTION_PROCESS_INTERVAL);

            if (inferenceDuration > previousInterval * 0.8) {
              nextInterval = Math.min(
                maxInterval,
                Math.max(previousInterval, inferenceDuration * DETECTION_INTERVAL_RELAX_FACTOR)
              );
            } else if (inferenceDuration < previousInterval * 0.4) {
              nextInterval = Math.max(
                minInterval,
                previousInterval * DETECTION_INTERVAL_TIGHTEN_FACTOR
              );
            }

            nextInterval = Math.min(maxInterval, Math.max(minInterval, nextInterval));
            currentDetectionIntervalRef.current = nextInterval;

            const effectiveFps = 1000 / nextInterval;
            const cappedFps = Math.min(MAX_DETECTION_FPS, effectiveFps);
            if (Number.isFinite(cappedFps)) {
              setInferenceFps(Math.round(cappedFps * 10) / 10);
            }

            const frameTransform = frameTransformRef.current;
            const adjustedDetections = frameTransform
              ? data.detections.map((det) => {
                  const scale = frameTransform.scale || 1;
                  return {
                    ...det,
                    outline: det.outline
                      ? transformOutline(det.outline, 1 / scale, frameTransform.offsetX, frameTransform.offsetY)
                      : undefined,
                    bbox: {
                      x: det.bbox.x / scale + frameTransform.offsetX,
                      y: det.bbox.y / scale + frameTransform.offsetY,
                      width: det.bbox.width / scale,
                      height: det.bbox.height / scale,
                    },
                  };
                })
              : data.detections;

            // Update stable detections instead of directly updating state
            updateStableDetections(adjustedDetections);
            setIsProcessing(false);
            break;
            
          case 'status':
            // Track backend changes. 'loading_model' carries the REQUESTED
            // backend (nothing is active yet); 'model_loaded' and both fallback
            // statuses carry the backend tf actually ended up on, so this state
            // settles on the truth as soon as the model is up. The scanner's
            // debug panel and the WebGPU warning both read it.
            if (data.backend) {
              setBackend(data.backend);
            }

            if (data.status === 'model_loaded') {
              setIsReady(true);
              setModelLoaded(true);
              setLoadedProfileId(profileId); // this worker was created for exactly this profile
              // Log which backend was used
              if (data.backend) {
                console.log(`Detection model loaded successfully using ${data.backend} backend`);
              }
            } else if (data.status === 'webgpu_failed_fallback_wasm') {
              console.warn('WebGPU backend failed, falling back to WASM backend.');
            } else if (data.status === 'switched_to_wasm') {
              console.warn(`Switched to WASM backend: ${data.reason || 'unknown reason'}`);
            } else if (data.status === 'loading_model') {
              if (data.backend) {
                console.log(`Loading detection model with ${data.backend} backend...`);
              }
            }
            break;
            
          case 'error': {
            const stats = statsRef.current;
            stats.errors++;
            stats.lastError = `${data.message}: ${data.error}`;
            // The worker's own count when it sent one; otherwise ours, reset by
            // the next good reply.
            stats.consecutiveErrors = data.telemetry?.consecutiveErrors ?? stats.consecutiveErrors + 1;
            if (data.telemetry?.memoryMB !== undefined) {
              const memoryMB = Number(data.telemetry.memoryMB);
              stats.memoryMB = Number.isFinite(memoryMB) ? memoryMB : null;
            }
            if (typeof data.telemetry?.tensors === 'number') stats.tensors = data.telemetry.tensors;
            setError(stats.lastError);
            setIsProcessing(false);
            break;
          }
        }
      };
      
      workerRef.current.onerror = (err) => {
        console.error('Detector worker error:', err);
        const errorMessage = err.message || 'Unknown worker error';
        statsRef.current.errors++;
        statsRef.current.lastError = `Detector worker failed: ${errorMessage}`;
        setError(`Detector worker failed: ${errorMessage}`);
      };
      
    } catch (err) {
      setError(`Failed to create detector worker: ${err}`);
    }
    
    // Cleanup
    return () => {
      if (animationFrameRef.current) {
        cancelAnimationFrame(animationFrameRef.current);
        animationFrameRef.current = null;
      }
      
      if (processingTimeoutRef.current) {
        clearTimeout(processingTimeoutRef.current);
        processingTimeoutRef.current = null;
      }
      
      if (updateDebounceRef.current) {
        clearTimeout(updateDebounceRef.current);
        updateDebounceRef.current = null;
      }
      
      if (workerRef.current) {
        workerRef.current.postMessage({ command: 'terminate' });
        workerRef.current.terminate();
        workerRef.current = null;
      }
      
      // Reset states
      setIsReady(false);
      setModelLoaded(false);
      setLoadedProfileId('');
      setIsProcessing(false);
      setError(null);
      setInferenceFps(0);
      previousMotionFrameRef.current = null;
      lastDetectionProcessTimeRef.current = 0;
      lastDetectionSentTimeRef.current = 0;
      currentDetectionIntervalRef.current = DETECTION_PROCESS_INTERVAL;
      lastInferenceDurationRef.current = 0;
      frameTransformRef.current = null;
      statsRef.current = createDetectorStats(statsRef.current.slowThresholdMs, performance.now());
    };
  }, [profileId]); // one worker per profile; see the comment above
  
  // The pacing can change mid-session (the scan page's slow/medium/fast
  // control). currentDetectionIntervalRef is where the adaptive backoff lives,
  // so without this a switch would only take effect as the next few worker
  // replies walked the interval to the new floor — and never at all while the
  // detector sat idle.
  useEffect(() => {
    // Same value the worker teardown resets to: the cadence the caller asked
    // for, floored by maxFps. The backoff re-adapts from there.
    currentDetectionIntervalRef.current = Math.max(
      MIN_DETECTION_INTERVAL_MS,
      DETECTION_PROCESS_INTERVAL
    );
  }, [DETECTION_PROCESS_INTERVAL, MIN_DETECTION_INTERVAL_MS]);

  // Video/Canvas frame processing loop
  useEffect(() => {
    if (!workerRef.current || !canvasRef.current) return;

    // Don't start processing frames until the model is ready
    if (!isReady) return;

    const canvas = canvasRef.current;
    const motionCanvas = motionCanvasRef.current;
    const ctx = canvas.getContext('2d', { 
      willReadFrequently: true,
      alpha: false,
      desynchronized: true
    });
    const motionCtx = motionCanvas?.getContext('2d', {
      willReadFrequently: true,
      alpha: false,
      desynchronized: true
    });
    
    if (!ctx) {
      setError('Could not get canvas context');
      return;
    }
    
    if (!motionCanvas || !motionCtx) {
      setError('Could not get motion canvas context');
      return;
    }
    
    // Function to capture and process frame
    const processFrame = () => {
      // Re-read the source every frame: callers swap sourceRef.current to null
      // to disable detection (scan fixed-box / photo-upload modes) without
      // tearing the hook down. Capturing it once would keep running inference
      // on a stale element after the caller disabled the detector.
      const source = sourceRef.current;

      if (!source || !canvas || !ctx || !workerRef.current) {
        animationFrameRef.current = requestAnimationFrame(processFrame);
        return;
      }

      try {
        // Check if source is a video or canvas element
        const isVideo = source instanceof HTMLVideoElement;
        
        // For video elements, make sure it has enough data
        if (isVideo && source.readyState !== source.HAVE_ENOUGH_DATA) {
          animationFrameRef.current = requestAnimationFrame(processFrame);
          return;
        }
        
        // Throttle to the current cadence. This gate covers the MOTION SAMPLE,
        // not just inference: when nothing is moving the sample used to run on
        // every animation frame (a 160px getImageData plus a per-pixel luma
        // loop at 60Hz) because lastDetectionProcessTime was only stamped when
        // a frame was actually sent. Pointing a still camera at a table was
        // therefore never idle. It is stamped on every sample now.
        const currentTime = performance.now();
        const detectionInterval = currentDetectionIntervalRef.current;
        const timeSinceLastDetection = currentTime - lastDetectionProcessTimeRef.current;
        let pendingImageData: ImageData | null = null;
        let pendingWidth = 0;
        let pendingHeight = 0;

        if (!isProcessing && timeSinceLastDetection >= detectionInterval) {
          // Get source dimensions
          let sourceWidth, sourceHeight;
          
          if (isVideo) {
            sourceWidth = (source as HTMLVideoElement).videoWidth;
            sourceHeight = (source as HTMLVideoElement).videoHeight;
          } else {
            sourceWidth = (source as HTMLCanvasElement).width;
            sourceHeight = (source as HTMLCanvasElement).height;
          }

          if (!sourceWidth || !sourceHeight) {
            animationFrameRef.current = requestAnimationFrame(processFrame);
            return;
          }

          // Downscale frame for inexpensive motion detection
          const scale = Math.min(1, MOTION_CANVAS_WIDTH / sourceWidth);
          const motionWidth = Math.max(1, Math.round(sourceWidth * scale));
          const motionHeight = Math.max(1, Math.round(sourceHeight * scale));

          if (motionCanvas.width !== motionWidth || motionCanvas.height !== motionHeight) {
            motionCanvas.width = motionWidth;
            motionCanvas.height = motionHeight;
            previousMotionFrameRef.current = null; // reset cache if dimensions change
          }

          motionCtx.drawImage(source, 0, 0, motionWidth, motionHeight);
          const motionImageData = motionCtx.getImageData(0, 0, motionWidth, motionHeight);
          const motionPixels = motionImageData.data;
          const pixelCount = motionWidth * motionHeight;
          const previousFrame = previousMotionFrameRef.current;
          const currentLuma = new Uint8Array(pixelCount);
          let diffSum = 0;
          const hasPrevious = previousFrame && previousFrame.length === pixelCount;

          for (let i = 0, p = 0; i < motionPixels.length; i += 4, p++) {
            const r = motionPixels[i];
            const g = motionPixels[i + 1];
            const b = motionPixels[i + 2];
            const luma = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
            currentLuma[p] = luma;

            if (hasPrevious) {
              diffSum += Math.abs(luma - previousFrame![p]);
            }
          }

          previousMotionFrameRef.current = currentLuma;
          lastDetectionProcessTimeRef.current = currentTime;

          const motionIntensity = hasPrevious
            ? diffSum / (255 * pixelCount)
            : 1; // treat first frame as full motion to ensure initial detection

          const shouldForceDetection = currentTime - lastDetectionSentTimeRef.current >= MOTION_FORCE_INTERVAL_MS;
          const motionDetected = motionIntensity >= MOTION_INTENSITY_THRESHOLD;
          const shouldRunDetection = motionDetected || shouldForceDetection;

          if (shouldRunDetection) {
            let cropX = 0;
            let cropY = 0;
            let cropWidth = sourceWidth;
            let cropHeight = sourceHeight;

            if (frameCropRatio > 0 && frameCropRatio < 1) {
              cropWidth = Math.max(1, Math.round(sourceWidth * frameCropRatio));
              cropHeight = Math.max(1, Math.round(sourceHeight * frameCropRatio));
              cropX = Math.max(0, Math.floor((sourceWidth - cropWidth) / 2));
              cropY = Math.max(0, Math.floor((sourceHeight - cropHeight) / 2));
            }

            if (canvas.width !== cropWidth || canvas.height !== cropHeight) {
              canvas.width = cropWidth;
              canvas.height = cropHeight;
            }

            ctx.drawImage(
              source,
              cropX,
              cropY,
              cropWidth,
              cropHeight,
              0,
              0,
              cropWidth,
              cropHeight
            );

            let scaleFactor = 1;
            let outputCanvas = canvas;
            let outputCtx: CanvasRenderingContext2D | null = ctx;
            let scaledWidth = cropWidth;
            let scaledHeight = cropHeight;

            if (Math.max(cropWidth, cropHeight) > MAX_DETECTION_DIMENSION && scaledCanvasRef.current) {
              scaleFactor = MAX_DETECTION_DIMENSION / Math.max(cropWidth, cropHeight);
              scaledWidth = Math.max(1, Math.round(cropWidth * scaleFactor));
              scaledHeight = Math.max(1, Math.round(cropHeight * scaleFactor));

              const scaledCanvas = scaledCanvasRef.current;
              if (scaledCanvas.width !== scaledWidth || scaledCanvas.height !== scaledHeight) {
                scaledCanvas.width = scaledWidth;
                scaledCanvas.height = scaledHeight;
              }

              const scaledCtx = scaledCanvas.getContext('2d', {
                willReadFrequently: true,
                alpha: false,
                desynchronized: true,
              });

              if (scaledCtx) {
                scaledCtx.drawImage(canvas, 0, 0, cropWidth, cropHeight, 0, 0, scaledWidth, scaledHeight);
                outputCanvas = scaledCanvas;
                outputCtx = scaledCtx;
              } else {
                scaleFactor = 1; // fallback to original size if context unavailable
                scaledWidth = cropWidth;
                scaledHeight = cropHeight;
                outputCanvas = canvas;
                outputCtx = ctx;
              }
            }

            if (outputCtx) {
              pendingImageData = outputCtx.getImageData(0, 0, scaledWidth, scaledHeight);
              pendingWidth = scaledWidth;
              pendingHeight = scaledHeight;
            }

            frameTransformRef.current = {
              width: scaledWidth,
              height: scaledHeight,
              scale: scaleFactor,
              offsetX: cropX,
              offsetY: cropY,
              sourceWidth,
              sourceHeight,
            };
            lastDetectionSentTimeRef.current = currentTime;
          }
        }

        if (pendingImageData) {
          // Send to worker for processing
          setIsProcessing(true);

          // Set timeout to reset processing state if worker doesn't respond
          if (processingTimeoutRef.current) {
            clearTimeout(processingTimeoutRef.current);
          }

          const sentAt = currentTime;
          processingTimeoutRef.current = setTimeout(() => {
            if (sentAt >= statsRef.current.since) statsRef.current.timeouts++;
            setIsProcessing(false);
            processingTimeoutRef.current = null;
          }, 3000); // 3 second timeout

          try {
            workerRef.current.postMessage({
              command: 'process_frame',
              imageData: pendingImageData.data.buffer,
              width: pendingWidth,
              height: pendingHeight,
              timestamp: currentTime,
              includeMask: includeMasks,
              maxFps: maxFps
            }, [pendingImageData.data.buffer]);
            statsRef.current.framesSent++;
          } catch (err) {
            setIsProcessing(false);
            if (processingTimeoutRef.current) {
              clearTimeout(processingTimeoutRef.current);
              processingTimeoutRef.current = null;
            }
          }
        }
      } catch (err) {
        setIsProcessing(false);
        if (processingTimeoutRef.current) {
          clearTimeout(processingTimeoutRef.current);
          processingTimeoutRef.current = null;
        }
      }
      
      // Always schedule next frame, even if there's an error
      animationFrameRef.current = requestAnimationFrame(processFrame);
    };
    
    // Start processing
    animationFrameRef.current = requestAnimationFrame(processFrame);
    
    return () => {
      if (animationFrameRef.current) {
        cancelAnimationFrame(animationFrameRef.current);
        animationFrameRef.current = null;
      }

      // The watchdog armed above deliberately survives this cleanup. This
      // effect depends on isProcessing, so the setIsProcessing(true) that
      // accompanies every send re-runs it — and clearing the timer here meant
      // the 3 s timeout could never fire: a worker that stopped answering
      // left isProcessing stuck and the loop parked for good. Any worker
      // message clears it, and the worker teardown clears it.

      if (updateDebounceRef.current) {
        clearTimeout(updateDebounceRef.current);
        updateDebounceRef.current = null;
      }
    };
  }, [sourceRef, isReady, isProcessing, modelLoaded, updateStableDetections, MOTION_FORCE_INTERVAL_MS, maxFps]);
  
  return {
    detections,
    isReady,
    isProcessing,
    error,
    clearDetections,
    loadModel,
    inferenceFps,
    backend,
    readStats,
    resetStats,
  };
}

// Helper function to log image data for debugging
function logImageDataAsImage(imageData: ImageData): void {
  const canvas = document.createElement('canvas');
  canvas.width = imageData.width;
  canvas.height = imageData.height;
  
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  
  ctx.putImageData(imageData, 0, 0);
  
  // Image data can be logged for debugging if needed
}
