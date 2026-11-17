/**
 * Today's scanner, scored on the recognizer's evaluation crops.
 *
 *   bun recog/phash_baseline.ts --game lorcana --crops recog/work/lorcana/runs/<run>/eval-crops [--limit 1000]
 *
 * Reads eval-crops/labels.jsonl (written by recog/evaluate.py: the upright
 * 240x334 warps it scored, one per line with its true print, card and group)
 * and runs each crop through the SAME code the recognition worker runs:
 *
 *   tier 3  hashImageData(..., PHASH_ONLY) against the full-hash table, <= 70
 *   tier 5  findMatchingCardsWithTiming: zoom 0/2/4 % x rotation -2/0/+2 deg, <= 70
 *
 * against the game's committed hash database. Tiers 1-2 (this session's own
 * earlier matches) do not exist for a single crop and tier 4 is skipped -- it
 * compares a dHash query with pHash crops, so it never matches on its own. A
 * crop is "shown" when any tier returns a match, exactly as in the worker.
 *
 * The search is brute force, so its cost grows with the database: ~26 ms a crop
 * against Riftbound's 8k hashes, far more against MTG's. --limit (default 1000)
 * scores the first N crops of each set, which keeps the error bars near 1.5%.
 *
 * Writes eval-crops/phash.json in the shape evaluate.py --report reads. A game
 * with no hash database (`bun run recognition hashes <game>` builds one) is
 * skipped with a note, and the report then goes without the baseline.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { REPO_ROOT, dataRoot } from '@inkwell/card-recognition/paths';
import sharp from 'sharp';
import { createCanvas, ImageData as CanvasImageData } from 'canvas';
import { decodeHashDatabase } from '@inkwell/scan-core/hash-db-binary';
import {
  DEFAULT_HASH_SIZE, HashMode, createOptimizedHashDatabase, findMatchingCardsWithTiming,
  findTopMatchesOptimized, hashImageData,
} from '@inkwell/scan-core/hashing';

// The worker's thresholds (cardRecognitionWorker.ts FULL_HASH_DISTANCE_THRESHOLD).
const FULL_HASH_DISTANCE_THRESHOLD = 70;

// Tier 5 rotates and pads through OffscreenCanvas; node-canvas stands in for it.
(globalThis as any).OffscreenCanvas ??= class {
  constructor(w: number, h: number) { return createCanvas(w, h) as any; }
};
(globalThis as any).ImageData ??= CanvasImageData;

const argv = process.argv.slice(2);
const arg = (n: string, d?: string) => { const i = argv.indexOf('--' + n); return i >= 0 ? argv[i + 1] : d; };
const GAME = arg('game', 'lorcana')!;
const CROPS = resolve(arg('crops') ?? '');
const NO_TIER5 = argv.includes('--no-tier5');
// --items: also write one line per crop to <crops>/../results/phash.jsonl
const ITEMS = argv.includes('--items');
const LIMIT = Number(arg('limit', '1000'));
if (!existsSync(join(CROPS, 'labels.jsonl'))) {
  console.error(`no labels.jsonl in ${CROPS} -- run recog/evaluate.py first`);
  process.exit(1);
}

const REPO = REPO_ROOT;
const DATA = dataRoot();
const WORK = process.env.RECOG_WORK_DIR || join(import.meta.dir, 'work');

/** Lorcana ships its JSON database in public/lorcana; every other game the packed one. */
function loadDatabase(game: string) {
  const bin = join(DATA, game, 'recognition', 'card_hashes_complete.bin');
  const json = join(REPO, 'public', game, 'card_hashes_complete.json');
  if (existsSync(bin)) return { db: decodeHashDatabase(readFileSync(bin)), from: bin };
  if (existsSync(json)) return { db: JSON.parse(readFileSync(json, 'utf8')), from: json };
  console.warn(`no hash database for ${game} (looked for ${bin} and ${json}): skipping the pHash baseline`);
  process.exit(0);
}

const { db: raw, from } = loadDatabase(GAME);
// The worker remaps print ids to catalog card ids before searching; so do we.
const prints: Record<string, string> | undefined = raw.prints;
const remap = (table: Record<string, string[]>) => {
  if (!prints) return table;
  const out: Record<string, string[]> = Object.create(null);
  for (const h in table) out[h] = [...new Set(table[h].map((p) => prints[p] ?? p))];
  return out;
};
const database = { ...raw, full_hashes: remap(raw.full_hashes) };
const fullDb = createOptimizedHashDatabase(database.full_hashes);

