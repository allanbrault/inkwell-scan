/**
 * Content-version tags for card image URLs.
 *
 * Card images are published at stable keys (`/lorcana/en/full/14-59.webp`) that
 * the CDN and browsers cache for a year, so a revised image at the same key
 * keeps serving the old pixels until every cache is purged by hand. Instead of
 * renaming ~30k objects, every image URL in `cards_all.json` /
 * `coconut_cards.json` carries a `?v=<8 hex>` derived from the image's source
 * content (the `image-source-manifest.json` value, whose upstream filename
 * embeds a content SHA). An unchanged image keeps its exact URL forever; a
 * revised one gets a new URL the moment the manifest changes, which busts the
 * edge cache (the cache key includes the query string) and every browser.
 *
 * Derived thumbnails are not tracked by the manifest, so they take the version
 * of the full image they are generated from. URLs the manifest does not know
 * (hand-written previews, missing translations) are returned untouched.
 */

import { createHash } from 'crypto';
import fs from 'fs/promises';
import path from 'path';

export type ImageSourceManifest = Record<string, string>;

export const IMAGE_MANIFEST_FILENAME = 'image-source-manifest.json';

/** Version tag for a manifest value: first 8 hex chars of its sha256. */
export function imageVersionTag(manifestValue: string): string {
  return createHash('sha256').update(manifestValue).digest('hex').slice(0, 8);
}

export async function loadImageVersionManifest(processedDataDir: string): Promise<ImageSourceManifest | null> {
  try {
    const raw = await fs.readFile(path.join(processedDataDir, IMAGE_MANIFEST_FILENAME), 'utf-8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as ImageSourceManifest) : null;
  } catch {
    return null;
  }
}

const CARD_IMAGE_PATH = /^\/[^/]+\/images\/cards\/(.+)\.webp$/i;

/**
 * Manifest keys to try for a card image path, most specific first:
 * `/lorcana/images/cards/en/thumbnail-silver/13-74.webp` →
 * `cards/en/thumbnail-silver/13-74.jpg`, then `cards/en/full-silver/13-74.jpg`.
 */
export function manifestKeysForImagePath(imagePath: string): string[] {
  const m = CARD_IMAGE_PATH.exec(imagePath);
  if (!m) return [];
  const rel = m[1];
  const keys = [`cards/${rel}.jpg`];
  const thumb = /^(.*\/)thumbnail(-[^/]+)?\/([^/]+)$/.exec(rel);
  if (thumb) keys.push(`cards/${thumb[1]}full${thumb[2] ?? ''}/${thumb[3]}.jpg`);
  return keys;
}

/** `/lorcana/images/cards/en/full/14-59.webp` → the same path + `?v=<tag>` when the manifest knows the image. */
export function versionedImagePath(imagePath: string, manifest: ImageSourceManifest | null): string {
  if (!imagePath || !manifest) return imagePath;
  const bare = imagePath.split('?')[0];
  for (const key of manifestKeysForImagePath(bare)) {
    const value = manifest[key];
    if (value) return `${bare}?v=${imageVersionTag(value)}`;
  }
  return imagePath;
}

const IMAGE_URL_FIELDS = [
  'image_url',
  'image_small_url',
  'settings_thumbnail_url',
  'foil_mask_url',
  'foil_top_layer_mask_url',
] as const;

interface TranslationWithImages {
  [field: string]: unknown;
  variant_images?: Record<string, { image_url: string; image_small_url: string }>;
}

interface CardWithTranslations {
  translations?: Record<string, TranslationWithImages | undefined>;
}

/**
 * Stamp `?v=` onto every image URL of every translation (in place). Returns the
 * number of URLs that received a tag.
 */
export function stampImageVersions(cards: CardWithTranslations[], manifest: ImageSourceManifest | null): number {
  if (!manifest) return 0;
  let stamped = 0;
  const stamp = (holder: Record<string, unknown>, field: string) => {
    const value = holder[field];
    if (typeof value !== 'string' || !value) return;
    const next = versionedImagePath(value, manifest);
    if (next !== value) {
      holder[field] = next;
      stamped++;
    }
  };
  for (const card of cards) {
    for (const translation of Object.values(card.translations ?? {})) {
      if (!translation) continue;
      for (const field of IMAGE_URL_FIELDS) stamp(translation, field);
      for (const variant of Object.values(translation.variant_images ?? {})) {
        stamp(variant, 'image_url');
        stamp(variant, 'image_small_url');
      }
    }
  }
  return stamped;
}
