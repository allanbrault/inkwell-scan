/**
 * Is this machine able to run the pipeline? One table, one exit code.
 *
 *   bun run doctor
 *
 * Checks the toolchain (bun, uv, python, ffmpeg, git), the python stack
 * (torch + the device it will pick, ultralytics, cv2, onnx), the renderer
 * (chromium, and the GPU string it actually reports through WebGL) and the
 * assets. Exits 1 when anything REQUIRED is missing; a missing optional piece
 * is a warning.
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { arch, cpus, platform, totalmem } from 'node:os';
import { chromiumPath, chromiumArgs } from '../datagen/render/src/chromium';

const ROOT = resolve(import.meta.dir, '..');
const ASSETS = resolve(process.env.CARD_DETECTOR_ASSETS ?? join(ROOT, 'assets'));
const VENV_PY = join(ROOT, 'train/.venv/bin/python');

type Status = 'ok' | 'warn' | 'fail';
interface Row { group: string; item: string; status: Status; detail: string }
const rows: Row[] = [];
const add = (group: string, item: string, status: Status, detail: string) => rows.push({ group, item, status, detail });

async function cap(cmd: string[]): Promise<{ code: number; out: string }> {
  try {
    const p = Bun.spawn(cmd, { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' });
    const out = await new Response(p.stdout).text();
    const err = await new Response(p.stderr).text();
    return { code: await p.exited, out: (out + err).trim() };
  } catch (e) { return { code: 127, out: (e as Error).message }; }
}
const first = (s: string) => s.split('\n')[0].trim();

// ---------------------------------------------------------------- toolchain
add('host', 'platform', 'ok', `${platform()}-${arch()}, ${cpus().length} cores, ${Math.round(totalmem() / 1e9)} GB RAM`);
add('host', 'cpu', 'ok', cpus()[0]?.model ?? 'unknown');
add('toolchain', 'bun', 'ok', Bun.version);

for (const [bin, args, req] of [['uv', ['--version'], true], ['git', ['--version'], true],
  ['ffmpeg', ['-version'], false], ['nvidia-smi', ['--query-gpu=name,driver_version', '--format=csv,noheader'], false]] as const) {
  const r = await cap([bin, ...args]);
  add('toolchain', bin, r.code === 0 ? 'ok' : req ? 'fail' : 'warn',
    r.code === 0 ? first(r.out) : req ? 'not found (required)' : 'not found (optional)');
}

// ---------------------------------------------------------------- node deps
add('deps', 'node_modules', existsSync(join(ROOT, 'node_modules/playwright-core')) ? 'ok' : 'fail',
  existsSync(join(ROOT, 'node_modules/playwright-core')) ? 'playwright-core + three installed' : 'run: bun install');

// ------------------------------------------------------------------- python
if (!existsSync(VENV_PY)) {
  add('python', 'venv', 'fail', `missing ${VENV_PY} -- run: bun run setup`);
} else {
  const v = await cap([VENV_PY, '--version']);
  add('python', 'venv', v.code === 0 ? 'ok' : 'fail', `${first(v.out)}  (${VENV_PY})`);
  const probe = `
import json
out = {}
try:
    import torch
    out["torch"] = torch.__version__
    if torch.cuda.is_available():
        out["device"] = "cuda"
        out["accel"] = f"cuda {torch.version.cuda}, {torch.cuda.device_count()}x {torch.cuda.get_device_name(0)}"
    elif getattr(torch.backends, "mps", None) is not None and torch.backends.mps.is_available():
        out["device"] = "mps"
        out["accel"] = "Apple MPS (unified memory)"
    else:
        out["device"] = "cpu"
        out["accel"] = "no accelerator -- CPU only"
except Exception as e:
    out["torch_error"] = str(e)
for mod, key in (("ultralytics", "ultralytics"), ("cv2", "cv2"), ("onnx", "onnx"),
                 ("onnxruntime", "onnxruntime"), ("numpy", "numpy"), ("coremltools", "coremltools")):
    try:
        m = __import__(mod)
        out[key] = getattr(m, "__version__", "?")
    except Exception:
        out[key] = None
# Looked up, not imported: importing litert_torch drags in jax and logs to
# stderr, which this probe's caller reads in the same stream.
try:
    import importlib.metadata as md
    out["litert_torch"] = md.version("litert-torch")
except Exception:
    out["litert_torch"] = None
print(json.dumps(out))
`;
  const r = await cap([VENV_PY, '-c', probe]);
  let info: Record<string, string | null> = {};
  try { info = JSON.parse(r.out.split('\n').pop() ?? '{}'); } catch { /* keep empty */ }
  add('python', 'torch', info.torch ? 'ok' : 'fail', info.torch ? `${info.torch}` : `import failed: ${first(r.out)}`);
  add('python', 'device', info.device ? (info.device === 'cpu' ? 'warn' : 'ok') : 'fail',
    info.accel ?? 'unknown (torch missing)');
  for (const k of ['ultralytics', 'cv2', 'onnx', 'onnxruntime', 'numpy'] as const) {
    add('python', k, info[k] ? 'ok' : 'fail', info[k] ?? 'not installed -- run: bun run setup');
  }
  add('python', 'coremltools', info.coremltools ? 'ok' : 'warn',
    info.coremltools ?? 'not installed (optional; only for Core ML export)');
  add('python', 'litert_torch', info.litert_torch ? 'ok' : 'warn',
    info.litert_torch ?? 'not installed -- no model.tflite export (bun run setup --extras litert)');
}

