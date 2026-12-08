/**
 * The European languages each Pokémon expansion was released in, for the
 * sets TCGdex's per-language lists leave out (in whole or in part).
 *
 * TCGdex lists a card in a language once someone has transcribed it, not
 * because it was printed: it has no French Gym Heroes at all, and next to no
 * Italian, Spanish or Portuguese card before Black & White. Our sidecars say
 * which languages a card is printed in (a card is printed in a language when
 * that language's sidecar carries it), so without this table a French Base
 * Set 2 era card reads as English-only.
 *
 * Only regular expansions, released whole: every card of a set listed for a
 * language is taken as printed in it. Promos and other special distributions
 * are left to TCGdex's own lists. Languages are the codes of
 * `POKEMON_LANGUAGES`; English is implied.
 *
 * Researched 2026-10-30 from the release sections of Bulbapedia's set pages
 * (not their title tables, which also name online-only translations),
 * cross-checked with PokeWiki.de, Poképédia, WikiDex (Spain) and Pokémon
 * Central; Portuguese from Bulbapedia plus collectors' release lists. Some
 * sets look translated on TCGdex but were never printed (Legendary Treasures
 * outside English, Evolutions in Portuguese: Pokémon TCG Online only). This
 * table only adds; it never takes a card out of TCGdex's lists. Left out as
 * unconfirmed: Kalos Starter Set in Spanish, Dragon Vault in Portuguese.
 * English-only, hence absent: Base Set 2, Gym Heroes, Gym Challenge,
 * Legendary Collection, Southern Islands.
 */
export const POKEMON_SET_LANGUAGES: Readonly<Record<string, readonly string[]>> = {
  base1: ['fr', 'de', 'es', 'it', 'pt'], // Base Set
  base2: ['fr', 'de', 'es', 'it', 'pt'], // Jungle
  base3: ['fr', 'de', 'es', 'it', 'pt'], // Fossil
  base5: ['fr', 'de', 'it'], // Team Rocket
  neo1: ['fr', 'de', 'es', 'it'], // Neo Genesis
  neo2: ['fr', 'de', 'it'], // Neo Discovery
  neo3: ['fr', 'de', 'it'], // Neo Revelation
  neo4: ['fr', 'de', 'it'], // Neo Destiny
  ecard1: ['fr', 'de', 'it'], // Expedition Base Set
  ecard2: ['fr', 'de', 'it'], // Aquapolis
  ecard3: ['de', 'it'], // Skyridge
  ex1: ['fr', 'de', 'es', 'it', 'pt'], // Ruby & Sapphire
  ex2: ['fr', 'de', 'it'], // Sandstorm
  ex3: ['fr', 'de', 'it'], // Dragon
  ex4: ['fr', 'de', 'it'], // Team Magma vs Team Aqua
  ex5: ['fr', 'it'], // Hidden Legends
  ex6: ['fr', 'de', 'it'], // FireRed & LeafGreen
  ex7: ['pt'], // Team Rocket Returns
  ex8: ['fr', 'de', 'it', 'pt'], // Deoxys
  ex9: ['fr', 'de', 'it', 'pt'], // Emerald
  ex10: ['fr', 'de', 'es', 'it', 'pt'], // Unseen Forces
  ex11: ['fr', 'de', 'it'], // Delta Species
  ex12: ['fr', 'de', 'it', 'pt'], // Legend Maker
  ex13: ['fr', 'de', 'it'], // Holon Phantoms
  ex14: ['fr', 'de', 'it'], // Crystal Guardians
  ex15: ['fr', 'de', 'it'], // Dragon Frontiers
  ex16: ['fr', 'de'], // Power Keepers
  dp1: ['fr', 'de', 'es', 'it', 'pt'], // Diamond & Pearl
  dp2: ['fr', 'de', 'es', 'it', 'pt'], // Mysterious Treasures
  dp3: ['fr', 'de', 'es', 'it', 'pt'], // Secret Wonders
  dp4: ['fr', 'de', 'es', 'it'], // Great Encounters
  dp5: ['fr', 'de', 'it'], // Majestic Dawn
  dp6: ['fr', 'de', 'es', 'it'], // Legends Awakened
  dp7: ['fr', 'de', 'es', 'it'], // Stormfront
  pl1: ['fr', 'de', 'es', 'it'], // Platinum
  pl2: ['fr', 'de', 'it'], // Rising Rivals
  pl3: ['fr', 'de'], // Supreme Victors
  pl4: ['de', 'it'], // Arceus
  hgss1: ['fr', 'de', 'es', 'it', 'pt'], // HeartGold SoulSilver
  hgss2: ['fr', 'de', 'es', 'it', 'pt'], // Unleashed
  hgss3: ['fr', 'de', 'it'], // Undaunted
  hgss4: ['fr', 'de', 'it'], // Triumphant
  col1: ['fr', 'de', 'it'], // Call of Legends
  dv1: ['fr', 'it'], // Dragon Vault
  bw10: ['fr', 'de', 'it', 'pt'], // Plasma Blast
  xy0: ['fr', 'de', 'it', 'pt'], // Kalos Starter Set
  dc1: ['fr', 'pt'], // Double Crisis
  xy6: ['fr', 'de', 'es', 'it', 'pt'], // Roaring Skies
  xy9: ['fr', 'de', 'es', 'it', 'pt'], // BREAKpoint
  g1: ['fr', 'de', 'es', 'it', 'pt'], // Generations
  xy10: ['fr', 'de', 'es', 'it', 'pt'], // Fates Collide
  xy12: ['fr', 'de', 'es', 'it'], // Evolutions
  sm1: ['fr', 'de', 'es', 'it', 'pt'], // Sun & Moon
  sm4: ['fr', 'de', 'es', 'it', 'pt'], // Crimson Invasion
  det1: ['fr', 'de', 'es', 'it', 'pt'], // Detective Pikachu
  sm10: ['fr', 'de', 'es', 'it', 'pt'], // Unbroken Bonds
  sm11: ['fr', 'de', 'es', 'it', 'pt'], // Unified Minds
  sm115: ['fr', 'de', 'es', 'it', 'pt'], // Hidden Fates
  '30th': ['fr', 'de', 'es', 'it', 'pt'], // 30th Celebration
  '2026me': ['fr'], // McDonald's Collection 2026 (M26FR), not on TCGdex
}
