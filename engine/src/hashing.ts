import { CardHashDatabase, HashList, MatchResult } from './detection-types';


/**
 * Default hash size for perceptual hashing
 * 16×16 provides 256 bits per hash algorithm with good tolerance to alignment issues
 * - pHash (current): DCT-based, excellent for artistic similarity
 * - dHash: Gradient-based, good for alignment tolerance
 * Smaller hash size = more forgiving of perspective/rotation variations
 */
export const DEFAULT_HASH_SIZE = 16;

/**
 * Crops a rectangular region from a video frame
 * @param video - HTMLVideoElement to crop from
 * @param x - X coordinate of the crop region (in video coordinates)
 * @param y - Y coordinate of the crop region (in video coordinates)
 * @param width - Width of the crop region
 * @param height - Height of the crop region
 * @returns ImageData of the cropped region, or null if error
 */
export function cropVideoFrame(
  video: HTMLVideoElement,
  x: number,
  y: number,
  width: number,
  height: number
): ImageData | null {
  try {
    // Ensure video has loaded
    if (video.readyState < 2) {
      //console.warn('Video not ready for cropping');
      return null;
    }

    // Create a canvas for cropping
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');

    if (!ctx) {
      //console.error('Could not get canvas context for cropping');
      return null;
    }

    // Draw the specified region of the video onto the canvas
    // drawImage(source, sx, sy, sWidth, sHeight, dx, dy, dWidth, dHeight)
    ctx.drawImage(
      video,
      x, y, width, height,  // Source rectangle (from video)
      0, 0, width, height   // Destination rectangle (to canvas)
    );

    // Get the image data from the canvas
    return ctx.getImageData(0, 0, width, height);
  } catch (error) {
    //console.error('Error cropping video frame:', error);
    return null;
  }
}

/**
 * Pure JavaScript nearest-neighbor resize - 100% deterministic across all platforms
 * Does NOT use canvas drawImage to avoid browser/node-canvas differences
 */
function nearestNeighborResize(imageData: ImageData, targetWidth: number, targetHeight: number): ImageData {
  const { data: srcData, width: srcWidth, height: srcHeight } = imageData;
  const destData = new Uint8ClampedArray(targetWidth * targetHeight * 4);

  const xRatio = srcWidth / targetWidth;
  const yRatio = srcHeight / targetHeight;

  for (let destY = 0; destY < targetHeight; destY++) {
    for (let destX = 0; destX < targetWidth; destX++) {
      // Map destination pixel to source pixel (nearest neighbor)
      const srcX = Math.floor(destX * xRatio);
      const srcY = Math.floor(destY * yRatio);

      const srcIndex = (srcY * srcWidth + srcX) * 4;
      const destIndex = (destY * targetWidth + destX) * 4;

      // Copy RGBA values
      destData[destIndex] = srcData[srcIndex];         // R
      destData[destIndex + 1] = srcData[srcIndex + 1]; // G
      destData[destIndex + 2] = srcData[srcIndex + 2]; // B
      destData[destIndex + 3] = srcData[srcIndex + 3]; // A
    }
  }

  // Create ImageData - check if we're in browser or Node.js environment
  let canvasImageData: ImageData;

  if (typeof OffscreenCanvas !== 'undefined') {
    // Browser environment
    const canvas = new OffscreenCanvas(targetWidth, targetHeight);
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) {
      throw new Error('Could not get canvas context');
    }
    canvasImageData = ctx.createImageData(targetWidth, targetHeight);
  } else {
    // Node.js environment - create a plain object that looks like ImageData
    canvasImageData = {
      data: destData,
      width: targetWidth,
      height: targetHeight,
      colorSpace: 'srgb'
    } as ImageData;
  }

  canvasImageData.data.set(destData);

  return canvasImageData;
}

/**
 * Normalize image to standard size before hashing to ensure consistency
 * between browser and node-canvas JPEG decoders
 * @param imageData - Original ImageData
 * @returns ImageData resized to 256×256 (always downscaling for consistency)
 */
export function normalizeImageForHashing(imageData: ImageData): ImageData {
  const STANDARD_SIZE = 256;
  // Use pure JS resize instead of canvas to ensure 100% consistency
  return nearestNeighborResize(imageData, STANDARD_SIZE, STANDARD_SIZE);
}

/**
 * Hash generation mode for different use cases
 */
export enum HashMode {
  DHASH_ONLY = 'dhash_only',      // Only dHash (backward compatible, fast)
  PHASH_ONLY = 'phash_only',      // Only pHash (better for artistic similarity)
  DUAL = 'dual',                  // Both dHash and pHash (best accuracy, slower)
  AHASH_ONLY = 'ahash_only'       // Only aHash (fastest, less accurate)
}

/**
 * Result of hash generation with multiple algorithms
 */
export interface HashResult {
  dhash?: string;
  phash?: string;
  ahash?: string;
  combined?: string; // Combined hash for dual mode
}

/**
 * Generate a perceptual hash for an image
 * @param imageData - Browser ImageData object
 * @param hashSize - Size of each hash (default: 24, results in 576-bit hashes per algorithm)
 * @param mode - Hash generation mode (default: DUAL for improved accuracy)
 * @returns Hash string (format depends on mode)
 */
export function hashImageData(
  imageData: ImageData,
  hashSize: number = DEFAULT_HASH_SIZE,
  mode: HashMode = HashMode.DHASH_ONLY
): string {
  // Normalize to standard size first for consistency across environments
  const normalized = normalizeImageForHashing(imageData);

  switch (mode) {
    case HashMode.DHASH_ONLY:
      return calculateDHash(normalized, hashSize);

    case HashMode.PHASH_ONLY:
      return calculatePHash(normalized, hashSize);

    case HashMode.AHASH_ONLY:
      return calculateAHash(normalized, hashSize);

    case HashMode.DUAL:
      // Generate both dHash and pHash, concatenate them
      const dhash = calculateDHash(normalized, hashSize);
      const phash = calculatePHash(normalized, hashSize);
      return dhash + phash; // 128-character hex string (64 + 64)

    default:
      return calculateDHash(normalized, hashSize);
  }
}

/**
 * Generate multiple hashes and return as structured result
 * Useful when you need individual hash values rather than a combined string
 * @param imageData - Browser ImageData object
 * @param hashSize - Size of each hash (default: 24)
 * @param mode - Hash generation mode
 * @returns HashResult object with individual hash values
 */
export function hashImageDataDetailed(
  imageData: ImageData,
  hashSize: number = DEFAULT_HASH_SIZE,
  mode: HashMode = HashMode.DHASH_ONLY
): HashResult {
  const normalized = normalizeImageForHashing(imageData);
  const result: HashResult = {};

  if (mode === HashMode.DHASH_ONLY || mode === HashMode.DUAL) {
    result.dhash = calculateDHash(normalized, hashSize);
  }

  if (mode === HashMode.PHASH_ONLY || mode === HashMode.DUAL) {
    result.phash = calculatePHash(normalized, hashSize);
  }

  if (mode === HashMode.AHASH_ONLY) {
    result.ahash = calculateAHash(normalized, hashSize);
  }

  if (mode === HashMode.DUAL && result.dhash && result.phash) {
    result.combined = result.dhash + result.phash;
  }

  return result;
}

/**
 * Calculate difference hash (dHash) of an image
 * @param imageData - ImageData from canvas
 * @param hashSize - Size of hash (default: 24)
 * @returns Hexadecimal hash string
 */
export function calculateDHash(imageData: ImageData, hashSize: number = DEFAULT_HASH_SIZE): string {
  // Resize image to (hashSize+1) x hashSize
  const resizedData = resizeImageData(imageData, hashSize + 1, hashSize);
  
  // Convert to grayscale
  const grayPixels = new Uint8Array((hashSize + 1) * hashSize);
  for (let i = 0; i < resizedData.data.length; i += 4) {
    // Grayscale conversion using luminance formula
    const gray = Math.round(
      0.299 * resizedData.data[i] + 
      0.587 * resizedData.data[i + 1] + 
      0.114 * resizedData.data[i + 2]
    );
    grayPixels[i / 4] = gray;
  }
  
  // Compare adjacent pixels (left to right)
  const hashLength = hashSize * hashSize;
  const bits = new Array(hashLength).fill(false);
  let bitIndex = 0;
  
  for (let y = 0; y < hashSize; y++) {
    const rowOffset = y * (hashSize + 1);
    for (let x = 0; x < hashSize; x++) {
      const left = grayPixels[rowOffset + x];
      const right = grayPixels[rowOffset + x + 1];
      bits[bitIndex++] = left < right;
    }
  }
  
  // Convert bits to hex string
  return bitsToHexString(bits);
}

/**
 * Pre-computed cosine lookup tables for DCT optimization
 * Cached per DCT size to avoid recomputation
 */
const DCT_COSINE_CACHE = new Map<number, Float64Array>();

/**
 * Get or create pre-computed cosine lookup table for DCT
 * @param size - DCT size (e.g., 32 for 32×32 DCT)
 * @returns Float64Array with pre-computed cosine values
 */
