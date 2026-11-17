/**
 * THE entry point.
 *
 *   bun run pipeline configs/smoke.yaml [--force [stages]] [--dry-run]
 *
 * Stages: render, prepare, train, export, litert, eval.
 *
 * Reads a YAML config, validates it, prints the resolved copy, and runs
 *
 *   render -> prepare -> train -> export (onnx, litert) -> eval
 *
 * writing a self-contained bundle to dist/<run>/. Every stage is skipped when
 * its output already exists, so an interrupted pipeline picks up where it
 * stopped; `--force` (all stages) or `--force render,train` re-runs them.
 */
import { existsSync, mkdirSync, readdirSync, statSync, rmSync, cpSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { arch, cpus, platform, totalmem } from 'node:os';

const ROOT = resolve(import.meta.dir, '..');
const STAGES = ['render', 'prepare', 'train', 'export', 'litert', 'eval'] as const;
type Stage = (typeof STAGES)[number];

// ---------------------------------------------------------------- config ----

export interface RenderCfg { count: number; out: string; extra_sources: string[]; scenario: string; mix: Record<string, number> | null; gallery: number; pool: number; workers: number; page_recycle: number; browser_recycle: number; stats: boolean; shards: number }
export interface RealCfg { labels: string | null; frames: string | null; oversample: number; test_sets: string[] | null }
export interface TrainCfg { task: 'pose' | 'seg' | 'both'; model: string | null; imgsz: number; epochs: number; time_hours: number | null; batch: number; device: string; workers: number; extra: string }
export interface ExportCfg { onnx: boolean; litert: boolean; coreml: boolean; half: boolean; imgsz: number | null }
export interface EvalCfg { imgsz: number[]; conf: number; split: 'test' | 'train' | 'all'; iou: number; sheets: boolean; sheet_max_per_set: number }
export interface Config {
  run: string; seed: number;
  render: RenderCfg; real: RealCfg; train: TrainCfg; export: ExportCfg; eval: EvalCfg;
  dist: string;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const errs: string[] = [];
const bad = (m: string) => { errs.push(m); };
/** `where` is the section ('' for the top level), so errors read `train.batch`. */
const at = (where: string, k: string) => (where ? `${where}.${k}` : k);

function num(o: Record<string, unknown>, k: string, d: number, where: string, min = -Infinity): number {
  const v = o[k];
  if (v === undefined || v === null) return d;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min) { bad(`${at(where, k)}: expected a number >= ${min}, got ${JSON.stringify(v)}`); return d; }
  return v;
}
function bool(o: Record<string, unknown>, k: string, d: boolean, where: string): boolean {
  const v = o[k];
  if (v === undefined || v === null) return d;
  if (typeof v !== 'boolean') { bad(`${at(where, k)}: expected true/false, got ${JSON.stringify(v)}`); return d; }
  return v;
}
function str(o: Record<string, unknown>, k: string, d: string, where: string, allowed?: string[]): string {
  const v = o[k];
  if (v === undefined || v === null) return d;
  if (typeof v !== 'string') { bad(`${at(where, k)}: expected a string, got ${JSON.stringify(v)}`); return d; }
  if (allowed && !allowed.includes(v)) { bad(`${at(where, k)}: expected one of ${allowed.join('|')}, got ${v}`); return d; }
  return v;
}
/** Paths in a config are relative to the project root, never to the cwd. */
const abs = (p: string) => (p.startsWith('/') ? p : join(ROOT, p));

const KNOWN_KEYS: Record<string, string[]> = {
  '': ['run', 'seed', 'render', 'real', 'train', 'export', 'eval', 'dist'],
  render: ['count', 'out', 'extra_sources', 'scenario', 'mix', 'gallery', 'pool', 'workers', 'page_recycle', 'browser_recycle', 'stats', 'shards'],
  real: ['labels', 'frames', 'oversample', 'test_sets'],
  train: ['task', 'model', 'imgsz', 'epochs', 'time_hours', 'batch', 'device', 'workers', 'extra'],
  export: ['onnx', 'litert', 'coreml', 'half', 'imgsz'],
  eval: ['imgsz', 'conf', 'split', 'iou', 'sheets', 'sheet_max_per_set'],
};
function checkKeys(o: Record<string, unknown>, where: string) {
  for (const k of Object.keys(o)) {
    if (!KNOWN_KEYS[where].includes(k)) bad(`${at(where, k)}: unknown key`);
  }
}

const SCENARIOS = ['table', 'broadcast', 'single', 'webcam', 'binder', 'stack', 'negative', 'hardtail'];

export function parseConfig(raw: unknown, file: string): Config {
  errs.length = 0;
  if (!isObj(raw)) { console.error(`${file}: not a YAML mapping`); process.exit(2); }
  checkKeys(raw, '');
  const run = str(raw, 'run', basename(file).replace(/\.ya?ml$/, ''), '');
  if (run === '.' || run === '..' || !/^[A-Za-z0-9._-]+$/.test(run)) bad(`run: "${run}" must be a plain name (letters, digits, . _ -), not . or ..`);
  const seed = num(raw, 'seed', 1234, '', 0);

  const r = isObj(raw.render) ? raw.render : {};
  checkKeys(r, 'render');
  let mix: Record<string, number> | null = null;
  if (r.mix !== undefined && r.mix !== null) {
    if (!isObj(r.mix)) bad('render.mix: expected a mapping of scenario -> weight');
    else {
      mix = {};
      for (const [k, v] of Object.entries(r.mix)) {
        if (!SCENARIOS.includes(k)) bad(`render.mix.${k}: unknown scenario (one of ${SCENARIOS.join(', ')})`);
        else if (typeof v !== 'number' || v < 0) bad(`render.mix.${k}: expected a weight >= 0`);
        else mix[k] = v;
      }
      if (mix && Object.values(mix).reduce((a, b) => a + b, 0) <= 0) bad('render.mix: weights sum to 0');
    }
  }
  const render: RenderCfg = {
    count: num(r, 'count', 1000, 'render', 0),
    out: abs(str(r, 'out', `data/renders/${run}`, 'render')),
    // Render-shaped folders made elsewhere (images/ + labels-<task>/, e.g. an
    // importer for a third-party labelled set), merged into the dataset beside
    // this run's renders. A missing one is an error:
    // a run that silently trained without its real frames is not this run.
    extra_sources: Array.isArray(r.extra_sources) ? (r.extra_sources as unknown[]).map((v) => {
      if (typeof v !== 'string') { bad('render.extra_sources: expected a list of paths'); return ''; }
      return abs(v);
    }) : (r.extra_sources === undefined || r.extra_sources === null ? [] : (bad('render.extra_sources: expected a list of paths'), [])),
    scenario: str(r, 'scenario', 'mix', 'render', ['mix', ...SCENARIOS]),
    mix,
    gallery: num(r, 'gallery', 12, 'render', 0),
    pool: num(r, 'pool', 300, 'render', 1),
    workers: num(r, 'workers', 1, 'render', 1),
    page_recycle: num(r, 'page_recycle', 400, 'render', 0),
    browser_recycle: num(r, 'browser_recycle', 2000, 'render', 0),
    stats: bool(r, 'stats', true, 'render'),
    shards: num(r, 'shards', 1, 'render', 1),
  };
  if (!Number.isSafeInteger(render.shards)) bad('render.shards: expected a positive integer');
  if (!Number.isSafeInteger(render.workers)) bad('render.workers: expected a positive integer');
  for (const k of ['page_recycle', 'browser_recycle'] as const) {
    if (!Number.isSafeInteger(render[k])) bad(`render.${k}: expected a non-negative integer`);
  }
  // A browser's GPU process cannot render indefinitely: contexts died at ~4500
  // samples on an M3 Pro and then would not come back. Renders past that need
  // the browser retired periodically.
  if (render.count > 4000 && render.browser_recycle === 0) {
    bad(`render.browser_recycle: 0 is unsafe for ${render.count} images -- the renderer's WebGL contexts die at ~4500 samples`);
  }

  const re = isObj(raw.real) ? raw.real : {};
  checkKeys(re, 'real');
  const testSets = re.test_sets === undefined || re.test_sets === null ? null
    : Array.isArray(re.test_sets) && re.test_sets.every((s) => typeof s === 'string') ? (re.test_sets as string[])
    : (bad('real.test_sets: expected a list of set names'), null);
  const real: RealCfg = {
    labels: re.labels === null ? null : abs(str(re, 'labels', 'assets/real/labels', 'real')),
    frames: re.frames === null ? null : abs(str(re, 'frames', 'assets/real/frames', 'real')),
    oversample: num(re, 'oversample', 6, 'real', 1),
    test_sets: testSets,
  };

  const t = isObj(raw.train) ? raw.train : {};
  checkKeys(t, 'train');
  const train: TrainCfg = {
    task: str(t, 'task', 'pose', 'train', ['pose', 'seg', 'both']) as TrainCfg['task'],
    model: t.model === undefined || t.model === null ? null : str(t, 'model', '', 'train'),
    imgsz: num(t, 'imgsz', 640, 'train', 32),
    epochs: num(t, 'epochs', 100, 'train', 1),
    time_hours: t.time_hours === undefined || t.time_hours === null ? null : num(t, 'time_hours', 0, 'train', 0),
    batch: num(t, 'batch', 16, 'train', 1),
    device: str(t, 'device', 'auto', 'train'),
    workers: num(t, 'workers', 4, 'train', 0),
    extra: str(t, 'extra', '', 'train'),
  };
  if (!/^(auto|cpu|mps|cuda|\d+(,\d+)*|cuda:\d+)$/.test(train.device)) {
    bad(`train.device: expected auto|cuda|cpu|mps|<gpu index>, got ${train.device}`);
  }

  const x = isObj(raw.export) ? raw.export : {};
  checkKeys(x, 'export');
  const exp: ExportCfg = {
    onnx: bool(x, 'onnx', true, 'export'),
    // model.tflite, what a browser engine on LiteRT.js loads. Its own stage, and
    // not fatal: it needs the litert extra, which not every platform has.
    litert: bool(x, 'litert', true, 'export'),
    coreml: bool(x, 'coreml', false, 'export'),
    half: bool(x, 'half', true, 'export'),
    imgsz: x.imgsz === undefined || x.imgsz === null ? null : num(x, 'imgsz', 640, 'export', 32),
  };

  const e = isObj(raw.eval) ? raw.eval : {};
  checkKeys(e, 'eval');
  let evalImgsz: number[] = [train.imgsz];
  if (e.imgsz !== undefined && e.imgsz !== null) {
    const list = Array.isArray(e.imgsz) ? e.imgsz : [e.imgsz];
    if (!list.every((v) => typeof v === 'number' && v >= 32)) bad('eval.imgsz: expected a number or a list of numbers >= 32');
    else evalImgsz = list as number[];
  }
  const ev: EvalCfg = {
    imgsz: evalImgsz,
    conf: num(e, 'conf', 0.25, 'eval', 0),
    split: str(e, 'split', 'test', 'eval', ['test', 'train', 'all']) as EvalCfg['split'],
    iou: num(e, 'iou', 0.5, 'eval', 0),
    sheets: bool(e, 'sheets', true, 'eval'),
    sheet_max_per_set: num(e, 'sheet_max_per_set', 8, 'eval', 0),
  };

  const cfg: Config = { run, seed, render, real, train, export: exp, eval: ev, dist: abs(str(raw, 'dist', 'dist', '')) };
  if (errs.length) {
    console.error(`\n${file} is invalid:`);
    for (const m of errs) console.error(`  - ${m}`);
    process.exit(2);
  }
  return cfg;
}

// ------------------------------------------------------------------ util ----

const t0 = Date.now();
const stamp = () => new Date().toISOString().slice(11, 19);
const log = (m: string) => console.log(`[${stamp()}] ${m}`);

async function sh(cmd: string[], opts: { env?: Record<string, string>; capture?: boolean } = {}): Promise<{ code: number; out: string }> {
  log(`$ ${cmd.map((c) => (/\s/.test(c) ? JSON.stringify(c) : c)).join(' ')}`);
  const proc = Bun.spawn(cmd, {
    cwd: ROOT,
    env: { ...process.env, ...(opts.env ?? {}) },
    stdout: opts.capture ? 'pipe' : 'inherit',
    stderr: 'inherit',
  });
  let out = '';
  if (opts.capture) {
    const reader = proc.stdout as ReadableStream<Uint8Array>;
    const dec = new TextDecoder();
    for await (const chunk of reader) { const s = dec.decode(chunk); out += s; process.stdout.write(s); }
  }
  const code = await proc.exited;
  return { code, out };
}

const sha256 = async (p: string) => createHash('sha256').update(new Uint8Array(await Bun.file(p).arrayBuffer())).digest('hex');
const countFiles = (dir: string, re = /\.(jpe?g|png)$/i) => (existsSync(dir) ? readdirSync(dir).filter((f) => re.test(f)).length : 0);
const venvPy = join(ROOT, 'train/.venv/bin/python');

/**
 * Labelled real frames whose image is on disk: <labels>/<set>/<frame>.json
 * with <frames>/<set>/<frame>.{jpg,jpeg,png}. The same pairing
 * train/real_split.py makes, minus the status check, which eval does itself.
 */
function countLabelledFrames(labels: string | null, frames: string | null): number {
  if (!labels || !frames || !existsSync(labels) || !existsSync(frames)) return 0;
  let n = 0;
  for (const set of readdirSync(labels)) {
    const dir = join(labels, set);
    if (!statSync(dir).isDirectory()) continue;
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.json')) continue;
      const stem = f.slice(0, -5);
      if (['.jpg', '.jpeg', '.png'].some((ext) => existsSync(join(frames, set, stem + ext)))) n++;
    }
  }
  return n;
}

