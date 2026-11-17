/**
 * The card-language detection worker.
 *
 * Self-contained and independent of the other two scan workers: it owns the
 * packed template database (`card-language/profile-db.ts`) and runs
 * `detectCardLanguage` on demand. The detector and recognition workers are
 * untouched by it, so a failure here can only cost a language pill, never a
 * scan.
 *
 * ## What it loads
 *
 * One file, `/<game>/card_languages.bin` — about 4.5 MB for Lorcana, cached
 * by the service worker beside the hash database — fetched once at
 * `initialize`. There is no model: the comparison is arithmetic on the
 * card's own templates, so `ready` follows the download by a few
 * milliseconds and a detection takes about ten.
 *
 * ## Resource policy
 *
 * One detection at a time, queue depth **1**: a newer `detect_language`
 * replaces a waiting one, which settles as `superseded` rather than being
 * dropped silently — a pending promise on the main thread must always settle.
 * The pixels arrive as a transferred copy (the caller keeps its own), so the
 * worker owns them and they are garbage once the request settles.
 *
 * Deadlines are the *hook's* job, not this worker's: the timeout lives where
 * it can settle the promise.
 */

import { detectCardLanguage, TEMPLATE_ENGINE_ID } from '../card-language/detect-language';
import { CardLanguageDatabase } from '../card-language/profile-db';
import { CARD_BORDER, cropRegion, LANGUAGE_PANEL, NAME_BAND, panelBox } from '../card-language/regions';
import type { CardOrientation } from '../card-language/types';
import { rectifyCard } from '../card-language/warp';
import type {
  OcrDebugCropsMessage,
  OcrDetectLanguageMessage,
  OcrWorkerInMessage,
  OcrWorkerOutMessage,
} from '../card-language/worker-protocol';

const ctx = self as unknown as Worker;

let database: CardLanguageDatabase | null = null;
let initializing = false;
let disposed = false;

/** The request being worked on, and the one request allowed to wait behind it. */
let active: OcrDetectLanguageMessage | null = null;
let waiting: OcrDetectLanguageMessage | null = null;

function post(message: OcrWorkerOutMessage, transfer?: Transferable[]): void {
  if (transfer && transfer.length > 0) ctx.postMessage(message, transfer);
  else ctx.postMessage(message);
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

async function initialize(databaseUrl: string): Promise<void> {
  if (database || initializing) return;
  initializing = true;
  const startedAt = now();

  try {
    const response = await fetch(databaseUrl);
    if (!response.ok) throw new Error(`${databaseUrl}: HTTP ${response.status}`);
    const bytes = await response.arrayBuffer();
    database = CardLanguageDatabase.decode(bytes);
    post({
      type: 'ready',
      engine: TEMPLATE_ENGINE_ID,
      cardCount: database.cardCount,
      databaseBytes: bytes.byteLength,
      loadMs: now() - startedAt,
    });
  } catch (error) {
    database = null;
    post({ type: 'error', message: `Card language database failed to load: ${describe(error)}` });
  } finally {
    initializing = false;
  }
}

function runDetection(request: OcrDetectLanguageMessage): void {
  if (!database) {
    post({
      type: 'language_error',
      requestId: request.requestId,
      message: 'card language database is not loaded',
      reason: 'not_ready',
    });
    return;
  }

  try {
    const templates = database.get(request.cardId);
    const detection = detectCardLanguage(request.input, { templates });
    post({ type: 'language', requestId: request.requestId, detection });
  } catch (error) {
    post({
      type: 'language_error',
      requestId: request.requestId,
      message: describe(error),
      reason: 'failed',
    });
  }
}

/** Work through the queue, one detection at a time. */
function pump(): void {
  if (active) return;
  while (waiting && !disposed) {
    active = waiting;
    waiting = null;
    runDetection(active);
    active = null;
  }
}

function enqueue(request: OcrDetectLanguageMessage): void {
  if (waiting) {
    // Depth 1: the newer request is the one the user is waiting on. The one it
    // replaces still has a promise on the main thread, so it has to settle.
    post({
      type: 'language_error',
      requestId: waiting.requestId,
      message: 'replaced by a newer detection',
      reason: 'superseded',
    });
  }
  waiting = request;
  pump();
}

/** The rectified card and its language panel, for the debug panel. */
function sendCrops(request: OcrDebugCropsMessage): void {
  const orientation: CardOrientation = request.orientation ?? 0;
  try {
    const card = rectifyCard(request.input, orientation);
    if (!card) {
      post({ type: 'crops_error', requestId: request.requestId, message: 'the quad could not be rectified' });
      return;
    }
    const cut = (region: typeof LANGUAGE_PANEL.portrait) => {
      const box = panelBox(region, card.width, card.height, CARD_BORDER.x, CARD_BORDER.y);
      return cropRegion(card, {
        x: box.x / card.width,
        y: box.y / card.height,
        width: box.width / card.width,
        height: box.height / card.height,
      });
    };
    const panel = cut(LANGUAGE_PANEL[request.layout]);
    const band = cut(NAME_BAND[request.layout]);
    post({ type: 'crops', requestId: request.requestId, orientation, card, panel, band }, [
      card.data.buffer,
      panel.data.buffer,
      band.data.buffer,
    ]);
  } catch (error) {
    post({ type: 'crops_error', requestId: request.requestId, message: describe(error) });
  }
}

ctx.onmessage = (event: MessageEvent<OcrWorkerInMessage>) => {
  const message = event.data;
  if (!message || disposed) return;

  switch (message.command) {
    case 'initialize':
      void initialize(message.databaseUrl);
      return;

    case 'detect_language':
      // A request that arrives before `ready` gets an answer rather than
      // hanging until the hook's deadline.
      if (!database) {
        post({
          type: 'language_error',
          requestId: message.requestId,
          message: initializing ? 'card language database is still loading' : 'card language database is not loaded',
          reason: 'not_ready',
        });
        return;
      }
      enqueue(message);
      return;

    case 'debug_crops':
      // Pure geometry: no database needed, so this answers before `ready` too.
      sendCrops(message);
      return;

    case 'dispose':
      disposed = true;
      database = null;
      if (waiting) {
        post({
          type: 'language_error',
          requestId: waiting.requestId,
          message: 'worker disposed',
          reason: 'failed',
        });
        waiting = null;
      }
      return;

    default:
      return;
  }
};

self.onerror = (message, _source, _lineno, _colno, error) => {
  post({ type: 'error', message: `Card language worker crashed: ${error?.message ?? String(message)}` });
  return true;
};

self.onunhandledrejection = (event) => {
  post({ type: 'error', message: `Card language worker rejection: ${describe(event.reason)}` });
};
