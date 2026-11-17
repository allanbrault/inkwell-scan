// Run the scan engine (detector + tracker + recognizer, exactly as an app runs
// it) over a rendered benchmark suite, through a harness page that exposes it
// as `window.bench` -- by default the demo's bench.html, which loads the
// models, banks and hash databases from demo/public/ like the demo does.
//
//   (bun run demo, or from demo/: bun --bun vite --port 4311 --host 127.0.0.1)
//   bun run bench:run --suite data/bench/v2 --label mine
//   bun run bench:run --suite data/bench/v2 --label mine-hash --recognizer hash
//   bun run bench:run --suite data/bench/v2 --label candidate --profile <scanner profile id>
//
// --harness <url>   the page (default $BENCH_HARNESS, else http://127.0.0.1:4310/bench.html)
// --bank trained|zeroshot   which embedding bank (default: the trained one when the page has it)
// --workers <n>     pages scanning in parallel, each with its own engine
//
// run.json records the run's settings and, per game, what the harness served
// (`window.bench.describe`: the detector's and recognizer's SHA-256, the bank's
// SHA-256, accept rule and fingerprint), so a run says which models and bank
// it measured: the released ones, or your own.
//
// Each frame is a fresh engine state, scanned --scans times (default 6) so the
// tracker's per-scan recognition budget and its zoomed second look reach every
// card, as on a paused video; the tracks of the last scan are what a hover or a
// scan would show. Writes <suite>/runs/<label>/<game>.jsonl, one line per frame,
// and resumes: frames already written are skipped.
import { chromium, type Page } from 'playwright-core';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ROOT, baseGame, isPool, type Game } from '../catalog';
import { chromiumArgs, chromiumPath } from '../../datagen/render/src/chromium';

const argv = process.argv.slice(2);
const arg = (n: string, d?: string) => { const i = argv.indexOf('--' + n); return i >= 0 ? argv[i + 1] : d; };

const SUITE = resolve(arg('suite') ?? (console.error('--suite is required'), process.exit(2)));
const LABEL = arg('label') ?? (console.error('--label is required'), process.exit(2));
const PROFILE = arg('profile');
const RECOGNIZER = arg('recognizer', 'embedding')!;
const SCANS = Number(arg('scans', '6'));
const HARNESS = arg('harness', process.env.BENCH_HARNESS || 'http://127.0.0.1:4310/bench.html')!;
const BANK = arg('bank');
const CHROME = arg('chrome') ?? chromiumPath();
// Without WebGPU (a headless Linux browser, for one) the detector runs on
// WASM, so frames go faster on more pages, each with its own workers, up to
// about half the CPU's threads.
const WORKERS = Number(arg('workers', '1'));
// `--print-preference <file.json>`: `{ "ranks": { "<printId>": 0, ... }, "lang": "fr" }`, which
// printing to name for an artwork printed several times (lower first), handed to the engine
// after each setGame.
const PREF = arg('print-preference') ? JSON.parse(readFileSync(arg('print-preference')!, 'utf8')) as { ranks: Record<string, number>; lang: string } : null;
const suite = JSON.parse(readFileSync(join(SUITE, 'suite.json'), 'utf8')) as { games: string[]; presets: string[] };
const games = arg('games') ? arg('games')!.split(',') : suite.games;
const presets = arg('presets') ? arg('presets')!.split(',') : suite.presets;
const OUT = join(SUITE, 'runs', LABEL);
mkdirSync(OUT, { recursive: true });

// The engine's commit: the repository the harness runs from ($BENCH_ENGINE_REPO,
// else the one this detector/ sits in), or $ENGINE_COMMIT when it is elsewhere.
const ENGINE_REPO = process.env.BENCH_ENGINE_REPO || ROOT;
const git = (args: string[]) => Bun.spawnSync(['git', ...args], { cwd: ENGINE_REPO }).stdout.toString().trim();
const runInfo = {
  label: LABEL, harness: HARNESS, profile: PROFILE ?? 'default', recognizer: RECOGNIZER, bank: BANK ?? 'default', printPreference: PREF?.lang ?? null,
  scans: SCANS, engine: process.env.ENGINE_COMMIT || (git(['rev-parse', '--short', 'HEAD']) || 'unknown') + (git(['status', '--porcelain', '--untracked-files=no']) ? '-dirty' : ''),
  started: new Date().toISOString(),
  /** Per game: what the harness served (bench.describe), when it can say. */
  models: {} as Record<string, unknown>,
};
const writeRunInfo = () => writeFileSync(join(OUT, 'run.json'), JSON.stringify(runInfo, null, 2));
writeRunInfo();

