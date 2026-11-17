import { describe, expect, test } from 'bun:test';
import {
  DEBUG_VIDEO_NAMES,
  DEBUG_VIDEO_PROXY_PATH,
  DEFAULT_DEBUG_VIDEO_BASE_URL,
  buildDebugVideoUrl,
  debugVideoErrorMessage,
  parseDebugVideoParam,
  resolveDebugVideoBaseUrl,
  selectScanVideoSource,
  shouldRequestCamera,
} from './debug-video';

describe('parseDebugVideoParam', () => {
  test('absent / falsy values disable the mode', () => {
    expect(parseDebugVideoParam(undefined)).toBeNull();
    expect(parseDebugVideoParam(null)).toBeNull();
    expect(parseDebugVideoParam(false)).toBeNull();
    expect(parseDebugVideoParam('false')).toBeNull();
  });

  test('bare ?debugVideo falls back to the first known video', () => {
    expect(parseDebugVideoParam(true)).toBe(DEBUG_VIDEO_NAMES[0]);
    expect(parseDebugVideoParam('')).toBe(DEBUG_VIDEO_NAMES[0]);
    expect(parseDebugVideoParam('   ')).toBe(DEBUG_VIDEO_NAMES[0]);
    expect(parseDebugVideoParam('true')).toBe(DEBUG_VIDEO_NAMES[0]);
  });

  test('a bare number is expanded to the legacy file name', () => {
    expect(parseDebugVideoParam('4')).toBe('lorcana_gameplay_4');
    expect(parseDebugVideoParam(7)).toBe('lorcana_gameplay_7');
    expect(parseDebugVideoParam(' 8 ')).toBe('lorcana_gameplay_8');
  });

  test('full names pass through, with or without extension', () => {
    expect(parseDebugVideoParam('lorcana_gameplay_6')).toBe('lorcana_gameplay_6');
    expect(parseDebugVideoParam('lorcana_gameplay_6.mp4')).toBe('lorcana_gameplay_6');
    expect(parseDebugVideoParam('lorcana_gameplay3-4x')).toBe('lorcana_gameplay3-4x');
  });

  test('bare flag picks the playmat clip and short aliases map to the test clips', () => {
    expect(DEBUG_VIDEO_NAMES[0]).toBe('test-playmat');
    expect(parseDebugVideoParam('playmat')).toBe('test-playmat');
    expect(parseDebugVideoParam('Binder')).toBe('test-binder');
    expect(parseDebugVideoParam('tray.mp4')).toBe('test-tray');
    expect(parseDebugVideoParam('test-binder')).toBe('test-binder');
  });

  test('anything that could escape the videos directory is rejected', () => {
    expect(parseDebugVideoParam('../../etc/passwd')).toBeNull();
    expect(parseDebugVideoParam('a/b')).toBeNull();
    expect(parseDebugVideoParam('foo.bar')).toBeNull();
    expect(parseDebugVideoParam('http://evil.test/x.mp4')).toBeNull();
    expect(parseDebugVideoParam(-1)).toBeNull();
    expect(parseDebugVideoParam(1.5)).toBeNull();
    expect(parseDebugVideoParam({})).toBeNull();
  });
});

describe('resolveDebugVideoBaseUrl', () => {
  test('defaults to the same-origin video path', () => {
    expect(resolveDebugVideoBaseUrl(undefined)).toBe(DEFAULT_DEBUG_VIDEO_BASE_URL);
    expect(resolveDebugVideoBaseUrl('')).toBe(DEFAULT_DEBUG_VIDEO_BASE_URL);
    expect(resolveDebugVideoBaseUrl('   ')).toBe(DEFAULT_DEBUG_VIDEO_BASE_URL);
    expect(resolveDebugVideoBaseUrl(42)).toBe(DEFAULT_DEBUG_VIDEO_BASE_URL);
  });

  test('trailing slashes are stripped so URL joins stay single-slashed', () => {
    expect(resolveDebugVideoBaseUrl('http://host:9/videos/')).toBe('http://host:9/videos');
    expect(resolveDebugVideoBaseUrl('http://host:9/videos///')).toBe('http://host:9/videos');
  });
});

describe('buildDebugVideoUrl', () => {
  test('appends the extension against the resolved base', () => {
    expect(buildDebugVideoUrl('lorcana_gameplay_4')).toBe(
      `${DEFAULT_DEBUG_VIDEO_BASE_URL}/lorcana_gameplay_4.mp4`,
    );
    expect(buildDebugVideoUrl('lorcana_gameplay_4.mp4', 'http://x.test/v/')).toBe(
      'http://x.test/v/lorcana_gameplay_4.mp4',
    );
  });
});

describe('selectScanVideoSource', () => {
  test('production ignores the parameter entirely', () => {
    const selection = selectScanVideoSource(false, '4');
    expect(selection).toEqual({ kind: 'camera', video: null });
    expect(shouldRequestCamera(selection)).toBe(true);
  });

  test('dev without the parameter still uses the camera', () => {
    const selection = selectScanVideoSource(true, undefined);
    expect(selection.kind).toBe('camera');
    expect(shouldRequestCamera(selection)).toBe(true);
  });

  test('dev with the parameter swaps in the debug video and skips the camera', () => {
    const selection = selectScanVideoSource(true, '4', 'http://videos.test/lorcana/videos');
    expect(selection.kind).toBe('debug-video');
    expect(selection.video).toEqual({
      name: 'lorcana_gameplay_4',
      url: 'http://videos.test/lorcana/videos/lorcana_gameplay_4.mp4',
    });
    expect(shouldRequestCamera(selection)).toBe(false);
  });

  test('dev with a rejected parameter falls back to the camera', () => {
    expect(selectScanVideoSource(true, '../secret').kind).toBe('camera');
  });
});

describe('debugVideoErrorMessage', () => {
  test('direct cross-origin failure points at the CORS proxy', () => {
    const message = debugVideoErrorMessage({
      name: 'lorcana_gameplay_4',
      url: 'http://localhost:8080/videos/lorcana_gameplay_4.mp4',
    });
    expect(message).toContain('lorcana_gameplay_4.mp4');
    expect(message).toContain('Start the video server at http://localhost:8080/videos.');
    expect(message).toContain(`VITE_DEBUG_VIDEO_BASE_URL=${DEBUG_VIDEO_PROXY_PATH}`);
  });

  test('a failure behind the proxy does not re-suggest the proxy', () => {
    const message = debugVideoErrorMessage({
      name: 'lorcana_gameplay_4',
      url: `${DEBUG_VIDEO_PROXY_PATH}/lorcana_gameplay_4.mp4`,
    });
    expect(message).toContain('Vite proxy');
    expect(message).not.toContain('VITE_DEBUG_VIDEO_BASE_URL=');
  });
});

describe('proxy base url', () => {
  test('the same-origin proxy path builds relative URLs', () => {
    expect(buildDebugVideoUrl('lorcana_gameplay_8', DEBUG_VIDEO_PROXY_PATH)).toBe(
      '/__debug-video/lorcana_gameplay_8.mp4',
    );
    expect(selectScanVideoSource(true, 6, DEBUG_VIDEO_PROXY_PATH).video?.url).toBe(
      '/__debug-video/lorcana_gameplay_6.mp4',
    );
  });
});
