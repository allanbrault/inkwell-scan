/**
 * Packed binary encoding of a game's card-language templates.
 *
 * One file per game, `/<game>/card_languages.bin`, holding for every card the
 * quantized language profiles (`profile.ts`) of each reference scan it has:
 * one of the whole language panel and one of the name band (`regions.ts`).
 * The recognition worker's hash database is the model: generated offline,
 * served by the host app beside the hash database, cached by the service
 * worker.
 *
 * Layout (little-endian):
 *
 *     u32  magic "IWLP"
 *     u16  format version
 *     u16  bits per template cell (TEMPLATE_BITS)
 *     u16  portrait panel width           u16 portrait panel height
 *     u16  location panel width           u16 location panel height
 *     u16  portrait band width            u16 portrait band height
 *     u16  location band width            u16 location band height
 *     u32  card count
 *     per card:
 *       u8   id length, then the id as ASCII
 *       u8   layout (0 portrait, 1 location)
 *       u8   language count
 *       2 bytes per language: the ISO 639-1 code as ASCII
 *       one packed panel template per language, in that order
 *       (`templateBytes(width * height)` each, four cells a byte)
 *       one packed band template per language, in that order
 *
 * Lorcana: 3,244 cards, about four languages each once the fallback copies
 * are dropped, 960 + 400 cells a portrait card at two bits — about 4.5 MB.
 *
 * Decoding is lazy on purpose. The worker keeps the byte buffer and an
 * index of card id -> offset, and dequantizes one card's templates when that
 * card is scanned; unpacking every template up front would cost 80 MB of
 * Float32 for a feature that touches one card at a time.
 *
 * Format version 2 added the band templates. The reader refuses a version
 * 1 file rather than guessing, and `game-assets.ts` puts the version in the
 * URL so a service worker that cached the old file cache-first hands back
 * the new one.
 *
 * This module is deliberately dependency-free and DOM-free: it is imported by
 * the offline generator (running in Bun) and by the
 * worker (running in a browser), and a single definition of the format is
 * the only thing that keeps those two from drifting.
 */

import { TEMPLATE_BITS, dequantizeProfile, packTemplate, templateBytes, unpackTemplate } from './profile';
import { BAND_PROFILE_SIZE, PROFILE_SIZE, type ProfileSize } from './regions';
import type { CardLayout } from './types';

/** File magic: "IWLP" — Inkwell Language Profiles. */
export const LANGUAGE_DB_MAGIC = 0x49574c50;
export const LANGUAGE_DB_FORMAT_VERSION = 2;

const HEADER_BYTES = 28;
const LAYOUTS: readonly CardLayout[] = ['portrait', 'location'];

export { templateBytes };

/** What the generator hands the encoder for one card. */
export interface EncodableCardTemplates {
  cardId: string;
  layout: CardLayout;
  /** Language code -> level codes from `quantizeProfile` of the panel, one per cell. */
  templates: Record<string, Uint8Array>;
  /** The same languages -> level codes of the name band. */
  bands: Record<string, Uint8Array>;
}

export interface EncodableLanguageDatabase {
  cards: EncodableCardTemplates[];
  /** Defaults to `PROFILE_SIZE`; recorded in the header so readers never assume. */
  sizes?: Record<CardLayout, ProfileSize>;
  /** Defaults to `BAND_PROFILE_SIZE`; recorded in the header likewise. */
  bandSizes?: Record<CardLayout, ProfileSize>;
}

/** One card's templates, ready to correlate against. */
export interface CardLanguageTemplates {
  cardId: string;
  layout: CardLayout;
  size: ProfileSize;
  bandSize: ProfileSize;
  /** Parallel to {@link profiles} and {@link bands}. */
  languages: string[];
  /** Normalized, unit-RMS panel profiles (see `profile.ts`). */
  profiles: Float32Array[];
  /** Normalized, unit-RMS name-band profiles. */
  bands: Float32Array[];
}

const encoder = new TextEncoder();
const decoder = new TextDecoder('ascii');

