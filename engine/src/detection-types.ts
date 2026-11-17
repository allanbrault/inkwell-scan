import type { CardApiResponse } from "@inkwell/card-data/types";
import type { CompiledModel } from "@litertjs/core";

export type BoxCoordinates = [{x: number, y: number}, {x: number, y: number}, {x: number, y: number}, {x: number, y: number}];

export interface DetectionResult {
    boxCoordinates: BoxCoordinates;
    confidence: number;
    preciseImageData: ImageData;
    firstDetect: boolean;
    bestCardMatches: MatchResult[];
}

export interface CardHashEntry {
  path: string;
  hash: string;
  top_hash: string;
  left_hash: string;
}

export interface HashList {
  [hash: string]: string[];
}

export interface CardHashDatabase {
  cards: CardHashEntry[];
  full_hashes: HashList;
  top_hashes: HashList;
  left_hashes: HashList;
}

export interface MatchResult {
  cardId: string;
  distance: number;
  similarity: number; // 0-100% match
  matchedHashValue?: string; // The database hash that matched
  matchedHashType?: string; // Type: hash, hash_flipped, hash_zoom2, hash_zoom2_flipped, hash_zoom4, hash_zoom4_flipped, top_hash, left_hash
  queryHash?: string; // The query hash (from detected image) that matched
}

export interface CardRecognitionSectionProps {
  translations: {
    cardRecognition?: {
      title?: string;
      captureScreen?: string;
      stopCapture?: string;
      detectObjects?: string;
    };
    modals?: {
      autoAssignTitle?: string;
      autoAssignDesc?: string;
      autoAssignTip?: string;
    };
    general: {
      [key: string]: string;
    };
  };
  handleAssignCard: (card: CardApiResponse, playerId: 1 | 2 | 'caster') => void | Promise<void>;
}

export interface CardMatchResult extends MatchResult {
  card: CardApiResponse;
}

export interface ModelState {
  compiled: CompiledModel;
  inputShape: number[];
  outputShape: number[][];
}

export interface BoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}
  
export interface Mask {
  data: Float32Array;
  width: number;
  height: number;
}

export interface Point {
  x: number;
  y: number;
}

export interface OrientedBox {
  centerX: number;
  centerY: number;
  width: number;
  height: number;
  /** Clockwise rotation in radians. */
  angle: number;
}

export interface Detection {
  id: string;
  bbox: BoundingBox;
  /** Display-only fitted rectangle in frame coordinates, independent of the recognition crop. */
  outline?: OrientedBox;
  score: number;
  mask?: Mask;
  /**
   * Card corners in crop (`imageData`) coordinates, ordered top-left,
   * top-right, bottom-right, bottom-left by geometry (pose-quad.ts). Emitted
   * by a `pose` head profile instead of `mask`, and only when the model saw
   * all four corners: a pose detection with a low-confidence corner is
   * emitted without a quad and the recognizer fails it rather than warping
   * from a corner the model never saw. The recognizer picks its
   * rectification by which of `mask` / `quad` is present (mask wins if both).
   * No registered profile has a pose head yet (scanner-profiles plan, phase 3).
   */
  quad?: [Point, Point, Point, Point];
  /**
   * Outlines of cards lying ON this one, in crop (`imageData`) coordinates.
   * The learned recognizer paints what they hide in the mean colour of what
   * shows before it embeds the card, so a covered card is not named after the
   * card on top of it (measured on a synthetic occlusion bench: 80 -> 92%
   * named at 45% covered, wrong names at 60% from 43% to 1.4%).
   * The hash recognizer ignores it.
   */
  occluders?: Point[][];
  imageData: ImageData;
  timestamp?: number;
  skipCleaning?: boolean; // Skip cleaning step (for fixed box mode)
}

// Worker communication types
export interface WorkerInitMessage {
  command: 'load_model';
  /**
   * Scanner profile id. The worker resolves it against the registry itself
   * (unknown ids fall back to the default profile), so no message shape can
   * make it fetch a model outside assets/models.
   */
  profileId?: string;
}

export interface ProcessFrameMessage {
  command: 'process_frame';
  imageData: ArrayBuffer;
  width: number;
  height: number;
  timestamp: number;
  includeMask?: boolean;
  maxFps?: number; // Maximum FPS for dynamic slow frame threshold calculation
  /** Cap on detections per frame; omitted = the device default (8 desktop, 4 mobile). Clamped to 40. */
  maxDetections?: number;
  /**
   * Overlap-handling experiments (opt-in, set by a host's UI). Each one
   * omitted keeps today's behaviour: the profile's `conf`, NMS at 0.45, and no quad for a
   * pose detection with a hidden corner.
   */
  experiments?: DetectorExperiments;
}

export interface DetectorExperiments {
  /** Replaces the profile's confidence filter; clamped to [0.2, 1] (NMS already drops anything under 0.2). */
  minScore?: number;
  /** NMS IoU threshold; clamped to [0.3, 0.9]. */
  nmsIou?: number;
  /** Complete a quad with one hidden corner from the other three (quadFromPoseKeypoints). */
  inferHiddenCorner?: boolean;
}

export interface TerminateMessage {
  command: 'terminate';
}

export type WorkerInMessage = WorkerInitMessage | ProcessFrameMessage | TerminateMessage;

export interface DetectionsResultMessage {
  type: 'detections';
  detections: Detection[];
  timestamp: number;
}

export interface RecognizedCardsMessage {
  type: 'recognized_cards';
  cardIds: string[];
  timestamp: number;
}

export interface StatusMessage {
  type: 'status';
  status:
    | 'loading_model'
    | 'model_loaded'
    | 'webgpu_failed_fallback_wasm' // WebGPU → WASM fallback
    | 'switched_to_wasm' // Runtime switch to WASM
    | 'switched_to_webgpu' // Runtime switch to WebGPU
    | 'ios_cache_corruption_detected';
  backend?: string;
  reason?: string;
  message?: string;
}

export interface ErrorMessage {
  type: 'error';
  message: string;
  error: string;
  telemetry?: {
    consecutiveErrors?: number;
    backend?: string;
    memoryMB?: string;
    tensors?: number;
    isMobile?: boolean;
    webglIssues?: number;
  };
}

export interface CleaningDebugMessage {
  type: 'cleaning_debug';
  detectionId: string;
  rawImage?: ImageData;
  stages?: any; // stages are converted inside worker consumers (ImageData cannot be typed easily here)
  failureReason?: string;
  failureMessage?: string;
  timestamp: number;
}

export type WorkerOutMessage =
  | DetectionsResultMessage
  | StatusMessage
  | ErrorMessage
  | RecognizedCardsMessage
  | CleaningDebugMessage;
