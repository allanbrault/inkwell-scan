/**
 * Where a card's language shows, as fractions of the card, plus the canonical
 * sizes everything in `card-language/` works at.
 *
 * ## Two frames, one border apart
 *
 * The reference scans (`public/lorcana/images/cards/<lang>/thumbnail/<id>.webp`,
 * 440x614) are trimmed at the printed frame: the black border a physical card
 * carries is not in them. The quad the detector produces is the card's
 * physical outline, so a quad warp *does* include that border. The panel
 * boxes below are written in the **borderless** frame — the reference's — and
 * `detect-language.ts` maps them into the rectified card by first trimming
 * `CARD_BORDER` off each edge. The border is a physical constant of the
 * product (about 2.2 mm on a 63 x 88 mm card), but the detector's quad is not
 * pixel-exact, so a small set of inset candidates is tried and the best
 * alignment wins.
 *
 * ## The language panel
 *
 * Everything under the artwork: name banner, subtitle, type line, rules box,
 * flavour text. The art above it is identical in every language, so it would
 * only dilute the comparison, and the footer alone is a 6 px line that no
 * resolution the scanner works at can separate. The panel as a whole is what
 * differs between languages — line breaks, word lengths, keyword badges, the
 * script itself — and it differs at every resolution, which is the property
 * the template match relies on.
 *
 * ## The name band
 *
 * The top of the panel — name, subtitle and type line — is read a second
 * time at its own, finer resolution. It is the largest text on the card
 * and the first thing a translation changes (a subtitle is always
 * translated, an action's name nearly always, the type line's words are a
 * fixed vocabulary per language), so on a frame where the rules text has
 * blurred into grey stripes the band alone often settles the language. It
 * is scored first; the whole panel is the second opinion (`detect-language.ts`).
 *
 * ## Locations
 *
 * A location is physically landscape. The quad warp turns a landscape card 90
 * degrees counter-clockwise into the canonical portrait (`warp.ts` step 3),
 * and the stored reference scan is turned the same way — verified on 3-32 and
 * 5-33 — so a location is matched in the same portrait frame as everything
 * else. Its panel is simply somewhere else: the right half of the sideways
 * card, which is the lower half of the landscape one. The top-right corner
 * (the lore badge) and the strip beyond the rules box (the vertical artist and
 * copyright line) are left out.
 */

import type { CardLayout, OcrImage } from './types';

/**
 * Canonical rectified card width. Twice the width the recognition path warps
 * to (`CARD_PROCESSING_CONSTANTS.TARGET_WIDTH` is 240), which leaves room for
 * the alignment search to move in whole pixels that are still small
 * fractions of a text line.
 */
export const CARD_WIDTH = 480;

/**
 * Canonical rectified card height. 480 * 167 / 120 = 668 exactly, the same
 * 120/167 card aspect as `CARD_PROCESSING_CONSTANTS.CARD_ASPECT_RATIO` in
 * `opencv-card-processing.ts`. It is restated here rather than imported
 * because importing that module pulls opencv-js into every consumer, and
 * `card-language/` is deliberately free of it; `regions.test.ts` asserts the
 * ratio.
 */
export const CARD_HEIGHT = 668;

/**
 * A box in fractions of the card: origin at the top-left corner, `x + width`
 * and `y + height` at most 1.
 */
export interface FractionBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The panel's template resolution for a layout. */
export interface ProfileSize {
  width: number;
  height: number;
}

/**
 * The language panel per layout, in the borderless frame (see the module
 * header). Measured on the reference scans:
 *
 * | layout   | feature                       | measured (fractions)   |
 * |----------|-------------------------------|------------------------|
 * | portrait | name banner top               | y 0.537                |
 * | portrait | rules box bottom              | y 0.928                |
 * | portrait | artist line (excluded)        | y 0.935 - 0.956        |
 * | portrait | frame inner edge              | x 0.034 / 0.966        |
 * | location | lore badge (excluded)         | y < 0.13, x 0.50-0.62  |
 * | location | name banner + rules box       | x 0.49 - 0.96          |
 * | location | vertical credit (excluded)    | x > 0.955              |
 */
export const LANGUAGE_PANEL: Record<CardLayout, FractionBox> = {
  portrait: { x: 0.04, y: 0.535, width: 0.92, height: 0.39 },
  location: { x: 0.5, y: 0.14, width: 0.455, height: 0.825 },
};

/**
 * Template resolution per layout, chosen to keep the panel's aspect and to
 * give each printed text line two to three template rows: enough to tell one
 * language's line breaks and word lengths from another's, coarse enough that
 * a template survives the blur and the quad error of a phone scan, and small
 * enough that every card in every language fits in one file the size of the
 * hash database (`profile-db.ts`). Measured, not guessed, on an offline bench
 * of reference scans degraded to phone-scan quality.
 */
export const PROFILE_SIZE: Record<CardLayout, ProfileSize> = {
  portrait: { width: 40, height: 24 },
  location: { width: 20, height: 50 },
};

/**
 * The name band per layout, in the borderless frame: the top of the language
 * panel, from the name banner down through the type line. Measured on the
 * reference scans:
 *
 * | layout   | feature                       | measured (fractions)   |
 * |----------|-------------------------------|------------------------|
 * | portrait | name banner top               | y 0.54                 |
 * | portrait | subtitle bottom               | y 0.62                 |
 * | portrait | type line                     | y 0.63 - 0.665         |
 * | portrait | rules box top (excluded)      | y 0.68                 |
 * | portrait | stat badges (characters only) | x 0.72 - 0.96          |
 * | location | name banner + type line       | x 0.50 - 0.655         |
 * | location | move-cost badge (excluded)    | y > 0.88, x 0.50-0.60  |
 *
 * A character's stat badges sit inside the portrait band. They are the same
 * in every language, so the template weights (`profile.ts`) discount them;
 * they are kept because they are the band's most stable furniture, which is
 * what the alignment refinement locks onto.
 */
