// Score engine runs against a suite's ground truth.
//
//   bun run bench:score --suite <dir> --runs mine               # one run's tables
//   bun run bench:score --suite <dir> --runs mine,mine-hash     # side by side + paired difference
//
// A face is SCORED when at least half of it is visible and it is at least
// MIN_PX (32) source pixels across: smaller or more covered faces are ignored,
// never counted against a model, and a detection on one is not a false hit.
// Predictions are matched to faces by box IoU >= 0.5, greedily, best first.
//
// Each scored face ends as one of:
//   right   detected and named as the face's card
//   wrong   detected and named as another card     (the costly error: a wrong price, a wrong add)
//   silent  detected, no name shown
//   missed  not detected
// plus PHANTOM: a name shown on something that is no scored card (a back, a
// deck box, the mat). Identity is checked at three levels: the printing, the
// card (the app's identity: oracle id for MTG), and the printed name.
//
// A face whose print had no art on the rendering machine (`noArt`, drawn as a
// blank card) is never scored.
//
// The headline is the macro average: per game, the mean over presets (each
// situation weighs the same, however many cards it shows), then the mean over
// games. The paired difference between two runs is bootstrapped over scenes.
// The first run also gets the pooled tables, per game and per preset (found,
// right, wrong, silent, missed over every scored face).
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { GAME_LABELS, baseGame, loadGame, readPrintIndex, type Game } from '../catalog';

const argv = process.argv.slice(2);
const arg = (n: string, d?: string) => { const i = argv.indexOf('--' + n); return i >= 0 ? argv[i + 1] : d; };
const SUITE = resolve(arg('suite') ?? (console.error('--suite is required'), process.exit(2)));
const RUNS = (arg('runs') ?? (console.error('--runs is required'), process.exit(2))).split(',');
// --out <dir>: where score-<level>.json goes (default: each run's own directory).
const OUT_DIR = arg('out');
const LEVEL = (arg('level', 'card') as 'print' | 'card' | 'name');
// --card-ids local (default): a face's card is the card this machine's print
// index files its print under, the id space the engine's bank answers in, so
// a catalog that groups prints into cards differently (Magic's card ids) still
// scores a right answer as right. A print the index lacks keeps the suite's
// card id. --card-ids suite: the suite's own card ids, as rendered.
const CARD_IDS = arg('card-ids', 'local') as 'local' | 'suite';
const MIN_PX = Number(arg('min-px', '32'));
const MIN_VIS = Number(arg('min-vis', '0.5'));
const IOU = 0.5;

const suite = JSON.parse(readFileSync(join(SUITE, 'suite.json'), 'utf8')) as { games: Game[]; presets: string[]; seed: number; per: number };

interface Face { printId: string; cardId: string; name: string; bbox: number[]; wpx: number; visFrac: number; overlay: boolean; noArt?: boolean }
interface Scene { key: string; game: Game; preset: string; W: number; H: number; faces: Face[]; ignore: number[][] }
interface Track { bbox: number[]; cardId: string | null; printId: string | null }

const scenes: Scene[] = [];
for (const game of suite.games) for (const preset of suite.presets) {
  const dir = join(SUITE, game, preset);
  if (!existsSync(dir)) continue;
  for (const f of readdirSync(dir).filter((f) => /^\d+\.json$/.test(f)).sort()) {
    const j = JSON.parse(readFileSync(join(dir, f), 'utf8'));
    scenes.push({ key: j.key, game, preset, W: j.width, H: j.height, faces: j.cards, ignore: j.ignore ?? [] });
  }
}

const sceneByKey = new Map(scenes.map((s) => [s.key, s]));

// Names for predictions (--level name only): the bank answers with print and
// card ids of the same index, named by the game's print index.
type Names = { byPrint: Map<string, { cardId: string; name: string }>; byCard: Map<string, string> };
const names = new Map<string, Names>();
const noNames: Names = { byPrint: new Map(), byCard: new Map() };
const localCards = new Map<string, Map<string, string>>();
if (LEVEL === 'card' && CARD_IDS === 'local') for (const g of suite.games) {
  const index = readPrintIndex(baseGame(g));
  if (index) localCards.set(g, new Map(index.map((p) => [p.printId, p.cardId])));
}
if (LEVEL === 'name') for (const g of suite.games) {
  // A variant pool (pokemon-fr) holds only the prints with its art; the engine
  // answers from the base game's whole bank, so names come from the base game.
  const cat = loadGame(baseGame(g));
  names.set(g, {
    byPrint: new Map(cat.prints.map((p) => [p.printId, { cardId: p.cardId, name: p.name }])),
    byCard: new Map(cat.prints.map((p) => [p.cardId, p.name])),
  });
}

