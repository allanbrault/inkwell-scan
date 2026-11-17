/**
 * The scan engine: one detector worker and one recognition worker, plus the
 * tracker that carries cards between scans. Every web scanner runs it -- a
 * browser extension over a video, a host app over a captured screen, a
 * scanner over a camera -- so a card is found, cut, painted, named and voted
 * the same way everywhere. Only what is done with the answer differs.
 *
 * The recognition worker is the learned recognizer (cardEmbeddingWorker) over
 * the game's bank, or the hash matcher (cardRecognitionWorker) for a game
 * without one: both speak the same messages, so a switch replaces the worker
 * and everything else stays as it is.
 *
 * Each `scan` is one whole frame: detect every card in it, fold the detections
 * into the tracker, and spend a small recognition budget on the tracks that
 * need it (tracker.ts says which), the one under `focus` first. A card the
 * whole frame could not name gets a zoomed second look: the detector run again
 * on a crop a few cards wide around it.
 *
 * The workers are created by the caller (`ScanEngineWorkers`): a web app uses
 * scan-core's own (workers.ts), a browser extension can wrap them in shims
 * that fetch their assets elsewhere.
 */
import { CARD_BACK_FAILURE } from '../card-back';
import type { BoundingBox, Detection, DetectorExperiments, Point, WorkerOutMessage } from '../detection-types';
import { createDetectorStats, type DetectorStats } from '../debug-metrics';
import type { EmbeddingBankVariant } from '../game-assets';
import { coveredShare } from '../occlusion-mask';
import type { RecognizerEngine } from '../recognizer-engine';
import { DEFAULT_SCANNER_PROFILE_ID, resolveScannerProfile } from '../scanner-profiles';
import { Tracker, containsPoint, type Track } from './tracker';

/** A recognition that has not answered by then is reported as failed. */
const RECOGNITION_TIMEOUT_MS = 4000;
const DETECTION_TIMEOUT_MS = 10_000;
const MODEL_LOAD_TIMEOUT_MS = 120_000;
/** After a failed database load, scans fail fast for this long instead of re-downloading. */
const INIT_RETRY_MS = 15_000;

export interface ScanTuning {
  /**
   * The detector's confidence cut. The profiles' 0.6 was tuned for a card held
   * up to a camera; in a video a card half under another one scores 0.3-0.7
   * frame to frame, and on real frames 0.5 finds the same cards as 0.6 for
   * one more false box -- which the recognizer then declines to name.
   */
  minScore: number;
  /** Detections per scan: a whole table, both players' boards, an overlay's cards. */
  maxDetections: number;
  /** Recognitions per scan; the rest wait for the next one (tracker.pick orders them). */
  recognitionBudget: number;
  /** Zoomed second looks per scan (tracker.pickZoom), and how wide one is in card sizes. */
  zoomBudget: number;
  zoomFactor: number;
  /** Re-check a named card that stays put every 1-2x this long (ms) instead of every few scans (tracker.ts). */
  recheckMs?: number;
}

export const DEFAULT_SCAN_TUNING: ScanTuning = {
  minScore: 0.5,
  maxDetections: 40,
  recognitionBudget: 6,
  zoomBudget: 1,
  zoomFactor: 3.5,
  recheckMs: 5000,
};

export interface ScanEngineWorkers {
  detector: () => Worker;
  recognizer: (kind: RecognizerEngine) => Worker;
}

export type ScanEngineStatus =
  | { phase: 'loading' }
  /** `recognizer` is the one running, which for a game without an embedding bank is always the hash. */
  | { phase: 'ready'; game: string; recognizer: RecognizerEngine; backend?: string }
  | { phase: 'error'; message: string };

export interface ScanEngineOptions {
  workers: ScanEngineWorkers;
  /** The detector's scanner profile (scanner-profiles.ts). */
  profileId?: string;
  tuning?: Partial<ScanTuning>;
  onStatus?: (status: ScanEngineStatus) => void;
  /** Worker messages the engine does not know (e.g. a host shim's download progress). */
  onWorkerMessage?: (data: unknown) => void;
  /**
   * Start the detector (and download its model) on the first scan instead of
   * at construction: a surface that may only ever `recognize` crops it cut
   * itself (a scanner's fixed capture box) never loads it.
   */
  lazyDetector?: boolean;
}

