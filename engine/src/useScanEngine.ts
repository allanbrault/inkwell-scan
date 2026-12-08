'use client';

/**
 * The scan engine (scan-engine/engine.ts) driven from a live <video> or
 * <canvas>: a captured screen, a camera. A browser extension can drive the
 * same engine from a video frame, so every surface finds, tracks, names and
 * votes cards the same way.
 *
 * Every `intervalMs` the source's current frame is copied out (scaled down to
 * MAX_SCAN_DIMENSION on its long side) and scanned whole. What comes back is
 * the engine's tracks, published in the shapes the pages already consumed from
 * useDetector + useCardRecognizer:
 *
 *   detections         one per live track, id `track-<n>` (stable for as long
 *                      as the card stays put), bbox and outline in SOURCE
 *                      pixels; `imageData` and `quad` stay in the crop's own
 *                      coordinates, as the detector made them
 *   detectionCardMap   track id -> the track's voted card
 *   recognizedCards    one entry per card, its timestamp refreshed whenever a
 *                      recognition confirms it on some track
 *   detectionPipeline  per track, the last recognition's outcome (the debug
 *                      blocks' tally and the registration guard read it)
 *   proposals          the crop that produced each card id (recognition-proposals.ts)
 *
 * Which recognizer: the learned one over the game's trained bank, else over
 * its zero-shot bank, else the hash (recognizer-engine.ts findEmbeddingBank);
 * `preferHash` is a privileged user's explicit choice. Nothing starts until the
 * bank probe has answered.
 *
 * The engine is built on the first `enabled` and kept while the page is
 * mounted (pausing a scan never reloads the models); a profile change builds a
 * new one, since the detector worker loads exactly one model.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { DetectorStats } from './debug-metrics';
import { createDetectorStats } from './debug-metrics';
import { transformOutline } from './detection-outline';
import type { Detection } from './detection-types';
import type { EmbeddingBankVariant } from './game-assets';
import { findEmbeddingBank, type RecognizerEngine } from './recognizer-engine';
import { RecognitionProposalStore, type RecognitionProposal } from './recognition-proposals';
import { DEFAULT_SCANNER_PROFILE, type ScannerProfile } from './scanner-profiles';
import { ScanEngine, type PrintChoice, type PrintChoiceOptions, type ScanRecognition, type ScanTrack, type ScanTuning } from './scan-engine/engine';
import { SCAN_CORE_WORKERS } from './scan-engine/workers';
import type { PrintCheckOutcome, PrintCheckRequest } from './print-check';
import type { DetectionPipelineEntry, RecognitionSubstageState } from './useCardRecognizer';

/** Frames are scaled down to this on their long side: 1080p is scanned as is, 4K at half size. */
export const MAX_SCAN_DIMENSION = 1920;
/** Pipeline entries kept (the debug tally drops what the map no longer holds). */
const MAX_PIPELINE_ENTRIES = 200;
const MAX_RECOGNIZED_CARDS = 50;
const IDLE_POLL_MS = 100;

export interface UseScanEngineOptions {
  gameId: string;
  /** Scan while true. The engine itself is built on the first `true` and kept. */
  enabled: boolean;
  profile?: ScannerProfile;
  /** Shortest time from one scan's start to the next one's. */
  intervalMs?: number;
  /** A privileged user's choice of the hash matcher over the learned recognizer. */
  preferHash?: boolean;
  /** Recognize the card nearest the frame centre first (a camera aimed at one card). */
  focusCenter?: boolean;
  /** Only detections this accepts are tracked (SOURCE pixels). Read on every scan. */
  filter?: ((detection: Detection) => boolean) | null;
  /** A set filter: a card outside it reads as not recognized. */
  allowedCardIds?: string[] | null;
  /**
   * Crops the caller cut itself, recognized one by one instead of scanning
   * (a scanner's fixed capture box). Each new id is recognized once.
   */
  externalDetections?: Detection[] | null;
  tuning?: Partial<ScanTuning>;
  /** Recognitions per scan in place of the tuning's; read on every scan, so changing it never rebuilds the engine. */
  recognitionBudget?: number;
  /**
   * Which printing to name for an artwork printed several times, for this
   * game in the scan language (ScanEngine.setPrintPreference; the host app
   * supplies the ranks). Null or absent: whichever print matched.
   */
  printPreference?: Record<string, number> | null;
  /**
   * Ask which printing a card is when its reads cannot tell the prints of its
   * picture apart (ScanEngine.setPrintChoice): true or the options turn it on
   * for this game, false turns it off. Absent: never touched (off by default),
   * so a surface that does not use it scans exactly as before.
   */
  printChoice?: boolean | PrintChoiceOptions | null;
}