const px = (b: number[], W: number, H: number) => [(b[0] - b[2] / 2) * W, (b[1] - b[3] / 2) * H, (b[0] + b[2] / 2) * W, (b[1] + b[3] / 2) * H];
const iou = (a: number[], b: number[]) => {
  const ix = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])), iy = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  const i = ix * iy, u = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - i;
  return u > 0 ? i / u : 0;
};
/** Fraction of box a inside box b. */
const ioa = (a: number[], b: number[]) => {
  const ix = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])), iy = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  return ix * iy / Math.max(1e-9, (a[2] - a[0]) * (a[3] - a[1]));
};

type Tally = { faces: number; right: number; wrong: number; silent: number; missed: number; phantom: number; frames: number };
const zero = (): Tally => ({ faces: 0, right: 0, wrong: 0, silent: 0, missed: 0, phantom: 0, frames: 0 });

function scoreScene(s: Scene, tracks: Track[]): Tally {
  const t = zero(); t.frames = 1;
  const nm = names.get(s.game) ?? noNames;
  const cardOf = localCards.get(s.game);
  const scored = (f: Face) => !f.noArt && f.visFrac >= MIN_VIS && f.wpx >= MIN_PX;
  const gt = s.faces.map((f) => ({ f, box: px(f.bbox, s.W, s.H), scored: scored(f) }));
  const preds = tracks.map((tr) => ({ tr, box: [tr.bbox[0], tr.bbox[1], tr.bbox[0] + tr.bbox[2], tr.bbox[1] + tr.bbox[3]] }));
  const pairs: [number, number, number][] = [];
  gt.forEach((g, gi) => preds.forEach((p, pi) => { const v = iou(g.box, p.box); if (v >= IOU) pairs.push([v, gi, pi]); }));
  pairs.sort((a, b) => b[0] - a[0]);
  const gUsed = new Map<number, number>(), pUsed = new Set<number>();
  for (const [, gi, pi] of pairs) if (!gUsed.has(gi) && !pUsed.has(pi)) { gUsed.set(gi, pi); pUsed.add(pi); }
  gt.forEach((g, gi) => {
    if (!g.scored) return;
    t.faces++;
    const pi = gUsed.get(gi);
    if (pi === undefined) { t.missed++; return; }
    const tr = preds[pi].tr;
    if (!tr.cardId) { t.silent++; return; }
    const predName = (tr.printId && nm.byPrint.get(tr.printId)?.name) ?? nm.byCard.get(tr.cardId) ?? null;
    const ok = LEVEL === 'print' ? tr.printId === g.f.printId
      : LEVEL === 'card' ? tr.cardId === (cardOf?.get(g.f.printId) ?? g.f.cardId)
      : predName !== null && predName === g.f.name;
    if (ok) t.right++; else t.wrong++;
  });
  const ignoreBoxes = s.ignore.map(([x0, y0, x1, y1]) => [x0 * s.W, y0 * s.H, x1 * s.W, y1 * s.H]);
  preds.forEach((p, pi) => {
    if (pUsed.has(pi) || !p.tr.cardId) return;
    // A name on an unscored face or a deliberately unlabelled card is not held against the model.
    if (gt.some((g) => !g.scored && ioa(p.box, g.box) >= 0.5)) return;
    if (ignoreBoxes.some((b) => ioa(p.box, b) >= 0.5)) return;
    if (gt.some((g) => g.scored && ioa(p.box, g.box) >= 0.7)) return;   // a second, smaller box on a scored card
    t.phantom++;
  });
  return t;
}

const add = (a: Tally, b: Tally) => { for (const k of Object.keys(a) as (keyof Tally)[]) a[k] += b[k]; return a; };
const pct = (n: number, d: number) => (d ? (100 * n) / d : 0);

function loadRun(label: string) {
  const dir = join(SUITE, 'runs', label);
  const byKey = new Map<string, Track[]>();
  for (const g of suite.games) {
    const f = join(dir, `${g}.jsonl`);
    if (!existsSync(f)) continue;
    for (const l of readFileSync(f, 'utf8').split('\n').filter(Boolean)) { const j = JSON.parse(l); byKey.set(j.key, j.tracks); }
  }
  return byKey;
}

/** Per-scene tallies for the scenes the run covers. */
function sceneTallies(label: string) {
  const run = loadRun(label);
  return new Map(scenes.filter((s) => run.has(s.key)).map((s) => [s.key, scoreScene(s, run.get(s.key)!)]));
}

