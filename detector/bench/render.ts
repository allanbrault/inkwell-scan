// Render a benchmark suite to disk: every (game, preset, index) scene of one
// seed, as the image a model is scored on plus its ground truth.
//
//   bun run bench:render --suite v2                             # the frozen suite v2, all of it
//   bun run bench:render --suite v2 --games riftbound --per 3   # its first 3 scenes per preset, one game
//   bun run bench:render --seed 1 --per 20                      # a fresh suite from this machine's catalogs
//   bun run bench:render --seed 7 --games riftbound --presets competition,overlap --per 5 --preview
//
// --suite <name|dir> renders a frozen suite (bench/suites/<name>, see frozen.ts):
// its seed, games, presets and draws, whatever this machine's catalogs hold.
// It refuses to start without the surface textures the suite was rendered
// with, because they decide part of every scene's layout.
//
// <out>/<game>/<preset>/<index>.jpg        the frame
// <out>/<game>/<preset>/<index>.json       ground truth: every labelled face, its print, quad, visible fraction
// <out>/<game>/<preset>/<index>.preview.jpg  with --preview: the labels drawn on it
// <out>/suite.json                          seed, presets, per-game catalog fingerprints, timings
//
// A scene already on disk is skipped, so an interrupted run resumes.
import { chromium } from 'playwright-core';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromiumArgs, chromiumPath } from '../datagen/render/src/chromium';
import { GAMES, ROOT, isPool, loadGame, type Game, type GameCatalog } from './catalog';
import { frozenCatalog, loadManifest } from './frozen';
import { PRESETS } from './presets';
import { startServer } from './server';
import { BACKGROUNDS, BG_DIR, SURFACES, SURFACE_FILES, buildScene, catalogFingerprint } from './suite';

const argv = process.argv.slice(2);
const arg = (n: string, d?: string) => { const i = argv.indexOf('--' + n); return i >= 0 ? argv[i + 1] : d; };
const flag = (n: string) => argv.includes('--' + n);

const frozen = arg('suite') ? loadManifest(arg('suite')!) : null;
const fm = frozen?.manifest;
const SEED = fm ? fm.seed : Number(arg('seed', '1')) >>> 0;
const PER = Number(arg('per', String(fm?.per ?? 10)));
const OUT = resolve(arg('out', join(ROOT, 'data/bench', fm ? fm.name : `seed-${SEED}`))!);
const PREVIEW = flag('preview');
const games = (arg('games', 'all') === 'all' ? [...(fm?.games ?? GAMES)] : arg('games')!.split(',')) as Game[];
const presets = arg('presets', 'all') === 'all' ? [...(fm?.presets ?? PRESETS.map((p) => p.id))] : arg('presets')!.split(',');
for (const g of games) if (!isPool(g) || (fm && !fm.games.includes(g))) { console.error(`unknown game ${g}`); process.exit(2); }
for (const p of presets) if (!PRESETS.some((x) => x.id === p) || (fm && !fm.presets.includes(p))) { console.error(`unknown preset ${p}`); process.exit(2); }
if (fm && PER > fm.per) { console.error(`suite ${fm.name} has ${fm.per} scenes per preset`); process.exit(2); }

let backgrounds = BACKGROUNDS;
if (fm) {
  const missing = fm.surfaces.filter((k) => !SURFACES[k]);
  if (missing.length) {
    console.error(`suite ${fm.name} was rendered with ${missing.map((k) => `assets/surfaces/${SURFACE_FILES[k]}`).join(', ')}, `
      + 'which decide part of each scene\'s layout: without them every scene would differ. Restore them first.');
    process.exit(2);
  }
  backgrounds = fm.backgrounds;
  const absent = backgrounds.filter((b) => !existsSync(join(BG_DIR, b)));
  if (absent.length) {
    console.warn(`${absent.length} of the suite's ${backgrounds.length} background photos are not in ${BG_DIR}: `
      + 'a scene that uses one gets a plain stand-in (same layout, other pixels). `bun run bench:backgrounds` fetches the public ones.');
  }
}

const { server, base, asset } = await startServer(0);
const browser = await chromium.launch({ executablePath: chromiumPath(), headless: true, args: chromiumArgs() });
const page = await browser.newPage();
page.on('pageerror', (e) => console.error('PAGE ERROR', e.message));
await page.goto(`${base}/render`, { waitUntil: 'load' });
await page.waitForFunction('!!window.CS', null, { timeout: 30000 });
console.log('GPU renderer:', await page.evaluate('window.CS.gpu()'));

