/**
 * One-command setup: bun deps, the python venv, playwright's chromium, and the
 * base YOLO26 weights. Safe to re-run -- every step is skipped when it is
 * already done (`--force` redoes the venv, `--no-weights` skips the download).
 *
 *   bun run setup
 *   bun run setup --python 3.12 --extras coreml      # comma-separated: coreml,tfjs
 *   bun run setup --no-litert                        # skip the LiteRT export deps
 *
 * The `litert` extra (model.tflite export) is installed by default, in a step
 * of its own whose failure is a warning: ultralytics supports that export only
 * on macOS and Linux x86-64, and a box that cannot install it can still train.
 */
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '..');
const argv = process.argv.slice(2);
const arg = (n: string, d?: string) => { const i = argv.indexOf('--' + n); return i >= 0 ? argv[i + 1] : d; };
const flag = (n: string) => argv.includes('--' + n);

const PYTHON = arg('python', '3.12')!;
const EXTRAS = arg('extras', '')!.split(',').map((e) => e.trim()).filter(Boolean);   // e.g. --extras coreml,tfjs
const LITERT = !flag('no-litert') && !EXTRAS.includes('litert');
const VENV = join(ROOT, 'train/.venv');
const VENV_PY = join(VENV, 'bin/python');

const WEIGHTS_DIR = join(ROOT, 'train/weights');
const WEIGHT_BASE = 'https://github.com/ultralytics/assets/releases/download/v8.4.0';
const WEIGHTS = ['yolo26n-pose.pt', 'yolo26n-seg.pt'];

async function run(cmd: string[], env: Record<string, string> = {}): Promise<number> {
  console.log(`$ ${cmd.join(' ')}`);
  const p = Bun.spawn(cmd, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['inherit', 'inherit', 'inherit'] });
  return await p.exited;
}
const have = async (bin: string) => (await Bun.spawn(['which', bin], { stdout: 'ignore', stderr: 'ignore' }).exited) === 0;

console.log(`card-detector setup -- root ${ROOT}\n`);

// ---- 1. bun deps ----
// Resolved, not looked up at ROOT/node_modules: inside a bun workspace the
// packages are hoisted to the workspace root.
const resolvable = (pkg: string) => { try { Bun.resolveSync(pkg, ROOT); return true; } catch { return false; } };
if (!resolvable('playwright-core') || !resolvable('three')) {
  if (await run(['bun', 'install']) !== 0) process.exit(1);
} else console.log('node_modules present -- skipping bun install');

// ---- 2. python venv ----
if (!(await have('uv'))) {
  console.error('\nuv is not installed. Get it with:\n  curl -LsSf https://astral.sh/uv/install.sh | sh\n  (or: brew install uv)');
  process.exit(1);
}
if (flag('force') || !existsSync(VENV_PY)) {
  if (await run(['uv', 'venv', '--python', PYTHON, VENV]) !== 0) process.exit(1);
} else console.log(`venv present at ${VENV} -- skipping create`);

if (await run(['uv', 'pip', 'install', '-r', join(ROOT, 'train/pyproject.toml'),
  ...EXTRAS.flatMap((e) => ['--extra', e])], { VIRTUAL_ENV: VENV }) !== 0) {
  console.error(`\npython deps failed. Retry by hand:\n  VIRTUAL_ENV=${VENV} uv pip install -r train/pyproject.toml`);
  process.exit(1);
}
if (LITERT && await run(['uv', 'pip', 'install', '-r', join(ROOT, 'train/pyproject.toml'),
  ...EXTRAS.flatMap((e) => ['--extra', e]), '--extra', 'litert'], { VIRTUAL_ENV: VENV }) !== 0) {
  console.warn('\n!! the litert extra did not install: training works, the model.tflite export will not.'
    + '\n   (ultralytics supports LiteRT export on macOS and Linux x86-64 only.)');
}

// ---- 3. chromium for the renderer ----
// The renderer IS chromium, so a missing browser is not a warning: nothing
// downstream of `render` can run without it. playwright-core's installer ships
// a node shebang, which a box with bun and no node cannot execute, so the
// `--bun` retry is the difference between "works on a clean server" and "works
// on a machine that happened to have node".
const pwCache = process.env.PLAYWRIGHT_BROWSERS_PATH
  || join(process.env.HOME ?? '', process.platform === 'darwin' ? 'Library/Caches/ms-playwright' : '.cache/ms-playwright');
const hasChromium = existsSync(pwCache) && (await Array.fromAsync(new Bun.Glob('chromium*/**/*').scan({ cwd: pwCache, onlyFiles: true }))).length > 0;
if (process.env.CHROMIUM_PATH && existsSync(process.env.CHROMIUM_PATH)) {
  console.log(`using $CHROMIUM_PATH=${process.env.CHROMIUM_PATH} -- skipping playwright download`);
} else if (hasChromium) {
  console.log(`chromium present under ${pwCache} -- skipping playwright download`);
} else if (await run(['bunx', 'playwright-core', 'install', 'chromium']) !== 0
        && await run(['bunx', '--bun', 'playwright-core', 'install', 'chromium']) !== 0) {
  console.error('\nchromium install failed, and the renderer cannot run without it.');
  console.error('\nEither point at a browser this machine already has:');
  console.error('  export CHROMIUM_PATH=/usr/bin/chromium      # or /usr/bin/google-chrome');
  console.error('\nor install one, then re-run `bun run setup`. On Debian/Ubuntu headless');
  console.error('chromium also needs the libraries it will not start without:');
  console.error('  sudo apt-get install -y chromium \\');
  console.error('    libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 \\');
  console.error('    libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 \\');
  console.error('    libgbm1 libpango-1.0-0 libcairo2 libasound2t64 libatspi2.0-0');
  process.exit(1);
}

// ---- 4. base weights ----
if (!flag('no-weights')) {
  mkdirSync(WEIGHTS_DIR, { recursive: true });
  for (const w of WEIGHTS) {
    const dst = join(WEIGHTS_DIR, w);
    if (existsSync(dst)) { console.log(`weights present: ${w}`); continue; }
    const url = `${WEIGHT_BASE}/${w}`;
    console.log(`downloading ${url}`);
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await Bun.write(dst, res);
      console.log(`  -> ${dst} (${(Bun.file(dst).size / 1e6).toFixed(1)} MB)`);
    } catch (e) {
      console.error(`  !! ${w}: ${(e as Error).message} -- ultralytics will fetch it at train time instead`);
    }
  }
}

console.log('\nsetup done. Next:\n'
  + '  bun run cards --per-game 300   # download card art from each game\'s public source\n'
  + '  bun run doctor                 # every row must be ok before a real run\n'
  + '  bun run pipeline configs/smoke.yaml');
