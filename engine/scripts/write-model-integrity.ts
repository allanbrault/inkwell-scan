#!/usr/bin/env bun
/**
 * Write a model's `model-integrity.json`.
 *
 *   bun scripts/write-model-integrity.ts <model-dir> [--description "..."]
 *
 * `loadModelIntegrityManifest` fetches this beside `model.json` and uses it to
 * tell a complete model download from a truncated one, which iOS Safari and
 * other browsers produce when they partially cache a large file. Every model
 * under assets/models needs one, and until now they were written by hand -- so
 * a new model silently shipped without the check that protects it.
 *
 * The shape is fixed by the loader and by the two models that already ship:
 * `model.json` carries size and type only, weight shards carry a sha256 too.
 */
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'

const argv = process.argv.slice(2)
const arg = (n: string, d?: string) => {
  const i = argv.indexOf(`--${n}`)
  return i >= 0 ? argv[i + 1] : d
}

const dir = resolve(argv.find((a) => !a.startsWith('--')) ?? '')
const die = (msg: string): never => {
  console.error(`\n!! ${msg}`)
  process.exit(1)
}

if (!dir) die('usage: write-model-integrity.ts <model-dir> [--description "..."]')
const entries: string[] = (() => {
  try {
    return readdirSync(dir)
  } catch {
    return die(`not a directory: ${dir}`)
  }
})()
if (!entries.includes('model.json')) die(`no model.json in ${dir}; is that a TFJS model directory?`)

const shards = entries.filter((f) => f.endsWith('.bin')).sort()
if (!shards.length) die(`no weight shards (*.bin) in ${dir}`)

const files: Record<string, { size: number; sha256?: string; type: string }> = {
  'model.json': { size: statSync(join(dir, 'model.json')).size, type: 'model-manifest' },
}
for (const shard of shards) {
  const bytes = readFileSync(join(dir, shard))
  files[shard] = {
    size: bytes.byteLength,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    type: 'weights',
  }
}

const totalSize = Object.values(files).reduce((sum, f) => sum + f.size, 0)
// The runtime's own file: outside totalSize, which older clients read as the TFJS model's size.
if (entries.includes('model.tflite')) {
  const bytes = readFileSync(join(dir, 'model.tflite'))
  files['model.tflite'] = { size: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex'), type: 'tflite' }
}
const modelName = basename(dir)
const manifest = {
  version: '1.0.0',
  modelName,
  totalSize,
  files,
  // The loader treats a shorter download as incomplete, so this is the whole
  // model: a partial cache must fail the check, not squeak past it.
  minimumRequiredSize: totalSize,
  description: arg('description')
    ?? `Card detection model for TCG scanning. This manifest ensures model file integrity on iOS Safari and other browsers that may partially cache large files.`,
}

const out = join(dir, 'model-integrity.json')
writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`)
console.log(`${modelName}: ${shards.length} shard(s), ${(totalSize / 1048576).toFixed(2)} MB`)
console.log(`-> ${out}`)
