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
 *
 * "Which printing is it?" (print-choice.ts) is opt-in per game
 * (`setPrintChoice`, off by default): with it on, the recognizer posts each
 * read's same-picture peers, the tracker tallies them per track, and a named
 * ScanTrack carries its `artGroup` and, when its reads cannot tell the prints
 * of its picture apart, a `printChoice` (its cardId / printId stay the
 * representative). A track the reads narrowed to one print is named by that
 * print, with `voted` keeping the vote's own name. With it off, nothing of
 * this is computed, posted or published.
 */
import { CARD_BACK_FAILURE } from '../card-back';
import type { BoundingBox, Detection, DetectorExperiments, Point, WorkerOutMessage } from '../detection-types';
import { createDetectorStats, type DetectorStats } from '../debug-metrics';
import { isEmbeddingConfirm, type EmbeddingConfirm } from '../embedding-bank';
import { parsePrintChoiceRule, printChoiceOf, type PrintCandidate, type PrintChoice, type PrintChoiceRule } from '../print-choice';
import { parsePrintCheckRule, type PrintCheckOutcome, type PrintCheckRequest, type PrintCheckRule } from '../print-check';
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
  /** The learned recognizer's matched picture group (the bank's `artGroups`), when it named a card. */
  artGroup?: number;
  /** Only under `setPrintChoice`: the prints of that group scored on this read (print-choice.ts). */
  artPeers?: PrintCandidate[];
  /** The learned recognizer's look that named it: quarter turns counter-clockwise from the upright crop (0 or 2 for a card with corners). */
  quarterTurns?: number;
}

export type { PrintCandidate, PrintChoice, PrintChoiceReason, PrintChoiceRule } from '../print-choice';

/** How a game's tracks ask which printing they are (`setPrintChoice`). */
export interface PrintChoiceOptions {
  /** "Always ask for reprints": every print of the group left after the language narrowing, with or without the bank's rule. */
  alwaysAsk?: boolean;
  /** Keep only the best language tier of the print preference ranks (false: the scan language is automatic). Default true. */
  narrowLanguage?: boolean;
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
  /** Only under `setPrintChoice`, on a named track: the picture group of its tallied reads. */
  artGroup?: number;
  /** Only under `setPrintChoice`: the reads leave several prints of that picture (cardId / printId are the representative). */
  printChoice?: PrintChoice;
  /** Only under `setPrintChoice`, when the reads narrowed the track to another print than the vote's: the vote's own name. */
  voted?: { cardId: string; printId: string | null };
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
  | { type: 'status'; status: string; detectionId?: string; success?: boolean; confirm?: unknown; printChoice?: unknown; printCheck?: unknown; details?: { reason?: string; stage?: string; message?: string; score?: number; backScore?: number } }
  | { type: 'recognized_card'; detectionId: string; cardId: string; printId?: string; distance: number; score?: number; margin?: number; backScore?: number; artGroup?: number; artPeers?: unknown; quarterTurns?: number }
  | { type: 'error'; message: string; error?: string; detectionId?: string }
  | { type: 'print_check_result'; requestId: string; outcome: PrintCheckOutcome | null; error?: string }
  | { type: string; detectionId?: string };

/** A worker's artPeers, kept only when every entry is well formed. */
function peersOf(value: unknown): PrintCandidate[] | null {
  if (!Array.isArray(value)) return null;
  const ok = value.every((peer) => typeof peer === 'object' && peer !== null &&
    typeof peer.printId === 'string' && typeof peer.cardId === 'string' && typeof peer.score === 'number');
  return ok ? (value as PrintCandidate[]).map(({ printId, cardId, score }) => ({ printId, cardId, score })) : null;
}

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
  /** Per game, whether its tracks ask which printing they are (setPrintChoice); absent: off. */
  private printChoices = new Map<string, Required<PrintChoiceOptions>>();
  /** Games set_print_choice was posted for, to the current recognition worker. */
  private postedPrintChoice = new Set<string>();
  /** The loaded bank's near-tie rule (from its `ready`). */
  private printChoiceRule: PrintChoiceRule | null = null;
  /** The loaded bank's precise-check rule (from its `ready`); read it with `printCheckRule`. */
  private loadedPrintCheck: PrintCheckRule | null = null;
  /** checkPrint requests in flight, by request id. */
  private pendingPrintChecks = new Map<string, (outcome: PrintCheckOutcome | null) => void>();
  private printCheckSeq = 0;
  /** The print preference ranks as maps, for printChoiceOf. */
  private rankMaps = new WeakMap<Record<string, number>, Map<string, number>>();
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
    this.tracker.printChoice = this.printChoices.has(game);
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

