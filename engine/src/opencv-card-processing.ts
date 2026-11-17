import cv from '@techstark/opencv-js';
import { Mask } from './detection-types';
import { orderRectanglePoints, toOrderedQuad } from './pose-quad';

// The corner ordering the mask path has always used, shared with the pose
// decode in the detector worker (which cannot import this module: it would
// drag opencv-js into the detector bundle). Exported here as well so the
// recognizer side has one name for it.
export { orderRectanglePoints };

export interface DebugImageStage {
  key: string;
  label: string;
  imageData: ImageData;
  durationMs?: number;
  elapsedMs?: number;
}

export interface ProcessCardImageOptions {
  collectDebug?: boolean;
}

export interface ProcessCardImageResult {
  finalImage: ImageData | null; // Clean output for display (no white blobs)
  recognitionImage?: ImageData | null; // Masked version for hash generation
  failureReason?: string;
  failureStage?: string;
  failureMessage?: string;
  debug?: {
    rawImage: ImageData;
    stages: DebugImageStage[];
  };
}

// Shared constants for card processing
export const CARD_PROCESSING_CONSTANTS = {
  CARD_ASPECT_RATIO: 120 / 167,
  TARGET_WIDTH: 240,
  get TARGET_HEIGHT() {
    return Math.round(this.TARGET_WIDTH / this.CARD_ASPECT_RATIO);
  },
  RECTANGLE_PADDING_RATIO: 0.05,
  RECTANGLE_PADDING_MIN_PX: 4,
  RECTANGLE_OVERFLOW_SCALE: 0.05,
  RECTANGLE_DISTANCE_MARGIN: 0.5,
  CORNER_SHRINK_PX: 0.1,
  OUTER_EXPANSION_RATIO: 0.03,
};

interface Point2D {
  x: number;
  y: number;
}

const clampValue = (value: number, min: number, max: number): number =>
  Math.min(Math.max(value, min), max);

const distanceBetweenPoints = (a: Point2D, b: Point2D): number =>
  Math.hypot(a.x - b.x, a.y - b.y);

const scalePoint = (point: Point2D, scalar: number): Point2D => ({
  x: point.x * scalar,
  y: point.y * scalar,
});

const addPoints = (a: Point2D, b: Point2D): Point2D => ({
  x: a.x + b.x,
  y: a.y + b.y,
});

const subtractPoints = (a: Point2D, b: Point2D): Point2D => ({
  x: a.x - b.x,
  y: a.y - b.y,
});

const normalizeVector = (vector: Point2D): Point2D => {
  const magnitude = Math.hypot(vector.x, vector.y);
  if (magnitude <= 1e-6) {
    return { x: 0, y: 0 };
  }
  return {
    x: vector.x / magnitude,
    y: vector.y / magnitude,
  };
};

const maskThreshold = 0.45;

const createBinaryMask = (mask: Mask, targetWidth: number, targetHeight: number): cv.Mat | null => {
  const maskWidth = mask.width || targetWidth;
  const maskHeight = mask.height || targetHeight;

  if (maskWidth <= 0 || maskHeight <= 0 || mask.data.length === 0) {
    return null;
  }

  const maskMat = new cv.Mat(maskHeight, maskWidth, cv.CV_32FC1);
  maskMat.data32F.set(mask.data);

  const resizedMask = new cv.Mat();

  if (maskWidth !== targetWidth || maskHeight !== targetHeight) {
    cv.resize(maskMat, resizedMask, new cv.Size(targetWidth, targetHeight), 0, 0, cv.INTER_LINEAR);
    maskMat.delete();
  } else {
    maskMat.copyTo(resizedMask);
    maskMat.delete();
  }

  const binaryFloat = new cv.Mat();
  cv.threshold(resizedMask, binaryFloat, maskThreshold, 1.0, cv.THRESH_BINARY);
  resizedMask.delete();

  const binaryMask = new cv.Mat();
  binaryFloat.convertTo(binaryMask, cv.CV_8UC1, 255);
  binaryFloat.delete();

  return binaryMask;
};

const adjustRectangleToMask = (corners: Point2D[], maskMat: cv.Mat): Point2D[] => {
  if (!corners.length) {
    return corners;
  }

  const originalCorners = corners.map((corner) => ({ ...corner }));

  const center = originalCorners.reduce<Point2D>(
    (acc, corner) => ({ x: acc.x + corner.x / 4, y: acc.y + corner.y / 4 }),
    { x: 0, y: 0 }
  );

  const clampPoint = (point: Point2D): Point2D => ({
    x: clampValue(point.x, 0, maskMat.cols - 1),
    y: clampValue(point.y, 0, maskMat.rows - 1),
  });

  const scaleCorners = (scale: number): Point2D[] => {
    return originalCorners.map((corner) => {
      const offset = subtractPoints(corner, center);
      return clampPoint({
        x: center.x + offset.x * scale,
        y: center.y + offset.y * scale,
      });
    });
  };

  const collectSamplePoints = (pts: Point2D[]): Point2D[] => {
    if (pts.length !== 4) {
      return pts;
    }

    const midPoints: Point2D[] = [];
    for (let i = 0; i < 4; i++) {
      const next = (i + 1) % 4;
      midPoints.push({
        x: (pts[i].x + pts[next].x) / 2,
        y: (pts[i].y + pts[next].y) / 2,
      });
    }
    return [...pts, ...midPoints];
  };

  const isInsideMask = (pts: Point2D[]): boolean => {
    for (const point of collectSamplePoints(pts)) {
      const px = Math.round(clampValue(point.x, 0, maskMat.cols - 1));
      const py = Math.round(clampValue(point.y, 0, maskMat.rows - 1));
      if (getMaskValue(maskMat, px, py) < 1) {
        return false;
      }
    }
    return true;
  };

  let scale = 1;
  let adjustedCorners = originalCorners;

  const MAX_ITERATIONS = 18;
  for (let iteration = 0; iteration < MAX_ITERATIONS; iteration++) {
    const candidate = scaleCorners(scale);
    if (isInsideMask(candidate)) {
      adjustedCorners = candidate;
      break;
    }
    scale *= 0.97;
    adjustedCorners = candidate;
  }

  // Apply a final subtle contraction to avoid grazing the edges
  const finalScale = 0.995;
  return adjustedCorners.map((corner) => {
    const offset = subtractPoints(corner, center);
    return clampPoint({
      x: center.x + offset.x * finalScale,
      y: center.y + offset.y * finalScale,
    });
  });
};

interface ContourDetectionResult {
  bestContour: cv.Mat | null;
  bestScore: number;
  area: number;
}

interface RectangleFittingResult {
  fittedCorners: Point2D[] | null;
  area: number;
  source: 'inverted' | 'eroded';
}

const getMaskValue = (mask: cv.Mat, x: number, y: number): number => {
  const cols = mask.cols;
  const rows = mask.rows;
  if (cols <= 0 || rows <= 0) {
    return 0;
  }

  const index = y * cols + x;
  const data = mask.data as Uint8Array;
  return data[index] ?? 0;
};

