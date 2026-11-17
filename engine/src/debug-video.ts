/**
 * Dev-only video source for the scanner: a looping clip in place of the camera.
 *
 * The choice is explicit (`?debugVideo=4` on the scanner page) and the files
 * are never copied into this repo: they are streamed from a video server whose
 * origin is configurable through VITE_DEBUG_VIDEO_BASE_URL.
 *
 * Everything in this module is pure — the DOM side lives in useDebugVideo.ts,
 * and every caller gates on `import.meta.env.DEV` so the feature is dead code in
 * production builds.
 */

/**
 * Known clips. The first entry is what a bare `?debugVideo` picks. The three
 * `test-*` clips are handheld scanner footage (a card on a playmat, a binder
 * page, a tray); the gameplay clips are top-down footage of a game in
 * progress. None of them ships with this package.
 */
export const DEBUG_VIDEO_NAMES = [
  'test-playmat',
  'test-binder',
  'test-tray',
  'lorcana_gameplay_4',
  'lorcana_gameplay_6',
  'lorcana_gameplay_7',
  'lorcana_gameplay_8',
] as const;

/** `?debugVideo=playmat` is nicer to type than the file's `test-playmat`. */
export const DEBUG_VIDEO_ALIASES: Record<string, string> = {
  playmat: 'test-playmat',
  binder: 'test-binder',
  tray: 'test-tray',
};

export const DEBUG_VIDEO_NAME_PREFIX = 'lorcana_gameplay_';

/** Same-origin by default: the page's own server serves the clips. */
export const DEFAULT_DEBUG_VIDEO_BASE_URL = '/lorcana/videos';

/**
 * Same-origin escape hatch, proxied to the video server by the Vite dev server.
 *
 * When the base URL is another origin, the <video> load has to be CORS-clean
 * or every canvas the detector draws into gets tainted and getImageData() throws.
 * A static dev server may not send Access-Control-Allow-Origin for its files
 * by default — if the direct URL fails, set VITE_DEBUG_VIDEO_BASE_URL to this path
 * and the request becomes same-origin, with the Vite dev server doing the fetch.
 */
export const DEBUG_VIDEO_PROXY_PATH = '/__debug-video';

export interface DebugVideoSource {
  /** Bare file name without extension, e.g. `lorcana_gameplay_4`. */
  name: string;
  /** Fully qualified URL the <video> element loads. */
  url: string;
}

export type ScanVideoSourceKind = 'camera' | 'debug-video';

export interface ScanVideoSourceSelection {
  kind: ScanVideoSourceKind;
  /** Non-null only when kind === 'debug-video'. */
  video: DebugVideoSource | null;
}

/**
 * Turns whatever landed in `?debugVideo=` into a safe file name.
 *
 * - absent / rejected -> null
 * - `true` or empty string (bare `?debugVideo`) -> first known video
 * - `playmat` / `binder` / `tray` -> the matching `test-*` clip
 * - `4` / `"4"` -> `lorcana_gameplay_4`
 * - `lorcana_gameplay_7` / `lorcana_gameplay_7.mp4` -> `lorcana_gameplay_7`
 *
 * Anything containing a path separator, a dot or other punctuation is rejected
 * outright — the value is interpolated into a URL, so it never gets to walk out
 * of the videos directory.
 */
export function parseDebugVideoParam(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === false) return null;
  if (raw === true) return DEBUG_VIDEO_NAMES[0];

  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw < 0) return null;
    return `${DEBUG_VIDEO_NAME_PREFIX}${raw}`;
  }

  if (typeof raw !== 'string') return null;

  const trimmed = raw.trim();
  // `?debugVideo` with no value parses to '' (or 'true' through some routers).
  if (trimmed === '' || trimmed.toLowerCase() === 'true') return DEBUG_VIDEO_NAMES[0];
  if (trimmed.toLowerCase() === 'false') return null;

  const withoutExtension = trimmed.replace(/\.mp4$/i, '');
  const alias = DEBUG_VIDEO_ALIASES[withoutExtension.toLowerCase()];
  if (alias) return alias;
  if (/^\d+$/.test(withoutExtension)) {
    return `${DEBUG_VIDEO_NAME_PREFIX}${withoutExtension}`;
  }
  if (!/^[A-Za-z0-9_-]+$/.test(withoutExtension)) return null;
  return withoutExtension;
}

/** Trailing-slash-insensitive base URL, falling back to the same-origin default. */
export function resolveDebugVideoBaseUrl(configured?: unknown): string {
  if (typeof configured !== 'string') return DEFAULT_DEBUG_VIDEO_BASE_URL;
  const trimmed = configured.trim().replace(/\/+$/, '');
  return trimmed === '' ? DEFAULT_DEBUG_VIDEO_BASE_URL : trimmed;
}

export function buildDebugVideoUrl(name: string, baseUrl?: unknown): string {
  const base = resolveDebugVideoBaseUrl(baseUrl);
  const file = /\.mp4$/i.test(name) ? name : `${name}.mp4`;
  return `${base}/${file}`;
}

/**
 * The single source-selection decision the scanner makes: camera (real users)
 * or a looping debug video (dev + explicit `?debugVideo`). Outside dev the
 * parameter is ignored entirely, which is what keeps the feature inert in
 * production even if someone hits the URL.
 */
export function selectScanVideoSource(
  isDev: boolean,
  rawParam: unknown,
  baseUrl?: unknown,
): ScanVideoSourceSelection {
  if (!isDev) return { kind: 'camera', video: null };
  const name = parseDebugVideoParam(rawParam);
  if (!name) return { kind: 'camera', video: null };
  return { kind: 'debug-video', video: { name, url: buildDebugVideoUrl(name, baseUrl) } };
}

/** Camera access (and therefore the permission prompt) is skipped for debug video. */
export function shouldRequestCamera(selection: ScanVideoSourceSelection): boolean {
  return selection.kind === 'camera';
}

/** Message shown inline when the video server is not reachable. */
export function debugVideoErrorMessage(source: DebugVideoSource): string {
  const proxyHint = source.url.startsWith(DEBUG_VIDEO_PROXY_PATH)
    ? 'The request went through the Vite proxy, so the video server itself is down or has no such file.'
    : `If it IS running, this is almost certainly CORS: set VITE_DEBUG_VIDEO_BASE_URL=${DEBUG_VIDEO_PROXY_PATH} to fetch through the dev-server proxy instead.`;
  const slash = source.url.lastIndexOf('/');
  const base = slash > 0 ? source.url.slice(0, slash) : source.url;
  return (
    `Could not load ${source.name}.mp4 from ${source.url}. ` +
    `Start the video server at ${base}. ` +
    proxyHint
  );
}
