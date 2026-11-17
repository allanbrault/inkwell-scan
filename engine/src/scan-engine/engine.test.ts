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
