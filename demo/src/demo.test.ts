import { describe, expect, test } from 'bun:test'
import { cardName, parseCatalog } from './catalog'
import { labelFontSize, trackLabel } from './draw'
import { explainError } from './hints'
import { bankModelName } from './runtime-files'

describe('explainError', () => {
  test('a missing detector model names its directory', () => {
    const hint = explainError(
      'Failed to load model on WebGPU and WASM backends. Please check your browser compatibility.: ' +
        'WebGPU: Model download failed (404 /models/my-detector/model.tflite), WASM: Model download failed (404 /models/my-detector/model.tflite?v=1)',
    )
    expect(hint).toContain('demo/public/models/my-detector/model.tflite')
  })

  test('a missing bank names its path', () => {
    expect(explainError('No embedding bank for lorcana (404 /lorcana/card_embeddings.v2.bin)')).toContain(
      'demo/public/lorcana/card_embeddings.v2.bin',
    )
  })

  test('a missing recognizer model names the directory the bank asks for', () => {
    expect(explainError('No recognizer model recog-run-1234abcd (404)')).toContain('demo/public/models/recog-run-1234abcd/model.tflite')
  })

  test('a missing hash database names its path', () => {
    const hint = explainError('Error loading card hash database from /pokemon/card_hashes_complete.bin: Failed to load card hashes: 404 Not Found')
    expect(hint).toContain('demo/public/pokemon/card_hashes_complete.bin')
  })

  test('a missing LiteRT.js runtime says how to vendor it', () => {
    expect(explainError('Failed to fetch dynamically imported module: http://localhost:4310/litert-wasm/litert_wasm_internal.mjs')).toContain(
      'vendor:litert',
    )
  })

  test('a model and bank from different runs', () => {
    expect(explainError('model gives 64 dims, bank has 128')).toContain('different runs')
  })

  test('a model file that is not a LiteRT model', () => {
    expect(explainError('Failed to load model on WASM backend.: WASM: Failed to load model from buffer └ Invalid flatbuffer')).toContain(
      'not a LiteRT model',
    )
  })

  test('anything else has no hint', () => {
    expect(explainError('something unexpected')).toBeNull()
  })
})

describe('parseCatalog', () => {
  test('reads a catalog file and a bare array', () => {
    const file = { gameId: 'x', cards: [{ id: 'a-1', name: 'Alpha', subtitle: 'First' }, { id: 'b-2', name: 'Beta' }] }
    const names = parseCatalog(file)
    expect(cardName('a-1', names)).toBe('Alpha - First')
    expect(cardName('b-2', parseCatalog(file.cards))).toBe('Beta')
  })

  test('skips cards without an id or a name, and anything that is not a catalog', () => {
    expect(parseCatalog({ cards: [{ id: 'a' }, { name: 'b' }, null, 3] }).size).toBe(0)
    expect(parseCatalog('nope').size).toBe(0)
    expect(parseCatalog(null).size).toBe(0)
  })
})

describe('trackLabel codes', () => {
  test('a long id is never printed; the printed set and number are, when known', async () => {
    const { parseCatalog } = await import('./catalog')
    const names = parseCatalog({ cards: [
      { id: '6a0b230b-d391-4998-a3f7-7b158a0ec2cd', name: 'Llanowar Elves', setCode: 'fdn', number: '227' },
      { id: 'zZPr2fM9hbFhTxhHRfJ6Q', name: 'Kiss of Death' },
      { id: '9-45', name: 'Dumbo', subtitle: 'Ninth Wonder of the Universe' },
    ] })
    expect(trackLabel({ id: 1, cardId: '6a0b230b-d391-4998-a3f7-7b158a0ec2cd', tried: true }, names)).toBe('Llanowar Elves (FDN 227)')
    expect(trackLabel({ id: 2, cardId: 'zZPr2fM9hbFhTxhHRfJ6Q', tried: true }, names)).toBe('Kiss of Death')
    expect(trackLabel({ id: 3, cardId: '9-45', tried: true }, names)).toBe('Dumbo - Ninth Wonder of the Universe (9-45)')
  })
})

describe('trackLabel', () => {
  const names = parseCatalog([{ id: 'c-3', name: 'Gamma' }])
  test('name and id, the id alone, or not named yet', () => {
    expect(trackLabel({ id: 1, cardId: 'c-3', tried: true }, names)).toBe('Gamma (c-3)')
    expect(trackLabel({ id: 2, cardId: 'z-9', tried: true }, names)).toBe('z-9')
    expect(trackLabel({ id: 3, cardId: null, tried: true }, names)).toBe('#3 not recognized')
    expect(trackLabel({ id: 4, cardId: null, tried: false }, names)).toBe('#4 ...')
  })

  test('a card back says so, and is never named', () => {
    expect(trackLabel({ id: 5, cardId: null, tried: true, cardBack: true }, names)).toBe('card back')
  })
})

describe('labelFontSize', () => {
  test('follows the longer side, so a portrait frame gets readable labels', () => {
    expect(labelFontSize(1920, 1080)).toBe(30)
    expect(labelFontSize(810, 1080)).toBe(17)
    expect(labelFontSize(1080, 810)).toBe(labelFontSize(810, 1080))
    expect(labelFontSize(320, 240)).toBe(14)
  })
})

describe('bankModelName', () => {
  function bank(meta: object): Uint8Array {
    const json = new TextEncoder().encode(JSON.stringify(meta))
    const bytes = new Uint8Array(32 + json.length)
    bytes.set(new TextEncoder().encode('IWEB'))
    const view = new DataView(bytes.buffer)
    view.setUint16(4, 2, true)
    view.setUint32(16, json.length, true)
    bytes.set(json, 32)
    return bytes
  }

  test('reads the model directory from the metadata', () => {
    expect(bankModelName(bank({ model: { run: 'mygame-1', sha256: '0123456789abcdef' } }))).toEqual({ modelName: 'recog-mygame-1-01234567' })
  })

  test('asks for more bytes when the metadata is cut', () => {
    const full = bank({ model: { run: 'r', sha256: '0123456789abcdef' } })
    expect(bankModelName(full.subarray(0, 40))).toEqual({ need: full.length })
  })

  test('refuses a file that is not a bank', () => {
    expect(() => bankModelName(new Uint8Array(64))).toThrow('bad magic')
  })
})
