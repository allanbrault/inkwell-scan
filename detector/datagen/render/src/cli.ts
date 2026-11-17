import { chromium, type Page } from 'playwright-core';
import { readdirSync, readFileSync, mkdirSync, existsSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import {
  mulberry32, pickScenario, sizeFor, cardBudget, WIDTH_BUCKETS, SCENARIOS, MIX,
  type SampleSpec, type CardAsset, type Scenario,
} from './scenarios';
import { chromiumPath, chromiumArgs } from './chromium';
import { imageSize } from './image-size';

const argv = process.argv.slice(2);
const arg = (n: string, d?: string) => { const i = argv.indexOf('--' + n); return i >= 0 ? argv[i + 1] : d; };
const flag = (n: string) => argv.includes('--' + n);

const ROOT = resolve(import.meta.dir, '..', '..', '..');     // <project>/datagen/render/src -> <project>
const ASSETS = resolve(process.env.CARD_DETECTOR_ASSETS ?? join(ROOT, 'assets'));

const COUNT = Number(arg('count', '10'));
const OUT = resolve(arg('out', join(ROOT, 'data/renders/demo'))!);
const SEED = Number(arg('seed', '42'));
const MODE = arg('scenario', 'mix')!;
const PREVIEW = flag('preview');
const GALLERY = Number(arg('gallery', PREVIEW ? '12' : '0'));
const STATS = flag('stats');
const PROFILE = flag('profile');
const WORKERS = Number(arg('workers', '1'));
if (!Number.isSafeInteger(WORKERS) || WORKERS < 1) {
  console.error('--workers must be a positive integer'); process.exit(2);
}
// A page's WebGL context does not survive an unbounded number of samples: with
// 4 workers a 10k run lost its contexts at ~4500 samples and then wrote ~4400
// solid-black images with empty labels. Closing a page frees whatever the
// driver was holding, so each one is retired after a fixed number of samples
// and replaced. 0 disables recycling.
const RECYCLE = Number(arg('page-recycle', '400'));
if (!Number.isSafeInteger(RECYCLE) || RECYCLE < 0) {
  console.error('--page-recycle must be a non-negative integer'); process.exit(2);
}
// Closing a page is not enough. Whatever leaks lives in the browser's GPU
// process: measured on an M3 Pro, contexts died at ~4500 samples with no
// recycling and ~5900 with pages recycled every 400, and after that even a
// brand-new page could not create a context ("THREE.WebGLRenderer: Error
// creating WebGL context"). So the whole browser is retired at a fixed number
// of samples, which is what makes a 25k or 50k render possible at all.
// 0 disables it, which is only safe for runs well under ~4000 samples.
const BROWSER_RECYCLE = Number(arg('browser-recycle', '2000'));
if (!Number.isSafeInteger(BROWSER_RECYCLE) || BROWSER_RECYCLE < 0) {
  console.error('--browser-recycle must be a non-negative integer'); process.exit(2);
}
// Recycling raises the ceiling but cannot remove it: the sample count at which
// the GPU process stops handing out contexts moves with whatever else is using
// the GPU (measured on one M3 Pro across an afternoon: ~4500 on an idle
// machine, ~5900 with pages recycled, ~140 with a loaded one). So a long render
// must be able to pick up where a dead process left off. Specs are a pure
// function of --seed and --count, so sample N is the same scene in every
// invocation, and one already written is one that can be skipped.
const RESUME = flag('resume');
/**
 * `--shard i/n` renders only the samples whose index is i mod n, into the same
 * --out. One process tops out around 9 img/s on a 24 GB datacenter GPU however many --workers it
 * has (the CLI itself is the bottleneck), while three processes reach ~18, and
 * because specs are a pure function of --seed and --count the union of the n
 * shards is byte-for-byte the unsharded render.
 */
const SHARD = (() => {
  const s = arg('shard');
  if (!s) return null;
  const m = /^(\d+)\/(\d+)$/.exec(s);
  if (!m || Number(m[1]) >= Number(m[2])) { console.error('--shard must be i/n with 0 <= i < n'); process.exit(2); }
  return { i: Number(m[1]), n: Number(m[2]) };
})();
/** How many textures to draw from each assets/cards/<game>/ directory. */
const POOL_PER_GAME = Number(arg('pool', '300'));

/**
 * `--mix '{"table":40,"broadcast":60}'` replaces the scenario weights wholesale:
 * a scenario the JSON does not name gets weight 0, so the mix in a config file
 * is the whole truth about what a run contains.
 */
const MIX_ARG = arg('mix');
if (MIX_ARG) {
  let parsed: Record<string, number>;
  try { parsed = JSON.parse(MIX_ARG); }
  catch (e) { console.error('--mix is not JSON:', (e as Error).message); process.exit(2); }
  for (const s of SCENARIOS) MIX[s] = Number(parsed[s] ?? 0);
  const bad = Object.keys(parsed).filter((k) => !(SCENARIOS as string[]).includes(k));
  if (bad.length) { console.error('--mix: unknown scenario(s):', bad.join(', ')); process.exit(2); }
  if (SCENARIOS.reduce((a, s) => a + MIX[s], 0) <= 0) { console.error('--mix: weights sum to 0'); process.exit(2); }
  console.log('scenario mix:', SCENARIOS.filter((s) => MIX[s] > 0).map((s) => `${s}=${MIX[s]}`).join(' '));
}

const CARDS = join(ASSETS, 'cards');
const FOIL = join(ASSETS, 'foil-masks');
const BACKS = join(ASSETS, 'card-back.jpg');
const BGS = join(ASSETS, 'backgrounds');
const ALLOW = [ASSETS];

/** Card ids that have a foil mask on disk (same basename as the card art). */
const foilIds = new Set(existsSync(FOIL) ? readdirSync(FOIL).filter((f) => /\.(webp|jpe?g|png|avif)$/i.test(f)) : []);

// avif is here because `bun run cards` takes Lorcana's art from Lorcast, which
// serves avif only. Chromium decodes all four, and the renderer hands these
// files straight to the browser, so the set is "what chromium reads", not
// "what a python imaging library reads".
const IMG_RE = /\.(webp|jpe?g|png|avif)$/i;

/** assets/cards/<game>/*.webp|jpg|png|avif -- one directory per game, any names. */
function gameDirs(): string[] {
  if (!existsSync(CARDS)) return [];
  const dirs = readdirSync(CARDS)
    .filter((d) => !d.startsWith('.') && statSync(join(CARDS, d)).isDirectory())
    .sort()
    .map((d) => join(CARDS, d));
  // A flat assets/cards/*.webp (no per-game subdirs) is accepted too.
  if (!dirs.length && readdirSync(CARDS).some((f) => IMG_RE.test(f))) return [CARDS];
  return dirs;
}

function samplePool(rng: () => number): CardAsset[] {
  const pool: CardAsset[] = [];
  for (const dir of gameDirs()) {
    const files = readdirSync(dir).filter((f) => IMG_RE.test(f)).sort();
    for (let i = 0; i < POOL_PER_GAME && files.length; i++) {
      const f = files[Math.floor(rng() * files.length)];
      const mask = foilIds.has(f) ? join(FOIL, f) : null;
      // `<game>/<stem>`: what a hash lookup keys on, and stable across machines.
      const cardId = `${basename(dir)}/${f.replace(IMG_RE, '')}`;
      pool.push({ url: join(dir, f), foilMask: mask, cardId });
    }
  }
  return pool;
}

/** Every landscape-printed card on disk, whatever the pool sampled (see SampleSpec.bases). */
function landscapeCards(): CardAsset[] {
  const out: CardAsset[] = [];
  for (const dir of gameDirs()) {
    for (const f of readdirSync(dir).filter((f) => IMG_RE.test(f)).sort()) {
      const size = imageSize(join(dir, f));
      if (size && size.width > size.height) {
        out.push({ url: join(dir, f), foilMask: foilIds.has(f) ? join(FOIL, f) : null, cardId: `${basename(dir)}/${f.replace(IMG_RE, '')}` });
      }
    }
  }
  return out;
}

const rngPool = mulberry32(SEED ^ 0x9e37);
const POOL = samplePool(rngPool);
const LANDSCAPE = landscapeCards();
/** assets/cards/rows.json: cards a table lays in a row (Riftbound's runes), paths relative to assets/cards. */
const ROW_CARDS: CardAsset[] = (() => {
  const f = join(CARDS, 'rows.json');
  if (!existsSync(f)) return [];
  const doc = JSON.parse(readFileSync(f, 'utf8')) as { cards: string[] };
  return doc.cards.filter((rel) => existsSync(join(CARDS, rel)))
    .map((rel) => ({ url: join(CARDS, rel), foilMask: null, cardId: rel.replace(IMG_RE, '') }));
})();
const BGFILES = existsSync(BGS) ? readdirSync(BGS).filter((f) => IMG_RE.test(f)).sort().map((f) => join(BGS, f)) : [];
console.log(`pool: ${POOL.length} cards (${POOL.filter((p) => p.foilMask).length} with foil masks), ${LANDSCAPE.length} landscape cards, ${ROW_CARDS.length} row cards, ${BGFILES.length} backgrounds`);
if (!POOL.length) {
  console.error(`no card images under ${CARDS} -- run: bun run cards --per-game 300`);
  process.exit(1);
}
if (!existsSync(BACKS)) console.warn(`!! no card back at ${BACKS}; using a generated one (backs are never labelled, so this only changes how they look)`);
if (!BGFILES.length) console.warn(`!! no backgrounds under ${BGS}; scenes fall back to procedural mats`);

// ---- server ----
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === '/') return new Response(Bun.file(join(ROOT, 'datagen/render/src/page/index.html')), { headers: { 'content-type': 'text/html' } });
    if (u.pathname === '/page.js') return new Response(Bun.file(join(ROOT, 'datagen/render/dist/page.js')), { headers: { 'content-type': 'text/javascript' } });
    if (u.pathname === '/favicon.ico') return new Response(null, { status: 204 });  // chromium asks; do not log a 404
    if (u.pathname === '/asset') {
      const p = u.searchParams.get('p')!;
      if (!ALLOW.some((a) => p.startsWith(a))) return new Response('denied', { status: 403 });
      return new Response(Bun.file(p), { headers: { 'cache-control': 'max-age=3600' } });
    }
    return new Response('nf', { status: 404 });
  },
});
const BASE = `http://127.0.0.1:${server.port}`;
const asset = (p: string) => `${BASE}/asset?p=${encodeURIComponent(p)}`;
const surfaceUrls: NonNullable<SampleSpec['surfaceUrls']> = {};
for (const [key, name] of [['wood','oak.webp'],['fabric','fabric.webp'],['playmat','coast.webp']] as const) {
  const path = join(ASSETS, 'surfaces', name);
  if (existsSync(path)) surfaceUrls[key] = asset(path);
}