export const NAME_BAND: Record<CardLayout, FractionBox> = {
  portrait: { x: 0.05, y: 0.54, width: 0.9, height: 0.13 },
  location: { x: 0.5, y: 0.14, width: 0.16, height: 0.74 },
};

/**
 * Template resolution of the name band per layout. Ten rows across three
 * printed lines (name, subtitle, type) is about three rows for the name and
 * two for the subtitle — enough to tell "Snow Queen" from "Reine des Neiges"
 * by where the words end, and coarse enough for a phone frame. A band
 * template is 100 bytes packed, a third of a panel template.
 */
export const BAND_PROFILE_SIZE: Record<CardLayout, ProfileSize> = {
  portrait: { width: 40, height: 10 },
  location: { width: 10, height: 40 },
};

/**
 * The physical black border as a fraction of the rectified card, per axis:
 * about 2.2 mm on a 63 x 88 mm card. What `detect-language.ts` trims off a
 * quad-warped card before the panel box is applied.
 */
export const CARD_BORDER = { x: 0.035, y: 0.025 } as const;

/**
 * Border insets the alignment search tries, as multiples of {@link CARD_BORDER}.
 * `0` covers a fixed-box crop or a scan that was already trimmed, `1` the
 * nominal quad warp, and the others a quad that landed a little inside or
 * outside the physical edge.
 */
export const INSET_CANDIDATES: readonly number[] = [0, 0.6, 1, 1.4];

/**
 * Which printed layout a card's type line implies.
 *
 * The Lorcana catalog stores types **lowercase** (`character`, `action`,
 * `item`, `location` — all rows), so a capitalized comparison was never
 * true. Case is folded and the value is trimmed; anything unrecognized
 * (including `undefined`) is `'portrait'`, which is what every non-location
 * Lorcana card prints.
 */
export function cardLayoutForType(type: string | undefined | null): CardLayout {
  return type?.trim().toLowerCase() === 'location' ? 'location' : 'portrait';
}

/** A box in pixels of some image, with real-valued edges. */
export interface PixelBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Map a fractional box into a pixel box of an image, optionally inside an
 * inner rectangle (the borderless card within a bordered one). `insetX` and
 * `insetY` are fractions of the full width / height trimmed off *each* edge.
 */
export function panelBox(
  box: FractionBox,
  width: number,
  height: number,
  insetX = 0,
  insetY = 0,
): PixelBox {
  const innerX = insetX * width;
  const innerY = insetY * height;
  const innerWidth = width - 2 * innerX;
  const innerHeight = height - 2 * innerY;
  return {
    x: innerX + box.x * innerWidth,
    y: innerY + box.y * innerHeight,
    width: box.width * innerWidth,
    height: box.height * innerHeight,
  };
}

/**
 * Where another fractional region lands, given where one already does.
 *
 * `placed` is `region` after the alignment search has moved and scaled it
 * (a border inset, a shift, an independent stretch per axis). Every such
 * move is an affine map of the borderless card, so the card's frame is
 * recovered from the placed box and `other` is read off that frame — which
 * is how the name band is found from the panel's winning placement without
 * a search of its own.
 */
export function mapRegion(region: FractionBox, placed: PixelBox, other: FractionBox): PixelBox {
  const scaleX = placed.width / region.width;
  const scaleY = placed.height / region.height;
  const originX = placed.x - region.x * scaleX;
  const originY = placed.y - region.y * scaleY;
  return {
    x: originX + other.x * scaleX,
    y: originY + other.y * scaleY,
    width: other.width * scaleX,
    height: other.height * scaleY,
  };
}

const clampInt = (value: number, min: number, max: number): number =>
  Math.min(Math.max(Math.round(value), min), max);

/**
 * Cut a fractional box out of an image, as pixels.
 *
 * Edges are rounded to whole pixels and clamped to the image, and the result
 * is always at least 1x1, so a box that is off the image yields a sliver
 * rather than an empty or out-of-bounds buffer. The pixels are copied: the
 * crop never aliases the source buffer, which matters because the source is
 * usually a transferred worker buffer with a shorter life than its crops.
 */
export function cropRegion(card: OcrImage, box: FractionBox): OcrImage {
  const maxX = Math.max(1, card.width);
  const maxY = Math.max(1, card.height);

  const x0 = clampInt(box.x * card.width, 0, maxX - 1);
  const y0 = clampInt(box.y * card.height, 0, maxY - 1);
  const x1 = Math.max(x0 + 1, clampInt((box.x + box.width) * card.width, 0, maxX));
  const y1 = Math.max(y0 + 1, clampInt((box.y + box.height) * card.height, 0, maxY));

  const width = x1 - x0;
  const height = y1 - y0;
  const out = new Uint8ClampedArray(width * height * 4);

  for (let y = 0; y < height; y++) {
    const srcStart = ((y0 + y) * card.width + x0) * 4;
    out.set(card.data.subarray(srcStart, srcStart + width * 4), y * width * 4);
  }

  return { data: out, width, height };
}