function assertAscii(value: string, what: string): Uint8Array {
  const bytes = encoder.encode(value);
  if (bytes.length !== value.length) throw new Error(`${what} must be ASCII: ${JSON.stringify(value)}`);
  return bytes;
}

export function encodeLanguageDatabase(database: EncodableLanguageDatabase): Uint8Array {
  const sizes = database.sizes ?? PROFILE_SIZE;
  const bandSizes = database.bandSizes ?? BAND_PROFILE_SIZE;
  const cardBlobs: Uint8Array[] = [];
  let total = HEADER_BYTES;

  for (const card of database.cards) {
    const idBytes = assertAscii(card.cardId, 'card id');
    if (idBytes.length === 0 || idBytes.length > 255) throw new Error(`card id out of range: ${card.cardId}`);
    const size = sizes[card.layout];
    const bandSize = bandSizes[card.layout];
    const cells = size.width * size.height;
    const bandCells = bandSize.width * bandSize.height;
    const packed = templateBytes(cells);
    const packedBand = templateBytes(bandCells);
    const languages = Object.keys(card.templates);
    if (languages.length > 255) throw new Error(`${card.cardId}: too many languages`);

    const blob = new Uint8Array(
      1 + idBytes.length + 1 + 1 + languages.length * 2 + languages.length * (packed + packedBand),
    );
    let offset = 0;
    blob[offset++] = idBytes.length;
    blob.set(idBytes, offset);
    offset += idBytes.length;
    blob[offset++] = LAYOUTS.indexOf(card.layout);
    blob[offset++] = languages.length;
    for (const language of languages) {
      const code = assertAscii(language, 'language code');
      if (code.length !== 2) throw new Error(`${card.cardId}: language code must be two letters: ${language}`);
      blob.set(code, offset);
      offset += 2;
    }
    for (const language of languages) {
      const template = card.templates[language];
      if (template.length !== cells) {
        throw new Error(`${card.cardId}/${language}: template has ${template.length} cells, expected ${cells}`);
      }
      blob.set(packTemplate(template), offset);
      offset += packed;
    }
    for (const language of languages) {
      const band = card.bands[language];
      if (!band) throw new Error(`${card.cardId}/${language}: no band template`);
      if (band.length !== bandCells) {
        throw new Error(`${card.cardId}/${language}: band template has ${band.length} cells, expected ${bandCells}`);
      }
      blob.set(packTemplate(band), offset);
      offset += packedBand;
    }
    cardBlobs.push(blob);
    total += blob.length;
  }

  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, LANGUAGE_DB_MAGIC, true);
  view.setUint16(4, LANGUAGE_DB_FORMAT_VERSION, true);
  view.setUint16(6, TEMPLATE_BITS, true);
  view.setUint16(8, sizes.portrait.width, true);
  view.setUint16(10, sizes.portrait.height, true);
  view.setUint16(12, sizes.location.width, true);
  view.setUint16(14, sizes.location.height, true);
  view.setUint16(16, bandSizes.portrait.width, true);
  view.setUint16(18, bandSizes.portrait.height, true);
  view.setUint16(20, bandSizes.location.width, true);
  view.setUint16(22, bandSizes.location.height, true);
  view.setUint32(24, database.cards.length, true);

  let offset = HEADER_BYTES;
  for (const blob of cardBlobs) {
    out.set(blob, offset);
    offset += blob.length;
  }
  return out;
}

interface CardEntry {
  offset: number;
  layout: CardLayout;
  languages: string[];
}

/**
 * A decoded database: the bytes plus an index, templates unpacked on demand.
 */
export class CardLanguageDatabase {
  readonly sizes: Record<CardLayout, ProfileSize>;
  readonly bandSizes: Record<CardLayout, ProfileSize>;
  readonly cardCount: number;
  private readonly bytes: Uint8Array;
  private readonly index = new Map<string, CardEntry>();

