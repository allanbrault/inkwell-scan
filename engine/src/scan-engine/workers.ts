/**
 * The default scan workers: scan-core's own, fetching their assets from the
 * page's origin (`/models/...`, `/<game>/card_*.bin`). A host that cannot
 * (a browser extension, say) passes its own shims instead.
 *
 * Each `new URL(...)` stays a literal so the bundler emits the worker.
 */
import type { ScanEngineWorkers } from './engine';

export const SCAN_CORE_WORKERS: ScanEngineWorkers = {
  detector: () => new Worker(new URL('../workers/detectorWorker.ts', import.meta.url), { type: 'module' }),
  recognizer: (kind) =>
    kind === 'embedding'
      ? new Worker(new URL('../workers/cardEmbeddingWorker.ts', import.meta.url), { type: 'module' })
      : new Worker(new URL('../workers/cardRecognitionWorker.ts', import.meta.url), { type: 'module' }),
};