// ---- specs ----
const rng = mulberry32(SEED);
const specs: SampleSpec[] = [];
for (let i = 0; i < COUNT; i++) {
  const sc = pickScenario(rng, MODE);
  const [w, h] = sizeFor(sc);
  const n = cardBudget(sc);
  const cards: CardAsset[] = [];
  for (let k = 0; k < n; k++) {
    const a = POOL[Math.floor(rng() * POOL.length)];
    cards.push({ url: asset(a.url), foilMask: a.foilMask ? asset(a.foilMask) : null, cardId: a.cardId });
  }
  const bgs: string[] = [];
  for (let k = 0; k < Math.min(3, BGFILES.length); k++) bgs.push(asset(BGFILES[Math.floor(rng() * BGFILES.length)]));
  const bases: CardAsset[] = [];
  for (let k = 0; k < Math.min(4, LANDSCAPE.length); k++) {
    const a = LANDSCAPE[Math.floor(rng() * LANDSCAPE.length)];
    bases.push({ url: asset(a.url), foilMask: a.foilMask ? asset(a.foilMask) : null, cardId: a.cardId });
  }
  const rows: CardAsset[] = [];
  for (let k = 0; k < Math.min(3, ROW_CARDS.length); k++) {
    const a = ROW_CARDS[Math.floor(rng() * ROW_CARDS.length)];
    rows.push({ url: asset(a.url), foilMask: null, cardId: a.cardId });
  }
  specs.push({
    id: String(i).padStart(6, '0'), seed: (SEED * 1000003 + i * 7919) >>> 0, scenario: sc,
    width: w, height: h, cards, bases, rows, backUrl: asset(BACKS), bgPhotoUrls: bgs, surfaceUrls,
    preview: i < GALLERY,
  });
}

