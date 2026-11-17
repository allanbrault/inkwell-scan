import { chromium } from 'playwright-core';
import { readdirSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { join, dirname, resolve, basename } from 'node:path';
import { REPO_ROOT, cdnMirrorRoot, imageRoot, printIndexPath, resolvePrintImagePath } from '@inkwell/card-recognition/paths';
import { isRecognitionGameId, type PrintIndex } from '@inkwell/card-recognition/types';
import {
  mulberry32, pickScenario, sizeFor, cardBudget, WIDTH_BUCKETS, SCENARIOS,
  type SampleSpec, type CardAsset, type Scenario,
} from './scenarios';

const argv = process.argv.slice(2);
const arg = (n: string, d?: string) => { const i = argv.indexOf('--' + n); return i >= 0 ? argv[i + 1] : d; };
const flag = (n: string) => argv.includes('--' + n);

const COUNT = Number(arg('count', '10'));
const OUT = resolve(arg('out', 'out/demo')!);
const SEED = Number(arg('seed', '42'));
const MODE = arg('scenario', 'mix')!;
const PREVIEW = flag('preview');
const GALLERY = Number(arg('gallery', PREVIEW ? '12' : '0'));
const STATS = flag('stats');
// --scenario recog | recog-scenes (the recognizer's training renders, see the README):
//   --game <id>       whose prints to render, from data/<game>/recognition/prints.json
//   --per-card <n>    recog: renders per print (overrides --count with n x prints)
//   --shard <i>/<n>   render every n-th sample starting at i, for parallel runs
//   --min-visible <f> share of a face that must stay visible to be cropped (0.6)
//   --min-px <n>      recog-scenes: smallest card worth a crop, px across (28)
// recog is one card close up per render; recog-scenes is a detector scene of
// the game's prints, cut into one crop per visible face.
const SCENES = MODE === 'recog-scenes';
const RECOG = MODE === 'recog' || SCENES;
const GAME = arg('game', 'lorcana')!;
const PER_CARD = Number(arg('per-card', '0'));
const [SHARD_I, SHARD_N] = (arg('shard', '0/1')!).split('/').map(Number);
const MIN_VISIBLE = Number(arg('min-visible', '0.6'));
const MIN_PX = Number(arg('min-px', '28'));

const PKG = dirname(import.meta.dir);
const REPO = REPO_ROOT;
// Same variables the lorcana toolkit and the recognition CLI honour, so all
// three read one tree; the defaults are the repo-root ones.
const LORCANA_IMAGES = process.env.LORCANA_IMAGE_DIR || `${REPO}/public/lorcana/images`;
const LORCANA = `${LORCANA_IMAGES}/cards/en/full`;
const FOIL = `${LORCANA_IMAGES}/cards/en/foil-masks`;
const OTHER = imageRoot();
// Yu-Gi-Oh!'s art is read from the local image mirror when one exists, not the image root.
const MIRROR = cdnMirrorRoot();
// The card back every scene uses. Without one on disk the page paints a plain
// generated back instead (scene.ts plainBackTex).
const BACKS = process.env.CARD_SYNTH_BACK || `${LORCANA_IMAGES}/card-back.jpg`;
// Backdrop photos (optional): a folder of .jpg files.
const BGS = process.env.CARD_SYNTH_BACKGROUNDS || `${REPO}/data/backgrounds`;
const ALLOW = [LORCANA_IMAGES, FOIL, OTHER, MIRROR, BGS, dirname(BACKS)];

/** Lorcana ids that have a published foil mask (<set>-<num>.webp). */
const foilIds = new Set(existsSync(FOIL) ? readdirSync(FOIL).filter((f) => f.endsWith('.webp')) : []);

function samplePool(rng: () => number): CardAsset[] {
  const pool: CardAsset[] = [];
  const take = (dir: string, n: number, lorcana: boolean) => {
    if (!existsSync(dir)) return;
    const files = readdirSync(dir).filter((f) => f.endsWith('.webp') || f.endsWith('.jpg'));
    for (let i = 0; i < n && files.length; i++) {
      const f = files[Math.floor(rng() * files.length)];
      const mask = lorcana && foilIds.has(f) ? join(FOIL, f) : null;
      pool.push({ url: join(dir, f), foilMask: mask });
    }
  };
  take(LORCANA, 300, true);
  for (const g of ['riftbound', 'pokemon', 'mtg', 'swu', 'fab']) take(join(OTHER, g), 300, false);
  take(join(MIRROR, 'yugioh', 'en', 'full'), 300, false);
  return pool;
}

/**
 * recog: every print of one game, in the print index the recognition CLI
 * writes (`bun run recognition prints <game>`), keyed by printId. Lorcana's
 * prints point at the 440px thumbnails; the full-size scan beside it is used
 * when it is on disk, since the renderer can afford the texture.
 */
function printPool(game: string): CardAsset[] {
  if (!isRecognitionGameId(game)) { console.error(`unknown game ${game}`); process.exit(1); }
  const idx = printIndexPath(game);
  if (!existsSync(idx)) { console.error(`no print index at ${idx} -- run: bun run recognition prints ${game}`); process.exit(1); }
  const index = JSON.parse(readFileSync(idx, 'utf8')) as PrintIndex;
  const pool: CardAsset[] = [];
  let missing = 0;
  for (const p of index.prints) {
    let file = resolvePrintImagePath(game, p);
    const full = file.replace('/thumbnail/', '/full/');
    if (game === 'lorcana' && full !== file && existsSync(full)) file = full;
    if (!existsSync(file)) { missing++; continue; }
    const mask = game === 'lorcana' && foilIds.has(`${p.printId}.webp`) ? join(FOIL, `${p.printId}.webp`) : null;
    pool.push({ url: file, foilMask: mask, key: p.printId });
  }
  console.log(`prints: ${index.prints.length} in ${idx}, ${pool.length} with art on disk${missing ? `, ${missing} missing` : ''}`);
  return pool;
}

const rngPool = mulberry32(SEED ^ 0x9e37);
const POOL = RECOG ? printPool(GAME) : samplePool(rngPool);
const BGFILES = existsSync(BGS) ? readdirSync(BGS).filter((f) => f.endsWith('.jpg')).map((f) => join(BGS, f)) : [];
console.log(`pool: ${POOL.length} cards (${POOL.filter((p) => p.foilMask).length} with foil masks), ${BGFILES.length} backgrounds`);
if (!POOL.length) { console.error('no card images found'); process.exit(1); }
const HAVE_BACK = existsSync(BACKS);
if (RECOG && !HAVE_BACK) console.warn(`no card back at ${BACKS}: using a plain generated one (set CARD_SYNTH_BACK to an image)`);

// ---- server ----
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === '/') return new Response(Bun.file(`${PKG}/src/page/index.html`), { headers: { 'content-type': 'text/html' } });
    if (u.pathname === '/page.js') return new Response(Bun.file(`${PKG}/dist/page.js`), { headers: { 'content-type': 'text/javascript' } });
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

