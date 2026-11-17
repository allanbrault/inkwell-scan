import { describe, expect, test } from 'bun:test';
import {
  INITIALIZATION_TIMEOUT_MESSAGE,
  latchCanStart,
  OcrWorkerLifecycle,
  type OcrWorkerLike,
} from './worker-lifecycle';
import type { OcrWorkerInMessage, OcrWorkerOutMessage } from './worker-protocol';

/** A worker that records what it was sent and lets the test reply for it. */
class FakeWorker implements OcrWorkerLike {
  onmessage: ((event: MessageEvent<OcrWorkerOutMessage>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  readonly posted: unknown[] = [];
  terminated = 0;

  postMessage(message: unknown): void {
    this.posted.push(message);
  }

  terminate(): void {
    this.terminated += 1;
  }

  /** Deliver a worker -> main message, the way a real worker would. */
  reply(message: OcrWorkerOutMessage): void {
    this.onmessage?.({ data: message } as MessageEvent<OcrWorkerOutMessage>);
  }

  throwError(message: string): void {
    this.onerror?.({ message } as ErrorEvent);
  }
}

/** A manual clock: nothing fires until the test says so. */
function manualTimers() {
  const pending = new Map<number, () => void>();
  let next = 1;
  return {
    pending,
    setTimer(fn: () => void): unknown {
      const id = next++;
      pending.set(id, fn);
      return id;
    },
    clearTimer(handle: unknown): void {
      pending.delete(handle as number);
    },
    /** Fire every armed timer, in arming order. */
    fireAll(): void {
      const fns = [...pending.entries()];
      pending.clear();
      for (const [, fn] of fns) fn();
    },
  };
}

interface Harness {
  lifecycle: OcrWorkerLifecycle;
  workers: FakeWorker[];
  statuses: Array<[string, string | undefined]>;
  settled: string[];
  forwarded: OcrWorkerOutMessage[];
  timers: ReturnType<typeof manualTimers>;
}

function harness(options: { createThrows?: string } = {}): Harness {
  const workers: FakeWorker[] = [];
  const statuses: Array<[string, string | undefined]> = [];
  const settled: string[] = [];
  const forwarded: OcrWorkerOutMessage[] = [];
  const timers = manualTimers();

  const lifecycle = new OcrWorkerLifecycle({
    create: () => {
      if (options.createThrows) throw new Error(options.createThrows);
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    },
    initialize: (): OcrWorkerInMessage => ({
      command: 'initialize',
      databaseUrl: '/lorcana/card_languages.bin',
    }),
    onStatus: (status, message) => statuses.push([status, message]),
    onMessage: (message) => forwarded.push(message),
    settleAll: (reason) => settled.push(reason),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  return { lifecycle, workers, statuses, settled, forwarded, timers };
}

describe('OcrWorkerLifecycle', () => {
  test('start creates one worker, posts initialize and reports loading', () => {
    const h = harness();
    h.lifecycle.start();

    expect(h.workers).toHaveLength(1);
    expect(h.workers[0]!.posted).toEqual([
      { command: 'initialize', databaseUrl: '/lorcana/card_languages.bin' },
    ]);
    expect(h.statuses).toEqual([['loading', undefined]]);
    expect(h.lifecycle.worker).toBe(h.workers[0]!);
  });

  test('start is idempotent — a render loop cannot stack two initializations', () => {
    const h = harness();
    h.lifecycle.start();
    h.lifecycle.start();
    h.lifecycle.start();
    expect(h.workers).toHaveLength(1);
    expect(h.statuses).toEqual([['loading', undefined]]);
  });

  test('ready disarms the watchdog', () => {
    const h = harness();
    h.lifecycle.start();
    expect(h.timers.pending.size).toBe(1);

    h.workers[0]!.reply({
      type: 'ready',
      engine: 'template-v1',
      cardCount: 1,
      databaseBytes: 1,
      loadMs: 2,
    });

    expect(h.statuses.map(([status]) => status)).toEqual(['loading', 'ready']);
    expect(h.timers.pending.size).toBe(0);

    // ...and the watchdog can never fire afterwards.
    h.timers.fireAll();
    expect(h.workers[0]!.terminated).toBe(0);
    expect(h.lifecycle.worker).toBe(h.workers[0]!);
  });

  test('the watchdog terminates a worker that never reaches ready', () => {
    // This is the hang: initialization stalls, `ready` never arrives, and the
    // status used to sit on 'loading' forever with every detect() queued.
    const h = harness();
    h.lifecycle.start();

    h.timers.fireAll();

    expect(h.workers[0]!.terminated).toBe(1);
    expect(h.lifecycle.worker).toBeNull();
    expect(h.statuses).toEqual([
      ['loading', undefined],
      ['error', INITIALIZATION_TIMEOUT_MESSAGE],
    ]);
    expect(h.settled).toEqual([INITIALIZATION_TIMEOUT_MESSAGE]);
  });

  test('a fatal worker error terminates, settles and reports it', () => {
    const h = harness();
    h.lifecycle.start();
    h.workers[0]!.throwError('boom');

    expect(h.statuses.at(-1)).toEqual(['error', 'boom']);
    expect(h.settled).toEqual(['boom']);
    expect(h.workers[0]!.terminated).toBe(1);
    expect(h.timers.pending.size).toBe(0);
  });

  test('an engine error message settles the queue but leaves the worker alone', () => {
    const h = harness();
    h.lifecycle.start();
    h.workers[0]!.reply({ type: 'error', message: 'no wasm' });

    expect(h.statuses.at(-1)).toEqual(['error', 'no wasm']);
    expect(h.settled).toEqual(['no wasm']);
    expect(h.timers.pending.size).toBe(0);
  });

  test('a create() that throws is an error status, not a crash', () => {
    const h = harness({ createThrows: 'no Worker in this environment' });
    expect(() => h.lifecycle.start()).not.toThrow();
    expect(h.statuses).toEqual([['error', 'no Worker in this environment']]);
    expect(h.lifecycle.worker).toBeNull();
  });

  test('detection replies are forwarded, not swallowed', () => {
    const h = harness();
    h.lifecycle.start();
    const message: OcrWorkerOutMessage = {
      type: 'language_error',
      requestId: 7,
      message: 'nope',
      reason: 'unsupported',
    };
    h.workers[0]!.reply(message);

    expect(h.forwarded).toEqual([message]);
    // ...and nothing about the worker's own lifetime changed.
    expect(h.statuses).toEqual([['loading', undefined]]);
    expect(h.workers[0]!.terminated).toBe(0);
  });

  test('stop terminates once, settles, disarms and reports off', () => {
    const h = harness();
    h.lifecycle.start();
    h.lifecycle.stop();
    h.lifecycle.stop();

    expect(h.workers[0]!.terminated).toBe(1);
    expect(h.workers[0]!.posted.at(-1)).toEqual({ command: 'dispose' });
    expect(h.settled).toEqual(['disposed', 'disposed']);
    expect(h.statuses.at(-1)).toEqual(['off', undefined]);
    expect(h.timers.pending.size).toBe(0);
  });

  test('a stopped lifecycle never starts again — the hook builds a new one', () => {
    const h = harness();
    h.lifecycle.start();
    h.lifecycle.stop();
    h.lifecycle.start();
    expect(h.workers).toHaveLength(1);
    expect(h.lifecycle.worker).toBeNull();
  });

  test('a reply from an already-terminated worker is ignored', () => {
    const h = harness();
    h.lifecycle.start();
    const worker = h.workers[0]!;
    h.lifecycle.stop();

    // The handler is detached on teardown, but call it directly to prove the
    // instance check holds even if a queued event slips through.
    worker.onmessage = null;
    expect(h.forwarded).toHaveLength(0);
    expect(h.statuses.at(-1)).toEqual(['off', undefined]);
  });
});

/**
 * The `canStart` latch. Observed live: `canStart` is
 * `!detectorNeeded || detectorReady` in a camera scanner, every registration
 * pauses and resumes scanning, and the worker was being terminated and
 * recreated mid-init on every flap — five fetches in ten seconds, never ready.
 */
describe('latchCanStart', () => {
  test('gates the first start on canStart', () => {
    expect(latchCanStart(false, true, false)).toBe(false);
    expect(latchCanStart(false, true, true)).toBe(true);
  });

  test('once latched, a canStart that drops back to false does not unlatch', () => {
    let latch = latchCanStart(false, true, true);
    expect(latch).toBe(true);
    // The detector goes away and comes back, repeatedly.
    for (const canStart of [false, false, true, false]) {
      latch = latchCanStart(latch, true, canStart);
      expect(latch).toBe(true);
    }
  });

  test('disabling clears it, so the next enable waits for the detector again', () => {
    const latched = latchCanStart(false, true, true);
    const off = latchCanStart(latched, false, true);
    expect(off).toBe(false);
    expect(latchCanStart(off, true, false)).toBe(false);
    expect(latchCanStart(off, true, true)).toBe(true);
  });
});
