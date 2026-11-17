/**
 * Fill assets/cards/<game>/ from each game's own public source, so a fresh
 * machine can render without a copy of anyone else's card images.
 *
 *   bun run cards                          # 300 artworks per game, all seven
 *   bun run cards --per-game 2000          # ~14k images, ~1.4 GB
 *   bun run cards mtg pokemon --per-game 5000
 *   bun run cards --all                    # everything every source has (~75k, ~8 GB)
 *   bun run cards --list                   # what each source is, and what is on disk
 *
 *   --per-game <n>   artworks per game (default 300). Ignored with --all
 *   --all            take every artwork the source lists
 *   --out <dir>      default assets/cards
 *   --refresh        re-download the card indexes instead of reusing the cache
 *   --concurrency N  override the per-game default (be kind to free CDNs)
 *   --dry-run        resolve the indexes and report, download nothing
 *
 * WHICH ARTWORKS YOU GET is deterministic and has nothing to do with luck: the
 * index is sorted by id and sampled with an even stride, so `--per-game 300`
 * spans every set the game ever printed instead of the first 300 alphabetically,
 * and two machines asked for the same number download the same files. Raising
 * the number is a superset of the lower one only by accident -- the stride
 * changes -- so pick a number once per project, not per run.
 *
 * RESUMABLE: a file already on disk is never re-fetched, so an interrupted run
 * is resumed by running it again. Indexes are cached under data/card-index/.
 *
 * SIZES are chosen per source for a renderer, not for an archive: a card is
 * drawn 30-250 px wide in these scenes, so the smallest rendition above ~500 px
 * wins. That is why riftbound goes through Sanity's `?w=600&fm=webp` transform
 * (826 KB PNG -> 53 KB webp) and MTG takes Scryfall's `normal` and not `png`.
 *
 * THE ART IS NOT OURS. Every file this writes belongs to its publisher; the
 * sources below are the public endpoints each community maintains. It is
 * downloaded here to be photographed by a synthetic renderer, and it is
 * gitignored for a reason. assets/cards/SOURCES.md records where each game
 * came from and under what terms.
 */
import { existsSync, mkdirSync, readdirSync, renameSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '..');
const UA = 'inkwell-scan-detector/1.0 (+https://github.com/allanbrault/inkwell-scan)';

const argv = process.argv.slice(2);
const arg = (n: string, d?: string) => { const i = argv.indexOf('--' + n); return i >= 0 ? argv[i + 1] : d; };
const flag = (n: string) => argv.includes('--' + n);

/** One artwork to fetch. `id` becomes the file name, so it must be unique per game. */
interface Print { id: string; url: string }

interface Game {
  label: string;
  /** Where the data comes from, and who owns the art. Printed, and written to SOURCES.md. */
  source: string;
  attribution: string;
  /** Milliseconds each worker waits between requests: the politeness floor. */
  interval: number;
  concurrency: number;
  index: () => Promise<Print[]>;
}

// --------------------------------------------------------------- fetching ---

async function getJson<T>(url: string, label: string): Promise<T> {
  const res = await fetch(url, { headers: { 'user-agent': UA, accept: 'application/json' } });
  if (!res.ok) throw new Error(`${label}: HTTP ${res.status} ${url}`);
  return (await res.json()) as T;
}

/** Scryfall's bulk is 37 MB of gzipped JSONL; streaming it keeps peak memory flat. */
async function* getJsonLines(url: string, label: string): AsyncGenerator<Record<string, any>> {
  const res = await fetch(url, { headers: { 'user-agent': UA } });
  if (!res.ok) throw new Error(`${label}: HTTP ${res.status} ${url}`);
  if (!res.body) throw new Error(`${label}: empty body`);
  const stream = url.endsWith('.gz') ? res.body.pipeThrough(new DecompressionStream('gzip')) : res.body;
  const dec = new TextDecoder();
  let buf = '';
  for await (const chunk of stream as ReadableStream<Uint8Array>) {
    buf += dec.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) yield JSON.parse(line);
    }
  }
  if (buf.trim()) yield JSON.parse(buf.trim());
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ games ---

