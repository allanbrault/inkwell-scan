/**
 * Copies the LiteRT.js runtime (engine/assets/litert-wasm) into
 * demo/public/litert-wasm, where the workers load it from. Runs before
 * `dev` and `build`.
 *
 * When the engine has not vendored it yet, this runs `vendor:litert` first
 * (it only reads the installed @litertjs/core, no network). A failure is a
 * warning, not an error: the page then says what is missing.
 */
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const ENGINE = resolve(import.meta.dir, '../../engine')
const FROM = join(ENGINE, 'assets/litert-wasm')
const TO = resolve(import.meta.dir, '../public/litert-wasm')

if (!existsSync(join(FROM, 'VERSION'))) {
  console.log('[demo] engine/assets/litert-wasm is missing; running `bun run vendor:litert` in engine/')
  const run = spawnSync('bun', ['run', 'vendor:litert'], { cwd: ENGINE, stdio: 'inherit' })
  if (run.status !== 0) console.warn('[demo] vendor:litert failed; the page will report the runtime as missing')
}

if (existsSync(join(FROM, 'VERSION'))) {
  mkdirSync(TO, { recursive: true })
  cpSync(FROM, TO, { recursive: true })
  console.log(`[demo] LiteRT.js ${readFileSync(join(FROM, 'VERSION'), 'utf8').trim()} -> public/litert-wasm`)
} else {
  console.warn('[demo] no LiteRT.js runtime to copy: run `bun run --cwd engine vendor:litert`')
}
