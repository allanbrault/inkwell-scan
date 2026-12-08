import type { CompiledModel } from '@litertjs/core';
import cv from '@techstark/opencv-js';
import type { Detection } from '../detection-types';
import { compileModel, isGpuFailure, runModel, webGpuAvailable, type InferenceBackend } from '../litert-runtime';
import { bestBackScore, CARD_BACK_FAILURE, cardBackThreshold, findCardBacks, isCardBack } from '../card-back';
import {
  chooseLook,
  decodeEmbeddingBank,
  embeddingAccept,
  embeddingArtGroup,
  embeddingConfirm,
  embeddingCropMode,
  embeddingPrintCheck,
  embeddingPrintChoice,
  embeddingRotationRetry,
  matchEmbedding,
  preferredPrint,
  matchLook,
  type EmbeddingBank,
  type EmbeddingMatch,
} from '../embedding-bank';
import { boxCrop, rotate90ccw, type RGBAImage } from '../embedding-crop';
import { embeddingModelName, getCardEmbeddingBankPath, type EmbeddingBankVariant } from '../game-assets';
import { paintOccluded } from '../occlusion-mask';
import { CARD_PROCESSING_CONSTANTS, processCardImage, warpQuadToCard } from '../opencv-card-processing';
import { toOrderedQuad } from '../pose-quad';
import {
  buildReferenceGroup,
  parsePrintCheckRule,
  runPrintCheck,
  type PrintCheckRequest,
  type ReferenceGroup,
} from '../print-check';
import { workChannels } from '../print-check/imaging';
import { rectifyForPrintCheck, toPrintCheckWork } from '../print-check/opencv';

/**
 * The learned card recognizer: a drop-in sibling of cardRecognitionWorker.ts
 * that names a card by its embedding instead of its perceptual hash.
 *
 * Same messages in and out, so a caller swaps one worker file for the other:
 *
 *   in   { command: 'initialize', gameId, bankVariant? }   bankVariant: game-assets.ts
 *        { command: 'process_detection', detection }
 *        { command: 'set_print_preference', gameId, ranks }  ranks: { printId: rank } or null
 *        { command: 'set_print_choice', gameId, on }       on: post artPeers for that game's reads
 *        { command: 'print_check', requestId, check }       the precise check (print-check.ts), see PrintCheckRequest
 *   out  { type: 'status', status: 'ready', confirm, printChoice, printCheck }  once the bank and model are loaded
 *            confirm: the bank's first-name rule for the vote (embedding-bank.ts), or null
 *            printChoice: the bank's "which printing" near-tie rule (print-choice.ts), or null
 *            printCheck: the bank's precise-check rule (print-check.ts), or null
 *        { type: 'print_check_result', requestId, outcome, error? }
 *            outcome: PrintCheckOutcome, or null (no rule for the loaded bank, or the check failed: error)
 *        { type: 'recognized_card', detectionId, cardId, distance, score, margin, artGroup, artPeers? }
 *            artGroup: the matched row's same-picture group, what the vote's run agrees on
 *            cardId / printId: the print preference's pick of that group (preferredPrint)
 *            artPeers: only for a game set_print_choice turned on: [{ printId, cardId, score }],
 *              every print of artGroup, scored on the look that won (print-choice.ts)
 *        { type: 'status', status: 'processed_detection', detectionId, success: false, details }
 *            details.reason 'below_threshold': no card is accepted
 *            details.reason 'card_back': the game's card back matches better (card-back.ts)
 *        { type: 'status', status: 'cleaning_failed', detectionId, success: false, details }
 *        { type: 'error', message, error }                   initialize failed (no detectionId)
 *
 * `distance` is 1 - cosine score, so "lower is better" holds for both workers.
 *
 * The runtime contract is the one the model was trained with: warp the card
 * upright to 240x334 exactly as the hash path does, resize to 160x224 with area
 * interpolation, RGB in [0, 1] (the ImageNet normalisation is inside the
 * model), embed it and its 180-degree rotation in one batch of two, and take
 * matchEmbedding's answer with the bank's calibrated accept rule.
 *
 * The bank can ask for another crop (embedding-bank.ts `cropMode` /
 * `rotationRetry`, absent = the above):
 *
 * - `cropMode: 'box'`: the detection's axis-aligned box, turned portrait and
 *   squashed to 240x334 with INTER_LINEAR (embedding-crop.ts), instead of the
 *   quad warp. No corners needed, so a detection without a quad (a hidden
 *   corner) is recognized too; occluders are not painted (measured: the paint
 *   costs the box crop 0.4-1.3 points).
 * - `rotationRetry: true`: when the upright pair is not accepted, the two
 *   quarter turns (and their 180s) are embedded as a second batch of two and
 *   chooseLook settles among the four. A box's turn is the portrait cut
 *   turned once more; a quad's is the same corners warped one edge round
 *   (the card a perspective made look wider than tall).
 *
 * Card backs (card-back.ts): the game's back images, when the host serves
 * any, are embedded at initialize like a bank row (reference preprocessing,
 * referenceCard), and every look embedded for a detection is also scored
 * against them. A detection whose best back score is at least its best card
 * score and the back threshold is reported as `card_back` and never named.
 * `score` (best card) and `backScore` ride along on both answers.
 *
 * The model directory is named by the bank (embeddingModelName), so a bank and
 * the model that built it always travel together. No set filter, no recent-card
 * bias: the caller it was written for (a browser extension) uses neither.
 */