function hardware(): Record<string, unknown> {
  const c = cpus();
  return {
    platform: `${platform()}-${arch()}`,
    cpu: c[0]?.model ?? 'unknown',
    cores: c.length,
    memory_gb: Math.round(totalmem() / 1e9),
  };
}

function gitSha(dir: string): string {
  try {
    const p = Bun.spawnSync(['git', 'rev-parse', '--short', 'HEAD'], { cwd: dir });
    const sha = p.success ? new TextDecoder().decode(p.stdout).trim() : '';
    if (!sha) return 'unknown';   // no commits yet, or not a git checkout
    const d = Bun.spawnSync(['git', 'status', '--porcelain'], { cwd: dir });
    const dirty = d.success && new TextDecoder().decode(d.stdout).trim().length > 0;
    return sha + (dirty ? '-dirty' : '');
  } catch { return 'unknown'; }
}

// ----------------------------------------------------------------- main -----

const argv = process.argv.slice(2);
const configPath = argv.find((a) => !a.startsWith('--'));
if (!configPath) {
  console.error('usage: bun run pipeline <config.yaml> [--force [render,prepare,train,export,litert,eval]] [--dry-run]');
  process.exit(2);
}
const forceIdx = argv.indexOf('--force');
const forceArg = forceIdx >= 0 ? argv[forceIdx + 1] : undefined;
const forced: Set<Stage> = new Set(
  forceIdx < 0 ? []
  : forceArg && !forceArg.startsWith('--') ? forceArg.split(',').map((s) => s.trim() as Stage)
  : STAGES,
);
for (const f of forced) if (!STAGES.includes(f)) { console.error(`--force: unknown stage ${f}`); process.exit(2); }
const DRY = argv.includes('--dry-run');

