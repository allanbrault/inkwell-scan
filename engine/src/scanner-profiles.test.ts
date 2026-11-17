/**
 * Scanner profile registry guard.
 *
 * Two things are pinned here: the allowlist property (nothing but a registered
 * profile ever comes out of `resolveScannerProfile`), and that the default
 * profile is exactly what the worker fetched and decoded before profiles
 * existed. The on-disk checks read the package's assets/ only — no network.
 */
import { describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  DEFAULT_SCANNER_PROFILE,
  DEFAULT_SCANNER_PROFILE_ID,
  ROOM_MANAGER_PROFILE,
  SCANNER_PROFILES,
  listRoomScannerProfiles,
  listScannerProfiles,
  modelBasePath,
  resolveScannerProfile,
} from './scanner-profiles'

const ASSETS = join(import.meta.dir, '../assets/models')

const readAsset = (rel: string) => Bun.file(join(ASSETS, rel)).text()

describe('resolveScannerProfile (the allowlist)', () => {
  test('unknown, missing and wrong-typed ids resolve to the default object', () => {
    for (const bad of [undefined, null, 'garbage', 42, {}, [], '']) {
      expect(resolveScannerProfile(bad)).toBe(DEFAULT_SCANNER_PROFILE)
      expect(resolveScannerProfile(bad, { allowExperimental: true })).toBe(DEFAULT_SCANNER_PROFILE)
    }
    expect(DEFAULT_SCANNER_PROFILE.id).toBe(DEFAULT_SCANNER_PROFILE_ID)
    expect(DEFAULT_SCANNER_PROFILE_ID).toBe('pc-ft2-last-pose-640')
  })

  test('the default id resolves to the same reference with either flag', () => {
    expect(resolveScannerProfile('pc-ft2-last-pose-640')).toBe(DEFAULT_SCANNER_PROFILE)
    expect(resolveScannerProfile('pc-ft2-last-pose-640', { allowExperimental: false })).toBe(DEFAULT_SCANNER_PROFILE)
    expect(resolveScannerProfile('pc-ft2-last-pose-640', { allowExperimental: true })).toBe(DEFAULT_SCANNER_PROFILE)
  })

  test('an experimental id is the default unless experimental profiles are allowed', () => {
    for (const id of ['seg-rooms-640', 'set-e-seg-640', 'set-e-pose-640', 'set-f-pose-640']) {
      expect(resolveScannerProfile(id, { allowExperimental: false })).toBe(DEFAULT_SCANNER_PROFILE)
      // The one-argument form is the ordinary (not opted-in) form.
      expect(resolveScannerProfile(id)).toBe(DEFAULT_SCANNER_PROFILE)
      const experimental = resolveScannerProfile(id, { allowExperimental: true })
      expect(experimental.id).toBe(id)
      expect(experimental.experimental).toBe(true)
    }
  })

  test('the set-e pair differ only in head and rectification (phase 3 comparison)', () => {
    const seg = resolveScannerProfile('set-e-seg-640', { allowExperimental: true })
    const pose = resolveScannerProfile('set-e-pose-640', { allowExperimental: true })
    expect(seg).toMatchObject({ head: 'seg', rectify: 'opencv-mask', modelName: 'set-e-seg-640' })
    expect(pose).toMatchObject({ head: 'pose', rectify: 'quad-warp', modelName: 'set-e-pose-640' })
    expect(seg.imgsz).toBe(pose.imgsz)
    expect(seg.conf).toBe(pose.conf)
    expect(seg.conf).toBe(DEFAULT_SCANNER_PROFILE.conf)
  })

  test('the hidden room-manager profile resolves by id (a room passes it explicitly)', () => {
    expect(resolveScannerProfile('room-manager')).toBe(ROOM_MANAGER_PROFILE)
    expect(ROOM_MANAGER_PROFILE.hidden).toBe(true)
  })
})

