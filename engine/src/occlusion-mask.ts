import type { Point } from './detection-types';

/**
 * Paint over the part of a card that other cards cover.
 *
 * A card half under another one, warped from its own four corners, is half
 * the card on top: the learned recognizer then names the card on top, which is
 * the commonest wrong name on a table. Painting what the covering cards hide
 * in the mean colour of what still shows leaves only this card's own pixels.
 * Measured on a synthetic occlusion bench (the Riftbound model): at
 * 45% covered 80 -> 92% named, at 60% 19 -> 47% named with wrong names down
 * from 43% to 1.4%, and a stack of copies of one card still named (ruling the
 * top card's NAME out instead loses every such stack).
 *
 * `quad` is the card's outline and `occluders` the covering cards' outlines,
 * all in `image` coordinates. Each occluder is grown by `grow` pixels around
 * its centre, because a detector's corner is a few pixels off and an
 * unpainted sliver of the card on top is still a strong signal. Returns a new
 * ImageData; `image` is never modified. With no occluder touching the card,
 * returns `image` itself.
 */
export function paintOccluded(image: ImageData, quad: readonly Point[], occluders: readonly (readonly Point[])[], grow = 2): ImageData {
  const shapes = occluders.filter((polygon) => polygon.length >= 3).map((polygon) => expand(polygon, grow));
  if (!shapes.length) return image;
  const { width, height, data } = image;
  let x0 = width, y0 = height, x1 = 0, y1 = 0;
  for (const p of quad) {
    x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y);
  }
  x0 = Math.max(0, Math.floor(x0)); y0 = Math.max(0, Math.floor(y0));
  x1 = Math.min(width - 1, Math.ceil(x1)); y1 = Math.min(height - 1, Math.ceil(y1));

  // One pass to classify, one to paint: covered pixels of the card get the
  // mean of its uncovered ones (the warp samples a little outside the quad,
  // so covered pixels outside it are painted too).
  const covered = new Uint8Array(width * height);
  const sum = [0, 0, 0];
  let shown = 0;
  let hidden = 0;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const point = { x: x + 0.5, y: y + 0.5 };
      const i = y * width + x;
      if (shapes.some((shape) => inside(point, shape))) {
        covered[i] = 1;
        hidden++;
      } else if (inside(point, quad)) {
        sum[0] += data[i * 4]!; sum[1] += data[i * 4 + 1]!; sum[2] += data[i * 4 + 2]!;
        shown++;
      }
    }
  }
  if (!hidden || !shown) return image;
  const out = new Uint8ClampedArray(data);
  const mean = sum.map((s) => Math.round(s / shown));
  for (let i = 0; i < covered.length; i++) {
    if (!covered[i]) continue;
    out[i * 4] = mean[0]!; out[i * 4 + 1] = mean[1]!; out[i * 4 + 2] = mean[2]!;
  }
  return new ImageData(out, width, height);
}

/** The share of `quad` (0-1) that `other` covers, by sampling a 16x16 grid across the quad. */
export function coveredShare(quad: readonly Point[], other: readonly Point[]): number {
  const [a, b, c, d] = quad as [Point, Point, Point, Point];
  let hit = 0;
  const n = 16;
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const u = (i + 0.5) / n, v = (j + 0.5) / n;
      // bilinear point inside the (convex) quad
      const top = { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u };
      const bottom = { x: d.x + (c.x - d.x) * u, y: d.y + (c.y - d.y) * u };
      if (inside({ x: top.x + (bottom.x - top.x) * v, y: top.y + (bottom.y - top.y) * v }, other)) hit++;
    }
  }
  return hit / (n * n);
}

function expand(polygon: readonly Point[], grow: number): Point[] {
  const cx = polygon.reduce((s, p) => s + p.x, 0) / polygon.length;
  const cy = polygon.reduce((s, p) => s + p.y, 0) / polygon.length;
  return polygon.map((p) => {
    const dx = p.x - cx, dy = p.y - cy, length = Math.hypot(dx, dy) || 1;
    return { x: p.x + (dx / length) * grow, y: p.y + (dy / length) * grow };
  });
}

function inside(point: Point, polygon: readonly Point[]): boolean {
  let hit = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i]!, b = polygon[j]!;
    if (a.y > point.y !== b.y > point.y && point.x < ((b.x - a.x) * (point.y - a.y)) / (b.y - a.y) + a.x) hit = !hit;
  }
  return hit;
}