const cfgFile = resolve(configPath);
if (!existsSync(cfgFile)) { console.error(`no config at ${cfgFile}`); process.exit(2); }
const rawText = await Bun.file(cfgFile).text();
let rawYaml: unknown;
try { rawYaml = Bun.YAML.parse(rawText); } catch (e) { console.error(`${cfgFile}: ${(e as Error).message}`); process.exit(2); }
const cfg = parseConfig(rawYaml, cfgFile);

const TASKS: ('pose' | 'seg')[] = cfg.train.task === 'both' ? ['pose', 'seg'] : [cfg.train.task];
const distRoot = join(cfg.dist, cfg.run);
const timings: Record<string, number> = {};
const skipped: string[] = [];

console.log('\n=== resolved config ===');
console.log(JSON.stringify(cfg, null, 2));
console.log(`root       ${ROOT}`);
console.log(`tasks      ${TASKS.join(', ')}`);
console.log(`dist       ${distRoot}`);
console.log(`force      ${forced.size ? [...forced].join(',') : '(none)'}`);
console.log('=======================\n');
if (DRY) process.exit(0);

if (!existsSync(venvPy)) { console.error(`no python venv at ${venvPy} -- run: bun run setup`); process.exit(1); }

async function stage<T>(name: Stage | string, done: () => boolean, fn: () => Promise<T>): Promise<void> {
  const force = forced.has(name.split(':')[0] as Stage);
  if (!force && done()) { log(`SKIP ${name} (output exists; --force ${name.split(':')[0]} to redo)`); skipped.push(name); return; }
  const s = Date.now();
  await fn();
  timings[name] = Number(((Date.now() - s) / 1000).toFixed(1));
  log(`OK   ${name} in ${timings[name]}s`);
}

