/**
 * Camera FPS readout for the debug overlay.
 *
 * Preferred source is `requestVideoFrameCallback`'s `presentedFrames` counter
 * (frames actually painted from the camera), sampled once a second. Browsers
 * without rVFC fall back to counting requestAnimationFrame ticks, which is an
 * upper bound but still useful. The reading is seeded from the track's
 * declared frameRate so the panel is not blank for the first second.
 */
import { useEffect, useRef, useState } from 'react'

interface VideoFrameMetadataLike {
  presentedFrames?: number
}

type VideoElementWithRvfc = HTMLVideoElement & {
  requestVideoFrameCallback?: (
    callback: (now: number, metadata: VideoFrameMetadataLike) => void,
  ) => number
  cancelVideoFrameCallback?: (handle: number) => void
}

const SAMPLE_INTERVAL_MS = 1000

export function useCameraFps(
  videoRef: React.RefObject<HTMLVideoElement | null>,
  enabled: boolean,
): number {
  const [fps, setFps] = useState(0)
  const fpsRef = useRef(0)
  fpsRef.current = fps

  useEffect(() => {
    if (!enabled) {
      setFps(0)
      return
    }

    const video = videoRef.current as VideoElementWithRvfc | null
    if (!video) return

    // Seed from the track's declared frame rate so the panel reads immediately.
    const stream = video.srcObject as MediaStream | null
    const declared = stream?.getVideoTracks?.()[0]?.getSettings?.().frameRate
    if (typeof declared === 'number' && declared > 0) setFps(declared)

    let cancelled = false
    let windowStart = performance.now()
    let framesInWindow = 0
    let firstPresented: number | null = null
    let rvfcHandle: number | null = null
    let rafHandle: number | null = null

    const sample = (now: number, presented: number | undefined) => {
      if (typeof presented === 'number') {
        if (firstPresented === null) firstPresented = presented
        framesInWindow = presented - firstPresented
      } else {
        framesInWindow += 1
      }

      const elapsed = now - windowStart
      if (elapsed >= SAMPLE_INTERVAL_MS) {
        setFps((framesInWindow * 1000) / elapsed)
        windowStart = now
        framesInWindow = 0
        firstPresented = typeof presented === 'number' ? presented : null
      }
    }

    if (typeof video.requestVideoFrameCallback === 'function') {
      const onFrame = (now: number, metadata: VideoFrameMetadataLike) => {
        if (cancelled) return
        sample(now, metadata.presentedFrames)
        rvfcHandle = video.requestVideoFrameCallback!(onFrame)
      }
      rvfcHandle = video.requestVideoFrameCallback(onFrame)
    } else {
      const onRaf = () => {
        if (cancelled) return
        sample(performance.now(), undefined)
        rafHandle = requestAnimationFrame(onRaf)
      }
      rafHandle = requestAnimationFrame(onRaf)
    }

    return () => {
      cancelled = true
      if (rvfcHandle !== null && typeof video.cancelVideoFrameCallback === 'function') {
        video.cancelVideoFrameCallback(rvfcHandle)
      }
      if (rafHandle !== null) cancelAnimationFrame(rafHandle)
    }
  }, [videoRef, enabled])

  return fps
}