// ---- browser ----
const launchBrowser = () => chromium.launch({
  executablePath: chromiumPath(),
  headless: true,
  args: chromiumArgs(),
});
let browser = await launchBrowser();
let browserGenerations = 1;
const pages: Page[] = [];
const pageErrors = new Map<Page, number>();
let recycles = 0;

async function newRenderPage(): Promise<Page> {
  const page = await browser.newPage();
  pageErrors.set(page, 0);
  page.on('pageerror', (e) => {
    pageErrors.set(page, pageErrors.get(page)! + 1);
    console.error('PAGE ERROR', e.message, e.stack?.split('\n').slice(0, 4).join('\n'));
  });
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    // Kept for the log only. This count must NOT gate a sample's output:
    // playwright delivers console events on the CDP pump, so a message logged
    // while sample N rendered lands after N's evaluate resolved and would be
    // blamed on N+1. The page reports its own GL health with each sample
    // instead -- see CS.glHealth in render/src/page/scene.ts.
    pageErrors.set(page, pageErrors.get(page)! + 1);
    console.error('console:', m.text());
  });
  await page.goto(BASE, { waitUntil: 'load' });
  try {
    await page.waitForFunction('!!window.CS', null, { timeout: 30000 });
  } catch {
    // Almost always the GPU process refusing a new context. Nothing has been
    // written for this sample, so stopping here is safe; carrying on is not.
    console.error('\n!! a new render page never became ready -- the browser could not');
    console.error('   create a WebGL context. Re-run with --resume to carry on from');
    console.error('   what is already on disk, or lower --workers (currently');
    console.error(`   ${WORKERS}) / --browser-recycle (currently ${BROWSER_RECYCLE}).`);
    // Leaving the browser up would keep its GPU allocations and make the next
    // attempt fail sooner.
    try { await browser.close(); } catch { /* already gone */ }
    server.stop(true);
    process.exit(1);
  }
  return page;
}

