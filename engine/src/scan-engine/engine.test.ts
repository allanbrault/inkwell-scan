import { describe, expect, test } from 'bun:test';
import type { Detection } from '../detection-types';
import { ScanEngine, cropOrigin, frameQuad, withOccluders, type ScanEngineWorkers } from './engine';

/** A worker stand-in: records what it is sent, answers through `reply`. */
class FakeWorker {
  onmessage: ((event: MessageEvent) => void) | null = null;
  sent: Array<Record<string, unknown>> = [];
  terminated = false;
  constructor(private answer: (message: Record<string, unknown>, worker: FakeWorker) => void) {}
  postMessage(message: Record<string, unknown>): void {
    this.sent.push(message);
    queueMicrotask(() => this.answer(message, this));
  }
  reply(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent);
  }
  terminate(): void {
    this.terminated = true;
  }
}

function detection(id: string, x: number, score = 0.9): Detection {
  return { id, bbox: { x, y: 100, width: 100, height: 140 }, score, imageData: {} as ImageData };
}

/** A detector that finds `boxes` in every frame and a recognizer that names each by `names`. */
function fakeWorkers(boxes: () => Detection[], names: (detection: Detection) => string | null) {
  const made: { detector?: FakeWorker; recognizers: Array<{ kind: string; worker: FakeWorker }> } = { recognizers: [] };
  const workers: ScanEngineWorkers = {
    detector: () => {
      made.detector = new FakeWorker((message, worker) => {
        if (message.command === 'load_model') worker.reply({ type: 'status', status: 'model_loaded', backend: 'wasm' });
        if (message.command === 'process_frame') worker.reply({ type: 'detections', detections: boxes(), timestamp: message.timestamp });
      });
      return made.detector as unknown as Worker;
    },
    recognizer: (kind) => {
      const worker = new FakeWorker((message, self) => {
        if (message.command === 'initialize') self.reply({ type: 'status', status: 'ready' });
        if (message.command === 'process_detection') {
          const sent = message.detection as Detection;
          const cardId = names(sent);
          self.reply(cardId
            ? { type: 'recognized_card', detectionId: sent.id, cardId, distance: 0.1 }
            : { type: 'status', status: 'processed_detection', detectionId: sent.id, success: false, details: { reason: 'no_match' } });
        }
      });
      made.recognizers.push({ kind, worker });
      return worker as unknown as Worker;
    },
  };
  return { workers, made };
}

const frame = () => new ArrayBuffer(640 * 480 * 4);

