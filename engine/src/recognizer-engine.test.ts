import { describe, expect, test } from 'bun:test'
import { DEFAULT_RECOGNIZER_ENGINE, resolveRecognizer } from './recognizer-engine'

describe('resolveRecognizer', () => {
  test('the learned model is the default wherever the game ships a bank', () => {
    expect(DEFAULT_RECOGNIZER_ENGINE).toBe('embedding')
    expect(resolveRecognizer(true, false, 'hash')).toBe('embedding')   // an ordinary user's stale key is ignored
    expect(resolveRecognizer(true, false, 'embedding')).toBe('embedding')
  })

  test('only a privileged user can pick the hash', () => {
    expect(resolveRecognizer(true, true, 'hash')).toBe('hash')
    expect(resolveRecognizer(true, true, 'embedding')).toBe('embedding')
  })

  test('no bank means the hash, for everyone', () => {
    expect(resolveRecognizer(false, true, 'embedding')).toBe('hash')
    expect(resolveRecognizer(false, false, 'embedding')).toBe('hash')
  })

  test('undecided while the bank probe is in flight: no worker yet', () => {
    expect(resolveRecognizer(undefined, true, 'hash')).toBeNull()
    expect(resolveRecognizer(undefined, false, 'embedding')).toBeNull()
  })
})