// ----------------------------------------------------------------- chromium
const chrome = chromiumPath();
add('renderer', 'chromium', chrome ? 'ok' : 'fail',
  chrome ?? 'not found -- bunx playwright-core install chromium, or set $CHROMIUM_PATH');
add('renderer', 'flags', 'ok', chromiumArgs().join(' '));
if (chrome) {
  try {
    const { chromium } = await import('playwright-core');
    const browser = await chromium.launch({ executablePath: chrome, headless: true, args: chromiumArgs() });
    const page = await browser.newPage();
    const gpu = await page.evaluate(`(() => {
      const c = document.createElement('canvas');
      const gl = c.getContext('webgl2') || c.getContext('webgl');
      if (!gl) return 'NO WEBGL';
      const d = gl.getExtension('WEBGL_debug_renderer_info');
      return d ? String(gl.getParameter(d.UNMASKED_RENDERER_WEBGL)) : String(gl.getParameter(gl.RENDERER));
    })()`) as string;
    await browser.close();
    const soft = /swiftshader|llvmpipe|software/i.test(gpu);
    add('renderer', 'webgl', gpu === 'NO WEBGL' ? 'fail' : soft ? 'warn' : 'ok',
      gpu === 'NO WEBGL' ? 'no WebGL context (renderer cannot run)'
        : soft ? `${gpu} -- software rasteriser, expect ~10x slower renders` : gpu);
  } catch (e) {
    add('renderer', 'webgl', 'fail', `launch failed: ${first((e as Error).message)}`);
  }
}

// ------------------------------------------------------------------- assets
const dirCount = (p: string) => (existsSync(p) ? readdirSync(p).filter((f) => !f.startsWith('.')).length : 0);
const cardsDir = join(ASSETS, 'cards');
const games = existsSync(cardsDir) ? readdirSync(cardsDir).filter((d) => !d.startsWith('.') && statSync(join(cardsDir, d)).isDirectory()) : [];
const cardTotal = games.reduce((n, g) => n + dirCount(join(cardsDir, g)), 0);
add('assets', 'cards', cardTotal ? 'ok' : 'fail',
  cardTotal ? `${cardTotal} images in ${games.length} game dir(s): ${games.join(', ')}` : `${cardsDir} empty -- run: bun run cards --per-game 300`);
add('assets', 'card-back', existsSync(join(ASSETS, 'card-back.jpg')) ? 'ok' : 'warn',
  existsSync(join(ASSETS, 'card-back.jpg')) ? join(ASSETS, 'card-back.jpg') : 'missing -- the renderer draws a generated back instead (backs are never labelled)');
add('assets', 'foil-masks', dirCount(join(ASSETS, 'foil-masks')) ? 'ok' : 'warn', `${dirCount(join(ASSETS, 'foil-masks'))} masks`);
add('assets', 'backgrounds', dirCount(join(ASSETS, 'backgrounds')) ? 'ok' : 'warn', `${dirCount(join(ASSETS, 'backgrounds'))} photos`);
const frameSets = dirCount(join(ASSETS, 'real/frames'));
const labelSets = dirCount(join(ASSETS, 'real/labels'));
add('assets', 'real frames', frameSets ? 'ok' : 'warn', `${frameSets} set(s) under ${join(ASSETS, 'real/frames')}`);
add('assets', 'real labels', labelSets ? 'ok' : 'warn', `${labelSets} set(s) -- needed for eval and for real-frame training`);

// base weights
const wd = join(ROOT, 'train/weights');
const weights = existsSync(wd) ? readdirSync(wd).filter((f) => f.endsWith('.pt')) : [];
add('weights', 'base checkpoints', weights.length ? 'ok' : 'warn',
  weights.length ? weights.join(', ') : 'none -- ultralytics will download at train time');

// ------------------------------------------------------------------- output
const MARK: Record<Status, string> = { ok: '  ok  ', warn: ' warn ', fail: ' FAIL ' };
const w1 = Math.max(...rows.map((r) => r.group.length)) + 2;
const w2 = Math.max(...rows.map((r) => r.item.length)) + 2;
console.log('');
console.log('card-detector doctor'.padEnd(w1 + w2 + 8) + ROOT);
console.log('-'.repeat(100));
let lastGroup = '';
for (const r of rows) {
  const g = r.group === lastGroup ? '' : r.group;
  lastGroup = r.group;
  console.log(`${g.padEnd(w1)}${r.item.padEnd(w2)}[${MARK[r.status]}] ${r.detail}`);
}
console.log('-'.repeat(100));
const fails = rows.filter((r) => r.status === 'fail');
const warns = rows.filter((r) => r.status === 'warn');
console.log(`${rows.length - fails.length - warns.length} ok, ${warns.length} warning(s), ${fails.length} failure(s)`);
if (fails.length) {
  console.log('\nblocking:');
  for (const f of fails) console.log(`  ${f.group}/${f.item}: ${f.detail}`);
}
process.exit(fails.length ? 1 : 0);
