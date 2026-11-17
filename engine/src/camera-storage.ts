/**
 * Camera preference persistence.
 *
 * localStorage key 'inkwell_camera_preference': {deviceId, label, lastUsed}.
 * Lookup falls back from deviceId to label because Safari rotates deviceIds
 * per session; a label match re-saves the fresh deviceId.
 */

export interface CameraDevice {
  deviceId: string;
  label: string;
  kind: MediaDeviceKind;
}

export interface CameraPreference {
  deviceId: string;
  label: string;
  lastUsed: number;
}

export const CAMERA_STORAGE_KEY = 'inkwell_camera_preference';

export function saveCameraPreference(deviceId: string, label: string): void {
  try {
    const preference: CameraPreference = { deviceId, label, lastUsed: Date.now() };
    localStorage.setItem(CAMERA_STORAGE_KEY, JSON.stringify(preference));
  } catch (error) {
    console.error('Error saving camera preference:', error);
  }
}

export function getCameraPreference(): CameraPreference | null {
  try {
    const stored = localStorage.getItem(CAMERA_STORAGE_KEY);
    if (!stored) return null;

    const preference = JSON.parse(stored) as CameraPreference;
    if (
      preference &&
      typeof preference.deviceId === 'string' &&
      typeof preference.label === 'string' &&
      typeof preference.lastUsed === 'number'
    ) {
      return preference;
    }
    return null;
  } catch (error) {
    console.error('Error reading camera preference:', error);
    return null;
  }
}

export function clearCameraPreference(): void {
  try {
    localStorage.removeItem(CAMERA_STORAGE_KEY);
  } catch (error) {
    console.error('Error clearing camera preference:', error);
  }
}

/**
 * Find a camera matching the saved preference:
 * 1. by deviceId (most reliable);
 * 2. by label (fallback — re-saves the new deviceId);
 * 3. null when neither matches.
 */
export function findCameraByPreference(
  cameras: CameraDevice[],
  preference: CameraPreference,
): CameraDevice | null {
  if (!cameras || cameras.length === 0 || !preference) return null;

  const deviceIdMatch = cameras.find((camera) => camera.deviceId === preference.deviceId);
  if (deviceIdMatch) return deviceIdMatch;

  const labelMatch = cameras.find((camera) => camera.label === preference.label);
  if (labelMatch) {
    saveCameraPreference(labelMatch.deviceId, labelMatch.label);
    return labelMatch;
  }

  return null;
}

export function isCameraStorageAvailable(): boolean {
  try {
    const test = '__camera_storage_test__';
    localStorage.setItem(test, test);
    localStorage.removeItem(test);
    return true;
  } catch {
    return false;
  }
}