// ---- specs ----
// recog: the target (cards[0]) walks a seeded shuffle of every print, so each
// print gets `--per-card` renders; the rest of the budget is random prints for
// the overlapping card and the mat. recog-scenes: every card of every scene
// walks the same shuffle, so prints come out evenly however many faces a scene
// shows. Specs are a pure function of the seed and the print index, so a re-run
// with the same arguments skips what is on disk.
const TOTAL = RECOG && !SCENES && PER_CARD > 0 ? PER_CARD * POOL.length : COUNT;
const order = [...POOL.keys()];
if (RECOG) {
  const rs = mulberry32(SEED ^ 0x5eed);
  for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(rs() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
}
const rng = mulberry32(SEED);
const specs: SampleSpec[] = [];
let skippedExisting = 0;
const toAsset = (a: CardAsset): CardAsset => ({ url: asset(a.url), foilMask: a.foilMask ? asset(a.foilMask) : null, key: a.key });
let cursor = 0;
for (let i = 0; i < TOTAL; i++) {
  const sc = pickScenario(rng, MODE);
  const [w, h] = sizeFor(sc);
  const n = cardBudget(sc);
  const cards: CardAsset[] = [];
  for (let k = 0; k < n; k++) {
    const a = SCENES ? POOL[order[cursor++ % order.length]]
      : RECOG && k === 0 ? POOL[order[i % order.length]] : POOL[Math.floor(rng() * POOL.length)];
    cards.push(toAsset(a));
  }
  const bgs: string[] = [];
  for (let k = 0; k < Math.min(3, BGFILES.length); k++) bgs.push(asset(BGFILES[Math.floor(rng() * BGFILES.length)]));
  const id = String(i).padStart(RECOG ? 7 : 6, '0');
  if (i % SHARD_N !== SHARD_I) continue;
  if (RECOG && existsSync(join(OUT, 'meta', `${id}.json`))) { skippedExisting++; continue; }
  specs.push({
    id, seed: (SEED * 1000003 + i * 7919) >>> 0, scenario: sc,
    width: w, height: h, cards, backUrl: HAVE_BACK ? asset(BACKS) : '', bgPhotoUrls: bgs,
    preview: i < GALLERY,
    ...(RECOG ? { minVisible: MIN_VISIBLE } : {}),
    ...(SCENES ? { cropAll: true, minPx: MIN_PX } : {}),
  });
}
if (RECOG) console.log(`${MODE} ${GAME}: ${TOTAL} samples, shard ${SHARD_I}/${SHARD_N} has ${specs.length} to render (${skippedExisting} already on disk)`);

// ---- browser ----
// Same resolution and flags as the detector's renderer:
// $CHROME_PATH, the Mac's pinned Chrome for Testing, then playwright's own
// install (`bunx playwright-core install chromium`). On Linux ANGLE must go
// through EGL: plain GL wants an X display and on a headless box silently fell
// back to SwiftShader even with a GPU present. SOFTWARE_GL=1 forces SwiftShader.
const MAC_CHROME = `${process.env.HOME}/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`;
const CHROME = [process.env.CHROME_PATH, MAC_CHROME].find((p): p is string => !!p && existsSync(p));
const GL = process.env.SOFTWARE_GL === '1' ? ['--use-gl=swiftshader', '--use-angle=swiftshader']
  : process.platform === 'darwin' ? ['--enable-gpu', '--use-gl=angle', '--use-angle=metal']
  : ['--enable-gpu', '--use-gl=angle', '--use-angle=gl-egl'];
const browser = await chromium.launch({
  executablePath: CHROME,
  headless: true,
  args: [...GL, '--ignore-gpu-blocklist', '--enable-unsafe-swiftshader',
    '--no-sandbox', '--disable-dev-shm-usage', '--enable-webgl', '--hide-scrollbars'],
});
const page = await browser.newPage();
page.on('pageerror', (e) => console.error('PAGE ERROR', e.message, e.stack?.split('\n').slice(0, 4).join('\n')));
page.on('console', (m) => { if (m.type() === 'error') console.error('console:', m.text()); });
await page.goto(BASE, { waitUntil: 'load' });
await page.waitForFunction('!!window.CS', null, { timeout: 30000 });
const gpu = await page.evaluate('window.CS.gpu()');
console.log('GPU renderer:', gpu);
if (/swiftshader/i.test(String(gpu)) && process.env.SOFTWARE_GL !== '1') {
  console.warn('!! WebGL fell back to SwiftShader (software, ~10x slower): no usable GPU through ANGLE');
}

for (const d of RECOG ? ['crops', 'meta', 'preview'] : ['images', 'labels-seg', 'labels-pose', 'labels-obb', 'meta', 'preview']) mkdirSync(join(OUT, d), { recursive: true });

const fmt = (n: number) => n.toFixed(6);
const t0 = Date.now();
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

for (const spec of specs) {
  let res: any;
  try {
    res = await page.evaluate(async (s) => {
      try { return await (window as any).CS.renderSample(s); }
      catch (e: any) { return { __error: String(e && e.stack || e) }; }
    }, spec as any);
  } catch (e: any) { console.error('sample', spec.id, 'failed:', e.message); failed++; continue; }
  if (res?.__error) { console.error('sample', spec.id, 'threw in page:\n' + res.__error); failed++; continue; }
  if (RECOG) {
    // One crop + one meta per face (recog: the target, id <sample>; scenes:
    // every face, id <sample>-<k>). Every sample also leaves meta/<sample>.json
    // -- the face itself for a close-up, a marker for a scene, `skipped` when
    // nothing usable came out -- so a resumed run never re-renders it.
    const crops: any[] = res.crops ?? [];
    const kind = SCENES ? 'scene' : 'closeup';
    const faceMeta = (id: string, c: any) => ({
      id, art: c.art, kind, scenario: spec.scenario, w: c.w, h: c.h, corners: c.corners,
      visFrac: Number(c.visFrac.toFixed(4)), wpx: c.wpx, seed: spec.seed,
    });
    if (SCENES) {
      for (const [k, c] of crops.entries()) {
        await Bun.write(join(OUT, 'crops', `${spec.id}-${k}.jpg`), Buffer.from(c.jpeg, 'base64'));
        await Bun.write(join(OUT, 'meta', `${spec.id}-${k}.json`), JSON.stringify(faceMeta(`${spec.id}-${k}`, c)));
      }
      await Bun.write(join(OUT, 'meta', `${spec.id}.json`), JSON.stringify({ id: spec.id, scene: spec.scenario, faces: crops.length, seed: spec.seed }));
    } else {
      const c = crops[0];
      if (c) await Bun.write(join(OUT, 'crops', `${spec.id}.jpg`), Buffer.from(c.jpeg, 'base64'));
      await Bun.write(join(OUT, 'meta', `${spec.id}.json`), JSON.stringify(
        c ? faceMeta(spec.id, c) : { id: spec.id, art: spec.cards[0].key, skipped: true, seed: spec.seed }));
    }
    cardsTotal += crops.length;
    if (!crops.length) droppedTotal++;
    resampled += res.resamples ?? 0;
    if (res.preview) {
      await page.evaluate(([img, cap]) => (window as any).CS.addTile(img, cap),
        [res.preview, `${spec.id} ${spec.scenario} ${crops.length} crops`] as [string, string]);
    }
    done++;
    if (done % 25 === 0) console.log(`${done}/${specs.length}  ${(done / ((Date.now() - t0) / 1000)).toFixed(2)} img/s`);
    continue;
  }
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
    await page.evaluate(([img, cap]) => (window as any).CS.addTile(img, cap),
      [res.preview, `${spec.id} ${spec.scenario} n=${res.ann.cards.length}`] as [string, string]);
  }
  done++;
  if (done % 25 === 0) console.log(`${done}/${COUNT}  ${(done / ((Date.now() - t0) / 1000)).toFixed(2)} img/s`);
}
if (RECOG) {
  const secs = (Date.now() - t0) / 1000;
  console.log(`${MODE}: ${done} rendered in ${secs.toFixed(1)}s = ${(done / Math.max(secs, 1e-3)).toFixed(2)} img/s, ${cardsTotal} crops (${(cardsTotal / Math.max(secs, 1e-3)).toFixed(2)}/s), ${droppedTotal} without a usable face, ${resampled} re-sampled, ${failed} failed`);
}

