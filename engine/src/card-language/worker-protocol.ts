/**
 * The message contract between `workers/cardLanguageWorker.ts` and
 * `useLanguageDetection.ts`.
 *
 * It lives in its own module so the hook never has to import the worker
 * module for its types: that import would be erased by `import type`, but a
 * slip to a value import would pull the worker's database loader into the
 * main bundle, which is what the worker exists to avoid.
 */

import type { CardLayout, CardOrientation, LanguageDetection, OcrImage, OcrInput } from './types';

/** Request ids are assigned by the hook and echoed back on every reply. */
export type OcrRequestId = number;

export interface OcrInitializeMessage {
  command: 'initialize';
  /**
   * Where the packed template database is served from, e.g.
   * `/lorcana/card_languages.bin` (`game-assets.ts`; the host serves it).
   */
  databaseUrl: string;
}

export interface OcrDetectLanguageMessage {
  command: 'detect_language';
  requestId: OcrRequestId;
  /** A *copy* of the caller's pixels; its buffer is transferred, not shared. */
  input: OcrInput;
  /** The identified card; its templates are looked up in the database. */
  cardId: string;
  /**
   * The card's printed layout. Carried for the debug crop path only — the
   * database records each card's layout with its templates, so detection
   * never needs to be told.
   */
  layout: CardLayout;
}

export interface OcrDebugCropsMessage {
  command: 'debug_crops';
  requestId: OcrRequestId;
  input: OcrInput;
  layout: CardLayout;
  orientation?: CardOrientation;
}

export interface OcrDisposeMessage {
  command: 'dispose';
}

export type OcrWorkerInMessage =
  | OcrInitializeMessage
  | OcrDetectLanguageMessage
  | OcrDebugCropsMessage
  | OcrDisposeMessage;

export interface OcrReadyMessage {
  type: 'ready';
  engine: string;
  /** Cards the database holds templates for. */
  cardCount: number;
  databaseBytes: number;
  loadMs: number;
}

export interface OcrErrorMessage {
  type: 'error';
  message: string;
}

export interface OcrLanguageMessage {
  type: 'language';
  requestId: OcrRequestId;
  detection: LanguageDetection;
}

/** Why a request settled without a detection. */
export type OcrFailureReason = 'not_ready' | 'superseded' | 'unsupported' | 'failed';

export interface OcrLanguageErrorMessage {
  type: 'language_error';
  requestId: OcrRequestId;
  message: string;
  reason: OcrFailureReason;
}

export interface OcrCropsMessage {
  type: 'crops';
  requestId: OcrRequestId;
  orientation: CardOrientation;
  /** The rectified card. */
  card: OcrImage;
  /** The language panel, cut at the nominal border inset. */
  panel: OcrImage;
  /** The name band, cut the same way. */
  band: OcrImage;
}

export interface OcrCropsErrorMessage {
  type: 'crops_error';
  requestId: OcrRequestId;
  message: string;
}

export type OcrWorkerOutMessage =
  | OcrReadyMessage
  | OcrErrorMessage
  | OcrLanguageMessage
  | OcrLanguageErrorMessage
  | OcrCropsMessage
  | OcrCropsErrorMessage;
