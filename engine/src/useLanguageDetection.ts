/**
 * React wrapper around `workers/cardLanguageWorker.ts`.
 *
 * Deliberately small. All it owns is the per-request promise and deadline and
 * the React plumbing around them; the worker's own lifetime — creation, the
 * initialization watchdog, the `canStart` latch, termination — lives in
 * `card-language/worker-lifecycle.ts`, where it is testable without a
 * renderer, and the pipeline itself is in `card-language/`, testable without
 * a browser.
 *
 * Three rules it exists to enforce:
 *
 * 1. **The worker is created lazily, and killed only deliberately.** It is
 *    created when the feature is enabled *and* `canStart` — which the caller
 *    computes as "the detector has finished loading, or this mode never loads
 *    one". Fetching the template database while the detection model is still
 *    downloading would only slow the scanner's first frames. But `canStart`
 *    gates only that first creation: once the worker exists, only `enabled`
 *    going false, `dispose()`, unmount, a fatal worker error or the watchdog
 *    may terminate it. (It used to be an effect dependency, which made a
 *    flapping `canStart` restart the download over and over and never reach
 *    ready — see `card-language/worker-lifecycle.ts`, rule 2.)
 * 2. **Every promise settles.** On a reply, on the deadline, on a worker
 *    error, on the initialization watchdog, on dispose, on the feature being
 *    switched off, on unmount. A registration flow that awaits a language that
 *    never arrives is worse than one that gets `unknown`.
 * 3. **The caller's pixels are never transferred.** `detect` copies
 *    `imageData.data` and transfers the copy, so the detection the scanner
 *    still owns (and may re-render or re-recognize) keeps its buffer.
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import type { CardLayout, LanguageDetection, OcrInput } from './card-language/types';
import {
  latchCanStart,
  OcrWorkerLifecycle,
  type LanguageDetectionStatus,
} from './card-language/worker-lifecycle';
import type {
  OcrRequestId,
  OcrWorkerInMessage,
  OcrWorkerOutMessage,
} from './card-language/worker-protocol';
import { getCardLanguagePath } from './game-assets';

/**
 * How long one detection may take before the hook gives up on it. A
 * detection is about ten milliseconds of arithmetic; the deadline is a
 * backstop against a worker that died mid-request, not a budget.
 */
export const DETECTION_DEADLINE_MS = 4_000;

export {
  INITIALIZATION_DEADLINE_MS,
  INITIALIZATION_TIMEOUT_MESSAGE,
} from './card-language/worker-lifecycle';
export type { LanguageDetectionStatus } from './card-language/worker-lifecycle';

export interface LanguageDetectionRequest {
  input: OcrInput;
  /** The identified card; the worker looks its templates up by id. */
  cardId: string;
  layout: CardLayout;
}

export interface UseLanguageDetectionOptions {
  /** The user's opt-in. False tears the worker down and settles everything. */
  enabled: boolean;
  /**
   * "Nothing more important is loading right now." Gates the FIRST creation
   * only; see rule 1 above. Flipping it back to false never kills a worker.
   */
  canStart: boolean;
  /** Which game's template database to load (`game-assets.ts`). */
  game: string;
}

export interface UseLanguageDetectionResult {
  status: LanguageDetectionStatus;
  error?: string;
  /** Never rejects for an unreadable card — it resolves with `language: null`. */
  detect(request: LanguageDetectionRequest): Promise<LanguageDetection>;
  /** Tear the worker down now; a fresh one is created in its place. */
  dispose(): void;
}