function die(msg: string): never { console.error(`\n!! ${msg}`); process.exit(1); }

// ---- 1. render ----
await stage('render', () => countFiles(join(cfg.render.out, 'images')) >= cfg.render.count, async () => {
  if (cfg.render.count === 0) return;
  const args = [
    'bun', join(ROOT, 'datagen/render/src/cli.ts'),
    '--count', String(cfg.render.count),
    '--out', cfg.render.out,
    '--seed', String(cfg.seed),
    '--scenario', cfg.render.scenario,
    '--pool', String(cfg.render.pool),
    '--workers', String(cfg.render.workers),
    '--page-recycle', String(cfg.render.page_recycle),
    '--browser-recycle', String(cfg.render.browser_recycle),
    '--gallery', String(cfg.render.gallery),
  ];
  if (cfg.render.stats) args.push('--stats');
  if (cfg.render.mix) args.push('--mix', JSON.stringify(cfg.render.mix));
  const build = await sh(['bun', join(ROOT, 'datagen/render/build.ts')]);
  if (build.code !== 0) die('renderer bundle failed');

  // The renderer can lose its WebGL contexts partway through a long run, and
  // the sample count where that happens moves with whatever else is using the
  // GPU. It refuses to write anything it could not draw, so a dead process
  // leaves a short but correct render behind -- and specs are a pure function
  // of the seed, so a fresh process resumes exactly where it stopped. Keep
  // starting processes while each one makes progress.
  const imagesDir = join(cfg.render.out, 'images');
  const ATTEMPTS = 12;
  // One process per shard, each with its own resume loop. A shard is done when
  // its process exits 0 -- the CLI only does that once every sample it owns is
  // on disk -- and the union is checked against the full count afterwards.
  const N = cfg.render.shards;
  await Promise.all(Array.from({ length: N }, async (_, shard) => {
    const tag = N > 1 ? `shard ${shard}/${N}: ` : '';
    // Only shard 0 draws the contact sheets: they share file names in --out.
    const own = N === 1 ? args
      : [...args.map((a, k) => (shard > 0 && args[k - 1] === '--gallery' ? '0' : a)), '--shard', `${shard}/${N}`];
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      const before = countFiles(imagesDir);
      const r = await sh(attempt === 1 ? own : [...own, '--resume']);
      if (r.code === 0) {
        if (attempt > 1) log(`${tag}render finished after ${attempt} processes`);
        return;
      }
      const after = countFiles(imagesDir);
      if (after <= before) die(`${tag}render made no progress on attempt ${attempt} (${after}/${cfg.render.count} images)`);
      log(`${tag}render died at ${after}/${cfg.render.count} images; resuming (attempt ${attempt + 1}/${ATTEMPTS})`);
    }
    die(`${tag}render could not finish in ${ATTEMPTS} attempts`);
  }));
  const after = countFiles(imagesDir);
  if (after < cfg.render.count) die(`render exited cleanly with ${after}/${cfg.render.count} images -- refusing a short set`);
});