/** Macro averages: per (game, preset) rates, mean over presets per game, mean over games. */
function macro(tallies: Map<string, Tally>, keys: string[]) {
  const cell = new Map<string, Tally>();
  for (const k of keys) {
    const s = sceneByKey.get(k)!;
    const id = `${s.game}/${s.preset}`;
    cell.set(id, add(cell.get(id) ?? zero(), tallies.get(k)!));
  }
  const games = new Map<string, { right: number[]; wrong: number[] }>();
  for (const [id, t] of cell) {
    if (!t.faces) continue;
    const g = id.split('/')[0];
    const e = games.get(g) ?? { right: [], wrong: [] };
    e.right.push(pct(t.right, t.faces)); e.wrong.push(pct(t.wrong, t.faces));
    games.set(g, e);
  }
  const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
  const perGame = new Map([...games].map(([g, e]) => [g, { right: mean(e.right), wrong: mean(e.wrong) }]));
  return { cell, perGame, right: mean([...perGame.values()].map((x) => x.right)), wrong: mean([...perGame.values()].map((x) => x.wrong)) };
}

const fmt = (x: number) => x.toFixed(1).padStart(5);
const runs = RUNS.map((label) => ({ label, tallies: sceneTallies(label) }));
const common = scenes.map((s) => s.key).filter((k) => runs.every((r) => r.tallies.has(k)));
if (!common.length) { console.error('no scene is covered by every run'); process.exit(1); }

console.log(`suite ${SUITE} (seed ${suite.seed}), ${common.length} scenes, identity level: ${LEVEL}, scored faces: >= ${MIN_VIS * 100}% visible and >= ${MIN_PX} px\n`);
const results = runs.map((r) => ({ ...r, m: macro(r.tallies, common) }));

// Per game x preset, right / wrong for each run.
const head = ['game', 'preset', 'faces', ...results.flatMap((r) => [`${r.label} right`, 'wrong', 'silent', 'missed', 'phantom/f'])];
console.log('| ' + head.join(' | ') + ' |');
console.log('|' + head.map(() => '---').join('|') + '|');
for (const g of suite.games) for (const p of suite.presets) {
  const id = `${g}/${p}`;
  const cells = results.map((r) => r.m.cell.get(id));
  if (!cells[0]) continue;
  const c0 = cells[0]!;
  console.log(`| ${g} | ${p} | ${c0.faces} | ` + cells.map((t) => t ? `${fmt(pct(t.right, t.faces))} | ${fmt(pct(t.wrong, t.faces))} | ${fmt(pct(t.silent, t.faces))} | ${fmt(pct(t.missed, t.faces))} | ${(t.phantom / t.frames).toFixed(2)}` : '-|-|-|-|-').join(' | ') + ' |');
}
console.log('\n| game | ' + results.map((r) => `${r.label} right | wrong`).join(' | ') + ' |');
console.log('|---|' + results.map(() => '---|---').join('|') + '|');
for (const g of suite.games) {
  console.log(`| ${g} | ` + results.map((r) => { const x = r.m.perGame.get(g); return x ? `${fmt(x.right)} | ${fmt(x.wrong)}` : '- | -'; }).join(' | ') + ' |');
}
console.log(`| **overall** | ` + results.map((r) => `**${fmt(r.m.right)}** | **${fmt(r.m.wrong)}**`).join(' | ') + ' |');

// Pooled over every scored face, for the first run: the README's tables.
{
  const r = results[0];
  const byGame = new Map<string, Tally>(), byPreset = new Map<string, Tally>();
  for (const [id, t] of r.m.cell) {
    const [g, p] = id.split('/');
    byGame.set(g, add(byGame.get(g) ?? zero(), t));
    byPreset.set(p, add(byPreset.get(p) ?? zero(), t));
  }
  const all = [...byGame.values()].reduce((a, t) => add(a, t), zero());
  const p1 = (n: number, d: number) => `${pct(n, d).toFixed(1)}%`;
  const row = (t: Tally) => `${t.faces} | ${p1(t.faces - t.missed, t.faces)} | ${p1(t.right, t.faces)} | ${p1(t.wrong, t.faces)} | ${p1(t.silent, t.faces)} | ${(t.phantom / Math.max(1, t.frames)).toFixed(2)}`;
  console.log(`\n${r.label}, pooled by game:\n`);
  console.log('| Game | Scored faces | Found | Right | Wrong | Silent | Phantom names per frame | Right, mean over presets |');
  console.log('|---|---:|---:|---:|---:|---:|---:|---:|');
  for (const g of suite.games) {
    const t = byGame.get(g);
    if (t) console.log(`| ${GAME_LABELS[g] ?? g} | ${row(t)} | ${r.m.perGame.get(g)?.right.toFixed(1) ?? '-'}% |`);
  }
  console.log(`| All | ${row(all)} | ${r.m.right.toFixed(1)}% |`);
  console.log(`\n${r.label}, pooled by preset:\n`);
  console.log('| Preset | Scored faces | Right | Wrong | Silent | Missed |');
  console.log('|---|---:|---:|---:|---:|---:|');
  for (const p of suite.presets) {
    const t = byPreset.get(p);
    if (t) console.log(`| \`${p}\` | ${t.faces} | ${p1(t.right, t.faces)} | ${p1(t.wrong, t.faces)} | ${p1(t.silent, t.faces)} | ${p1(t.missed, t.faces)} |`);
  }
  const unscored = scenes.filter((s) => common.includes(s.key)).reduce((n, s) => n + s.faces.filter((f) => f.noArt).length, 0);
  if (unscored) console.log(`\n${unscored} faces had no art on the rendering machine and were not scored.`);
}

