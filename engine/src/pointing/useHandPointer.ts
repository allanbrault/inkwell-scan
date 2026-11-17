/**
 * Runs one hand model (pointer-models.ts) over a playing <video> while
 * enabled. Switching the model tears the old one down and builds the new one;
 * disabling releases it. Hands are reported in frame pixels.
 */
import { useEffect, useRef, useState, type RefObject } from 'react';
import type { TrackedHand } from './pointing';
import { createPointerBackend, type PointerBackend, type PointerModelId } from './pointer-models';

/** ~12 fps: a point is held for hundreds of ms, more frames buy nothing. */
const FRAME_INTERVAL_MS = 80;
/**
 * A model that has not loaded by then is reported as failed instead of
 * "Loading..." forever (a fetch that never answers raises nothing). The
 * MediaPipe runtime + model are ~19 MB, so this is generous.
 */
const LOAD_TIMEOUT_MS = 45_000;

export interface HandPointerState {
  hands: TrackedHand[];
  ready: boolean;
  loading: boolean;
  error: string | null;
  /** Inference rate actually achieved, for the status line. */
  fps: number;
}

export function useHandPointer(
  videoRef: RefObject<HTMLVideoElement | null>,
  enabled: boolean,
  modelId: PointerModelId,
): HandPointerState {
  const [state, setState] = useState<HandPointerState>({
    hands: [],
    ready: false,
    loading: false,
    error: null,
    fps: 0,
  });
  const backendRef = useRef<PointerBackend | null>(null);

  useEffect(() => {
    if (!enabled) {
      setState({ hands: [], ready: false, loading: false, error: null, fps: 0 });
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let frames = 0;
    let windowStart = performance.now();
    setState({ hands: [], ready: false, loading: true, error: null, fps: 0 });

    const loop = async () => {
      if (cancelled) return;
      const started = performance.now();
      const video = videoRef.current;
      const backend = backendRef.current;
      if (backend && video && video.readyState >= 2 && video.videoWidth) {
        try {
          const hands = await backend.detect(video, started);
          if (cancelled) return;
          frames++;
          const now = performance.now();
          const elapsed = now - windowStart;
          const fps = elapsed >= 1000 ? (frames * 1000) / elapsed : null;
          if (fps !== null) {
            frames = 0;
            windowStart = now;
          }
          setState((current) =>
            // Skip the re-render while nothing is in frame.
            hands.length === 0 && current.hands.length === 0 && fps === null
              ? current
              : { ...current, hands, fps: fps ?? current.fps },
          );
        } catch (error) {
          console.error('[pointer] inference failed', error);
          if (!cancelled) setState((current) => ({ ...current, hands: [], error: 'Hand model failed on this frame source' }));
        }
      }
      if (cancelled) return;
      timer = setTimeout(loop, Math.max(0, FRAME_INTERVAL_MS - (performance.now() - started)));
    };

    let timedOut = false;
    const loadTimer = setTimeout(() => {
      timedOut = true;
      console.error('[pointer] hand model did not load within', LOAD_TIMEOUT_MS, 'ms', modelId);
      if (!cancelled) {
        setState({ hands: [], ready: false, loading: false, error: 'The hand model did not load (turn it off and on to retry)', fps: 0 });
      }
    }, LOAD_TIMEOUT_MS);

    createPointerBackend(modelId)
      .then((backend) => {
        clearTimeout(loadTimer);
        if (cancelled || timedOut) {
          backend.close();
          return;
        }
        backendRef.current = backend;
        setState((current) => ({ ...current, ready: true, loading: false }));
        void loop();
      })
      .catch((error) => {
        clearTimeout(loadTimer);
        console.error('[pointer] could not load hand model', modelId, error);
        if (!cancelled && !timedOut) {
          setState({ hands: [], ready: false, loading: false, error: 'Could not load the hand model', fps: 0 });
        }
      });

    return () => {
      cancelled = true;
      clearTimeout(loadTimer);
      if (timer) clearTimeout(timer);
      backendRef.current?.close();
      backendRef.current = null;
    };
  }, [enabled, modelId, videoRef]);

  return state;
}