/** Which recognizer names a game's cards, and which of its banks the learned one reads. */
export interface GameRecognizer {
  recognizer: RecognizerEngine;
  bankVariant?: EmbeddingBankVariant;
}

export interface Recognition {
  cardId: string | null;
  /** The learned recognizer's matched print (the bank row); the hash matcher names only the card. */
  printId?: string | null;
  distance?: number;
  /**
   * Why nothing was named: the worker's reason ('below_threshold', a cleaning
   * failure, ...), or 'card_back' (card-back.ts CARD_BACK_FAILURE) for a card
   * back, which is never named.
   */
  failure?: string;
  /** The learned recognizer's best card score (cosine), named or not. */
  score?: number;
  /** Its best score against the game's card backs, when the game has any. */
  backScore?: number;
}

/** One recognition this scan ran: what was sent, and what came back. */
export interface ScanRecognition extends Recognition {
  trackId: number;
  /** The detection posted to the recognizer (crop coordinates, `imageData` included). */
  detection: Detection;
  zoomed: boolean;
  /** Post to answer. */
  durationMs: number;
}

/** A card the engine is tracking, in frame (intrinsic pixel) coordinates. */
export interface ScanTrack {
  id: number;
  bbox: BoundingBox;
  /** Card corners, when the detector saw all four. */
  quad?: [Point, Point, Point, Point];
  /** The voted card; null until recognition names it. */
  cardId: string | null;
  /** The voted print of that card (MTG / FaB: one per artwork; elsewhere the card id). */
  printId: string | null;
  /** Whether recognition has been tried yet (false: still queued). */
  tried: boolean;
  /** The card is face down (a card back): never named, `cardId` stays null. */
  cardBack?: boolean;
  /** This scan's detection of the card (crop coordinates, `imageData` included). */
  detection: Detection;
}

export interface ScanResult {
  tracks: ScanTrack[];
  recognitions: ScanRecognition[];
  timings: { detectMs: number; recognizeMs: number };
}

export interface ScanOptions {
  /** The card that matters most (the pointer, the frame centre): recognized and zoomed first. */
  focus?: Point;
  /** Only detections this accepts are tracked and recognized (e.g. recognition zones). */
  filter?: (detection: Detection) => boolean;
  /** This scan's recognitions, in place of the tuning's (a lighter scanner setting, read per scan). */
  recognitionBudget?: number;
}

type RecognizerMessage =
  | { type: 'status'; status: string; detectionId?: string; success?: boolean; details?: { reason?: string; stage?: string; message?: string; score?: number; backScore?: number } }
  | { type: 'recognized_card'; detectionId: string; cardId: string; printId?: string; distance: number; score?: number; margin?: number; backScore?: number }
  | { type: 'error'; message: string; error?: string; detectionId?: string }
  | { type: string; detectionId?: string };

/** The numeric scores a recognizer answer carries, when it carries them. */
function scores(from: { score?: unknown; backScore?: unknown }): Pick<Recognition, 'score' | 'backScore'> {
  return {
    ...(typeof from.score === 'number' ? { score: from.score } : {}),
    ...(typeof from.backScore === 'number' ? { backScore: from.backScore } : {}),
  };
}

