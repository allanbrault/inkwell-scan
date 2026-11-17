/**
 * Scan settings persistence — the localStorage keys are a contract with
 * installs that already stored them, so they never change.
 */

import { DEFAULT_SCANNER_PROFILE_ID } from './scanner-profiles';
import {
  DEFAULT_RECOGNIZER_ENGINE,
  isRecognizerEngine,
  type RecognizerEngine,
} from './recognizer-engine';
import {
  DEFAULT_SCAN_PERFORMANCE_MODE,
  resolveScanPerformance,
  type ScanPerformanceMode,
} from './scan-performance';
import {
  CARD_LANGUAGES,
  DEFAULT_CARD_LANGUAGE,
  isCardLanguage,
  type CardLanguage,
} from '@inkwell/card-data/languages';

export type DetectionMode = 'automatic' | 'fixed';

/**
 * The languages Lorcana is printed in. This is NOT a second list: it is
 * `CARD_LANGUAGES` from @inkwell/card-data, the single vocabulary the
 * collection's per-language quantities are keyed by. The alias is kept because
 * the scanner surfaces (and their tests) have always called it SCAN_LANGUAGES,
 * and because a scan language and a collection language must never be able to
 * drift apart.
 */
export const SCAN_LANGUAGES = CARD_LANGUAGES;
export type ScanLanguage = CardLanguage;

export function isScanLanguage(value: unknown): value is ScanLanguage {
  return isCardLanguage(value);
}

export const SOUND_ENABLED_KEY = 'inkwell_scan_sound_enabled';
export const FLASH_ENABLED_KEY = 'inkwell_scan_flash_enabled';
export const DETECTION_MODE_KEY = 'inkwell_scan_detection_mode';
/**
 * "Use button to scan": recognition keeps running continuously, but a match is
 * only committed to the session when the shutter is pressed. Off by default so
 * the historical auto-register behavior is what an untouched install gets.
 */
export const BUTTON_TO_SCAN_KEY = 'inkwell_scan_button_to_scan';
/**
 * The app language: which translation to render everywhere, and the language
 * the SCANNER files a card under until it reads the printed one (card
 * language detection is always on; the former opt-in key
 * `inkwell_scan_detect_card_language` is retired and simply ignored).
 */
export const PREFERRED_LANGUAGE_KEY = 'preferred_language';
export const WEBGPU_WARNING_DISMISSED_KEY = 'inkwell_scan_webgpu_warning_dismissed';
export const DESKTOP_INFO_DISMISSED_KEY = 'inkwell_scan_desktop_info_dismissed';
/**
 * The scanner profile id (scanner-profiles.ts). Stored raw and
 * unvalidated: resolution against the registry happens where `isAdmin` is
 * known, so an experimental id never survives into an ordinary session.
 * Loading never writes — an untouched install must not gain this key.
 */
export const SCANNER_PROFILE_KEY = 'inkwell_scan_profile';
/**
 * A ROOM's scanner profile — its own key, because a profile that
 * suits a phone held over one card is not necessarily the one that suits a
 * top-down capture of a whole play area, and switching one surface must not
 * move the other. Both default to the registry default today. Same contract as
 * the key above: raw, unvalidated, and never written on load.
 */
export const ROOM_SCANNER_PROFILE_KEY = 'inkwell_room_scan_profile';
/**
 * A privileged user's choice of recognizer (recognizer-engine.ts): the
 * perceptual hash or the learned model. One key per surface, for the reason
 * the profile keys are split. Read for privileged users only
 * (resolveRecognizer); unset means the default,
 * the learned model. Never written on load.
 */
export const SCAN_RECOGNIZER_KEY = 'inkwell_scan_recognizer';
export const ROOM_RECOGNIZER_KEY = 'inkwell_room_recognizer';
/**
 * How wide a room's capture preview is drawn. Display only: the
 * detector and recognizer always read the full-resolution frame. 'auto' (the
 * largest 16:9 box that fits the tab without scrolling) is the default, never
 * written on load. The key moved to v2 with 'auto', so a size picked under the
 * old stacked layout does not outlive it.
 */
