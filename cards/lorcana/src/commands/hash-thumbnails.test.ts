import { describe, expect, test } from 'bun:test';
import { extractCardIdFromFilename } from './hash-thumbnails';

describe('extractCardIdFromFilename', () => {
  test('extracts the card id from supported extensions', () => {
    expect(extractCardIdFromFilename('9-0.jpg')).toBe('9-0');
    expect(extractCardIdFromFilename('3-98.webp')).toBe('3-98');
    expect(extractCardIdFromFilename('7-P2-26.jpeg')).toBe('7-P2-26');
    expect(extractCardIdFromFilename('Q1-14.png')).toBe('Q1-14');
  });

  test('is case-insensitive on the extension', () => {
    expect(extractCardIdFromFilename('1-1.JPG')).toBe('1-1');
    expect(extractCardIdFromFilename('1-1.WebP')).toBe('1-1');
  });

  test('rejects filenames with extra dots (matches old single-extension regex)', () => {
    expect(extractCardIdFromFilename('1-2.rev.jpg')).toBeNull();
  });

  test('rejects unsupported extensions and extension-only names', () => {
    expect(extractCardIdFromFilename('1-1.gif')).toBeNull();
    expect(extractCardIdFromFilename('.jpg')).toBeNull();
  });
});