/** Where the last scan's time went, in milliseconds (the scanner's timings readout). */
export interface ScanTimings {
  /** Copying the frame out of the video and scaling it down. */
  captureMs: number;
  /** The detector, zoomed second looks excluded. */
  detectMs: number;
  /** Recognition and the zoomed second looks. */
  recognizeMs: number;
  /** Recognitions the scan ran. */
  recognitions: number;
  /** The scanned frame, after scaling. */
  width: number;
  height: number;
}

export interface RecognizedCardEntry {
  cardId: string;
  timestamp: number;
  detectionId: string;
  /** Only under `printChoice`: the track's print, picture group and print choice (ScanTrack's). */
  printId?: string | null;
  artGroup?: number;
  printChoice?: PrintChoice;
}

export interface UseScanEngineResult {
  detections: Detection[];
  tracks: ScanTrack[];
  detectionCardMap: Map<string, string>;
  recognizedCards: RecognizedCardEntry[];
  detectionPipeline: Map<string, DetectionPipelineEntry>;
  getRecognitionProposal: (cardId: string, maxAgeMs?: number) => RecognitionProposal | null;
  /**
   * "Which printing is it?", the precise check (ScanEngine.checkPrint): the
   * card's photo against each candidate printing's catalog picture in the
   * set-number zone. Null when the loaded bank has no `printCheck` rule.
   */
  checkPrint: (check: PrintCheckRequest) => Promise<PrintCheckOutcome | null>;
  /** The recognizer running (null until the bank probe answers), and the bank it reads. */
  recognizer: RecognizerEngine | null;
  bankVariant: EmbeddingBankVariant | null;
  isReady: boolean;
  error: string | null;
  backend: string | null;
  /** Scans completed per second, over the last few. */
  inferenceFps: number;
  /** The last frame scan's timings (null before the first, and while paused). */
  timings: ScanTimings | null;
  /** Forget every card: tracks, matches, proposals. */
  clear: () => void;
  /** Forget what one detection was named; it is recognized again on the next scans. */
  retry: (detectionId: string) => void;
  readStats: () => DetectorStats;
  resetStats: () => void;
}

const trackDetectionId = (trackId: number) => `track-${trackId}`;

function recognizerLabel(recognizer: RecognizerEngine | null, bank: EmbeddingBankVariant | null): string {
  if (recognizer !== 'embedding') return 'Perceptual hash';
  return bank === 'zeroshot' ? 'Learned model (zero-shot)' : 'Learned model';
}

function substage(status: RecognitionSubstageState['status'], durationMs?: number): RecognitionSubstageState {
  return { status, durationMs };
}

