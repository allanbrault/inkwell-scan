import { useCallback, useEffect, useRef, useState } from 'react'
import type { Point } from '@inkwell/scan-core/detection-types'
import { isRecognizerEngine, RECOGNIZER_ENGINES } from '@inkwell/scan-core/recognizer-engine'
import { DEFAULT_SCANNER_PROFILE_ID, listScannerProfiles } from '@inkwell/scan-core/scanner-profiles'
import { cardName, type CardNames } from './catalog'
import { clearOverlay, drawTracks, trackLabel } from './draw'
import { preflight, type DemoSettings, type Preflight } from './runtime-files'
import { useScanner, type ScanReport, type ScannerConfig, type ScannerStatus } from './useScanner'

/** The default profile first, then the rest in registry order. */
const PROFILES = listScannerProfiles().sort((a, b) => Number(b.id === DEFAULT_SCANNER_PROFILE_ID) - Number(a.id === DEFAULT_SCANNER_PROFILE_ID))
const NO_NAMES: CardNames = new Map()

/** `?game=`, `?recognizer=` and `?profile=` preset the form; `?video=/clip.mp4` plays a file from public/. */
function initialSettings(): DemoSettings {
  const params = new URLSearchParams(location.search)
  const recognizer = params.get('recognizer')
  const profile = params.get('profile')
  return {
    game: params.get('game')?.trim() || 'lorcana',
    recognizer: isRecognizerEngine(recognizer) ? recognizer : 'embedding',
    profileId: profile && PROFILES.some((p) => p.id === profile) ? profile : DEFAULT_SCANNER_PROFILE_ID,
  }
}

const ms = (value: number) => `${Math.round(value)} ms`

function StatusLine({ status, report, warning }: { status: ScannerStatus; report: ScanReport | null; warning: string | null }) {
  let engine: string
  switch (status.phase) {
    case 'idle':
      engine = 'not started'
      break
    case 'loading':
      engine = 'loading models...'
      break
    case 'ready':
      engine = `ready (${status.recognizer === 'embedding' ? 'learned recognizer' : 'perceptual hash'}${status.backend ? `, detector on ${status.backend}` : ''})`
      break
    case 'error':
      engine = 'error'
      break
  }
  const named = report?.tracks.filter((track) => track.cardId).length ?? 0
  return (
    <div className="status">
      <p>
        <strong>Engine:</strong> <span className={`phase phase-${status.phase}`}>{engine}</span>
        {report && (
          <>
            {' '}&middot; <strong>Scan:</strong> {report.width}x{report.height}, capture {ms(report.captureMs)}, detect {ms(report.detectMs)},
            recognize {ms(report.recognizeMs)} ({report.recognitions} recognition{report.recognitions === 1 ? '' : 's'}),{' '}
            {report.scansPerSecond.toFixed(1)} scans/s &middot; <strong>Cards:</strong> {report.tracks.length} ({named} named)
          </>
        )}
      </p>
      {status.phase === 'error' && (
        <div className="error">
          {status.hint && <p>{status.hint}</p>}
          <p className="raw">{status.message}</p>
        </div>
      )}
      {warning && status.phase !== 'error' && <p className="warning">{warning}</p>}
    </div>
  )
}

function RuntimeFiles({ result, checking }: { result: Preflight | null; checking: boolean }) {
  if (checking) return <p className="muted">Checking runtime files...</p>
  if (!result) return null
  return (
    <details className="files" open={!result.ok}>
      <summary>
        Runtime files: {result.ok ? 'all required files found' : 'missing files, the engine was not started'}
      </summary>
      <ul>
        {result.checks.map((check) => (
          <li key={check.label}>
            <span className={`dot ${check.found ? 'ok' : check.required ? 'missing' : 'optional'}`} />
            <span className="label">{check.label}</span>{' '}
            <code>demo/public{check.path}</code>{' '}
            <span className={check.found ? 'muted' : check.required ? 'bad' : 'muted'}>
              {check.found ? 'found' : check.required ? 'missing' : 'not found'}
              {check.note ? ` (${check.note})` : ''}
            </span>
            {!check.found && <span className="muted"> from {check.source}</span>}
          </li>
        ))}
      </ul>
    </details>
  )
}

