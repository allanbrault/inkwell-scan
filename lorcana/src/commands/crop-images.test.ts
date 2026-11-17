import { describe, expect, test } from 'bun:test';
import { scaleCropToImage } from './crop-images';

const STD_REF = { width: 1101, height: 1536 };
const LOC_REF = { width: 1536, height: 1101 };

describe('scaleCropToImage', () => {
  test('identity when source matches reference dimensions', () => {
    expect(scaleCropToImage({ left: 50, top: 60, width: 1001, height: 756 }, STD_REF, { width: 1101, height: 1536 }))
      .toEqual({ cropLeft: 50, cropTop: 60, cropWidth: 1001, cropHeight: 756 });
  });

  test('scales and rounds for smaller source images', () => {
    // Half-size source
    expect(scaleCropToImage({ left: 50, top: 60, width: 1000, height: 756 }, STD_REF, { width: 550, height: 768 }))
      .toEqual({
        cropLeft: Math.round(50 * 550 / 1101),
        cropTop: Math.round(60 * 768 / 1536),
        cropWidth: Math.round(1000 * 550 / 1101),
        cropHeight: Math.round(756 * 768 / 1536),
      });
  });

  test('supports the rotated location reference', () => {
    expect(scaleCropToImage({ left: 50, top: 50, width: 1436, height: 500 }, LOC_REF, { width: 1536, height: 1101 }))
      .toEqual({ cropLeft: 50, cropTop: 50, cropWidth: 1436, cropHeight: 500 });
  });

  test('throws when the scaled crop exceeds the image bounds', () => {
    expect(() => scaleCropToImage({ left: 200, top: 0, width: 1000, height: 1536 }, STD_REF, { width: 1101, height: 1536 }))
      .toThrow('Crop area exceeds image bounds: 1101x1536');
  });

  test('rounding never pushes a full-frame crop out of bounds at reference scale', () => {
    expect(scaleCropToImage({ left: 0, top: 0, width: 1101, height: 1536 }, STD_REF, { width: 1101, height: 1536 }))
      .toEqual({ cropLeft: 0, cropTop: 0, cropWidth: 1101, cropHeight: 1536 });
  });
});