const ctx = self as unknown as Worker;

const INPUT_WIDTH = 160;
const INPUT_HEIGHT = 224;
const INPUT_SHAPE = [2, 3, INPUT_HEIGHT, INPUT_WIDTH];
const CARD_WIDTH = CARD_PROCESSING_CONSTANTS.TARGET_WIDTH;
const CARD_HEIGHT = CARD_PROCESSING_CONSTANTS.TARGET_HEIGHT;

interface EmbeddingWorkerMessage {
  command: 'initialize' | 'process_detection' | 'set_print_preference' | 'set_print_choice' | 'print_check' | 'terminate';
  /** print_check: echoed in its result. */
  requestId?: string;
  check?: PrintCheckRequest;
  gameId?: string;
  /** set_print_preference: rank per print id (lower first), or null to name the matched print. */
  ranks?: Record<string, number> | null;
  /** set_print_choice: post artPeers for this game's reads. */
  on?: boolean;
  bankVariant?: EmbeddingBankVariant;
  detection?: Detection;
}

let bank: EmbeddingBank | null = null;
/** The scan's preferred printing among reprints of one artwork, for one game (preferredPrint). */
let printRanks: { gameId: string; ranks: Map<string, number> } | null = null;
/** The games whose reads carry artPeers (set_print_choice). */
const printChoiceGames = new Set<string>();
let model: CompiledModel | null = null;
let modelBytes: Uint8Array | null = null;
let backend: InferenceBackend = 'wasm';
/** Each loaded bank's card-back embeddings (empty: the game serves no back), so a detection uses the backs of the bank it started with. */
const cardBacks = new WeakMap<EmbeddingBank, Float32Array[]>();

function waitForOpenCV(timeoutMs = 10_000): Promise<void> {
  return new Promise((resolve, reject) => {
    if (cv && typeof cv.getBuildInformation === 'function') return resolve();
    const started = Date.now();
    const timer = setInterval(() => {
      if (cv && typeof cv.getBuildInformation === 'function') {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error('OpenCV initialization timeout'));
      }
    }, 50);
  });
}

/** Compile on the given backend and embed once: shaders and weight upload are a one-off, not the first card's cost. */
async function compileRecognizer(bytes: Uint8Array, target: InferenceBackend, dim: number): Promise<CompiledModel> {
  const compiled = await compileModel(bytes, target);
  const [output] = await runModel(compiled, new Float32Array(2 * 3 * INPUT_HEIGHT * INPUT_WIDTH), INPUT_SHAPE);
  const dims = output?.shape[1];
  if (dims !== dim) {
    compiled.delete();
    throw new Error(`model gives ${dims} dims, bank has ${dim}`);
  }
  return compiled;
}