describe('registry contents', () => {
  // The default moved from the v8-era seg model to set-f after it measurably
  // beat it on real captures, then to a10-e75, set-f's retrain on far more
  // data, then to pc-ft2, a10-e75's further fine-tune. Both halves
  // are pinned: what everyone now runs, and that the old defaults are still in
  // the registry to compare against.
  test('the default is pc-ft2 pose, and nothing about it is gated', () => {
    expect(DEFAULT_SCANNER_PROFILE).toEqual({
      id: 'pc-ft2-last-pose-640',
      label: 'Default (pose 640)',
      modelName: 'pc-ft2-last-pose-640',
      head: 'pose',
      rectify: 'quad-warp',
      imgsz: 640,
      conf: 0.6,
    })
    // A gated default would be a contradiction: it is what everyone gets.
    expect(DEFAULT_SCANNER_PROFILE.experimental).toBeUndefined()
    expect(DEFAULT_SCANNER_PROFILE.hidden).toBeUndefined()
    expect(DEFAULT_SCANNER_PROFILE.conf).toBe(0.6)
  })

  test('a10-e75 is still registered, opt-in only, to switch back to', () => {
    const a10 = SCANNER_PROFILES.find((p) => p.id === 'a10-e75-pose-640')
    expect(a10).toMatchObject({ modelName: 'a10-e75-pose-640', head: 'pose', rectify: 'quad-warp', conf: 0.6, experimental: true })
  })

  test('set-f is still registered, opt-in only, as the baseline it now is', () => {
    const setF = SCANNER_PROFILES.find((p) => p.id === 'set-f-pose-640')
    expect(setF).toMatchObject({ modelName: 'set-f-pose-640', head: 'pose', rectify: 'quad-warp', conf: 0.6, experimental: true })
    // Same decode, same threshold: switching to it compares weights and nothing else.
    expect(setF?.imgsz).toBe(DEFAULT_SCANNER_PROFILE.imgsz)
    expect(setF?.conf).toBe(DEFAULT_SCANNER_PROFILE.conf)
  })

  test('scan-default is still listed, as the baseline it now is', () => {
    const legacy = SCANNER_PROFILES.find((p) => p.id === 'scan-default')
    expect(legacy).toEqual({
      id: 'scan-default',
      label: 'Legacy seg 640 (previous default)',
      modelName: 'card-detection-model-scan',
      head: 'seg',
      rectify: 'opencv-mask',
      imgsz: 640,
      conf: 0.6,
    })
    expect(listScannerProfiles().map((p) => p.id)).toContain('scan-default')
  })

  test('room-manager is the rooms\' own seg model, hidden from pickers', () => {
    expect(ROOM_MANAGER_PROFILE).toEqual({
      id: 'room-manager',
      label: 'Room model (seg 640)',
      modelName: 'card-detection-model',
      head: 'seg',
      rectify: 'opencv-mask',
      imgsz: 640,
      conf: 0.6,
      hidden: true,
    })
  })

  test('modelBasePath is the model directory, per profile', () => {
    expect(modelBasePath(DEFAULT_SCANNER_PROFILE)).toBe('/models/pc-ft2-last-pose-640')
    expect(modelBasePath(ROOM_MANAGER_PROFILE)).toBe('/models/card-detection-model')
    // The URL the worker fetched before the default moved.
    expect(modelBasePath(resolveScannerProfile('scan-default'))).toBe(
      '/models/card-detection-model-scan',
    )
  })

  test('ids are unique and non-empty', () => {
    const ids = SCANNER_PROFILES.map((p) => p.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const id of ids) expect(id.length).toBeGreaterThan(0)
  })

  test('head and rectify only ever pair as seg/opencv-mask or pose/quad-warp', () => {
    for (const profile of SCANNER_PROFILES) {
      const legal =
        (profile.head === 'seg' && profile.rectify === 'opencv-mask') ||
        (profile.head === 'pose' && profile.rectify === 'quad-warp')
      expect(legal).toBe(true)
    }
  })

  test('conf and imgsz are sane numbers on every profile', () => {
    for (const profile of SCANNER_PROFILES) {
      expect(profile.conf).toBeGreaterThan(0)
      expect(profile.conf).toBeLessThanOrEqual(1)
      expect(Number.isInteger(profile.imgsz)).toBe(true)
      expect(profile.imgsz).toBeGreaterThan(0)
    }
  })

  test('listScannerProfiles never lists a hidden profile and always lists the default', () => {
    const listed = listScannerProfiles()
    expect(listed.some((p) => p.hidden)).toBe(false)
    expect(listed.map((p) => p.id)).toContain(DEFAULT_SCANNER_PROFILE_ID)
    expect(listed.map((p) => p.id)).not.toContain(ROOM_MANAGER_PROFILE.id)
  })

  test('listRoomScannerProfiles leads with the default, then the room profile', () => {
    const listed = listRoomScannerProfiles()
    expect(listed[0]).toBe(DEFAULT_SCANNER_PROFILE)
    expect(listed[1]).toBe(ROOM_MANAGER_PROFILE)
    // The room's own model listed once: 'seg-rooms-640' is the same modelName.
    expect(listed.filter((p) => p.modelName === ROOM_MANAGER_PROFILE.modelName)).toHaveLength(1)
    expect(listed.map((p) => p.id)).not.toContain('seg-rooms-640')
    expect(listed.map((p) => p.id)).toContain(DEFAULT_SCANNER_PROFILE_ID)
    // Everything it lists is a registry object, not a copy.
    for (const profile of listed) expect(SCANNER_PROFILES).toContain(profile)
    expect(new Set(listed.map((p) => p.id)).size).toBe(listed.length)
  })
})

// The model weights are not part of every checkout (the public scan-core repo
// ships without them); with no assets/models at all there is nothing to pin.
describe.skipIf(!existsSync(ASSETS))('every profile points at a model that is actually shipped', () => {
  test.each(SCANNER_PROFILES.map((p) => [p.id, p] as const))('%s', async (_id, profile) => {
    const dir = join(ASSETS, profile.modelName)
    expect(existsSync(join(dir, 'model.json'))).toBe(true)

    // Integrity manifest is optional for the worker, but when it exists it must
    // describe this model.
    const manifestPath = join(dir, 'model-integrity.json')
    if (existsSync(manifestPath)) {
      const manifest = JSON.parse(await readAsset(`${profile.modelName}/model-integrity.json`)) as {
        modelName?: string
      }
      expect(manifest.modelName).toBe(profile.modelName)
    }

    // Ultralytics writes metadata.yaml next to the export; its task and imgsz
    // are what the profile claims to be running.
    const metadata = await readAsset(`${profile.modelName}/metadata.yaml`)
    const task = /^task:\s*(\S+)\s*$/m.exec(metadata)?.[1]
    expect(task).toBe(profile.head === 'seg' ? 'segment' : 'pose')

    const imgsz = /^imgsz:\s*\n((?:\s*-\s*\d+\s*\n?)+)/m.exec(metadata)?.[1]
    expect(imgsz).toBeDefined()
    const sizes = [...imgsz!.matchAll(/-\s*(\d+)/g)].map((m) => Number(m[1]))
    expect(sizes.length).toBeGreaterThan(0)
    for (const size of sizes) expect(size).toBe(profile.imgsz)
  })
})