// ---- 2. prepare ----
const datasetName = cfg.run;
const datasetDir = join(ROOT, 'data/datasets', datasetName);
await stage('prepare', () => TASKS.every((t) => existsSync(join(datasetDir, t, 'data.yaml'))), async () => {
  for (const src of cfg.render.extra_sources) if (!existsSync(join(src, 'images'))) die(`render.extra_sources: ${src} has no images/`);
  const args = [venvPy, join(ROOT, 'train/prepare_dataset.py'), cfg.render.out, ...cfg.render.extra_sources,
    '--name', datasetName, '--tasks', ...TASKS, '--clean'];
  if (cfg.real.labels && existsSync(cfg.real.labels)) {
    args.push('--real', cfg.real.labels, '--real-oversample', String(cfg.real.oversample));
    if (cfg.real.test_sets) args.push('--real-test-sets', ...cfg.real.test_sets);
  } else {
    log(`no real labels at ${cfg.real.labels} -- synthetic only`);
  }
  const r = await sh(args);
  if (r.code !== 0) die('prepare_dataset failed');
});

// ---- 3+4+5 per task ----
interface TaskOut { task: string; runDir: string; best: string; onnx: string | null; tflite: string | null; coreml: string | null; metrics: Record<string, unknown> }
const taskOuts: TaskOut[] = [];

