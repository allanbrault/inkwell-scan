/**
 * Width and height of an image from its first bytes, for the four formats the
 * card pool holds (webp, png, jpeg, avif). The CLI needs only the aspect --
 * which cards are printed landscape -- and decoding 18k images to learn it
 * would cost minutes; a header read costs milliseconds.
 */
import { openSync, readSync, closeSync } from 'node:fs';

export function imageSize(path: string): { width: number; height: number } | null {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(65536);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return sizeFromHeader(buf.subarray(0, n));
  } finally {
    closeSync(fd);
  }
}

export function sizeFromHeader(b: Buffer): { width: number; height: number } | null {
  // PNG: IHDR is the first chunk
  if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47) return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  // WebP: RIFF....WEBP then VP8 / VP8L / VP8X
  if (b.length > 30 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = b.toString('ascii', 12, 16);
    if (chunk === 'VP8 ') return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
    if (chunk === 'VP8L') {
      const bits = b.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    if (chunk === 'VP8X') return { width: b.readUIntLE(24, 3) + 1, height: b.readUIntLE(27, 3) + 1 };
    return null;
  }
  // JPEG: walk the markers to the first SOFn
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const marker = b[i + 1]!;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
      }
      i += 2 + b.readUInt16BE(i + 2);
    }
    return null;
  }
  // AVIF / HEIF: the first 'ispe' property box holds the image size
  const ispe = b.indexOf('ispe');
  if (ispe > 0 && ispe + 16 <= b.length) return { width: b.readUInt32BE(ispe + 8), height: b.readUInt32BE(ispe + 12) };
  return null;
}
