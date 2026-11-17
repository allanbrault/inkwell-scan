/**
 * Copies LiteRT.js's WASM runtime into assets/litert-wasm, which a host serves
 * at `/litert-wasm/` beside the models for the workers to load.
 *
 * Re-run after upgrading @litertjs/core: `bun scripts/vendor-litert-wasm.ts`.
 *
 * The glue needs two edits. LiteRT.js loads it with importScripts, which a
 * module worker does not have and a classic-script loader cannot replace under
 * a browser extension's CSP, so it ships as an ES module that the worker imports
 * (litert-runtime.ts); and an Emscripten module finds its .wasm next to
 * `self.location`, which here is the bundled worker. Each edit matches exact
 * text, so an upgrade that changes the glue fails this script.
 */
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const OUT = resolve(import.meta.dir, '../assets/litert-wasm')
const packageJson = fileURLToPath(import.meta.resolve('@litertjs/core/package.json'))
const WASM = join(dirname(packageJson), 'wasm')

const LOCATE = '_scriptName = self.location.href;'

export function patchGlue(source: string): string {
  if (source.split(LOCATE).length !== 2) throw new Error('LiteRT glue changed: script location not found exactly once')
  if (!/^var ModuleFactory = /m.test(source)) throw new Error('LiteRT glue changed: ModuleFactory not found')
  return `${source.replace(LOCATE, '_scriptName = import.meta.url;')}\nself.ModuleFactory = ModuleFactory;\n`
}

if (import.meta.main) {
  await mkdir(OUT, { recursive: true })
  for (const name of ['litert_wasm_internal', 'litert_wasm_compat_internal']) {
    await writeFile(join(OUT, `${name}.mjs`), patchGlue(await readFile(join(WASM, `${name}.js`), 'utf8')))
    await cp(join(WASM, `${name}.wasm`), join(OUT, `${name}.wasm`))
  }
  const { version } = JSON.parse(await readFile(packageJson, 'utf8')) as { version: string }
  await writeFile(join(OUT, 'VERSION'), `${version}\n`)
  console.log(`[litert-wasm] vendored @litertjs/core ${version} -> ${OUT}`)
}
