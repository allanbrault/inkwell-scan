/**
 * Printings -> the recognizer's artwork print ids (see ./types.ts). Pure, and
 * free of heavy imports so a web server can use it at request time.
 */

/** The artwork a recognizer print id stands for: a face-qualified id (`<uuid>:1`, the back of an MTG DFC) is its front's. */
export function artworkOfPrintId(printId: string): string {
  const colon = printId.indexOf(':')
  return colon === -1 ? printId : printId.slice(0, colon)
}

export interface ArtKeyed {
  id: string
  cardId: string
  art?: string
}

/**
 * printing id -> the recognizer print id showing the same artwork (`artId`).
 *
 *   - a printing the recognizer holds is its own artwork
 *   - any other printing takes the recognizer print with the same card AND
 *     art key (scoped by card, so two cards never share an artwork)
 *   - a printing whose art key is itself a recognizer print id takes it
 *     (Yu-Gi-Oh!, whose art key is the artwork id; MTG's illustration ids and
 *     FaB's set/number keys never collide with a print id)
 *   - a printing whose artwork the recognizer does not hold is absent
 *
 * `recognizerIds` is the bank's print list in bank order: when two of them
 * share an art key (a stale bank), the first wins, so the answer is stable.
 * Face-qualified ids are matched by their front.
 */
export function resolveArtIds(printings: readonly ArtKeyed[], recognizerIds: Iterable<string>): Map<string, string> {
  const byId = new Map<string, ArtKeyed>()
  for (const printing of printings) byId.set(printing.id, printing)

  const recognized = new Set<string>()
  const byArt = new Map<string, string>()
  for (const raw of recognizerIds) {
    const id = artworkOfPrintId(raw)
    recognized.add(id)
    const printing = byId.get(id)
    if (!printing?.art) continue
    const key = `${printing.cardId}|${printing.art}`
    if (!byArt.has(key)) byArt.set(key, id)
  }

  const out = new Map<string, string>()
  for (const printing of printings) {
    if (recognized.has(printing.id)) {
      out.set(printing.id, printing.id)
      continue
    }
    if (!printing.art) continue
    const artId = byArt.get(`${printing.cardId}|${printing.art}`) ?? (recognized.has(printing.art) ? printing.art : undefined)
    if (artId) out.set(printing.id, artId)
  }
  return out
}