describe('ScanEngine', () => {
  test('tracks, names and votes cards across scans', async () => {
    const { workers, made } = fakeWorkers(
      () => [detection('a', 10), detection('b', 300)],
      (sent) => (sent.bbox.x < 200 ? 'card-a' : null),
    );
    const engine = new ScanEngine({ workers });
    await engine.setGame('lorcana', { recognizer: 'embedding', bankVariant: 'zeroshot' });
    expect(made.recognizers[0]!.kind).toBe('embedding');
    expect(made.recognizers[0]!.worker.sent[0]).toMatchObject({ command: 'initialize', gameId: 'lorcana', bankVariant: 'zeroshot' });

    const first = await engine.scan(frame(), 640, 480);
    expect(first.tracks.map((track) => track.cardId).sort()).toEqual(['card-a', null]);
    expect(first.recognitions).toHaveLength(2);
    // Each recognition carries its own id, never the detector's.
    expect(new Set(first.recognitions.map((recognition) => recognition.detection.id)).size).toBe(2);

    const second = await engine.scan(frame(), 640, 480);
    // Same cards, same tracks; the named one is not re-recognized at once.
    expect(second.tracks.map((track) => track.id).sort()).toEqual(first.tracks.map((track) => track.id).sort());
    expect(second.recognitions.every((recognition) => recognition.cardId === null)).toBe(true);
    engine.dispose();
  });

  test('filter keeps detections out of tracking and recognition', async () => {
    const { workers } = fakeWorkers(() => [detection('a', 10), detection('b', 300)], () => 'card');
    const engine = new ScanEngine({ workers });
    await engine.setGame('mtg', { recognizer: 'hash' });
    const result = await engine.scan(frame(), 640, 480, { filter: (found) => found.bbox.x > 200 });
    expect(result.tracks).toHaveLength(1);
    expect(result.tracks[0]!.bbox.x).toBe(300);
    engine.dispose();
  });

  test('a recognizer switch replaces the worker and forgets the tracks', async () => {
    const { workers, made } = fakeWorkers(() => [detection('a', 10)], () => 'card');
    const engine = new ScanEngine({ workers });
    await engine.setGame('pokemon', { recognizer: 'embedding', bankVariant: 'zeroshot' });
    await engine.scan(frame(), 640, 480);
    await engine.setGame('pokemon', { recognizer: 'hash' });
    expect(made.recognizers.map((entry) => entry.kind)).toEqual(['embedding', 'hash']);
    expect(made.recognizers[0]!.worker.terminated).toBe(true);
    const result = await engine.scan(frame(), 640, 480);
    expect(result.recognitions).toHaveLength(1); // a fresh track, named again
    engine.dispose();
  });

  test('a lazy detector starts with the first scan, never for recognize()', async () => {
    const { workers, made } = fakeWorkers(() => [], () => 'card-x');
    const engine = new ScanEngine({ workers, lazyDetector: true });
    await engine.setGame('lorcana', { recognizer: 'embedding' });
    const named = await engine.recognize(detection('fixed-1', 0));
    expect(named.cardId).toBe('card-x');
    expect(made.detector).toBeUndefined();
    await engine.scan(frame(), 640, 480);
    expect(made.detector).toBeDefined();
    engine.dispose();
  });

  test('forget() makes a named track recognized again', async () => {
    let calls = 0;
    const { workers } = fakeWorkers(() => [detection('a', 10)], () => {
      calls++;
      return 'card-a';
    });
    const engine = new ScanEngine({ workers });
    await engine.setGame('lorcana', { recognizer: 'embedding' });
    const first = await engine.scan(frame(), 640, 480);
    await engine.scan(frame(), 640, 480);
    expect(calls).toBe(1);
    engine.forget(first.tracks[0]!.id);
    const again = await engine.scan(frame(), 640, 480);
    expect(calls).toBe(2);
    expect(again.tracks[0]!.cardId).toBe('card-a');
    engine.dispose();
  });
});

describe('ScanEngine card backs (worker protocol)', () => {
  /** A recognizer that answers each detection with `answer(id)`, the worker's own message shapes. */
  function backWorkers(answer: (detectionId: string, x: number) => Record<string, unknown>) {
    const { detector } = fakeWorkers(() => [detection('a', 10), detection('b', 300)], () => null).workers;
    const recognizer = () => new FakeWorker((message, self) => {
      if (message.command === 'initialize') self.reply({ type: 'status', status: 'ready' });
      if (message.command === 'process_detection') {
        const sent = message.detection as Detection;
        self.reply(answer(sent.id, sent.bbox.x));
      }
    }) as unknown as Worker;
    const workers: ScanEngineWorkers = { detector, recognizer };
    return { workers };
  }

  const cardBack = (detectionId: string) => ({
    type: 'status', status: 'processed_detection', detectionId, success: false,
    details: { duration: 3, stage: 'recognition', reason: 'card_back', score: 0.58, backScore: 0.83, message: 'best x score 0.580 margin 0.010 back 0.830' },
  });

  test("a 'card_back' answer is a failure the track shows as a back, never a name", async () => {
    const { workers } = backWorkers((id, x) => (x < 200 ? cardBack(id) : { type: 'recognized_card', detectionId: id, cardId: 'card-b', distance: 0.1, score: 0.9, backScore: 0.2 }));
    const engine = new ScanEngine({ workers });
    await engine.setGame('lorcana', { recognizer: 'embedding' });
    for (let i = 0; i < 4; i++) {
      const result = await engine.scan(frame(), 640, 480);
      const back = result.tracks.find((track) => track.bbox.x < 200)!;
      const card = result.tracks.find((track) => track.bbox.x > 200)!;
      expect([back.cardId, back.printId, back.cardBack]).toEqual([null, null, true]);
      expect([card.cardId, card.cardBack]).toEqual(['card-b', false]);
      if (i === 0) {
        const recognition = result.recognitions.find((entry) => entry.trackId === back.id)!;
        expect(recognition).toMatchObject({ cardId: null, failure: 'card_back', score: 0.58, backScore: 0.83 });
        expect(result.recognitions.find((entry) => entry.trackId === card.id)).toMatchObject({ cardId: 'card-b', score: 0.9, backScore: 0.2 });
      }
    }
    engine.dispose();
  });

  test('older answers without scores or backs read as before', async () => {
    const { workers } = backWorkers((id) => ({ type: 'status', status: 'processed_detection', detectionId: id, success: false, details: { reason: 'below_threshold' } }));
    const engine = new ScanEngine({ workers });
    await engine.setGame('lorcana', { recognizer: 'embedding' });
    const result = await engine.scan(frame(), 640, 480);
    for (const recognition of result.recognitions) {
      expect(recognition.failure).toBe('below_threshold');
      expect('score' in recognition || 'backScore' in recognition).toBe(false);
    }
    expect(result.tracks.every((track) => track.cardId === null && !track.cardBack)).toBe(true);
    engine.dispose();
  });

  test('a single-crop recognize() reports a back as its failure', async () => {
    const { workers } = backWorkers((id) => cardBack(id));
    const engine = new ScanEngine({ workers, lazyDetector: true });
    await engine.setGame('lorcana', { recognizer: 'embedding' });
    expect(await engine.recognize(detection('fixed-1', 0))).toMatchObject({ cardId: null, failure: 'card_back' });
    engine.dispose();
  });
});

