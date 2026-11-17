/**
 * Where Chromium is, and the flags that get WebGL running headless.
 *
 * Resolution order: $CHROMIUM_PATH, the browser playwright-core installed
 * (`bunx playwright-core install chromium`), then the usual system paths.
 * Returning `undefined` is fine -- playwright then falls back to its own
 * lookup and produces a much better error message than we could.
 */
import { chromium } from 'playwright-core';
import { existsSync } from 'node:fs';

const SYSTEM_PATHS: Record<string, string[]> = {
  darwin: [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ],
  linux: [
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/root/.cache/ms-playwright/chromium/chrome-linux/chrome',
  ],
  win32: ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'],
};

export function chromiumPath(): string | undefined {
  const env = process.env.CHROMIUM_PATH;
  if (env && existsSync(env)) return env;
  try {
    const p = chromium.executablePath();
    if (p && existsSync(p)) return p;
  } catch {
    /* playwright-core has no browser registered: fall through */
  }
  for (const p of SYSTEM_PATHS[process.platform] ?? []) if (existsSync(p)) return p;
  return undefined;
}

/**
 * `SOFTWARE_GL=1` forces SwiftShader, which renders identical pixels at roughly
 * a tenth of the speed -- the escape hatch for a headless box with no usable GPU.
 */
export function chromiumArgs(): string[] {
  const base = [
    '--no-sandbox', '--disable-dev-shm-usage', '--hide-scrollbars',
    '--enable-webgl', '--ignore-gpu-blocklist', '--enable-unsafe-swiftshader',
  ];
  if (process.env.SOFTWARE_GL === '1') {
    return [...base, '--use-gl=swiftshader', '--use-angle=swiftshader'];
  }
  if (process.platform === 'darwin') {
    return [...base, '--enable-gpu', '--use-gl=angle', '--use-angle=metal'];
  }
  // Linux/containers: ANGLE over GL through EGL. Plain `--use-angle=gl` wants
  // an X display, so on a headless server it silently fell back to SwiftShader
  // even with a datacenter NVIDIA GPU present (measured 2026-10-05); gl-egl reaches the NVIDIA
  // driver without one. Still falls back to SwiftShader on its own.
  return [...base, '--enable-gpu', '--use-gl=angle', '--use-angle=gl-egl'];
}