const fingerprints: Record<string, { prints: number; fingerprint: string }> = {};
const noArt: Record<string, number> = {};
const t0 = Date.now();
let done = 0, skipped = 0, faces = 0;
const total = games.length * presets.length * PER;
for (const game of games) {
  let cat: GameCatalog;
  if (frozen) {
    const fc = frozenCatalog(frozen.dir, game);
    cat = fc;
    fingerprints[game] = { prints: fc.indexed, fingerprint: fm!.catalogs[game].fingerprint };
    if (fc.noArt.length) {
      noArt[game] = fc.noArt.length;
      console.warn(`${game}: no art on this machine for ${fc.noArt.length} of the ${fm!.catalogs[game].drawn} prints the suite draws `
        + `(drawn as blank cards, never scored), e.g. ${fc.noArt.slice(0, 3).join(', ')}`);
    }
  } else {
    cat = loadGame(game);
    fingerprints[game] = { prints: cat.prints.length, fingerprint: catalogFingerprint(cat) };
  }
  for (const preset of presets) {
    const dir = join(OUT, game, preset);
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < PER; i++) {
      const stem = join(dir, String(i).padStart(4, '0'));
      if (existsSync(`${stem}.json`)) { skipped++; continue; }
      const scene = buildScene(cat, SEED, preset, i, asset, PREVIEW, backgrounds);
      const res = await page.evaluate((spec) => (window as any).CS.renderSample(spec), scene.spec) as {
        jpeg: string; preview: string | null; ann: { width: number; height: number; variant?: string; labelPolicy: string; ignore?: number[][]; cards: any[] };
      };
      writeFileSync(`${stem}.jpg`, Buffer.from(res.jpeg, 'base64'));
      if (res.preview) writeFileSync(`${stem}.preview.jpg`, Buffer.from(res.preview, 'base64'));
      const W = res.ann.width, H = res.ann.height;
      const area = (q: number[][]) => Math.abs(q.reduce((a, [x1, y1], k) => {
        const [x2, y2] = q[(k + 1) % q.length]; return a + x1 * W * y2 * H - x2 * W * y1 * H;
      }, 0)) / 2;
      const cards = res.ann.cards.map((c) => ({
        ...(c.cardId ? scene.truth[c.cardId] : {}),
        overlay: !!c.overlay,
        wpx: c.wpx,
        visFrac: Math.round(Math.min(1, c.visPx / Math.max(1, area(c.quad))) * 1000) / 1000,
        quad: c.quad, bbox: c.bbox, poly: c.poly,
      }));
      faces += cards.length;
      writeFileSync(`${stem}.json`, JSON.stringify({
        key: scene.key, game, preset, index: i, seed: scene.spec.seed, width: W, height: H,
        variant: res.ann.variant ?? null, labelPolicy: res.ann.labelPolicy, ignore: res.ann.ignore ?? [], cards,
      }));
      done++;
      if (done % 10 === 0) {
        const rate = done / ((Date.now() - t0) / 1000);
        console.log(`${done + skipped}/${total}  ${rate.toFixed(2)} scenes/s  eta ${Math.round((total - done - skipped) / rate)} s`);
      }
    }
  }
}
const sha = Bun.spawnSync(['git', 'rev-parse', '--short', 'HEAD'], { cwd: ROOT }).stdout.toString().trim();
const dirty = Bun.spawnSync(['git', 'status', '--porcelain', 'datagen', 'bench'], { cwd: ROOT }).stdout.toString().trim() !== '';
writeFileSync(join(OUT, 'suite.json'), JSON.stringify({
  ...(fm ? { frozen: fm.name, originalRenderer: fm.renderer } : {}),
  renderer: (sha || 'unknown') + (dirty ? '-dirty' : ''), seed: SEED, per: PER, games, presets, catalogs: fingerprints,
  ...(Object.keys(noArt).length ? { noArt } : {}),
  rendered: done, skipped, faces, seconds: Math.round((Date.now() - t0) / 1000),
}, null, 2));
console.log(`${done} rendered, ${skipped} already on disk, ${faces} faces -> ${OUT}`);
await browser.close();
server.stop(true);
