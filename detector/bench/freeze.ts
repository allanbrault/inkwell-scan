// Freeze a suite: write bench/suites/<name>/ (see frozen.ts) from this
// machine's catalogs, so the suite renders the same scenes anywhere later.
//
//   bun run bench:freeze --name v3 --seed 3 --per 20
//   bun run bench:freeze --name v3 --seed 3 --per 20 --truth data/bench/v3   # and check it against a render
//
// --truth <rendered suite>: check that every labelled face of every rendered
//   scene is one of the cards its frozen scene draws, and take the drawn
//   prints' card ids and names from those files where they have them.
// --lists <dir>: draw from <dir>/<game>.txt (one print id per line) instead of
//   the prints with art on disk, to freeze a suite rendered from an older
//   catalog. Prints that left the catalog take their ground truth from --truth.
// --renderer <sha>: the commit that rendered the original frames (default: HEAD).
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { GAMES, ROOT, isPool, loadGame, readPrintIndex, artFile, type Game, type GameCatalog, type Print } from './catalog';
import { SUITES_DIR, stringifyFrozenGame, type FrozenGame, type FrozenManifest, type FrozenPrint } from './frozen';
import { PRESETS } from './presets';
import { BACKGROUNDS, SURFACES, buildScene, catalogFingerprint, type SurfaceKey } from './suite';
import { imageSize } from '../datagen/render/src/image-size';

const argv = process.argv.slice(2);
const arg = (n: string, d?: string) => { const i = argv.indexOf('--' + n); return i >= 0 ? argv[i + 1] : d; };

const NAME = arg('name') ?? (console.error('--name is required'), process.exit(2));
const SEED = Number(arg('seed', '1')) >>> 0;
const PER = Number(arg('per', '20'));
const TRUTH = arg('truth');
const LISTS = arg('lists');
const games = (arg('games', 'all') === 'all' ? [...GAMES] : arg('games')!.split(',')) as Game[];
const presets = arg('presets', 'all') === 'all' ? PRESETS.map((p) => p.id) : arg('presets')!.split(',');
for (const g of games) if (!isPool(g)) { console.error(`unknown game ${g}`); process.exit(2); }
const renderer = arg('renderer') ?? Bun.spawnSync(['git', 'rev-parse', '--short', 'HEAD'], { cwd: ROOT }).stdout.toString().trim();

const sceneFile = (dir: string, game: string, preset: string, i: number) => join(dir, game, preset, `${String(i).padStart(4, '0')}.json`);

/** Ground truth the rendered suite knows, by print id. */
function truthPrints(game: Game): Map<string, FrozenPrint> {
  const out = new Map<string, FrozenPrint>();
  if (!TRUTH) return out;
  for (const preset of presets) {
    const dir = join(TRUTH, game, preset);
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).filter((f) => /^\d+\.json$/.test(f))) {
      for (const c of JSON.parse(readFileSync(join(dir, f), 'utf8')).cards) {
        if (c.printId) out.set(c.printId, [c.printId, c.cardId, c.name, c.set ?? '']);
      }
    }
  }
  return out;
}