const findBestContour = (binaryMat: cv.Mat): ContourDetectionResult => {
  const imageWidth = binaryMat.cols;
  const imageHeight = binaryMat.rows;
  const imageArea = imageWidth * imageHeight;

  const contours = new cv.MatVector();
  const hierarchy = new cv.Mat();
  cv.findContours(binaryMat, contours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);

  let bestContour: cv.Mat | null = null;
  let bestScore = Number.NEGATIVE_INFINITY;
  let bestArea = 0;

  for (let i = 0; i < contours.size(); ++i) {
    const contour = contours.get(i);

    try {
      const contourArea = cv.contourArea(contour, false);
      if (!Number.isFinite(contourArea) || contourArea <= 0) {
        continue;
      }

      const boundingRect = cv.boundingRect(contour);
      const touchesEdge =
        boundingRect.x <= 2 ||
        boundingRect.y <= 2 ||
        boundingRect.x + boundingRect.width >= imageWidth - 2 ||
        boundingRect.y + boundingRect.height >= imageHeight - 2;

      const minRect = cv.minAreaRect(contour);
      const rectWidth = minRect.size.width;
      const rectHeight = minRect.size.height;

      if (!Number.isFinite(rectWidth) || !Number.isFinite(rectHeight) || rectWidth <= 1 || rectHeight <= 1) {
        continue;
      }

      const rectArea = rectWidth * rectHeight;
      if (!Number.isFinite(rectArea) || rectArea <= 0) {
        continue;
      }

      const normalizedRectArea = rectArea / imageArea;
      if (normalizedRectArea < 0.05 || normalizedRectArea > 0.98) {
        continue;
      }

      if (touchesEdge && normalizedRectArea < 0.15) {
        continue;
      }

      const contourFillRatio = contourArea / rectArea;
      if (contourFillRatio < 0.7) {
        continue;
      }

      const dominantSide = Math.max(rectWidth, rectHeight);
      const minorSide = Math.min(rectWidth, rectHeight);
      const aspect = dominantSide / minorSide;
      const aspectInverse = 1 / aspect;
      const aspectDiff = Math.min(
        Math.abs(aspect - CARD_PROCESSING_CONSTANTS.CARD_ASPECT_RATIO),
        Math.abs(aspectInverse - CARD_PROCESSING_CONSTANTS.CARD_ASPECT_RATIO)
      );

      if (aspectDiff > 0.3) {
        continue;
      }

      const perimeter = cv.arcLength(contour, true);
      if (!Number.isFinite(perimeter) || perimeter <= 0) {
        continue;
      }

      const approxCurve = new cv.Mat();
      cv.approxPolyDP(contour, approxCurve, 0.02 * perimeter, true);
      const vertexCount = approxCurve.rows;
      approxCurve.delete();

      if (vertexCount < 4 || vertexCount > 10) {
        continue;
      }

      const score = contourFillRatio * 3 + normalizedRectArea - aspectDiff * 4;

      if (score > bestScore) {
        if (bestContour) {
          bestContour.delete();
        }
        bestContour = contour.clone();
        bestScore = score;
        bestArea = rectArea;
      }
    } finally {
      contour.delete();
    }
  }

  contours.delete();
  hierarchy.delete();

  return {
    bestContour,
    bestScore,
    area: bestArea,
  };
};


const fitRectangleFromContour = (
  bestContour: cv.Mat,
  imageWidth: number,
  imageHeight: number,
  source: 'inverted' | 'eroded'
): RectangleFittingResult => {
  // Get the minimum area rectangle that fits inside the contour
  const minAreaRect = cv.minAreaRect(bestContour);
  
  // Get the rotated rectangle points directly from minAreaRect
  // @ts-ignore - runtime verified
  const rawRotatedVertices = cv.RotatedRect.points(minAreaRect) as { x: number; y: number }[];
  // Order the points properly (top-left, top-right, bottom-right, bottom-left)
  const rotatedVertices = orderRectanglePoints(rawRotatedVertices.map((vertex) => ({ x: vertex.x, y: vertex.y })));

  // Calculate the center of the rectangle
  const center = rotatedVertices.reduce<Point2D>(
    (acc, point) => ({ x: acc.x + point.x / 4, y: acc.y + point.y / 4 }),
    { x: 0, y: 0 }
  );

  // Calculate dimensions and determine correct orientation for card aspect ratio
  const contourWidthLength = distanceBetweenPoints(rotatedVertices[0], rotatedVertices[1]);
  const contourHeightLength = distanceBetweenPoints(rotatedVertices[0], rotatedVertices[3]);
  
  // Get orientation vectors
  let contourWidthDir = normalizeVector(subtractPoints(rotatedVertices[1], rotatedVertices[0]));
  let contourHeightDir = normalizeVector(subtractPoints(rotatedVertices[3], rotatedVertices[0]));

  // Ensure we have valid direction vectors
  if (contourWidthDir.x === 0 && contourWidthDir.y === 0) {
    contourWidthDir = { x: 1, y: 0 };
  }
  if (contourHeightDir.x === 0 && contourHeightDir.y === 0) {
    contourHeightDir = { x: 0, y: 1 };
  }

  // Determine which orientation gives us the correct card aspect ratio
  const contourAspectRatio = contourWidthLength / contourHeightLength;
  const cardAspectRatio = CARD_PROCESSING_CONSTANTS.CARD_ASPECT_RATIO;

  let widthDir: Point2D, heightDir: Point2D, widthLength: number, heightLength: number;

  if (Math.abs(contourAspectRatio - cardAspectRatio) < Math.abs((1/contourAspectRatio) - cardAspectRatio)) {
    // Current orientation is closer to card aspect ratio
    widthDir = contourWidthDir;
    heightDir = contourHeightDir;
    widthLength = contourWidthLength;
    heightLength = contourHeightLength;
  } else {
    // Rotated orientation is closer to card aspect ratio
    widthDir = contourHeightDir;
    heightDir = scalePoint(contourWidthDir, -1); // Rotate 90 degrees
    widthLength = contourHeightLength;
    heightLength = contourWidthLength;
  }

  // Calculate half dimensions maintaining card aspect ratio
  const currentAspectRatio = widthLength / heightLength;
  let adjustedHalfWidth: number, adjustedHalfHeight: number;

  if (currentAspectRatio > cardAspectRatio) {
    // Current rectangle is too wide, constrain by height
    adjustedHalfHeight = heightLength / 2;
    adjustedHalfWidth = adjustedHalfHeight * cardAspectRatio;
  } else {
    // Current rectangle is too tall, constrain by width
    adjustedHalfWidth = widthLength / 2;
    adjustedHalfHeight = adjustedHalfWidth / cardAspectRatio;
  }

  // Pull rectangle slightly inward to stay inside the detected contour
  const contractionFactor = 0.985;
  adjustedHalfWidth *= contractionFactor;
  adjustedHalfHeight *= contractionFactor;

  // Build the rectangle corners
  const heightOffset = scalePoint(heightDir, adjustedHalfHeight);
  const widthOffset = scalePoint(widthDir, adjustedHalfWidth);

  const fittedCorners: Point2D[] = [
    subtractPoints(subtractPoints(center, widthOffset), heightOffset), // Top-left
    addPoints(subtractPoints(center, heightOffset), widthOffset),     // Top-right
    addPoints(addPoints(center, widthOffset), heightOffset),          // Bottom-right
    addPoints(subtractPoints(center, widthOffset), heightOffset),     // Bottom-left
  ];

  // Clamp corners to image bounds
  const clampedCorners = fittedCorners.map(corner => ({
    x: clampValue(corner.x, 0, imageWidth - 1),
    y: clampValue(corner.y, 0, imageHeight - 1),
  }));

  // Calculate the area of the fitted rectangle
  const area = (adjustedHalfWidth * 2) * (adjustedHalfHeight * 2);

  return {
    fittedCorners: clampedCorners,
    area,
    source,
  };
};