interface Pending<T> {
  resolve: (value: T) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Copy a square region out of an RGBA frame, clamped inside it. */
export function cropFrame(pixels: Uint8ClampedArray, width: number, height: number, center: Point, side: number): { rect: BoundingBox; data: Uint8ClampedArray } {
  side = Math.max(1, Math.min(side, width, height));
  const x = Math.round(Math.min(Math.max(center.x - side / 2, 0), width - side));
  const y = Math.round(Math.min(Math.max(center.y - side / 2, 0), height - side));
  const data = new Uint8ClampedArray(side * side * 4);
  for (let row = 0; row < side; row++) {
    const from = ((y + row) * width + x) * 4;
    data.set(pixels.subarray(from, from + side * 4), row * side * 4);
  }
  return { rect: { x, y, width: side, height: side }, data };
}

/**
 * Top-left of the detection's crop in frame coordinates. A pose quad is
 * relative to it; the rule is cropPaddedRegion's in the detector worker (10%
 * padding per side, clamped at the frame edge).
 */
export function cropOrigin(detection: Detection): Point {
  const { x, y, width, height } = detection.bbox;
  return {
    x: Math.max(0, x - Math.floor(width * 0.1)),
    y: Math.max(0, y - Math.floor(height * 0.1)),
  };
}

/** A detection's quad in frame coordinates. */
export function frameQuad(detection: Detection): [Point, Point, Point, Point] | undefined {
  if (!detection.quad) return undefined;
  const origin = cropOrigin(detection);
  return detection.quad.map((corner) => ({ x: corner.x + origin.x, y: corner.y + origin.y })) as [Point, Point, Point, Point];
}

/**
 * The detection, carrying the outlines of the cards lying on it (in its crop's
 * coordinates) for the recognizer to paint over (occlusion-mask.ts). "On it" is
 * the overlapping detection the detector is surer of: the card on top shows
 * whole, the one under it does not. An overlap above 90% is the same card seen
 * twice, not a card on another.
 */
export function withOccluders(detection: Detection, all: readonly Detection[]): Detection {
  const mine = frameQuad(detection);
  if (!mine) return detection;
  const origin = cropOrigin(detection);
  const occluders: Point[][] = [];
  for (const other of all) {
    if (other === detection || other.score <= detection.score) continue;
    const theirs = frameQuad(other);
    if (!theirs) continue;
    const share = coveredShare(mine, theirs);
    if (share < 0.03 || share > 0.9) continue;
    occluders.push(theirs.map((corner) => ({ x: corner.x - origin.x, y: corner.y - origin.y })));
  }
  return occluders.length ? { ...detection, occluders } : detection;
}

export class ScanEngine {
  private detector: Worker | null = null;
  private recognizer!: Worker;
  /** Which worker `recognizer` is (null: none started yet). */
  private recognizerKind: RecognizerEngine | null = null;
  /** Per game, the preferred printing among reprints of one artwork (setPrintPreference). */
  private printRanks = new Map<string, Record<string, number>>();
  private readonly workers: ScanEngineWorkers;
  private readonly tuning: ScanTuning;
  private readonly experiments: DetectorExperiments;
  /** A seg profile rectifies from its mask, so its detections must carry one. */
  private readonly includeMask: boolean;
  private readonly onStatus: (status: ScanEngineStatus) => void;
  private readonly onWorkerMessage: (data: unknown) => void;
  private readonly profileId: string;
  private modelReady: Promise<string | undefined> | null = null;
  /** The game the caller wants, and how it is recognized. */
  private game: string | null = null;
  private gameRecognizer: GameRecognizer = { recognizer: 'hash' };
  /** The game whose database the recognizer holds, and the one it is loading. */
  private loadedGame: string | null = null;
  private loadingGame: string | null = null;
  /** Callers waiting for `game` to be the loaded one. */
  private gameWaiters: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
  private lastInitFailure: { game: string; at: number; error: Error } | null = null;
  private pendingDetections = new Map<number, Pending<Detection[]> & { sentAt: number }>();
  private pendingRecognitions = new Map<string, Pending<Recognition>>();
  private frameSeq = 0;
  private recognitionSeq = 0;
  private busy: Promise<unknown> = Promise.resolve();
  private tracker: Tracker;
  /** Each live track's latest detection. */
  private latest = new WeakMap<Track, Detection>();
  private stats: DetectorStats;
  private disposed = false;