function getDCTCosineTable(size: number): Float64Array {
  if (DCT_COSINE_CACHE.has(size)) {
    return DCT_COSINE_CACHE.get(size)!;
  }

  // Pre-compute all cosine values: cos((2*i + 1) * j * PI / (2*size))
  // where i is pixel index [0..size-1] and j is frequency [0..size-1]
  const tableSize = size * size;
  const table = new Float64Array(tableSize);

  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) {
      table[j * size + i] = Math.cos(((2 * i + 1) * j * Math.PI) / (2 * size));
    }
  }

  DCT_COSINE_CACHE.set(size, table);
  return table;
}

/**
 * Calculate 1D DCT on a row or column
 * @param input - Input values (row or column)
 * @param size - Size of input
 * @param cosTable - Pre-computed cosine lookup table
 * @returns 1D DCT coefficients
 */
function calculate1DDCT(input: Float64Array, size: number, cosTable: Float64Array): Float64Array {
  const output = new Float64Array(size);

  for (let u = 0; u < size; u++) {
    let sum = 0;
    const cu = u === 0 ? 1 / Math.sqrt(2) : 1;

    for (let i = 0; i < size; i++) {
      // Use pre-computed cosine: cos((2*i + 1) * u * PI / (2*size))
      sum += input[i] * cosTable[u * size + i];
    }

    output[u] = (2 / size) * cu * sum;
  }

  return output;
}

/**
 * Calculate separable 2D DCT using row-column decomposition
 * Reduces complexity from O(N^4) to O(N^3)
 * @param pixels - 2D array of grayscale pixel values (row-major order)
 * @param size - Size of the image (size x size)
 * @param dctWindow - Number of DCT coefficients to extract
 * @returns 2D DCT coefficients (dctWindow x dctWindow)
 */
function calculateSeparable2DDCT(
  pixels: Float64Array,
  size: number,
  dctWindow: number
): Float64Array {
  const cosTable = getDCTCosineTable(size);

  // Step 1: Apply 1D DCT to each row
  const rowDCT = new Float64Array(size * size);
  const rowBuffer = new Float64Array(size);

  for (let y = 0; y < size; y++) {
    // Extract row
    for (let x = 0; x < size; x++) {
      rowBuffer[x] = pixels[y * size + x];
    }

    // Apply 1D DCT to row
    const dctRow = calculate1DDCT(rowBuffer, size, cosTable);

    // Store result
    for (let x = 0; x < size; x++) {
      rowDCT[y * size + x] = dctRow[x];
    }
  }

  // Step 2: Apply 1D DCT to each column of the row-DCT result
  const dctCoefficients = new Float64Array(dctWindow * dctWindow);
  const colBuffer = new Float64Array(size);

  // Only compute dctWindow × dctWindow coefficients (top-left corner)
  for (let x = 0; x < dctWindow; x++) {
    // Extract column from row-DCT result
    for (let y = 0; y < size; y++) {
      colBuffer[y] = rowDCT[y * size + x];
    }

    // Apply 1D DCT to column
    const dctCol = calculate1DDCT(colBuffer, size, cosTable);

    // Store only the first dctWindow coefficients
    for (let y = 0; y < dctWindow; y++) {
      dctCoefficients[y * dctWindow + x] = dctCol[y];
    }
  }

  return dctCoefficients;
}

/**
 * Calculate 2D Discrete Cosine Transform (DCT) coefficient (legacy, kept for reference)
 * NOTE: This is the old O(N^4) implementation - now replaced by separable DCT
 * @param pixels - 2D array of grayscale pixel values
 * @param u - DCT frequency component (horizontal)
 * @param v - DCT frequency component (vertical)
 * @param size - Size of the image (size x size)
 * @returns DCT coefficient value
 */
function calculateDCTCoefficient(pixels: Float64Array, u: number, v: number, size: number): number {
  let sum = 0;
  const cu = u === 0 ? 1 / Math.sqrt(2) : 1;
  const cv = v === 0 ? 1 / Math.sqrt(2) : 1;

  for (let x = 0; x < size; x++) {
    for (let y = 0; y < size; y++) {
      const pixelValue = pixels[y * size + x];
      const cosU = Math.cos(((2 * x + 1) * u * Math.PI) / (2 * size));
      const cosV = Math.cos(((2 * y + 1) * v * Math.PI) / (2 * size));
      sum += pixelValue * cosU * cosV;
    }
  }

  return (2 / size) * cu * cv * sum;
}

/**
 * Calculate perceptual hash (pHash) of an image using DCT (Discrete Cosine Transform)
 * This implementation uses a separable 2D DCT for better performance (O(N^3) vs O(N^4))
 * @param imageData - ImageData from canvas
 * @param hashSize - Size of hash (default: 16, results in 256-bit hash)
 * @returns Hexadecimal hash string (64 characters for hashSize=16)
 */
export function calculatePHash(imageData: ImageData, hashSize: number = DEFAULT_HASH_SIZE): string {
  // Resize image to 32x32 for DCT processing (standard for pHash)
  const dctSize = 32;
  const resizedData = resizeImageData(imageData, dctSize, dctSize);

  // Convert to grayscale
  const grayPixels = new Float64Array(dctSize * dctSize);
  for (let i = 0; i < resizedData.data.length; i += 4) {
    const gray =
      0.299 * resizedData.data[i] +
      0.587 * resizedData.data[i + 1] +
      0.114 * resizedData.data[i + 2];
    grayPixels[i / 4] = gray;
  }

  // Apply optimized separable 2D DCT
  // This uses row-column decomposition to reduce complexity from O(N^4) to O(N^3)
  const dctWindow = hashSize;
  const dctCoefficients = calculateSeparable2DDCT(grayPixels, dctSize, dctWindow);

  // Calculate median of DCT coefficients (excluding DC component at [0,0])
  const coefficientsForMedian: number[] = [];
  for (let i = 1; i < dctCoefficients.length; i++) { // Skip i=0 which is DC component
    coefficientsForMedian.push(dctCoefficients[i]);
  }
  coefficientsForMedian.sort((a, b) => a - b);
  const median = coefficientsForMedian[Math.floor(coefficientsForMedian.length / 2)];

  // Generate hash: 1 if coefficient > median, 0 otherwise
  // We have exactly hashSize×hashSize DCT coefficients
  const numBits = hashSize * hashSize;
  const bits = new Array(numBits);

  // Skip DC component (index 0) and use remaining coefficients
  for (let i = 1; i < dctCoefficients.length; i++) {
    bits[i - 1] = dctCoefficients[i] > median;
  }

  // Set the last bit (we have hashSize² - 1 coefficients after skipping DC)
  // Use DC component comparison for the last bit to get exactly hashSize² bits
  bits[numBits - 1] = dctCoefficients[0] > median;

  // Convert bits to hex string
  return bitsToHexString(bits);
}

/**
 * Calculate average hash (aHash) of an image - simpler and faster than pHash
 * This was the previous "simplified pHash" implementation
 * @param imageData - ImageData from canvas
 * @param hashSize - Size of hash (default: 24)
 * @returns Hexadecimal hash string
 */
export function calculateAHash(imageData: ImageData, hashSize: number = DEFAULT_HASH_SIZE): string {
  // Resize image to hashSize x hashSize
  const resizedData = resizeImageData(imageData, hashSize, hashSize);

  // Convert to grayscale
  const grayPixels = new Float64Array(hashSize * hashSize);
  for (let i = 0; i < resizedData.data.length; i += 4) {
    const gray =
      0.299 * resizedData.data[i] +
      0.587 * resizedData.data[i + 1] +
      0.114 * resizedData.data[i + 2];
    grayPixels[i / 4] = gray;
  }

  // Calculate the average value
  let sum = 0;
  for (let i = 0; i < grayPixels.length; i++) {
    sum += grayPixels[i];
  }
  const avg = sum / grayPixels.length;

  // Calculate hash based on whether pixel is above or below the average
  const hashLength = hashSize * hashSize;
  const bits = new Array(hashLength).fill(false);

  for (let i = 0; i < hashLength; i++) {
    bits[i] = grayPixels[i] > avg;
  }

  // Convert bits to hex string
  return bitsToHexString(bits);
}

/**
 * Convert array of bits to hexadecimal string
 * @param bits - Array of boolean values
 * @returns Hexadecimal string
 */
function bitsToHexString(bits: boolean[]): string {
  let hexString = '';
  for (let i = 0; i < bits.length; i += 4) {
    let nibble = 0;
    for (let j = 0; j < 4 && (i + j) < bits.length; j++) {
      if (bits[i + j]) {
        nibble |= (1 << (3 - j));
      }
    }
    hexString += nibble.toString(16);
  }
  return hexString;
}

/**
 * Split a combined dual hash into its component hashes
 * @param combinedHash - Combined hash string (128 chars for size 16)
 * @returns Object with dhash and phash components
 */
export function splitDualHash(combinedHash: string): { dhash: string; phash: string } {
  const halfLength = combinedHash.length / 2;
  return {
    dhash: combinedHash.substring(0, halfLength),
    phash: combinedHash.substring(halfLength)
  };
}