for (const task of TASKS) {
  const runName = `${cfg.run}-${task}`;
  const runDir = join(ROOT, 'runs', runName);
  const best = join(runDir, 'weights', 'best.pt');

  // `best.pt` is NOT evidence that training finished: ultralytics writes it
  // after the first epoch that improves, so an interrupted run leaves one
  // behind and a re-run of the same config would skip straight to export and
  // ship a model that trained for one epoch of the schedule it asked for. That
  // costs a whole GPU night to discover. Skip only on a marker this pipeline
  // writes itself, after train.sh exits 0, recording what was asked for -- so
  // raising `epochs` in the config also correctly re-trains.
  const doneMark = join(runDir, '.trained.json');
  const trainAsk = { task, dataset: datasetName, epochs: cfg.train.epochs, imgsz: cfg.train.imgsz,
    batch: cfg.train.batch, time_hours: cfg.train.time_hours, model: cfg.train.model, extra: cfg.train.extra };
  const trainDone = () => {
    if (!existsSync(doneMark) || !existsSync(best)) return false;
    try {
      const was = JSON.parse(readFileSync(doneMark, 'utf8')) as { ask?: unknown };
      return JSON.stringify(was.ask) === JSON.stringify(trainAsk);
    } catch { return false; }   // unreadable marker: re-train rather than trust it
  };
  if (existsSync(best) && !trainDone()) {
    log(`NOTE train:${task} has weights but no matching .trained.json -- retraining.`);
    log('     (an interrupted run, or a config change; ultralytics resumes into the same dir)');
  }

  await stage(`train:${task}`, trainDone, async () => {
    const env: Record<string, string> = {
      BATCH: String(cfg.train.batch),
      DEVICE: cfg.train.device,
      WORKERS: String(cfg.train.workers),
      RUN_NAME: runName,
      EXTRA: [cfg.train.time_hours ? `time=${cfg.train.time_hours}` : '', cfg.train.extra].filter(Boolean).join(' '),
    };
    if (cfg.train.model) env.MODEL = cfg.train.model;
    const r = await sh(['bash', join(ROOT, 'train/train.sh'), datasetName, task, String(cfg.train.epochs), String(cfg.train.imgsz)], { env });
    if (r.code !== 0) die(`training (${task}) failed`);
    if (!existsSync(best)) die(`training (${task}) produced no ${best}`);
    writeFileSync(doneMark, JSON.stringify(
      { ask: trainAsk, finished: new Date().toISOString(), weights: best }, null, 2) + '\n');
  });
  if (!existsSync(best)) die(`no weights at ${best}`);

  const exportImgsz = cfg.export.imgsz ?? cfg.train.imgsz;
  const onnx = join(runDir, 'weights', 'best.onnx');
  const coreml = join(runDir, 'weights', 'best.mlpackage');
  await stage(`export:${task}`, () => !cfg.export.onnx || existsSync(onnx), async () => {
    if (!cfg.export.onnx) return;
    const r = await sh(['bash', join(ROOT, 'train/export.sh'), best, String(exportImgsz)],
      { env: { COREML: cfg.export.coreml ? '1' : '0', HALF: cfg.export.half ? '1' : '0' } });
    if (r.code !== 0 || !existsSync(onnx)) die(`export (${task}) failed`);
  });

  // The raw head (end2end=False, nms=False), geometry normalized to the input:
  // see train/export_litert.py. A failure here is reported, not fatal -- the
  // .pt and the ONNX are still the run's result, and this export can be redone
  // on its own with `bun run export:litert <best.pt> --imgsz <n>`.
  // Done only when newer than the weights: a retrain rewrites best.pt, and a
  // stale .tflite would otherwise ship the previous model under a valid hash.
  const tflite = join(runDir, 'weights', 'best.tflite');
  const litertDone = () => !cfg.export.litert
    || (existsSync(tflite) && statSync(tflite).mtimeMs >= statSync(best).mtimeMs);
  await stage(`litert:${task}`, litertDone, async () => {
    const r = await sh([venvPy, join(ROOT, 'train/export_litert.py'), best, '--imgsz', String(exportImgsz), '--out', tflite]);
    if (r.code === 0 && existsSync(tflite)) return;
    log(`!! LiteRT export (${task}) failed${r.code === 3 ? ': the litert extra is not installed (bun run setup --extras litert)' : ''}.`);
    log(`   The run continues without model.tflite; redo it with: bun run export:litert ${best} --imgsz ${exportImgsz}`);
  });

  // ---- eval ----
  const distTask = TASKS.length > 1 ? join(distRoot, task) : distRoot;
  mkdirSync(distTask, { recursive: true });
  const metrics: Record<string, unknown> = { task, run: runName, weights: best };
  const mdParts: string[] = [];

  // Eval scores the model on hand-labelled REAL frames, which are not
  // something a fresh clone has. Without them, skip it and say so, rather
  // than running a stage that has nothing to score.
  const realFrames = countLabelledFrames(cfg.real.labels, cfg.real.frames);
  if (!realFrames) {
    log(`SKIP eval:${task} -- no labelled real frames (labels ${cfg.real.labels ?? 'null'}, frames ${cfg.real.frames ?? 'null'}).`);
    log('     The model is still trained and exported. To score it, add frames + labels: see "Scoring on real frames" in the README.');
    skipped.push(`eval:${task} (no real frames)`);
  } else await stage(`eval:${task}`, () => cfg.eval.imgsz.every((sz) => existsSync(join(distTask, `eval-${sz}.json`))), async () => {
    for (const sz of cfg.eval.imgsz) {
      const outJson = join(distTask, `eval-${sz}.json`);
      const r = await sh([venvPy, join(ROOT, 'train/eval_real.py'), best,
        '--imgsz', String(sz), '--conf', String(cfg.eval.conf), '--iou', String(cfg.eval.iou),
        '--split', cfg.eval.split, '--device', cfg.train.device, '--out', outJson,
        ...(cfg.real.labels ? ['--labels', cfg.real.labels] : []),
        ...(cfg.real.test_sets ? ['--test-sets', ...cfg.real.test_sets] : [])], { capture: true });
      if (r.code !== 0) { log(`!! eval at imgsz ${sz} failed (no labelled ${cfg.eval.split} frames?)`); continue; }
      mdParts.push(r.out.trim());
    }
    if (mdParts.length) await Bun.write(join(distTask, 'metrics.md'), mdParts.join('\n\n---\n\n') + '\n');
  });

  // Only this run's scores: with eval skipped, an eval-<sz>.json in dist/ is
  // from an earlier assembly that had frames, and is not about this model.
  for (const sz of realFrames ? cfg.eval.imgsz : []) {
    const f = join(distTask, `eval-${sz}.json`);
    if (existsSync(f)) {
      const j = await Bun.file(f).json();
      metrics[`imgsz_${sz}`] = { overall: j.result?.overall, best_conf: j.best_conf, frames: j.frames, test_sets: j.test_sets };
    }
  }

  if (cfg.eval.sheets && cfg.real.frames && existsSync(cfg.real.frames)) {
    await stage(`eval:${task}:sheets`, () => existsSync(join(distTask, 'sheets', 'summary.json')), async () => {
      const r = await sh([venvPy, join(ROOT, 'train/predict_sheet.py'), best, cfg.real.frames!,
        '--out', join(distTask, 'sheets'), '--imgsz', String(cfg.eval.imgsz[0]), '--conf', String(cfg.eval.conf),
        '--device', cfg.train.device, '--max-per-set', String(cfg.eval.sheet_max_per_set), '--no-annotated']);
      if (r.code !== 0) { log('!! contact sheets failed (non-fatal)'); return; }
      // predict_sheet writes <out>/sheets/*.jpg; lift them one level so the
      // bundle reads dist/<run>/sheets/<set>-01.jpg, not sheets/sheets/...
      const nested = join(distTask, 'sheets', 'sheets');
      if (existsSync(nested)) {
        for (const f of readdirSync(nested)) cpSync(join(nested, f), join(distTask, 'sheets', f));
        rmSync(nested, { recursive: true, force: true });
      }
    });
  }

  taskOuts.push({ task, runDir, best, onnx: existsSync(onnx) ? onnx : null, tflite: cfg.export.litert && litertDone() ? tflite : null,
    coreml: existsSync(coreml) ? coreml : null, metrics });
}

