import { afterAll, afterEach, describe, expect, test } from 'bun:test';

const store = new Map<string, string>();
// @ts-expect-error minimal stub
globalThis.localStorage = {
  getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
  setItem: (k: string, v: string) => void store.set(k, String(v)),
  removeItem: (k: string) => void store.delete(k),
};

let lastEvent: { type: string; detail?: unknown } | null = null;
(globalThis as Record<string, unknown>).window = {
  dispatchEvent: (event: Event) => {
    lastEvent = { type: event.type, detail: (event as CustomEvent).detail };
    return true;
  },
};

import {
  BUTTON_TO_SCAN_KEY,
  DETECTION_MODE_KEY,
  ENTRY_LANGUAGE_KEY,
  FLASH_ENABLED_KEY,
  PREFERRED_LANGUAGE_KEY,
  ROOM_SCANNER_PROFILE_KEY,
  SCANNER_PROFILE_KEY,
  SCAN_LANGUAGES,
  SOUND_ENABLED_KEY,
  isScanLanguage,
  loadButtonToScan,
  loadDetectionMode,
  loadEntryLanguage,
  loadFlashEnabled,
  loadPreferredLanguage,
  loadRoomScannerProfileId,
  loadScannerProfileId,
  loadSoundEnabled,
  saveButtonToScan,
  saveDetectionMode,
  saveEntryLanguage,
  saveFlashEnabled,
  savePreferredLanguage,
  saveRoomScannerProfileId,
  saveScannerProfileId,
  saveSoundEnabled,
} from './scan-settings';
import {
  DEFAULT_SCANNER_PROFILE,
  DEFAULT_SCANNER_PROFILE_ID,
  ROOM_MANAGER_PROFILE_ID,
  resolveScannerProfile,
} from './scanner-profiles';

afterEach(() => {
  store.clear();
  lastEvent = null;
});

describe('scan settings persistence (stored keys)', () => {
  test('sound defaults to true when unset, round-trips', () => {
    expect(loadSoundEnabled()).toBe(true);
    saveSoundEnabled(false);
    expect(store.get(SOUND_ENABLED_KEY)).toBe('false');
    expect(loadSoundEnabled()).toBe(false);
  });

  test('flash defaults to false, round-trips', () => {
    expect(loadFlashEnabled()).toBe(false);
    saveFlashEnabled(true);
    expect(store.get(FLASH_ENABLED_KEY)).toBe('true');
    expect(loadFlashEnabled()).toBe(true);
  });

  test('detection mode defaults to automatic, only accepts fixed/automatic', () => {
    expect(loadDetectionMode()).toBe('automatic');
    saveDetectionMode('fixed');
    expect(store.get(DETECTION_MODE_KEY)).toBe('fixed');
    expect(loadDetectionMode()).toBe('fixed');
    store.set(DETECTION_MODE_KEY, 'garbage');
    expect(loadDetectionMode()).toBe('automatic');
  });

  test('button-to-scan defaults to false (auto-register), round-trips', () => {
    expect(loadButtonToScan()).toBe(false);
    saveButtonToScan(true);
    expect(store.get(BUTTON_TO_SCAN_KEY)).toBe('true');
    expect(loadButtonToScan()).toBe(true);
    saveButtonToScan(false);
    expect(loadButtonToScan()).toBe(false);
  });

  test('language defaults to en, validates values, broadcasts languageChanged', () => {
    expect(loadPreferredLanguage()).toBe('en');
    savePreferredLanguage('fr');
    expect(store.get(PREFERRED_LANGUAGE_KEY)).toBe('fr');
    expect(loadPreferredLanguage()).toBe('fr');
    expect(lastEvent).toEqual({ type: 'languageChanged', detail: { language: 'fr' } });
    store.set(PREFERRED_LANGUAGE_KEY, 'xx');
    expect(loadPreferredLanguage()).toBe('en');
  });

  test('all six printed languages round-trip', () => {
    expect(SCAN_LANGUAGES).toEqual(['en', 'fr', 'de', 'it', 'ja', 'zh']);
    for (const language of SCAN_LANGUAGES) {
      savePreferredLanguage(language);
      expect(loadPreferredLanguage()).toBe(language);
    }
  });

  test('isScanLanguage guards junk, null and non-strings', () => {
    expect(isScanLanguage('ja')).toBe(true);
    expect(isScanLanguage('zh')).toBe(true);
    expect(isScanLanguage('zhs')).toBe(false);
    expect(isScanLanguage('EN')).toBe(false);
    expect(isScanLanguage(undefined)).toBe(false);
    expect(isScanLanguage(null)).toBe(false);
    expect(isScanLanguage(3)).toBe(false);
  });
});