/**
 * Calculate weighted Hamming distance for dual hash comparison
 * Uses configurable weights for dHash and pHash components
 * @param hash1 - First combined hash
 * @param hash2 - Second combined hash
 * @param dHashWeight - Weight for dHash component (default: 0.6)
 * @param pHashWeight - Weight for pHash component (default: 0.4)
 * @param maxDistance - Maximum distance for early exit (optional)
 * @returns Weighted Hamming distance (scaled to match single hash distance range)
 */
export function hammingDistanceWeighted(
  hash1: string,
  hash2: string,
  dHashWeight: number = 0.6,
  pHashWeight: number = 0.4,
  maxDistance?: number
): number {
  // Split combined hashes
  const { dhash: dhash1, phash: phash1 } = splitDualHash(hash1);
  const { dhash: dhash2, phash: phash2 } = splitDualHash(hash2);

  // Calculate individual distances
  const dHashDistance = hammingDistance(dhash1, dhash2);
  const pHashDistance = hammingDistance(phash1, phash2);

  // Calculate weighted average
  const weightedDistance = (dHashDistance * dHashWeight) + (pHashDistance * pHashWeight);

  // Early exit if exceeds threshold
  if (maxDistance !== undefined && weightedDistance > maxDistance) {
    return maxDistance + 1;
  }

  return Math.round(weightedDistance);
}

/**
 * Compare two hashes with automatic mode detection
 * Detects if hashes are single (64 chars) or dual (128 chars) and uses appropriate comparison
 * @param hash1 - First hash (can be single or dual)
 * @param hash2 - Second hash (can be single or dual)
 * @param maxDistance - Maximum distance for early exit (optional)
 * @returns Hamming distance
 */
export function hammingDistanceAuto(
  hash1: string,
  hash2: string,
  maxDistance?: number
): number {
  if (hash1.length !== hash2.length) {
    throw new Error('Hash strings must be the same length');
  }

  // Detect dual hash (128 characters for size 16)
  const isDualHash = hash1.length === 128;

  if (isDualHash) {
    // Use weighted comparison for dual hashes
    return hammingDistanceWeighted(hash1, hash2, 0.6, 0.4, maxDistance);
  } else {
    // Use standard comparison for single hashes
    if (maxDistance !== undefined) {
      return hammingDistanceHexCapped(hash1, hash2, maxDistance);
    } else {
      return hammingDistance(hash1, hash2);
    }
  }
}

/**
 * Resize ImageData using pure JavaScript for 100% consistency
 * @param imageData - Original ImageData
 * @param width - Target width
 * @param height - Target height
 * @returns Resized ImageData
 */
function resizeImageData(imageData: ImageData, width: number, height: number): ImageData {
  // Use pure JS nearest-neighbor resize for consistency
  return nearestNeighborResize(imageData, width, height);
}

// Lookup tables for optimization
const HEX_TO_NIBBLE: Record<number, number> = Object.create(null);
const POPCOUNT_TABLE = new Uint8Array(256);

// Initialize lookup tables
(() => {
  // Hex character codes to nibble values
  for (let i = 48; i <= 57; i++) HEX_TO_NIBBLE[i] = i - 48; // '0'-'9'
  for (let i = 97; i <= 102; i++) HEX_TO_NIBBLE[i] = i - 87; // 'a'-'f'
  for (let i = 65; i <= 70; i++) HEX_TO_NIBBLE[i] = i - 55; // 'A'-'F'

  // Popcount table for bytes (0-255) - count set bits
  for (let i = 0; i < 256; i++) {
    let count = 0;
    let n = i;
    while (n) {
      count++;
      n &= n - 1; // Clear the lowest set bit
    }
    POPCOUNT_TABLE[i] = count;
  }
})();

/**
 * Convert hex string to Uint8Array for optimized comparisons
 * @param hexString - Hex string to convert
 * @returns Uint8Array representation
 */
export function hexToBytes(hexString: string): Uint8Array {
  if (hexString.length % 2 !== 0) {
    throw new Error('Hex string must have even length');
  }

  const bytes = new Uint8Array(hexString.length / 2);
  for (let i = 0; i < hexString.length; i += 2) {
    const high = HEX_TO_NIBBLE[hexString.charCodeAt(i)];
    const low = HEX_TO_NIBBLE[hexString.charCodeAt(i + 1)];
    bytes[i / 2] = (high << 4) | low;
  }
  return bytes;
}

/**
 * Convert Uint8Array to hex string
 * @param bytes - Byte array to convert
 * @returns Hex string representation
 */
export function bytesToHex(bytes: Uint8Array): string {
  const hexChars = '0123456789abcdef';
  let result = '';
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i];
    result += hexChars[(byte >> 4) & 0xf];
    result += hexChars[byte & 0xf];
  }
  return result;
}

/**
 * Calculate Hamming distance between two byte arrays with early exit
 * @param a - First byte array
 * @param b - Second byte array
 * @param maxDistance - Maximum distance to check before early exit (optional)
 * @returns Number of differing bits, or maxDistance + 1 if exceeded
 */
export function hammingDistanceBytes(a: Uint8Array, b: Uint8Array, maxDistance?: number): number {
  if (a.length !== b.length) {
    throw new Error('Byte arrays must be the same length');
  }

  let distance = 0;
  const threshold = maxDistance ?? Number.MAX_SAFE_INTEGER;

  for (let i = 0; i < a.length && distance <= threshold; i++) {
    distance += POPCOUNT_TABLE[a[i] ^ b[i]];
  }

  return distance;
}

/**
 * Calculate Hamming distance between two hash strings (legacy function, kept for compatibility)
 * @param hash1 - First hash string
 * @param hash2 - Second hash string
 * @returns Number of differing bits
 */
export function hammingDistance(hash1: string, hash2: string): number {
  if (hash1.length !== hash2.length) {
    throw new Error('Hash strings must be the same length');
  }

  let distance = 0;
  for (let i = 0; i < hash1.length; i++) {
    // Use optimized lookup table instead of parseInt
    const xor = HEX_TO_NIBBLE[hash1.charCodeAt(i)] ^ HEX_TO_NIBBLE[hash2.charCodeAt(i)];
    // Use nibble popcount: 4-bit values have at most 4 bits set
    distance += [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4][xor];
  }

  return distance;
}

/**
 * Fast Hamming distance for hex strings with early exit (optimized string version)
 * @param hash1 - First hash string
 * @param hash2 - Second hash string
 * @param maxDistance - Maximum distance to check before early exit
 * @returns Number of differing bits, or maxDistance + 1 if exceeded
 */
export function hammingDistanceHexCapped(hash1: string, hash2: string, maxDistance: number): number {
  if (hash1.length !== hash2.length) {
    throw new Error('Hash strings must be the same length');
  }

  let distance = 0;
  for (let i = 0; i < hash1.length && distance <= maxDistance; i++) {
    const xor = HEX_TO_NIBBLE[hash1.charCodeAt(i)] ^ HEX_TO_NIBBLE[hash2.charCodeAt(i)];
    distance += [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4][xor];
  }

  return distance;
}

/**
 * Optimized hash database structure for fast byte-based comparisons
 */
export interface OptimizedHashDatabase {
  hashesBytes: Uint8Array; // All hashes concatenated
  cardIdMappings: Array<string[]>; // Parallel array for card IDs
  hashLength: number; // Bytes per hash (e.g., 32 for 64-char hex)
  totalHashes: number;
  originalHashList: HashList; // Keep original for compatibility
}



/**
 * Create optimized hash database from HashList for fast comparisons
 * @param hashList - Original hash list to optimize
 * @returns Optimized database structure
 */
export function createOptimizedHashDatabase(
  hashList: HashList
): OptimizedHashDatabase {
  const entries = Object.entries(hashList);
  if (entries.length === 0) {
    return {
      hashesBytes: new Uint8Array(0),
      cardIdMappings: [],
      hashLength: 0,
      totalHashes: 0,
      originalHashList: hashList
    };
  }

  // Determine hash length from first entry
  const firstHash = entries[0][0];
  const hashLength = firstHash.length / 2; // Convert hex length to byte length

  // Allocate contiguous memory for all hashes
  const totalHashes = entries.length;
  const hashesBytes = new Uint8Array(totalHashes * hashLength);
  const cardIdMappings: Array<string[]> = new Array(totalHashes);

  // Convert and store all hashes
  for (let i = 0; i < entries.length; i++) {
    const [hash, cardIds] = entries[i];
    const hashBytes = hexToBytes(hash);

    // Copy hash bytes to contiguous buffer
    const offset = i * hashLength;
    hashesBytes.set(hashBytes, offset);

    // Store card ID mapping
    cardIdMappings[i] = cardIds;
  }

  return {
    hashesBytes,
    cardIdMappings,
    hashLength,
    totalHashes,
    originalHashList: hashList
  };
}

/**
 * Fast find top matches using optimized byte-based hash database
 * @param queryHashes - Array of hash strings to compare
 * @param optimizedDb - Optimized hash database
 * @param maxDistance - Maximum acceptable hamming distance
 * @returns Array of match results, sorted by closest match first
 */