export function App() {
  const videoRef = useRef<HTMLVideoElement>(null)
  const overlayRef = useRef<HTMLCanvasElement>(null)
  const focusRef = useRef<Point | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const objectUrlRef = useRef<string | null>(null)

  const [form, setForm] = useState(initialSettings)
  const [checking, setChecking] = useState(false)
  const [files, setFiles] = useState<Preflight | null>(null)
  const [config, setConfig] = useState<ScannerConfig | null>(null)
  const [source, setSource] = useState<string | null>(null)
  const [sourceError, setSourceError] = useState<string | null>(null)
  const { status, report, warning, reset } = useScanner(videoRef, config, focusRef)
  const names = files?.names ?? NO_NAMES

  const load = useCallback(async (settings: DemoSettings) => {
    setConfig(null)
    setChecking(true)
    const result = await preflight(settings)
    setFiles(result)
    setChecking(false)
    if (result.ok) setConfig({ ...settings, bankVariant: result.bankVariant })
  }, [])

  const stopCamera = useCallback(() => {
    streamRef.current?.getTracks().forEach((track) => track.stop())
    streamRef.current = null
  }, [])
  const releaseFile = useCallback(() => {
    if (objectUrlRef.current) URL.revokeObjectURL(objectUrlRef.current)
    objectUrlRef.current = null
  }, [])

  const playUrl = useCallback((url: string, label: string) => {
    const video = videoRef.current
    if (!video) return
    stopCamera()
    video.srcObject = null
    video.loop = true
    video.src = url
    void video.play().catch(() => {})
    setSource(label)
    setSourceError(null)
    reset()
  }, [reset, stopCamera])

  // Load with the initial settings, and play `?video=` if given.
  useEffect(() => {
    void load(initialSettings())
    const video = new URLSearchParams(location.search).get('video')
    if (video?.startsWith('/')) playUrl(video, video)
    return () => {
      stopCamera()
      releaseFile()
    }
  }, [load, playUrl, stopCamera, releaseFile])

  useEffect(() => {
    const canvas = overlayRef.current
    if (!canvas) return
    if (report) drawTracks(canvas, report.width, report.height, report.tracks, names)
    else clearOverlay(canvas)
  }, [report, names])

  const onFile = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    if (!file) return
    releaseFile()
    objectUrlRef.current = URL.createObjectURL(file)
    playUrl(objectUrlRef.current, file.name)
  }

  const startCamera = async () => {
    const video = videoRef.current
    if (!video) return
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 1920 }, height: { ideal: 1080 }, facingMode: 'environment' },
        audio: false,
      })
      stopCamera()
      releaseFile()
      video.removeAttribute('src')
      video.loop = false
      video.srcObject = stream
      streamRef.current = stream
      await video.play().catch(() => {})
      setSource('Webcam')
      setSourceError(null)
      reset()
    } catch (error) {
      setSourceError(`Camera unavailable: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const onPointer = (event: React.PointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect()
    focusRef.current = { x: (event.clientX - rect.left) / rect.width, y: (event.clientY - rect.top) / rect.height }
  }

  const tracks = report ? [...report.tracks].sort((a, b) => a.id - b.id) : []

  return (
    <main>
      <header>
        <h1>Inkwell scan demo</h1>
        <p className="muted">
          Detection and recognition run in this browser, in Web Workers. Nothing is uploaded. Hover a card to recognize it first.
        </p>
      </header>

      <form
        className="row"
        onSubmit={(event) => {
          event.preventDefault()
          void load(form)
        }}
      >
        <label>
          Game
          <input
            value={form.game}
            onChange={(event) => setForm({ ...form, game: event.target.value.trim() })}
            spellCheck={false}
            required
          />
        </label>
        <label>
          Recognizer
          <select value={form.recognizer} onChange={(event) => setForm({ ...form, recognizer: event.target.value as DemoSettings['recognizer'] })}>
            {RECOGNIZER_ENGINES.map((engine) => (
              <option key={engine.id} value={engine.id}>
                {engine.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Detector
          <select value={form.profileId} onChange={(event) => setForm({ ...form, profileId: event.target.value })}>
            {PROFILES.map((profile) => (
              <option key={profile.id} value={profile.id}>
                {profile.label} ({profile.modelName})
              </option>
            ))}
          </select>
        </label>
        <button type="submit" disabled={checking}>
          {status.phase === 'idle' ? 'Load' : 'Reload'}
        </button>
      </form>

      <div className="row">
        <label className="button">
          Choose a video file
          <input type="file" accept="video/*" onChange={onFile} hidden />
        </label>
        <button type="button" onClick={() => void startCamera()}>
          Use the webcam
        </button>
        {source && <span className="muted">Source: {source}</span>}
        {sourceError && <span className="bad">{sourceError}</span>}
      </div>

      <RuntimeFiles result={files} checking={checking} />
      <StatusLine status={status} report={report} warning={warning} />

      <div className="stage" onPointerMove={onPointer} onPointerLeave={() => (focusRef.current = null)}>
        <video ref={videoRef} muted playsInline autoPlay controls />
        <canvas ref={overlayRef} className="overlay" />
        {!source && <p className="placeholder">Choose a video file or use the webcam.</p>}
      </div>

      {tracks.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>Track</th>
              <th>Card id</th>
              <th>Name</th>
            </tr>
          </thead>
          <tbody>
            {tracks.map((track) => (
              <tr key={track.id}>
                <td>#{track.id}</td>
                <td>
                  <code>{track.cardId ?? '-'}</code>
                </td>
                <td>{track.cardId ? (cardName(track.cardId, names) ?? '') : trackLabel(track, names)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </main>
  )
}