async function initialize(gameId: string, variant: EmbeddingBankVariant = 'trained'): Promise<void> {
  bank = null;
  model?.delete();
  model = null;
  try {
    const started = performance.now();
    await waitForOpenCV();

    const bankPath = getCardEmbeddingBankPath(gameId, variant);
    const response = await fetch(bankPath);
    if (!response.ok) throw new Error(`No embedding bank for ${gameId} (${response.status} ${bankPath})`);
    const loaded = decodeEmbeddingBank(await response.arrayBuffer());

    const modelName = embeddingModelName(loaded.meta.model as { run?: unknown; sha256?: unknown } | undefined);
    const modelResponse = await fetch(`/models/${modelName}/model.tflite`);
    if (!modelResponse.ok) throw new Error(`No recognizer model ${modelName} (${modelResponse.status})`);
    const bytes = new Uint8Array(await modelResponse.arrayBuffer());
    let compiled: CompiledModel;
    backend = (await webGpuAvailable()) ? 'webgpu' : 'wasm';
    try {
      compiled = await compileRecognizer(bytes, backend, loaded.dim);
    } catch (error) {
      if (backend !== 'webgpu') throw error;
      console.warn('[EmbeddingWorker] WebGPU failed, using WASM:', error);
      backend = 'wasm';
      compiled = await compileRecognizer(bytes, backend, loaded.dim);
    }

    model = compiled;
    modelBytes = bytes;
    // After `model` is set (embedPair's WebGPU fallback replaces the active
    // model only), before `bank` is (no detection runs without its backs).
    const backs = await embedCardBacks(gameId, loaded.dim);
    cardBacks.set(loaded, backs);
    bank = loaded;
    ctx.postMessage({
      type: 'status',
      status: 'ready',
      confirm: embeddingConfirm(loaded),
      printChoice: embeddingPrintChoice(loaded),
      printCheck: embeddingPrintCheck(loaded),
      details: `Embedding bank (${loaded.count} prints, ${embeddingCropMode(loaded)} crop${embeddingRotationRetry(loaded) ? ', quarter-turn retry' : ''}, ${backs.length} card back${backs.length === 1 ? '' : 's'}) and ${modelName} loaded for ${gameId}`,
      performance: {
        totalInitTime: performance.now() - started,
        backend,
        prints: loaded.count,
        cropMode: embeddingCropMode(loaded),
        rotationRetry: embeddingRotationRetry(loaded),
        cardBacks: backs.length,
      },
    });
  } catch (error) {
    ctx.postMessage({
      type: 'error',
      message: 'Failed to initialize embedding worker',
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

type Failure = { reason: string; stage: string };

/**
 * One card's looks for the model: the upright 240x334 card (embedded with its
 * 180), and how to get the quarter turn (embedded with its 180) if the retry
 * asks for it.
 */
interface Looks {
  upright: ImageData;
  turned: () => ImageData | null;
}

/** The upright card, as the hash path rectifies it, or why it could not be. */
function quadLooks(detection: Detection): Looks | Failure {
  if (detection.skipCleaning) {
    return { upright: detection.imageData, turned: () => squashedTurn(detection.imageData) };
  }
  if (detection.quad && !detection.mask) {
    const source = detection.occluders?.length
      ? paintOccluded(detection.imageData, detection.quad, detection.occluders)
      : detection.imageData;
    const result = warpQuadToCard(source, detection.quad);
    const image = result.recognitionImage ?? result.finalImage;
    if (!image) return { reason: result.failureReason ?? 'no_card', stage: result.failureStage ?? 'image_cleaning' };
    const quad = detection.quad;
    return { upright: image, turned: () => turnedWarp(source, quad) ?? squashedTurn(image) };
  }
  if (detection.mask) {
    const result = processCardImage(detection.imageData, detection.mask);
    const image = result.recognitionImage ?? result.finalImage;
    if (!image) return { reason: result.failureReason ?? 'no_card', stage: result.failureStage ?? 'image_cleaning' };
    return { upright: image, turned: () => squashedTurn(image) };
  }
  // No corners (one hidden, or out of frame) and no mask: the box crop, which
  // every trained bank's model also learned (it is trained on box crops too).
  // The contour cleaning this used to fall back on failed on nearly every such
  // card, so they were never named (0-19% of single held cards named in every
  // game but Riftbound, whose bank is box-cropped throughout).
  // Not for a sliver, though: a whole card's box is at most ~1.4:1 (less when
  // tilted), so a much narrower one is a card sliding out of view or cut by a
  // neighbour, and squashed to a card it was named as something else (a card
  // half out of frame was named as an unrelated one).
  const { width, height } = detection.bbox;
  if (Math.max(width, height) > MAX_FALLBACK_BOX_ASPECT * Math.min(width, height)) {
    return { reason: 'partial_box', stage: 'image_cleaning' };
  }
  return boxLooks(detection);
}

/** Longest over shortest side a quad bank's box fallback still reads (a card is 1.4). */
const MAX_FALLBACK_BOX_ASPECT = 1.75;

/** The detection's box, portrait, squashed to the card (embedding-crop.ts); never fails. */
function boxLooks(detection: Detection): Looks {
  const cut = boxCrop(detection);
  return { upright: resizeToCard(cut), turned: () => resizeToCard(rotate90ccw(cut)) };
}

/** cv.resize to 240x334 with INTER_LINEAR (riftsight-vision's `to_card`). */
function resizeToCard(image: RGBAImage): ImageData {
  const source = cv.matFromImageData(new ImageData(new Uint8ClampedArray(image.data), image.width, image.height));
  const resized = new cv.Mat();
  try {
    cv.resize(source, resized, new cv.Size(CARD_WIDTH, CARD_HEIGHT), 0, 0, cv.INTER_LINEAR);
    return new ImageData(new Uint8ClampedArray(resized.data), CARD_WIDTH, CARD_HEIGHT);
  } finally {
    resized.delete();
    source.delete();
  }
}

/** The last reference groups built, by candidate set (a group costs most of a check). */
const printCheckGroups = new Map<string, ReferenceGroup>();
const PRINT_CHECK_GROUP_CACHE = 4;

function printCheck(requestId: string, check: PrintCheckRequest): void {
  const rule = check.rule !== undefined ? parsePrintCheckRule(check.rule) : bank ? embeddingPrintCheck(bank) : null;
  if (!rule) {
    ctx.postMessage({ type: 'print_check_result', requestId, outcome: null });
    return;
  }
  let turns = (((check.quarterTurns ?? 0) % 4) + 4) % 4;
  let photo = check.photo ?? null;
  if (!photo && check.detection?.quad) {
    photo = rectifyForPrintCheck(cv, check.detection.imageData, check.detection.quad, turns);
    turns = 0;
  }
  for (let turn = 0; photo && turn < turns; turn++) photo = rotate90ccw(photo);
  const references = check.references.map((r) => (r ? toPrintCheckWork(cv, r) : null));
  const complete = references.length >= 2 && references.every((r) => r !== null);
  const key = complete && check.candidates?.length === references.length ? check.candidates.join('\n') : null;
  let group = key ? printCheckGroups.get(key) : undefined;
  if (complete && !group) {
    group = buildReferenceGroup((references as RGBAImage[]).map(workChannels));
    if (key) {
      printCheckGroups.set(key, group);
      if (printCheckGroups.size > PRINT_CHECK_GROUP_CACHE) printCheckGroups.delete(printCheckGroups.keys().next().value!);
    }
  }
  const started = performance.now();
  const outcome = runPrintCheck(
    { references, photo: photo ? toPrintCheckWork(cv, photo) : null, scores: check.scores, setNumber: check.setNumber, layout: check.layout },
    rule,
    group,
  );
  ctx.postMessage({ type: 'print_check_result', requestId, outcome, performance: { duration: performance.now() - started } });
}

/** A card turned a quarter counter-clockwise and squashed back to 240x334 (no corners to re-warp from). */
function squashedTurn(image: ImageData): ImageData {
  return resizeToCard(rotate90ccw(image));
}

/**
 * The quad's quarter turn: the same corners, warped to the portrait card one
 * edge round from warpQuadToCard's choice (its landscape rule turns a
 * landscape quad counter-clockwise, so its upright corners start at the
 * second one; the quarter turn starts one further). Plain perspective warp,
 * INTER_LINEAR, BORDER_REPLICATE, like warpQuadToCard.
 */
function turnedWarp(source: ImageData, quad: NonNullable<Detection['quad']>): ImageData | null {
  const c = toOrderedQuad(quad.map((p) => ({ x: p.x, y: p.y })));
  if (!c) return null;
  const landscape = Math.hypot(c[1].x - c[0].x, c[1].y - c[0].y) > Math.hypot(c[3].x - c[0].x, c[3].y - c[0].y);
  const start = landscape ? 2 : 1;
  const corners = [0, 1, 2, 3].map((i) => c[(start + i) % 4]!);
  const sourceMat = cv.matFromImageData(source);
  const srcPoints = cv.matFromArray(4, 1, cv.CV_32FC2, corners.flatMap((p) => [p.x, p.y]));
  const dstPoints = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, CARD_WIDTH, 0, CARD_WIDTH, CARD_HEIGHT, 0, CARD_HEIGHT]);
  const transform = cv.getPerspectiveTransform(srcPoints, dstPoints);
  const warped = new cv.Mat();
  try {
    cv.warpPerspective(sourceMat, warped, transform, new cv.Size(CARD_WIDTH, CARD_HEIGHT), cv.INTER_LINEAR, cv.BORDER_REPLICATE, new cv.Scalar());
    return new ImageData(new Uint8ClampedArray(warped.data), CARD_WIDTH, CARD_HEIGHT);
  } finally {
    warped.delete();
    transform.delete();
    dstPoints.delete();
    srcPoints.delete();
    sourceMat.delete();
  }
}

/**
 * The model input for one card: [2, 3, 224, 160], the card and its 180-degree
 * rotation, RGB in [0, 1].
 */
function toInput(image: ImageData): Float32Array {
  const source = cv.matFromImageData(image);
  const resized = new cv.Mat();
  try {
    cv.resize(source, resized, new cv.Size(INPUT_WIDTH, INPUT_HEIGHT), 0, 0, cv.INTER_AREA);
    const rgba = resized.data;
    const pixels = INPUT_WIDTH * INPUT_HEIGHT;
    const input = new Float32Array(pixels * 3 * 2);
    for (let p = 0; p < pixels; p += 1) {
      for (let c = 0; c < 3; c += 1) {
        const value = rgba[p * 4 + c]! / 255;
        input[c * pixels + p] = value;
        // Rotating 180 degrees reverses the pixel order.
        input[(3 + c) * pixels + (pixels - 1 - p)] = value;
      }
    }
    return input;
  } finally {
    resized.delete();
    source.delete();
  }
}

/** Embed one card and its 180-degree rotation: two `dim` vectors. */
async function embedPair(compiled: CompiledModel, dim: number, image: ImageData): Promise<[Float32Array, Float32Array]> {
  const input = toInput(image);
  let outputs;
  try {
    outputs = await runModel(compiled, input, INPUT_SHAPE);
  } catch (error) {
    // The model this card started with is only replaced when it is still the active one.
    if (backend !== 'webgpu' || compiled !== model || !modelBytes || !isGpuFailure(error)) throw error;
    console.warn('[EmbeddingWorker] WebGPU failed during inference, using WASM:', error);
    backend = 'wasm';
    model = await compileRecognizer(modelBytes, backend, dim);
    outputs = await runModel(model, input, INPUT_SHAPE);
  }
  const embeddings = outputs[0]!.data;
  return [embeddings.slice(0, dim), embeddings.slice(dim, dim * 2)];
}

/** A decoded image file (JPEG, PNG, WebP) as RGBA pixels. */
async function decodeImage(blob: Blob): Promise<ImageData> {
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('no 2d context');
    context.drawImage(bitmap, 0, 0);
    return context.getImageData(0, 0, bitmap.width, bitmap.height);
  } finally {
    bitmap.close();
  }
}

/**
 * A flat image of a card (reference art, a card back) as the bank's rows were
 * built from one: turned to portrait if it is landscape (a quarter turn
 * clockwise), then resized to the 240x334 card with INTER_AREA. The offline
 * builder's `to_portrait` + `reference_card`, step for step; toInput does the
 * rest, as for any detection.
 */
function referenceCard(image: ImageData): ImageData {
  const source = cv.matFromImageData(image);
  const portrait = new cv.Mat();
  const resized = new cv.Mat();
  try {
    if (image.width > image.height) cv.rotate(source, portrait, cv.ROTATE_90_CLOCKWISE);
    else source.copyTo(portrait);
    cv.resize(portrait, resized, new cv.Size(CARD_WIDTH, CARD_HEIGHT), 0, 0, cv.INTER_AREA);
    return new ImageData(new Uint8ClampedArray(resized.data), CARD_WIDTH, CARD_HEIGHT);
  } finally {
    resized.delete();
    portrait.delete();
    source.delete();
  }
}

/**
 * The game's card backs, embedded with the active model: one upright vector
 * per back, like a bank row. Never fails: a missing list, a missing or
 * undecodable image, or a model error leaves that back (or all of them) out,
 * and a game without backs recognizes exactly as before.
 */
async function embedCardBacks(gameId: string, dim: number): Promise<Float32Array[]> {
  const embedded: Float32Array[] = [];
  try {
    const found = await findCardBacks(gameId, (url) => fetch(url));
    for (const { path, blob } of found) {
      try {
        if (!model) break;
        const [upright] = await embedPair(model, dim, referenceCard(await decodeImage(blob)));
        embedded.push(upright);
      } catch (error) {
        console.warn(`[EmbeddingWorker] card back ${path} skipped:`, error);
      }
    }
  } catch (error) {
    console.warn('[EmbeddingWorker] card backs not loaded:', error);
  }
  return embedded;
}

/** The bank's answer for one detection, every embedding it computed, and the best card score among them. */
interface Recognized {
  match: EmbeddingMatch | null;
  /** Every look embedded: the upright card and its 180, and the quarter turns when the retry ran. */
  queries: Float32Array[];
  /** Best score of any bank row against any of those looks. */
  cardScore: number;
}

/**
 * The bank's answer for one card's looks: matchEmbedding on the upright pair,
 * and with the bank's rotationRetry, the quarter turns when that is not
 * accepted (chooseLook). The bank and model are the ones the detection
 * started with, even if an initialize replaces them meanwhile.
 */
async function recognizeLooks(activeBank: EmbeddingBank, compiled: CompiledModel, looks: Looks, peers: boolean): Promise<Recognized> {
  const [upright, rotated] = await embedPair(compiled, activeBank.dim, looks.upright);
  const accept = embeddingAccept(activeBank);
  const first = matchEmbedding(activeBank, upright, rotated, accept, peers);
  const queries = [upright, rotated];
  if (!first || first.accepted || !embeddingRotationRetry(activeBank)) return { match: first, queries, cardScore: first?.score ?? -Infinity };
  const turnedImage = looks.turned();
  if (!turnedImage) return { match: first, queries, cardScore: first.score };
  const [turned, turned180] = await embedPair(compiled, activeBank.dim, turnedImage);
  queries.push(turned, turned180);
  let cardScore = first.score;
  const match = chooseLook(first, () => {
    const all = [
      matchLook(activeBank, upright, 0, accept, peers)!,
      matchLook(activeBank, turned, 1, accept, peers)!,
      matchLook(activeBank, rotated, 2, accept, peers)!,
      matchLook(activeBank, turned180, 3, accept, peers)!,
    ];
    for (const look of all) cardScore = Math.max(cardScore, look.score);
    return all;
  });
  return { match, queries, cardScore };
}

async function processDetection(detection: Detection): Promise<void> {
  const started = performance.now();
  if (!bank || !model) {
    ctx.postMessage({
      type: 'status',
      status: 'recognition_failed',
      detectionId: detection.id,
      success: false,
      details: { reason: 'not_initialized', stage: 'recognition' },
    });
    return;
  }

  const activeBank = bank;
  const looks = embeddingCropMode(activeBank) === 'box' ? boxLooks(detection) : quadLooks(detection);
  if (!('upright' in looks)) {
    ctx.postMessage({
      type: 'status',
      status: 'cleaning_failed',
      detectionId: detection.id,
      success: false,
      details: { duration: performance.now() - started, ...looks },
    });
    return;
  }

  const gameId = activeBank.meta.gameId;
  const peers = gameId !== undefined && printChoiceGames.has(gameId);
  const { match, queries, cardScore } = await recognizeLooks(activeBank, model, looks, peers);
  const duration = performance.now() - started;
  const backs = cardBacks.get(activeBank) ?? [];
  const backScore = backs.length ? bestBackScore(backs, queries) : undefined;
  const scores = {
    ...(match ? { score: cardScore } : {}),
    ...(backScore !== undefined ? { backScore } : {}),
  };
  const back = match !== null && backScore !== undefined && isCardBack(backScore, cardScore, cardBackThreshold(embeddingAccept(activeBank).tau));
  if (back || !match?.accepted) {
    const best = match ? `best ${match.cardId} score ${match.score.toFixed(3)} margin ${match.margin.toFixed(3)}` : '';
    ctx.postMessage({
      type: 'status',
      status: 'processed_detection',
      detectionId: detection.id,
      success: false,
      details: {
        duration,
        stage: 'recognition',
        reason: back ? CARD_BACK_FAILURE : 'below_threshold',
        ...scores,
        ...(match ? { message: `${best}${backScore !== undefined ? ` back ${backScore.toFixed(3)}` : ''}` } : {}),
      },
    });
    return;
  }
  // The hash worker reports each search tier; consumers read the successful one
  // as the recognition source (a scanner's automatic mode may refuse
  // a registration without it), so the learned match reports itself as one.
  ctx.postMessage({
    type: 'recognition_substage_tier',
    detectionId: detection.id,
    substage: 'database_search',
    tier: {
      name: 'Learned embedding',
      key: 'embedding',
      durationMs: duration,
      candidatesFound: activeBank.count,
      comparisonsCount: activeBank.count,
      matchesAccepted: 1,
      status: 'success',
      note: `score ${match.score.toFixed(3)} margin ${match.margin.toFixed(3)}`,
    },
  });
  const named = printRanks && printRanks.gameId === activeBank.meta.gameId ? preferredPrint(activeBank, match, printRanks.ranks) : match;
  ctx.postMessage({
    type: 'recognized_card',
    detectionId: detection.id,
    cardId: named.cardId,
    distance: 1 - match.score,
    score: match.score,
    margin: match.margin,
    ...(backScore !== undefined ? { backScore } : {}),
    printId: named.printId,
    artGroup: embeddingArtGroup(activeBank, match.row),
    quarterTurns: match.quarterTurns,
    ...(named.artPeers ? { artPeers: named.artPeers } : {}),
    timestamp: Date.now(),
    performance: { duration },
  });
}

ctx.addEventListener('message', async (event: MessageEvent<EmbeddingWorkerMessage>) => {
  const message = event.data;
  try {
    switch (message.command) {
      case 'initialize':
        if (message.gameId) await initialize(message.gameId, message.bankVariant);
        else ctx.postMessage({ type: 'error', message: 'Game ID required for initialization', error: 'missing gameId' });
        break;
      case 'process_detection':
        if (message.detection) await processDetection(message.detection);
        break;
      case 'set_print_preference':
        printRanks = message.gameId && message.ranks ? { gameId: message.gameId, ranks: new Map(Object.entries(message.ranks)) } : null;
        break;
      case 'set_print_choice':
        if (message.gameId) {
          if (message.on) printChoiceGames.add(message.gameId);
          else printChoiceGames.delete(message.gameId);
        }
        break;
      case 'print_check':
        if (message.requestId && message.check) {
          try {
            await waitForOpenCV();
            printCheck(message.requestId, message.check);
          } catch (error) {
            ctx.postMessage({ type: 'print_check_result', requestId: message.requestId, outcome: null, error: error instanceof Error ? error.message : String(error) });
          }
        }
        break;
      case 'terminate':
        self.close();
        break;
    }
  } catch (error) {
    ctx.postMessage({
      type: 'error',
      message: 'Error processing detection',
      error: error instanceof Error ? error.message : String(error),
      detectionId: message.detection?.id,
    });
  }
});
