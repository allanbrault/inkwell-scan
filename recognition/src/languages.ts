/**
 * `recognition languages <game>` — build the card-language template database
 * the collection scanner reads (@inkwell/scan-core's src/card-language/).
 *
 * Recognition tells the scanner *which* card it sees; this file is what lets
 * it say which *language* that copy is printed in. For every card that has a
 * reference scan in more than one language, the language panel of each scan
 * is reduced to a small template (`build-templates.ts` in scan-core, the one
 * implementation the worker's profile must match), and the templates are
 * packed into `data/<game>/recognition/card_languages.bin`, which is committed
 * and published into each app's `public/` beside the hash database.
 *
 * Only Lorcana has per-language art today — its own pipeline downloads every
 * language's thumbnails — so the other games have no reference lister and the
 * stage reports them as skipped. A future game needs a `listLanguageReferences`
 * here and nothing else.
 *
 * Which languages a card gets is decided twice, on purpose:
 *
 * 1. The catalog row says which translations carry their own art rather than
 *    the English fallback (`image_small_url` under `/<lang>/`), and the file
 *    must exist on disk.
 * 2. The template builder still drops any reference that is a *copy* of one
 *    already kept, because the catalog's word is not enough: a card whose
 *    "Chinese" template is its English one would tie with itself on every
 *    English copy. See `build-templates.ts`.
 * 3. A language whose references are *mostly* copies is dropped wholesale.
 *    The Chinese thumbnail tree is English scans from half a dozen sources —
 *    byte copies, re-encoded copies with a white margin, scans with the
 *    black border left in — and no image test catches every variant without
 *    also catching a genuine French vanilla card. So the builder reports how
 *    much each reference resembles the English one, and a language whose
 *    references resemble it at copy level more often than not is not a
 *    language this tree has: its remaining templates are removed too, and
 *    the run says so. Measured: French, German and Italian sit at 1-2% of
 *    references at copy level; Chinese at 90%+.
 */
import { existsSync } from 'node:fs'
import { readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  buildCardTemplates,
  type DroppedReference,
  type ReferenceScan,
} from '@inkwell/scan-core/card-language/build-templates'
import {
  encodeLanguageDatabase,
  type EncodableCardTemplates,
} from '@inkwell/scan-core/card-language/profile-db'
import { cardLayoutForType } from '@inkwell/scan-core/card-language/regions'
import type { OcrImage } from '@inkwell/scan-core/card-language/types'
import { recognitionDir } from './paths'
import { lorcanaCardsPath, lorcanaImageDir } from './prints/lorcana'
import type { RecognitionGameId } from './types'

export const LANGUAGE_DB_FILENAME = 'card_languages.bin'

export function languageDatabasePath(gameId: RecognitionGameId): string {
  return path.join(recognitionDir(gameId), LANGUAGE_DB_FILENAME)
}

/** One card's reference scans, one file per language it was printed in. */
export interface CardLanguageReferences {
  cardId: string
  layout: 'portrait' | 'location'
  /** Language code -> absolute path of the borderless reference scan. */
  scans: Record<string, string>
  name?: string
}

export interface ListReferencesOptions {
  sets?: string[]
  limit?: number
}

const LORCANA_LANGUAGES = ['en', 'fr', 'de', 'it', 'ja', 'zh'] as const

interface LorcanaCatalogCard {
  id: string
  type?: string
  expansions?: string[]
  translations?: Record<
    string,
    { name?: string; title?: string | null; rules_text?: string; image_small_url?: string } | undefined
  >
}

/**
 * Lorcana: `<imageDir>/cards/<lang>/thumbnail/<id>.webp` for every language
 * whose translation row points at its own art. English is always included —
 * it is the fallback everything else is measured against.
 */
export async function listLorcanaLanguageReferences(
  options: ListReferencesOptions = {},
  imageDir: string = lorcanaImageDir(),
  catalogPath: string = lorcanaCardsPath(),
): Promise<CardLanguageReferences[]> {
  let raw: string
  try {
    raw = await readFile(catalogPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(
        `No Lorcana catalog at ${catalogPath}. Language references need the Lorcana toolkit's catalog and per-language thumbnails (bun run lorcana build && bun run lorcana images); the Lorcast catalog is English only`,
      )
    }
    throw error
  }
  const cards = JSON.parse(raw) as LorcanaCatalogCard[]
  const wanted =
    options.sets && options.sets.length > 0 ? new Set(options.sets.map((code) => code.toLowerCase())) : null
  const limit = options.limit ?? Number.POSITIVE_INFINITY

  const out: CardLanguageReferences[] = []
  for (const card of cards) {
    if (wanted) {
      const prefix = card.id.split('-')[0] ?? ''
      const codes = [`set${prefix}`.toLowerCase(), ...(card.expansions ?? []).map((e) => e.toLowerCase())]
      if (!codes.some((code) => wanted.has(code))) continue
    }
    const scans: Record<string, string> = {}
    const english = card.translations?.en
    for (const language of LORCANA_LANGUAGES) {
      const file = path.join(imageDir, 'cards', language, 'thumbnail', `${card.id}.webp`)
      if (language !== 'en') {
        const translation = card.translations?.[language]
        const url = translation?.image_small_url ?? ''
        if (!url.includes(`/${language}/`)) continue
        // A row whose every printed string is the English one is a text
        // fallback (the promo sets), whatever its image url says.
        if (
          translation &&
          english &&
          translation.name === english.name &&
          (translation.title ?? '') === (english.title ?? '') &&
          (translation.rules_text ?? '') === (english.rules_text ?? '')
        ) {
          continue
        }
      }
      if (!existsSync(file)) continue
      scans[language] = file
    }
    if (Object.keys(scans).length === 0) continue
    out.push({
      cardId: card.id,
      layout: cardLayoutForType(card.type),
      scans,
      ...(english?.name ? { name: english.name } : {}),
    })
    if (out.length >= limit) break
  }
  return out
}