/** The catalog a listed suite drew from: the ids in <lists>/<game>.txt, sorted as loadGame sorts. */
function listedCatalog(game: Game, ids: string[], known: Map<string, FrozenPrint>): GameCatalog {
  const live = loadGame(game);
  const byId = new Map(live.prints.map((p) => [p.printId, p]));
  const index = new Map((readPrintIndex(game) ?? []).map((p) => [p.printId, p]));
  const sorted = [...new Set(ids)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const prints: Print[] = sorted.map((id) => {
    const p = byId.get(id);
    if (p) return p;
    const t = known.get(id), x = index.get(id);
    return { printId: id, cardId: t?.[1] ?? x?.cardId ?? id, name: t?.[2] ?? x?.name ?? '', set: t?.[3] ?? x?.setCode ?? '', file: artFile(game, id) ?? '' };
  });
  const landscapeIds = new Set(live.landscape.map((i) => live.prints[i].printId));
  for (const p of prints) {
    if (!byId.has(p.printId) && p.file && live.landscape.length) {
      const s = imageSize(p.file);
      if (s && s.width > s.height) landscapeIds.add(p.printId);
    }
  }
  return {
    ...live, prints,
    landscape: prints.flatMap((p, i) => (landscapeIds.has(p.printId) ? [i] : [])),
    rows: game === 'riftbound' ? prints.flatMap((p, i) => (/^\w+ Rune$/.test(p.name) ? [i] : [])) : [],
  };
}

const outDir = join(SUITES_DIR, NAME);
mkdirSync(outDir, { recursive: true });
const manifest: FrozenManifest = {
  name: NAME, seed: SEED, per: PER, games, presets, renderer,
  surfaces: Object.keys(SURFACES) as SurfaceKey[],
  backgrounds: BACKGROUNDS,
  catalogs: {},
};
let faces = 0, problems = 0;
const asset = (p: string | null) => p ?? '';
for (const game of games) {
  const known = truthPrints(game);
  const listFile = LISTS ? join(LISTS, `${game}.txt`) : null;
  const cat = listFile && existsSync(listFile)
    ? listedCatalog(game, readFileSync(listFile, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean), known)
    : loadGame(game);
  const at = new Map(cat.prints.map((p, i) => [p.printId, i]));
  const drawn: Record<string, FrozenPrint> = {};
  for (const preset of presets) for (let i = 0; i < PER; i++) {
    const scene = buildScene(cat, SEED, preset, i, asset);
    for (const t of Object.values(scene.truth)) {
      drawn[String(at.get(t.printId)!)] = known.get(t.printId) ?? [t.printId, t.cardId, t.name, t.set];
    }
    if (!TRUTH) continue;
    const f = sceneFile(TRUTH, game, preset, i);
    if (!existsSync(f)) { console.warn(`  ${game}/${preset}/${i}: not rendered in ${TRUTH}`); continue; }
    const drawnIds = new Set(Object.values(scene.truth).map((t) => t.printId));
    for (const c of JSON.parse(readFileSync(f, 'utf8')).cards) {
      faces++;
      if (c.printId && !drawnIds.has(c.printId)) {
        problems++;
        if (problems <= 20) console.error(`  MISMATCH ${scene.key}: rendered face ${c.printId} is not among the scene's draws`);
      }
    }
  }
  const want = TRUTH && existsSync(join(TRUTH, 'suite.json')) ? JSON.parse(readFileSync(join(TRUTH, 'suite.json'), 'utf8')).catalogs?.[game] : null;
  if (want && want.fingerprint !== catalogFingerprint(cat)) {
    problems++;
    console.error(`  ${game}: print list ${catalogFingerprint(cat)} (${cat.prints.length}) is not the one ${TRUTH} was drawn from, ${want.fingerprint} (${want.prints})`);
  }
  const order = Object.keys(drawn).sort((a, b) => Number(a) - Number(b));
  const fg: FrozenGame = {
    game, prints: cat.prints.length, fingerprint: catalogFingerprint(cat),
    landscape: cat.landscape, rows: cat.rows,
    drawn: Object.fromEntries(order.map((k) => [k, drawn[k]])),
  };
  writeFileSync(join(outDir, `${game}.json`), stringifyFrozenGame(fg));
  manifest.catalogs[game] = { prints: fg.prints, fingerprint: fg.fingerprint, drawn: order.length };
  console.log(`${game}: ${fg.prints} prints (${fg.fingerprint}), ${order.length} drawn`);
}
if (TRUTH) {
  manifest.faces = faces;
  console.log(`checked ${faces} rendered faces against the frozen draws: ${problems} mismatches`);
}
writeFileSync(join(outDir, 'suite.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(`-> ${outDir}`);
if (problems) process.exit(1);
