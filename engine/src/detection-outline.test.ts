import { describe, expect, test } from 'bun:test';
import { detectionOutline, fitDetectionOutline, transformOutline } from './detection-outline';
import type { Mask, OrientedBox } from './detection-types';

function maskFor(box: OrientedBox, width = 300, height = 300): Mask {
  const data = new Float32Array(width * height);
  const cos = Math.cos(box.angle), sin = Math.sin(box.angle);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dx = x - box.centerX, dy = y - box.centerY;
      if (Math.abs(dx * cos + dy * sin) <= box.width / 2 &&
          Math.abs(-dx * sin + dy * cos) <= box.height / 2) data[y * width + x] = 1;
    }
  }
  return { data, width, height };
}

describe('display rectangle', () => {
  for (const degrees of [0, 15, 45, 70, 90, -35, -80]) {
    test(`follows a ${degrees} degree card without the inflated screen-aligned box`, () => {
      const box = { centerX: 150, centerY: 150, width: 100, height: 140, angle: degrees * Math.PI / 180 };
      const fit = fitDetectionOutline(maskFor(box))!;
      expect(fit).toBeDefined();
      expect(Math.abs(fit.centerX - box.centerX)).toBeLessThan(4);
      expect(Math.abs(fit.centerY - box.centerY)).toBeLessThan(4);
      expect(Math.abs(fit.width - box.width)).toBeLessThan(10);
      expect(Math.abs(fit.height - box.height)).toBeLessThan(10);
      expect(Math.abs(Math.sin(fit.angle - box.angle))).toBeLessThan(0.06);
      expect(fit.width / fit.height).toBeGreaterThan(0.66);
      expect(fit.width / fit.height).toBeLessThan(0.78);
    });
  }

  test('disconnected mask noise does not enlarge the outline', () => {
    const mask = maskFor({ centerX: 150, centerY: 150, width: 100, height: 140, angle: 0.6 });
    const clean = fitDetectionOutline(mask);
    for (let y = 0; y < 20; y++) for (let x = 0; x < 20; x++) mask.data[y * mask.width + x] = 1;
    expect(fitDetectionOutline(mask)).toEqual(clean);
  });

  test('fits pose perspective corners as a rectangle, including 45-degree rotations', () => {
    const fit = fitDetectionOutline(undefined, [
      { x: 100, y: 20 }, { x: 170, y: 90 }, { x: 70, y: 190 }, { x: 0, y: 120 },
    ])!;
    expect(fit.width).toBeCloseTo(Math.sqrt(2) * 70);
    expect(fit.height).toBeCloseTo(Math.sqrt(2) * 100);
    expect(fit.angle).toBeCloseTo(Math.PI / 4);
    const perspective = fitDetectionOutline(undefined, [
      { x: 20, y: 10 }, { x: 80, y: 20 }, { x: 90, y: 150 }, { x: 0, y: 150 },
    ])!;
    expect(perspective.width).toBeCloseTo(90);
    expect(perspective.height).toBeCloseTo(140);
  });

  test('empty, tiny, invalid or line-shaped geometry falls back to the detection bbox', () => {
    expect(fitDetectionOutline()).toBeUndefined();
    expect(fitDetectionOutline({ data: new Float32Array(100), width: 10, height: 10 })).toBeUndefined();
    expect(fitDetectionOutline(maskFor({ centerX: 150, centerY: 150, width: 4, height: 4, angle: 0 }))).toBeUndefined();
    expect(fitDetectionOutline(undefined, [{ x: NaN, y: 0 }])).toBeUndefined();
    expect(fitDetectionOutline(undefined, [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 20, y: 0 }])).toBeUndefined();
    expect(detectionOutline({ bbox: { x: 10, y: 20, width: 70, height: 100 } })).toEqual({
      centerX: 45, centerY: 70, width: 70, height: 100, angle: 0,
    });
  });

  test('preserves geometry through padded crop, downscaled frame, ROI and cover offsets', () => {
    const crop = { centerX: 50, centerY: 80, width: 60, height: 84, angle: -0.6 };
    const frame = transformOutline(crop, 1, 0, 37); // crop clipped at the left edge
    const source = transformOutline(frame, 2, 320, 180); // detector downscale + ROI
    const display = transformOutline(source, 0.5, -100, -40); // object-fit: cover
    expect(display).toEqual({ centerX: 110, centerY: 167, width: 60, height: 84, angle: -0.6 });
    expect(detectionOutline({ bbox: { x: 0, y: 0, width: 1, height: 1 }, outline: source })).toBe(source);
  });
});
