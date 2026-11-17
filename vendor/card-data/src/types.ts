/**
 * Card API types — the response shapes of the card endpoints, kept stable
 * for the clients that already read them.
 */

export interface CardTranslation {
  name: string
  title?: string
  rules_text: string
  flavor_text: string
  image_url: string
  image_small_url: string
  /** Present only when the card has a foil_type. */
  foil_mask_url?: string
}

export interface CardmarketPriceEntry {
  url: string
  price: number | null
  updatedAt: string
  priceDate?: string
  cardmarketIdProduct: number
}

export interface TcgplayerPriceEntry {
  url: string
  lowPrice: number | null
  marketPrice: number | null
  updatedAt: string
  priceDate?: string
  tcgplayerIdProduct: number
}

/**
 * CardNexus live listings for one product in one market region — the same
 * shape the price pipeline writes (EUR for `eur` = EU sellers, USD for
 * `usd` = US + Canada sellers).
 */
export interface CardnexusPrices {
  /** Cheapest live listing in the Standard finish. */
  low?: number
  /** Cheapest live listing in any non-Standard (foil) finish. */
  foilLow?: number
  /** Live listings in the region, every finish together. */
  listings?: number
}

/** A card's CardNexus product (its default variant's) and that product's live listings. */
export interface CardnexusPriceEntry {
  id: number
  eur?: CardnexusPrices
  usd?: CardnexusPrices
}

export interface CardApiResponse {
  id: string
  full_id: string
  sort_number: number
  set_rotation_state: string | null
  author: string
  cost: number
  strength: number | null
  willpower: number | null
  quest_value: number | null
  move_cost: number | null
  type: string
  colors: string[]
  ink: boolean
  rarity: string
  expansions: string[]
  /** Franchise NAMES (ids are mapped to names when the response is built). */
  franchises: string[]
  abilities: string[]
  subtypes: string[]
  variants: string[]
  similar_cards: string[]
  base64_thumbnail?: string
  foil: { type: string; has_top_layer: boolean } | null
  cardmarket_prices?: Record<string, CardmarketPriceEntry>
  tcgplayer_prices?: Record<string, TcgplayerPriceEntry>
  /**
   * CardNexus, for the card's default variant (the plain printing, else the
   * first mapped one). Absent when the card has no CardNexus product (or no
   * CardNexus prices were joined).
   */
  cardnexus?: CardnexusPriceEntry
  translations: Record<string, CardTranslation>
}

export interface SetTranslation {
  name: string
  image_url: string
}

export interface SetApiResponse {
  id: string
  type: string
  translations: Record<string, SetTranslation>
}

export interface FranchiseApiResponse {
  name: string
}

export interface VariantTypeApiResponse {
  id: string
  name: string
  description: string | null
  sortOrder: number
}

/**
 * Search filter params — a superset of the original card search's query params.
 * Multi-value semantics intentionally mirror the OLD SERVER behavior:
 * colors/variants/abilities/subtypes/rotationStates/ids are true multi-value;
 * cost/strength/willpower/questValue/expansion honor only the first value;
 * type/rarity with 2+ values apply NO filter (legacy degradation preserved).
 */
export interface CardSearchParams {
  q?: string
  ids?: string[]
  language?: string
  types?: string[]
  rarities?: string[]
  colors?: string[]
  costs?: string[]
  strengths?: string[]
  willpowers?: string[]
  questValues?: string[]
  expansions?: string[]
  abilities?: string[]
  subtypes?: string[]
  variants?: string[]
  rotationStates?: string[]
  ink?: boolean
  page?: number
  limit?: number
  sort?: string
}
