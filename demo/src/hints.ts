/**
 * Worker errors in plain words: which file is missing and where it goes. The
 * workers report a failed fetch with the URL in the message; everything the
 * demo serves lives under demo/public/, so a URL maps to a file there.
 */

const LITERT_HINT =
  'The LiteRT.js runtime is missing. Run `bun run --cwd engine vendor:litert`, then restart `bun run demo` ' +
  '(it copies engine/assets/litert-wasm into demo/public/litert-wasm).'

/** A readable hint for a worker or engine error, or null when there is nothing more useful to say. */
export function explainError(message: string): string | null {
  let m: RegExpMatchArray | null

  if ((m = message.match(/Model download failed \((\d+) (\/models\/[^/\s?)]+)\/model\.tflite/))) {
    return `The detector model is missing (HTTP ${m[1]}): put its model.tflite at demo/public${m[2]}/model.tflite. ` +
      'Train or export one with detector/, or pick another detector profile.'
  }
  if ((m = message.match(/No embedding bank for (\S+) \((\d+) (\S+)\)/))) {
    return `There is no embedding bank for "${m[1]}": put it at demo/public${m[3]} (built with recognizer/), ` +
      'or switch the recognizer to "Perceptual hash".'
  }
  if ((m = message.match(/No recognizer model (\S+) \((\d+)\)/))) {
    return `The bank was built with the recognizer model ${m[1]}, which is missing: put its model.tflite at ` +
      `demo/public/models/${m[1]}/model.tflite (recognizer/ exports it next to the bank).`
  }
  if ((m = message.match(/card hash database from (\S+?):/)) && /\b404\b|Failed to load card hashes/.test(message)) {
    return `There is no hash database at demo/public${m[1]}: build one with recognition/, ` +
      'or switch the recognizer to "Learned model" if the game has a bank.'
  }
  if ((m = message.match(/Card hash database at (\S+) could not be decoded/))) {
    return `demo/public${m[1]} is not a packed hash database (a stale or wrong file?). Rebuild it with recognition/.`
  }
  if ((m = message.match(/model gives (\d+) dims, bank has (\d+)/))) {
    return `The recognizer model outputs ${m[1]} numbers per card but the bank holds ${m[2]}: the bank and the model ` +
      'come from different runs. Rebuild the bank with this model.'
  }
  if (/not an embedding bank|unsupported embedding bank|embedding bank is truncated|does not name its model/.test(message)) {
    return 'The embedding bank file is not one this engine reads (truncated, an old format, or not a bank). Rebuild it with recognizer/.'
  }
  if (/Invalid flatbuffer|Failed to load model from buffer/.test(message)) {
    return 'A model.tflite is not a LiteRT model (a truncated copy, or another format). Copy it again, or export it ' +
      'to .tflite with detector/ or recognizer/.'
  }
  if (/integrity check/.test(message)) {
    return 'model.tflite does not match its model-integrity.json (an old or truncated copy). Copy both files again, ' +
      'or regenerate the manifest with `bun engine/scripts/write-model-integrity.ts <model dir>`.'
  }
  if (/litert[-_]wasm|Failed to fetch dynamically imported module|error loading dynamically imported module|ModuleFactory/i.test(message)) {
    return LITERT_HINT
  }
  if (/Detection model did not load/.test(message)) {
    return 'The detector did not finish loading in time. The browser console has the worker\'s own error.'
  }
  return null
}
