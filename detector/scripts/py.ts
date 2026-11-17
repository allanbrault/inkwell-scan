/**
 * Run one of the train/ python scripts inside the project venv.
 *
 *   bun scripts/py.ts eval_real.py runs/x/weights/best.pt --imgsz 640
 *
 * Exists so package.json can expose `bun run eval` etc. without hard-coding
 * `train/.venv/bin/python` in six places.
 *
 * No package.json script that routes through here may be called `prepare`,
 * `install`, `postinstall` or any other npm/bun INSTALL LIFECYCLE name: bun
 * runs those itself during `bun install`, with no arguments, on a machine
 * where train/.venv does not exist yet. The dataset builder is `bun run
 * dataset` for exactly that reason. Calling this with no script arguments
 * still prints usage and exits 0 rather than running anything, which is the
 * second line of defence, not the first.
 */
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '..');
const PY = join(ROOT, 'train/.venv/bin/python');
const [script, ...rest] = process.argv.slice(2);
/** Scripts that do something useful with no arguments at all. */
const NO_ARGS_OK = new Set(['real_split.py']);

if (!script || (rest.length === 0 && !NO_ARGS_OK.has(script))) {
  console.log('usage: bun scripts/py.ts <train-script.py> [args...]');
  console.log('       e.g. bun run dataset data/renders/smoke --name smoke --real');
  console.log('       (called with no arguments, so nothing was run)');
  process.exit(0);
}
if (!existsSync(PY)) {
  console.error(`no python venv at ${PY}\nrun: bun run setup`);
  process.exit(1);
}
const target = existsSync(script) ? script : join(ROOT, 'train', script);
if (!existsSync(target)) { console.error(`no such script: ${target}`); process.exit(1); }

const proc = Bun.spawn([PY, target, ...rest], { cwd: ROOT, stdio: ['inherit', 'inherit', 'inherit'] });
process.exit(await proc.exited);
