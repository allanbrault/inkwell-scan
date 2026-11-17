/// <reference types="vite/client" />
/**
 * Hand models for "Assign on point". Several on purpose: none of them has been
 * measured on our footage (a top-down table, hands entering from the side,
 * cards under the finger), so a host offers each one and the
 * comparison happens live.
 *
 * Every backend returns the same thing — 21 MediaPipe-ordered landmarks in
 * frame pixels — so the pose check and the pointing logic in pointing.ts never
 * know which model ran. All of them load lazily (dynamic import), so a room
 * that never turns pointing on downloads none of this.
 *
 * They run on the main thread. The card detector already owns a worker and the
 * GPU there; at the ~12 fps the pointer asks for, a hand model is a few ms a
 * frame, and MediaPipe's GPU delegate wants a DOM-side GL context anyway.
 */
import type { TrackedHand } from './pointing';

export type PointerModelId =
  | 'mp-hand-gpu'
  | 'mp-hand-cpu'
  | 'mp-gesture'
  | 'tfjs-hands-full'
  | 'tfjs-hands-lite';

export interface PointerModel {
  id: PointerModelId;
  label: string;
  description: string;
}

export const POINTER_MODELS: readonly PointerModel[] = [
  {
    id: 'mp-hand-gpu',
    label: 'MediaPipe Hand Landmarker (GPU)',
    description: "Google's current hand model (palm detector + 21 landmarks). The reference choice.",
  },
  {
    id: 'mp-hand-cpu',
    label: 'MediaPipe Hand Landmarker (CPU)',
    description: 'The same model on WASM/XNNPACK, for machines where the GPU delegate fails or competes with the card detector.',
  },
  {
    id: 'mp-gesture',
    label: 'MediaPipe Gesture Recognizer',
    description: 'Hand Landmarker plus a trained gesture classifier; its "Pointing_Up" and "Open_Palm" classes replace the pose heuristics.',
  },
  {
    id: 'tfjs-hands-full',
    label: 'TF.js MediaPipeHands (full)',
    description: 'The older MediaPipe Hands graph ported to TensorFlow.js (WebGL). Independent runtime, useful as a cross-check.',
  },
  {
    id: 'tfjs-hands-lite',
    label: 'TF.js MediaPipeHands (lite)',
    description: 'Lighter, faster, less precise variant of the TF.js port.',
  },
];

export const DEFAULT_POINTER_MODEL: PointerModelId = 'mp-hand-gpu';

export function resolvePointerModel(id: string | null | undefined): PointerModelId {
  return POINTER_MODELS.some((model) => model.id === id) ? (id as PointerModelId) : DEFAULT_POINTER_MODEL;
}

export interface PointerBackend {
  detect(video: HTMLVideoElement, now: number): Promise<TrackedHand[]> | TrackedHand[];
  close(): void;
}

// Self-hosted (a host copies assets/mediapipe and the installed package's
// WASM to /mediapipe), so loader and JS bundle always match, and a stalled CDN
// can no longer leave the hand model loading forever.
const MEDIAPIPE_WASM = '/mediapipe/wasm';
const HAND_LANDMARKER_MODEL = '/mediapipe/models/hand_landmarker.task';
const GESTURE_RECOGNIZER_MODEL = '/mediapipe/models/gesture_recognizer.task';
// tfhub.dev is gone; Kaggle hosts the same graphs (CORS-enabled, redirects to GCS).
const TFJS_HANDS_URL = (part: 'detector' | 'landmark', type: 'full' | 'lite') =>
  `https://www.kaggle.com/models/mediapipe/handpose-3d/tfJs/${part}-${type}/1/model.json?tfjs-format=file`;

const HAND_OPTIONS = {
  numHands: 2,
  minHandDetectionConfidence: 0.5,
  minHandPresenceConfidence: 0.5,
  minTrackingConfidence: 0.5,
};

type NormalizedPoint = { x: number; y: number };
const toFrame = (points: NormalizedPoint[], video: HTMLVideoElement) =>
  points.map((point) => ({ x: point.x * video.videoWidth, y: point.y * video.videoHeight }));