export function findTopMatchesOptimized(
  queryHashes: string[],
  optimizedDb: OptimizedHashDatabase,
  maxDistance: number = 20,
  hashType?: string
): MatchResult[] {
  if (optimizedDb.totalHashes === 0 || queryHashes.length === 0) {
    return [];
  }

  // Convert query hashes to bytes once, keeping original hex strings
  const queryBytes = queryHashes.map(hash => hexToBytes(hash));

  // Array to store all matches - use a Map to deduplicate by cardId
  const allMatchMap = new Map<string, MatchResult>();

  // Maximum possible distance for this hash length (8 bits per byte)
  const maxPossibleDistance = optimizedDb.hashLength * 8;

  let totalComparisons = 0;
  let earlyExits = 0;

  // Process all query hashes
  for (let queryIdx = 0; queryIdx < queryBytes.length; queryIdx++) {
    const queryHash = queryBytes[queryIdx];
    const queryHashHex = queryHashes[queryIdx]; // Keep original hex string

    // Compare against all database hashes using optimized byte comparison
    for (let i = 0; i < optimizedDb.totalHashes; i++) {
      totalComparisons++;

      // Get hash bytes from contiguous buffer
      const offset = i * optimizedDb.hashLength;
      const dbHashBytes = optimizedDb.hashesBytes.subarray(offset, offset + optimizedDb.hashLength);

      // Fast byte comparison with early exit
      const distance = hammingDistanceBytes(queryHash, dbHashBytes, maxDistance);

      // Early exit if distance exceeds threshold
      if (distance > maxDistance) {
        earlyExits++;
        continue;
      }

      // Calculate similarity percentage
      const similarity = 100 - (distance / maxPossibleDistance * 100);
      const roundedSimilarity = Math.round(similarity * 100) / 100;

      // Get matched hash hex string
      const matchedHashHex = bytesToHex(dbHashBytes);

      // Process all card IDs for this hash
      const cardIds = optimizedDb.cardIdMappings[i];
      for (const cardId of cardIds) {
        // Always store the best match for each card
        if (!allMatchMap.has(cardId) || allMatchMap.get(cardId)!.distance > distance) {
          allMatchMap.set(cardId, {
            cardId,
            distance,
            similarity: roundedSimilarity,
            matchedHashValue: matchedHashHex,
            matchedHashType: hashType,
            queryHash: queryHashHex
          });
        }
      }
    }
  }

  // Convert map to array and sort by distance, then filter by maxDistance
  const allMatches = Array.from(allMatchMap.values())
    .sort((a, b) => a.distance - b.distance);

  // Return only matches within the threshold, limited to top 3
  const acceptedMatches = allMatches
    .filter(match => match.distance <= maxDistance)
    .slice(0, 3);

  return acceptedMatches;
}

/**
 * Debug version of optimized findTopMatches
 * @param queryHashes - Array of hash strings to compare
 * @param optimizedDb - Optimized hash database
 * @param maxDistance - Maximum acceptable hamming distance
 * @returns Object with all matches and accepted matches for debugging
 */
export function findTopMatchesOptimizedDebug(
  queryHashes: string[],
  optimizedDb: OptimizedHashDatabase,
  maxDistance: number = 20,
  hashType?: string
): { allMatches: MatchResult[], acceptedMatches: MatchResult[], totalCandidates: number, earlyExits: number } {
  if (optimizedDb.totalHashes === 0 || queryHashes.length === 0) {
    return {
      allMatches: [],
      acceptedMatches: [],
      totalCandidates: 0,
      earlyExits: 0
    };
  }

  // Convert query hashes to bytes once, keeping original hex strings
  const queryBytes = queryHashes.map(hash => hexToBytes(hash));

  // Array to store all matches - use a Map to deduplicate by cardId
  const allMatchMap = new Map<string, MatchResult>();

  // Maximum possible distance for this hash length (8 bits per byte)
  const maxPossibleDistance = optimizedDb.hashLength * 8;

  let totalComparisons = 0;
  let earlyExits = 0;

  // Process all query hashes
  for (let queryIdx = 0; queryIdx < queryBytes.length; queryIdx++) {
    const queryHash = queryBytes[queryIdx];
    const queryHashHex = queryHashes[queryIdx]; // Keep original hex string

    // Compare against all database hashes using optimized byte comparison
    for (let i = 0; i < optimizedDb.totalHashes; i++) {
      totalComparisons++;

      // Get hash bytes from contiguous buffer
      const offset = i * optimizedDb.hashLength;
      const dbHashBytes = optimizedDb.hashesBytes.subarray(offset, offset + optimizedDb.hashLength);

      // Fast byte comparison with early exit
      const distance = hammingDistanceBytes(queryHash, dbHashBytes, maxDistance);

      // Track early exits for debugging
      if (distance > maxDistance) {
        earlyExits++;
        continue;
      }

      // Calculate similarity percentage
      const similarity = 100 - (distance / maxPossibleDistance * 100);
      const roundedSimilarity = Math.round(similarity * 100) / 100;

      // Get matched hash hex string
      const matchedHashHex = bytesToHex(dbHashBytes);

      // Process all card IDs for this hash
      const cardIds = optimizedDb.cardIdMappings[i];
      for (const cardId of cardIds) {
        // Always store the best match for each card
        if (!allMatchMap.has(cardId) || allMatchMap.get(cardId)!.distance > distance) {
          allMatchMap.set(cardId, {
            cardId,
            distance,
            similarity: roundedSimilarity,
            matchedHashValue: matchedHashHex,
            matchedHashType: hashType,
            queryHash: queryHashHex
          });
        }
      }
    }
  }

  // Convert map to array and sort by distance
  const allMatches = Array.from(allMatchMap.values())
    .sort((a, b) => a.distance - b.distance)
    .slice(0, 10); // Show top 10 for debugging

  // Filter accepted matches within threshold
  const acceptedMatches = allMatches
    .filter(match => match.distance <= maxDistance)
    .slice(0, 3);

  return {
    allMatches,
    acceptedMatches,
    totalCandidates: optimizedDb.totalHashes,
    earlyExits
  };
}

/**
 * Generate a hash for a flipped (upside down) version of the image
 * @param imageData - Original ImageData
 * @param hashSize - Size of each hash (default: 16)
 * @param mode - Hash generation mode (default: DHASH_ONLY)
 * @returns Combined hash string for the flipped image
 */
export function hashFlippedImageData(imageData: ImageData, hashSize: number = DEFAULT_HASH_SIZE, mode: HashMode = HashMode.DHASH_ONLY): string {
  // Create a rotated version of the image data (180 degrees flip)
  const flippedImageData = rotateImageData(imageData, 180);

  // Hash the flipped image data
  return hashImageData(flippedImageData, hashSize, mode);
}

/**
 * @param imageData - Original ImageData
 * @param rotation - Rotation angle in degrees
 * @returns New ImageData rotated by the specified angle
 */
export function rotateImageData(imageData: ImageData, rotation: number): ImageData {
  // Early return if rotation is 0 or 360
  if (rotation % 360 === 0) return imageData;
  
  const { width, height } = imageData;
  
  // For 90, 180, 270 degree rotations, we can use more optimized paths
  if (rotation % 90 === 0) {
    const isSwappedDimensions = rotation % 180 !== 0;
    const targetWidth = isSwappedDimensions ? height : width;
    const targetHeight = isSwappedDimensions ? width : height;
    
    const rotatedCanvas = new OffscreenCanvas(targetWidth, targetHeight);
    const rotatedCtx = rotatedCanvas.getContext('2d', { alpha: false });

    if (!rotatedCtx) {
      throw new Error('Could not get rotated canvas context');
    }

    // Must set as property, not in context options
    rotatedCtx.imageSmoothingEnabled = false;

    // Apply transformation based on rotation angle
    rotatedCtx.save();

    if (rotation === 90 || rotation === -270) {
      rotatedCtx.translate(height, 0);
      rotatedCtx.rotate(Math.PI / 2);
    } else if (rotation === 180 || rotation === -180) {
      rotatedCtx.translate(width, height);
      rotatedCtx.rotate(Math.PI);
    } else if (rotation === 270 || rotation === -90) {
      rotatedCtx.translate(0, width);
      rotatedCtx.rotate(-Math.PI / 2);
    }

    // Draw directly from ImageData without intermediate canvas
    const tempCanvas = new OffscreenCanvas(width, height);
    const tempCtx = tempCanvas.getContext('2d', { alpha: false });

    if (!tempCtx) {
      throw new Error('Could not get temporary canvas context');
    }

    // Must set as property, not in context options
    tempCtx.imageSmoothingEnabled = false;

    tempCtx.putImageData(imageData, 0, 0);

    rotatedCtx.drawImage(tempCanvas, 0, 0);
    rotatedCtx.restore();

    const result = rotatedCtx.getImageData(0, 0, targetWidth, targetHeight);

    return result;
  }
  
  // For arbitrary angles, use optimized approach with reduced operations
  const rotatedCanvas = new OffscreenCanvas(width, height);
  const rotatedCtx = rotatedCanvas.getContext('2d', {
    alpha: false,
    desynchronized: true
  });

  if (!rotatedCtx) {
    throw new Error('Could not get rotated canvas context');
  }

  // Must set as property, not in context options
  rotatedCtx.imageSmoothingEnabled = false;

  // Pre-calculate rotation values to avoid repeated calculations
  const radians = Math.PI * rotation / 180;
  const centerX = width / 2;
  const centerY = height / 2;

  // Draw directly from ImageData without intermediate canvas
  const tempCanvas = new OffscreenCanvas(width, height);
  const tempCtx = tempCanvas.getContext('2d', {
    alpha: false,
    desynchronized: true
  });

  if (!tempCtx) {
    throw new Error('Could not get temporary canvas context');
  }

  // Must set as property, not in context options
  tempCtx.imageSmoothingEnabled = false;
  
  tempCtx.putImageData(imageData, 0, 0);
  
  // Use transform instead of separate translate/rotate for better performance
  rotatedCtx.setTransform(
    Math.cos(radians), Math.sin(radians),
    -Math.sin(radians), Math.cos(radians),
    centerX, centerY
  );
  
  rotatedCtx.drawImage(tempCanvas, -centerX, -centerY);

  const result = rotatedCtx.getImageData(0, 0, width, height);

  return result;
}