/** Retire the browser and everything it holds, then bring back a fresh set of pages. */
async function recycleBrowser(why: string) {
  browserGenerations++;
  console.log(`recycling browser (${why})`);
  const wanted = pages.length;
  try { await browser.close(); } catch { /* already gone */ }
  pageErrors.clear();
  browser = await launchBrowser();
  pages.length = 0;
  for (let i = 0; i < wanted; i++) pages.push(await newRenderPage());
}

/** Replace a worker's page, dropping its WebGL context and everything behind it. */
async function recyclePage(slot: number, why: string): Promise<Page> {
  const old = pages[slot];
  recycles++;
  console.log(`recycling page ${slot} (${why})`);
  try { await old.close(); } catch { /* already gone */ }
  pageErrors.delete(old);
  const fresh = await newRenderPage();
  pages[slot] = fresh;
  return fresh;
}

for (let i = 0; i < Math.min(WORKERS, Math.max(1, specs.length)); i++) pages.push(await newRenderPage());
const gpu = await pages[0].evaluate('window.CS.gpu()');
console.log('GPU renderer:', gpu);
console.log('render workers:', pages.length);

for (const d of ['images', 'labels-seg', 'labels-pose', 'labels-obb', 'meta', 'preview']) mkdirSync(join(OUT, d), { recursive: true });

const fmt = (n: number) => n.toFixed(6);
const profilers = [];
for (const page of PROFILE ? pages : []) {
  const profiler = await page.context().newCDPSession(page);
  await profiler.send('Profiler.enable');
  await profiler.send('Profiler.start');
  profilers.push(profiler);
}
// A CDP profiler session dies with the page it was attached to, so profiling
// and browser recycling cannot both be on. Profiling is a dev tool used on
// short runs, so it wins and says so.
let browserRecycleEffective = BROWSER_RECYCLE;
if (PROFILE && BROWSER_RECYCLE && specs.length > BROWSER_RECYCLE) {
  console.warn(`!! --profile disables --browser-recycle; expect GL failures past ~4000 samples`);
  browserRecycleEffective = 0;
}

const t0 = Date.now();
// Frozen before scheduling: recycling swaps entries in pages[], so its length
// must never be read as the stride.
const workerCount = pages.length;
let done = 0, cardsTotal = 0, droppedTotal = 0, badLines = 0, failed = 0, resampled = 0;
const perScenario: Record<string, { imgs: number; cards: number }> = {};
const widthHist: Record<string, number> = {};
for (const [name] of WIDTH_BUCKETS) widthHist[name] = 0;
const bucketOf = (w: number) => (WIDTH_BUCKETS.find(([, lo, hi]) => w >= lo && w < hi) ?? WIDTH_BUCKETS[0])[0];