// The renderer's flags: on headless Linux, WebGL only reaches the GPU through ANGLE over EGL.
const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: chromiumArgs() });
const frames: string[] = [];
const pages: Page[] = [];
for (let w = 0; w < WORKERS; w++) {
  const page = await browser.newPage();
  page.on('pageerror', (e) => console.error('pageerror', e.message));
  await page.route('**/bench-frames/**', async (route) => {
    const i = Number(new URL(route.request().url()).pathname.split('/').pop());
    await route.fulfill({ body: readFileSync(frames[i]), contentType: 'image/jpeg' });
  });
  await page.goto(PROFILE ? `${HARNESS}?profile=${encodeURIComponent(PROFILE)}` : HARNESS);
  await page.waitForFunction('!!window.bench', null, { timeout: 60000 });
  pages.push(page);
}

const started = Date.now();
let done = 0;
for (const game of games) {
  if (!isPool(game)) { console.error(`unknown game ${game}`); continue; }
  const outFile = join(OUT, `${game}.jsonl`);
  const seen = new Set(existsSync(outFile)
    ? readFileSync(outFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).key) : []);
  const todo: { key: string; image: string }[] = [];
  for (const preset of presets) {
    const dir = join(SUITE, game, preset);
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).filter((f) => /^\d+\.json$/.test(f)).sort()) {
      const key = JSON.parse(readFileSync(join(dir, f), 'utf8')).key as string;
      if (!seen.has(key)) todo.push({ key, image: join(dir, f.replace('.json', '.jpg')) });
    }
  }
  if (!todo.length) continue;
  await Promise.all(pages.map((page) => onPage(page, game, () => setUp(page, game))));
  runInfo.models[game] = await pages[0].evaluate(async ({ game, rec, bank }) => {
    const b = (window as any).bench;
    return typeof b.describe === 'function' ? await b.describe(game, rec, bank) : null;
  }, { game: baseGame(game as Game), rec: RECOGNIZER, bank: BANK ?? null }).catch((e) => ({ error: String(e) }));
  writeRunInfo();
  let next = 0;
  await Promise.all(pages.map(async (page) => {
    while (next < todo.length) {
      const t = todo[next++];
      frames.push(t.image);
      const i = frames.length - 1;
      const t0 = Date.now();
      const tracks = await onPage(page, game, () => page.evaluate(async ({ i, scans }) => {
        const s = (window as any).bench;
        s.reset();
        let r: any;
        for (let k = 0; k < scans; k++) r = await s.scan(`/bench-frames/${i}`);
        return r.tracks.map((t: any) => ({
          bbox: [t.bbox.x, t.bbox.y, t.bbox.width, t.bbox.height],
          quad: t.quad ? t.quad.map((p: any) => [p.x, p.y]) : null,
          cardId: t.cardId, printId: t.printId,
        }));
      }, { i, scans: SCANS }));
      appendFileSync(outFile, JSON.stringify({ key: t.key, ms: Date.now() - t0, tracks }) + '\n');
      if (++done % 50 === 0) console.log(`${game} ${done} frames, ${((Date.now() - started) / done / 1000).toFixed(2)} s/frame`);
    }
  }));
}
console.log(`${done} frames -> ${OUT}`);
await browser.close();

/** Load a game (and the print preference) in a page's engine. */
async function setUp(page: Page, game: string) {
  await page.evaluate(async ({ game, rec, bank }) => { await (window as any).bench.setGame(game, rec, bank); },
    { game: baseGame(game as Game), rec: RECOGNIZER, bank: BANK ?? null });
  if (PREF) await page.evaluate(({ game, ranks }) => (window as any).bench.setPrintPreference(game, ranks), { game: baseGame(game as Game), ranks: PREF.ranks });
}

/**
 * A dev server reloads the page once, when it first bundles the workers'
 * dependencies: wait for the page to come back, load the game again and redo
 * the step that the reload cut short.
 */
async function onPage<T>(page: Page, game: string, step: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await step();
    } catch (e) {
      if (attempt >= 3 || !/context was destroyed|navigat/i.test(String(e))) throw e;
      console.warn('the harness page reloaded; loading the game again');
      await page.waitForLoadState('load');
      await page.waitForFunction('!!window.bench', null, { timeout: 60000 });
      await setUp(page, game).catch(() => {});
    }
  }
}