describe('scanner profile persistence', () => {
  test('key is under the inkwell_scan_ prefix', () => {
    expect(SCANNER_PROFILE_KEY).toBe('inkwell_scan_profile');
  });

  test('unset loads the default id and leaves the store empty (no write on load)', () => {
    expect(loadScannerProfileId()).toBe(DEFAULT_SCANNER_PROFILE_ID);
    expect(store.size).toBe(0);
    expect(store.has(SCANNER_PROFILE_KEY)).toBe(false);
  });

  test('save/load round-trip', () => {
    saveScannerProfileId('seg-rooms-640');
    expect(store.get(SCANNER_PROFILE_KEY)).toBe('seg-rooms-640');
    expect(loadScannerProfileId()).toBe('seg-rooms-640');
    saveScannerProfileId(DEFAULT_SCANNER_PROFILE_ID);
    expect(loadScannerProfileId()).toBe(DEFAULT_SCANNER_PROFILE_ID);
  });

  test('load is raw: garbage comes back as stored and resolves to the default through the registry', () => {
    store.set(SCANNER_PROFILE_KEY, 'garbage');
    expect(loadScannerProfileId()).toBe('garbage');
    expect(resolveScannerProfile(loadScannerProfileId(), { allowExperimental: false })).toBe(
      DEFAULT_SCANNER_PROFILE,
    );
    expect(resolveScannerProfile(loadScannerProfileId(), { allowExperimental: true })).toBe(
      DEFAULT_SCANNER_PROFILE,
    );
  });

  test('an experimental id left behind resolves to the default for an ordinary user', () => {
    store.set(SCANNER_PROFILE_KEY, 'seg-rooms-640');
    expect(resolveScannerProfile(loadScannerProfileId(), { allowExperimental: false })).toBe(
      DEFAULT_SCANNER_PROFILE,
    );
    expect(resolveScannerProfile(loadScannerProfileId(), { allowExperimental: true }).id).toBe(
      'seg-rooms-640',
    );
  });

  test('an empty stored value is treated as unset', () => {
    store.set(SCANNER_PROFILE_KEY, '');
    expect(loadScannerProfileId()).toBe(DEFAULT_SCANNER_PROFILE_ID);
  });
});

describe('room scanner profile persistence', () => {
  test('its own key, defaulting to the registry default and never written on load', () => {
    expect(ROOM_SCANNER_PROFILE_KEY).toBe('inkwell_room_scan_profile');
    expect(ROOM_SCANNER_PROFILE_KEY).not.toBe(SCANNER_PROFILE_KEY);
    // Separate keys, same default: a room and a phone start on the same model
    // and only diverge once a user picks one of them apart.
    expect(loadRoomScannerProfileId()).toBe(DEFAULT_SCANNER_PROFILE_ID);
    expect(loadRoomScannerProfileId()).toBe(loadScannerProfileId());
    expect(ROOM_MANAGER_PROFILE_ID).toBe('room-manager');
    expect(store.size).toBe(0);
  });

  test('save/load round-trip, and the two keys do not read each other', () => {
    saveRoomScannerProfileId('room-manager');
    expect(store.get(ROOM_SCANNER_PROFILE_KEY)).toBe('room-manager');
    expect(loadRoomScannerProfileId()).toBe('room-manager');
    // The scanner key is untouched by the room one, and vice versa.
    expect(loadScannerProfileId()).toBe(DEFAULT_SCANNER_PROFILE_ID);
    saveScannerProfileId('set-e-seg-640');
    expect(loadRoomScannerProfileId()).toBe('room-manager');
  });

  test('load is raw: garbage resolves to the default through the registry', () => {
    store.set(ROOM_SCANNER_PROFILE_KEY, 'garbage');
    expect(loadRoomScannerProfileId()).toBe('garbage');
    expect(resolveScannerProfile(loadRoomScannerProfileId(), { allowExperimental: true })).toBe(
      DEFAULT_SCANNER_PROFILE,
    );
  });
});

describe('default entry language (inkwell_collection_entry_language)', () => {
  test('its own key, separate from the display preference', () => {
    expect(ENTRY_LANGUAGE_KEY).toBe('inkwell_collection_entry_language');
  });

  test('first read seeds from preferred_language and PERSISTS the seed', () => {
    store.set(PREFERRED_LANGUAGE_KEY, 'fr');
    expect(loadEntryLanguage()).toBe('fr');
    expect(store.get(ENTRY_LANGUAGE_KEY)).toBe('fr');
  });

  test('with no display preference at all the seed is en', () => {
    expect(loadEntryLanguage()).toBe('en');
    expect(store.get(ENTRY_LANGUAGE_KEY)).toBe('en');
  });

  test('once seeded it is INDEPENDENT — moving the display language leaves it', () => {
    store.set(PREFERRED_LANGUAGE_KEY, 'de');
    expect(loadEntryLanguage()).toBe('de');
    savePreferredLanguage('ja');
    expect(loadEntryLanguage()).toBe('de');
    expect(loadPreferredLanguage()).toBe('ja');
  });

  test('saving does not touch the display preference', () => {
    saveEntryLanguage('it');
    expect(loadEntryLanguage()).toBe('it');
    expect(store.has(PREFERRED_LANGUAGE_KEY)).toBe(false);
  });

  test('junk in the key re-seeds rather than leaking through', () => {
    store.set(ENTRY_LANGUAGE_KEY, 'zhs');
    store.set(PREFERRED_LANGUAGE_KEY, 'zh');
    expect(loadEntryLanguage()).toBe('zh');
    expect(store.get(ENTRY_LANGUAGE_KEY)).toBe('zh');
  });

  test('every language round-trips', () => {
    for (const language of SCAN_LANGUAGES) {
      saveEntryLanguage(language);
      expect(loadEntryLanguage()).toBe(language);
    }
  });
});

// The shims are global and bun runs every test file in one process: leave
// them in place and a later file sees a browser that is not there (OpenCV.js
// then reaches for `document` at import).
afterAll(() => {
  delete (globalThis as Record<string, unknown>).window;
  delete (globalThis as Record<string, unknown>).localStorage;
});
