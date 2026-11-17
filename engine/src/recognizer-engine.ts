/**
 * Which recognizer names a detected card.
 *
 *   embedding  the learned recognizer (workers/cardEmbeddingWorker.ts): a
 *              MobileNetV3 embedding matched against the game's
 *              card_embeddings.bin (trained offline), or, for a
 *              game with no trained model yet, the zero-shot bank (Lorcana's
 *              model over that game's art). The DEFAULT for every game that
 *              publishes either
 *   hash       the perceptual-hash cascade (workers/cardRecognitionWorker.ts):
 *              every other game, and a privileged user's explicit choice
 *
 * Both workers speak the same messages, so the scan engine swaps one file
 * for the other and nothing downstream changes. Only privileged users
 * (`isAdmin`) choose (scan-settings.ts, one setting per surface); everyone
 * else runs the default.
 * `resolveRecognizer` is the one place that rule lives.
 */
import { getCardEmbeddingBankPath, type EmbeddingBankVariant } from './game-assets';

export type RecognizerEngine = 'hash' | 'embedding';

export const DEFAULT_RECOGNIZER_ENGINE: RecognizerEngine = 'embedding';

export const RECOGNIZER_ENGINES: readonly { id: RecognizerEngine; label: string }[] = [
  { id: 'embedding', label: 'Learned model' },
  { id: 'hash', label: 'Perceptual hash' },
];

export function isRecognizerEngine(value: unknown): value is RecognizerEngine {
  return value === 'hash' || value === 'embedding';
}

/**
 * The engine a surface actually runs. `bankAvailable` is undefined while the
 * probe below is in flight, which resolves to null ("not decided": start no
 * worker yet). A privileged user's stored choice wins; everyone else gets the
 * default.
 * Without a bank it is always the hash.
 */
export function resolveRecognizer(
  bankAvailable: boolean | undefined,
  isAdmin: boolean,
  stored: RecognizerEngine,
): RecognizerEngine | null {
  if (bankAvailable === undefined) return null;
  if (!bankAvailable) return 'hash';
  return isAdmin ? stored : DEFAULT_RECOGNIZER_ENGINE;
}

const bankProbes = new Map<string, Promise<boolean>>();

/**
 * Whether `gameId` publishes that embedding bank, asked once per game and
 * variant per page load (a HEAD request; any failure reads as "no"). An HTML
 * answer is a router or SPA fallback page, not a bank.
 */
export function hasEmbeddingBank(gameId: string, variant: EmbeddingBankVariant = 'trained'): Promise<boolean> {
  const key = `${gameId}:${variant}`;
  let probe = bankProbes.get(key);
  if (!probe) {
    probe = fetch(getCardEmbeddingBankPath(gameId, variant), { method: 'HEAD' })
      .then((response) => response.ok && !(response.headers.get('content-type') ?? '').includes('text/html'))
      .catch(() => false);
    bankProbes.set(key, probe);
  }
  return probe;
}

/**
 * The bank the learned recognizer reads for `gameId`: the trained one, else
 * the zero-shot one, else null (the game runs the hash). The one rule every
 * web scanner shares.
 */
export async function findEmbeddingBank(gameId: string): Promise<EmbeddingBankVariant | null> {
  if (await hasEmbeddingBank(gameId, 'trained')) return 'trained';
  if (await hasEmbeddingBank(gameId, 'zeroshot')) return 'zeroshot';
  return null;
}