describe('ScanEngine confirm rule (the bank metadata, through the worker)', () => {
  const rule = { sureTau: 0.6, sureReads: 2, weakReads: 5, source: 'test' };
  const named = (detectionId: string, score: number) => ({ type: 'recognized_card', detectionId, cardId: 'card-a', printId: 'card-a', distance: 1 - score, score, artGroup: 4 });
  const rejected = (detectionId: string) => ({ type: 'status', status: 'processed_detection', detectionId, success: false, details: { reason: 'below_threshold', score: 0.4 } });

  /**
   * One card at x=10. The detector tells a zoomed look (a square crop) from the
   * whole frame by a lower detection score, so the recognizer can answer the
   * two differently. `confirm`: what the embedding worker's `ready` carries.
   */
  function confirmWorkers(confirm: unknown, answer: (detectionId: string, zoomed: boolean, x: number) => Record<string, unknown>, xs: number[] = [10]) {
    const made = { zoomedLooks: 0 };
    const workers: ScanEngineWorkers = {
      detector: () => new FakeWorker((message, worker) => {
        if (message.command === 'load_model') worker.reply({ type: 'status', status: 'model_loaded', backend: 'wasm' });
        if (message.command === 'process_frame') {
          const zoomed = message.width === message.height;
          if (zoomed) made.zoomedLooks++;
          worker.reply({ type: 'detections', detections: xs.map((x, i) => detection(`d${i}`, x, zoomed ? 0.8 : 0.9)), timestamp: message.timestamp });
        }
      }) as unknown as Worker,
      recognizer: (kind) => new FakeWorker((message, self) => {
        if (message.command === 'initialize') self.reply({ type: 'status', status: 'ready', ...(kind === 'embedding' && confirm !== undefined ? { confirm } : {}) });
        if (message.command === 'process_detection') {
          const sent = message.detection as Detection;
          self.reply(answer(sent.id, sent.score < 0.85, sent.bbox.x));
        }
      }) as unknown as Worker,
    };
    return { workers, made };
  }

  async function scansToName(engine: ScanEngine, limit = 10): Promise<number> {
    for (let scan = 1; scan <= limit; scan++) {
      const result = await engine.scan(frame(), 640, 480);
      if (result.tracks[0]?.cardId) return scan;
    }
    return Infinity;
  }

  test('sure reads name a card on the second scan, weak ones on the fifth', async () => {
    for (const [score, scans] of [[0.7, 2], [0.55, 5]] as const) {
      const { workers } = confirmWorkers(rule, (id) => named(id, score));
      const engine = new ScanEngine({ workers });
      await engine.setGame('pokemon', { recognizer: 'embedding' });
      expect(await scansToName(engine)).toBe(scans);
      engine.dispose();
    }
  });

  test('a bank without confirm (or a malformed one) names on the first read, as before', async () => {
    for (const confirm of [undefined, null, { sureTau: 0.6 }]) {
      const { workers } = confirmWorkers(confirm, (id) => named(id, 0.55));
      const engine = new ScanEngine({ workers });
      await engine.setGame('pokemon', { recognizer: 'embedding' });
      expect(await scansToName(engine)).toBe(1);
      engine.dispose();
    }
  });

  test('the hash recognizer never runs the rule', async () => {
    const { workers } = confirmWorkers(rule, (id) => named(id, 0.55));
    const engine = new ScanEngine({ workers });
    await engine.setGame('pokemon', { recognizer: 'embedding' });
    await engine.scan(frame(), 640, 480);
    await engine.setGame('pokemon', { recognizer: 'hash' });
    expect(await scansToName(engine)).toBe(1);
    engine.dispose();
  });

  test('a card only the zoom can read: one vote per scan, so the run is not broken by the whole frame', async () => {
    const { workers, made } = confirmWorkers(rule, (id, zoomed) => (zoomed ? named(id, 0.55) : rejected(id)));
    const engine = new ScanEngine({ workers });
    await engine.setGame('pokemon', { recognizer: 'embedding' });
    // Scan 1: the whole frame rejects it (no zoom yet). Scans 2-6: rejected whole, read zoomed.
    expect(await scansToName(engine)).toBe(1 + rule.weakReads);
    expect(made.zoomedLooks).toBe(rule.weakReads);
    engine.dispose();
  });

  test('a zoom-only card keeps the zoom through its run while another unnamed card waits', async () => {
    // The card at x=10 is read only zoomed (sure); the one at x=300 is never read, and its zoom finds nothing.
    const { workers } = confirmWorkers(rule, (id, zoomed, x) => (zoomed && x < 200 ? named(id, 0.7) : rejected(id)), [10, 300]);
    const engine = new ScanEngine({ workers });
    await engine.setGame('pokemon', { recognizer: 'embedding' });
    let scans = 0;
    for (let scan = 1; scan <= 10 && scans === 0; scan++) {
      const result = await engine.scan(frame(), 640, 480);
      if (result.tracks.find((track) => track.bbox.x < 200)?.cardId) scans = scan;
    }
    // Scan 1: rejected, no zoom yet; the zoom then rotates to whichever waited longest, and keeps the run once it reads one.
    expect(scans).toBeGreaterThan(0);
    expect(scans).toBeLessThanOrEqual(1 + rule.sureReads + 1);
    engine.dispose();
  });

  test('a card the whole frame reads is not also zoomed (one frame never counts twice)', async () => {
    let reads = 0;
    const { workers, made } = confirmWorkers(rule, (id, zoomed) => {
      if (zoomed) return named(id, 0.55);
      // Rejected once (so the track becomes a zoom candidate), then read weakly every scan.
      return reads++ === 0 ? rejected(id) : named(id, 0.55);
    });
    const engine = new ScanEngine({ workers });
    await engine.setGame('pokemon', { recognizer: 'embedding' });
    expect(await scansToName(engine)).toBe(1 + rule.weakReads);
    expect(made.zoomedLooks).toBe(0);
    engine.dispose();
  });
});