  private constructor(
    bytes: Uint8Array,
    sizes: Record<CardLayout, ProfileSize>,
    bandSizes: Record<CardLayout, ProfileSize>,
    cardCount: number,
  ) {
    this.bytes = bytes;
    this.sizes = sizes;
    this.bandSizes = bandSizes;
    this.cardCount = cardCount;
  }

  static decode(buffer: ArrayBuffer | Uint8Array): CardLanguageDatabase {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    if (bytes.length < HEADER_BYTES) throw new Error('card language database: truncated header');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint32(0, true) !== LANGUAGE_DB_MAGIC) throw new Error('card language database: bad magic');
    const version = view.getUint16(4, true);
    if (version !== LANGUAGE_DB_FORMAT_VERSION) {
      throw new Error(`card language database: unsupported format version ${version}`);
    }
    const bits = view.getUint16(6, true);
    if (bits !== TEMPLATE_BITS) {
      throw new Error(`card language database: ${bits} bits per cell does not match runtime ${TEMPLATE_BITS}`);
    }
    const sizes: Record<CardLayout, ProfileSize> = {
      portrait: { width: view.getUint16(8, true), height: view.getUint16(10, true) },
      location: { width: view.getUint16(12, true), height: view.getUint16(14, true) },
    };
    const bandSizes: Record<CardLayout, ProfileSize> = {
      portrait: { width: view.getUint16(16, true), height: view.getUint16(18, true) },
      location: { width: view.getUint16(20, true), height: view.getUint16(22, true) },
    };
    const cardCount = view.getUint32(24, true);

    const database = new CardLanguageDatabase(bytes, sizes, bandSizes, cardCount);
    let offset = HEADER_BYTES;
    for (let i = 0; i < cardCount; i++) {
      if (offset >= bytes.length) throw new Error('card language database: truncated');
      const idLength = bytes[offset++];
      const cardId = decoder.decode(bytes.subarray(offset, offset + idLength));
      offset += idLength;
      const layout = LAYOUTS[bytes[offset++]];
      if (!layout) throw new Error(`card language database: unknown layout for ${cardId}`);
      const languageCount = bytes[offset++];
      const languages: string[] = [];
      for (let l = 0; l < languageCount; l++) {
        languages.push(decoder.decode(bytes.subarray(offset, offset + 2)));
        offset += 2;
      }
      const cells = sizes[layout].width * sizes[layout].height;
      const bandCells = bandSizes[layout].width * bandSizes[layout].height;
      database.index.set(cardId, { offset, layout, languages });
      offset += languageCount * (templateBytes(cells) + templateBytes(bandCells));
      if (offset > bytes.length) throw new Error('card language database: truncated');
    }
    if (offset !== bytes.length) throw new Error('card language database: trailing bytes');
    return database;
  }

  has(cardId: string): boolean {
    return this.index.has(cardId);
  }

  /** The card's templates, dequantized, or null for a card the file does not know. */
  get(cardId: string): CardLanguageTemplates | null {
    const entry = this.index.get(cardId);
    if (!entry) return null;
    const size = this.sizes[entry.layout];
    const bandSize = this.bandSizes[entry.layout];
    const cells = size.width * size.height;
    const bandCells = bandSize.width * bandSize.height;
    const packed = templateBytes(cells);
    const packedBand = templateBytes(bandCells);
    const bandsStart = entry.offset + entry.languages.length * packed;
    const profiles: Float32Array[] = [];
    const bands: Float32Array[] = [];
    for (let i = 0; i < entry.languages.length; i++) {
      const start = entry.offset + i * packed;
      profiles.push(dequantizeProfile(unpackTemplate(this.bytes.subarray(start, start + packed), cells)));
      const bandStart = bandsStart + i * packedBand;
      bands.push(
        dequantizeProfile(unpackTemplate(this.bytes.subarray(bandStart, bandStart + packedBand), bandCells)),
      );
    }
    return { cardId, layout: entry.layout, size, bandSize, languages: [...entry.languages], profiles, bands };
  }

  /** Every card id in the file, in file order. */
  cardIds(): string[] {
    return [...this.index.keys()];
  }
}