/** Every emitted number must be a finite value in [0,1]; pose needs 5+12 fields. */
function checkLine(kind: 'seg' | 'pose' | 'obb', line: string, id: string): boolean {
  const t = line.split(' ');
  if (t[0] !== '0') { console.error(`bad class ${id} ${kind}: ${t[0]}`); return false; }
  if (kind === 'pose' && t.length !== 17) { console.error(`bad pose arity ${id}: ${t.length} (want 17 = 5+12)`); return false; }
  if (kind === 'obb' && t.length !== 9) { console.error(`bad obb arity ${id}: ${t.length}`); return false; }
  for (let i = 1; i < t.length; i++) {
    // pose visibility flags sit at 6,9,12,15 (0-based 5+3k+2) and are 0|1|2
    const isVis = kind === 'pose' && i >= 5 && (i - 5) % 3 === 2;
    const v = Number(t[i]);
    if (!Number.isFinite(v)) { console.error(`non-finite ${id} ${kind} field ${i}`); return false; }
    if (isVis) { if (v !== 0 && v !== 1 && v !== 2) { console.error(`bad vis flag ${id}: ${v}`); return false; } continue; }
    if (v < 0 || v > 1) { console.error(`out-of-range ${id} ${kind} field ${i} = ${v}`); return false; }
  }
  return true;
}