// Paired bootstrap over scenes, within each game x preset cell, for every run against the first.
if (results.length > 1) {
  const B = 1000;
  let seed = 12345;
  const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  const byCell = new Map<string, string[]>();
  for (const k of common) { const s = sceneByKey.get(k)!; const id = `${s.game}/${s.preset}`; byCell.set(id, [...(byCell.get(id) ?? []), k]); }
  console.log('');
  for (const r of results.slice(1)) {
    const dr: number[] = [], dw: number[] = [];
    for (let b = 0; b < B; b++) {
      const keys: string[] = [];
      for (const ks of byCell.values()) for (let i = 0; i < ks.length; i++) keys.push(ks[Math.floor(rnd() * ks.length)]);
      // The same resampled keys for both runs: a paired comparison. Keys repeat, so tally by index.
      const pick = (t: Map<string, Tally>) => { const m = new Map<string, Tally>(); keys.forEach((k, i) => m.set(`${k}#${i}`, t.get(k)!)); return m; };
      const a = macroResampled(pick(results[0].tallies), keys), c = macroResampled(pick(r.tallies), keys);
      dr.push(c.right - a.right); dw.push(c.wrong - a.wrong);
    }
    const ci = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return [s[Math.floor(B * 0.025)], s[Math.floor(B * 0.975)]]; };
    const [rl, rh] = ci(dr), [wl, wh] = ci(dw);
    console.log(`${r.label} - ${results[0].label}: right ${(r.m.right - results[0].m.right).toFixed(2)} pts [${rl.toFixed(2)}, ${rh.toFixed(2)}], wrong ${(r.m.wrong - results[0].m.wrong).toFixed(2)} pts [${wl.toFixed(2)}, ${wh.toFixed(2)}] (95% paired bootstrap)`);
  }
}

function macroResampled(t: Map<string, Tally>, keys: string[]) {
  const cell = new Map<string, Tally>();
  keys.forEach((k, i) => {
    const s = sceneByKey.get(k)!;
    const id = `${s.game}/${s.preset}`;
    cell.set(id, add(cell.get(id) ?? zero(), t.get(`${k}#${i}`)!));
  });
  const games = new Map<string, { r: number[]; w: number[] }>();
  for (const [id, x] of cell) {
    if (!x.faces) continue;
    const g = id.split('/')[0];
    const e = games.get(g) ?? { r: [], w: [] };
    e.r.push(pct(x.right, x.faces)); e.w.push(pct(x.wrong, x.faces)); games.set(g, e);
  }
  const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
  const pg = [...games.values()];
  return { right: mean(pg.map((e) => mean(e.r))), wrong: mean(pg.map((e) => mean(e.w))) };
}

for (const r of results) {
  // The run's settings and, per game, the files it measured (run_engine.ts: SHA-256s, the bank's fingerprint).
  const runFile = join(SUITE, 'runs', r.label, 'run.json');
  const run = existsSync(runFile) ? JSON.parse(readFileSync(runFile, 'utf8')) : null;
  for (const [g, d] of Object.entries((run?.models ?? {}) as Record<string, any>)) {
    const fp = d?.bank?.fingerprint;
    if (d?.bank) console.log(`${r.label} ${g}: bank ${fp ? `fingerprint ${fp.id} (${fp.prints} prints, model ${fp.model})` : `sha256 ${String(d.bank.sha256).slice(0, 16)}, no fingerprint`}`);
  }
  writeFileSync(join(OUT_DIR ? resolve(OUT_DIR) : join(SUITE, 'runs', r.label), `score-${LEVEL}${OUT_DIR ? `-${r.label}` : ''}.json`), JSON.stringify({
    level: LEVEL, minPx: MIN_PX, minVis: MIN_VIS, scenes: common.length, right: r.m.right, wrong: r.m.wrong, run,
    perGame: Object.fromEntries(r.m.perGame),
    cells: Object.fromEntries([...r.m.cell].map(([id, t]) => [id, t])),
  }, null, 2));
}
