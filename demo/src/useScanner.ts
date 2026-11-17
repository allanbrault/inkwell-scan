/**
 * The engine driven from a <video>: one ScanEngine per configuration, a scan
 * loop on a timer, and every worker error surfaced as page state.
 *
 * This uses ScanEngine directly rather than the engine's useScanEngine hook,
 * to show the plain API and to watch the workers: the engine logs a detector
 * load failure to the console and only reports it when its two-minute load
 * timeout runs out, so the demo listens to the worker's own messages too.
 *
 * Scanning runs on setTimeout, not requestAnimationFrame, and the overlay is
 * drawn when a scan answers, so it keeps going in a background tab.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Point } from '@inkwell/scan-core/detection-types'
import type { EmbeddingBankVariant } from '@inkwell/scan-core/game-assets'
import type { RecognizerEngine } from '@inkwell/scan-core/recognizer-engine'
import { ScanEngine, type ScanEngineWorkers, type ScanTrack } from '@inkwell/scan-core/scan-engine/engine'
import { SCAN_CORE_WORKERS } from '@inkwell/scan-core/scan-engine/workers'
import { explainError } from './hints'

/** Frames are scaled down to this on their long side before a scan. */
const MAX_SCAN_DIMENSION = 1920
/** Shortest time from one scan's start to the next one's. */
const SCAN_INTERVAL_MS = 100
const IDLE_POLL_MS = 100

export interface ScannerConfig {
  game: string
  recognizer: RecognizerEngine
  bankVariant?: EmbeddingBankVariant
  profileId: string
}

export type ScannerStatus =
  | { phase: 'idle' }
  | { phase: 'loading' }
  | { phase: 'ready'; recognizer: RecognizerEngine; backend?: string }
  | { phase: 'error'; message: string; hint: string | null }

export interface ScanReport {
  tracks: ScanTrack[]
  /** The scanned frame; track coordinates are in its pixels. */
  width: number
  height: number
  captureMs: number
  detectMs: number
  recognizeMs: number
  recognitions: number
  scansPerSecond: number
}