const getDistanceValue = (distanceMat: cv.Mat | null, x: number, y: number): number => {
  if (!distanceMat || distanceMat.cols <= 0 || distanceMat.rows <= 0) {
    return 0;
  }

  const data = distanceMat.data32F;
  if (!data) {
    return 0;
  }

  const index = y * distanceMat.cols + x;
  return data[index] ?? 0;
};

const orientRectangleForPortrait = (points: Point2D[]): Point2D[] => {
  if (points.length !== 4) {
    return points;
  }

  let oriented = orderRectanglePoints(points);

  const widthLength = distanceBetweenPoints(oriented[0], oriented[1]);
  const heightLength = distanceBetweenPoints(oriented[0], oriented[3]);

  if (widthLength > heightLength) {
    oriented = [
      oriented[1],
      oriented[2],
      oriented[3],
      oriented[0],
    ];
  }

  const cross =
    (oriented[1].x - oriented[0].x) * (oriented[2].y - oriented[0].y) -
    (oriented[1].y - oriented[0].y) * (oriented[2].x - oriented[0].x);

  if (cross < 0) {
    oriented = [
      oriented[0],
      oriented[3],
      oriented[2],
      oriented[1],
    ];
  }

  return oriented;
};

const cloneImageData = (imageData: ImageData): ImageData => {
  return new ImageData(
    new Uint8ClampedArray(imageData.data),
    imageData.width,
    imageData.height
  );
};

const now = (): number => {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
};

/**
 * Convert OpenCV Mat to ImageData
 */
export function matToImageData(mat: cv.Mat): ImageData {
  const dst = new cv.Mat();

  if (mat.channels() === 1) {
    // Grayscale to RGBA
    cv.cvtColor(mat, dst, cv.COLOR_GRAY2RGBA);
  } else if (mat.channels() === 3) {
    // RGB to RGBA
    cv.cvtColor(mat, dst, cv.COLOR_RGB2RGBA);
  } else if (mat.channels() === 4) {
    // Already RGBA
    mat.copyTo(dst);
  } else {
    // Assume already RGBA or compatible
    mat.copyTo(dst);
  }
  
  // Create ImageData from the Mat
  const imgData = new ImageData(
    new Uint8ClampedArray(dst.data),
    dst.cols,
    dst.rows
  );
  
  // Clean up
  dst.delete();
  
  return imgData;
}

/**
 * Apply histogram equalization to improve image exposure
 */
export function equalizeHistogram(maskedSourceMat: cv.Mat): cv.Mat {
  // Step 1: Convert to HSV color space for better handling of brightness
  const hsv = new cv.Mat();
  cv.cvtColor(maskedSourceMat, hsv, cv.COLOR_RGBA2RGB);
  cv.cvtColor(hsv, hsv, cv.COLOR_RGB2HSV);

  // Step 2: Split the HSV channels
  const hsvChannels = new cv.MatVector();
  cv.split(hsv, hsvChannels);

  // Step 3: Apply histogram equalization to V (brightness) channel
  // This helps with over-exposure by redistributing brightness values
  cv.equalizeHist(hsvChannels.get(2), hsvChannels.get(2));

  // Step 4: Merge the channels back
  const hsvFixed = new cv.Mat();
  cv.merge(hsvChannels, hsvFixed);

  // Step 5: Convert back to RGB
  const rgbFixed = new cv.Mat();
  cv.cvtColor(hsvFixed, rgbFixed, cv.COLOR_HSV2RGB);

  // Clean up all intermediate mats
  hsv.delete();
  hsvChannels.delete();
  hsvFixed.delete();

  return rgbFixed;
}

/**
 * Find the largest scaling of given rectangle corners that fits entirely inside a binary mask.
 * Uses binary search to find maximum scale factor.
 */
function shrinkRectangleToContour(
  corners: Point2D[],
  binaryMat: cv.Mat,
  imageWidth: number,
  imageHeight: number
): Point2D[] {
  const center = corners.reduce(
    (acc, pt) => ({ x: acc.x + pt.x / 4, y: acc.y + pt.y / 4 }),
    { x: 0, y: 0 }
  );

  // Helper to check if rectangle at given scale is fully inside
  const isRectangleInsideContour = (scale: number): boolean => {
    const scaledCorners = corners.map((corner) => {
      const offset = subtractPoints(corner, center);
      return {
        x: center.x + offset.x * scale,
        y: center.y + offset.y * scale,
      };
    });

    // Sample edges densely
    const samplesPerEdge = 40;
    for (let edgeIdx = 0; edgeIdx < 4; edgeIdx++) {
      const p1 = scaledCorners[edgeIdx];
      const p2 = scaledCorners[(edgeIdx + 1) % 4];

      for (let s = 0; s <= samplesPerEdge; s++) {
        const t = s / samplesPerEdge;
        const x = Math.round(p1.x + (p2.x - p1.x) * t);
        const y = Math.round(p1.y + (p2.y - p1.y) * t);

        if (x < 0 || x >= imageWidth || y < 0 || y >= imageHeight) {
          return false;
        }
        const pixelValue = binaryMat.ucharPtr(y, x)[0];
        if (pixelValue < 128) {
          return false;
        }
      }
    }
    return true;
  };

  // Binary search for maximum scale (0.5x to 1.3x)
  let minScale = 0.5;
  let maxScale = 1.3;
  let bestScale = 0.5;

  for (let iteration = 0; iteration < 30; iteration++) {
    const midScale = (minScale + maxScale) / 2;

    if (isRectangleInsideContour(midScale)) {
      bestScale = midScale;
      minScale = midScale;
    } else {
      maxScale = midScale;
    }

    if (maxScale - minScale < 0.0003) {
      break;
    }
  }

  // Apply best scale
  return corners.map((corner) => {
    const offset = subtractPoints(corner, center);
    return {
      x: clampValue(center.x + offset.x * bestScale, 0, imageWidth - 1),
      y: clampValue(center.y + offset.y * bestScale, 0, imageHeight - 1),
    };
  });
}

/**
 * Find the largest aspect-ratio-correct rectangle that fits entirely inside the contour.
 * Uses distance transform and binary search to maximize size while staying inside.
 */