const tiles: { id: string; img: string; cap: string }[] = [];
/** Images on disk for this render, including ones earlier invocations wrote. */
const countOnDisk = () => (existsSync(join(OUT, 'images')) ? readdirSync(join(OUT, 'images')).filter((f) => f.endsWith('.jpg')).length : 0);
/** Whether each accepted sample came out with no instances, in completion order. */
const emptyOf: boolean[] = [];
/** Empty-label rate in quarter q (0-3) of the accepted samples. */
function emptyRate(q: number) {
  const n = emptyOf.length; if (!n) return 0;
  const slice = emptyOf.slice(Math.floor((q * n) / 4), Math.floor(((q + 1) * n) / 4));
  return slice.length ? slice.filter(Boolean).length / slice.length : 0;
}
async function renderWorker(worker: number, batch: SampleSpec[]) {
  // Specs and seeds are generated before scheduling. A fixed stride also keeps
  // each worker's cache history independent of which page finishes first.
  let page = pages[worker];
  let onThisPage = 0;
  for (let i = worker; i < batch.length; i += workerCount) {
    const spec = batch[i];
    if (RECYCLE && onThisPage >= RECYCLE) {
      page = await recyclePage(worker, `${onThisPage} samples rendered`);
      onThisPage = 0;
    }
    let res: any;
    // One retry, on a fresh page, so a lost context costs a sample and not the
    // rest of the run.
    for (let attempt = 0; attempt < 2; attempt++) {
      onThisPage++;
      try {
        res = await page.evaluate(async (s) => {
          try { return await (window as any).CS.renderSample(s); }
          catch (e: any) { return { __error: String(e && e.stack || e) }; }
        }, spec as any);
      } catch (e: any) {
        console.error('sample', spec.id, 'failed:', e.message);
        res = { __dead: true };
      }
      // The page's own verdict, returned with the sample, so it cannot race.
      const gl = res?.gl;
      const broken = res?.__dead || (gl && (gl.contextLost || gl.sampleGlErrors > 0));
      if (!broken) break;
      const why = res?.__dead ? 'evaluate failed'
        : gl.contextLost ? 'WebGL context lost' : `${gl.sampleGlErrors} GL error(s)`;
      if (attempt === 0) {
        console.error(`sample ${spec.id}: ${why}; refusing output and recycling page ${worker}`);
        page = await recyclePage(worker, why);
        onThisPage = 0;
        res = null;
        continue;
      }
      console.error(`sample ${spec.id}: ${why} again on a fresh page; giving up on it`);
      res = null;
    }
    if (!res) { failed++; continue; }
    if (res?.__error) { console.error('sample', spec.id, 'threw in page:\n' + res.__error); failed++; continue; }
    await Bun.write(join(OUT, 'images', `${spec.id}.jpg`), Buffer.from(res.jpeg, 'base64'));
    const seg: string[] = [], pose: string[] = [], obb: string[] = [];
    const scale = 640 / Math.max(spec.width, spec.height);   // letterbox to 640
    for (const c of res.ann.cards) {
      const sl = '0 ' + c.poly.flat().map(fmt).join(' ');
      const pl = ['0', ...c.bbox.map(fmt), ...c.kp.flatMap((k: number[]) => [fmt(k[0]), fmt(k[1]), String(k[2])])].join(' ');
      const ol = '0 ' + c.obb.flat().map(fmt).join(' ');
      let ok = checkLine('seg', sl, spec.id) && checkLine('pose', pl, spec.id) && checkLine('obb', ol, spec.id);
      if (!ok) { badLines++; continue; }
      seg.push(sl); pose.push(pl); obb.push(ol);
      widthHist[bucketOf((c.wpx ?? 0) * scale)]++;
    }
    cardsTotal += seg.length;
    emptyOf.push(seg.length === 0);
    droppedTotal += res.dropped ?? 0;
    resampled += res.resamples ?? 0;
    const ps = (perScenario[spec.scenario] ??= { imgs: 0, cards: 0 });
    ps.imgs++; ps.cards += seg.length;
    const join1 = (xs: string[]) => (xs.length ? xs.join('\n') + '\n' : '');   // negatives get empty files
    await Bun.write(join(OUT, 'labels-seg', `${spec.id}.txt`), join1(seg));
    await Bun.write(join(OUT, 'labels-pose', `${spec.id}.txt`), join1(pose));
    await Bun.write(join(OUT, 'labels-obb', `${spec.id}.txt`), join1(obb));
    await Bun.write(join(OUT, 'meta', `${spec.id}.json`), JSON.stringify({ ...res.ann, seed: spec.seed, id: spec.id }));
    if (res.preview) {
      await Bun.write(join(OUT, 'preview', `${spec.id}.jpg`), Buffer.from(res.preview, 'base64'));
      tiles.push({ id: spec.id, img: res.preview, cap: `${spec.id} ${spec.scenario} n=${res.ann.cards.length}` });
    }
    done++;
    if (done % 25 === 0) console.log(`${done}/${COUNT}  ${(done / ((Date.now() - t0) / 1000)).toFixed(2)} img/s`);
  }
}
/** A sample counts as done only if every file it should have written is there. */
function alreadyRendered(spec: SampleSpec) {
  return existsSync(join(OUT, 'images', `${spec.id}.jpg`))
    && existsSync(join(OUT, 'meta', `${spec.id}.json`))
    && ['seg', 'pose', 'obb'].every((t) => existsSync(join(OUT, `labels-${t}`, `${spec.id}.txt`)));
}

let todo = SHARD ? specs.filter((_, k) => k % SHARD.n === SHARD.i) : specs;
if (RESUME) {
  const mine = todo;
  todo = mine.filter((spec) => !alreadyRendered(spec));
  const have = mine.length - todo.length;
  console.log(`resume: ${have} of ${mine.length} samples already on disk, rendering ${todo.length}`);
  if (!todo.length) console.log('nothing to render');
}

const batchSize = browserRecycleEffective || todo.length;
for (let start = 0; start < todo.length; start += batchSize) {
  if (start > 0) await recycleBrowser(`${start} of ${todo.length} samples rendered`);
  await Promise.all(pages.map((_, i) => renderWorker(i, todo.slice(start, start + batchSize))));
}

const sheets: string[] = [];
for (const [i, profiler] of profilers.entries()) {
  const { profile } = await profiler.send('Profiler.stop');
  await Bun.write(join(OUT, profilers.length === 1 ? 'render.cpuprofile' : `render-${i + 1}.cpuprofile`), JSON.stringify(profile));
  await profiler.detach();
}
if (GALLERY > 0) {
  // Tiles are held here, not in the page, so they survive every restart.
  const sheetPage = pages[0];
  for (const tile of tiles.sort((a, b) => Number(a.id) - Number(b.id))) {
    await sheetPage.evaluate(({ img, cap }) => (window as any).CS.addTile(img, cap), tile);
  }
  const sheetCount = await sheetPage.evaluate('window.CS.sheetPages(16)') as number;
  for (let p = 0; p < sheetCount; p++) {
    const sheet = await sheetPage.evaluate((i) => (window as any).CS.contactSheet(i, 16), p) as string;
    const f = join(OUT, 'preview', sheetCount === 1 ? 'contact-sheet.jpg' : `contact-sheet-${p + 1}.jpg`);
    await Bun.write(f, Buffer.from(sheet, 'base64'));
    sheets.push(f);
  }
  console.log('contact sheets ->\n  ' + sheets.join('\n  '));
}