const sheets: string[] = [];
if (GALLERY > 0) {
  const pages = await page.evaluate('window.CS.sheetPages(16)') as number;
  for (let p = 0; p < pages; p++) {
    const sheet = await page.evaluate((i) => (window as any).CS.contactSheet(i, 16), p) as string;
    const f = join(OUT, 'preview', pages === 1 ? 'contact-sheet.jpg' : `contact-sheet-${p + 1}.jpg`);
    await Bun.write(f, Buffer.from(sheet, 'base64'));
    sheets.push(f);
  }
  console.log('contact sheets ->\n  ' + sheets.join('\n  '));
}

for (const [k, task] of RECOG ? [] : [['seg', 'segment'], ['pose', 'pose'], ['obb', 'obb']] as const) {
  await Bun.write(join(OUT, `data-${k}.yaml`),
    `path: ${OUT}\ntrain: images\nval: images\nnames:\n  0: card\n` +
    (k === 'pose' ? 'kpt_shape: [4, 3]\nflip_idx: [1, 0, 3, 2]\n' : '') + `task: ${task}\n`);
}

const secs = (Date.now() - t0) / 1000;
if (!RECOG) console.log(`done ${done}/${COUNT} in ${secs.toFixed(1)}s = ${(done / secs).toFixed(2)} img/s, ${cardsTotal} card instances (${(cardsTotal / Math.max(1, done)).toFixed(1)}/img)`);
if (!RECOG) console.log(`dropped ${droppedTotal} occluded/tiny instances, ${resampled} frames re-sampled to avoid an unlabelled visible card, ${badLines} rejected label lines, ${failed} failed samples`);