// card id -> identity groups, from the recognizer's index, so "right" means the
// same thing here as in evaluate.py (same group, or same catalog card).
// labels.jsonl's `group` is the BANK's group (name / card level since bank.py
// --grouping), so when evaluate.py wrote the bank's card -> groups beside it,
// that is the map to use; index.json's are art groups, another id space.
const indexPath = join(WORK, GAME, 'index.json');
const bankGroupsPath = join(CROPS, 'card_groups.json');
const groupsOfCard = new Map<string, Set<number>>();
if (existsSync(bankGroupsPath)) {
  for (const [card, gs] of Object.entries(JSON.parse(readFileSync(bankGroupsPath, 'utf8')) as Record<string, number[]>)) {
    groupsOfCard.set(card, new Set(gs));
  }
} else if (existsSync(indexPath)) {
  for (const p of JSON.parse(readFileSync(indexPath, 'utf8')).prints) {
    if (!groupsOfCard.has(p.cardId)) groupsOfCard.set(p.cardId, new Set());
    groupsOfCard.get(p.cardId)!.add(p.group);
  }
}

// printId null: a negative (a back, the table, a hand) -- any match on it is a wrong name
type Label = { file: string; set: string; printId: string | null; cardId: string | null; group: number; item?: string };
const items: string[] = [];
const perSet = new Map<string, number>();
const labels: Label[] = readFileSync(join(CROPS, 'labels.jsonl'), 'utf8').split('\n').filter(Boolean)
  .map((l) => JSON.parse(l) as Label)
  .filter((l) => { const n = perSet.get(l.set) ?? 0; perSet.set(l.set, n + 1); return n < LIMIT; });
console.log(`${labels.length} crops, database ${from} (${fullDb.totalHashes} full hashes)${NO_TIER5 ? ', tier 5 off' : ''}`);

const sets: Record<string, { n: number; shown: number; right: number; wrong: number; top1: number }> = {};
const t0 = performance.now();
for (const [i, l] of labels.entries()) {
  const { data, info } = await sharp(join(CROPS, l.file)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  // node-canvas's own ImageData, so tier 5's putImageData accepts it
  const img = new CanvasImageData(new Uint8ClampedArray(data), info.width, info.height) as unknown as ImageData;
  const base = hashImageData(img, DEFAULT_HASH_SIZE, HashMode.PHASH_ONLY);
  let matches = findTopMatchesOptimized([base], fullDb, FULL_HASH_DISTANCE_THRESHOLD, 'hash');
  if (!matches.length && !NO_TIER5) {
    matches = findMatchingCardsWithTiming(img, database as any, 1, FULL_HASH_DISTANCE_THRESHOLD, [base], [0, 2, 4],
      HashMode.PHASH_ONLY, fullDb).matches;
  }
  const s = (sets[l.set] ??= { n: 0, shown: 0, right: 0, wrong: 0, top1: 0 });
  s.n++;
  if (matches.length) {
    const got = matches[0].cardId;
    const ok = l.cardId !== null && (got === l.cardId || (groupsOfCard.get(got)?.has(l.group) ?? false));
    s.shown++;
    if (ok) { s.right++; s.top1++; } else s.wrong++;
  }
  if (ITEMS) {
    const got = matches.length ? matches[0].cardId : null;
    items.push(JSON.stringify({ item: l.item ?? l.file, shown: got, top: got }));
  }
  if ((i + 1) % 500 === 0) console.log(`  ${i + 1}/${labels.length}  ${((performance.now() - t0) / (i + 1)).toFixed(1)} ms/crop`);
}

const out: Record<string, unknown> = {};
for (const [name, s] of Object.entries(sets)) {
  out[name] = {
    n: s.n,
    named_right: s.right / Math.max(1, s.n),
    wrong_of_shown: s.wrong / Math.max(1, s.shown),
    abstain: (s.n - s.shown) / Math.max(1, s.n),
    ...(name === 'negative' ? { negatives_shown: s.shown / Math.max(1, s.n) } : {}),
  };
  console.log(`${name.padEnd(14)} n=${String(s.n).padStart(5)}  named right ${(s.right / Math.max(1, s.n) * 100).toFixed(1)}%  ` +
    `wrong of shown ${(s.wrong / Math.max(1, s.shown) * 100).toFixed(1)}%`);
}
writeFileSync(join(CROPS, 'phash.json'), JSON.stringify({
  game: GAME, database: from, threshold: FULL_HASH_DISTANCE_THRESHOLD, tier5: !NO_TIER5,
  msPerCrop: (performance.now() - t0) / Math.max(1, labels.length), sets: out,
}, null, 2));
console.log(`-> ${join(CROPS, 'phash.json')}`);
if (ITEMS) {
  const dir = join(CROPS, '..', 'results');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'phash.jsonl'), items.join('\n') + '\n');
  console.log(`-> ${join(dir, 'phash.jsonl')}`);
}