describe('frame geometry', () => {
  test('a pose quad is lifted out of its padded crop', () => {
    const found: Detection = {
      ...detection('a', 100),
      quad: [{ x: 10, y: 14 }, { x: 110, y: 14 }, { x: 110, y: 154 }, { x: 10, y: 154 }],
    };
    expect(cropOrigin(found)).toEqual({ x: 90, y: 86 });
    expect(frameQuad(found)![0]).toEqual({ x: 100, y: 100 });
  });

  test('the surer overlapping card is painted over the other, the same card twice is not', () => {
    const quad = (x: number): Detection['quad'] => [{ x: 10, y: 14 }, { x: 110, y: 14 }, { x: 110, y: 154 }, { x: 10, y: 154 }]
      .map((corner) => ({ x: corner.x + x, y: corner.y })) as Detection['quad'];
    const under: Detection = { ...detection('under', 100, 0.6), quad: quad(0) };
    const over: Detection = { ...detection('over', 150, 0.9), quad: quad(-40) };
    expect(withOccluders(under, [under, over]).occluders).toHaveLength(1);
    expect(withOccluders(over, [under, over]).occluders).toBeUndefined();
    const twin: Detection = { ...under, id: 'twin', score: 0.95 };
    expect(withOccluders(under, [under, twin]).occluders).toBeUndefined();
  });
});