/** Fold one recognition into its pipeline entry (a new entry per detection id). */
function pipelineEntry(
  previous: DetectionPipelineEntry | undefined,
  id: string,
  recognition: ScanRecognition,
  cardId: string | null,
  source: string,
  now: number,
): DetectionPipelineEntry {
  const attempts = (previous?.stages.recognition.attempts ?? 0) + 1;
  const ms = recognition.durationMs;
  const cleaningFailed = recognition.failure === 'cleaning_failed';
  const ok = cardId !== null;
  return {
    id,
    createdAt: previous?.createdAt ?? now,
    lastUpdatedAt: now,
    stages: {
      cleaning: { status: cleaningFailed ? 'failed' : 'success', attempts, completedAt: now, durationMs: 0 },
      recognition: cleaningFailed
        ? { status: 'pending', attempts: previous?.stages.recognition.attempts ?? 0 }
        : {
            status: ok ? 'success' : 'failed',
            attempts,
            completedAt: now,
            durationMs: ms,
            lastError: ok ? undefined : recognition.failure,
          },
    },
    recognitionSubstages: {
      hash_generation: substage(cleaningFailed ? 'failed' : 'success'),
      database_search: {
        status: ok ? 'success' : 'failed',
        durationMs: ms,
        metadata: {
          tiers: [{
            name: source,
            key: 'scan_engine',
            durationMs: ms,
            candidatesFound: ok ? 1 : 0,
            matchesAccepted: ok ? 1 : 0,
            status: ok ? 'success' : 'no_matches',
            note: recognition.zoomed ? 'zoomed second look' : undefined,
          }],
        },
      },
      match_selection: {
        status: ok ? 'success' : 'failed',
        metadata: ok ? { bestMatchDistance: recognition.distance, candidates: [{ cardId: cardId!, distance: recognition.distance ?? 0 }] } : undefined,
      },
    },
    cardId: cardId ?? previous?.cardId,
    lastKnownDistance: recognition.distance ?? previous?.lastKnownDistance,
  };
}

/** A detection in source pixels: bbox and outline scaled back, the crop and its quad left as they are. */
function toSource(detection: Detection, id: string, scale: number): Detection {
  if (scale === 1) return { ...detection, id };
  return {
    ...detection,
    id,
    bbox: {
      x: detection.bbox.x / scale,
      y: detection.bbox.y / scale,
      width: detection.bbox.width / scale,
      height: detection.bbox.height / scale,
    },
    outline: detection.outline ? transformOutline(detection.outline, 1 / scale, 0, 0) : undefined,
  };
}

function sourceSize(source: HTMLVideoElement | HTMLCanvasElement): { width: number; height: number } {
  return source instanceof HTMLVideoElement
    ? { width: source.videoWidth, height: source.videoHeight }
    : { width: source.width, height: source.height };
}

