import { CardHashDatabase, HashList, MatchResult, Detection } from '../detection-types';
import cv from '@techstark/opencv-js';
import {
  findMatchingCards,
  findMatchingCardsWithTiming,
  findTopMatches,
  findTopMatchesDebug,
  findTopMatchesOptimized,
  findTopMatchesOptimizedDebug,
  createOptimizedHashDatabase,
  OptimizedHashDatabase,
  generateDetectionHashes,
  hammingDistanceHexCapped,
  hashImageData,
  hashFullCardWithTiming,
  hashNormalCardWithTiming,
  hashLocationCardWithTiming,
  DEFAULT_HASH_SIZE,
  HashMode,
} from '../hashing';
import type { DetectionHashVariants } from '../hashing';
import type { ProcessedDetection } from '../useCardRecognizer';
import { getCardHashPath } from '../game-assets';
import { decodeHashDatabase } from '../hash-db-binary';
import { processCardImage, warpQuadToCard } from '../opencv-card-processing';

// Define message types for the unified worker
interface CardRecognitionWorkerMessage {
  command: 'process_detection' | 'terminate' | 'initialize' | 'collect_debug' | 'set_card_filter';
  detection?: Detection;
  processedDetections?: ProcessedDetection[];
  recentCards?: Array<{cardId: string, timestamp: number}>;
  gameId?: string;
  debugMode?: boolean;
  includeProcessedImage?: boolean;
  // Restricts recognition to these card IDs (e.g. a set filter). null/undefined = no restriction
  allowedCardIds?: string[] | null;
}

interface CleaningStatusPayload {
  duration: number;
  stage: string;
  reason?: string;
  message?: string;
}

// Self reference
const ctx: Worker = self as any;

// Track OpenCV loading state
let isOpenCVReady = false;
let cardHashDatabase: CardHashDatabase | null = null;
let cardHashLookup: Record<string, string[]> | null = null;
let cardFullHashLookup: Record<string, string[]> | null = null;
let currentGameId: string = 'lorcana';
let isDebugMode = false;

// Set filter: when non-null, only these card IDs can be recognized
let allowedCardIds: Set<string> | null = null;
// The hash database actually searched - either the full one or a filtered copy
let activeHashDatabase: CardHashDatabase | null = null;

// Optimized hash databases for fast byte-based comparisons
let optimizedFullHashDb: OptimizedHashDatabase | null = null;
let optimizedTopHashDb: OptimizedHashDatabase | null = null;
let optimizedLeftHashDb: OptimizedHashDatabase | null = null;

/**
 * Recognition thresholds for 16×16 single hash mode (pHash - perceptual hash)
 * - Total bits: 16×16 = 256 bits
 * - pHash uses DCT (Discrete Cosine Transform) for better artistic similarity
 * - Thresholds set to ~25-28% tolerance for perceptual variations
 * - More tolerant of artistic differences, lighting, and compression artifacts
 */
const FULL_HASH_DISTANCE_THRESHOLD = 70;      // ~27% tolerance (256 bits)
const PARTIAL_HASH_DISTANCE_THRESHOLD = 70;   // ~27% tolerance
const PARTIAL_FULL_VALIDATION_THRESHOLD = 75; // ~29% tolerance


// Check if OpenCV is ready
const checkOpenCVReady = () => {
  return new Promise<void>((resolve, reject) => {
    if (cv && typeof cv.getBuildInformation === 'function') {
      isOpenCVReady = true;
      resolve();
    } else {
      // If OpenCV is not ready yet, wait for it to load
      const checkInterval = setInterval(() => {
        if (cv && typeof cv.getBuildInformation === 'function') {
          clearInterval(checkInterval);
          isOpenCVReady = true;
          resolve();
        }
      }, 100);

      // Timeout after 10 seconds
      setTimeout(() => {
        clearInterval(checkInterval);
        reject(new Error('OpenCV initialization timeout'));
      }, 10000);
    }
  });
};

/**
 * Collapse print ids onto the catalog cards they belong to.
 *
 * Recognition hashes distinct ARTWORKS, which for MTG is not the same thing as
 * a catalog card: one card is printed with many arts, so the database keys
 * every one separately and carries a `prints` map back to the oracle card the
 * catalog can actually display. Every other game is 1:1 and ships no map,
 * in which case this is a no-op.
 *
 * The three reverse-index tables are the only place a card id enters the
 * search, so remapping their values here means every id downstream — matches,
 * debug output, the set filter — is already a catalog id, and none of the
 * emit sites has to know about prints.
 */
const resolvePrintsToCards = (database: ReturnType<typeof decodeHashDatabase>) => {
  const prints = database.prints;
  if (!prints) return database;

  const remap = (table: Record<string, string[]>): Record<string, string[]> => {
    const out: Record<string, string[]> = Object.create(null);
    for (const hash in table) {
      const seen = new Set<string>();
      for (const printId of table[hash]!) seen.add(prints[printId] ?? printId);
      out[hash] = [...seen];
    }
    return out;
  };

  return {
    ...database,
    full_hashes: remap(database.full_hashes),
    top_hashes: remap(database.top_hashes),
    left_hashes: remap(database.left_hashes),
  };
};

/**
 * Load and unpack the card hash database.
 *
 * The wire format is packed binary (hash-db-binary.ts), which is ~4.9x smaller
 * than the JSON it replaces — the difference between a 15.6 MB download for
 * MTG and a 76.8 MB one that would also have to be JSON.parsed. Decoding
 * rebuilds the same object shape, reverse indexes included, so everything
 * below this function is unchanged.
 */