for (const [k, task] of [['seg', 'segment'], ['pose', 'pose'], ['obb', 'obb']] as const) {
  await Bun.write(join(OUT, `data-${k}.yaml`),
    `path: ${OUT}\ntrain: images\nval: images\nnames:\n  0: card\n` +
    (k === 'pose' ? 'kpt_shape: [4, 3]\nflip_idx: [1, 0, 3, 2]\n' : '') + `task: ${task}\n`);
}

const secs = (Date.now() - t0) / 1000;
console.log(`done ${done}/${COUNT} in ${secs.toFixed(1)}s = ${(done / secs).toFixed(2)} img/s, ${cardsTotal} card instances (${(cardsTotal / Math.max(1, done)).toFixed(1)}/img)`);
console.log(`dropped ${droppedTotal} occluded/tiny instances, ${resampled} frames re-sampled to avoid an unlabelled visible card, ${badLines} rejected label lines, ${failed} failed samples`);

if (STATS) {
  const total = Object.values(widthHist).reduce((a, b) => a + b, 0) || 1;
  console.log('\ncard width after letterbox to 640:');
  for (const [name] of WIDTH_BUCKETS) {
    const n = widthHist[name];
    console.log(`  ${name.padStart(8)} ${String(n).padStart(6)}  ${(n / total * 100).toFixed(1).padStart(5)}%  ${'#'.repeat(Math.round(n / total * 50))}`);
  }
  if (RESUME) console.log(`\n(resumed run: ${done} rendered here, ${countOnDisk()} on disk)`);
  console.log('\nper scenario:');
  for (const s of SCENARIOS) {
    const p = perScenario[s]; if (!p) continue;
    console.log(`  ${s.padStart(9)}  ${String(p.imgs).padStart(5)} imgs  ${String(p.cards).padStart(6)} instances  ${(p.cards / p.imgs).toFixed(1)}/img`);
  }
  await Bun.write(join(OUT, SHARD ? `stats.shard-${SHARD.i}of${SHARD.n}.json` : 'stats.json'), JSON.stringify({
    seed: SEED, count: COUNT, mode: MODE, gpu, workers: pages.length, pageRecycle: RECYCLE,
    browserRecycle: BROWSER_RECYCLE, browserGenerations,
    mix: { ...MIX }, images: done, failed, instances: cardsTotal, recycles,
    dropped: droppedTotal, resampled, rejectedLines: badLines, imgPerSec: Number((done / secs).toFixed(2)),
    emptyFirstQuarter: emptyRate(0), emptyLastQuarter: emptyRate(3),
    widthHist, perScenario, sheets,
  }, null, 2));
  console.log('\nstats ->', join(OUT, SHARD ? `stats.shard-${SHARD.i}of${SHARD.n}.json` : 'stats.json'));
}
await browser.close();
server.stop(true);

// A renderer that dies mid-run writes plausible-looking output: solid-black
// images with empty label files, which train a detector to call cards
// background. Per-sample GL health should catch it, so this is the backstop --
// if the tail of the run stopped producing instances relative to its head,
// something degraded and the set must not be trained on.
const [q0, q3] = [emptyRate(0), emptyRate(3)];
const collapsed = emptyOf.length >= 400 && q3 > 0.5 && q3 > q0 * 2 + 0.15;
if (collapsed) {
  console.error(`\n!! empty-label rate went from ${(q0 * 100).toFixed(1)}% in the first quarter of`);
  console.error(`   the run to ${(q3 * 100).toFixed(1)}% in the last. The renderer degraded partway`);
  console.error('   through and this render set must not be trained on.');
}
if (failed || badLines) console.error(`\n!! ${failed} failed sample(s), ${badLines} rejected label line(s)`);
process.exit(failed || badLines || collapsed ? 1 : 0);