describe('ScanEngine print choice (which printing is it?)', () => {
  const confirm = { sureTau: 0.6, sureReads: 3, weakReads: 5 };
  const rule = { delta: 0.03, minReads: 2 };
  const peers = (sm1: number, mcd: number) => [
    { printId: 'mcd-15', cardId: 'mcd-15', score: mcd },
    { printId: 'sm1-24', cardId: 'sm1-24', score: sm1 },
    { printId: 'jp-1', cardId: 'jp-1', score: 0.7 },
  ];
  const ranks = { 'sm1-24': 120, 'mcd-15': 160, 'jp-1': 2_000_118 };

  /**
   * One card at x=10, always named as its representative sm1-24 (group 3300).
   * `extras`: whether the recognizer also sends what a print-choice worker
   * sends (the rule in `ready`, artPeers on every read) whatever it was asked.
   */
  function printWorkers(reads: Array<[number, number]>, extras: boolean) {
    let n = 0;
    const recognizers: FakeWorker[] = [];
    const workers: ScanEngineWorkers = {
      detector: () => new FakeWorker((message, worker) => {
        if (message.command === 'load_model') worker.reply({ type: 'status', status: 'model_loaded', backend: 'wasm' });
        if (message.command === 'process_frame') worker.reply({ type: 'detections', detections: [detection('d0', 10)], timestamp: message.timestamp });
      }) as unknown as Worker,
      recognizer: () => {
        const worker = new FakeWorker((message, self) => {
          if (message.command === 'initialize') self.reply({ type: 'status', status: 'ready', confirm, ...(extras ? { printChoice: rule } : {}) });
          if (message.command === 'process_detection') {
            const [sm1, mcd] = reads[Math.min(n++, reads.length - 1)]!;
            self.reply({
              type: 'recognized_card', detectionId: (message.detection as Detection).id, cardId: 'sm1-24', printId: 'sm1-24',
              distance: 0.2, score: 0.8, artGroup: 3300, ...(extras ? { artPeers: peers(sm1, mcd) } : {}),
            });
          }
        });
        recognizers.push(worker);
        return worker as unknown as Worker;
      },
    };
    return { workers, recognizers };
  }

  /** A scan result without its clock readings. */
  const stable = (result: Awaited<ReturnType<ScanEngine['scan']>>) => ({
    tracks: result.tracks,
    recognitions: result.recognitions.map(({ durationMs: _, ...rest }) => rest),
  });

  async function run(engine: ScanEngine, scans = 4) {
    const out = [];
    for (let i = 0; i < scans; i++) out.push(stable(await engine.scan(frame(), 640, 480)));
    return out;
  }

  const clearMcd: Array<[number, number]> = [[0.81, 0.88], [0.82, 0.88], [0.80, 0.89]];
  const nearTie: Array<[number, number]> = [[0.85, 0.84], [0.84, 0.85], [0.85, 0.84]];

  test('off (the default): byte for byte today\'s scan, whatever the worker sends, and nothing posted', async () => {
    const today = printWorkers(clearMcd, false);
    const before = new ScanEngine({ workers: today.workers });
    await before.setGame('pokemon', { recognizer: 'embedding' });
    before.setPrintPreference('pokemon', ranks);
    const expected = await run(before);

    const chatty = printWorkers(clearMcd, true);
    const engine = new ScanEngine({ workers: chatty.workers });
    await engine.setGame('pokemon', { recognizer: 'embedding' });
    engine.setPrintPreference('pokemon', ranks);
    engine.setPrintChoice('pokemon', false); // off when it was never on: a no-op
    expect(await run(engine)).toEqual(expected);
    expect(expected[2]!.tracks[0]).toMatchObject({ cardId: 'sm1-24', printId: 'sm1-24' });
    for (const result of expected) {
      for (const track of result.tracks) expect(Object.keys(track).sort()).toEqual(['bbox', 'cardBack', 'cardId', 'detection', 'id', 'printId', 'tried']);
      for (const recognition of result.recognitions) expect('artPeers' in recognition).toBe(false);
    }
    const commands = (worker: FakeWorker) => worker.sent.map((message) => message.command);
    expect(commands(chatty.recognizers[0]!)).toEqual(commands(today.recognizers[0]!));
    expect(commands(chatty.recognizers[0]!)).not.toContain('set_print_choice');
    before.dispose();
    engine.dispose();
  });

  test('on: a clear read names the print the reads point to, keeping the vote\'s name in `voted`', async () => {
    const { workers, recognizers } = printWorkers(clearMcd, true);
    const engine = new ScanEngine({ workers });
    engine.setPrintChoice('pokemon', true);
    await engine.setGame('pokemon', { recognizer: 'embedding' });
    engine.setPrintPreference('pokemon', ranks);
    expect(recognizers[0]!.sent.find((message) => message.command === 'set_print_choice')).toEqual({ command: 'set_print_choice', gameId: 'pokemon', on: true });
    const results = await run(engine, 3);
    expect(results[1]!.tracks[0]!.cardId).toBeNull(); // the confirm run is still going
    expect(results[2]!.tracks[0]).toMatchObject({ cardId: 'mcd-15', printId: 'mcd-15', artGroup: 3300, voted: { cardId: 'sm1-24', printId: 'sm1-24' } });
    expect(results[2]!.tracks[0]!.printChoice).toBeUndefined();
    engine.dispose();
  });

  test('on: a near tie keeps the representative and asks, in release order', async () => {
    const { workers } = printWorkers(nearTie, true);
    const engine = new ScanEngine({ workers });
    await engine.setGame('pokemon', { recognizer: 'embedding' });
    engine.setPrintPreference('pokemon', ranks);
    engine.setPrintChoice('pokemon', true);
    const track = (await run(engine, 3))[2]!.tracks[0]!;
    expect([track.cardId, track.printId, track.artGroup, track.voted]).toEqual(['sm1-24', 'sm1-24', 3300, undefined]);
    expect(track.printChoice!.reason).toBe('nearTie');
    expect(track.printChoice!.reads).toBe(3);
    expect(track.printChoice!.candidates.map((candidate) => candidate.printId)).toEqual(['sm1-24', 'mcd-15']);
    engine.dispose();
  });

  test('on: "always ask" with the automatic language asks the whole group; off again stops it', async () => {
    const { workers, recognizers } = printWorkers(clearMcd, true);
    const engine = new ScanEngine({ workers });
    await engine.setGame('pokemon', { recognizer: 'embedding' });
    engine.setPrintPreference('pokemon', ranks);
    engine.setPrintChoice('pokemon', true, { alwaysAsk: true, narrowLanguage: false });
    const track = (await run(engine, 3))[2]!.tracks[0]!;
    expect(track.printChoice!.reason).toBe('samePicture');
    expect(track.printChoice!.candidates.map((candidate) => candidate.printId)).toEqual(['sm1-24', 'mcd-15', 'jp-1']);
    engine.setPrintChoice('pokemon', false);
    expect(recognizers[0]!.sent.filter((message) => message.command === 'set_print_choice').map((message) => message.on)).toEqual([true, false]);
    const after = (await run(engine, 1))[0]!.tracks[0]!;
    expect('printChoice' in after || 'artGroup' in after).toBe(false);
    engine.dispose();
  });

  test('the setting is sent again to a restarted recognition worker, and never to the hash matcher', async () => {
    const { workers, recognizers } = printWorkers(clearMcd, true);
    const engine = new ScanEngine({ workers });
    engine.setPrintChoice('pokemon', true);
    await engine.setGame('pokemon', { recognizer: 'hash' });
    expect(recognizers[0]!.sent.some((message) => message.command === 'set_print_choice')).toBe(false);
    await engine.setGame('pokemon', { recognizer: 'embedding' });
    expect(recognizers[1]!.sent.filter((message) => message.command === 'set_print_choice')).toHaveLength(1);
    engine.dispose();
  });
});

