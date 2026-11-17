import type { Detection, Mask, OrientedBox, Point } from './detection-types';

/** Keep mask fitting bounded even when the camera supplies a large crop. */
const SAMPLE_SIZE = 48;

const cross = (a: Point, b: Point, c: Point) =>
  (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);

function convexHull(points: Point[]): Point[] {
  const sorted = points.slice().sort((a, b) => a.x - b.x || a.y - b.y);
  const half = (items: Point[]) => {
    const hull: Point[] = [];
    for (const point of items) {
      while (hull.length > 1 && cross(hull[hull.length - 2], hull[hull.length - 1], point) <= 0) hull.pop();
      hull.push(point);
    }
    hull.pop();
    return hull;
  };
  return [...half(sorted), ...half(sorted.slice().reverse())];
}

/** Minimum-area enclosing rectangle; works for masks and perspective pose quads. */
function fitPoints(points: Point[], padding = 0): OrientedBox | undefined {
  if (points.some((p) => !Number.isFinite(p.x) || !Number.isFinite(p.y))) return;
  const hull = convexHull(points);
  if (hull.length < 3) return;
  let best: OrientedBox | undefined;
  let bestArea = Infinity;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i], b = hull[(i + 1) % hull.length];
    const angle = Math.atan2(b.y - a.y, b.x - a.x);
    const cos = Math.cos(angle), sin = Math.sin(angle);
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const point of hull) {
      const x = point.x * cos + point.y * sin;
      const y = -point.x * sin + point.y * cos;
      minX = Math.min(minX, x); maxX = Math.max(maxX, x);
      minY = Math.min(minY, y); maxY = Math.max(maxY, y);
    }
    const width = maxX - minX, height = maxY - minY;
    if (width * height >= bestArea) continue;
    bestArea = width * height;
    const x = (minX + maxX) / 2, y = (minY + maxY) / 2;
    // A canonical short/long axis avoids 90-degree flips between equal fits.
    let rotation = width <= height ? angle : angle + Math.PI / 2;
    rotation = ((rotation + Math.PI / 2 + Math.PI * 2) % Math.PI) - Math.PI / 2;
    best = {
      centerX: x * cos - y * sin, centerY: x * sin + y * cos,
      width: Math.min(width, height) + padding * 2,
      height: Math.max(width, height) + padding * 2,
      angle: rotation,
    };
  }
  return best && best.width > 1 && best.height > 1 ? best : undefined;
}

/**
 * Runs once per detection in the detector worker, using the mask already
 * needed for recognition. At most 48 x 48 reads, no tensors, OpenCV, canvas
 * readback or full-resolution contour pass. Disconnected mask specks are
 * ignored; only the largest connected component contributes to the fit.
 */
export function fitDetectionOutline(mask?: Mask, quad?: readonly Point[]): OrientedBox | undefined {
  if (!mask) return quad ? fitPoints([...quad]) : undefined;
  if (mask.width < 2 || mask.height < 2 || mask.data.length < mask.width * mask.height) return;
  const cols = Math.min(SAMPLE_SIZE, mask.width), rows = Math.min(SAMPLE_SIZE, mask.height);
  const stepX = mask.width / cols, stepY = mask.height / rows;
  const cells = new Uint8Array(cols * rows);
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      cells[y * cols + x] = mask.data[Math.floor((y + 0.5) * stepY) * mask.width + Math.floor((x + 0.5) * stepX)] >= 0.5 ? 1 : 0;
    }
  }
  const queue = new Int32Array(cells.length);
  let largest: number[] = [];
  for (let start = 0; start < cells.length; start++) {
    if (!cells[start]) continue;
    let head = 0, tail = 1;
    queue[0] = start; cells[start] = 0;
    while (head < tail) {
      const at = queue[head++], x = at % cols;
      for (const next of [x > 0 ? at - 1 : -1, x + 1 < cols ? at + 1 : -1, at - cols, at + cols]) {
        if (next < 0 || next >= cells.length || !cells[next]) continue;
        cells[next] = 0; queue[tail++] = next;
      }
    }
    if (tail > largest.length) largest = Array.from(queue.subarray(0, tail));
  }
  if (largest.length < 16) return;
  // Only row endpoints can belong to the convex hull: at most 96 points.
  const left = new Int32Array(rows).fill(cols), right = new Int32Array(rows).fill(-1);
  for (const at of largest) {
    const y = Math.floor(at / cols), x = at % cols;
    left[y] = Math.min(left[y], x); right[y] = Math.max(right[y], x);
  }
  const points: Point[] = [];
  for (let y = 0; y < rows; y++) {
    if (right[y] < 0) continue;
    points.push({ x: (left[y] + 0.5) * stepX, y: (y + 0.5) * stepY });
    if (right[y] !== left[y]) points.push({ x: (right[y] + 0.5) * stepX, y: (y + 0.5) * stepY });
  }
  // Restore the half-cell margin lost by fitting sample centres.
  const fit = fitPoints(points, Math.max(stepX, stepY) / 2);
  if (!fit || fit.width / fit.height < 0.3) return;
  const fill = largest.length * stepX * stepY / (fit.width * fit.height);
  return fill >= 0.55 ? fit : undefined;
}

/** Uniform frame/crop/display transform. Keep the angle and true rectangle. */
export function transformOutline(box: OrientedBox, scale: number, offsetX: number, offsetY: number): OrientedBox {
  return { ...box, centerX: box.centerX * scale + offsetX, centerY: box.centerY * scale + offsetY,
    width: box.width * scale, height: box.height * scale };
}

export function detectionOutline(detection: Pick<Detection, 'bbox' | 'outline'>): OrientedBox {
  const { bbox, outline } = detection;
  return outline ?? { centerX: bbox.x + bbox.width / 2, centerY: bbox.y + bbox.height / 2,
    width: bbox.width, height: bbox.height, angle: 0 };
}
