/**
 * Camera lifecycle hook.
 *
 * - Enumerates cameras after a temporary getUserMedia grant (iOS probes with
 *   facingMode:{ideal:'environment'} at 640x480; elsewhere video:true).
 * - Auto-selection order: saved preference (deviceId then label, stale entries
 *   cleared) -> iOS back camera excluding ultra/wide/0.5 lenses -> any
 *   back/environment/rear label -> first device.
 * - Stream constraints: frameRate ideal 30 (min 24 max 30), 1280x720 ideal
 *   (1920x1080 max); deviceId:{exact} when selected else
 *   facingMode:'environment'. A caller's `request` (a scanner's chosen
 *   video quality and frame rate) replaces the size and rate, and a change of
 *   it restarts a running stream.
 * - Torch capability detected via track.getCapabilities(); applied through
 *   applyConstraints({advanced:[{torch}]}).
 * - A failed start with a saved deviceId clears the stored preference.
 * - Every stop (and the unmount) bumps a start generation: a getUserMedia
 *   still pending then resolves into a stale start, whose stream is stopped
 *   on arrival instead of being attached. Without it, leaving the page while
 *   the camera was starting left the camera captured with nothing to stop it.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  clearCameraPreference,
  findCameraByPreference,
  getCameraPreference,
  isCameraStorageAvailable,
  saveCameraPreference,
  type CameraDevice,
} from './camera-storage';

export type { CameraDevice };

/** The video a caller asks for: an ideal size (landscape) and frame rate. The browser may give less. */
export interface CameraRequest {
  width: number;
  height: number;
  frameRate: number;
}

/** The getUserMedia size and rate constraints for a request (none: the defaults above). */
export function cameraVideoConstraints(request?: CameraRequest | null): MediaTrackConstraints {
  if (!request) {
    return {
      frameRate: { ideal: 30, min: 24, max: 30 },
      width: { ideal: 1280, max: 1920 },
      height: { ideal: 720, max: 1080 },
    };
  }
  return {
    frameRate: { ideal: request.frameRate, min: Math.min(24, request.frameRate), max: request.frameRate },
    width: { ideal: request.width },
    height: { ideal: request.height },
  };
}

export interface CameraState {
  cameras: CameraDevice[];
  selectedDeviceId: string;
  isInitializing: boolean;
  isVideoRunning: boolean;
  hasStream: boolean;
  error: string | null;
  errorKind: 'not-allowed' | 'not-found' | 'other' | null;
  flashAvailable: boolean;
  startCamera: () => void;
  stopCamera: () => void;
  selectCamera: (deviceId: string) => void;
  retry: () => void;
}