if (STATS && !RECOG) {
  const total = Object.values(widthHist).reduce((a, b) => a + b, 0) || 1;
  console.log('\ncard width after letterbox to 640:');
  for (const [name] of WIDTH_BUCKETS) {
    const n = widthHist[name];
    console.log(`  ${name.padStart(8)} ${String(n).padStart(6)}  ${(n / total * 100).toFixed(1).padStart(5)}%  ${'#'.repeat(Math.round(n / total * 50))}`);
  }
  console.log('\nper scenario:');
  for (const s of SCENARIOS) {
    const p = perScenario[s]; if (!p) continue;
    console.log(`  ${s.padStart(9)}  ${String(p.imgs).padStart(5)} imgs  ${String(p.cards).padStart(6)} instances  ${(p.cards / p.imgs).toFixed(1)}/img`);
  }
  await Bun.write(join(OUT, 'stats.json'), JSON.stringify({
    seed: SEED, count: COUNT, mode: MODE, images: done, failed, instances: cardsTotal,
    dropped: droppedTotal, resampled, rejectedLines: badLines, imgPerSec: Number((done / secs).toFixed(2)),
    widthHist, perScenario, sheets,
  }, null, 2));
  console.log('\nstats ->', join(OUT, 'stats.json'));
}
await browser.close();
server.stop(true);
process.exit(0);