/**
 * Find the top N matches for a given hash in the database (enhanced with early exit and dual hash support)
 * @param hashes - Array of hash strings to compare (can be single or dual hashes)
 * @param hashList - Hash list to search in
 * @param maxDistance - Maximum acceptable hamming distance (default: 20)
 * @param hashTypeMap - Optional: map query hash -> type (e.g., "hash_zoom2")
 * @param useDualHash - Enable weighted matching for dual hashes (auto-detected if not specified)
 * @returns Array of match results, sorted by closest match first
 */
export function findTopMatches(
  hashes: string[],
  hashList: HashList,
  maxDistance: number = 20,
  hashTypeMap?: Map<string, string>, // Optional: map query hash -> type (e.g., "hash_zoom2")
  useDualHash?: boolean // Auto-detect if undefined
): MatchResult[] {
  if (hashes.length === 0) return [];

  // Auto-detect dual hash mode if not specified
  // Dual hashes are 128 characters (64 dHash + 64 pHash for size 16)
  const isDualHashMode = useDualHash ?? (hashes[0].length === 128);

  // Array to store all matches - use a Map to deduplicate by cardId
  const allMatchMap = new Map<string, MatchResult>();

  // Maximum possible distance for this hash length (4 bits per hex character)
  // For dual hashes, this represents the weighted average distance
  const maxPossibleDistance = isDualHashMode ? 256 : (hashes[0].length * 4);
  const hashListEntries = Object.entries(hashList);

  let totalComparisons = 0;
  let earlyExits = 0;
  let bestDistanceSeen = maxDistance;

  // Process all hashes
  for (const queryHash of hashes) {
    // Pre-calculate lookup table for hex character distances to avoid repeated calculations
    const distanceLookup = new Map<string, number>();

    for (const [entryHash, cardIds] of hashListEntries) {
      totalComparisons++;

      // Skip if query and entry hash lengths don't match
      if (queryHash.length !== entryHash.length) {
        continue;
      }

      // Skip comparison if we've already calculated this hash pair
      if (distanceLookup.has(entryHash)) {
        const cachedDistance = distanceLookup.get(entryHash)!;

        // Process cached result
        if (cachedDistance <= maxDistance) {
          const similarity = 100 - (cachedDistance / maxPossibleDistance * 100);
          const roundedSimilarity = Math.round(similarity * 100) / 100;

          for (const cardId of cardIds) {
            if (!allMatchMap.has(cardId) || allMatchMap.get(cardId)!.distance > cachedDistance) {
              allMatchMap.set(cardId, {
                cardId,
                distance: cachedDistance,
                similarity: roundedSimilarity,
                matchedHashValue: entryHash,
                matchedHashType: hashTypeMap?.get(queryHash),
                queryHash: queryHash
              });
            }
          }
        }
        continue;
      }

      // Calculate distance using appropriate method
      let distance: number;
      if (isDualHashMode && queryHash.length === 128 && entryHash.length === 128) {
        // Use weighted comparison for dual hashes
        distance = hammingDistanceWeighted(queryHash, entryHash, 0.6, 0.4, maxDistance);
      } else {
        // Use standard comparison for single hashes
        distance = hammingDistanceHexCapped(queryHash, entryHash, maxDistance);
      }

      distanceLookup.set(entryHash, distance);

      // Early exit if distance exceeds threshold
      if (distance > maxDistance) {
        earlyExits++;
        continue;
      }

      // Update best distance seen for potential future optimizations
      if (distance < bestDistanceSeen) {
        bestDistanceSeen = distance;
      }

      // Calculate similarity percentage (100% = exact match, 0% = maximum difference)
      const similarity = 100 - (distance / maxPossibleDistance * 100);
      const roundedSimilarity = Math.round(similarity * 100) / 100;

      for (const cardId of cardIds) {
        // Always store the best match for each card
        if (!allMatchMap.has(cardId) || allMatchMap.get(cardId)!.distance > distance) {
          allMatchMap.set(cardId, {
            cardId,
            distance,
            similarity: roundedSimilarity,
            matchedHashValue: entryHash,
            matchedHashType: hashTypeMap?.get(queryHash),
            queryHash: queryHash
          });
        }
      }

      // If we found a perfect match, we can potentially exit early
      if (distance === 0) {
        // Perfect match found - still continue to find all perfect matches
        // but we know we can't do better than 0
        bestDistanceSeen = 0;
      }
    }
  }

  // Convert map to array and sort by distance, then filter by maxDistance
  const allMatches = Array.from(allMatchMap.values())
    .sort((a, b) => a.distance - b.distance);

  // Return only matches within the threshold, limited to top 3
  const acceptedMatches = allMatches
    .filter(match => match.distance <= maxDistance)
    .slice(0, 3);

  return acceptedMatches;
}

/**
 * Debug version of findTopMatches that returns both all matches and accepted matches
 * Supports both single and dual hash matching
 * @param hashes - Array of hash strings to compare (can be single or dual hashes)
 * @param hashList - Hash list to search in
 * @param maxDistance - Maximum acceptable hamming distance
 * @param hashTypeMap - Optional: map query hash -> type
 * @param useDualHash - Enable weighted matching for dual hashes (auto-detected if not specified)
 * @returns Object with all matches and accepted matches for debugging
 */
export function findTopMatchesDebug(
  hashes: string[],
  hashList: HashList,
  maxDistance: number = 20,
  hashTypeMap?: Map<string, string>, // Optional: map query hash -> type
  useDualHash?: boolean // Auto-detect if undefined
): { allMatches: MatchResult[], acceptedMatches: MatchResult[], totalCandidates: number, earlyExits?: number } {
  if (hashes.length === 0) {
    return {
      allMatches: [],
      acceptedMatches: [],
      totalCandidates: 0,
      earlyExits: 0
    };
  }

  // Auto-detect dual hash mode if not specified
  const isDualHashMode = useDualHash ?? (hashes[0].length === 128);

  // Array to store all matches - use a Map to deduplicate by cardId
  const allMatchMap = new Map<string, MatchResult>();

  // Maximum possible distance for this hash length (4 bits per hex character)
  const maxPossibleDistance = isDualHashMode ? 256 : (hashes[0].length * 4);
  const hashListEntries = Object.entries(hashList);

  let totalComparisons = 0;
  let earlyExits = 0;

  // Process all hashes
  for (const queryHash of hashes) {
    // Pre-calculate lookup table for hex character distances to avoid repeated calculations
    const distanceLookup = new Map<string, number>();

    for (const [entryHash, cardIds] of hashListEntries) {
      totalComparisons++;

      // Skip if query and entry hash lengths don't match
      if (queryHash.length !== entryHash.length) {
        continue;
      }

      // Skip comparison if we've already calculated this hash pair
      if (distanceLookup.has(entryHash)) {
        const cachedDistance = distanceLookup.get(entryHash)!;

        // Process cached result if it's within threshold
        if (cachedDistance <= maxDistance) {
          const similarity = 100 - (cachedDistance / maxPossibleDistance * 100);
          const roundedSimilarity = Math.round(similarity * 100) / 100;

          for (const cardId of cardIds) {
            if (!allMatchMap.has(cardId) || allMatchMap.get(cardId)!.distance > cachedDistance) {
              allMatchMap.set(cardId, {
                cardId,
                distance: cachedDistance,
                similarity: roundedSimilarity,
                matchedHashValue: entryHash,
                matchedHashType: hashTypeMap?.get(queryHash),
                queryHash: queryHash
              });
            }
          }
        }
        continue;
      }

      // Calculate distance using appropriate method
      let distance: number;
      if (isDualHashMode && queryHash.length === 128 && entryHash.length === 128) {
        distance = hammingDistanceWeighted(queryHash, entryHash, 0.6, 0.4, maxDistance);
      } else {
        distance = hammingDistanceHexCapped(queryHash, entryHash, maxDistance);
      }

      distanceLookup.set(entryHash, distance);

      // Track early exits for debugging
      if (distance > maxDistance) {
        earlyExits++;
        continue;
      }

      // Calculate similarity percentage (100% = exact match, 0% = maximum difference)
      const similarity = 100 - (distance / maxPossibleDistance * 100);
      const roundedSimilarity = Math.round(similarity * 100) / 100;

      for (const cardId of cardIds) {
        // Always store the best match for each card
        if (!allMatchMap.has(cardId) || allMatchMap.get(cardId)!.distance > distance) {
          allMatchMap.set(cardId, {
            cardId,
            distance,
            similarity: roundedSimilarity,
            matchedHashValue: entryHash,
            matchedHashType: hashTypeMap?.get(queryHash),
            queryHash: queryHash
          });
        }
      }
    }
  }

  // Convert map to array and sort by distance
  const allMatches = Array.from(allMatchMap.values())
    .sort((a, b) => a.distance - b.distance)
    .slice(0, 10); // Show top 10 for debugging

  // Filter accepted matches within threshold
  const acceptedMatches = allMatches
    .filter(match => match.distance <= maxDistance)
    .slice(0, 3);

  return {
    allMatches,
    acceptedMatches,
    totalCandidates: hashListEntries.length,
    earlyExits
  };
}