/** Games with per-language art. Everything else is skipped by the stage. */
export const LANGUAGE_REFERENCE_SOURCES: Partial<
  Record<RecognitionGameId, (options: ListReferencesOptions) => Promise<CardLanguageReferences[]>>
> = {
  lorcana: (options) => listLorcanaLanguageReferences(options),
}

async function loadImage(file: string): Promise<OcrImage> {
  const sharp = (await import('sharp')).default
  const { data, info } = await sharp(file).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  return {
    data: new Uint8ClampedArray(data.buffer, data.byteOffset, data.length),
    width: info.width,
    height: info.height,
  }
}

export interface BuildLanguageDatabaseOptions {
  references: CardLanguageReferences[]
  onProgress?: (done: number, total: number) => void
}

/** Similarity to the English reference at or above which a reference counts as a copy for the gate. */
export const COPY_SIMILARITY = 0.96
/** Share of a language's references at copy level above which the whole language is dropped. */
export const POLLUTED_LANGUAGE_SHARE = 0.5

export interface BuildLanguageDatabaseResult {
  bytes: Uint8Array
  cards: number
  /** Templates stored, summed over cards. */
  templates: number
  /** References dropped as copies of another language's scan, per language. */
  droppedByLanguage: Record<string, number>
  dropped: Array<DroppedReference & { cardId: string }>
  /** Per language: references seen, and how many sat at copy level against English. */
  copyShare: Record<string, { references: number; copies: number }>
  /** Languages removed wholesale by the pollution gate. */
  excludedLanguages: string[]
  /** Cards with a single template: a language can never be told for them. */
  singleLanguage: number
  failures: Array<{ cardId: string; error: string }>
  elapsedMs: number
}

export async function buildLanguageDatabase(
  options: BuildLanguageDatabaseOptions,
): Promise<BuildLanguageDatabaseResult> {
  const startedAt = performance.now()
  const cards: EncodableCardTemplates[] = []
  const dropped: BuildLanguageDatabaseResult['dropped'] = []
  const droppedByLanguage: Record<string, number> = {}
  const failures: BuildLanguageDatabaseResult['failures'] = []
  const copyShare: BuildLanguageDatabaseResult['copyShare'] = {}

  const total = options.references.length
  let done = 0
  for (const reference of options.references) {
    try {
      const scans: ReferenceScan[] = []
      for (const [language, file] of Object.entries(reference.scans)) {
        scans.push({ language, image: await loadImage(file) })
      }
      const built = buildCardTemplates(reference.cardId, reference.layout, scans)
      if (built) {
        cards.push(built.card)
        for (const drop of built.dropped) {
          dropped.push({ ...drop, cardId: reference.cardId })
          droppedByLanguage[drop.language] = (droppedByLanguage[drop.language] ?? 0) + 1
        }
        for (const [language, similarity] of Object.entries(built.similarity)) {
          if (language === 'en') continue
          const share = (copyShare[language] ??= { references: 0, copies: 0 })
          share.references += 1
          if (similarity >= COPY_SIMILARITY) share.copies += 1
        }
      }
    } catch (error) {
      failures.push({ cardId: reference.cardId, error: error instanceof Error ? error.message : String(error) })
    }
    done += 1
    options.onProgress?.(done, total)
  }

  // The pollution gate (module header, point 3).
  const excludedLanguages = Object.entries(copyShare)
    .filter(([, share]) => share.references > 0 && share.copies / share.references >= POLLUTED_LANGUAGE_SHARE)
    .map(([language]) => language)
    .sort()
  for (const card of cards) {
    for (const language of excludedLanguages) delete card.templates[language]
  }
  const kept = cards.filter((card) => Object.keys(card.templates).length > 0)

  let templates = 0
  let singleLanguage = 0
  for (const card of kept) {
    const count = Object.keys(card.templates).length
    templates += count
    if (count === 1) singleLanguage += 1
  }

  return {
    bytes: encodeLanguageDatabase({ cards: kept }),
    cards: kept.length,
    templates,
    droppedByLanguage,
    dropped,
    copyShare,
    excludedLanguages,
    singleLanguage,
    failures,
    elapsedMs: performance.now() - startedAt,
  }
}

/** Atomic, so an interrupted run never leaves a half-written database behind. */
export async function writeLanguageDatabase(target: string, bytes: Uint8Array): Promise<void> {
  const temporary = `${target}.${process.pid}.tmp`
  await writeFile(temporary, bytes)
  await rename(temporary, target)
}