interface Pending {
  resolve: (detection: LanguageDetection) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const createWorker = (): Worker =>
  new Worker(new URL('./workers/cardLanguageWorker.ts', import.meta.url), { type: 'module' });

/** Copy the pixels so the transfer never neuters the caller's buffer. */
function copyInput(input: OcrInput): { input: OcrInput; transfer: Transferable[] } {
  const source = input.imageData;
  const data = new Uint8ClampedArray(source.data);
  const imageData = { data, width: source.width, height: source.height };
  const copied: OcrInput =
    input.kind === 'quad'
      ? { kind: 'quad', imageData, quad: input.quad }
      : { kind: 'fixed', imageData };
  return { input: copied, transfer: [data.buffer] };
}

export function useLanguageDetection({
  enabled,
  canStart,
  game,
}: UseLanguageDetectionOptions): UseLanguageDetectionResult {
  const [status, setStatus] = useState<LanguageDetectionStatus>('off');
  const [error, setError] = useState<string | undefined>(undefined);
  /** Bumped by `dispose()` to ask the effect below for a new worker. */
  const [generation, setGeneration] = useState(0);
  /** The one-way `canStart` latch. See rule 1. */
  const [mayStart, setMayStart] = useState(false);

  const lifecycleRef = useRef<OcrWorkerLifecycle | null>(null);
  const pendingRef = useRef<Map<OcrRequestId, Pending>>(new Map());
  const nextIdRef = useRef<OcrRequestId>(1);
  const gameRef = useRef(game);
  gameRef.current = game;

  useEffect(() => {
    setMayStart((previous) => latchCanStart(previous, enabled, canStart));
  }, [enabled, canStart]);

  /** Settle every outstanding promise with one reason and forget them. */
  const settleAll = useCallback((reason: string) => {
    const pending = pendingRef.current;
    if (pending.size === 0) return;
    const entries = [...pending.values()];
    pending.clear();
    for (const entry of entries) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
  }, []);

  /** The replies the lifecycle does not own: one detection settling. */
  const handleReply = useCallback((message: OcrWorkerOutMessage) => {
    switch (message.type) {
      case 'language': {
        const entry = pendingRef.current.get(message.requestId);
        if (!entry) return;
        pendingRef.current.delete(message.requestId);
        clearTimeout(entry.timer);
        entry.resolve(message.detection);
        return;
      }
      case 'language_error': {
        const entry = pendingRef.current.get(message.requestId);
        if (!entry) return;
        pendingRef.current.delete(message.requestId);
        clearTimeout(entry.timer);
        entry.reject(new Error(message.reason));
        return;
      }
      default:
        return;
    }
  }, []);

  useEffect(() => {
    if (!enabled || !mayStart) {
      setStatus('off');
      setError(undefined);
      return;
    }

    // Belt and braces: React always runs the cleanup below (which nulls this
    // ref) before re-running the effect, so this can only fire if something
    // re-entered during a render loop. Two live workers would mean two
    // database downloads racing, which is the exact failure this guards.
    if (lifecycleRef.current) return;

    const lifecycle = new OcrWorkerLifecycle({
      create: createWorker,
      initialize: () => ({
        command: 'initialize',
        databaseUrl: getCardLanguagePath(gameRef.current),
      }),
      onStatus: (next, message) => {
        setStatus(next);
        setError(next === 'error' ? message : undefined);
      },
      onMessage: handleReply,
      settleAll,
    });

    lifecycleRef.current = lifecycle;
    lifecycle.start();

    return () => {
      if (lifecycleRef.current === lifecycle) lifecycleRef.current = null;
      lifecycle.stop('disposed');
    };
  }, [enabled, mayStart, generation, settleAll, handleReply]);

  const detect = useCallback(
    (request: LanguageDetectionRequest): Promise<LanguageDetection> => {
      const worker = lifecycleRef.current?.worker;
      if (!worker) return Promise.reject(new Error('not_ready'));

      const requestId = nextIdRef.current;
      nextIdRef.current += 1;

      const { input, transfer } = copyInput(request.input);

      return new Promise<LanguageDetection>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingRef.current.delete(requestId);
          reject(new Error('timeout'));
        }, DETECTION_DEADLINE_MS);

        pendingRef.current.set(requestId, { resolve, reject, timer });

        const message: OcrWorkerInMessage = {
          command: 'detect_language',
          requestId,
          input,
          cardId: request.cardId,
          layout: request.layout,
        };

        try {
          worker.postMessage(message, transfer);
        } catch (postError) {
          pendingRef.current.delete(requestId);
          clearTimeout(timer);
          reject(postError instanceof Error ? postError : new Error(String(postError)));
        }
      });
    },
    [],
  );

  const dispose = useCallback(() => {
    const lifecycle = lifecycleRef.current;
    lifecycleRef.current = null;
    lifecycle?.stop('disposed');
    // A stopped lifecycle is final, so ask the effect for a fresh one: the
    // hook stays usable and the status goes 'off' -> 'loading'.
    setGeneration((previous) => previous + 1);
  }, []);

  // Unmount: the effect cleanup above already terminates the worker, but a
  // promise created between the last render and teardown would otherwise be
  // left hanging.
  useEffect(() => () => settleAll('disposed'), [settleAll]);

  return error === undefined ? { status, detect, dispose } : { status, error, detect, dispose };
}