/**
 * Find best matching cards for both regular and flipped orientation
 * @param imageData - Image data to match
 * @param database - Card hash database
 * @param topN - Number of top matches to return for each orientation (default: 3)
 * @param maxDistance - Maximum acceptable hamming distance (default: 20)
 * @returns Object containing top matches for both orientations
 */
export interface FindMatchingCardsResult {
  matches: MatchResult[];
  nearMatches?: Array<{ // Near-matches below threshold, ranked by occurrence and distance
    cardId: string;
    distance: number;
    similarity: number;
    occurrences: number; // How many times this card appeared across all transformations
  }>;
  timing: {
    totalTransformationMs: number;
    totalHashingMs?: number; // New field for hashing time
    totalMatchingMs: number;
    transformationCount: number;
    averageTransformationMs: number;
    transformations?: Array<{ type: string; timeMs: number }>; // List of individual transformations
    breakdown: {
      rotationMs: number;
      zoomMs: number;
      hashMs: number;
      databaseSearchMs: number;
    };
  };
}

export function findMatchingCards(
  imageData: ImageData,
  database: CardHashDatabase,
  topN: number = 3,
  maxDistance: number = 90
): MatchResult[] {
  const result = findMatchingCardsWithTiming(imageData, database, topN, maxDistance);
  return result.matches;
}

export function findMatchingCardsWithTiming(
  imageData: ImageData,
  database: CardHashDatabase,
  topN: number = 3,
  maxDistance: number = 90,
  baseHashes?: string[], // Pre-computed base hashes from Tier 3 (angle=0, zoom=0)
  zoomLevels: number[] = [0, 2, 4], // Reduced to 3 zoom levels for performance
  hashMode: HashMode = HashMode.DHASH_ONLY, // Hash mode to use
  optimizedDb?: OptimizedHashDatabase // Optional: pre-built optimized database for fast byte comparisons
): FindMatchingCardsResult {

  // Create an array to store all orientation matches
  const fullCardHashes: string[] = baseHashes ? [...baseHashes] : [];

  // Map each hash to its transformation type for debug tracking
  const hashTypeMap = new Map<string, string>();

  // Tag base hashes as "hash" type
  if (baseHashes) {
    baseHashes.forEach(hash => hashTypeMap.set(hash, 'hash'));
  }

  let totalVariations = 0;
  let rotationTime = 0;
  let zoomTime = 0;
  let hashTime = 0;
  const transformations: Array<{ type: string; timeMs: number }> = [];

  // Check various zoom levels and rotation angles
  // Note: Flip is pre-computed in the hash database
  for (const zoomPercent of zoomLevels) {
    // Skip zoom=0 if we have base hashes (already computed in Tier 3)
    if (zoomPercent === 0 && baseHashes && baseHashes.length > 0) {
      continue;
    }

    // Apply zoom transformation
    let zoomedImageData = imageData;
    if (zoomPercent > 0) {
      const zoomStartTime = performance.now();
      zoomedImageData = zoomImageData(imageData, zoomPercent);
      const zoomMs = performance.now() - zoomStartTime;
      zoomTime += zoomMs;

      transformations.push({
        type: `zoom ${zoomPercent}%`,
        timeMs: zoomMs
      });
    }

    // For each zoom level, try different rotation angles
    // Tests: -2°, 0°, 2° (3 angles) - reduced for performance
    for (let angle = -2; angle <= 2; angle += 2) {
      // Skip angle=0, zoom=0 if we have base hashes
      if (angle === 0 && zoomPercent === 0 && baseHashes && baseHashes.length > 0) continue;

      let transformedImageData = zoomedImageData;

      if (angle !== 0) {
        const rotationStartTime = performance.now();
        transformedImageData = rotateImageData(zoomedImageData, angle);
        const rotationMs = performance.now() - rotationStartTime;
        rotationTime += rotationMs;

        // Track this specific transformation
        transformations.push({
          type: zoomPercent > 0 ? `zoom ${zoomPercent}% + rotate ${angle}°` : `rotate ${angle}°`,
          timeMs: rotationMs
        });
      }

      const hashStartTime = performance.now();
      const hashes = hashFullCard(transformedImageData, hashMode);
      fullCardHashes.push(...hashes);
      const hashMs = performance.now() - hashStartTime;
      hashTime += hashMs;

      // Tag hashes with their transformation type
      const transformationType =
        zoomPercent === 0 && angle === 0 ? 'hash' :
        zoomPercent > 0 && angle === 0 ? `hash_zoom${zoomPercent}` :
        zoomPercent === 0 && angle !== 0 ? `hash_rotate${angle}` :
        `hash_zoom${zoomPercent}_rotate${angle}`;

      hashes.forEach(hash => hashTypeMap.set(hash, transformationType));

      totalVariations++;
    }
  }

  const databaseStartTime = performance.now();

  // Choose fast byte-based or fallback string-based comparison
  // Byte-based comparison is ~10-50x faster on mobile devices
  const useOptimized = optimizedDb && optimizedDb.totalHashes > 0;

  // Get ALL matches, not just those below maxDistance, so we can find near-matches
  const allMatchesWithinRange: MatchResult[] = useOptimized
    ? [...findTopMatchesOptimized(fullCardHashes, optimizedDb, maxDistance, 'hash')]
    : [...findTopMatches(fullCardHashes, database.full_hashes, maxDistance, hashTypeMap)];

  // Also get near-matches (above maxDistance but still reasonable - up to 100)
  const NEAR_MATCH_MAX_DISTANCE = 100;
  const allMatchesExtended: MatchResult[] = useOptimized
    ? [...findTopMatchesOptimized(fullCardHashes, optimizedDb, NEAR_MATCH_MAX_DISTANCE, 'hash')]
    : [...findTopMatches(fullCardHashes, database.full_hashes, NEAR_MATCH_MAX_DISTANCE, hashTypeMap)];

  const databaseTime = performance.now() - databaseStartTime;

  // Track occurrences BEFORE deduplication by checking each hash individually
  // This tells us how many transformations produced a match for each card
  const occurrencesByCard = new Map<string, number>();

  for (const hash of fullCardHashes) {
    const hashMatches = useOptimized
      ? findTopMatchesOptimized([hash], optimizedDb, NEAR_MATCH_MAX_DISTANCE, 'hash')
      : findTopMatches([hash], database.full_hashes, NEAR_MATCH_MAX_DISTANCE);
    hashMatches.forEach(match => {
      occurrencesByCard.set(match.cardId, (occurrencesByCard.get(match.cardId) || 0) + 1);
    });
  }

  // Convert to simple object for easier access
  const duplicates = Object.fromEntries(occurrencesByCard);

  // Track best distance for each card
  const bestDistances = allMatchesExtended.reduce((acc, match) => {
    if (!acc[match.cardId] || match.distance < acc[match.cardId]) {
      acc[match.cardId] = match.distance;
    }
    return acc;
  }, {} as Record<string, number>);

  // Find the top 5 most frequently matched cardIds (within threshold), then return the best 3 by distance
  const matchedWithinThreshold = allMatchesWithinRange.map(m => m.cardId);
  const topCardIds = Object.entries(duplicates)
    .filter(([cardId]) => matchedWithinThreshold.includes(cardId))
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(entry => entry[0]);

  const finalMatches = allMatchesWithinRange
    .filter(match => topCardIds.includes(match.cardId))
    .sort((a, b) => a.distance - b.distance)
    .filter((match, index, self) =>
      index === self.findIndex(m => m.cardId === match.cardId)
    )
    .slice(0, topN);

  // Calculate near-matches: cards that appeared multiple times but are above threshold
  // Rank by: 1) occurrence count (DESC), 2) distance (ASC)
  const candidatesInRange = Object.entries(duplicates)
    .filter(([cardId, count]) => {
      const distance = bestDistances[cardId];
      // Must be: above threshold, below max distance, appeared at least once, not already matched
      // Note: Lowered from count >= 2 to count >= 1 to show any cards in range, even if only one transformation matches
      return distance > maxDistance &&
             distance <= NEAR_MATCH_MAX_DISTANCE &&
             count >= 1 &&
             !topCardIds.includes(cardId);
    });

  // Near-match analysis complete (debug logging removed)

  const nearMatchCandidates = candidatesInRange
    .map(([cardId, occurrences]) => {
      const distance = bestDistances[cardId];
      const similarity = 100 - (distance / 512) * 100;
      return { cardId, distance, similarity, occurrences };
    })
    .sort((a, b) => {
      // Primary sort: more occurrences = better
      if (b.occurrences !== a.occurrences) {
        return b.occurrences - a.occurrences;
      }
      // Secondary sort: lower distance = better
      return a.distance - b.distance;
    })
    .slice(0, 5); // Top 5 near-matches

  const totalTransformationTime = rotationTime + zoomTime;

  return {
    matches: finalMatches,
    nearMatches: nearMatchCandidates.length > 0 ? nearMatchCandidates : undefined,
    timing: {
      totalTransformationMs: totalTransformationTime,
      totalHashingMs: hashTime,
      totalMatchingMs: databaseTime,
      transformationCount: totalVariations,
      averageTransformationMs: totalVariations > 0 ? totalTransformationTime / totalVariations : 0,
      transformations,
      breakdown: {
        rotationMs: rotationTime,
        zoomMs: zoomTime,
        hashMs: hashTime,
        databaseSearchMs: databaseTime
      }
    }
  };
}

