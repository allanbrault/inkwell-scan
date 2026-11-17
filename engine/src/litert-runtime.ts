/**
 * LiteRT.js for the scan workers: load the runtime once per worker, compile a
 * model on WebGPU or WASM, run it and read the outputs back.
 *
 * Worker-only (it imports the WASM glue by URL). The glue is the vendored ES
 * module copy in assets/litert-wasm (scripts/vendor-litert-wasm.ts): LiteRT.js
 * would load it with importScripts, which a module worker does not have, so it
 * is imported first and LiteRT.js's own load step is left with nothing to do.
 *
 * Single-threaded WASM on purpose: threads need cross-origin isolation, which
 * a host page that loads cross-origin images cannot have.
 */
import { loadAndCompile, loadLiteRt, supportsFeature, Tensor, type CompiledModel } from '@litertjs/core'

export type InferenceBackend = 'webgpu' | 'wasm'

export interface OutputTensor {
  data: Float32Array
  shape: number[]
}

const WASM_DIRECTORY = '/litert-wasm/'

let runtime: Promise<void> | null = null

export function ensureLiteRt(): Promise<void> {
  runtime ??= (async () => {
    const glue = (await supportsFeature('relaxedSimd')) ? 'litert_wasm_internal.mjs' : 'litert_wasm_compat_internal.mjs'
    await import(/* @vite-ignore */ new URL(`${WASM_DIRECTORY}${glue}`, self.location.origin).href)
    ;(self as unknown as { importScripts: () => void }).importScripts = () => {}
    await loadLiteRt(new URL(WASM_DIRECTORY, self.location.origin).href)
  })().catch((error: unknown) => {
    runtime = null
    throw error
  })
  return runtime
}

/** Whether this browser hands out a real WebGPU adapter (`navigator.gpu` alone does not promise one). */
export async function webGpuAvailable(): Promise<boolean> {
  try {
    const gpu = (navigator as Navigator & { gpu?: { requestAdapter(): Promise<unknown> } }).gpu
    return Boolean(gpu && (await gpu.requestAdapter()))
  } catch {
    return false
  }
}

/**
 * fp32 on the GPU: the default precision is faster but moves detector scores by
 * up to 0.03 against the weights' real output, and every threshold was
 * calibrated on the real output.
 */
export async function compileModel(bytes: Uint8Array, backend: InferenceBackend): Promise<CompiledModel> {
  await ensureLiteRt()
  return loadAndCompile(
    bytes,
    backend === 'webgpu' ? { accelerator: 'webgpu', gpuOptions: { precision: 'fp32' } } : { accelerator: 'wasm' },
  )
}

/** Run a single-input float model; every output is copied out and released. */
export async function runModel(model: CompiledModel, input: Float32Array, shape: number[]): Promise<OutputTensor[]> {
  const inputTensor = new Tensor(input, shape)
  try {
    const details = model.getOutputDetails()
    const outputs = await model.run(inputTensor)
    return await Promise.all(
      outputs.map(async (output, index) => {
        const onCpu = await output.moveTo('wasm')
        try {
          return { data: (onCpu.toTypedArray() as Float32Array).slice(), shape: Array.from(details[index]!.shape) }
        } finally {
          onCpu.delete()
        }
      }),
    )
  } finally {
    inputTensor.delete()
  }
}

/** A runtime failure that recompiling on WASM can get past. */
export function isGpuFailure(error: unknown): boolean {
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase()
  return ['webgpu', 'gpu', 'shader', 'device', 'context', 'delegate'].some((word) => message.includes(word))
}