export const ROOM_PREVIEW_SIZE_KEY = 'inkwell_room_preview_size_v2';
export const ROOM_PREVIEW_SIZES = ['auto', 'small', 'medium', 'large', 'full'] as const;
export type RoomPreviewSize = (typeof ROOM_PREVIEW_SIZES)[number];
/**
 * How hard the scanner is allowed to work (scan-performance.ts). Same contract
 * as the profile keys: never written on load, so an untouched install keeps
 * running 'fast', which is what it always ran.
 */
export const SCAN_PERFORMANCE_KEY = 'inkwell_scan_performance';
/**
 * The language a collection's add button and its importers file new
 * copies under ("Cards are added as ..."). Deliberately SEPARATE from
 * `preferred_language`: that one says which translation to render, this one
 * says what is physically in the box, and a French speaker collecting English
 * cards needs those to disagree. The scanner does NOT read it: a scan is filed
 * under the language printed on the card, or the app language when that
 * cannot be read.
 *
 * It is initialized ONCE from the display preference (fallback 'en') the first
 * time it is read, and is independent from then on — changing the display
 * language later never moves it. That one-off write is the only time loading
 * writes; every other setting here leaves an untouched install untouched.
 */
export const ENTRY_LANGUAGE_KEY = 'inkwell_collection_entry_language';
export const LANGUAGE_CHANGED_EVENT = 'languageChanged';
/**
 * A room's "Assign on point" tuning (pointing/): hand model (privileged
 * users only), picking logic, hold time and the clear gesture, as one JSON value. Not the destination —
 * that starts Off every session, like automatic assignment.
 */
// v2: the first version wrote its defaults on mount, which froze the old
// 'tip' default in every browser that opened the panel. Written only on a
// user change now, so a default can still move.
export const ROOM_POINTER_SETTINGS_KEY = 'inkwell_room_pointer_v2';

const safeGet = (key: string): string | null => {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};

const safeSet = (key: string, value: string): void => {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(key, value);
  } catch {
    // storage unavailable — settings simply do not persist
  }
};

export function loadSoundEnabled(): boolean {
  const raw = safeGet(SOUND_ENABLED_KEY);
  // Default true when unset
  return raw === null ? true : raw === 'true';
}

export function saveSoundEnabled(enabled: boolean): void {
  safeSet(SOUND_ENABLED_KEY, String(enabled));
}

export function loadFlashEnabled(): boolean {
  return safeGet(FLASH_ENABLED_KEY) === 'true';
}

export function saveFlashEnabled(enabled: boolean): void {
  safeSet(FLASH_ENABLED_KEY, String(enabled));
}

export function loadDetectionMode(): DetectionMode {
  const raw = safeGet(DETECTION_MODE_KEY);
  return raw === 'fixed' ? 'fixed' : 'automatic';
}

export function saveDetectionMode(mode: DetectionMode): void {
  safeSet(DETECTION_MODE_KEY, mode);
}

export function loadButtonToScan(): boolean {
  return safeGet(BUTTON_TO_SCAN_KEY) === 'true';
}

export function saveButtonToScan(enabled: boolean): void {
  safeSet(BUTTON_TO_SCAN_KEY, String(enabled));
}

export function loadPreferredLanguage(): ScanLanguage {
  const raw = safeGet(PREFERRED_LANGUAGE_KEY);
  return isScanLanguage(raw) ? raw : DEFAULT_CARD_LANGUAGE;
}

/**
 * Persist and broadcast the language so other pages stay in sync
 * (CustomEvent 'languageChanged' {detail:{language}} — legacy contract).
 */
export function savePreferredLanguage(language: ScanLanguage): void {
  safeSet(PREFERRED_LANGUAGE_KEY, language);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(LANGUAGE_CHANGED_EVENT, { detail: { language } }));
  }
}

/**
 * The default entry language. On the first read it is seeded from
 * `preferred_language` (fallback 'en') and that seed IS persisted, so the two
 * settings part ways from then on rather than silently tracking each other.
 * Junk in the key is replaced by the same seeding path.
 */
export function loadEntryLanguage(): ScanLanguage {
  const raw = safeGet(ENTRY_LANGUAGE_KEY);
  if (isScanLanguage(raw)) return raw;

  const seed = loadPreferredLanguage();
  safeSet(ENTRY_LANGUAGE_KEY, seed);
  return seed;
}