export function useScanEngine(
  sourceRef: React.RefObject<HTMLVideoElement | HTMLCanvasElement | null>,
  options: UseScanEngineOptions,
): UseScanEngineResult {
  const {
    gameId,
    enabled,
    profile = DEFAULT_SCANNER_PROFILE,
    intervalMs = 200,
    preferHash = false,
    focusCenter = false,
    tuning,
  } = options;

  const [bank, setBank] = useState<EmbeddingBankVariant | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    setBank(undefined);
    void findEmbeddingBank(gameId).then((found) => {
      if (live) setBank(found);
    });
    return () => {
      live = false;
    };
  }, [gameId]);
  const recognizer: RecognizerEngine | null = bank === undefined ? null : bank === null || preferHash ? 'hash' : 'embedding';

  const [detections, setDetections] = useState<Detection[]>([]);
  const [tracks, setTracks] = useState<ScanTrack[]>([]);
  const [detectionCardMap, setDetectionCardMap] = useState<Map<string, string>>(() => new Map());
  const [recognizedCards, setRecognizedCards] = useState<RecognizedCardEntry[]>([]);
  const [detectionPipeline, setDetectionPipeline] = useState<Map<string, DetectionPipelineEntry>>(() => new Map());
  const [isReady, setIsReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [backend, setBackend] = useState<string | null>(null);
  const [inferenceFps, setInferenceFps] = useState(0);
  const [timings, setTimings] = useState<ScanTimings | null>(null);

  const engineRef = useRef<ScanEngine | null>(null);
  const [engine, setEngine] = useState<ScanEngine | null>(null);
  const proposalsRef = useRef(new RecognitionProposalStore());
  const pipelineRef = useRef(new Map<string, DetectionPipelineEntry>());
  /** Bumped by clear(): a scan that was in flight across it is dropped. */
  const epochRef = useRef(0);
  const scanTimesRef = useRef<number[]>([]);

  // Everything the loop reads on each scan, without restarting it.
  const live = useRef({ enabled, intervalMs, focusCenter, filter: options.filter, allowed: null as Set<string> | null, allowedIds: null as string[] | null | undefined, externalDetections: options.externalDetections, recognizer, bank: bank ?? null, gameId, recognitionBudget: options.recognitionBudget });
  live.current.enabled = enabled;
  live.current.intervalMs = intervalMs;
  live.current.focusCenter = focusCenter;
  live.current.filter = options.filter;
  live.current.externalDetections = options.externalDetections;
  live.current.recognizer = recognizer;
  live.current.bank = bank ?? null;
  live.current.gameId = gameId;
  live.current.recognitionBudget = options.recognitionBudget;
  if (live.current.allowedIds !== options.allowedCardIds) {
    live.current.allowedIds = options.allowedCardIds;
    live.current.allowed = options.allowedCardIds ? new Set(options.allowedCardIds) : null;
  }

  const isAllowed = (cardId: string | null): cardId is string =>
    cardId !== null && (live.current.allowed === null || live.current.allowed.has(cardId));

  // Build the engine on the first `enabled`, one per profile.
  const [engineWanted, setEngineWanted] = useState(false);
  useEffect(() => {
    if (enabled) setEngineWanted(true);
  }, [enabled]);
  const tuningKey = JSON.stringify(tuning ?? {});
  useEffect(() => {
    if (!engineWanted) return;
    setIsReady(false);
    setError(null);
    const created = new ScanEngine({
      workers: SCAN_CORE_WORKERS,
      profileId: profile.id,
      tuning: JSON.parse(tuningKey) as Partial<ScanTuning>,
      // The detector starts with the first frame scan (the fixed box never scans).
      lazyDetector: true,
      onStatus: (status) => {
        if (engineRef.current !== created) return;
        if (status.phase === 'error') setError(status.message);
        if (status.phase === 'ready') {
          setError(null);
          if (status.backend) setBackend(status.backend);
        }
      },
    });
    engineRef.current = created;
    setEngine(created);
    return () => {
      engineRef.current = null;
      setEngine(null);
      created.dispose();
    };
  }, [engineWanted, profile.id, tuningKey]);

  // The game and its recognizer.
  useEffect(() => {
    if (!engine || !recognizer) return;
    engine.setGame(gameId, { recognizer, bankVariant: bank ?? undefined }).then(
      () => {
        if (engineRef.current === engine) setError(null);
      },
      (failure: Error) => {
        if (engineRef.current === engine) setError(failure.message);
      },
    );
  }, [engine, gameId, recognizer, bank]);

  const printPreference = options.printPreference ?? null;
  useEffect(() => {
    engine?.setPrintPreference(gameId, printPreference);
  }, [engine, gameId, printPreference]);

  const printChoice = options.printChoice;
  const printChoiceKey = printChoice === undefined ? undefined : JSON.stringify(printChoice);
  useEffect(() => {
    if (!engine || printChoiceKey === undefined) return;
    const value = JSON.parse(printChoiceKey) as boolean | PrintChoiceOptions | null;
    engine.setPrintChoice(gameId, Boolean(value), typeof value === 'object' && value !== null ? value : {});
  }, [engine, gameId, printChoiceKey]);

  const clear = useCallback(() => {
    epochRef.current++;
    engineRef.current?.reset();
    proposalsRef.current.clear();
    pipelineRef.current = new Map();
    setDetections([]);
    setTracks([]);
    setDetectionCardMap(new Map());
    setRecognizedCards([]);
    setDetectionPipeline(new Map());
  }, []);

  const retry = useCallback((detectionId: string) => {
    const match = /^track-(\d+)$/.exec(detectionId);
    if (match) engineRef.current?.forget(Number(match[1]));
    setDetectionCardMap((previous) => {
      if (!previous.has(detectionId)) return previous;
      const next = new Map(previous);
      next.delete(detectionId);
      return next;
    });
  }, []);

  // A game change empties everything (the tracks hold the old game's ids).
  const firstGame = useRef(true);
  useEffect(() => {
    if (firstGame.current) {
      firstGame.current = false;
      return;
    }
    clear();
  }, [gameId, recognizer, clear]);

  // The loop.
  useEffect(() => {
    if (!engine) return;
    let stopped = false;
    let detectorStarted = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d', { willReadFrequently: true });
    const seenExternal = new Set<string>();

    /**
     * `votedOf`: the card the vote named for the recognition's track, what the
     * recognizer answers when it agrees; `trackOf`: that track, whose cardId
     * is what is reported (under `printChoice`, a print the reads narrowed the
     * vote's name to).
     */
    const record = (recognitions: ScanRecognition[], idOf: (recognition: ScanRecognition) => string, votedOf: (recognition: ScanRecognition) => string | null, trackOf?: (recognition: ScanRecognition) => ScanTrack | undefined) => {
      if (recognitions.length === 0) return;
      const now = Date.now();
      const source = recognizerLabel(live.current.recognizer, live.current.bank);
      const pipeline = new Map(pipelineRef.current);
      const confirmed: RecognizedCardEntry[] = [];
      for (const recognition of recognitions) {
        const id = idOf(recognition);
        const voted = votedOf(recognition);
        const named = isAllowed(recognition.cardId) ? recognition.cardId : null;
        pipeline.delete(id);
        pipeline.set(id, pipelineEntry(pipelineRef.current.get(id), id, recognition, named, source, now));
        const track = trackOf?.(recognition);
        const reported = track?.voted ? track.cardId : voted;
        if (named !== null) {
          // The proposal is the crop that named the card: only when this frame's
          // answer is the voted one, so a lost challenger never lends its pixels.
          if (named === voted) {
            proposalsRef.current.recordDispatch(recognition.detection, now);
            proposalsRef.current.resolve(recognition.detection.id, reported ?? named, now, recognition.quarterTurns);
          }
        }
        if (isAllowed(reported) && named === voted) {
          confirmed.push({
            cardId: reported,
            timestamp: now,
            detectionId: id,
            ...(track?.artGroup !== undefined ? { printId: track.printId, artGroup: track.artGroup } : {}),
            ...(track?.printChoice ? { printChoice: track.printChoice } : {}),
          });
        }
      }
      while (pipeline.size > MAX_PIPELINE_ENTRIES) pipeline.delete(pipeline.keys().next().value!);
      pipelineRef.current = pipeline;
      setDetectionPipeline(pipeline);
      if (confirmed.length) {
        setRecognizedCards((previous) => {
          const next = [...previous];
          for (const entry of confirmed) {
            const index = next.findIndex((card) => card.cardId === entry.cardId);
            if (index >= 0) next[index] = entry;
            else next.push(entry);
          }
          return next.slice(-MAX_RECOGNIZED_CARDS);
        });
      }
    };

    const scanExternal = async (external: Detection[]) => {
      const epoch = epochRef.current;
      for (const detection of external) {
        if (seenExternal.has(detection.id)) continue;
        seenExternal.add(detection.id);
        const sent = { ...detection, id: `${detection.id}:${seenExternal.size}` };
        const started = performance.now();
        const result = await engine.recognize(sent);
        if (stopped || epoch !== epochRef.current) return;
        const recognition: ScanRecognition = { ...result, trackId: -1, detection: sent, zoomed: false, durationMs: performance.now() - started };
        const named = isAllowed(result.cardId) ? result.cardId : null;
        record([recognition], () => detection.id, () => named);
        setDetectionCardMap((previous) => {
          const next = new Map(previous);
          if (named) next.set(detection.id, named);
          else next.delete(detection.id);
          return next;
        });
      }
    };

    const scanFrame = async () => {
      const source = sourceRef.current;
      if (!source || !context) return false;
      const { width: sourceWidth, height: sourceHeight } = sourceSize(source);
      if (!sourceWidth || !sourceHeight) return false;
      if (source instanceof HTMLVideoElement && source.readyState < 2) return false;
      if (!detectorStarted) {
        detectorStarted = true;
        engine.ready.then(
          (detectorBackend) => {
            if (engineRef.current !== engine) return;
            setIsReady(true);
            if (detectorBackend) setBackend(detectorBackend);
          },
          () => {},
        );
      }
      const scale = Math.min(1, MAX_SCAN_DIMENSION / Math.max(sourceWidth, sourceHeight));
      const width = Math.max(1, Math.round(sourceWidth * scale));
      const height = Math.max(1, Math.round(sourceHeight * scale));
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      const captureStarted = performance.now();
      context.drawImage(source, 0, 0, width, height);
      const pixels = context.getImageData(0, 0, width, height).data.buffer as ArrayBuffer;
      const captureMs = performance.now() - captureStarted;

      const epoch = epochRef.current;
      const userFilter = live.current.filter;
      const result = await engine.scan(pixels, width, height, {
        focus: live.current.focusCenter ? { x: width / 2, y: height / 2 } : undefined,
        filter: userFilter ? (detection) => userFilter(toSource(detection, detection.id, scale)) : undefined,
        recognitionBudget: live.current.recognitionBudget,
      });
      if (stopped || epoch !== epochRef.current) return true;
      setTimings({ captureMs, ...result.timings, recognitions: result.recognitions.length, width, height });

      const byId = new Map(result.tracks.map((track) => [track.id, track]));
      record(
        result.recognitions,
        (recognition) => trackDetectionId(recognition.trackId),
        (recognition) => {
          const track = byId.get(recognition.trackId);
          return track ? (track.voted?.cardId ?? track.cardId) : null;
        },
        (recognition) => byId.get(recognition.trackId),
      );
      setTracks(result.tracks);
      setDetections(result.tracks.map((track) => toSource(track.detection, trackDetectionId(track.id), scale)));
      setDetectionCardMap(() => {
        const next = new Map<string, string>();
        for (const track of result.tracks) if (isAllowed(track.cardId)) next.set(trackDetectionId(track.id), track.cardId);
        return next;
      });
      return true;
    };

    let lastWarning = '';
    const tick = async () => {
      // A profile change replaced the engine; the next effect run drives the new one.
      if (stopped || engineRef.current !== engine) return;
      const started = performance.now();
      let scanned = false;
      try {
        if (live.current.enabled && live.current.recognizer) {
          const external = live.current.externalDetections;
          if (external) {
            await scanExternal(external);
          } else {
            scanned = await scanFrame();
          }
        }
      } catch (failure) {
        // A database that failed to load fails every scan until its retry window passes.
        const message = (failure as Error)?.message ?? String(failure);
        if (message !== lastWarning) console.warn('[useScanEngine] scan failed:', failure);
        lastWarning = message;
      }
      if (stopped) return;
      if (scanned) {
        const times = scanTimesRef.current;
        times.push(performance.now());
        while (times.length > 6) times.shift();
        setInferenceFps(times.length > 1 ? ((times.length - 1) * 1000) / (times[times.length - 1]! - times[0]!) : 0);
      }
      const wait = scanned ? Math.max(0, live.current.intervalMs - (performance.now() - started)) : IDLE_POLL_MS;
      timer = setTimeout(() => void tick(), wait);
    };
    void tick();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [engine, sourceRef]);

  // Paused: the boxes of the last scan must not linger on screen.
  useEffect(() => {
    if (enabled) return;
    setDetections([]);
    setTracks([]);
    setInferenceFps(0);
    setTimings(null);
    scanTimesRef.current = [];
  }, [enabled]);

  const checkPrint = useCallback(
    (check: PrintCheckRequest) => (engine ? engine.checkPrint(check) : Promise.resolve(null)),
    [engine],
  );

  const getRecognitionProposal = useCallback(
    (cardId: string, maxAgeMs = 5000) => proposalsRef.current.get(cardId, maxAgeMs, Date.now()),
    [],
  );
  const readStats = useCallback(
    () => engineRef.current?.readStats() ?? createDetectorStats(intervalMs, performance.now()),
    [intervalMs],
  );
  const resetStats = useCallback(() => engineRef.current?.resetStats(), []);

  return {
    detections,
    tracks,
    detectionCardMap,
    recognizedCards,
    detectionPipeline,
    getRecognitionProposal,
    checkPrint,
    recognizer,
    bankVariant: bank ?? null,
    isReady,
    error,
    backend,
    inferenceFps,
    timings,
    clear,
    retry,
    readStats,
    resetStats,
  };
}