function findLargestRectangleInContour(
  contour: cv.Mat,
  _binaryMat: cv.Mat,
  imageWidth: number,
  imageHeight: number
): Point2D[] {
  // Use the minimum-area rectangle from the contour as our orientation basis.
  const minAreaRect = cv.minAreaRect(contour);
  // @ts-ignore - runtime verified
  const rawRotatedVertices = cv.RotatedRect.points(minAreaRect) as { x: number; y: number }[];
  const rotatedVertices = orderRectanglePoints(rawRotatedVertices.map((v) => ({ x: v.x, y: v.y })));

  const center = rotatedVertices.reduce<Point2D>(
    (acc, pt) => ({ x: acc.x + pt.x / 4, y: acc.y + pt.y / 4 }),
    { x: 0, y: 0 }
  );

  const contourWidthLength = distanceBetweenPoints(rotatedVertices[0], rotatedVertices[1]);
  const contourHeightLength = distanceBetweenPoints(rotatedVertices[0], rotatedVertices[3]);

  let contourWidthDir = normalizeVector(subtractPoints(rotatedVertices[1], rotatedVertices[0]));
  let contourHeightDir = normalizeVector(subtractPoints(rotatedVertices[3], rotatedVertices[0]));

  if (contourWidthDir.x === 0 && contourWidthDir.y === 0) {
    contourWidthDir = { x: 1, y: 0 };
  }
  if (contourHeightDir.x === 0 && contourHeightDir.y === 0) {
    contourHeightDir = { x: 0, y: 1 };
  }

  const cardAspectRatio = CARD_PROCESSING_CONSTANTS.CARD_ASPECT_RATIO;
  const contourAspectRatio = contourWidthLength / contourHeightLength;

  let widthDir: Point2D;
  let heightDir: Point2D;
  let widthLength: number;
  let heightLength: number;

  if (Math.abs(contourAspectRatio - cardAspectRatio) < Math.abs(1 / contourAspectRatio - cardAspectRatio)) {
    widthDir = contourWidthDir;
    heightDir = contourHeightDir;
    widthLength = contourWidthLength;
    heightLength = contourHeightLength;
  } else {
    widthDir = contourHeightDir;
    heightDir = scalePoint(contourWidthDir, -1);
    widthLength = contourHeightLength;
    heightLength = contourWidthLength;
  }

  const baseHalfWidth = widthLength / 2;
  const baseHalfHeight = heightLength / 2;

  const buildRectangle = (scale: number) => {
    let scaledHalfWidth = baseHalfWidth * scale;
    let scaledHalfHeight = baseHalfHeight * scale;

    const scaledAspect = scaledHalfWidth / scaledHalfHeight;
    if (scaledAspect > cardAspectRatio) {
      scaledHalfWidth = scaledHalfHeight * cardAspectRatio;
    } else {
      scaledHalfHeight = scaledHalfWidth / cardAspectRatio;
    }

    const widthOffset = scalePoint(widthDir, scaledHalfWidth);
    const heightOffset = scalePoint(heightDir, scaledHalfHeight);

    const corners: Point2D[] = [
      subtractPoints(subtractPoints(center, widthOffset), heightOffset),
      addPoints(subtractPoints(center, heightOffset), widthOffset),
      addPoints(addPoints(center, widthOffset), heightOffset),
      addPoints(subtractPoints(center, widthOffset), heightOffset),
    ];

    return { corners, halfWidth: scaledHalfWidth, halfHeight: scaledHalfHeight };
  };

  const SAMPLES_PER_EDGE = 28;
  const OUT_OF_BOUNDS_TOLERANCE = -0.35; // small tolerance for quantization noise
  const cornerSamples = (corners: Point2D[]): Point2D[] => {
    const samples: Point2D[] = [];

    for (let edgeIndex = 0; edgeIndex < 4; edgeIndex++) {
      const start = corners[edgeIndex];
      const end = corners[(edgeIndex + 1) % 4];

      for (let i = 0; i <= SAMPLES_PER_EDGE; i++) {
        const t = i / SAMPLES_PER_EDGE;
        samples.push({
          x: start.x + (end.x - start.x) * t,
          y: start.y + (end.y - start.y) * t,
        });
      }
    }

    // Include the rectangle center to ensure interior remains inside
    samples.push({ x: center.x, y: center.y });

    return samples;
  };

  interface ScaleEvaluation {
    inside: boolean;
    corners: Point2D[];
    halfWidth: number;
    halfHeight: number;
    minDistance: number;
  }

  const evaluateScale = (scale: number): ScaleEvaluation => {
    const { corners, halfWidth, halfHeight } = buildRectangle(scale);
    const samples = cornerSamples(corners);
    let minDistance = Number.POSITIVE_INFINITY;

    for (const sample of samples) {
      if (sample.x < 0 || sample.x >= imageWidth || sample.y < 0 || sample.y >= imageHeight) {
        return { inside: false, corners, halfWidth, halfHeight, minDistance: -Infinity };
      }

      const distance = cv.pointPolygonTest(contour, new cv.Point(sample.x, sample.y), true);

      if (!Number.isFinite(distance)) {
        return { inside: false, corners, halfWidth, halfHeight, minDistance: -Infinity };
      }

      if (distance < OUT_OF_BOUNDS_TOLERANCE) {
        return { inside: false, corners, halfWidth, halfHeight, minDistance: distance };
      }

      if (distance < minDistance) {
        minDistance = distance;
      }
    }

    return { inside: true, corners, halfWidth, halfHeight, minDistance };
  };

  // Ensure we have a valid starting scale that sits inside the contour.
  let lowerScale = 0.45;
  let upperScale = 1.25;
  let best: ScaleEvaluation | null = null;

  const lowerEvaluation = evaluateScale(lowerScale);
  if (!lowerEvaluation.inside) {
    // Fallback to the ordered min-area rectangle to avoid returning an empty result.
    return rotatedVertices.map((corner) => ({
      x: clampValue(corner.x, 0, imageWidth - 1),
      y: clampValue(corner.y, 0, imageHeight - 1),
    }));
  }
  best = lowerEvaluation;

  // Expand the search upper bound while the rectangle still fits comfortably.
  while (upperScale < 1.75) {
    const evaluation = evaluateScale(upperScale);
    if (!evaluation.inside) {
      break;
    }
    best = evaluation;
    lowerScale = upperScale;
    upperScale *= 1.12;
  }

  // Binary search between the last known good lowerScale and current upperScale.
  for (let iteration = 0; iteration < 36; iteration++) {
    const midScale = (lowerScale + upperScale) / 2;
    const evaluation = evaluateScale(midScale);

    if (evaluation.inside) {
      best = evaluation;
      lowerScale = midScale;
    } else {
      upperScale = midScale;
    }

    if (upperScale - lowerScale < 0.0005) {
      break;
    }
  }

  if (!best) {
    return rotatedVertices.map((corner) => ({
      x: clampValue(corner.x, 0, imageWidth - 1),
      y: clampValue(corner.y, 0, imageHeight - 1),
    }));
  }

  // Apply an adaptive margin to keep the rectangle safely inside the contour boundaries.
  const safeHalfWidth = Math.max(best.halfWidth, 1e-3);
  const safeHalfHeight = Math.max(best.halfHeight, 1e-3);
  const marginPixels = Math.max(0.25, Math.max(0, -best.minDistance) + 0.35);

  const widthShrinkFactor = clampValue((safeHalfWidth - marginPixels) / safeHalfWidth, 0.5, 0.999);
  const heightShrinkFactor = clampValue((safeHalfHeight - marginPixels) / safeHalfHeight, 0.5, 0.999);
  const marginScale = Math.min(widthShrinkFactor, heightShrinkFactor);

  // Expand by 2% to account for contour detection issues
  const expansionFactor = 1.02;
  const refined = buildRectangle(lowerScale * marginScale * expansionFactor);

  return refined.corners.map((corner) => ({
    x: clampValue(corner.x, 0, imageWidth - 1),
    y: clampValue(corner.y, 0, imageHeight - 1),
  }));
}