export const hashFullCard = (imageData: ImageData, mode: HashMode = HashMode.DHASH_ONLY): [string] => {
  // Generate hash for regular orientation only
  // Flipped versions are now pre-computed in the database
  const regularHash = hashImageData(imageData, DEFAULT_HASH_SIZE, mode);

  return [regularHash];
};

// Version with detailed timing breakdown
export const hashFullCardWithTiming = (imageData: ImageData, mode: HashMode = HashMode.DHASH_ONLY): {
  hashes: [string];
  timing: { transformMs: number; hashingMs: number; totalMs: number };
  transformations: Array<{ type: string; timeMs: number }>;
} => {
  const startTime = performance.now();

  // Regular hash (no transformation)
  // Flipped versions are now pre-computed in the database
  const hashStart1 = performance.now();
  const regularHash = hashImageData(imageData, DEFAULT_HASH_SIZE, mode);
  const hash1Ms = performance.now() - hashStart1;

  const totalMs = performance.now() - startTime;
  const transformMs = 0; // No transformations needed
  const hashingMs = hash1Ms;

  return {
    hashes: [regularHash],
    timing: {
      transformMs,
      hashingMs,
      totalMs
    },
    transformations: [] // No transformations
  };
};

const hashLocationCard = (imageData: ImageData, mode: HashMode = HashMode.DHASH_ONLY): [string, string] => {
  // Generate hashes for multiple orientations
  // IMPORTANT: Normalize BEFORE cropping to match database generation
  const normalized = normalizeImageForHashing(imageData);

  const leftCroppedImageData = cropImageData(normalized, 342/512, 1);
  const regularHash = hashImageData(leftCroppedImageData, DEFAULT_HASH_SIZE, mode);

  const rightCroppedImageData = cropImageData(normalized, 342/512, 1, true);
  const flippedHash = hashFlippedImageData(rightCroppedImageData, DEFAULT_HASH_SIZE, mode);

  return [regularHash, flippedHash];
}

// Version with detailed timing breakdown
export const hashLocationCardWithTiming = (imageData: ImageData, mode: HashMode = HashMode.DHASH_ONLY): {
  hashes: [string, string];
  timing: { transformMs: number; hashingMs: number; totalMs: number };
  transformations: Array<{ type: string; timeMs: number }>;
} => {
  const startTime = performance.now();

  // Normalize first (to match database generation)
  const normalizeStart = performance.now();
  const normalized = normalizeImageForHashing(imageData);
  const normalizeMs = performance.now() - normalizeStart;

  // Left crop
  const leftCropStart = performance.now();
  const leftCroppedImageData = cropImageData(normalized, 342/512, 1);
  const leftCropMs = performance.now() - leftCropStart;

  const hashStart1 = performance.now();
  const regularHash = hashImageData(leftCroppedImageData, DEFAULT_HASH_SIZE, mode);
  const hash1Ms = performance.now() - hashStart1;

  // Right crop
  const rightCropStart = performance.now();
  const rightCroppedImageData = cropImageData(normalized, 342/512, 1, true);
  const rightCropMs = performance.now() - rightCropStart;

  // Flip + hash
  const flipStart = performance.now();
  const flippedImageData = rotateImageData(rightCroppedImageData, 180);
  const flipMs = performance.now() - flipStart;

  const hashStart2 = performance.now();
  const flippedHash = hashImageData(flippedImageData, DEFAULT_HASH_SIZE, mode);
  const hash2Ms = performance.now() - hashStart2;

  const totalMs = performance.now() - startTime;
  const transformMs = normalizeMs + leftCropMs + rightCropMs + flipMs;
  const hashingMs = hash1Ms + hash2Ms;

  return {
    hashes: [regularHash, flippedHash],
    timing: {
      transformMs,
      hashingMs,
      totalMs
    },
    transformations: [
      { type: 'normalize', timeMs: normalizeMs },
      { type: 'left crop', timeMs: leftCropMs },
      { type: 'right crop', timeMs: rightCropMs },
      { type: 'flip (180°)', timeMs: flipMs }
    ]
  };
};

export const hashNormalCard = (imageData: ImageData, mode: HashMode = HashMode.DHASH_ONLY): [string, string] => {
  // Generate hashes for multiple orientations
  // IMPORTANT: Normalize BEFORE cropping to match database generation
  const normalized = normalizeImageForHashing(imageData);

  const topCroppedImageData = cropImageData(normalized, 1, 250/367);
  const regularHash = hashImageData(topCroppedImageData, DEFAULT_HASH_SIZE, mode);

  const bottomCroppedImageData = cropImageData(normalized, 1, 250/367, false, true);
  const flippedHash = hashFlippedImageData(bottomCroppedImageData, DEFAULT_HASH_SIZE, mode);

  return [regularHash, flippedHash];
};

// Version with detailed timing breakdown
export const hashNormalCardWithTiming = (imageData: ImageData, mode: HashMode = HashMode.DHASH_ONLY): {
  hashes: [string, string];
  timing: { transformMs: number; hashingMs: number; totalMs: number };
  transformations: Array<{ type: string; timeMs: number }>;
} => {
  const startTime = performance.now();

  // Normalize first (to match database generation)
  const normalizeStart = performance.now();
  const normalized = normalizeImageForHashing(imageData);
  const normalizeMs = performance.now() - normalizeStart;

  // Top crop
  const topCropStart = performance.now();
  const topCroppedImageData = cropImageData(normalized, 1, 250/367);
  const topCropMs = performance.now() - topCropStart;

  const hashStart1 = performance.now();
  const regularHash = hashImageData(topCroppedImageData, DEFAULT_HASH_SIZE, mode);
  const hash1Ms = performance.now() - hashStart1;

  // Bottom crop
  const bottomCropStart = performance.now();
  const bottomCroppedImageData = cropImageData(normalized, 1, 250/367, false, true);
  const bottomCropMs = performance.now() - bottomCropStart;

  // Flip + hash
  const flipStart = performance.now();
  const flippedImageData = rotateImageData(bottomCroppedImageData, 180);
  const flipMs = performance.now() - flipStart;

  const hashStart2 = performance.now();
  const flippedHash = hashImageData(flippedImageData, DEFAULT_HASH_SIZE, mode);
  const hash2Ms = performance.now() - hashStart2;

  const totalMs = performance.now() - startTime;
  const transformMs = normalizeMs + topCropMs + bottomCropMs + flipMs;
  const hashingMs = hash1Ms + hash2Ms;

  return {
    hashes: [regularHash, flippedHash],
    timing: {
      transformMs,
      hashingMs,
      totalMs
    },
    transformations: [
      { type: 'normalize', timeMs: normalizeMs },
      { type: 'top crop', timeMs: topCropMs },
      { type: 'bottom crop', timeMs: bottomCropMs },
      { type: 'flip (180°)', timeMs: flipMs }
    ]
  };
};

export interface DetectionHashVariants {
  full: string[];
  top: string[];
  left: string[];
  all: string[];
  timing?: {
    fullHashMs: number;           // Total time for full card hash
    fullTransformMs: number;      // Time for flip transformation only
    fullHashingMs: number;        // Time for hashing only
    fullTransformations: Array<{ type: string; timeMs: number }>;
    topHashMs: number;            // Total time for top/bottom crop hashes
    topTransformMs: number;       // Time for crop transformations only
    topHashingMs: number;         // Time for hashing only
    topTransformations: Array<{ type: string; timeMs: number }>;
    leftHashMs: number;           // Total time for left/right crop hashes
    leftTransformMs: number;      // Time for crop transformations only
    leftHashingMs: number;        // Time for hashing only
    leftTransformations: Array<{ type: string; timeMs: number }>;
    totalMs: number;              // Total hash generation time
  };
}

