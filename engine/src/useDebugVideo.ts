/**
 * Drives the scanner's <video> element from a looping file instead of
 * getUserMedia — the dev-only counterpart of useCamera. See debug-video.ts for
 * the (pure, tested) URL/param logic.
 *
 * Muted, looping, autoplaying, playsInline, and crossOrigin='anonymous': the
 * file may be served by a *different* origin (a separate video server), and without
 * a CORS-clean load every canvas the detector and recognizer draw into would be
 * tainted and getImageData() would throw.
 */
import { useEffect, useState } from 'react';
import { debugVideoErrorMessage, type DebugVideoSource } from './debug-video';

export interface DebugVideoState {
  /** True once the element is actually playing frames. */
  isPlaying: boolean;
  /** Inline, human-readable failure (video server down, CORS, decode). */
  error: string | null;
}

export function useDebugVideo(
  videoRef: React.RefObject<HTMLVideoElement | null>,
  source: DebugVideoSource | null,
): DebugVideoState {
  const [isPlaying, setIsPlaying] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const url = source?.url ?? null;
  const name = source?.name ?? null;

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !url || !name) {
      setIsPlaying(false);
      setError(null);
      return;
    }

    setIsPlaying(false);
    setError(null);

    // Order matters: crossOrigin has to be set before src, otherwise the fetch
    // goes out without CORS mode and the frames are unusable for getImageData.
    video.crossOrigin = 'anonymous';
    video.loop = true;
    video.muted = true;
    video.autoplay = true;
    video.playsInline = true;
    video.srcObject = null;
    video.src = url;

    const syncState = () => {
      setIsPlaying(!video.paused && !video.ended && video.readyState > 2);
    };

    const onError = () => {
      setIsPlaying(false);
      setError(debugVideoErrorMessage({ name, url }));
    };

    const onLoadedData = () => {
      syncState();
      void video.play().then(syncState).catch(onError);
    };

    const events = ['play', 'playing', 'pause', 'ended', 'canplay', 'loadeddata', 'waiting'] as const;
    events.forEach((event) => video.addEventListener(event, syncState));
    video.addEventListener('loadeddata', onLoadedData);
    video.addEventListener('error', onError);

    video.load();
    void video.play().then(syncState).catch(() => {
      // Autoplay can be refused before a user gesture; the loadeddata handler
      // retries, and a genuine load failure still surfaces via 'error'.
    });

    return () => {
      events.forEach((event) => video.removeEventListener(event, syncState));
      video.removeEventListener('loadeddata', onLoadedData);
      video.removeEventListener('error', onError);
      video.pause();
      video.removeAttribute('src');
      video.removeAttribute('crossorigin');
      video.load();
    };
  }, [videoRef, url, name]);

  return { isPlaying, error };
}