/**
 * Refine a warped card image by detecting contours and applying a second perspective warp.
 * This removes any background artifacts or perspective correction artifacts by:
 * 1. Finding the card contour on the already-warped image
 * 2. Fitting a rectangle inside that contour (maintaining card aspect ratio)
 * 3. Applying a second warpPerspective to perfectly straighten the card
 *
 * Debug stages generated (when collectDebug is true):
 * - refine_gray: Grayscale conversion of warped image
 * - refine_blur: Gaussian blur
 * - refine_otsu: Otsu thresholding
 * - refine_closed: Morphology closing
 * - refine_inverted: Binary inversion
 * - refine_contour: Detected contour on warped card
 * - refine_rectangle: Fitted rectangle inside contour
 * - refine_warped: Final warped result (perfectly straightened)
 */
function refineWarpedCard(
  warpedMat: cv.Mat,
  collectDebug: boolean,
  addStage: (key: string, label: string, image: ImageData) => void
): { refined: cv.Mat | null } {
  try {
    // Convert to grayscale
    const grayMat = new cv.Mat();
    cv.cvtColor(warpedMat, grayMat, cv.COLOR_RGBA2GRAY);

    if (collectDebug) {
      addStage('refine_gray', 'Refinement: Grayscale', matToImageData(grayMat));
    }

    // Gaussian blur
    cv.GaussianBlur(grayMat, grayMat, new cv.Size(5, 5), 0);

    if (collectDebug) {
      addStage('refine_blur', 'Refinement: Gaussian Blurred', matToImageData(grayMat));
    }

    // Otsu thresholding
    const binaryMat = new cv.Mat();
    cv.threshold(grayMat, binaryMat, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
    grayMat.delete();

    if (collectDebug) {
      addStage('refine_otsu', 'Refinement: Otsu Thresholded', matToImageData(binaryMat));
    }

    // Morphology closing
    const closeKernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(5, 5));
    cv.morphologyEx(binaryMat, binaryMat, cv.MORPH_CLOSE, closeKernel);
    closeKernel.delete();

    if (collectDebug) {
      addStage('refine_closed', 'Refinement: Morphology Closed', matToImageData(binaryMat));
    }

    // Binary invert
    cv.bitwise_not(binaryMat, binaryMat);

    if (collectDebug) {
      addStage('refine_inverted', 'Refinement: Binary Inverted', matToImageData(binaryMat));
    }

    // Find contours
    const contourResult = findBestContour(binaryMat);

    if (!contourResult.bestContour) {
      binaryMat.delete();
      // No contour found, return original
      return { refined: null };
    }

    if (collectDebug) {
      const contourDebug = warpedMat.clone();
      cv.cvtColor(contourDebug, contourDebug, cv.COLOR_RGBA2RGB);
      const contourVector = new cv.MatVector();
      contourVector.push_back(contourResult.bestContour);
      cv.drawContours(contourDebug, contourVector, -1, new cv.Scalar(0, 255, 0, 255), 2);
      addStage('refine_contour', 'Refinement: Contour Detected', matToImageData(contourDebug));
      contourVector.delete();
      contourDebug.delete();
    }

    // Find the largest aspect-ratio-correct rectangle that fits inside the contour
    const fittedCorners = findLargestRectangleInContour(
      contourResult.bestContour,
      binaryMat,
      warpedMat.cols,
      warpedMat.rows
    );
    contourResult.bestContour.delete();
    binaryMat.delete();

    if (!fittedCorners || fittedCorners.length !== 4) {
      return { refined: null };
    }

    if (collectDebug) {
      const rectangleDebug = warpedMat.clone();
      cv.cvtColor(rectangleDebug, rectangleDebug, cv.COLOR_RGBA2RGB);
      const cornerData = fittedCorners.flatMap((corner) => [Math.round(corner.x), Math.round(corner.y)]);
      const polyPoints = cv.matFromArray(4, 1, cv.CV_32SC2, cornerData);
      const polyVector = new cv.MatVector();
      polyVector.push_back(polyPoints);
      cv.polylines(rectangleDebug, polyVector, true, new cv.Scalar(255, 0, 0, 255), 2);
      addStage('refine_rectangle', 'Refinement: Fitted Rectangle', matToImageData(rectangleDebug));
      polyVector.delete();
      polyPoints.delete();
      rectangleDebug.delete();
    }

    // Calculate target dimensions maintaining aspect ratio
    const widthLength = distanceBetweenPoints(fittedCorners[0], fittedCorners[1]);
    const heightLength = distanceBetweenPoints(fittedCorners[0], fittedCorners[3]);

    // Use existing card dimensions or calculate new ones
    const targetWidth = Math.round(widthLength);
    const targetHeight = Math.round(heightLength);

    if (targetWidth <= 0 || targetHeight <= 0) {
      return { refined: null };
    }

    // Apply second perspective warp to straighten the refined rectangle
    const srcPoints = cv.matFromArray(4, 1, cv.CV_32FC2, [
      fittedCorners[0].x, fittedCorners[0].y,
      fittedCorners[1].x, fittedCorners[1].y,
      fittedCorners[2].x, fittedCorners[2].y,
      fittedCorners[3].x, fittedCorners[3].y
    ]);

    const dstPoints = cv.matFromArray(4, 1, cv.CV_32FC2, [
      0, 0,
      targetWidth, 0,
      targetWidth, targetHeight,
      0, targetHeight
    ]);

    const transformMatrix = cv.getPerspectiveTransform(srcPoints, dstPoints);
    srcPoints.delete();
    dstPoints.delete();

    const refinedMat = new cv.Mat();
    cv.warpPerspective(
      warpedMat,
      refinedMat,
      transformMatrix,
      new cv.Size(targetWidth, targetHeight),
      cv.INTER_LINEAR,
      cv.BORDER_REPLICATE,
      new cv.Scalar()
    );
    transformMatrix.delete();

    if (collectDebug) {
      addStage('refine_warped', 'Refinement: Warped (Straightened)', matToImageData(refinedMat));
    }

    return { refined: refinedMat };
  } catch (error) {
    console.error('Error in refineWarpedCard:', error);
    return { refined: null };
  }
}

/**
 * Ensures the image is in portrait orientation
 */