async function createMediaPipe(id: 'mp-hand-gpu' | 'mp-hand-cpu' | 'mp-gesture'): Promise<PointerBackend> {
  const vision = await import('@mediapipe/tasks-vision');
  const fileset = await vision.FilesetResolver.forVisionTasks(MEDIAPIPE_WASM);
  const delegate = id === 'mp-hand-cpu' ? 'CPU' : 'GPU';
  // MediaPipe rejects a timestamp that does not increase, which a shared
  // performance.now() can produce across a model switch; keep our own.
  let lastTimestamp = 0;
  const stamp = (now: number) => (lastTimestamp = Math.max(now, lastTimestamp + 1));

  if (id === 'mp-gesture') {
    const recognizer = await vision.GestureRecognizer.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: GESTURE_RECOGNIZER_MODEL, delegate },
      runningMode: 'VIDEO',
      ...HAND_OPTIONS,
    });
    return {
      detect(video, now) {
        const result = recognizer.recognizeForVideo(video, stamp(now));
        return result.landmarks.map((landmarks, index) => {
          const top = result.gestures[index]?.[0];
          return {
            landmarks: toFrame(landmarks, video),
            score: result.handedness[index]?.[0]?.score ?? 1,
            gesture: top ? { name: top.categoryName, score: top.score } : { name: 'None', score: 0 },
          };
        });
      },
      close: () => recognizer.close(),
    };
  }

  const landmarker = await vision.HandLandmarker.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: HAND_LANDMARKER_MODEL, delegate },
    runningMode: 'VIDEO',
    ...HAND_OPTIONS,
  });
  return {
    detect(video, now) {
      const result = landmarker.detectForVideo(video, stamp(now));
      return result.landmarks.map((landmarks, index) => ({
        landmarks: toFrame(landmarks, video),
        score: result.handedness[index]?.[0]?.score ?? 1,
      }));
    },
    close: () => landmarker.close(),
  };
}

/** Longest side the TF.js port is fed; it resizes to 192/224 internally anyway. */
const TFJS_INPUT_MAX = 960;

async function createTfjsHands(type: 'full' | 'lite'): Promise<PointerBackend> {
  const tf = await import('@tensorflow/tfjs-core');
  await import('@tensorflow/tfjs-backend-webgl');
  const handPose = await import('@tensorflow-models/hand-pose-detection');
  if (tf.getBackend() !== 'webgl') {
    await tf.setBackend('webgl');
    await tf.ready();
  }
  const detector = await handPose.createDetector(handPose.SupportedModels.MediaPipeHands, {
    runtime: 'tfjs',
    modelType: type,
    maxHands: 2,
    detectorModelUrl: TFJS_HANDS_URL('detector', type),
    landmarkModelUrl: TFJS_HANDS_URL('landmark', type),
  });
  // The port sizes a <video> by its width/height attributes, not the stream's
  // resolution, so it is handed a canvas of known size instead.
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  return {
    async detect(video) {
      if (!context || !video.videoWidth) return [];
      const scale = Math.min(1, TFJS_INPUT_MAX / Math.max(video.videoWidth, video.videoHeight));
      canvas.width = Math.round(video.videoWidth * scale);
      canvas.height = Math.round(video.videoHeight * scale);
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      const hands = await detector.estimateHands(canvas, { staticImageMode: false });
      return hands.map((hand) => ({
        landmarks: hand.keypoints.map((point) => ({ x: point.x / scale, y: point.y / scale })),
        score: hand.score,
      }));
    },
    close: () => detector.dispose(),
  };
}

export function createPointerBackend(id: PointerModelId): Promise<PointerBackend> {
  // Compiled to `if (true)` in the server build, so the model imports below are
  // dropped from it: the Docker image prunes @tensorflow from prod deps and
  // fails the build on any server bundle that still names it.
  if (import.meta.env.SSR) return Promise.reject(new Error('Hand models run in the browser only'));
  switch (id) {
    case 'tfjs-hands-full':
      return createTfjsHands('full');
    case 'tfjs-hands-lite':
      return createTfjsHands('lite');
    default:
      return createMediaPipe(id);
  }
}