/** SWU-DB has no public set catalogue (the /catalog route wants a token), so the codes are listed. */
const SWU_SETS = ['SOR', 'SHD', 'TWI', 'JTL', 'LOF', 'SEC', 'LAW', 'ASH'];

const GAMES: Record<string, Game> = {
  mtg: {
    label: 'Magic: The Gathering',
    source: 'Scryfall `unique_artwork` bulk data (https://scryfall.com/docs/api/bulk-data)',
    attribution: 'Card images from Scryfall. Magic: The Gathering is (c) Wizards of the Coast.',
    // Scryfall asks for 50-100 ms between requests. This is a 48k-image run
    // against someone else's free CDN, so take the slow end of it.
    interval: 100,
    concurrency: 6,
    async index() {
      const meta = await getJson<{ jsonl_download_uri?: string; download_uri?: string }>(
        'https://api.scryfall.com/bulk-data/unique_artwork', 'scryfall bulk-data');
      const uri = meta.jsonl_download_uri ?? meta.download_uri;
      if (!uri) throw new Error('scryfall: bulk-data carried no download uri');
      const out: Print[] = [];
      for await (const card of getJsonLines(uri, 'scryfall unique_artwork')) {
        // Double-faced cards carry their images per face; take the front.
        const uris = card.image_uris ?? card.card_faces?.[0]?.image_uris;
        // `normal` is 488x680 at ~60 KB. `png` is 745x1040 at ~1 MB and buys a
        // renderer nothing: these cards are drawn 30-250 px wide.
        if (uris?.normal && card.id) out.push({ id: card.id, url: uris.normal });
      }
      return out;
    },
  },

  pokemon: {
    label: 'Pokemon TCG',
    source: 'TCGdex REST API and assets CDN (https://tcgdex.dev)',
    attribution: 'Card data and images from TCGdex. Pokemon TCG is (c) The Pokemon Company / Nintendo.',
    interval: 25,
    concurrency: 10,
    async index() {
      // ~2 MB, one request, every English card. `image` is a base path: the
      // renditions hang off it, and `high.webp` (~131 KB) is the only one wide
      // enough to be worth rendering -- `low.webp` is 245x337.
      const cards = await getJson<Array<{ id: string; image?: string | null }>>(
        'https://api.tcgdex.net/v2/en/cards', 'tcgdex cards');
      return cards.filter((c) => c.image).map((c) => ({ id: c.id, url: `${c.image}/high.webp` }));
    },
  },

  lorcana: {
    label: 'Disney Lorcana',
    source: 'Lorcast API (https://lorcast.com)',
    attribution: 'Card data and images from Lorcast. Disney Lorcana is (c) Disney / Ravensburger.',
    interval: 50,
    concurrency: 6,
    async index() {
      const sets = await getJson<{ results: Array<{ code: string }> }>(
        'https://api.lorcast.com/v0/sets', 'lorcast sets');
      const out: Print[] = [];
      for (const set of sets.results) {
        const page = await getJson<{ results: Array<{ collector_number: string; image_uris?: { digital?: Record<string, string> } }> }>(
          `https://api.lorcast.com/v0/cards/search?q=set:${encodeURIComponent(set.code)}`, `lorcast set ${set.code}`);
        for (const card of page.results ?? []) {
          const url = card.image_uris?.digital?.normal;
          // `<set>-<number>` is the id every Lorcana tool writes, so a file
          // named this way lines up with any database keyed the same way.
          if (url) out.push({ id: `${set.code}-${card.collector_number}`, url });
        }
        await sleep(50);
      }
      return out;
    },
  },

  swu: {
    label: 'Star Wars: Unlimited',
    source: 'SWU-DB API and CDN (https://www.swu-db.com)',
    attribution: 'Card data and images from SWU-DB. Star Wars: Unlimited is (c) Fantasy Flight Games / Lucasfilm.',
    interval: 40,
    concurrency: 8,
    async index() {
      const out: Print[] = [];
      for (const code of SWU_SETS) {
        const res = await getJson<{ data?: Array<{ Set: string; Number: string; FrontArt?: string; VariantType?: string }> }>(
          `https://api.swu-db.com/cards/${code.toLowerCase()}`, `swu-db ${code}`);
        for (const card of res.data ?? []) {
          // Every card is listed once per finish; the foils are the same
          // picture with a different Number suffix (059 / 059F).
          if (card.VariantType && card.VariantType !== 'Normal') continue;
          if (card.FrontArt) out.push({ id: `${card.Set}_${card.Number}`, url: card.FrontArt });
        }
        await sleep(200);
      }
      return out;
    },
  },

  fab: {
    label: 'Flesh and Blood',
    source: 'the-fab-cube/flesh-and-blood-cards (https://github.com/the-fab-cube/flesh-and-blood-cards)',
    attribution: 'Card data from the-fab-cube, images from Legend Story Studios. Flesh and Blood is (c) Legend Story Studios.',
    // LSS publish no rate limit and this runs against their S3 bucket.
    interval: 60,
    concurrency: 6,
    async index() {
      // 23 MB of JSON (1.6 MB on the wire), one request. A FaB *card* has many
      // printings -- different editions, foilings and art -- and each printing
      // is its own artwork, which is the unit a detector wants to see.
      const cards = await getJson<Array<{ printings?: Array<{ unique_id: string; image_url?: string | null }> }>>(
        'https://raw.githubusercontent.com/the-fab-cube/flesh-and-blood-cards/HEAD/json/english/card.json',
        'the-fab-cube card.json');
      const out: Print[] = [];
      for (const card of cards) {
        for (const p of card.printings ?? []) {
          const url = (p.image_url ?? '').trim();
          if (url && p.unique_id) out.push({ id: p.unique_id, url });
        }
      }
      return out;
    },
  },

  onepiece: {
    label: 'One Piece Card Game',
    source: 'buhbbl/punk-records (https://github.com/buhbbl/punk-records)',
    attribution: 'Card data from punk-records, images from Bandai. One Piece Card Game is (c) Bandai / Eiichiro Oda.',
    interval: 40,
    concurrency: 8,
    async index() {
      const base = 'https://raw.githubusercontent.com/buhbbl/punk-records/main/english';
      const packs = await getJson<Record<string, { id: string }>>(`${base}/packs.json`, 'punk-records packs');
      const out: Print[] = [];
      const seen = new Set<string>();
      for (const packId of Object.keys(packs)) {
        let cards: Array<{ id: string; img_full_url?: string }>;
        try {
          cards = await getJson(`${base}/data/${packId}.json`, `punk-records pack ${packId}`);
        } catch (e) {
          console.warn(`  ! pack ${packId}: ${(e as Error).message}`);
          continue;
        }
        for (const card of cards) {
          // The same card id appears in several packs (a starter deck reprint
          // is the same picture); the first one wins.
          if (!card.img_full_url || seen.has(card.id)) continue;
          seen.add(card.id);
          out.push({ id: card.id, url: card.img_full_url });
        }
        await sleep(60);
      }
      return out;
    },
  },

  riftbound: {
    label: 'Riftbound',
    source: "Riot's public card-gallery feed (https://playriftbound.com)",
    attribution: 'Card data and images from Riot Games. Riftbound is (c) Riot Games.',
    interval: 40,
    concurrency: 8,
    async index() {
      const FEED = 'https://content.publishing.riotgames.com/publishing-content/v2.0/public/channel'
        + '/riftbound_website/list/riftbound_gallery_cards';
      const out: Print[] = [];
      const seen = new Set<string>();
      for (let from = 0; ; from += 2000) {
        const page = await getJson<{ data?: Array<{ id: string; cardImage?: { url?: string } }> }>(
          `${FEED}?locale=en_US&from=${from}&limit=2000`, 'riot gallery');
        const rows = page.data ?? [];
        const fresh = rows.filter((r) => r.id && !seen.has(r.id));
        // The feed overcounts and replays its tail past the end, so stop on a
        // short page or on one that adds nothing rather than trusting a total.
        if (!fresh.length) break;
        for (const r of fresh) {
          seen.add(r.id);
          // Sanity's image pipeline resizes and re-encodes on the CDN: the raw
          // PNG is 744x1039 at 826 KB, `?w=600&fm=webp` is 53 KB of the same
          // picture, and a card is never drawn that big in these scenes.
          if (r.cardImage?.url) {
            const u = new URL(r.cardImage.url);
            u.searchParams.set('w', '600');
            u.searchParams.set('fm', 'webp');
            out.push({ id: r.id, url: u.toString() });
          }
        }
        if (rows.length < 2000) break;
        await sleep(200);
      }
      return out;
    },
  },
};