export function getVerticalImageData(imageData: ImageData): ImageData {
  const { width, height } = imageData;
  
  // Check if the image is already in portrait mode (taller than wide)
  if (height >= width) {
    return imageData; // Already vertical, return as is
  }
  
  // Create a canvas element to perform the rotation
  const canvas = new OffscreenCanvas(height, width);
  const ctx = canvas.getContext('2d');
  
  if (!ctx) {
    throw new Error('Could not get canvas context');
  }
  
  // Put original image data onto a temporary canvas
  const tempCanvas = new OffscreenCanvas(width, height);
  tempCanvas.width = width;
  tempCanvas.height = height;
  const tempCtx = tempCanvas.getContext('2d');
  
  if (!tempCtx) {
    throw new Error('Could not get temporary canvas context');
  }
  
  tempCtx.putImageData(imageData, 0, 0);
  
  // Set transformation for 90° rotation
  ctx.translate(0, width);
  ctx.rotate(-Math.PI / 2);
  
  // Draw the image with rotation
  ctx.drawImage(tempCanvas, 0, 0);
  
  // Reset transformation matrix
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  
  // Return the rotated image data
  return ctx.getImageData(0, 0, height, width);
}

/**
 * Process card image using complete OpenCV pipeline
 * @param sourceImageData - Raw image data containing a card
 * @param mask - Required mask data for segmentation (provided by Detection objects)
 * @returns Cleaned, perspective-corrected card image or null if processing fails
 */
