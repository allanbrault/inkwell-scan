/**
 * detectionLogger context stamping:
 * once a profile id is set, every later entry carries it in `data`, so a
 * `getRecentLogs()` export from the debug panel is attributable.
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { detectionLogger } from './detection-logger'

afterEach(() => {
  detectionLogger.setContext({})
  detectionLogger.clearLogs()
})

describe('detectionLogger.setContext', () => {
  test('is empty by default and entries are unstamped', () => {
    expect(detectionLogger.getContext()).toEqual({})
    detectionLogger.performanceMetric('detector', 'inference_duration_ms', 12, 'ms')
    const [entry] = detectionLogger.getRecentLogs(1)
    expect(entry.data).toEqual({ metric: 'inference_duration_ms', value: 12, unit: 'ms' })
    expect('profileId' in entry.data).toBe(false)
  })

  test('stamps every later entry, keeps the entry data, and does not touch earlier ones', () => {
    detectionLogger.detectionRemoved('det_a', 'manual_clear')
    detectionLogger.setContext({ profileId: 'seg-rooms-640' })
    detectionLogger.detectionRemoved('det_b', 'manual_clear')
    detectionLogger.workerCleaningSuccess('det_b', 7)

    const [before, after, noData] = detectionLogger.getRecentLogs(3)
    expect(before.data).toEqual({ reason: 'manual_clear' })
    expect(after.data).toEqual({ profileId: 'seg-rooms-640', reason: 'manual_clear' })
    // An entry that logged `{}` still gets the stamp.
    expect(noData.data).toEqual({ profileId: 'seg-rooms-640' })
  })

  test('the entry data wins over the context on a key collision', () => {
    detectionLogger.setContext({ reason: 'context' })
    detectionLogger.detectionRemoved('det_c', 'manual_clear')
    expect(detectionLogger.getRecentLogs(1)[0].data).toEqual({ reason: 'manual_clear' })
  })

  test('undefined values clear a key and setContext replaces, not merges', () => {
    detectionLogger.setContext({ profileId: 'scan-default', extra: 1 })
    detectionLogger.setContext({ profileId: undefined })
    expect(detectionLogger.getContext()).toEqual({})
    detectionLogger.setContext({ profileId: 'scan-default' })
    detectionLogger.setContext({ other: 'x' })
    expect(detectionLogger.getContext()).toEqual({ other: 'x' })
  })
})