// ------------------------------------------------------------------ sample ---

/**
 * Evenly strided sample of the sorted index: no RNG, reproducible on any
 * machine, and it spans every set instead of the first N alphabetically.
 */
function stride<T>(xs: T[], n: number): T[] {
  if (n <= 0 || xs.length <= n) return xs;
  const step = xs.length / n;
  const out: T[] = [];
  for (let i = 0; i < n; i++) out.push(xs[Math.min(xs.length - 1, Math.floor(i * step))]);
  return out;
}

/** The extension the renderer should see. Chromium decodes all four. */
function extFor(url: string, contentType: string | null): string {
  const ct = (contentType ?? '').split(';')[0].trim().toLowerCase();
  const byType: Record<string, string> = {
    'image/webp': '.webp', 'image/jpeg': '.jpg', 'image/png': '.png', 'image/avif': '.avif',
  };
  if (byType[ct]) return byType[ct];
  const m = /\.(webp|jpe?g|png|avif)(?:[?#]|$)/i.exec(url);
  return m ? `.${m[1].toLowerCase().replace('jpeg', 'jpg')}` : '.jpg';
}

// -------------------------------------------------------------------- main ---

const OUT_ROOT = resolve(arg('out', process.env.CARD_DETECTOR_ASSETS
  ? join(process.env.CARD_DETECTOR_ASSETS, 'cards')
  : join(ROOT, 'assets/cards'))!);
const INDEX_CACHE = join(ROOT, 'data/card-index');
const PER_GAME = Number(arg('per-game', '300'));
const ALL = flag('all');
const DRY = flag('dry-run');
const REFRESH = flag('refresh');
const CONC = arg('concurrency') ? Number(arg('concurrency')) : null;

const requested = argv.filter((a) => !a.startsWith('--') && GAMES[a]);
const unknown = argv.filter((a) => !a.startsWith('--') && !GAMES[a]
  && !argv.some((f, i) => f.startsWith('--') && argv[i + 1] === a));
const games = requested.length ? requested : Object.keys(GAMES);

if (flag('list')) {
  console.log('\ncard sources\n');
  for (const [id, g] of Object.entries(GAMES)) {
    const dir = join(OUT_ROOT, id);
    const have = existsSync(dir) ? readdirSync(dir).filter((f) => /\.(webp|jpe?g|png|avif)$/i.test(f)).length : 0;
    console.log(`  ${id.padEnd(10)} ${String(have).padStart(6)} on disk   ${g.source}`);
  }
  console.log(`\nout: ${OUT_ROOT}\n`);
  process.exit(0);
}

if (unknown.length) {
  console.error(`unknown game(s): ${unknown.join(', ')}\nknown: ${Object.keys(GAMES).join(', ')}`);
  process.exit(2);
}
if (!ALL && (!Number.isFinite(PER_GAME) || PER_GAME < 1)) {
  console.error('--per-game: expected a positive number'); process.exit(2);
}

console.log(`card art -> ${OUT_ROOT}`);
console.log(`games: ${games.join(', ')}   ${ALL ? 'ALL artworks' : `${PER_GAME} per game`}\n`);

/** Indexes are slow to build (Scryfall's bulk is 37 MB) and change rarely. */
async function cachedIndex(id: string, g: Game): Promise<Print[]> {
  const cache = join(INDEX_CACHE, `${id}.json`);
  if (!REFRESH && existsSync(cache)) {
    const prints = (await Bun.file(cache).json()) as Print[];
    const age = Math.round((Date.now() - statSync(cache).mtimeMs) / 86_400_000);
    console.log(`  index: ${prints.length} artworks (cached ${age}d ago -- --refresh to re-fetch)`);
    return prints;
  }
  const t = Date.now();
  const prints = await g.index();
  prints.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  mkdirSync(INDEX_CACHE, { recursive: true });
  await Bun.write(cache, JSON.stringify(prints));
  console.log(`  index: ${prints.length} artworks in ${((Date.now() - t) / 1000).toFixed(1)}s`);
  return prints;
}

let totalNew = 0, totalHave = 0, totalFail = 0, totalBytes = 0;

for (const id of games) {
  const g = GAMES[id];
  console.log(`${id} -- ${g.label}`);
  let prints: Print[];
  try {
    prints = await cachedIndex(id, g);
  } catch (e) {
    console.error(`  !! index failed: ${(e as Error).message}\n`);
    totalFail++;
    continue;
  }
  if (!prints.length) { console.warn('  !! source listed no artworks\n'); continue; }

  const want = ALL ? prints : stride(prints, PER_GAME);
  const dir = join(OUT_ROOT, id);
  mkdirSync(dir, { recursive: true });
  const onDisk = new Set(readdirSync(dir).map((f) => f.replace(/\.(webp|jpe?g|png|avif)$/i, '')));
  const todo = want.filter((p) => !onDisk.has(p.id));
  console.log(`  want ${want.length}, have ${want.length - todo.length}, fetching ${todo.length}`);
  totalHave += want.length - todo.length;

  if (DRY || !todo.length) { console.log(''); continue; }

  const conc = CONC ?? g.concurrency;
  let next = 0, done = 0, failed = 0, bytes = 0;
  const t0 = Date.now();
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= todo.length) return;
      const p = todo[i];
      try {
        const res = await fetch(p.url, { headers: { 'user-agent': UA } });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buf = await res.arrayBuffer();
        if (buf.byteLength < 1024) throw new Error(`${buf.byteLength} bytes -- not an image`);
        // Written under a temp name first: an interrupted run must not leave a
        // truncated file behind, because the next run would skip it as done.
        const dst = join(dir, p.id + extFor(p.url, res.headers.get('content-type')));
        const tmp = `${dst}.part`;
        await Bun.write(tmp, buf);
        renameSync(tmp, dst);
        bytes += buf.byteLength;
        done++;
      } catch (e) {
        failed++;
        if (failed <= 5) console.warn(`  ! ${p.id}: ${(e as Error).message}`);
        else if (failed === 6) console.warn('  ! (further failures suppressed)');
      }
      if ((done + failed) % 250 === 0) {
        const pct = Math.round(((done + failed) / todo.length) * 100);
        console.log(`  ${pct}%  ${done} ok, ${failed} failed, ${(bytes / 1e6).toFixed(0)} MB`);
      }
      await sleep(g.interval);
    }
  };
  await Promise.all(Array.from({ length: conc }, worker));
  const secs = (Date.now() - t0) / 1000;
  console.log(`  ${done} downloaded, ${failed} failed, ${(bytes / 1e6).toFixed(0)} MB in ${secs.toFixed(0)}s`
    + ` (${(done / Math.max(secs, 1)).toFixed(1)} img/s)\n`);
  totalNew += done; totalFail += failed; totalBytes += bytes;
}

// The art belongs to its publishers; record where each game came from next to
// the files themselves, not only in a README somebody may not read.
if (!DRY && totalNew) {
  const lines = ['# assets/cards -- where the art came from', '',
    'Written by `bun run cards`. Every image below belongs to its publisher and is',
    'gitignored: it is downloaded to be photographed by the synthetic renderer.', ''];
  for (const id of Object.keys(GAMES)) {
    if (!existsSync(join(OUT_ROOT, id))) continue;
    lines.push(`## ${id} -- ${GAMES[id].label}`, '', `* source: ${GAMES[id].source}`, `* ${GAMES[id].attribution}`, '');
  }
  await Bun.write(join(OUT_ROOT, 'SOURCES.md'), lines.join('\n'));
}

console.log(`done: ${totalNew} new, ${totalHave} already present, ${totalFail} failed`
  + `, ${(totalBytes / 1e9).toFixed(2)} GB`);
if (!DRY) console.log('\nnext: bun run doctor');
process.exit(0);