export function processCardImage(
  sourceImageData: ImageData,
  mask?: Mask,
  options: ProcessCardImageOptions = {}
): ProcessCardImageResult {
  const collectDebug = Boolean(options.collectDebug);
  const debugStages: DebugImageStage[] = [];
  const rawClone = collectDebug ? cloneImageData(sourceImageData) : null;

  const stageBaseTime = collectDebug ? now() : 0;
  let lastStageTime = stageBaseTime;
  let hasRecordedStage = false;

  const addStage = (key: string, label: string, image: ImageData) => {
    if (!collectDebug) {
      return;
    }

    const current = now();
    const durationMs = hasRecordedStage ? current - lastStageTime : 0;
    const elapsedMs = current - stageBaseTime;

    debugStages.push({
      key,
      label,
      imageData: image,
      durationMs: Math.max(0, durationMs),
      elapsedMs: Math.max(0, elapsedMs),
    });

    hasRecordedStage = true;
    lastStageTime = current;
  };

  if (collectDebug && rawClone) {
    addStage('raw', 'Raw Detection', rawClone);
  }

  const buildResult = (
    finalImage: ImageData | null,
    meta: { reason?: string; stage?: string; message?: string } = {},
    recognitionImage?: ImageData | null
  ): ProcessCardImageResult => {
    const base: ProcessCardImageResult = {
      finalImage,
      recognitionImage,
      ...(meta.reason ? { failureReason: meta.reason } : {}),
      ...(meta.stage ? { failureStage: meta.stage } : {}),
      ...(meta.message ? { failureMessage: meta.message } : {}),
    };

    if (!collectDebug || !rawClone) {
      return base;
    }

    return {
      ...base,
      debug: {
        rawImage: rawClone,
        stages: debugStages,
      },
    };
  };

  let finalImage: ImageData | null = null;
  let recognitionImage: ImageData | null = null;
  let failureMeta: { reason?: string; stage?: string; message?: string } | undefined;

  const sourceMat = cv.matFromImageData(sourceImageData);

  let boundaryMask: cv.Mat | null = null;

  try {
    let fittedCorners: Point2D[] | null = null;

    const tryMaskDrivenCorners = (): { corners: Point2D[]; mask: cv.Mat } | null => {
      if (!mask || !mask.data.length) {
        return null;
      }

      const binaryMask = createBinaryMask(mask, sourceMat.cols, sourceMat.rows);
      if (!binaryMask) {
        return null;
      }

      try {
        const kernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3));
        cv.morphologyEx(binaryMask, binaryMask, cv.MORPH_CLOSE, kernel);
        kernel.delete();

        if (collectDebug) {
          addStage('mask_binary', 'Mask (Binary)', matToImageData(binaryMask));
        }

        const contourResult = findBestContour(binaryMask);
        if (!contourResult.bestContour) {
          return null;
        }

        const rectangle = fitRectangleFromContour(
          contourResult.bestContour,
          binaryMask.cols,
          binaryMask.rows,
          'inverted'
        );

        const contourClone = contourResult.bestContour.clone();
        contourResult.bestContour.delete();

        if (!rectangle.fittedCorners) {
          contourClone.delete();
          return null;
        }

        const maskForAdjustment = binaryMask.clone();

        if (collectDebug) {
          const contourDebug = sourceMat.clone();
          cv.cvtColor(contourDebug, contourDebug, cv.COLOR_RGBA2RGB);
          const contourVector = new cv.MatVector();
          contourVector.push_back(contourClone);
          cv.drawContours(contourDebug, contourVector, -1, new cv.Scalar(0, 255, 0, 255), 2);
          addStage('mask_contour', 'Mask Contour', matToImageData(contourDebug));
          contourVector.delete();
          contourClone.delete();
          contourDebug.delete();
        } else {
          contourClone.delete();
        }

        return {
          corners: orderRectanglePoints(rectangle.fittedCorners),
          mask: maskForAdjustment,
        };
      } finally {
        binaryMask.delete();
      }
    };

    const maskFit = tryMaskDrivenCorners();
    if (maskFit) {
      fittedCorners = maskFit.corners;
      boundaryMask = maskFit.mask;
    }

    // Fail early if no mask-based contours were found
    if (!fittedCorners) {
      failureMeta = {
        reason: mask && mask.data.length ? 'mask_contour_failed' : 'no_mask_data',
        stage: 'contour_selection',
        message: mask && mask.data.length
          ? 'Unable to determine reliable card contour from mask'
          : 'Detection missing required mask data',
      };
      if (boundaryMask) {
        boundaryMask.delete();
        boundaryMask = null;
      }
      // Early exit - will be handled by the finally block and return at end
    } else {

    // Use averaging between corners-inside and edges-inside approaches for optimal fit
    // First rectangle: corners inside contour (current approach)
    const cornersInsideRect = fittedCorners;

    // Second rectangle: ensure all edge pixels stay inside contour
    const edgesInsideRect = shrinkRectangleToContour(cornersInsideRect, boundaryMask!, sourceMat.cols, sourceMat.rows);

    // Average between the two approaches for balanced fit
    const averagedCorners = cornersInsideRect.map((corner, i) => ({
      x: (corner.x + edgesInsideRect[i].x) / 2,
      y: (corner.y + edgesInsideRect[i].y) / 2,
    }));

    // Expand by 3% to avoid cutting card edges
    const centerPoint = averagedCorners.reduce<Point2D>(
      (acc, pt) => ({ x: acc.x + pt.x / 4, y: acc.y + pt.y / 4 }),
      { x: 0, y: 0 }
    );
    fittedCorners = averagedCorners.map((corner) => {
      const offset = subtractPoints(corner, centerPoint);
      return {
        x: clampValue(centerPoint.x + offset.x * 1.03, 0, sourceMat.cols - 1),
        y: clampValue(centerPoint.y + offset.y * 1.03, 0, sourceMat.rows - 1),
      };
    });

    if (collectDebug) {
      const rectangleDebug = sourceMat.clone();
      cv.cvtColor(rectangleDebug, rectangleDebug, cv.COLOR_RGBA2RGB);
      const cornerData = fittedCorners.flatMap((corner) => [Math.round(corner.x), Math.round(corner.y)]);
      const polyPoints = cv.matFromArray(4, 1, cv.CV_32SC2, cornerData);
      const polyVector = new cv.MatVector();
      polyVector.push_back(polyPoints);
      cv.polylines(rectangleDebug, polyVector, true, new cv.Scalar(255, 0, 0, 255), 2);
      addStage('fitted_rectangle', 'Fitted Rectangle (mask-based)', matToImageData(rectangleDebug));
      polyVector.delete();
      polyPoints.delete();
      rectangleDebug.delete();
    }

    const shrinkAmount = CARD_PROCESSING_CONSTANTS.CORNER_SHRINK_PX;
    let workingCorners = fittedCorners;

    if (shrinkAmount > 1e-6) {
      const center = fittedCorners.reduce<Point2D>(
        (acc, corner) => ({ x: acc.x + corner.x / 4, y: acc.y + corner.y / 4 }),
        { x: 0, y: 0 }
      );

      const shrunkCorners = fittedCorners.map(corner => {
        const distance = Math.max(1e-3, distanceBetweenPoints(corner, center));
        const factor = Math.min(1, shrinkAmount / distance);
        return {
          x: corner.x + (center.x - corner.x) * factor,
          y: corner.y + (center.y - corner.y) * factor,
        };
      });

      if (collectDebug) {
        const shrinkDebug = sourceMat.clone();
        cv.cvtColor(shrinkDebug, shrinkDebug, cv.COLOR_RGBA2RGB);

        for (const corner of fittedCorners) {
          cv.circle(shrinkDebug, new cv.Point(Math.round(corner.x), Math.round(corner.y)), 3, new cv.Scalar(255, 255, 0, 255), -1);
        }

        for (const corner of shrunkCorners) {
          cv.circle(shrinkDebug, new cv.Point(Math.round(corner.x), Math.round(corner.y)), 2, new cv.Scalar(0, 0, 255, 255), -1);
        }

        addStage('corner_shrunk', 'Corner Pre-shrink (Cyan: expanded, Red: shrunk)', matToImageData(shrinkDebug));
        shrinkDebug.delete();
      }

      workingCorners = shrunkCorners;
    }

    const fittedWidth = distanceBetweenPoints(workingCorners[0], workingCorners[1]);
    const fittedHeight = distanceBetweenPoints(workingCorners[0], workingCorners[3]);
    const isLandscape = fittedWidth > fittedHeight;

    let targetWidth: number;
    let targetHeight: number;
    let dstPointArray: number[];

    if (isLandscape) {
      targetWidth = CARD_PROCESSING_CONSTANTS.TARGET_HEIGHT;
      targetHeight = CARD_PROCESSING_CONSTANTS.TARGET_WIDTH;
      dstPointArray = [
        0, 0,
        targetWidth, 0,
        targetWidth, targetHeight,
        0, targetHeight
      ];
    } else {
      targetWidth = CARD_PROCESSING_CONSTANTS.TARGET_WIDTH;
      targetHeight = CARD_PROCESSING_CONSTANTS.TARGET_HEIGHT;
      dstPointArray = [
        0, 0,
        targetWidth, 0,
        targetWidth, targetHeight,
        0, targetHeight
      ];
    }

    const dstPoints = cv.matFromArray(4, 1, cv.CV_32FC2, dstPointArray);

    const srcPoints = cv.matFromArray(4, 1, cv.CV_32FC2, [
      workingCorners[0].x, workingCorners[0].y,
      workingCorners[1].x, workingCorners[1].y,
      workingCorners[2].x, workingCorners[2].y,
      workingCorners[3].x, workingCorners[3].y
    ]);

    const resultSize = new cv.Size(targetWidth, targetHeight);

    const transformMatrix = cv.getPerspectiveTransform(srcPoints, dstPoints);
    srcPoints.delete();
    dstPoints.delete();

    // Warp BOTH the original (for clean output) and masked (for recognition) versions
    // This eliminates white blob artifacts while maintaining hash consistency

    // 1. Warp the original unmasked image (for clean final output)
    const cleanResultMat = new cv.Mat();
    cv.warpPerspective(
      sourceMat,  // Original, NOT masked - prevents white blobs
      cleanResultMat,
      transformMatrix,
      resultSize,
      cv.INTER_LINEAR,
      cv.BORDER_REPLICATE,
      new cv.Scalar()
    );

    if (collectDebug) {
      addStage('warped_clean', 'Warped Clean (Original)', matToImageData(cleanResultMat));
    }

    // 2. Warp the masked version (for recognition/hashing consistency)
    let recognitionResultMat: cv.Mat;
    let maskedSource: cv.Mat | null = null;

    if (boundaryMask) {
      // Create masked source with white background for recognition
      maskedSource = new cv.Mat(sourceMat.rows, sourceMat.cols, sourceMat.type(), [255, 255, 255, 255]);
      sourceMat.copyTo(maskedSource, boundaryMask);

      if (collectDebug) {
        addStage('pre_warp_masked', 'Pre-Warp: Masked Source', matToImageData(maskedSource));
      }

      recognitionResultMat = new cv.Mat();
      cv.warpPerspective(
        maskedSource,
        recognitionResultMat,
        transformMatrix,
        resultSize,
        cv.INTER_LINEAR,
        cv.BORDER_REPLICATE,
        new cv.Scalar()
      );

      maskedSource.delete();

      if (collectDebug) {
        addStage('warped_recognition', 'Warped Recognition (Masked)', matToImageData(recognitionResultMat));
      }
    } else {
      // No mask available, use clean version for both
      recognitionResultMat = cleanResultMat;
    }

    transformMatrix.delete();

    // 3. Apply contour-based refinement to the clean version
    let refinedCleanMat = cleanResultMat;
    const refineCleanSuccess = refineWarpedCard(refinedCleanMat, collectDebug, addStage);

    if (refineCleanSuccess.refined) {
      refinedCleanMat = refineCleanSuccess.refined;
      cleanResultMat.delete();
    }

    const cleanWarpedImageData = matToImageData(refinedCleanMat);
    refinedCleanMat.delete();

    const finalCleanImageData = getVerticalImageData(cleanWarpedImageData);
    if (collectDebug) {
      addStage('processed_clean', 'Processed Clean (Final)', cloneImageData(finalCleanImageData));
    }

    // 4. Apply contour-based refinement to the recognition version (if different from clean)
    if (boundaryMask && recognitionResultMat !== cleanResultMat) {
      let refinedRecognitionMat = recognitionResultMat;
      const refineRecognitionSuccess = refineWarpedCard(refinedRecognitionMat, false, addStage);

      if (refineRecognitionSuccess.refined) {
        refinedRecognitionMat = refineRecognitionSuccess.refined;
        recognitionResultMat.delete();
      }

      const recognitionWarpedImageData = matToImageData(refinedRecognitionMat);
      refinedRecognitionMat.delete();

      recognitionImage = getVerticalImageData(recognitionWarpedImageData);
    }

    // Set final outputs
    finalImage = finalCleanImageData;
    }
  } catch (error) {
    console.error('Error in processCardImage:', error);
    failureMeta = {
      reason: 'exception',
      stage: 'image_cleaning',
      message: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (boundaryMask) {
      boundaryMask.delete();
      boundaryMask = null;
    }
    sourceMat.delete();
  }

  if (finalImage) {
    return buildResult(finalImage, {}, recognitionImage);
  }

  return buildResult(null, failureMeta ?? {
    reason: 'unknown',
    stage: 'image_cleaning',
    message: 'Card cleaning pipeline returned no result',
  }, null);
}