export const generateDetectionHashes = (imageData: ImageData, mode: HashMode = HashMode.DHASH_ONLY): DetectionHashVariants => {
  const startTime = performance.now();

  // Generate full hashes with detailed timing (no flip - pre-computed in DB)
  const fullResult = hashFullCardWithTiming(imageData, mode);

  // Generate top hashes with detailed timing (still uses flip for partial detection)
  const topResult = hashNormalCardWithTiming(imageData, mode);

  // Generate left hashes with detailed timing (still uses flip for partial detection)
  const leftResult = hashLocationCardWithTiming(imageData, mode);

  const combined = new Set<string>();
  for (const hash of fullResult.hashes) combined.add(hash);
  for (const hash of topResult.hashes) combined.add(hash);
  for (const hash of leftResult.hashes) combined.add(hash);

  const totalMs = performance.now() - startTime;

  return {
    full: Array.from(fullResult.hashes),
    top: Array.from(topResult.hashes),
    left: Array.from(leftResult.hashes),
    all: Array.from(combined),
    timing: {
      fullHashMs: fullResult.timing.totalMs,
      fullTransformMs: fullResult.timing.transformMs,
      fullHashingMs: fullResult.timing.hashingMs,
      fullTransformations: fullResult.transformations,
      topHashMs: topResult.timing.totalMs,
      topTransformMs: topResult.timing.transformMs,
      topHashingMs: topResult.timing.hashingMs,
      topTransformations: topResult.transformations,
      leftHashMs: leftResult.timing.totalMs,
      leftTransformMs: leftResult.timing.transformMs,
      leftHashingMs: leftResult.timing.hashingMs,
      leftTransformations: leftResult.transformations,
      totalMs
    }
  };
};

export const cropImageData = (imageData: ImageData, xPercent: number = 1, yPercent: number = 1, fromRight: boolean = false, fromBottom: boolean = false): ImageData => {
  const { width, height } = imageData;
  let x = 0;
  let y = 0;
  let newWidth = Math.floor(width * xPercent);
  let newHeight = Math.floor(height * yPercent);

  if (fromRight) {
    x = width - Math.floor(width * xPercent);
    newWidth = Math.floor(width * xPercent);
  }

  if (fromBottom) {
    y = height - Math.floor(height * yPercent);
    newHeight = Math.floor(height * yPercent);
  }

  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d', { alpha: false });

  if (!ctx) {
    return imageData;
  }

  // Must set as property, not in context options
  ctx.imageSmoothingEnabled = false;

  ctx.putImageData(imageData, 0, 0);

  return ctx.getImageData(x, y, newWidth, newHeight);
}

// Using native canvas API to zoom into the original imageData
export const zoomImageData = (imageData: ImageData, paddingPercent: number): ImageData => {
  const canvas = new OffscreenCanvas(imageData.width, imageData.height);
  const ctx = canvas.getContext('2d', { alpha: false });

  if (!ctx) {
    return imageData;
  }

  // Must set as property, not in context options
  ctx.imageSmoothingEnabled = false;

  ctx.putImageData(imageData, 0, 0);

  // Calculate padding in pixels
  const widthPadding = Math.round(imageData.width * (paddingPercent / 100));
  const heightPadding = Math.round(imageData.height * (paddingPercent / 100));

  // Calculate new dimensions and positions
  const newX = widthPadding;
  const newY = heightPadding;
  const newWidth = imageData.width - (widthPadding * 2);
  const newHeight = imageData.height - (heightPadding * 2);

  // Make sure we have valid dimensions
  if (newWidth <= 0 || newHeight <= 0) {
    return imageData;
  }

  // Return the zoomed in portion
  const result = ctx.getImageData(newX, newY, newWidth, newHeight);

  return result;
}

/**
 * Performance validation function to compare optimizations
 * This function can be called in development to validate performance improvements
 * @param testHashes - Array of test hash strings
 * @param testHashList - Test hash list for comparison
 * @param iterations - Number of iterations to run (default: 100)
 * @returns Performance comparison results
 */
export function validateHashOptimizations(
  testHashes: string[],
  testHashList: HashList,
  iterations: number = 100
): {
  originalTime: number;
  optimizedStringTime: number;
  optimizedBytesTime: number;
  speedupString: number;
  speedupBytes: number;
  correctnessCheck: boolean;
} {
  const maxDistance = 20;

  // Create optimized database for byte comparisons
  const optimizedDb = createOptimizedHashDatabase(testHashList);

  // Test original implementation
  console.log('Testing original implementation...');
  const originalStart = performance.now();
  let originalResults: MatchResult[] = [];
  for (let i = 0; i < iterations; i++) {
    const basicResults = findTopMatchesBasic(testHashes, testHashList, maxDistance);
    if (i === 0) originalResults = basicResults;
  }
  const originalTime = performance.now() - originalStart;

  // Test optimized string implementation
  console.log('Testing optimized string implementation...');
  const optimizedStringStart = performance.now();
  let optimizedStringResults: MatchResult[] = [];
  for (let i = 0; i < iterations; i++) {
    const results = findTopMatches(testHashes, testHashList, maxDistance);
    if (i === 0) optimizedStringResults = results;
  }
  const optimizedStringTime = performance.now() - optimizedStringStart;

  // Test optimized bytes implementation
  console.log('Testing optimized bytes implementation...');
  const optimizedBytesStart = performance.now();
  let optimizedBytesResults: MatchResult[] = [];
  for (let i = 0; i < iterations; i++) {
    const results = findTopMatchesOptimized(testHashes, optimizedDb, maxDistance);
    if (i === 0) optimizedBytesResults = results;
  }
  const optimizedBytesTime = performance.now() - optimizedBytesStart;

  // Validate correctness (first results should be identical)
  const correctnessCheck = validateResultsEquality(originalResults, optimizedStringResults, optimizedBytesResults);

  return {
    originalTime,
    optimizedStringTime,
    optimizedBytesTime,
    speedupString: originalTime / optimizedStringTime,
    speedupBytes: originalTime / optimizedBytesTime,
    correctnessCheck
  };
}

/**
 * Basic implementation for performance comparison baseline
 */
function findTopMatchesBasic(
  hashes: string[],
  hashList: HashList,
  maxDistance: number
): MatchResult[] {
  const allMatchMap = new Map<string, MatchResult>();
  const maxPossibleDistance = hashes[0].length * 4;
  const hashListEntries = Object.entries(hashList);

  for (const hash of hashes) {
    for (const [entryHash, cardIds] of hashListEntries) {
      // Use basic parseInt method (original slow implementation)
      let distance = 0;
      for (let i = 0; i < hash.length; i++) {
        const xor = parseInt(hash[i], 16) ^ parseInt(entryHash[i], 16);
        distance += [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4][xor];
      }

      if (distance <= maxDistance) {
        const similarity = 100 - (distance / maxPossibleDistance * 100);
        const roundedSimilarity = Math.round(similarity * 100) / 100;

        for (const cardId of cardIds) {
          if (!allMatchMap.has(cardId) || allMatchMap.get(cardId)!.distance > distance) {
            allMatchMap.set(cardId, {
              cardId,
              distance,
              similarity: roundedSimilarity
            });
          }
        }
      }
    }
  }

  return Array.from(allMatchMap.values())
    .sort((a, b) => a.distance - b.distance)
    .filter(match => match.distance <= maxDistance)
    .slice(0, 3);
}

/**
 * Validate that all implementations return equivalent results
 */
function validateResultsEquality(
  original: MatchResult[],
  optimizedString: MatchResult[],
  optimizedBytes: MatchResult[]
): boolean {
  // Sort all results by cardId for comparison
  const sortByCardId = (results: MatchResult[]) =>
    results.slice().sort((a, b) => a.cardId.localeCompare(b.cardId));

  const originalSorted = sortByCardId(original);
  const stringSorted = sortByCardId(optimizedString);
  const bytesSorted = sortByCardId(optimizedBytes);

  // Check if all have same length
  if (originalSorted.length !== stringSorted.length || originalSorted.length !== bytesSorted.length) {
    console.error('Result length mismatch:', {
      original: originalSorted.length,
      string: stringSorted.length,
      bytes: bytesSorted.length
    });
    return false;
  }

  // Check each result
  for (let i = 0; i < originalSorted.length; i++) {
    const orig = originalSorted[i];
    const str = stringSorted[i];
    const bytes = bytesSorted[i];

    if (orig.cardId !== str.cardId || orig.cardId !== bytes.cardId) {
      console.error('CardId mismatch at index', i, { orig: orig.cardId, str: str.cardId, bytes: bytes.cardId });
      return false;
    }

    if (orig.distance !== str.distance || orig.distance !== bytes.distance) {
      console.error('Distance mismatch at index', i, { orig: orig.distance, str: str.distance, bytes: bytes.distance });
      return false;
    }
  }

  return true;
}