export function useScanner(
  videoRef: React.RefObject<HTMLVideoElement | null>,
  config: ScannerConfig | null,
  /** The card to recognize first, as a fraction of the frame (the pointer). */
  focusRef: React.RefObject<Point | null>,
) {
  const [status, setStatus] = useState<ScannerStatus>({ phase: 'idle' })
  const [report, setReport] = useState<ScanReport | null>(null)
  const [warning, setWarning] = useState<string | null>(null)
  const engineRef = useRef<ScanEngine | null>(null)

  useEffect(() => {
    setReport(null)
    setWarning(null)
    if (!config) {
      setStatus({ phase: 'idle' })
      return
    }
    let disposed = false
    let ready = false
    let failed: { hint: string | null } | null = null

    // Keep the first error that says which file is missing: a failed load
    // reports itself several times, more vaguely each time.
    const fail = (message: string) => {
      if (disposed) return
      const hint = explainError(message)
      if (failed && (failed.hint || !hint)) return
      failed = { hint }
      ready = false
      setStatus({ phase: 'error', message, hint })
    }
    const watch = (worker: Worker, role: string): Worker => {
      worker.addEventListener('message', (event: MessageEvent) => {
        const data = event.data as { type?: string; message?: string; error?: string; detectionId?: string } | null
        if (data?.type !== 'error') return
        const text = [data.message, data.error].filter(Boolean).join(': ')
        // A detector error before its model is up is a load failure, which
        // the engine would only report after its timeout. A recognizer's
        // load failure reaches onStatus on its own.
        if (role === 'detector' && !ready) fail(text)
        else if (ready || data.detectionId) setWarning(`${role}: ${text}`)
      })
      worker.addEventListener('error', (event) => fail(`The ${role} worker failed to start: ${event.message || 'script error'}`))
      return worker
    }
    const workers: ScanEngineWorkers = {
      detector: () => watch(SCAN_CORE_WORKERS.detector(), 'detector'),
      recognizer: (kind) => watch(SCAN_CORE_WORKERS.recognizer(kind), 'recognizer'),
    }

    setStatus({ phase: 'loading' })
    const engine = new ScanEngine({
      workers,
      profileId: config.profileId,
      onStatus: (next) => {
        if (disposed) return
        if (next.phase === 'error') fail(next.message)
        else if (next.phase === 'ready' && !failed) {
          ready = true
          setStatus({ phase: 'ready', recognizer: next.recognizer, backend: next.backend })
        }
      },
    })
    engineRef.current = engine
    engine.setGame(config.game, { recognizer: config.recognizer, bankVariant: config.bankVariant }).catch((error: Error) => fail(error.message))
    // Optional /<game>/print-preference.json ({ ranks: { printId: rank } }, lower first): which
    // printing to name when one artwork is printed several times (e.g. a card's English and
    // Japanese printings). Without it the engine names whichever printing matched.
    void loadPrintPreference(config.game).then((ranks) => {
      if (!disposed && ranks) engine.setPrintPreference(config.game, ranks)
    })

    const canvas = document.createElement('canvas')
    const context = canvas.getContext('2d', { willReadFrequently: true })!
    const scanTimes: number[] = []
    let timer: ReturnType<typeof setTimeout> | undefined

    const scanOnce = async (video: HTMLVideoElement) => {
      const scale = Math.min(1, MAX_SCAN_DIMENSION / Math.max(video.videoWidth, video.videoHeight))
      const width = Math.max(1, Math.round(video.videoWidth * scale))
      const height = Math.max(1, Math.round(video.videoHeight * scale))
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width
        canvas.height = height
      }
      const captureStarted = performance.now()
      context.drawImage(video, 0, 0, width, height)
      // A fresh buffer each scan: scan() transfers it to the detector worker.
      const pixels = context.getImageData(0, 0, width, height).data.buffer as ArrayBuffer
      const captureMs = performance.now() - captureStarted
      const pointer = focusRef.current
      const result = await engine.scan(pixels, width, height, {
        focus: pointer ? { x: pointer.x * width, y: pointer.y * height } : undefined,
      })
      if (disposed) return
      scanTimes.push(performance.now())
      while (scanTimes.length > 8) scanTimes.shift()
      const span = scanTimes.length > 1 ? scanTimes[scanTimes.length - 1]! - scanTimes[0]! : 0
      setReport({
        tracks: result.tracks,
        width,
        height,
        captureMs,
        detectMs: result.timings.detectMs,
        recognizeMs: result.timings.recognizeMs,
        recognitions: result.recognitions.length,
        scansPerSecond: span > 0 ? ((scanTimes.length - 1) * 1000) / span : 0,
      })
    }

    const tick = async () => {
      if (disposed) return
      const started = performance.now()
      const video = videoRef.current
      let scanned = false
      if (ready && video && video.readyState >= 2 && video.videoWidth > 0) {
        try {
          await scanOnce(video)
          scanned = true
        } catch (error) {
          setWarning(`scan failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      if (disposed) return
      timer = setTimeout(() => void tick(), scanned ? Math.max(0, SCAN_INTERVAL_MS - (performance.now() - started)) : IDLE_POLL_MS)
    }
    void tick()

    return () => {
      disposed = true
      clearTimeout(timer)
      engineRef.current = null
      engine.dispose()
    }
  }, [config, videoRef, focusRef])

  /** Forget every tracked card (a new video). */
  const reset = useCallback(() => {
    engineRef.current?.reset()
    setReport(null)
  }, [])

  return { status, report, warning, reset }
}

/** The game's print preference ranks, or null when there is none. */
export async function loadPrintPreference(game: string): Promise<Record<string, number> | null> {
  try {
    const response = await fetch(`/${encodeURIComponent(game)}/print-preference.json`, { cache: 'no-store' })
    if (!response.ok || (response.headers.get('content-type') ?? '').includes('text/html')) return null
    const body = (await response.json()) as { ranks?: unknown }
    const ranks = body?.ranks
    if (!ranks || typeof ranks !== 'object') return null
    const clean: Record<string, number> = {}
    for (const [id, rank] of Object.entries(ranks as Record<string, unknown>)) if (typeof rank === 'number') clean[id] = rank
    return Object.keys(clean).length ? clean : null
  } catch {
    return null
  }
}