  /**
   * Whether `game`'s tracks ask which printing they are when their reads
   * cannot tell the prints of one picture apart (print-choice.ts), and how.
   * Off by default, and off posts nothing: the scan is exactly what it was
   * before the feature. Kept per game, and sent again whenever the
   * recognition worker is restarted or reloads that game. The hash matcher
   * names no prints and is never sent it.
   */
  setPrintChoice(game: string, on: boolean, options: PrintChoiceOptions = {}): void {
    const was = this.printChoices.has(game);
    if (!on && !was) return;
    if (on) this.printChoices.set(game, { alwaysAsk: options.alwaysAsk ?? false, narrowLanguage: options.narrowLanguage ?? true });
    else this.printChoices.delete(game);
    if (this.game !== game) return;
    if (was !== on) {
      this.tracker.printChoice = on;
      this.tracker.clearPrintTallies();
    }
    this.postPrintChoice(game);
  }

  private postPrintChoice(game: string): void {
    if (this.recognizerKind !== 'embedding') return;
    // Never posted for a game that was never turned on, so a worker that predates it is never sent it.
    const on = this.printChoices.has(game);
    if (!on && !this.postedPrintChoice.has(game)) return;
    this.postedPrintChoice.add(game);
    this.recognizer.postMessage({ command: 'set_print_choice', gameId: game, on });
  }

  /**
   * The loaded bank's precise-check rule (`printCheck`), or null: the bank has
   * none (or the hash matcher is running), so `checkPrint` answers null and the
   * user chooses among the printings.
   */
  get printCheckRule(): PrintCheckRule | null {
    return this.recognizerKind === 'embedding' ? this.loadedPrintCheck : null;
  }

  /**
   * "Which printing is it?", the precise check (print-check.ts), run in the
   * recognition worker: the photo of a card waiting for its printing (a
   * track's crop, upright after `quarterTurns`) against each candidate
   * printing's catalog picture, in the set-number zone. Resolves to the
   * outcome (probabilities per candidate, `autoIndex` "Auto", `guessIndex`
   * "Likely"), or null when the loaded bank has no rule, the hash matcher is
   * running, or the worker was replaced before it answered.
   */
  checkPrint(check: PrintCheckRequest): Promise<PrintCheckOutcome | null> {
    if (this.disposed || this.recognizerKind !== 'embedding') return Promise.resolve(null);
    if (check.rule === undefined && !this.loadedPrintCheck) return Promise.resolve(null);
    const requestId = `print-check-${++this.printCheckSeq}`;
    return new Promise((resolve) => {
      this.pendingPrintChecks.set(requestId, resolve);
      this.recognizer.postMessage({ command: 'print_check', requestId, check });
    });
  }

  private settlePrintChecks(): void {
    const pending = [...this.pendingPrintChecks.values()];
    this.pendingPrintChecks.clear();
    for (const settle of pending) settle(null);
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
    this.postedPrintChoice = new Set();
    this.recognizer.onmessage = (event: MessageEvent<RecognizerMessage>) => this.onRecognizerMessage(event.data);
    if (!replacing) return;

    this.tracker.clear();
    this.tracker.confirm = null;
    this.printChoiceRule = null;
    this.loadedPrintCheck = null;
    this.settlePrintChecks();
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
    this.postPrintChoice(game);
  }