// ---- 6. dist ----
log('assembling dist');
mkdirSync(distRoot, { recursive: true });
const allMetrics: Record<string, unknown> = {};
for (const t of taskOuts) {
  const distTask = TASKS.length > 1 ? join(distRoot, t.task) : distRoot;
  mkdirSync(distTask, { recursive: true });
  cpSync(t.best, join(distTask, 'best.pt'));
  if (t.onnx) cpSync(t.onnx, join(distTask, 'best.onnx'));
  // Named for the consumer: a LiteRT.js engine fetches <model dir>/model.tflite.
  // ...and never one left over from an earlier assembly of this run.
  if (t.tflite) cpSync(t.tflite, join(distTask, 'model.tflite'));
  else rmSync(join(distTask, 'model.tflite'), { force: true });
  if (t.coreml) cpSync(t.coreml, join(distTask, 'best.mlpackage'), { recursive: true });
  for (const extra of ['results.csv', 'args.yaml']) {
    const p = join(t.runDir, extra);
    if (existsSync(p)) cpSync(p, join(distTask, extra));
  }
  allMetrics[t.task] = t.metrics;
}
await Bun.write(join(distRoot, 'metrics.json'), JSON.stringify({
  run: cfg.run, generated: new Date().toISOString(), tasks: allMetrics,
}, null, 2) + '\n');