describe('checkPrint (the precise check, run in the recognition worker)', () => {
  const printCheck = { alpha: 25, bSet: 27, qmin: 0.6, gmin: 0.5, autoGuard: 0.5, pStar: 0.97, autoLayouts: ['left'], pAuto: 0.8 };
  const outcome = { probabilities: [0.1, 0.9], autoIndex: 1, guessIndex: null };
  const check = { photo: null, references: [null, null], scores: [0.6, 0.62], setNumber: { x: 0, y: 0.9, w: 0.5, h: 0.09 }, layout: 'left' };

  /** A recognizer whose `ready` carries `rule`, answering print_check with `outcome` unless `silent`. */
  function checkWorkers(rule: unknown, silent = false) {
    const made: FakeWorker[] = [];
    const workers: ScanEngineWorkers = {
      detector: () => new FakeWorker(() => {}) as unknown as Worker,
      recognizer: (kind) => {
        const worker = new FakeWorker((message, self) => {
          if (message.command === 'initialize') self.reply({ type: 'status', status: 'ready', ...(kind === 'embedding' && rule !== undefined ? { printCheck: rule } : {}) });
          if (message.command === 'print_check' && !silent) self.reply({ type: 'print_check_result', requestId: message.requestId, outcome });
        });
        made.push(worker);
        return worker as unknown as Worker;
      },
    };
    return { workers, made };
  }

  test('the bank rule is read from ready, and the outcome comes back for its request', async () => {
    const { workers, made } = checkWorkers(printCheck);
    const engine = new ScanEngine({ workers, lazyDetector: true });
    await engine.setGame('pokemon', { recognizer: 'embedding' });
    expect(engine.printCheckRule?.pAuto).toBe(0.8);
    expect(await engine.checkPrint(check)).toEqual(outcome as never);
    const sent = made.at(-1)!.sent.find((m) => m.command === 'print_check')!;
    expect(sent.check).toEqual(check);
    expect(typeof sent.requestId).toBe('string');
    engine.dispose();
  });

  test('no rule (none, malformed, or the hash matcher): null without asking the worker', async () => {
    for (const rule of [undefined, { alpha: 1 }]) {
      const { workers, made } = checkWorkers(rule);
      const engine = new ScanEngine({ workers, lazyDetector: true });
      await engine.setGame('pokemon', { recognizer: 'embedding' });
      expect(engine.printCheckRule).toBeNull();
      expect(await engine.checkPrint(check)).toBeNull();
      expect(made.at(-1)!.sent.some((m) => m.command === 'print_check')).toBe(false);
      engine.dispose();
    }
    const { workers } = checkWorkers(printCheck);
    const engine = new ScanEngine({ workers, lazyDetector: true });
    await engine.setGame('mtg', { recognizer: 'hash' });
    expect(engine.printCheckRule).toBeNull();
    expect(await engine.checkPrint(check)).toBeNull();
    engine.dispose();
  });

  test('a request carrying its own rule is sent even when the bank has none', async () => {
    const { workers, made } = checkWorkers(undefined);
    const engine = new ScanEngine({ workers, lazyDetector: true });
    await engine.setGame('pokemon', { recognizer: 'embedding' });
    expect(engine.printCheckRule).toBeNull();
    expect(await engine.checkPrint({ ...check, rule: printCheck })).toEqual(outcome as never);
    expect((made.at(-1)!.sent.find((m) => m.command === 'print_check')!.check as { rule: unknown }).rule).toEqual(printCheck);
    engine.dispose();
  });

  test('the look that named a card (quarterTurns) reaches recognize() and scan()', async () => {
    const workers: ScanEngineWorkers = {
      detector: () => new FakeWorker((message, worker) => {
        if (message.command === 'load_model') worker.reply({ type: 'status', status: 'model_loaded', backend: 'wasm' });
        if (message.command === 'process_frame') worker.reply({ type: 'detections', detections: [detection('a', 10)], timestamp: message.timestamp });
      }) as unknown as Worker,
      recognizer: () => new FakeWorker((message, self) => {
        if (message.command === 'initialize') self.reply({ type: 'status', status: 'ready' });
        if (message.command === 'process_detection') {
          const sent = message.detection as Detection;
          self.reply({ type: 'recognized_card', detectionId: sent.id, cardId: 'card-a', printId: 'card-a', distance: 0.1, score: 0.9, quarterTurns: 2 });
        }
      }) as unknown as Worker,
    };
    const engine = new ScanEngine({ workers });
    await engine.setGame('pokemon', { recognizer: 'embedding' });
    expect((await engine.recognize(detection('x', 10))).quarterTurns).toBe(2);
    const result = await engine.scan(frame(), 640, 480);
    expect(result.recognitions.map((r) => r.quarterTurns)).toEqual([2]);
    engine.dispose();
  });

  test('a check in flight settles null when the worker is replaced or the engine disposed', async () => {
    const { workers } = checkWorkers(printCheck, true);
    const engine = new ScanEngine({ workers, lazyDetector: true });
    await engine.setGame('pokemon', { recognizer: 'embedding' });
    const replaced = engine.checkPrint(check);
    await engine.setGame('pokemon', { recognizer: 'hash' });
    expect(await replaced).toBeNull();
    await engine.setGame('pokemon', { recognizer: 'embedding' });
    const disposed = engine.checkPrint(check);
    engine.dispose();
    expect(await disposed).toBeNull();
    expect(await engine.checkPrint(check)).toBeNull();
  });
});