export function useCamera(
  videoRef: React.RefObject<HTMLVideoElement | null>,
  active: boolean,
  flashEnabled: boolean,
  request?: CameraRequest | null,
): CameraState {
  const [cameras, setCameras] = useState<CameraDevice[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>('');
  const [isInitializing, setIsInitializing] = useState(false);
  const [isVideoRunning, setIsVideoRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorKind, setErrorKind] = useState<'not-allowed' | 'not-found' | 'other' | null>(null);
  const [flashAvailable, setFlashAvailable] = useState(false);
  const [stream, setStream] = useState<MediaStream | null>(null);

  const streamRef = useRef<MediaStream | null>(null);
  const isInitializingRef = useRef(false);
  const camerasLoadingRef = useRef(false);
  const hasAutoStartedRef = useRef(false);
  /** Bumped by every stop and by the unmount; a start that awaited across a bump is stale. */
  const generationRef = useRef(0);
  const requestRef = useRef(request);
  requestRef.current = request;
  const requestKey = request ? `${request.width}x${request.height}@${request.frameRate}` : '';

  const applyError = useCallback((err: unknown) => {
    if (err instanceof Error) {
      if (err.name === 'NotAllowedError') {
        setError('Camera access denied. Allow camera permissions in your browser settings and try again.');
        setErrorKind('not-allowed');
      } else if (err.name === 'NotFoundError') {
        setError('No camera found on this device.');
        setErrorKind('not-found');
      } else {
        // Some failures (OverconstrainedError, "device in use") arrive with an
        // empty message, which rendered a bare "Camera error:" dead end.
        const detail = err.message?.trim() || err.name || '';
        setError(
          detail
            ? `The camera could not be started (${detail}). Close any other app using it, then retry.`
            : 'The camera could not be started. Close any other app using it, then retry.',
        );
        setErrorKind('other');
      }
    } else {
      setError('Failed to access the camera. Check permissions and try again.');
      setErrorKind('other');
    }
  }, []);

  const stopCamera = useCallback(() => {
    generationRef.current += 1;
    setIsInitializing(false);
    isInitializingRef.current = false;

    const video = videoRef.current;
    if (video) {
      video.pause();
      video.srcObject = null;
    }
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    setStream(null);
    setIsVideoRunning(false);
    setFlashAvailable(false);
  }, [videoRef]);

  const startCamera = useCallback(
    async (deviceId?: string) => {
      if (isInitializingRef.current || streamRef.current) return;

      isInitializingRef.current = true;
      const generation = generationRef.current;
      setIsInitializing(true);
      setError(null);
      setErrorKind(null);

      if (!navigator.mediaDevices || !('getUserMedia' in navigator.mediaDevices)) {
        setError('Camera is not supported in this browser.');
        setErrorKind('other');
        isInitializingRef.current = false;
        setIsInitializing(false);
        return;
      }

      const video = videoRef.current;
      if (!video) {
        isInitializingRef.current = false;
        setIsInitializing(false);
        return;
      }

      try {
        const preferredVideoConstraints = cameraVideoConstraints(requestRef.current);

        const mediaStream = await navigator.mediaDevices.getUserMedia({
          video: deviceId
            ? { ...preferredVideoConstraints, deviceId: { exact: deviceId } }
            : { ...preferredVideoConstraints, facingMode: 'environment' },
          audio: false,
        });

        // Stopped or unmounted while the browser was opening the camera.
        if (generation !== generationRef.current) {
          mediaStream.getTracks().forEach((track) => track.stop());
          return;
        }

        streamRef.current = mediaStream;
        setStream(mediaStream);

        const videoTrack = mediaStream.getVideoTracks()[0];
        const capabilities = videoTrack?.getCapabilities?.();
        setFlashAvailable(Boolean(capabilities && 'torch' in capabilities));

        if (videoTrack) {
          videoTrack.onended = () => {
            streamRef.current = null;
            setStream(null);
            setIsVideoRunning(false);
          };
        }

        video.srcObject = mediaStream;
        try {
          await video.play();
        } catch (playError) {
          console.warn('Failed to auto-play video:', playError);
        }
        setIsInitializing(false);
        isInitializingRef.current = false;
      } catch (err) {
        if (generation !== generationRef.current) return;
        console.error('Camera access error:', err);
        applyError(err);
        setIsInitializing(false);
        isInitializingRef.current = false;

        // A saved preference pointing at an unusable camera gets cleared
        if (deviceId && isCameraStorageAvailable()) {
          const savedPreference = getCameraPreference();
          if (savedPreference && savedPreference.deviceId === deviceId) {
            clearCameraPreference();
          }
        }
      }
    },
    [videoRef, applyError],
  );

  const enumerateCameras = useCallback(async () => {
    if (camerasLoadingRef.current) return;
    camerasLoadingRef.current = true;
    let tempStream: MediaStream | null = null;

    try {
      const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent);

      // Temporary grant so enumerateDevices returns labels
      tempStream = await navigator.mediaDevices.getUserMedia({
        video: isIOS
          ? { facingMode: { ideal: 'environment' }, width: { ideal: 640 }, height: { ideal: 480 } }
          : true,
      });

      const devices = await navigator.mediaDevices.enumerateDevices();
      const videoInputs = devices.filter((device) => device.kind === 'videoinput');
      const videoDevices: CameraDevice[] = videoInputs.map((device, index) => ({
        deviceId: device.deviceId,
        label: device.label || `Camera ${index + 1}`,
        kind: device.kind,
      }));

      setCameras(videoDevices);

      if (videoDevices.length > 0) {
        let defaultCamera: CameraDevice | undefined;

        if (isCameraStorageAvailable()) {
          const savedPreference = getCameraPreference();
          if (savedPreference) {
            const preferredCamera = findCameraByPreference(videoDevices, savedPreference);
            if (preferredCamera) {
              defaultCamera = preferredCamera;
            } else {
              clearCameraPreference();
            }
          }
        }

        if (!defaultCamera) {
          if (isIOS) {
            defaultCamera =
              videoDevices.find((camera) => {
                const label = camera.label.toLowerCase();
                return (
                  (label.includes('back') || label.includes('environment') || label.includes('rear')) &&
                  !label.includes('ultra') &&
                  !label.includes('wide') &&
                  !label.includes('0.5')
                );
              }) || videoDevices[0];
          } else {
            defaultCamera =
              videoDevices.find((camera) => {
                const label = camera.label.toLowerCase();
                return label.includes('back') || label.includes('environment') || label.includes('rear');
              }) || videoDevices[0];
          }
        }

        setSelectedDeviceId((prev) => prev || defaultCamera!.deviceId);
      }
    } catch (err) {
      console.error('Camera enumeration error:', err);
      applyError(err);
    } finally {
      tempStream?.getTracks().forEach((track) => track.stop());
      camerasLoadingRef.current = false;
    }
  }, [applyError]);

  // Enumerate on activation
  useEffect(() => {
    if (active && cameras.length === 0) {
      void enumerateCameras();
    }
  }, [active, cameras.length, enumerateCameras]);

  // Auto-start once a camera is selected
  useEffect(() => {
    if (
      active &&
      !streamRef.current &&
      !isInitializingRef.current &&
      cameras.length > 0 &&
      selectedDeviceId &&
      !hasAutoStartedRef.current
    ) {
      hasAutoStartedRef.current = true;
      void startCamera(selectedDeviceId);
    }
  }, [active, cameras.length, selectedDeviceId, startCamera]);

  // A new quality or frame rate: the running stream restarts with it.
  const lastRequestKey = useRef(requestKey);
  useEffect(() => {
    if (lastRequestKey.current === requestKey) return;
    lastRequestKey.current = requestKey;
    if (!active || !streamRef.current) return;
    stopCamera();
    void startCamera(selectedDeviceId || undefined);
  }, [requestKey, active, selectedDeviceId, stopCamera, startCamera]);

  // Stop when deactivated
  useEffect(() => {
    if (!active) {
      stopCamera();
      hasAutoStartedRef.current = false;
    }
  }, [active, stopCamera]);

  // Track playing state on the video element
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !active) {
      setIsVideoRunning(false);
      return;
    }

    const checkVideoState = () => {
      const hasStream = video.srcObject !== null;
      const isPlaying = !video.paused && !video.ended && video.readyState > 2;
      setIsVideoRunning(hasStream && isPlaying);
    };

    checkVideoState();
    const events = ['play', 'pause', 'ended', 'loadstart', 'loadeddata', 'canplay'];
    events.forEach((event) => video.addEventListener(event, checkVideoState));
    return () => {
      events.forEach((event) => video.removeEventListener(event, checkVideoState));
    };
  }, [videoRef, active, stream]);

  // Torch
  useEffect(() => {
    const current = streamRef.current;
    if (!current || !flashAvailable) return;
    const videoTrack = current.getVideoTracks()[0];
    if (!videoTrack) return;

    videoTrack
      .applyConstraints({ advanced: [{ torch: flashEnabled } as MediaTrackConstraintSet] })
      .catch((err) => console.warn('Failed to apply torch constraint:', err));
  }, [flashEnabled, flashAvailable, stream]);

  // Cleanup on unmount: the stream, and any start still waiting on the browser.
  useEffect(() => {
    const video = videoRef.current;
    return () => {
      generationRef.current += 1;
      isInitializingRef.current = false;
      streamRef.current?.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
      const attached = video?.srcObject;
      if (attached instanceof MediaStream) attached.getTracks().forEach((track) => track.stop());
      if (video) video.srcObject = null;
    };
  }, [videoRef]);

  const selectCamera = useCallback(
    (deviceId: string) => {
      if (deviceId === selectedDeviceId) return;
      setSelectedDeviceId(deviceId);

      if (isCameraStorageAvailable()) {
        const selected = cameras.find((camera) => camera.deviceId === deviceId);
        if (selected) saveCameraPreference(selected.deviceId, selected.label);
      }

      // Restart on the new device
      stopCamera();
      void startCamera(deviceId);
    },
    [selectedDeviceId, cameras, stopCamera, startCamera],
  );

  return {
    cameras,
    selectedDeviceId,
    isInitializing,
    isVideoRunning,
    hasStream: stream !== null,
    error,
    errorKind,
    flashAvailable,
    startCamera: () => void startCamera(selectedDeviceId || undefined),
    stopCamera,
    selectCamera,
    retry: () => {
      setError(null);
      setErrorKind(null);
      void startCamera(selectedDeviceId || undefined);
    },
  };
}