const loadHashDatabase = async (): Promise<CardHashDatabase> => {
  const url = getCardHashPath(currentGameId);
  let buffer: ArrayBuffer;
  try {
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`Failed to load card hashes: ${response.status} ${response.statusText}`);
    }
    buffer = await response.arrayBuffer();
  } catch (error) {
    throw new Error(
      `Error loading card hash database from ${url}: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  try {
    const decoded = decodeHashDatabase(buffer);
    return resolvePrintsToCards(decoded) as unknown as CardHashDatabase;
  } catch (error) {
    // A decode failure is almost always a stale or mis-served file, so say
    // which URL produced it rather than only what went wrong inside it.
    throw new Error(
      `Card hash database at ${url} could not be decoded: ${error instanceof Error ? error.message : String(error)}`
    );
  }
};

/**
 * Validate database version and compatibility
 */
const validateDatabaseVersion = (database: CardHashDatabase): void => {
  // Check if database has version metadata
  if (!(database as any).version) {
    console.warn('[cardRecognitionWorker] Database missing version metadata, may be outdated');
  }

  // Check hash size compatibility
  const expectedHashSize = DEFAULT_HASH_SIZE;
  const dbHashSize = (database as any).hashSize;
  if (dbHashSize && dbHashSize !== expectedHashSize) {
    console.warn(
      `[cardRecognitionWorker] Database hash size mismatch: ` +
      `expected ${expectedHashSize}, got ${dbHashSize}`
    );
  }

  // Log database info
  console.log('[cardRecognitionWorker] Database loaded:', {
    version: (database as any).version || 'unknown',
    hashMode: (database as any).hashMode || 'unknown',
    hashSize: dbHashSize || 'unknown',
    totalCards: Object.keys(database.cards || {}).length
  });
};

const buildCardHashLookup = (
  database: CardHashDatabase
): { combined: Record<string, string[]>; fullOnly: Record<string, string[]> } => {
  const combinedLookup: Record<string, Set<string>> = Object.create(null);
  const fullLookup: Record<string, Set<string>> = Object.create(null);

  const addHashes = (hashes: HashList, target: Record<string, Set<string>>) => {
    for (const [hash, cardIds] of Object.entries(hashes)) {
      for (const cardId of cardIds) {
        if (!target[cardId]) {
          target[cardId] = new Set();
        }
        target[cardId].add(hash);
      }
    }
  };

  addHashes(database.full_hashes, combinedLookup);
  addHashes(database.top_hashes, combinedLookup);
  addHashes(database.left_hashes, combinedLookup);
  addHashes(database.full_hashes, fullLookup);

  const normalize = (input: Record<string, Set<string>>): Record<string, string[]> => {
    const normalized: Record<string, string[]> = Object.create(null);
    for (const cardId of Object.keys(input)) {
      normalized[cardId] = Array.from(input[cardId]);
    }
    return normalized;
  };

  return {
    combined: normalize(combinedLookup),
    fullOnly: normalize(fullLookup)
  };
};

/**
 * Drop every card ID outside the filter, and drop hashes left with no cards.
 */
const filterHashList = (hashes: HashList, allowed: Set<string>): HashList => {
  const filtered: HashList = Object.create(null);

  for (const [hash, cardIds] of Object.entries(hashes)) {
    const keptCardIds = cardIds.filter((cardId) => allowed.has(cardId));
    if (keptCardIds.length > 0) {
      filtered[hash] = keptCardIds;
    }
  }

  return filtered;
};

/**
 * Rebuild the searchable hash structures from the loaded database + current filter.
 * Restricting the database up front means no tier can ever return a filtered-out card,
 * and searches get faster as fewer sets are selected.
 */
const rebuildActiveHashData = (): {
  optimizationTime: number;
  fullHashDb: OptimizedHashDatabase;
  topHashDb: OptimizedHashDatabase;
  leftHashDb: OptimizedHashDatabase;
} => {
  if (!cardHashDatabase) {
    throw new Error('Card hash database not loaded');
  }

  const optimizationStartTime = performance.now();

  activeHashDatabase = allowedCardIds
    ? {
        ...cardHashDatabase,
        full_hashes: filterHashList(cardHashDatabase.full_hashes, allowedCardIds),
        top_hashes: filterHashList(cardHashDatabase.top_hashes, allowedCardIds),
        left_hashes: filterHashList(cardHashDatabase.left_hashes, allowedCardIds)
      }
    : cardHashDatabase;

  const lookupResult = buildCardHashLookup(activeHashDatabase);
  cardHashLookup = lookupResult.combined;
  cardFullHashLookup = lookupResult.fullOnly;

  const fullHashDb = createOptimizedHashDatabase(activeHashDatabase.full_hashes);
  const topHashDb = createOptimizedHashDatabase(activeHashDatabase.top_hashes);
  const leftHashDb = createOptimizedHashDatabase(activeHashDatabase.left_hashes);

  optimizedFullHashDb = fullHashDb;
  optimizedTopHashDb = topHashDb;
  optimizedLeftHashDb = leftHashDb;

  return {
    optimizationTime: performance.now() - optimizationStartTime,
    fullHashDb,
    topHashDb,
    leftHashDb
  };
};


// Initialize worker with game-specific data
const initializeWorker = async (
  gameId: string,
  debugMode: boolean = false,
  initialAllowedCardIds?: string[] | null
) => {
  try {
    currentGameId = gameId;
    isDebugMode = debugMode;
    cardHashDatabase = null;
    activeHashDatabase = null;
    cardHashLookup = null;
    cardFullHashLookup = null;
    optimizedFullHashDb = null;
    optimizedTopHashDb = null;
    optimizedLeftHashDb = null;
    allowedCardIds = Array.isArray(initialAllowedCardIds) ? new Set(initialAllowedCardIds) : null;

    // Wait for OpenCV to be ready
    await checkOpenCVReady();

    // Load the card hash database for the specific game
    const startTime = performance.now();
    cardHashDatabase = await loadHashDatabase();
    validateDatabaseVersion(cardHashDatabase);  // Validate and log database info

    // Build lookups + optimized hash databases, honouring any active set filter
    const { optimizationTime, fullHashDb, topHashDb, leftHashDb } = rebuildActiveHashData();
    const totalInitTime = performance.now() - startTime;

    // Notify main thread that worker is ready with performance metrics
    ctx.postMessage({
      type: 'status',
      status: 'ready',
      details: `OpenCV loaded and card hash database initialized successfully for ${gameId}`,
      performance: {
        totalInitTime,
        optimizationTime,
        fullHashCount: fullHashDb.totalHashes,
        topHashCount: topHashDb.totalHashes,
        leftHashCount: leftHashDb.totalHashes,
        hashLength: fullHashDb.hashLength,
        filteredCardCount: allowedCardIds ? allowedCardIds.size : null
      }
    });
  } catch (error) {
    ctx.postMessage({
      type: 'error',
      message: 'Failed to initialize worker',
      error: error instanceof Error ? error.message : String(error)
    });
  }
};

// Handle incoming messages
ctx.addEventListener('message', async (e: MessageEvent<CardRecognitionWorkerMessage>) => {
  try {
    // Check if OpenCV is ready before processing
    if (!isOpenCVReady) {
      await waitForOpenCV();
    }
    
    // Check OpenCV state explicitly
    if (!cv || !cv.Mat) {
      ctx.postMessage({
        command: 'error',
        error: 'OpenCV not properly initialized'
      });
      return;
    }
    
    switch (e.data.command) {
      case 'initialize':
        if (e.data.gameId) {
          await initializeWorker(e.data.gameId, e.data.debugMode || false, e.data.allowedCardIds);
        } else {
          ctx.postMessage({
            command: 'error',
            error: 'Game ID required for initialization'
          });
        }
        break;

      case 'set_card_filter': {
        const nextAllowedCardIds = Array.isArray(e.data.allowedCardIds)
          ? new Set(e.data.allowedCardIds)
          : null;

        // Ignore no-op updates so we never rebuild the database for nothing
        const isUnchanged = nextAllowedCardIds === null
          ? allowedCardIds === null
          : allowedCardIds !== null
            && allowedCardIds.size === nextAllowedCardIds.size
            && Array.from(nextAllowedCardIds).every((cardId) => allowedCardIds!.has(cardId));

        if (isUnchanged) {
          break;
        }

        allowedCardIds = nextAllowedCardIds;

        // Before the database loads, the filter is picked up by initializeWorker
        if (!cardHashDatabase) {
          break;
        }

        const { optimizationTime, fullHashDb } = rebuildActiveHashData();
        ctx.postMessage({
          type: 'status',
          status: 'filter_updated',
          details: allowedCardIds
            ? `Recognition limited to ${allowedCardIds.size} cards`
            : 'Recognition using all cards',
          performance: {
            optimizationTime,
            fullHashCount: fullHashDb.totalHashes,
            filteredCardCount: allowedCardIds ? allowedCardIds.size : null
          }
        });
        break;
      }

      case 'process_detection':
        if (!e.data.detection) {
          ctx.postMessage({ type: 'error', message: 'Missing detection payload for processing' });
          return;
        }

        // Validate that the detection carries something to rectify from: a mask
        // (seg head), a quad (pose head), or skipCleaning (fixed box). Additive
        // on purpose: `!skipCleaning && !hasMask` is exactly the condition every
        // fixed-box and seg detection passed through before quads existed; a
        // quad-bearing detection is the only newly accepted case. A pose
        // detection whose quad was dropped (a corner the model never saw) has
        // neither and fails here, which is the intended fall-through.
        const hasMask = Boolean(e.data.detection.mask && e.data.detection.mask.data && e.data.detection.mask.data.length > 0);
        const hasQuad = Array.isArray(e.data.detection.quad) && e.data.detection.quad.length === 4;
        if (!e.data.detection.skipCleaning && !hasMask && !hasQuad) {
          ctx.postMessage({
            type: 'status',
            status: 'cleaning_failed',
            detectionId: e.data.detection.id,
            success: false,
            details: {
              duration: 0,
              stage: 'validation',
              reason: 'no_mask_data',
              message: 'Detection missing required mask data'
            }
          });
          return;
        }

        await waitForOpenCV();
        await processDetectionEndToEnd(e.data.detection, e.data.processedDetections || [], e.data.recentCards || [], Boolean(e.data.includeProcessedImage));
        break;

      case 'collect_debug':
        if (!e.data.detection) {
          ctx.postMessage({ type: 'error', message: 'Missing detection payload for debug capture' });
          return;
        }

        await waitForOpenCV();
        await collectDebugForDetection(e.data.detection, Boolean(e.data.includeProcessedImage));
        break;

      
      case 'terminate':
        self.close();
        break;

      default:
        //console.warn('[cardRecognitionWorker] Unknown message type:', e.data.command);
    }
  } catch (error) {
    ctx.postMessage({
      type: 'error',
      message: 'Error processing detection',
      error: error instanceof Error ? error.message : String(error),
      detectionId: e.data.detection?.id
    });
  }
});

// Unified function to process detection end-to-end: cleaning + recognition
async function processDetectionEndToEnd(
  detection: Detection,
  processedDetections: ProcessedDetection[],
  recentCards: Array<{cardId: string, timestamp: number}>,
  includeProcessedImage: boolean
): Promise<void> {
  const startTime = performance.now();

  try {
    let finalImage: ImageData;
    let recognitionImage: ImageData;
    let cleaningDuration = 0;

    // Step 1: Image Preprocessing (cleaning) - Skip if skipCleaning is true (fixed box mode)
    if (detection.skipCleaning) {
      // Fixed box mode: Use raw imageData directly without cleaning
      finalImage = detection.imageData;
      recognitionImage = detection.imageData;

      // Report that we skipped cleaning
      ctx.postMessage({
        type: 'status',
        status: 'cleaning_success',
        detectionId: detection.id,
        success: true,
        details: {
          duration: 0,
          stage: 'image_cleaning_skipped'
        }
      });
    } else {
      // Automatic mode: rectify the crop. A pose-head detection carries a quad
      // and no mask and takes the plain quad warp (a sibling of the mask
      // pipeline, not a mode of it); everything else, which is every seg
      // detection, takes processCardImage exactly as before.
      const cleaningStartTime = performance.now();
      const useQuadWarp = Boolean(detection.quad) && !detection.mask;

      const { finalImage: cleanedFinal, recognitionImage: cleanedRecognition, debug, failureReason, failureStage, failureMessage } =
        detection.quad && !detection.mask
          ? warpQuadToCard(detection.imageData, detection.quad, { collectDebug: includeProcessedImage })
          : processCardImage(
              detection.imageData,
              detection.mask,
              { collectDebug: includeProcessedImage }
            );

      cleaningDuration = performance.now() - cleaningStartTime;

      if (!cleanedFinal) {
        if (includeProcessedImage && debug) {
          ctx.postMessage({
            type: 'cleaning_debug',
            detectionId: detection.id,
            rawImage: debug.rawImage,
            stages: debug.stages,
            failureReason,
            failureMessage,
            timestamp: Date.now(),
          });
        }
        const details: CleaningStatusPayload = {
          duration: cleaningDuration,
          stage: failureStage ?? 'image_cleaning',
          ...(failureReason ? { reason: failureReason } : {}),
          ...(failureMessage ? { message: failureMessage } : {}),
        };

        ctx.postMessage({
          type: 'status',
          status: 'cleaning_failed',
          detectionId: detection.id,
          success: false,
          details
        });
        return;
      }

      finalImage = cleanedFinal;
      recognitionImage = cleanedRecognition || cleanedFinal;

      // Report successful cleaning with duration
      ctx.postMessage({
        type: 'status',
        status: 'cleaning_success',
        detectionId: detection.id,
        success: true,
        details: {
          duration: cleaningDuration,
          stage: useQuadWarp ? 'quad_warp' : 'image_cleaning'
        }
      });

      // Send processed image for debug preview if requested
      if (includeProcessedImage) {
        if (debug) {
          ctx.postMessage({
            type: 'cleaning_debug',
            detectionId: detection.id,
            rawImage: debug.rawImage,
            stages: debug.stages,
            timestamp: Date.now(),
          });
        }
        ctx.postMessage({
          type: 'processed_image',
          detectionId: detection.id,
          imageData: finalImage,
          rawImage: debug?.rawImage,
          stages: debug?.stages,
          timestamp: Date.now()
        });
      }
    }

    // Step 2: Card Recognition
    // Use recognitionImage (masked version) for hash generation to maintain consistency
    // If recognitionImage is not available (no mask), fall back to finalImage
    const imageForRecognition = recognitionImage || finalImage;

    const result = await processPreprocessedCard(
      detection.id,
      imageForRecognition,
      processedDetections,
      recentCards
    );

    if (!result) {
      ctx.postMessage({
        type: 'status',
        status: 'processed_detection',
        detectionId: detection.id,
        success: false
      });
      return;
    }

    // Success - send recognized card result
    const [matchResult, hashes] = result;
    ctx.postMessage({
      type: 'recognized_card',
      cardId: matchResult.cardId,
      detectionId: detection.id,
      distance: matchResult.distance,
      timestamp: Date.now(),
      imageDataHashes: hashes,
      matchedHashType: matchResult.matchedHashType,
      matchedHashValue: matchResult.matchedHashValue,
      queryHash: matchResult.queryHash
    });

  } catch (error) {
    const duration = performance.now() - startTime;
    console.error('[cardRecognitionWorker] Error during end-to-end processing', error);

    ctx.postMessage({
      type: 'status',
      status: 'cleaning_failed',
      detectionId: detection.id,
      success: false,
      details: {
        duration,
        stage: 'image_cleaning'
      }
    });
  }
}

async function collectDebugForDetection(
  detection: Detection,
  includeProcessedImage: boolean
): Promise<void> {
  try {
    // Same payload rule as process_detection, so the stage modal shows the
    // path the detection actually took.
    const { finalImage, debug, failureReason, failureMessage } =
      detection.quad && !detection.mask
        ? warpQuadToCard(detection.imageData, detection.quad, { collectDebug: includeProcessedImage })
        : processCardImage(
            detection.imageData,
            detection.mask,
            { collectDebug: includeProcessedImage }
          );

    if (includeProcessedImage && debug) {
      ctx.postMessage({
        type: 'cleaning_debug',
        detectionId: detection.id,
        rawImage: debug.rawImage,
        stages: debug.stages,
        failureReason,
        failureMessage,
        timestamp: Date.now(),
      });
    }

    if (includeProcessedImage && finalImage) {
      ctx.postMessage({
        type: 'processed_image',
        detectionId: detection.id,
        imageData: finalImage,
        rawImage: debug?.rawImage,
        stages: debug?.stages,
        timestamp: Date.now(),
      });
    }
  } catch (error) {
    console.error('[cardRecognitionWorker] Error collecting debug stages', error);
  }
}

// Process single detection and recognize card
async function processPreprocessedCard(
  detectionId: string,
  imageData: ImageData,
  processedDetections: ProcessedDetection[],
  recentCards: Array<{cardId: string, timestamp: number}>
): Promise<[MatchResult, string[]] | null> {
  const startTime = performance.now();

  try {
    // Start recognition timing (hashes will be generated on-demand in each tier)
    const recognitionStart = performance.now();

    const result = await recognizeCard(
      imageData,
      processedDetections,
      recentCards,
      detectionId,
      recognitionStart
    );

    if (!result) {
      const duration = performance.now() - startTime;

      // Send detailed failure information
      ctx.postMessage({
        type: 'status',
        status: 'recognition_failed',
        detectionId,
        success: false,
        details: {
          duration,
          stage: 'card_recognition'
        }
      });

      return null;
    }

    // Log successful recognition with performance data
    const duration = performance.now() - startTime;
    ctx.postMessage({
      type: 'performance_metric',
      metric: 'processing_complete',
      detectionId,
      durationMs: duration,
      distance: result.result.distance,
      cardId: result.result.cardId
    });

    return [result.result, result.allHashes];
  } catch (error) {
    //console.error('Error processing detection:', error);
    ctx.postMessage({
      type: 'performance_metric',
      metric: 'processing_error',
      detectionId,
      error: error instanceof Error ? error.message : String(error)
    });
    return null;
  }
}

// Helper function to handle early exit when matches are found in a tier
function handleEarlyExitWithMatches(
  matches: MatchResult[],
  tierName: string,
  tierIndex: number,
  detectionId: string,
  startTime: number,
  recognitionStart: number,
  comparisonsCount: number,
  allHashes: string[]
): { result: MatchResult; allHashes: string[] } {
  const allMatches: Array<{ match: MatchResult; tier: string; tierIndex: number }> = [];
  matches.forEach((match) => {
    allMatches.push({
      match,
      tier: tierName,
      tierIndex
    });
  });

  // Calculate total database search time
  const databaseSearchDuration = performance.now() - startTime;

  // Log database search completion
  ctx.postMessage({
    type: 'recognition_substage',
    detectionId,
    substage: 'database_search',
    updates: {
      status: 'success',
      durationMs: databaseSearchDuration,
      cumulativeMs: performance.now() - recognitionStart,
      metadata: {
        candidatesFound: allMatches.length,
        comparisonsCount,
        searchType: 'multi_tier'
      }
    }
  });

  // Continue to match selection
  const matchSelectionStart = performance.now();
  ctx.postMessage({
    type: 'recognition_substage',
    detectionId,
    substage: 'match_selection',
    updates: {
      status: 'processing',
      startedAt: matchSelectionStart
    }
  });

  allMatches.sort((a, b) => {
    if (a.match.distance !== b.match.distance) {
      return a.match.distance - b.match.distance;
    }
    return a.tierIndex - b.tierIndex;
  });

  const bestMatch = allMatches[0].match;
  const matchSelectionDuration = performance.now() - matchSelectionStart;

  ctx.postMessage({
    type: 'recognition_substage',
    detectionId,
    substage: 'match_selection',
    updates: {
      status: 'success',
      durationMs: matchSelectionDuration,
      cumulativeMs: performance.now() - recognitionStart,
      metadata: {
        bestMatchDistance: bestMatch.distance,
        bestMatchSimilarity: 100 - (bestMatch.distance / 512) * 100,
        matchesConsidered: allMatches.length,
        candidates: allMatches.slice(0, 6).map(({ match }) => ({ cardId: match.cardId, distance: match.distance }))
      }
    }
  });

  return { result: bestMatch, allHashes };
}

// Attempts to recognize a card from the cleaned image data
// @param imageData Cleaned image data of the card
// @returns Match result and all generated hashes, or null
async function recognizeCard(
  imageData: ImageData,
  processedDetections: ProcessedDetection[],
  recentCards: Array<{cardId: string, timestamp: number}>,
  detectionId: string,
  recognitionStart: number
): Promise<{ result: MatchResult; allHashes: string[] } | null> {
  const startTime = performance.now();

  try {
    if (!cardHashDatabase) {
      throw new Error('Card hash database not loaded');
    }

    // Every tier searches the filtered view so a set filter can never be bypassed
    const searchDatabase = activeHashDatabase ?? cardHashDatabase;

    // Log database search start
    ctx.postMessage({
      type: 'recognition_substage',
      detectionId,
      substage: 'database_search',
      updates: {
        status: 'processing',
        startedAt: startTime
      }
    });

    // Generate only the base hash for Tier 1 & 2 (no transformations yet)
    const baseHashStart = performance.now();
    const baseHash = hashImageData(imageData, DEFAULT_HASH_SIZE, HashMode.PHASH_ONLY);
    const baseHashMs = performance.now() - baseHashStart;
    const baseHashes = [baseHash];

    // Track generated hashes for later tiers
    let fullHashes: string[] = []; // Will be generated in Tier 3
    let topHashes: string[] = []; // Will be generated in Tier 4

    // Collect all hashes for return value
    const allHashes: string[] = [...baseHashes];

    const processedDetectionHashes: HashList = Object.create(null);

    processedDetections.forEach((detection) => {
      if (detection.imageDataHashes && detection.matchedCardId) {
        // Cards recognized before the filter changed must not come back through Tier 1
        if (allowedCardIds && !allowedCardIds.has(detection.matchedCardId)) {
          return;
        }
        detection.imageDataHashes.forEach((hash) => {
          if (!processedDetectionHashes[hash]) {
            processedDetectionHashes[hash] = [];
          }
          processedDetectionHashes[hash].push(detection.matchedCardId!);
        });
      }
    });

    const allTierResults: Array<{ tier: string; matches: MatchResult[]; debugInfo: any }> = [];

    // Tier 1: processed detections cache
    const tier1StartTime = performance.now();
    const processedOptimizedDb = Object.keys(processedDetectionHashes).length > 0
      ? createOptimizedHashDatabase(processedDetectionHashes)
      : null;

    let processedDetectionMatches: MatchResult[] = [];
    let tier1DebugResults: {
      allMatches?: MatchResult[];
      acceptedMatches: MatchResult[];
      totalCandidates?: number;
      earlyExits?: number;
    } = { acceptedMatches: [] };

    if (processedOptimizedDb && processedOptimizedDb.totalHashes > 0) {
      if (isDebugMode) {
        const optimizedResults = findTopMatchesOptimizedDebug(baseHashes, processedOptimizedDb, FULL_HASH_DISTANCE_THRESHOLD, 'hash');
        tier1DebugResults = {
          allMatches: optimizedResults.allMatches,
          acceptedMatches: optimizedResults.acceptedMatches,
          totalCandidates: optimizedResults.totalCandidates,
          earlyExits: optimizedResults.earlyExits
        };
        processedDetectionMatches = optimizedResults.acceptedMatches;
      } else {
        processedDetectionMatches = findTopMatchesOptimized(baseHashes, processedOptimizedDb, FULL_HASH_DISTANCE_THRESHOLD, 'hash');
        tier1DebugResults = { acceptedMatches: processedDetectionMatches };
      }
    } else {
      if (isDebugMode) {
        tier1DebugResults = findTopMatchesDebug(baseHashes, processedDetectionHashes, FULL_HASH_DISTANCE_THRESHOLD);
        processedDetectionMatches = tier1DebugResults.acceptedMatches;
      } else {
        processedDetectionMatches = findTopMatches(baseHashes, processedDetectionHashes, FULL_HASH_DISTANCE_THRESHOLD);
        tier1DebugResults = { acceptedMatches: processedDetectionMatches };
      }
    }

    const tier1Duration = performance.now() - tier1StartTime;
    const tier1DebugInfo = isDebugMode ? {
      type: 'debug_top_matches',
      tier: 'tier1_processed_detection',
      detectionId,
      topMatches: tier1DebugResults.allMatches,
      acceptedMatches: tier1DebugResults.acceptedMatches,
      threshold: FULL_HASH_DISTANCE_THRESHOLD,
      totalCandidates: tier1DebugResults.totalCandidates ?? (processedOptimizedDb?.totalHashes ?? 0),
      imageHashes: baseHashes,
      durationMs: tier1Duration,
      earlyExits: tier1DebugResults.earlyExits ?? 0
    } : null;

    allTierResults.push({
      tier: 'processed_detection',
      matches: processedDetectionMatches,
      debugInfo: tier1DebugInfo
    });

    if (isDebugMode && tier1DebugInfo) {
      ctx.postMessage(tier1DebugInfo);
    }

    // Log Tier 1 completion
    ctx.postMessage({
      type: 'recognition_substage_tier',
      detectionId,
      substage: 'database_search',
      tier: {
        name: 'Tier 1: Processed Cache',
        key: 'processed_detection',
        durationMs: tier1Duration + baseHashMs,
        candidatesFound: tier1DebugResults.totalCandidates ?? (processedOptimizedDb?.totalHashes ?? 0),
        comparisonsCount: processedOptimizedDb?.totalHashes ?? 0,
        matchesAccepted: processedDetectionMatches.length,
        status: processedDetectionMatches.length > 0 ? 'success' : 'no_matches',
        // Tier 1 generates base hash and searches cache
        hashingDetails: {
          hashes: [
            { type: 'base hash', timeMs: baseHashMs }
          ],
          totalMs: baseHashMs
        },
        matchingDetails: {
          searchMs: tier1Duration,
          note: 'Uses hashes from recently processed detections'
        }
      }
    });

    // Early exit if Tier 1 found matches
    if (processedDetectionMatches.length > 0) {
      return handleEarlyExitWithMatches(
        processedDetectionMatches,
        'processed_detection',
        0,
        detectionId,
        startTime,
        recognitionStart,
        tier1DebugResults.totalCandidates ?? (processedOptimizedDb?.totalHashes ?? 0),
        allHashes
      );
    }

    // Tier 2: recent recognised cards
    const recentCardHashes: HashList = Object.create(null);
    if (recentCards.length > 0 && cardHashLookup) {
      for (const { cardId } of recentCards) {
        const hashesForCard = cardHashLookup[cardId];
        if (!hashesForCard) continue;
        hashesForCard.forEach((hash) => {
          if (!recentCardHashes[hash]) {
            recentCardHashes[hash] = [];
          }
          recentCardHashes[hash].push(cardId);
        });
      }
    }

    let recentMatches: MatchResult[] = [];
    let tier2DebugInfo: any = null;

    if (Object.keys(recentCardHashes).length > 0) {
      const tier2StartTime = performance.now();
      const recentOptimizedDb = createOptimizedHashDatabase(recentCardHashes);

      if (isDebugMode) {
        const tier2Results = findTopMatchesOptimizedDebug(baseHashes, recentOptimizedDb, FULL_HASH_DISTANCE_THRESHOLD, 'hash');
        recentMatches = tier2Results.acceptedMatches;
        tier2DebugInfo = {
          type: 'debug_top_matches',
          tier: 'tier2_recent_cards',
          detectionId,
          topMatches: tier2Results.allMatches,
          acceptedMatches: tier2Results.acceptedMatches,
          threshold: FULL_HASH_DISTANCE_THRESHOLD,
          totalCandidates: tier2Results.totalCandidates,
          imageHashes: baseHashes,
          durationMs: performance.now() - tier2StartTime,
          recentCardsCount: recentCards.length,
          earlyExits: tier2Results.earlyExits
        };
      } else {
        recentMatches = findTopMatchesOptimized(baseHashes, recentOptimizedDb, FULL_HASH_DISTANCE_THRESHOLD, 'hash');
      }
    } else if (isDebugMode) {
      tier2DebugInfo = {
        type: 'debug_top_matches',
        tier: 'tier2_recent_cards',
        detectionId,
        topMatches: [],
        acceptedMatches: [],
        threshold: FULL_HASH_DISTANCE_THRESHOLD,
        totalCandidates: 0,
        imageHashes: baseHashes,
        durationMs: 0,
        recentCardsCount: recentCards.length,
        skipped: 'No recent cards available'
      };
    }

    allTierResults.push({
      tier: 'recent_card',
      matches: recentMatches,
      debugInfo: tier2DebugInfo
    });

    if (isDebugMode && tier2DebugInfo) {
      ctx.postMessage(tier2DebugInfo);
    }

    // Log Tier 2 completion
    const tier2Duration = tier2DebugInfo?.durationMs ?? 0;
    const tier2Candidates = tier2DebugInfo?.totalCandidates ?? 0;
    const tier2HasData = Object.keys(recentCardHashes).length > 0;
    ctx.postMessage({
      type: 'recognition_substage_tier',
      detectionId,
      substage: 'database_search',
      tier: {
        name: 'Tier 2: Recent Cards',
        key: 'recent_card',
        durationMs: tier2Duration,
        candidatesFound: tier2Candidates,
        comparisonsCount: tier2Candidates,
        matchesAccepted: recentMatches.length,
        status: !tier2HasData ? 'skipped' : (recentMatches.length > 0 ? 'success' : 'no_matches'),
        // Tier 2 only has matching (uses pre-existing hashes from recently recognized cards)
        matchingDetails: {
          searchMs: tier2Duration,
          note: !tier2HasData ? 'No recent cards available' : 'Uses hashes from recently recognized cards'
        }
      }
    });

    // Early exit if Tier 2 found matches
    if (recentMatches.length > 0) {
      const tier1And2Comparisons = (tier1DebugResults.totalCandidates ?? (processedOptimizedDb?.totalHashes ?? 0)) + tier2Candidates;
      return handleEarlyExitWithMatches(
        recentMatches,
        'recent_card',
        1,
        detectionId,
        startTime,
        recognitionStart,
        tier1And2Comparisons,
        allHashes
      );
    }

    // Tier 3: full database direct matching (both orientations via pre-computed database)
    // Note: Database now contains pre-computed flipped hashes, so single search covers both orientations
    // Reuse base hashes from Tier 1 to avoid redundant computation
    const tier3StartTime = performance.now();
    fullHashes = baseHashes; // Reuse from Tier 1
    const regularHash = baseHashes; // Single hash array (already computed in Tier 1)

    let directMatches: MatchResult[] = [];
    let tier3DebugResults: {
      allMatches?: MatchResult[];
      acceptedMatches: MatchResult[];
      totalCandidates?: number;
      earlyExits?: number;
    } = { acceptedMatches: [] };

    let tier3SearchMs = 0;

    // Search with regular hash against database (which includes pre-computed flips)
    const searchStart = performance.now();
    if (optimizedFullHashDb && optimizedFullHashDb.totalHashes > 0) {
      if (isDebugMode) {
        const optimizedResults = findTopMatchesOptimizedDebug(regularHash, optimizedFullHashDb, FULL_HASH_DISTANCE_THRESHOLD, 'hash');
        tier3DebugResults = {
          allMatches: optimizedResults.allMatches,
          acceptedMatches: optimizedResults.acceptedMatches,
          totalCandidates: optimizedResults.totalCandidates,
          earlyExits: optimizedResults.earlyExits
        };
        directMatches = optimizedResults.acceptedMatches;
      } else {
        directMatches = findTopMatchesOptimized(regularHash, optimizedFullHashDb, FULL_HASH_DISTANCE_THRESHOLD, 'hash');
        tier3DebugResults = { acceptedMatches: directMatches };
      }
    } else {
      if (isDebugMode) {
        tier3DebugResults = findTopMatchesDebug(regularHash, searchDatabase.full_hashes, FULL_HASH_DISTANCE_THRESHOLD);
        directMatches = tier3DebugResults.acceptedMatches;
      } else {
        directMatches = findTopMatches(regularHash, searchDatabase.full_hashes, FULL_HASH_DISTANCE_THRESHOLD);
        tier3DebugResults = { acceptedMatches: directMatches };
      }
    }
    tier3SearchMs = performance.now() - searchStart;

    // Calculate tier duration (only searching, hashes reused from Tier 1)
    const tier3Duration = performance.now() - tier3StartTime;

    // Store hashes for Tier 5 reuse
    const tier3BaseHashes = fullHashes;
    const tier3DebugInfo = isDebugMode ? {
      type: 'debug_top_matches',
      tier: 'tier3_fast_database',
      detectionId,
      topMatches: tier3DebugResults.allMatches,
      acceptedMatches: tier3DebugResults.acceptedMatches,
      threshold: FULL_HASH_DISTANCE_THRESHOLD,
      totalCandidates: tier3DebugResults.totalCandidates ?? (optimizedFullHashDb?.totalHashes ?? 0),
      imageHashes: tier3BaseHashes, // Reused from Tier 1
      durationMs: tier3Duration,
      earlyExits: tier3DebugResults.earlyExits ?? 0,
      optimized: !!optimizedFullHashDb
    } : null;

    allTierResults.push({
      tier: 'fast_database',
      matches: directMatches,
      debugInfo: tier3DebugInfo
    });

    if (isDebugMode && tier3DebugInfo) {
      ctx.postMessage(tier3DebugInfo);
    }

    // Log Tier 3 completion with new timing structure
    ctx.postMessage({
      type: 'recognition_substage_tier',
      detectionId,
      substage: 'database_search',
      tier: {
        name: 'Tier 3: Full Database',
        key: 'fast_database',
        durationMs: tier3Duration,
        candidatesFound: tier3DebugResults.totalCandidates ?? (optimizedFullHashDb?.totalHashes ?? 0),
        comparisonsCount: optimizedFullHashDb?.totalHashes ?? Object.keys(searchDatabase.full_hashes).length,
        matchesAccepted: directMatches.length,
        status: directMatches.length > 0 ? 'success' : 'no_matches',
        // Tier 3 reuses hashes from Tier 1 - only performs matching
        hashingDetails: {
          hashes: [
            { type: 'regular hash (reused from Tier 1)', timeMs: 0 }
          ],
          totalMs: 0
        },
        matchingDetails: {
          searchMs: tier3SearchMs
        }
      }
    });

    // Early exit if Tier 3 found matches
    if (directMatches.length > 0) {
      const tier1To3Comparisons = (tier1DebugResults.totalCandidates ?? (processedOptimizedDb?.totalHashes ?? 0))
        + tier2Candidates
        + (optimizedFullHashDb?.totalHashes ?? Object.keys(searchDatabase.full_hashes).length);
      return handleEarlyExitWithMatches(
        directMatches,
        'fast_database',
        2,
        detectionId,
        startTime,
        recognitionStart,
        tier1To3Comparisons,
        allHashes
      );
    }

    // Tier 4: partial hash validation (top/left crops) with orientation awareness
    // Generate crop hashes on-demand
    const partialTierStart = performance.now();
    const tier4TopHashResult = hashNormalCardWithTiming(imageData);
    // DISABLED: left_hash causes false positives on location cards
    // const tier4LeftHashResult = hashLocationCardWithTiming(imageData);
    topHashes = Array.from(tier4TopHashResult.hashes);
    // DISABLED: left_hash causes false positives on location cards
    // leftHashes = Array.from(tier4LeftHashResult.hashes);
    topHashes.forEach(hash => { if (!allHashes.includes(hash)) allHashes.push(hash); });
    // DISABLED: left_hash causes false positives on location cards
    // leftHashes.forEach(hash => { if (!allHashes.includes(hash)) allHashes.push(hash); });

    // Track occurrences and best distance per card (similar to Tier 5)
    const partialOccurrenceMap = new Map<string, number>();
    const partialBestDistance = new Map<string, number>();
    const partialBestMatch = new Map<string, MatchResult>(); // Store full match result with hash info
    const partialDebugDetails: any[] = [];

    const recordPartialMatches = (matches: MatchResult[]) => {
      matches.forEach((match) => {
        // Count how many crop hashes matched this card
        partialOccurrenceMap.set(
          match.cardId,
          (partialOccurrenceMap.get(match.cardId) || 0) + 1
        );

        // Track the best (lowest) distance for this card
        const existing = partialBestDistance.get(match.cardId);
        if (!existing || match.distance < existing) {
          partialBestDistance.set(match.cardId, match.distance);
          partialBestMatch.set(match.cardId, match); // Store the full match with hash info
        }
      });
    };

    // Search with top hashes (from normal orientation)
    if (topHashes.length > 0 && optimizedTopHashDb && optimizedTopHashDb.totalHashes > 0) {
      if (isDebugMode) {
        const topResults = findTopMatchesOptimizedDebug(topHashes, optimizedTopHashDb, PARTIAL_HASH_DISTANCE_THRESHOLD, 'top_hash');
        recordPartialMatches(topResults.acceptedMatches);
        partialDebugDetails.push({ orientation: 'top', ...topResults });
      } else {
        recordPartialMatches(findTopMatchesOptimized(topHashes, optimizedTopHashDb, PARTIAL_HASH_DISTANCE_THRESHOLD, 'top_hash'));
      }
    }

    // DISABLED: left_hash causes false positives on location cards
    // Search with left hashes (from normal orientation)
    // if (leftHashes.length > 0 && optimizedLeftHashDb && optimizedLeftHashDb.totalHashes > 0) {
    //   if (isDebugMode) {
    //     const leftResults = findTopMatchesOptimizedDebug(leftHashes, optimizedLeftHashDb, PARTIAL_HASH_DISTANCE_THRESHOLD, 'left_hash');
    //     recordPartialMatches(leftResults.acceptedMatches);
    //     partialDebugDetails.push({ orientation: 'left', ...leftResults });
    //   } else {
    //     recordPartialMatches(findTopMatchesOptimized(leftHashes, optimizedLeftHashDb, PARTIAL_HASH_DISTANCE_THRESHOLD, 'left_hash'));
    //   }
    // }

    // Rank candidates by occurrence frequency first, then by distance
    // This favors cards that match multiple crops over single-crop matches
    const rankedCandidates = Array.from(partialOccurrenceMap.entries())
      .map(([cardId, occurrences]) => ({
        cardId,
        distance: partialBestDistance.get(cardId)!,
        occurrences
      }))
      .sort((a, b) => {
        // Primary sort: more occurrences = better (more crops matched)
        if (b.occurrences !== a.occurrences) {
          return b.occurrences - a.occurrences;
        }
        // Secondary sort: lower distance = better (higher quality match)
        return a.distance - b.distance;
      });

    // Convert ranked candidates back to Map format for validation
    const hashBitLength = 512; // Standard perceptual hash bit length
    const partialCandidateMap = new Map<string, MatchResult>(
      rankedCandidates.map(c => {
        const bestMatch = partialBestMatch.get(c.cardId);
        return [
          c.cardId,
          {
            cardId: c.cardId,
            distance: c.distance,
            similarity: Math.round((100 - (c.distance / hashBitLength * 100)) * 100) / 100,
            matchedHashType: bestMatch?.matchedHashType,
            matchedHashValue: bestMatch?.matchedHashValue,
            queryHash: bestMatch?.queryHash
          }
        ];
      })
    );

    const validatedPartialMatches = validatePartialCandidates(partialCandidateMap, fullHashes, PARTIAL_FULL_VALIDATION_THRESHOLD);

    // Calculate tier duration (includes hash generation + searching)
    const partialDuration = performance.now() - partialTierStart;

    const partialDebugInfo = isDebugMode ? {
      type: 'debug_top_matches',
      tier: 'tier4_partial_validation',
      detectionId,
      topMatches: partialDebugDetails.flatMap((detail: any) =>
        detail.allMatches?.map((match: MatchResult) => ({ ...match, orientation: detail.orientation })) ?? []
      ),
      acceptedMatches: validatedPartialMatches,
      threshold: PARTIAL_HASH_DISTANCE_THRESHOLD,
      totalCandidates: partialCandidateMap.size,
      rankedCandidates: rankedCandidates.slice(0, 10), // Top 10 with occurrence counts
      imageHashes: [...topHashes], // UPDATED: left_hash disabled
      durationMs: partialDuration,
      validationThreshold: PARTIAL_FULL_VALIDATION_THRESHOLD,
      details: partialDebugDetails
    } : null;

    allTierResults.push({
      tier: 'partial_validation',
      matches: validatedPartialMatches,
      debugInfo: partialDebugInfo
    });

    if (isDebugMode && partialDebugInfo) {
      ctx.postMessage(partialDebugInfo);
    }

    // Log Tier 4 completion with new timing structure
    const tier4TotalComparisons = partialDebugDetails.reduce((sum, detail) =>
      sum + (detail.totalCandidates ?? 0), 0
    );

    // Calculate matching time (excluding hash generation)
    // UPDATED: left_hash disabled, only using top_hash
    const partialSearchDuration = tier4TotalComparisons > 0
      ? partialDuration - tier4TopHashResult.timing.totalMs
      : 0;

    // Use only top hash transformations (left_hash disabled)
    const tier4AllTransformations = [
      ...tier4TopHashResult.transformations
    ];
    const tier4TransformMs = tier4TopHashResult.timing.transformMs;

    // Use only top hash (left_hash disabled)
    const tier4AllHashes = [
      { type: 'top crop hash', timeMs: tier4TopHashResult.timing.hashingMs / 2 },
      { type: 'bottom crop hash', timeMs: tier4TopHashResult.timing.hashingMs / 2 }
      // DISABLED: left_hash causes false positives
      // { type: 'left crop hash', timeMs: tier4LeftHashResult.timing.hashingMs / 2 },
      // { type: 'right crop hash', timeMs: tier4LeftHashResult.timing.hashingMs / 2 }
    ];
    const tier4HashingMs = tier4TopHashResult.timing.hashingMs;

    ctx.postMessage({
      type: 'recognition_substage_tier',
      detectionId,
      substage: 'database_search',
      tier: {
        name: 'Tier 4: Partial Validation',
        key: 'partial_validation',
        durationMs: partialDuration,
        candidatesFound: partialCandidateMap.size,
        comparisonsCount: tier4TotalComparisons,
        matchesAccepted: validatedPartialMatches.length,
        status: validatedPartialMatches.length > 0 ? 'success' : 'no_matches',
        // New timing structure: transformation → hashing → matching
        transformationDetails: {
          transformations: tier4AllTransformations,
          totalMs: tier4TransformMs
        },
        hashingDetails: {
          hashes: tier4AllHashes,
          totalMs: tier4HashingMs
        },
        matchingDetails: {
          searchMs: partialSearchDuration,
          note: `Searches ${tier4TotalComparisons} candidates using top crop only (left_hash disabled due to false positives)`
        }
      }
    });

    // Early exit if Tier 4 found matches
    if (validatedPartialMatches.length > 0) {
      const tier1To4Comparisons = (tier1DebugResults.totalCandidates ?? (processedOptimizedDb?.totalHashes ?? 0))
        + tier2Candidates
        + (optimizedFullHashDb?.totalHashes ?? Object.keys(searchDatabase.full_hashes).length)
        + tier4TotalComparisons;
      return handleEarlyExitWithMatches(
        validatedPartialMatches,
        'partial_validation',
        3,
        detectionId,
        startTime,
        recognitionStart,
        tier1To4Comparisons,
        allHashes
      );
    }

    // Tier 5: comprehensive search with transformations
    // Tests zoom levels (0%, 2%, 4%) to handle padding from cleaning
    // Tests rotation angles (-2°, 0°, +2°) to handle card positioning
    // Total transformations: 3 zoom × 3 angles = 9 variants per card
    // Reuses base hashes from Tier 3 (angle=0, zoom=0) to avoid redundant computation
    const tier5Start = performance.now();
    const tier5Result = findMatchingCardsWithTiming(
      imageData,
      searchDatabase,
      1,
      FULL_HASH_DISTANCE_THRESHOLD,
      tier3BaseHashes, // Reuse Tier 3 hashes (angle=0, zoom=0)
      [0, 2, 4], // Zoom levels: 0% (reused), 2%, 4% padding removal
      HashMode.PHASH_ONLY, // Use pHash for better artistic similarity
      optimizedFullHashDb ?? undefined // Use optimized byte-based comparison for performance
    );
    const comprehensiveMatches = tier5Result.matches;
    const tier5Duration = performance.now() - tier5Start;

    const tier5DebugInfo = isDebugMode ? {
      type: 'debug_top_matches',
      tier: 'tier5_comprehensive',
      detectionId,
      topMatches: comprehensiveMatches.length > 0 ? comprehensiveMatches : [],
      acceptedMatches: comprehensiveMatches,
      threshold: FULL_HASH_DISTANCE_THRESHOLD,
      totalCandidates: Object.keys(searchDatabase.full_hashes).length,
      imageHashes: tier3BaseHashes, // Base hashes from Tier 3
      durationMs: tier5Duration,
      timing: tier5Result.timing,
      note: 'Uses image transformations (rotation -4° to +4°, zoom 0-5%) to handle padding and angles, reusing base hashes from Tier 3. Total: 54 variants (6 zoom × 9 angles)'
    } : null;

    allTierResults.push({
      tier: 'comprehensive',
      matches: comprehensiveMatches,
      debugInfo: tier5DebugInfo
    });

    if (isDebugMode && tier5DebugInfo) {
      ctx.postMessage(tier5DebugInfo);
    }

    // Log Tier 5 completion with new timing structure
    const baseHashCount = tier3BaseHashes.length;
    const newTransformationCount = tier5Result.timing.transformationCount;
    const zoomMs = tier5Result.timing.breakdown.zoomMs;
    const rotationMs = tier5Result.timing.breakdown.rotationMs;

    ctx.postMessage({
      type: 'recognition_substage_tier',
      detectionId,
      substage: 'database_search',
      tier: {
        name: 'Tier 5: Comprehensive',
        key: 'comprehensive',
        durationMs: tier5Duration,
        candidatesFound: Object.keys(searchDatabase.full_hashes).length,
        comparisonsCount: Object.keys(searchDatabase.full_hashes).length,
        matchesAccepted: comprehensiveMatches.length,
        status: comprehensiveMatches.length > 0 ? 'success' : 'no_matches',
        // New timing structure: transformation → hashing → matching
        transformationDetails: {
          transformations: tier5Result.timing.transformations ?? [],
          totalMs: tier5Result.timing.totalTransformationMs,
          note: `Reused ${baseHashCount} base hashes from Tier 3, applied zoom (2%, 4%) + rotation transformations (${newTransformationCount} total)`
        },
        hashingDetails: {
          hashes: [
            { type: `${newTransformationCount * 2} variant hashes`, timeMs: tier5Result.timing.totalHashingMs ?? 0 }
          ],
          totalMs: tier5Result.timing.totalHashingMs ?? 0
        },
        matchingDetails: {
          searchMs: tier5Result.timing.totalMatchingMs,
          note: `Database search with zoom (${zoomMs.toFixed(1)}ms) + rotation (${rotationMs.toFixed(1)}ms) variants`
        }
      }
    });

    const allMatches: Array<{ match: MatchResult; tier: string; tierIndex: number }> = [];

    allTierResults.forEach((tierResult, index) => {
      tierResult.matches.forEach((match) => {
        allMatches.push({
          match,
          tier: tierResult.tier,
          tierIndex: index
        });
      });
    });

    // Calculate total database search time and candidates
    const databaseSearchDuration = performance.now() - startTime;
    const totalCandidatesFound = allMatches.length;

    // Log database search completion
    ctx.postMessage({
      type: 'recognition_substage',
      detectionId,
      substage: 'database_search',
      updates: {
        status: 'success',
        durationMs: databaseSearchDuration,
        cumulativeMs: performance.now() - recognitionStart,
        metadata: {
          candidatesFound: totalCandidatesFound,
          comparisonsCount: allTierResults.reduce((sum, tier) =>
            sum + (tier.debugInfo?.totalCandidates || 0), 0
          ),
          searchType: 'multi_tier'
        }
      }
    });

    if (allMatches.length > 0) {
      // Log match selection start
      const matchSelectionStart = performance.now();
      ctx.postMessage({
        type: 'recognition_substage',
        detectionId,
        substage: 'match_selection',
        updates: {
          status: 'processing',
          startedAt: matchSelectionStart
        }
      });

      allMatches.sort((a, b) => {
        if (a.match.distance !== b.match.distance) {
          return a.match.distance - b.match.distance;
        }
        return a.tierIndex - b.tierIndex;
      });

      const bestMatch = allMatches[0].match;
      const winningTier = allMatches[0].tier;
      const matchSelectionDuration = performance.now() - matchSelectionStart;

      // Log match selection completion
      ctx.postMessage({
        type: 'recognition_substage',
        detectionId,
        substage: 'match_selection',
        updates: {
          status: 'success',
          durationMs: matchSelectionDuration,
          cumulativeMs: performance.now() - recognitionStart,
          metadata: {
            bestMatchDistance: bestMatch.distance,
            bestMatchSimilarity: bestMatch.similarity,
            matchesConsidered: allMatches.length,
            candidates: allMatches.slice(0, 6).map(({ match }) => ({ cardId: match.cardId, distance: match.distance }))
          }
        }
      });

      ctx.postMessage({
        type: 'performance_metric',
        metric: 'recognition_success',
        tier: winningTier,
        detectionId,
        durationMs: performance.now() - startTime,
        distance: bestMatch.distance,
        cardId: bestMatch.cardId
      });

      if (isDebugMode) {
        ctx.postMessage({
          type: 'debug_top_matches',
          tier: 'final_success_summary',
          detectionId,
          topMatches: [bestMatch],
          acceptedMatches: [bestMatch],
          threshold: -1,
          totalCandidates: allMatches.length,
          imageHashes: allHashes, // Use all hashes from initial hash generation
          durationMs: performance.now() - startTime,
          note: `Best match (distance: ${bestMatch.distance}) found in ${winningTier} tier from ${allMatches.length} total matches`
        });
      }

      return { result: bestMatch, allHashes };
    }

    // No matches found - log match selection failure
    ctx.postMessage({
      type: 'recognition_substage',
      detectionId,
      substage: 'match_selection',
      updates: {
        status: 'failed',
        durationMs: 0,
        cumulativeMs: performance.now() - recognitionStart,
        lastError: 'no_matches_found',
        lastMessage: 'No matching cards found in any tier',
        metadata: {
          matchesConsidered: 0
        }
      }
    });

    if (isDebugMode) {
      ctx.postMessage({
        type: 'debug_top_matches',
        tier: 'final_failure_summary',
        detectionId,
        topMatches: [],
        acceptedMatches: [],
        threshold: -1,
        totalCandidates: 0,
        imageHashes: allHashes, // Use all hashes from initial hash generation
        durationMs: performance.now() - startTime,
        note: 'All tiers failed to find acceptable matches'
      });
    }

    // Collect near-matches from Tier 5 only (most comprehensive with transformations)
    // These are ranked by occurrence count across transformations + distance
    const topNearMatches = tier5Result.nearMatches || [];

    // Send near-match candidates if any found (for suggestion system)
    if (topNearMatches.length > 0) {
      ctx.postMessage({
        type: 'near_match_candidates',
        detectionId,
        candidates: topNearMatches.map(m => ({
          cardId: m.cardId,
          distance: m.distance,
          similarity: m.similarity,
          occurrences: m.occurrences,
          tier: 'comprehensive' // Always from Tier 5
        })),
        timestamp: Date.now()
      });

      // Also send to debug system for display in recognition tab (always send if we have near-matches)
      ctx.postMessage({
        type: 'debug_near_matches',
        detectionId,
        nearMatches: topNearMatches.map(m => ({
          cardId: m.cardId,
          distance: m.distance,
          similarity: m.similarity,
          occurrences: m.occurrences,
          tier: 'comprehensive' // Always from Tier 5
        })),
        timestamp: Date.now()
      });
    }

    logRecognitionFailure('no_match', performance.now() - startTime);
    return null;
  } catch (error) {
    logRecognitionFailure('error', performance.now() - startTime, error);
    return null;
  }
}

function validatePartialCandidates(
  candidateMap: Map<string, MatchResult>,
  detectionFullHashes: string[],
  maxValidationDistance: number
): MatchResult[] {
  if (!cardFullHashLookup || detectionFullHashes.length === 0 || candidateMap.size === 0) {
    return [];
  }

  const validated = new Map<string, MatchResult>();
  const hashBitLength = detectionFullHashes[0].length * 4;

  candidateMap.forEach((candidate, cardId) => {
    const cardHashes = cardFullHashLookup?.[cardId];
    if (!cardHashes || cardHashes.length === 0) {
      return;
    }

    let bestDistance = Number.POSITIVE_INFINITY;
    let perfectMatchFound = false;

    for (const detectionHash of detectionFullHashes) {
      for (const referenceHash of cardHashes) {
        const distance = hammingDistanceHexCapped(detectionHash, referenceHash, maxValidationDistance);
        if (distance < bestDistance) {
          bestDistance = distance;
        }
        if (distance === 0) {
          perfectMatchFound = true;
          break;
        }
      }
      if (perfectMatchFound) {
        break;
      }
    }

    if (bestDistance <= maxValidationDistance) {
      const similarity = 100 - (bestDistance / hashBitLength * 100);
      validated.set(cardId, {
        cardId,
        distance: bestDistance,
        similarity: Math.round(similarity * 100) / 100,
        matchedHashType: candidate.matchedHashType,
        matchedHashValue: candidate.matchedHashValue,
        queryHash: candidate.queryHash
      });
    }
  });

  return Array.from(validated.values())
    .sort((a, b) => a.distance - b.distance)
    .slice(0, 3);
}

// Performance logging helpers
function logRecognitionFailure(reason: string, durationMs: number, error?: any) {
  ctx.postMessage({
    type: 'performance_metric',
    metric: 'recognition_failure',
    reason,
    durationMs,
    error: error?.message
  });
}

// Wait for OpenCV to be ready
async function waitForOpenCV(): Promise<void> {
  try {
    await checkOpenCVReady();
  } catch (error) {
    //console.error('Error waiting for OpenCV:', error);
  }
}