/**
 * Rectify a card from four detected corners (a pose-head detection's `quad`)
 * instead of from a mask. The sibling of `processCardImage`, not a mode of
 * it: `processCardImage` stays mask-only.
 *
 * The warp is a plain perspective transform to the same
 * `TARGET_WIDTH x TARGET_HEIGHT` target the mask path uses (landscape quads
 * get the swapped target and are then rotated upright by
 * `getVerticalImageData`, exactly as there), with `INTER_LINEAR` and
 * `BORDER_REPLICATE`. It deliberately does not run `refineWarpedCard` and
 * does not mask the source onto white: the offline measurement this path is
 * being compared on was of a plain warp, and refining or masking would
 * measure something else. `finalImage` and `recognitionImage` are therefore
 * the same image.
 *
 * Corners are re-ordered with `orderRectanglePoints` regardless of the order
 * they arrive in (the detector already canonicalises, but the recognizer
 * should not depend on who built the quad), and a quad with a repeated or
 * non-finite corner fails with `invalid_quad` rather than producing a
 * singular transform.
 */
export function warpQuadToCard(
  sourceImageData: ImageData,
  quad: readonly Point2D[],
  options: ProcessCardImageOptions = {}
): ProcessCardImageResult {
  const collectDebug = Boolean(options.collectDebug);
  const debugStages: DebugImageStage[] = [];
  const rawClone = collectDebug ? cloneImageData(sourceImageData) : null;

  const stageBaseTime = collectDebug ? now() : 0;
  let lastStageTime = stageBaseTime;
  let hasRecordedStage = false;

  const addStage = (key: string, label: string, image: ImageData) => {
    if (!collectDebug) {
      return;
    }

    const current = now();
    const durationMs = hasRecordedStage ? current - lastStageTime : 0;
    const elapsedMs = current - stageBaseTime;

    debugStages.push({
      key,
      label,
      imageData: image,
      durationMs: Math.max(0, durationMs),
      elapsedMs: Math.max(0, elapsedMs),
    });

    hasRecordedStage = true;
    lastStageTime = current;
  };

  if (collectDebug && rawClone) {
    addStage('raw', 'Raw Detection', rawClone);
  }

  const buildResult = (
    finalImage: ImageData | null,
    meta: { reason?: string; stage?: string; message?: string } = {}
  ): ProcessCardImageResult => {
    const base: ProcessCardImageResult = {
      finalImage,
      recognitionImage: finalImage,
      ...(meta.reason ? { failureReason: meta.reason } : {}),
      ...(meta.stage ? { failureStage: meta.stage } : {}),
      ...(meta.message ? { failureMessage: meta.message } : {}),
    };

    if (!collectDebug || !rawClone) {
      return base;
    }

    return {
      ...base,
      debug: {
        rawImage: rawClone,
        stages: debugStages,
      },
    };
  };

  const corners = toOrderedQuad(quad.map((corner) => ({ x: corner.x, y: corner.y })));
  if (!corners) {
    return buildResult(null, {
      reason: 'invalid_quad',
      stage: 'quad_validation',
      message: 'Quad must have four distinct finite corners',
    });
  }

  let finalImage: ImageData | null = null;
  let failureMeta: { reason?: string; stage?: string; message?: string } | undefined;

  // Every Mat is declared up front and deleted in `finally`, whatever path
  // the body takes: a leaked Mat in a worker is a slow memory death.
  const sourceMat = cv.matFromImageData(sourceImageData);
  let srcPoints: cv.Mat | null = null;
  let dstPoints: cv.Mat | null = null;
  let transformMatrix: cv.Mat | null = null;
  let resultMat: cv.Mat | null = null;
  let quadDebug: cv.Mat | null = null;
  let polyPoints: cv.Mat | null = null;
  let polyVector: cv.MatVector | null = null;

  try {
    if (collectDebug) {
      quadDebug = sourceMat.clone();
      cv.cvtColor(quadDebug, quadDebug, cv.COLOR_RGBA2RGB);
      const cornerData = corners.flatMap((corner) => [Math.round(corner.x), Math.round(corner.y)]);
      polyPoints = cv.matFromArray(4, 1, cv.CV_32SC2, cornerData);
      polyVector = new cv.MatVector();
      polyVector.push_back(polyPoints);
      cv.polylines(quadDebug, polyVector, true, new cv.Scalar(255, 0, 0, 255), 2);
      addStage('quad', 'Detected Quad (pose corners)', matToImageData(quadDebug));
    }

    // Same landscape rule and target as the mask path (processCardImage).
    const quadWidth = distanceBetweenPoints(corners[0], corners[1]);
    const quadHeight = distanceBetweenPoints(corners[0], corners[3]);
    const isLandscape = quadWidth > quadHeight;

    const targetWidth = isLandscape ? CARD_PROCESSING_CONSTANTS.TARGET_HEIGHT : CARD_PROCESSING_CONSTANTS.TARGET_WIDTH;
    const targetHeight = isLandscape ? CARD_PROCESSING_CONSTANTS.TARGET_WIDTH : CARD_PROCESSING_CONSTANTS.TARGET_HEIGHT;

    dstPoints = cv.matFromArray(4, 1, cv.CV_32FC2, [
      0, 0,
      targetWidth, 0,
      targetWidth, targetHeight,
      0, targetHeight
    ]);

    srcPoints = cv.matFromArray(4, 1, cv.CV_32FC2, [
      corners[0].x, corners[0].y,
      corners[1].x, corners[1].y,
      corners[2].x, corners[2].y,
      corners[3].x, corners[3].y
    ]);

    transformMatrix = cv.getPerspectiveTransform(srcPoints, dstPoints);

    resultMat = new cv.Mat();
    cv.warpPerspective(
      sourceMat,
      resultMat,
      transformMatrix,
      new cv.Size(targetWidth, targetHeight),
      cv.INTER_LINEAR,
      cv.BORDER_REPLICATE,
      new cv.Scalar()
    );

    const warpedImageData = matToImageData(resultMat);
    if (collectDebug) {
      addStage('warped', 'Warped (quad, unrefined)', cloneImageData(warpedImageData));
    }

    finalImage = getVerticalImageData(warpedImageData);
  } catch (error) {
    console.error('Error in warpQuadToCard:', error);
    failureMeta = {
      reason: 'exception',
      stage: 'quad_warp',
      message: error instanceof Error ? error.message : String(error),
    };
  } finally {
    polyVector?.delete();
    polyPoints?.delete();
    quadDebug?.delete();
    resultMat?.delete();
    transformMatrix?.delete();
    srcPoints?.delete();
    dstPoints?.delete();
    sourceMat.delete();
  }

  if (finalImage) {
    return buildResult(finalImage);
  }

  return buildResult(null, failureMeta ?? {
    reason: 'unknown',
    stage: 'quad_warp',
    message: 'Quad warp returned no result',
  });
}
