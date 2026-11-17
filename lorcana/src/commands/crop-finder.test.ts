import { describe, expect, test } from 'bun:test';
import { compareCardImageFilenames, scaleCropValues } from './crop-finder';

describe('compareCardImageFilenames', () => {
  test('sorts by set then number, numerically', () => {
    const files = ['2-10.webp', '1-2.webp', '2-9.webp', '10-1.webp', '1-10.webp'];
    expect([...files].sort(compareCardImageFilenames))
      .toEqual(['1-2.webp', '1-10.webp', '2-9.webp', '2-10.webp', '10-1.webp']);
  });
});

describe('scaleCropValues', () => {
  test('identity at reference dimensions', () => {
    expect(scaleCropValues({ top: 10, bottom: 20, left: 30, right: 40 }, 1101, 1536, 1101, 1536))
      .toEqual({ top: 10, bottom: 20, left: 30, right: 40 });
  });

  test('scales and rounds independently per axis', () => {
    expect(scaleCropValues({ top: 100, bottom: 100, left: 100, right: 100 }, 1000, 2000, 500, 500))
      .toEqual({ left: 50, right: 50, top: 25, bottom: 25 });
  });
});
