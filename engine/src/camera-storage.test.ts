/**
 * Camera preference persistence: deviceId-then-label lookup with the Safari
 * deviceId-rotation re-save behavior.
 */
import { afterEach, describe, expect, test } from 'bun:test'

const store = new Map<string, string>()
// @ts-expect-error minimal stub
globalThis.localStorage = {
  getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
  setItem: (k: string, v: string) => void store.set(k, String(v)),
  removeItem: (k: string) => void store.delete(k),
}

import {
  CAMERA_STORAGE_KEY,
  clearCameraPreference,
  findCameraByPreference,
  getCameraPreference,
  isCameraStorageAvailable,
  saveCameraPreference,
  type CameraDevice,
} from './camera-storage'

afterEach(() => store.clear())

const backCamera: CameraDevice = { deviceId: 'dev-1', label: 'Back Camera', kind: 'videoinput' }
const frontCamera: CameraDevice = { deviceId: 'dev-2', label: 'Front Camera', kind: 'videoinput' }

describe('save/get/clear', () => {
  test('round-trips a preference with lastUsed timestamp', () => {
    saveCameraPreference('dev-1', 'Back Camera')
    const pref = getCameraPreference()
    expect(pref?.deviceId).toBe('dev-1')
    expect(pref?.label).toBe('Back Camera')
    expect(typeof pref?.lastUsed).toBe('number')

    clearCameraPreference()
    expect(getCameraPreference()).toBeNull()
  })

  test('invalid or malformed stored values return null', () => {
    store.set(CAMERA_STORAGE_KEY, '{not json')
    expect(getCameraPreference()).toBeNull()
    store.set(CAMERA_STORAGE_KEY, JSON.stringify({ deviceId: 'x' })) // missing fields
    expect(getCameraPreference()).toBeNull()
  })
})

describe('findCameraByPreference', () => {
  test('matches by deviceId first', () => {
    const pref = { deviceId: 'dev-2', label: 'Old Label', lastUsed: 1 }
    expect(findCameraByPreference([backCamera, frontCamera], pref)).toBe(frontCamera)
  })

  test('falls back to label match and re-saves the fresh deviceId', () => {
    const pref = { deviceId: 'stale-id', label: 'Back Camera', lastUsed: 1 }
    expect(findCameraByPreference([backCamera, frontCamera], pref)).toBe(backCamera)
    // Safari rotation: stored deviceId refreshed from the label match.
    expect(getCameraPreference()?.deviceId).toBe('dev-1')
  })

  test('returns null when nothing matches or camera list is empty', () => {
    const pref = { deviceId: 'x', label: 'y', lastUsed: 1 }
    expect(findCameraByPreference([backCamera], pref)).toBeNull()
    expect(findCameraByPreference([], pref)).toBeNull()
  })
})

describe('isCameraStorageAvailable', () => {
  test('true with a working localStorage', () => {
    expect(isCameraStorageAvailable()).toBe(true)
    expect(store.size).toBe(0) // probe key cleaned up
  })
})