export function saveEntryLanguage(language: ScanLanguage): void {
  safeSet(ENTRY_LANGUAGE_KEY, language);
}

/** Raw stored id, or the default id when unset. Never validated here, never writes. */
export function loadScannerProfileId(): string {
  const raw = safeGet(SCANNER_PROFILE_KEY);
  return raw === null || raw === '' ? DEFAULT_SCANNER_PROFILE_ID : raw;
}

export function saveScannerProfileId(id: string): void {
  safeSet(SCANNER_PROFILE_KEY, id);
}

/** Raw stored id, or the default id when unset. Never validated, never writes. */
export function loadRoomScannerProfileId(): string {
  const raw = safeGet(ROOM_SCANNER_PROFILE_KEY);
  return raw === null || raw === '' ? DEFAULT_SCANNER_PROFILE_ID : raw;
}

export function saveRoomScannerProfileId(id: string): void {
  safeSet(ROOM_SCANNER_PROFILE_KEY, id);
}

export function loadRoomPreviewSize(): RoomPreviewSize {
  const raw = safeGet(ROOM_PREVIEW_SIZE_KEY);
  return (ROOM_PREVIEW_SIZES as readonly string[]).includes(raw ?? '') ? (raw as RoomPreviewSize) : 'auto';
}

export function saveRoomPreviewSize(size: RoomPreviewSize): void {
  safeSet(ROOM_PREVIEW_SIZE_KEY, size);
}

/** The stored engine, narrowed; unset or junk is the default (the learned model). Never writes. */
export function loadRecognizerEngine(surface: 'scan' | 'room'): RecognizerEngine {
  const raw = safeGet(surface === 'scan' ? SCAN_RECOGNIZER_KEY : ROOM_RECOGNIZER_KEY);
  return isRecognizerEngine(raw) ? raw : DEFAULT_RECOGNIZER_ENGINE;
}

export function saveRecognizerEngine(surface: 'scan' | 'room', engine: RecognizerEngine): void {
  safeSet(surface === 'scan' ? SCAN_RECOGNIZER_KEY : ROOM_RECOGNIZER_KEY, engine);
}

/** The stored mode, narrowed through the registry. Unset or junk is the default. */
export function loadScanPerformanceMode(): ScanPerformanceMode {
  const raw = safeGet(SCAN_PERFORMANCE_KEY);
  return raw === null ? DEFAULT_SCAN_PERFORMANCE_MODE : resolveScanPerformance(raw).id;
}

export function saveScanPerformanceMode(mode: ScanPerformanceMode): void {
  safeSet(SCAN_PERFORMANCE_KEY, mode);
}

export function loadDismissed(key: string): boolean {
  return safeGet(key) === 'true';
}

export function saveDismissed(key: string): void {
  safeSet(key, 'true');
}

export interface RoomPointerSettings {
  model: string;
  logic: string;
  holdMs: number;
  clearGesture: string;
  /**
   * What assigns the pointed card: `hold` (pointing still for holdMs) or
   * `streamdeck` (a Stream Deck "Assign pointed card" key, pressed while
   * pointing). Missing = `hold`.
   */
  trigger?: string;
}

/** Raw stored fields; the caller narrows model/logic through their registries. */
export function loadRoomPointerSettings(): Partial<RoomPointerSettings> {
  const raw = safeGet(ROOM_POINTER_SETTINGS_KEY);
  if (!raw) return {};
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    return {
      model: typeof value.model === 'string' ? value.model : undefined,
      logic: typeof value.logic === 'string' ? value.logic : undefined,
      holdMs: typeof value.holdMs === 'number' && Number.isFinite(value.holdMs) ? value.holdMs : undefined,
      clearGesture: typeof value.clearGesture === 'string' ? value.clearGesture : undefined,
      trigger: typeof value.trigger === 'string' ? value.trigger : undefined,
    };
  } catch {
    return {};
  }
}

export function saveRoomPointerSettings(settings: RoomPointerSettings): void {
  safeSet(ROOM_POINTER_SETTINGS_KEY, JSON.stringify(settings));
}