// top-level metrics.md: one row per task/imgsz, then the full per-task tables
const rows: string[] = ['| task | imgsz | GT | TP | FP | FN | P | R | F1 | best conf |', '|---|---|---|---|---|---|---|---|---|---|'];
for (const t of taskOuts) {
  for (const sz of cfg.eval.imgsz) {
    const m = t.metrics[`imgsz_${sz}`] as any;
    if (!m?.overall) continue;
    const o = m.overall;
    rows.push(`| ${t.task} | ${sz} | ${o.gt} | ${o.tp} | ${o.fp} | ${o.fn} | ${o.precision.toFixed(3)} | ${o.recall.toFixed(3)} | ${o.f1.toFixed(3)} | ${m.best_conf} |`);
  }
}
const sub = TASKS.length > 1 ? TASKS.map((t) => `- \`${t}/metrics.md\``).join('\n') : '- `metrics.md` (this file holds the summary; the per-imgsz tables follow)';
const perTask = await Promise.all(taskOuts.map(async (t) => {
  const p = join(TASKS.length > 1 ? join(distRoot, t.task) : distRoot, 'metrics.md');
  return existsSync(p) && TASKS.length === 1 ? await Bun.file(p).text() : '';
}));
await Bun.write(join(distRoot, 'metrics.md'),
  `# ${cfg.run}\n\nSplit: real \`${cfg.eval.split}\` sets, IoU >= ${cfg.eval.iou}, conf ${cfg.eval.conf}.\n\n` +
  (rows.length > 2 ? rows.join('\n') : '_no eval results: no labelled real frames were scored (see "Scoring on real frames" in the README)_') + `\n\nDetail:\n${sub}\n\n` + perTask.join('\n'));

cpSync(cfgFile, join(distRoot, 'config.yaml'));
await Bun.write(join(distRoot, 'resolved-config.json'), JSON.stringify(cfg, null, 2) + '\n');

let gpu = 'unknown';
try {
  const st = [join(cfg.render.out, 'stats.json'), join(cfg.render.out, `stats.shard-0of${cfg.render.shards}.json`)].find(existsSync);
  if (st) gpu = String((await Bun.file(st).json()).gpu ?? 'unknown');
} catch { /* ignore */ }
let torchDevice = 'unknown';
try {
  const p = Bun.spawnSync([venvPy, join(ROOT, 'train/paths.py'), 'device', cfg.train.device]);
  torchDevice = new TextDecoder().decode(p.stdout).trim() || 'unknown';
} catch { /* ignore */ }

await Bun.write(join(distRoot, 'run.json'), JSON.stringify({
  run: cfg.run,
  finished: new Date().toISOString(),
  wall_seconds: Number(((Date.now() - t0) / 1000).toFixed(1)),
  git_sha: gitSha(ROOT),
  hardware: { ...hardware(), torch_device: torchDevice, gpu_renderer: gpu },
  timings_seconds: timings,
  skipped_stages: skipped,
  tasks: TASKS,
  dataset: datasetDir,
  renders: cfg.render.out,
}, null, 2) + '\n');

// ---- integrity ----
const files: string[] = [];
const walk = (d: string) => {
  for (const f of readdirSync(d)) {
    const p = join(d, f);
    if (statSync(p).isDirectory()) walk(p); else files.push(p);
  }
};
walk(distRoot);
const integrity: Record<string, unknown> = {};
for (const f of files.sort()) {
  if (basename(f) === 'model-integrity.json') continue;
  integrity[f.slice(distRoot.length + 1)] = { bytes: statSync(f).size, sha256: await sha256(f) };
}
await Bun.write(join(distRoot, 'model-integrity.json'), JSON.stringify({
  run: cfg.run, generated: new Date().toISOString(), algorithm: 'sha256',
  task: cfg.train.task, imgsz: cfg.train.imgsz, export_imgsz: cfg.export.imgsz ?? cfg.train.imgsz,
  files: integrity,
}, null, 2) + '\n');

console.log(`\n=== ${cfg.run} done in ${((Date.now() - t0) / 1000).toFixed(1)}s ===`);
for (const [k, v] of Object.entries(timings)) console.log(`  ${k.padEnd(18)} ${v}s`);
if (skipped.length) console.log(`  skipped: ${skipped.join(', ')}`);
console.log(`\ndist: ${distRoot}`);
for (const f of readdirSync(distRoot).sort()) console.log(`  ${f}`);