  constructor(options: ScanEngineOptions) {
    this.workers = options.workers;
    this.tuning = { ...DEFAULT_SCAN_TUNING, ...options.tuning };
    this.tracker = new Tracker({ recheckMs: this.tuning.recheckMs });
    this.experiments = { minScore: this.tuning.minScore };
    this.onStatus = options.onStatus ?? (() => {});
    this.onWorkerMessage = options.onWorkerMessage ?? (() => {});
    const profile = resolveScannerProfile(options.profileId ?? DEFAULT_SCANNER_PROFILE_ID, { allowExperimental: true });
    this.includeMask = profile.head === 'seg';
    this.profileId = profile.id;
    this.stats = createDetectorStats(0, performance.now());
    if (!options.lazyDetector) void this.startDetector().catch(() => {});
  }

  /** Start the detector worker and load its model, once. */
  private startDetector(): Promise<string | undefined> {
    if (this.modelReady) return this.modelReady;
    if (this.disposed) return Promise.reject(new Error('Scan engine disposed'));
    const detector = this.workers.detector();
    this.detector = detector;
    this.modelReady = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Detection model did not load')), MODEL_LOAD_TIMEOUT_MS);
      detector.onmessage = (event: MessageEvent<WorkerOutMessage>) => {
        const data = event.data;
        if (data.type === 'status' && data.status === 'model_loaded') {
          clearTimeout(timer);
          resolve(data.backend);
          return;
        }
        if (data.type === 'detections') {
          const pending = this.pendingDetections.get(data.timestamp);
          if (!pending) return;
          clearTimeout(pending.timer);
          this.pendingDetections.delete(data.timestamp);
          this.countReply(pending.sentAt, data.detections.length);
          pending.resolve(data.detections);
          return;
        }
        if (data.type === 'error') {
          this.stats.errors++;
          this.stats.lastError = data.message;
          console.warn('[ScanEngine] detector:', data.message, data.error);
          return;
        }
        if (data.type !== 'status') this.onWorkerMessage(data);
      };
    });
    this.modelReady.catch((error: Error) => this.onStatus({ phase: 'error', message: error.message }));