  /**
   * The in-flight initialize settled: load the wanted game next, or release
   * the waiters. `confirm`: the loaded bank's first-name rule, from the
   * worker's `ready` (the hash worker's never carries one).
   */
  private onInitialized(
    error: Error | null,
    confirm: EmbeddingConfirm | null = null,
    printChoice: PrintChoiceRule | null = null,
    printCheck: PrintCheckRule | null = null,
  ): void {
    const finished = this.loadingGame;
    this.loadingGame = null;
    // A failed load leaves the worker without a usable database.
    this.loadedGame = error ? null : finished;
    this.tracker.confirm = error ? null : confirm;
    this.printChoiceRule = error ? null : printChoice;
    this.loadedPrintCheck = error ? null : printCheck;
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
        if (this.loadingGame !== null) {
          this.onInitialized(null, isEmbeddingConfirm(data.confirm) ? data.confirm : null, parsePrintChoiceRule(data.printChoice), parsePrintCheckRule(data.printCheck));
        }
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
    if (data.type === 'print_check_result' && 'requestId' in data) {
      const settle = this.pendingPrintChecks.get(data.requestId);
      this.pendingPrintChecks.delete(data.requestId);
      settle?.(data.outcome ?? null);
      return;
    }
    if (data.type === 'recognized_card' && 'cardId' in data) {
      this.settleRecognition(data.detectionId, {
        cardId: data.cardId,
        printId: data.printId ?? null,
        distance: data.distance,
        ...scores(data),
        ...(typeof data.artGroup === 'number' ? { artGroup: data.artGroup } : {}),
        ...(typeof data.quarterTurns === 'number' ? { quarterTurns: data.quarterTurns } : {}),
        ...this.peersFor(data.artPeers),
      });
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

  /** A recognition's artPeers, only while the current game asks which printing (a stray field is dropped). */
  private peersFor(value: unknown): Pick<Recognition, 'artPeers'> {
    if (this.game === null || !this.printChoices.has(this.game)) return {};
    const peers = peersOf(value);
    return peers ? { artPeers: peers } : {};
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
      const settle = (track: Track, result: Recognition) =>
        this.tracker.settle(track, result.cardId, result.printId, result.failure === CARD_BACK_FAILURE, { score: result.score, group: result.artGroup, peers: result.artPeers });
      // Under the bank's `confirm` rule a track is one vote per scan, whole
      // frame and zoom together: the first name needs reads IN A ROW, and a
      // card only the zoom can read would otherwise alternate a rejection and
      // an answer forever (and a card both read would count one frame twice).
      // So a whole-frame read that names nothing waits for the zoom's answer,
      // which replaces it, and a track the whole frame read is not zoomed.
      const oneVote = this.tracker.confirm !== null;
      const zoomedTracks = new Set(zooms.map((zoom) => zoom.track));
      const held = new Map<Track, Recognition>();
      const read = new Set<Track>();
      await Promise.all(
        tracks.map(async (track, index) => {
          if (!picked.has(track)) return;
          const { sent, result, durationMs } = await this.recognizeTracked(withOccluders(detections[index]!, detections));
          recognitions.push({ ...result, trackId: track.id, detection: sent, zoomed: false, durationMs });
          if (oneVote && zoomedTracks.has(track) && result.cardId === null && result.failure !== CARD_BACK_FAILURE) {
            held.set(track, result);
            return;
          }
          settle(track, result);
          if (oneVote) read.add(track);
        }),
      );

      // Zoomed second looks, one at a time (the detector takes one frame at a time).
      for (const zoom of zooms) {
        const fallback = held.get(zoom.track);
        held.delete(zoom.track);
        if (!this.tracker.tracks.includes(zoom.track) || zoom.track.cardId !== null || zoom.track.back || read.has(zoom.track)) {
          if (fallback) settle(zoom.track, fallback);
          continue;
        }
        this.tracker.zoomed(zoom.track);
        const local = { x: zoom.center.x - zoom.rect.x, y: zoom.center.y - zoom.rect.y };
        const zoomed = await this.detect(zoom.data.buffer as ArrayBuffer, zoom.rect.width, zoom.rect.height, 10);
        const hit = zoomed
          .filter((detection) => containsPoint(detection.bbox, local))
          .sort((a, b) => a.bbox.width * a.bbox.height - b.bbox.width * b.bbox.height)[0];
        if (!hit) {
          if (fallback) settle(zoom.track, fallback);
          continue;
        }
        const { sent, result, durationMs } = await this.recognizeTracked(withOccluders(hit, zoomed));
        settle(zoom.track, result);
        recognitions.push({ ...result, trackId: zoom.track.id, detection: sent, zoomed: true, durationMs });
      }
      for (const [track, result] of held) settle(track, result);
      const t2 = performance.now();

      const choice = this.game !== null ? this.printChoices.get(this.game) : undefined;
      const views: ScanTrack[] = this.tracker.tracks.flatMap((track) => {
        const detection = this.latest.get(track);
        // A track not seen this scan keeps its last detection (MISSES_TO_DROP).
        if (!detection) return [];
        const view: ScanTrack = {
          id: track.id,
          bbox: track.bbox,
          ...(track.quad ? { quad: track.quad } : {}),
          cardId: track.cardId,
          printId: track.printId,
          tried: track.attempts > 0,
          cardBack: track.back,
          detection,
        };
        return [choice ? this.withPrintChoice(view, track, choice) : view];
      });
      return { tracks: views, recognitions, timings: { detectMs: t1 - t0, recognizeMs: t2 - t1 } };
    });
    this.busy = job.catch(() => {});
    return job;
  }

  /** A named track's view under setPrintChoice: its group, and its print choice or the print its reads narrowed it to. */
  private withPrintChoice(view: ScanTrack, track: Track, options: Required<PrintChoiceOptions>): ScanTrack {
    const tally = track.printTally ?? null;
    if (track.cardId === null || !tally) return view;
    const representative = track.printId ?? track.cardId;
    const ranks = this.game !== null ? this.printRanks.get(this.game) : undefined;
    let rankMap: Map<string, number> | null = null;
    if (ranks) {
      rankMap = this.rankMaps.get(ranks) ?? new Map(Object.entries(ranks));
      this.rankMaps.set(ranks, rankMap);
    }
    const outcome = printChoiceOf({
      representative,
      tally,
      ranks: rankMap,
      narrowLanguage: options.narrowLanguage,
      rule: this.printChoiceRule,
      alwaysAsk: options.alwaysAsk,
    });
    const named: ScanTrack = { ...view, artGroup: tally.group };
    if (outcome.printChoice) return { ...named, printChoice: outcome.printChoice };
    if (outcome.printId === representative) return named;
    return {
      ...named,
      cardId: outcome.cardId ?? track.cardId,
      printId: outcome.printId,
      voted: { cardId: track.cardId, printId: track.printId },
    };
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
    this.settlePrintChecks();
    for (const [timestamp, pending] of this.pendingDetections) {
      clearTimeout(pending.timer);
      pending.resolve([]);
      this.pendingDetections.delete(timestamp);
    }
  }
}
