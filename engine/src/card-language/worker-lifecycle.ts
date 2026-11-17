/**
 * The card-language worker's lifetime, with no React in it.
 *
 * `useLanguageDetection.ts` used to own this inline, and two production bugs
 * came out of that — both of them states the hook could enter and never leave,
 * and neither of them reachable by a test, because reproducing either needed a
 * React renderer, a real `Worker` and a 22 MB download. So the rules live here
 * instead, as a small state machine over an injected worker factory and an
 * injected clock, and `worker-lifecycle.test.ts` drives every transition.
 *
 * ## Rule 1: initialization is not allowed to hang
 *
 * The template database is a 1.5 MB file fetched over whatever connection
 * the phone has. If the fetch stalls, `ready` never arrives, `status` stays
 * `'loading'` forever, and the settings sheet lies about it while every
 * `detect()` sits in the queue. So `start()` arms a
 * watchdog: when it fires the worker is terminated, the status becomes
 * `'error'` with a message a human can read, and every outstanding promise is
 * settled. A dead worker that says so is strictly better than a live-looking
 * one that never answers.
 *
 * ## Rule 2: `canStart` gates the FIRST creation and nothing after it
 *
 * `canStart` exists for one reason: not to download the template database
 * while the detector is still pulling its own model down. That is a question about
 * *starting*, and it was wired as a question about *staying alive* — the
 * creation effect simply depended on it, so a `canStart` that went false tore
 * the worker down.
 *
 * In a camera scanner that flag is `!detectorNeeded || detectorReady`, and every
 * registration pauses and resumes scanning; while the detector comes back,
 * `detectorNeeded` is true and `detectorReady` is false. Observed live with
 * `?debug=true`: the worker script was fetched five times in ten seconds,
 * never once reached `ready`, and the tab eventually froze — each init killed
 * mid-download by the next flap.
 *
 * So `canStart` is a **one-way latch**: it gates the first creation, and after
 * that only `enabled` going false, `dispose()`, unmount, a fatal worker error
 * or the watchdog may terminate the worker. Re-enabling after `enabled` went
 * false waits for `canStart` again, because then it is once more a question
 * about starting. {@link latchCanStart} is that latch, isolated so it can be
 * tested as the two-line truth table it is.
 */

import type { OcrWorkerInMessage, OcrWorkerOutMessage } from './worker-protocol';

export type LanguageDetectionStatus = 'off' | 'loading' | 'ready' | 'error';

/**
 * How long initialization may take before the worker is declared dead. Loose
 * on purpose: a cold cache on a slow phone genuinely takes tens of seconds,
 * and this is a backstop against "never", not a performance budget.
 */
export const INITIALIZATION_DEADLINE_MS = 60_000;

export const INITIALIZATION_TIMEOUT_MESSAGE =
  'Card language detection did not finish loading within 60s';

/**
 * The part of `Worker` this module uses. Narrow on purpose: a test supplies a
 * plain object, and nothing here may reach for anything a real worker has and
 * a fake one does not.
 */
export interface OcrWorkerLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  terminate(): void;
  onmessage: ((event: MessageEvent<OcrWorkerOutMessage>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
}

export interface OcrWorkerLifecycleOptions {
  /** Creates the worker. May throw; a throw becomes `'error'`, never a crash. */
  create: () => OcrWorkerLike;
  /** What to send as soon as the worker exists. */
  initialize: () => OcrWorkerInMessage;
  /** Status transitions, in the order they happen. */
  onStatus: (status: LanguageDetectionStatus, message?: string) => void;
  /** Replies this module does not own: `language`, `language_error`, `crops`. */
  onMessage: (message: OcrWorkerOutMessage) => void;
  /** Settle every in-flight detection promise with one reason. */
  settleAll: (reason: string) => void;
  /** Overridable for tests. */
  initializationDeadlineMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/**
 * One worker, from creation to termination. Create one per worker: `start()`
 * is not re-entrant and `stop()` is final for that instance (the hook makes a
 * new lifecycle when it wants a new worker, which is what makes "dispose then
 * re-enable" a clean `'off'` -> `'loading'` rather than a resurrection).
 */
export class OcrWorkerLifecycle {
  private readonly options: OcrWorkerLifecycleOptions;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  private current: OcrWorkerLike | null = null;
  private initTimer: unknown = null;
  private started = false;
  private stopped = false;

  constructor(options: OcrWorkerLifecycleOptions) {
    this.options = options;
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as never));
  }

  /** The live worker, or null before `start()` and after any termination. */
  get worker(): OcrWorkerLike | null {
    return this.current;
  }

  /**
   * Create the worker, wire it up, post `initialize` and arm the watchdog.
   * Idempotent: calling it twice is a no-op, so a render loop cannot stack two
   * database downloads on top of each other.
   */
  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;

    let worker: OcrWorkerLike;
    try {
      worker = this.options.create();
    } catch (error) {
      this.options.onStatus('error', error instanceof Error ? error.message : String(error));
      return;
    }

    this.current = worker;
    this.options.onStatus('loading');

    worker.onmessage = (event: MessageEvent<OcrWorkerOutMessage>) => {
      if (this.current !== worker) return;
      const message = event.data;
      switch (message.type) {
        case 'ready':
          this.disarm();
          this.options.onStatus('ready');
          return;
        case 'error':
          this.disarm();
          this.options.onStatus('error', message.message);
          this.options.settleAll(message.message);
          return;
        default:
          this.options.onMessage(message);
          return;
      }
    };

    worker.onerror = (event: ErrorEvent) => {
      if (this.current !== worker) return;
      const message = event.message || 'Card language worker error';
      this.fail(message);
    };

    this.initTimer = this.setTimer(() => {
      this.initTimer = null;
      if (this.current !== worker) return;
      this.fail(INITIALIZATION_TIMEOUT_MESSAGE);
    }, this.options.initializationDeadlineMs ?? INITIALIZATION_DEADLINE_MS);

    try {
      worker.postMessage(this.options.initialize());
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * Terminate, settle everything and report `'off'`. Idempotent, and final —
   * a stopped lifecycle never starts again.
   */
  stop(reason = 'disposed'): void {
    const wasLive = this.current !== null || this.started;
    this.teardown(reason);
    this.stopped = true;
    if (wasLive) this.options.onStatus('off');
  }

  /** Terminate and report `'error'`: a fatal worker error, or the watchdog. */
  private fail(message: string): void {
    this.teardown(message);
    this.options.onStatus('error', message);
  }

  private teardown(reason: string): void {
    this.disarm();
    this.options.settleAll(reason);
    const worker = this.current;
    this.current = null;
    if (!worker) return;
    worker.onmessage = null;
    worker.onerror = null;
    try {
      worker.postMessage({ command: 'dispose' } satisfies OcrWorkerInMessage);
    } catch {
      // Already gone.
    }
    worker.terminate();
  }

  private disarm(): void {
    if (this.initTimer === null) return;
    this.clearTimer(this.initTimer);
    this.initTimer = null;
  }
}

/**
 * The `canStart` latch (rule 2 in the module header), as a pure function of
 * the previous latch state.
 *
 * - `enabled` false clears it: the next enable is a fresh start and may wait
 *   for the detector again.
 * - otherwise it only ever goes up, so a `canStart` that drops back to false
 *   while the worker is loading cannot tear it down.
 */
export function latchCanStart(previous: boolean, enabled: boolean, canStart: boolean): boolean {
  if (!enabled) return false;
  return previous || canStart;
}