    this.onStatus({ phase: 'loading' });
    detector.postMessage({ command: 'load_model', profileId: this.profileId });
    return this.modelReady;
  }

  /** The detector's backend once its model is up (starts a lazy detector). */
  get ready(): Promise<string | undefined> {
    return this.startDetector();
  }

  /** The recognizer running now (null before the first `setGame`). */
  get activeRecognizer(): RecognizerEngine | null {
    return this.recognizerKind;
  }

  /**
   * Switch the active game (and how it is recognized); loads its database on
   * first use.
   *
   * One initialize at a time: the recognition worker handles messages
   * concurrently, so two in flight would race, and a slow database finishing
   * last (MTG's 16 MB after a switch to Riftbound's 0.4 MB) would silently
   * win. A switch while one is loading is queued and runs when it settles.
   */
  setGame(game: string, how: GameRecognizer = this.gameRecognizer): Promise<void> {
    const changed = how.recognizer !== this.gameRecognizer.recognizer || how.bankVariant !== this.gameRecognizer.bankVariant;
    this.gameRecognizer = how;
    // Tracks hold another game's card ids.
    if (this.game !== game) this.tracker.clear();
    this.game = game;
    if (how.recognizer !== this.recognizerKind) this.startRecognizer(how.recognizer);
    else if (changed && this.loadedGame === game) this.loadedGame = null; // another bank of the same game
    if (this.loadedGame === game && this.loadingGame === null) return Promise.resolve();
    const failure = this.lastInitFailure;
    if (this.loadingGame === null && failure?.game === game && Date.now() - failure.at < INIT_RETRY_MS) {
      return Promise.reject(failure.error);
    }
    const ready = new Promise<void>((resolve, reject) => this.gameWaiters.push({ resolve, reject }));
    if (this.loadingGame === null) this.initialize(game);
    // A lazy detector not started yet is not waited for: recognize() works without it.
    void Promise.all([this.modelReady ?? undefined, ready]).then(
      ([backend]) => {
        if (this.game === game && this.recognizerKind) this.onStatus({ phase: 'ready', game, recognizer: this.recognizerKind, backend });
      },
      (error: Error) => this.onStatus({ phase: 'error', message: error.message }),
    );
    return ready;
  }

  /**
   * Which printing to name when the matched artwork is printed several times
   * (a Base Set card and its Base Set 2 / Legendary Collection / Evolutions
   * reprints, which the art cannot tell apart): `ranks` per print id, lower
   * first, as the app catalog's printPreference serves them for the scan
   * language. Null names whichever print matched. Kept per game, and sent
   * again whenever the recognition worker is restarted or reloads that game.
   */
  setPrintPreference(game: string, ranks: Record<string, number> | null): void {
    if (ranks) this.printRanks.set(game, ranks);
    else this.printRanks.delete(game);
    if (this.game === game) this.postPrintPreference(game);
  }

  private postPrintPreference(game: string): void {
    // The hash worker names cards, not prints, and has no such command.
    if (this.recognizerKind !== 'embedding') return;
    this.recognizer.postMessage({ command: 'set_print_preference', gameId: game, ranks: this.printRanks.get(game) ?? null });
  }

  /**
   * (Re)start the recognition worker as `kind`. The old worker's database is
   * gone with it: nothing is loaded, an initialize in flight is restarted on
   * the new worker for the wanted game (its waiters stay queued), recognitions
   * in flight fail, and tracks named by the other recognizer are forgotten.
   */
  private startRecognizer(kind: RecognizerEngine): void {
    const replacing = this.recognizerKind !== null;
    if (replacing) this.recognizer.terminate();
    this.recognizerKind = kind;
    this.recognizer = this.workers.recognizer(kind);
    this.recognizer.onmessage = (event: MessageEvent<RecognizerMessage>) => this.onRecognizerMessage(event.data);
    if (!replacing) return;

    this.tracker.clear();
    this.loadedGame = null;
    this.lastInitFailure = null;
    for (const id of [...this.pendingRecognitions.keys()]) this.settleRecognition(id, { cardId: null, failure: 'recognizer_changed' });
    if (this.loadingGame !== null) {
      this.loadingGame = null;
      if (this.game !== null) this.initialize(this.game);
    }
  }

  private initialize(game: string): void {
    this.loadingGame = game;
    // The hash worker ignores bankVariant.
    this.recognizer.postMessage({ command: 'initialize', gameId: game, bankVariant: this.gameRecognizer.bankVariant });
    this.postPrintPreference(game);
  }

  /** The in-flight initialize settled: load the wanted game next, or release the waiters. */
  private onInitialized(error: Error | null): void {
    const finished = this.loadingGame;
    this.loadingGame = null;
    // A failed load leaves the worker without a usable database.
    this.loadedGame = error ? null : finished;
    this.lastInitFailure = error && finished ? { game: finished, at: Date.now(), error } : null;
    if (this.game !== null && this.game !== finished) {
      this.initialize(this.game);
      return;
    }
    const waiters = this.gameWaiters;
    this.gameWaiters = [];
    for (const waiter of waiters) {
      if (error) waiter.reject(error);
      else waiter.resolve();
    }
  }

  private onRecognizerMessage(data: RecognizerMessage): void {
    if (data.type === 'status' && 'status' in data) {
      if (data.status === 'ready') {
        if (this.loadingGame !== null) this.onInitialized(null);
        return;
      }
      if (data.detectionId && (data.status === 'cleaning_failed' || data.status === 'recognition_failed' ||
          (data.status === 'processed_detection' && data.success === false))) {
        this.settleRecognition(data.detectionId, {
          cardId: null,
          failure: data.details?.reason ?? data.status,
          ...scores(data.details ?? {}),
        });
      }
      return;
    }
    if (data.type === 'recognized_card' && 'cardId' in data) {
      this.settleRecognition(data.detectionId, { cardId: data.cardId, printId: data.printId ?? null, distance: data.distance, ...scores(data) });
      return;
    }
    if (data.type === 'error' && 'message' in data) {
      // Errors that belong to no detection are initialize failures.
      if (!data.detectionId && this.loadingGame !== null) {
        this.onInitialized(new Error(data.error ?? data.message));
        return;
      }
      if (data.detectionId) this.settleRecognition(data.detectionId, { cardId: null, failure: data.error ?? data.message });
      return;
    }
    this.onWorkerMessage(data);
  }

  private settleRecognition(detectionId: string, value: Recognition): void {
    const pending = this.pendingRecognitions.get(detectionId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingRecognitions.delete(detectionId);
    pending.resolve(value);
  }

  private countReply(sentAt: number, detections: number): void {
    if (sentAt < this.stats.since) return;
    const ms = performance.now() - sentAt;
    this.stats.framesReturned++;
    if (detections === 0) this.stats.emptyFrames++;
    this.stats.detectionsTotal += detections;
    this.stats.inferenceMsTotal += ms;
    this.stats.lastInferenceMs = ms;
  }

  private detect(pixels: ArrayBuffer, width: number, height: number, maxDetections: number): Promise<Detection[]> {
    // The detector keys its answer by the timestamp it was sent, so the
    // timestamp doubles as a request id. Strictly increasing, never reused.
    const timestamp = Date.now() * 1000 + (this.frameSeq++ % 1000);
    const sentAt = performance.now();
    this.stats.framesSent++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingDetections.delete(timestamp);
        this.stats.timeouts++;
        resolve([]);
      }, DETECTION_TIMEOUT_MS);
      this.pendingDetections.set(timestamp, { resolve, timer, sentAt });
      this.detector!.postMessage(
        {
          command: 'process_frame',
          imageData: pixels,
          width,
          height,
          timestamp,
          includeMask: this.includeMask,
          maxFps: 2,
          maxDetections,
          experiments: this.experiments,
        },
        [pixels],
      );
    });
  }

  /**
   * Name one detection, outside any scan: a crop the caller cut itself (the
   * scanner's fixed capture box). Its id must be unique per call.
   */
  recognize(detection: Detection): Promise<Recognition> {
    if (this.disposed || !this.recognizerKind) return Promise.resolve({ cardId: null, failure: 'not_ready' });
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingRecognitions.delete(detection.id);
        resolve({ cardId: null, failure: 'timeout' });
      }, RECOGNITION_TIMEOUT_MS);
      this.pendingRecognitions.set(detection.id, { resolve, timer });
      this.recognizer.postMessage({ command: 'process_detection', detection, processedDetections: [], recentCards: [] });
    });
  }

  /**
   * The detector reuses ids within a frame and across frames; a recognition is
   * keyed by its own, so two in flight can never answer for each other.
   */
  private async recognizeTracked(detection: Detection): Promise<{ sent: Detection; result: Recognition; durationMs: number }> {
    const sent = { ...detection, id: `scan-${++this.recognitionSeq}` };
    const started = performance.now();
    const result = await this.recognize(sent);
    return { sent, result, durationMs: performance.now() - started };
  }

  /**
   * Scan one whole frame: detect, track, recognize what the tracker picks
   * (the card under `focus` first). Returns every live track.
   *
   * Scans are serialized: the detector drops a frame that arrives while it
   * is busy, so overlapping calls would silently come back empty. The frame's
   * buffer is transferred to the detector.
   */
  scan(pixels: ArrayBuffer, width: number, height: number, options: ScanOptions = {}): Promise<ScanResult> {
    const { focus, filter } = options;
    const budget = options.recognitionBudget;
    const job = this.busy.then(async (): Promise<ScanResult> => {
      await this.startDetector();
      if (this.game) await this.setGame(this.game);
      const t0 = performance.now();
      const { zoomBudget, zoomFactor, maxDetections, recognitionBudget } = this.tuning;
      // Zoom crops come from the tracks of the previous scan (cards barely
      // move between two), and must be cut before the frame is transferred.
      const frame = new Uint8ClampedArray(pixels);
      const zooms = zoomBudget <= 0 ? [] : this.tracker.pickZoom(zoomBudget + (focus ? 1 : 0), focus).map((track) => {
        const center = { x: track.bbox.x + track.bbox.width / 2, y: track.bbox.y + track.bbox.height / 2 };
        const side = Math.round(Math.max(track.bbox.width, track.bbox.height) * zoomFactor);
        return { track, center, ...cropFrame(frame, width, height, center, side) };
      });
      const found = await this.detect(pixels, width, height, maxDetections);
      const detections = filter ? found.filter(filter) : found;
      const t1 = performance.now();

      const tracks = this.tracker.update(detections.map((detection) => ({ bbox: detection.bbox, quad: frameQuad(detection) })));
      tracks.forEach((track, index) => this.latest.set(track, detections[index]!));
      const recognitions: ScanRecognition[] = [];
      const picked = new Set(this.tracker.pick(tracks, budget ?? recognitionBudget, focus));
      await Promise.all(
        tracks.map(async (track, index) => {
          if (!picked.has(track)) return;
          const { sent, result, durationMs } = await this.recognizeTracked(withOccluders(detections[index]!, detections));
          this.tracker.settle(track, result.cardId, result.printId, result.failure === CARD_BACK_FAILURE);
          recognitions.push({ ...result, trackId: track.id, detection: sent, zoomed: false, durationMs });
        }),
      );

      // Zoomed second looks, one at a time (the detector takes one frame at a time).
      for (const zoom of zooms) {
        if (!this.tracker.tracks.includes(zoom.track) || zoom.track.cardId !== null || zoom.track.back) continue;
        this.tracker.zoomed(zoom.track);
        const local = { x: zoom.center.x - zoom.rect.x, y: zoom.center.y - zoom.rect.y };
        const zoomed = await this.detect(zoom.data.buffer as ArrayBuffer, zoom.rect.width, zoom.rect.height, 10);
        const hit = zoomed
          .filter((detection) => containsPoint(detection.bbox, local))
          .sort((a, b) => a.bbox.width * a.bbox.height - b.bbox.width * b.bbox.height)[0];
        if (!hit) continue;
        const { sent, result, durationMs } = await this.recognizeTracked(withOccluders(hit, zoomed));
        this.tracker.settle(zoom.track, result.cardId, result.printId, result.failure === CARD_BACK_FAILURE);
        recognitions.push({ ...result, trackId: zoom.track.id, detection: sent, zoomed: true, durationMs });
      }
      const t2 = performance.now();

      const views: ScanTrack[] = this.tracker.tracks.flatMap((track) => {
        const detection = this.latest.get(track);
        // A track not seen this scan keeps its last detection (MISSES_TO_DROP).
        if (!detection) return [];
        return [{
          id: track.id,
          bbox: track.bbox,
          ...(track.quad ? { quad: track.quad } : {}),
          cardId: track.cardId,
          printId: track.printId,
          tried: track.attempts > 0,
          cardBack: track.back,
          detection,
        }];
      });
      return { tracks: views, recognitions, timings: { detectMs: t1 - t0, recognizeMs: t2 - t1 } };
    });
    this.busy = job.catch(() => {});
    return job;
  }

  /** Worker-lifetime detector counters (debug panels), a copy. */
  readStats(): DetectorStats {
    return { ...this.stats };
  }

  resetStats(): void {
    this.stats = createDetectorStats(this.stats.slowThresholdMs, performance.now());
  }

  /** Forget what one track was named; it is recognized again on the next scans. */
  forget(trackId: number): void {
    this.tracker.forget(trackId);
  }

  /** Forget every tracked card (a new video, a cleared scan). */
  reset(): void {
    this.tracker.clear();
  }

  dispose(): void {
    this.disposed = true;
    this.detector?.terminate();
    if (this.recognizerKind) this.recognizer.terminate();
    for (const id of [...this.pendingRecognitions.keys()]) this.settleRecognition(id, { cardId: null, failure: 'disposed' });
    for (const [timestamp, pending] of this.pendingDetections) {
      clearTimeout(pending.timer);
      pending.resolve([]);
      this.pendingDetections.delete(timestamp);
    }
  }
}
