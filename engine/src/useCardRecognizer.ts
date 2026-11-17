'use client';

import { useState, useEffect, useRef, useCallback } from 'react';
import { Detection } from './detection-types';
import { detectionLogger } from './detection-logger';
import { debugLogger } from './debug-logger';
import {
  RecognitionProposalStore,
  type RecognitionProposal,
} from './recognition-proposals';
import type { RecognizerEngine } from './recognizer-engine';

// Track processed detections with their confidence
export interface ProcessedDetection {
  id: string;
  distance?: number;
  timestamp: number;
  inProgress?: boolean; // Track if this detection is currently being processed
  failedAttempts?: number; // Count failed recognition attempts
  matchedCardId?: string; // Track which card ID this detection matched with
  matchCount?: number; // Track how many times this detection matched with the same card
  imageDataHashes?: string[]; // Hashes of the image data from the detection
  lastFailedTimestamp?: number; // Track when the detection last failed for timeout retry
  stage?: 'preprocessing' | 'recognition';
  // Re-validation system fields
  lastProcessedTimestamp?: number; // When this detection was last fully processed
  lastPosition?: { x: number; y: number; width: number; height: number }; // Last known position
  isStationary?: boolean; // Whether this detection has been stationary
  lastValidationHash?: string; // Hash from last validation for comparison
  wasRevalidation?: boolean; // The in-flight worker pass is a re-validation
  revalidationMisses?: number; // Consecutive re-validations that failed to confirm any card
}

// After this many consecutive re-validation misses on a stationary detection,
// the stale card mapping is dropped instead of being kept "to prevent
// flickering" — the card under the box has almost certainly been swapped.
export const REVALIDATION_MISS_LIMIT = 2;

export type DetectionPipelineStageStatus = 'pending' | 'processing' | 'success' | 'failed';

export interface DetectionPipelineStageState {
  status: DetectionPipelineStageStatus;
  attempts: number;
  startedAt?: number;
  completedAt?: number;
  durationMs?: number;
  lastError?: string;
  lastMessage?: string;
}

// Recognition substage keys
export type RecognitionSubstageKey = 'hash_generation' | 'database_search' | 'match_selection';

// Tier information for database search breakdown
export interface DatabaseSearchTier {
  name: string;                    // e.g., "Tier 1: Processed Cache"
  key: string;                     // e.g., "processed_detection"
  durationMs: number;
  candidatesFound: number;
  comparisonsCount?: number;
  matchesAccepted: number;
  status: 'success' | 'skipped' | 'no_matches';
  note?: string;                   // Additional context
  transformationDetails?: {        // Transformation details (images → images)
    transformations: Array<{ type: string; timeMs: number }>;
    totalMs: number;
    note?: string;
  };
  hashingDetails?: {               // Hashing details (images → hashes)
    hashes: Array<{ type: string; timeMs: number }>;
    totalMs: number;
  };
  matchingDetails?: {              // Matching details (hashes → candidates)
    searchMs: number;
    note?: string;
  };
  transformationTiming?: {         // Transformation timing (for Tier 5 and similar) - LEGACY
    totalTransformationMs: number;
    totalMatchingMs: number;
    transformationCount: number;
    averageTransformationMs: number;
    breakdown: {
      rotationMs: number;
      zoomMs: number;
      hashMs: number;
      databaseSearchMs: number;
    };
  };
}

// Recognition substage state with detailed metadata
export interface RecognitionSubstageState {
  status: DetectionPipelineStageStatus;
  startedAt?: number;
  completedAt?: number;
  durationMs?: number;
  cumulativeMs?: number; // Time since recognition started
  metadata?: {
    // Hash generation metadata
    hashCount?: number;
    hashType?: string;

    // Database search metadata
    candidatesFound?: number;
    comparisonsCount?: number;
    searchType?: string; // 'coarse', 'fine', 'full'
    tiers?: DatabaseSearchTier[]; // Tier-level breakdown

    // Match selection metadata
    bestMatchDistance?: number;
    bestMatchSimilarity?: number;
    matchesConsidered?: number;
    /** Other results from the winning search, available without debug mode. */
    candidates?: Array<{ cardId: string; distance: number }>;
  };
  lastError?: string;
  lastMessage?: string;
}

export interface DetectionPipelineEntry {
  id: string;
  createdAt: number;
  lastUpdatedAt: number;
  stages: {
    cleaning: DetectionPipelineStageState;
    recognition: DetectionPipelineStageState;
  };
  // Recognition substages with detailed tracking
  recognitionSubstages?: Record<RecognitionSubstageKey, RecognitionSubstageState>;
  cardId?: string;
  lastKnownDistance?: number;
  // Hash matching metadata
  matchedHashType?: string;
  matchedHashValue?: string;
  queryHash?: string;
  // Near-match data for debug display
  nearMatches?: Array<{
    cardId: string;
    distance: number;
    similarity: number;
    occurrences: number;
    tier: string;
  }>;
}

// The two recognizers speak the same messages (recognizer-engine.ts). Each
// `new URL(...)` stays a literal so the bundler emits both workers.
const createWorker = (engine: RecognizerEngine) => {
  return engine === 'embedding'
    ? new Worker(new URL('./workers/cardEmbeddingWorker.ts', import.meta.url), { type: 'module' })
    : new Worker(new URL('./workers/cardRecognitionWorker.ts', import.meta.url), { type: 'module' });
};

/**
 * Improved utility function to calculate if detection has moved significantly
 *
 * IMPROVEMENTS:
 * - Increased thresholds: 15% for position (vs. 10%), 20% for size (vs. 10%)
 * - Separate thresholds for position vs. size changes for better tuning
 * - Minimum absolute pixel thresholds to handle small bounding boxes
 * - Detailed movement debugging with per-dimension analysis
 * - Returns structured result with movement details for debugging
 */
export const hasDetectionMoved = (
  currentBbox: { x: number; y: number; width: number; height: number },
  lastPosition: { x: number; y: number; width: number; height: number },
  positionThreshold: number = 0.15, // 15% for position changes (less sensitive)
  sizeThreshold: number = 0.20, // 20% for size changes (even less sensitive)
  debugLog: boolean = false
): { hasMoved: boolean; movementDetails?: any } => {
  // Calculate absolute differences
  const deltaX = Math.abs(currentBbox.x - lastPosition.x);
  const deltaY = Math.abs(currentBbox.y - lastPosition.y);
  const deltaWidth = Math.abs(currentBbox.width - lastPosition.width);
  const deltaHeight = Math.abs(currentBbox.height - lastPosition.height);

  // Calculate percentage-based thresholds
  const xThresholdPct = lastPosition.width * positionThreshold;
  const yThresholdPct = lastPosition.height * positionThreshold;
  const widthThresholdPct = lastPosition.width * sizeThreshold;
  const heightThresholdPct = lastPosition.height * sizeThreshold;

  // Set minimum absolute pixel thresholds to handle very small bounding boxes
  const minPositionThreshold = 8; // Minimum 8 pixels
  const minSizeThreshold = 12; // Minimum 12 pixels for size changes

  const xThreshold = Math.max(xThresholdPct, minPositionThreshold);
  const yThreshold = Math.max(yThresholdPct, minPositionThreshold);
  const widthThreshold = Math.max(widthThresholdPct, minSizeThreshold);
  const heightThreshold = Math.max(heightThresholdPct, minSizeThreshold);

  // Check each dimension
  const xMoved = deltaX > xThreshold;
  const yMoved = deltaY > yThreshold;
  const widthChanged = deltaWidth > widthThreshold;
  const heightChanged = deltaHeight > heightThreshold;

  const hasMoved = xMoved || yMoved || widthChanged || heightChanged;

  const movementDetails = {
    deltaX,
    deltaY,
    deltaWidth,
    deltaHeight,
    xThreshold,
    yThreshold,
    widthThreshold,
    heightThreshold,
    xMoved,
    yMoved,
    widthChanged,
    heightChanged,
    currentBbox,
    lastPosition,
    positionThreshold,
    sizeThreshold
  };

  if (debugLog && hasMoved) {
    debugLogger.movement('🚶 Detection Movement Detected:', {
      id: 'detection-movement',
      hasMoved,
      reasons: [
        ...(xMoved ? [`X moved: ${deltaX.toFixed(1)}px > ${xThreshold.toFixed(1)}px`] : []),
        ...(yMoved ? [`Y moved: ${deltaY.toFixed(1)}px > ${yThreshold.toFixed(1)}px`] : []),
        ...(widthChanged ? [`Width changed: ${deltaWidth.toFixed(1)}px > ${widthThreshold.toFixed(1)}px`] : []),
        ...(heightChanged ? [`Height changed: ${deltaHeight.toFixed(1)}px > ${heightThreshold.toFixed(1)}px`] : [])
      ],
      ...movementDetails
    });
  }

  return { hasMoved, movementDetails };
};

// Backward-compatible wrapper for simple boolean returns
export const hasDetectionMovedSimple = (
  currentBbox: { x: number; y: number; width: number; height: number },
  lastPosition: { x: number; y: number; width: number; height: number },
  positionThreshold?: number,
  sizeThreshold?: number
): boolean => {
  return hasDetectionMoved(currentBbox, lastPosition, positionThreshold, sizeThreshold).hasMoved;
};

// Simple hash similarity comparison (for image hashes)
export const calculateHashSimilarity = (hash1: string, hash2: string): number => {
  if (!hash1 || !hash2 || hash1.length !== hash2.length) {
    return 0;
  }

  let matches = 0;
  for (let i = 0; i < hash1.length; i++) {
    if (hash1[i] === hash2[i]) {
      matches++;
    }
  }

  return matches / hash1.length;
};

// Small delay after successful recognition to prevent rapid re-processing of the next frame
export const RECOGNITION_SUCCESS_COOLDOWN_MS = 300;

export interface CardRecognizerResult {
  recognizedCards: Array<{cardId: string, timestamp: number}>;
  isProcessing: boolean;
  error: string | null;
  detectionCardMap: Map<string, string>;
  failedDetections: Set<string>;
  latestRecognitionDebug: RecognitionDebugInfo | null;
  detectionPipeline: Map<string, DetectionPipelineEntry>;
  processedImages: Map<string, DetectionDebugImages>;
}

export interface RecognitionDebugInfo {
  status: 'recognized' | 'cleaning_failed' | 'recognition_failed' | 'processed_detection' | 'error';
  detectionId?: string;
  cardId?: string;
  distance?: number;
  durationMs?: number;
  timestamp: number;
  details?: Record<string, unknown>;
  processedImageData?: ImageData;
}

export interface DetectionDebugStage {
  key: string;
  label: string;
  imageData: ImageData;
  durationMs?: number;
  elapsedMs?: number;
}

export interface DetectionDebugImages {
  processed?: ImageData;
  raw?: ImageData;
  stages?: DetectionDebugStage[];
}

export const useCardRecognizer = (
  detections: Detection[],
  gameId: string = 'lorcana',
  disableCache: boolean = false,
  debugMode: boolean = false,
  revalidationThresholdMs: number = 5000, // Time before re-validating stationary detections (0 = always process)
  scanMode: boolean = false, // When true, optimizes for real-time scanning (disables caching, failure tracking, etc.)
  allowedCardIds: string[] | null = null, // Restricts recognition to these cards (e.g. a set filter). null = all cards
  /**
   * Minimum gap between two dispatches to the recognition worker
   * (scan-performance.ts). 0 — the default, and what every caller ran before
   * the scan page gained a slow/medium/fast control — means back-to-back: the
   * next crop goes out the moment the previous answer lands, which on a phone
   * is an unbroken OpenCV + hashing load with no idle gap at all. A non-zero
   * value rides the same cooldown machinery as RECOGNITION_SUCCESS_COOLDOWN_MS,
   * so a pending detection is retried by that timer, never dropped.
   */
  recognitionIntervalMs: number = 0,
  /**
   * Which worker names the cards (recognizer-engine.ts). Changing it tears
   * the worker down and starts the other one, like a game change. null means
   * "not decided yet" (the caller is still asking whether the game ships an
   * embedding bank): no worker is started, so a page never loads one
   * recognizer only to swap it for the other. The learned one has no set
   * filter of its own, so `allowedCardIds` is applied to its answers here
   * instead: a card outside the filter reads as "not recognized".
   */
  recognizer: RecognizerEngine | null = 'hash'
): CardRecognizerResult & {
  clearRecognizedCards: () => void;
  clearSingleDetection: (detectionId: string) => void;
  setRecognizedCards: React.Dispatch<React.SetStateAction<Array<{cardId: string, timestamp: number}>>>;
  setDetectionCardMap: React.Dispatch<React.SetStateAction<Map<string, string>>>;
  performanceMetrics: {
    hashGenerationTimes: number[];
    recognitionsByTier: Record<string, number>;
    tierDurations: Record<string, number[]>;
  };
  requestDetectionDebug: (detection: Detection) => void;
  suggestedCards: Map<string, {
    candidates: Array<{cardId: string, distance: number, similarity: number, occurrences: number}>;
    detectionId: string;
  }>;
  clearSuggestion: (detectionId: string) => void;
  /**
   * The pixels that produced a card id, captured at dispatch time
   * (recognition-proposals.ts). Null when there is no recent proposal for the
   * card. Callers must pin the result synchronously, before any await.
   */
  getRecognitionProposal: (cardId: string, maxAgeMs?: number) => RecognitionProposal | null;
} => {
  // Kept in a ref so worker (re)initialization can send the filter without re-creating the worker
  const allowedCardIdsRef = useRef<string[] | null>(allowedCardIds);
  allowedCardIdsRef.current = allowedCardIds;
  const allowedCardSet = useRef<{ ids: string[] | null; set: Set<string> | null }>({ ids: null, set: null });
  const isAllowedCard = (cardId: string): boolean => {
    const ids = allowedCardIdsRef.current;
    if (!ids) return true;
    if (allowedCardSet.current.ids !== ids) allowedCardSet.current = { ids, set: new Set(ids) };
    return allowedCardSet.current.set!.has(cardId);
  };

  const [recognizedCards, setRecognizedCards] = useState<Array<{cardId: string, timestamp: number}>>([]);
  const [isProcessing, setIsProcessing] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [detectionCardMap, setDetectionCardMap] = useState<Map<string, string>>(new Map());
  const [failedDetections, setFailedDetections] = useState<Set<string>>(new Set());
  const [latestRecognitionDebug, setLatestRecognitionDebug] = useState<RecognitionDebugInfo | null>(null);
  const [processedImages, setProcessedImages] = useState<Map<string, DetectionDebugImages>>(new Map());

  // Track near-match candidates per detection (rolling 15-frame window)
  const nearMatchTracker = useRef<Map<string, {
    history: Array<{cardId: string, distance: number, similarity: number, timestamp: number}>;
    lastUpdated: number;
  }>>(new Map());

  // Suggestions ready to show in UI
  const [suggestedCards, setSuggestedCards] = useState<Map<string, {
    candidates: Array<{cardId: string, distance: number, similarity: number, occurrences: number}>;
    detectionId: string;
  }>>(new Map());

  const worker = useRef<Worker | null>(null);
  const pendingRecognitionContextRef = useRef<{
    detectionId: string;
    recentCards: Array<{ cardId: string; timestamp: number }>;
  } | null>(null);

  // For scan mode: support multiple concurrent contexts
  const pendingRecognitionContextsRef = useRef<Map<string, {
    detectionId: string;
    recentCards: Array<{ cardId: string; timestamp: number }>;
  }>>(new Map());
  const processNextDetectionRef = useRef<() => void>(() => {});
  /**
   * Recognition proposals: the dispatched Detection (pixels included) kept
   * addressable by detection id so a consumer can re-read the very crop that
   * produced a card id. Bounded and reset-aware — see recognition-proposals.ts.
   */
  const recognitionProposalsRef = useRef<RecognitionProposalStore>(new RecognitionProposalStore());
  const recognitionCooldownUntilRef = useRef<number>(0);
  const recognitionCooldownTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Read at dispatch time so changing the mode mid-session applies to the very
  // next crop without rebuilding processNextDetection (and its worker).
  const recognitionIntervalRef = useRef<number>(recognitionIntervalMs);
  recognitionIntervalRef.current = recognitionIntervalMs;
  // LRU cache for processedDetections to prevent accumulation
  const MAX_PROCESSED_DETECTIONS = 50;
  const processedDetections = useRef<ProcessedDetection[]>([]);

  // Helper function to manage processedDetections LRU cache
  const addToProcessedDetections = useCallback((detection: ProcessedDetection) => {
    processedDetections.current = processedDetections.current.filter(d => d.id !== detection.id);
    processedDetections.current.unshift(detection);

    // Maintain LRU cache size
    if (processedDetections.current.length > MAX_PROCESSED_DETECTIONS) {
      processedDetections.current = processedDetections.current.slice(0, MAX_PROCESSED_DETECTIONS);
    }
  }, []);

  // Helper function to update existing processedDetection
  const updateProcessedDetection = useCallback((detectionId: string, updates: Partial<ProcessedDetection>) => {
    const index = processedDetections.current.findIndex(d => d.id === detectionId);
    if (index >= 0) {
      processedDetections.current[index] = { ...processedDetections.current[index], ...updates };
      // Move to front of LRU cache
      const updated = processedDetections.current.splice(index, 1)[0];
      processedDetections.current.unshift(updated);
    }
  }, []);
  const processedImagesRef = useRef<Map<string, DetectionDebugImages>>(new Map());
  const detectionPipelineRef = useRef<Map<string, DetectionPipelineEntry>>(new Map());
  const [detectionPipelineState, setDetectionPipelineState] = useState<Map<string, DetectionPipelineEntry>>(new Map());

  const MAX_PIPELINE_ENTRIES = 500;

  const commitPipelineState = useCallback(() => {
    setDetectionPipelineState(new Map(detectionPipelineRef.current));
  }, []);

  const ensurePipelineEntry = useCallback((detectionId: string, metadata?: { createdAt?: number }) => {
    let entry = detectionPipelineRef.current.get(detectionId);
    if (!entry) {
      const createdAt = metadata?.createdAt ?? Date.now();
      entry = {
        id: detectionId,
        createdAt,
        lastUpdatedAt: createdAt,
        stages: {
          cleaning: { status: 'pending', attempts: 0 },
          recognition: { status: 'pending', attempts: 0 }
        }
      };
      detectionPipelineRef.current.set(detectionId, entry);

      if (detectionPipelineRef.current.size > MAX_PIPELINE_ENTRIES) {
        let oldestId: string | null = null;
        let oldestTimestamp = Number.POSITIVE_INFINITY;
        detectionPipelineRef.current.forEach((value, key) => {
          if (value.createdAt < oldestTimestamp) {
            oldestTimestamp = value.createdAt;
            oldestId = key;
          }
        });

        if (oldestId) {
          detectionPipelineRef.current.delete(oldestId);
        }
      }

      commitPipelineState();
    }

    return entry;
  }, [commitPipelineState]);

  const updatePipelineStage = useCallback((
    detectionId: string,
    stage: keyof DetectionPipelineEntry['stages'],
    updates: Partial<DetectionPipelineStageState> & { status?: DetectionPipelineStageStatus }
  ) => {
    const now = Date.now();
    const entry = ensurePipelineEntry(detectionId);
    const previousStage = entry.stages[stage];

    let status = updates.status ?? previousStage.status;
    let attempts = updates.attempts ?? previousStage.attempts ?? 0;
    let startedAt = updates.startedAt ?? previousStage.startedAt;
    let completedAt = updates.completedAt ?? previousStage.completedAt;
    let durationMs = updates.durationMs ?? previousStage.durationMs;
    let lastError = updates.lastError ?? previousStage.lastError;
    let lastMessage = updates.lastMessage ?? previousStage.lastMessage;

    if (updates.status === 'processing') {
      status = 'processing';
      attempts = attempts + 1;
      startedAt = updates.startedAt ?? now;
      completedAt = undefined;
      durationMs = undefined;
      lastError = undefined;
      lastMessage = undefined;
    } else if (updates.status === 'pending') {
      status = 'pending';
      attempts = 0;
      startedAt = undefined;
      completedAt = undefined;
      durationMs = undefined;
      lastError = undefined;
      lastMessage = undefined;
    } else if (updates.status === 'success' || updates.status === 'failed') {
      status = updates.status;
      if (!startedAt) {
        startedAt = previousStage.startedAt ?? now;
      }
      completedAt = updates.completedAt ?? now;
      if (typeof updates.durationMs === 'number') {
        durationMs = updates.durationMs;
      } else if (startedAt) {
        durationMs = completedAt - startedAt;
      }
      if (updates.status === 'success') {
        lastError = undefined;
        lastMessage = undefined;
      } else if (updates.status === 'failed') {
        lastError = updates.lastError ?? lastError;
        lastMessage = updates.lastMessage ?? lastMessage;
      }
    } else {
      if (typeof updates.durationMs === 'number') {
        durationMs = updates.durationMs;
      }
      if (typeof updates.startedAt === 'number') {
        startedAt = updates.startedAt;
      }
      if (typeof updates.completedAt === 'number') {
        completedAt = updates.completedAt;
      }
    }

    entry.stages[stage] = {
      status,
      attempts,
      startedAt,
      completedAt,
      durationMs,
      lastError,
      lastMessage,
    };

    entry.lastUpdatedAt = now;
    detectionPipelineRef.current.set(detectionId, { ...entry });
    commitPipelineState();
  }, [commitPipelineState, ensurePipelineEntry]);

  const updatePipelineMeta = useCallback((
    detectionId: string,
    meta: Partial<Omit<DetectionPipelineEntry, 'id' | 'stages'>>
  ) => {
    const entry = ensurePipelineEntry(detectionId);
    const updatedEntry: DetectionPipelineEntry = {
      ...entry,
      ...meta,
      stages: entry.stages,
      lastUpdatedAt: Date.now()
    };

    detectionPipelineRef.current.set(detectionId, updatedEntry);
    commitPipelineState();
  }, [commitPipelineState, ensurePipelineEntry]);

  // Helper to update recognition substages
  const updateRecognitionSubstage = useCallback((
    detectionId: string,
    substageKey: RecognitionSubstageKey,
    updates: Partial<RecognitionSubstageState>
  ) => {
    const entry = ensurePipelineEntry(detectionId);
    const now = Date.now();

    // Initialize recognitionSubstages if it doesn't exist
    if (!entry.recognitionSubstages) {
      entry.recognitionSubstages = {
        hash_generation: { status: 'pending' },
        database_search: { status: 'pending' },
        match_selection: { status: 'pending' }
      };
    }

    const previousSubstage = entry.recognitionSubstages[substageKey] || { status: 'pending' };

    // Calculate timing
    let startedAt = updates.startedAt ?? previousSubstage.startedAt;
    let completedAt = updates.completedAt ?? previousSubstage.completedAt;
    let durationMs = updates.durationMs ?? previousSubstage.durationMs;
    let cumulativeMs = updates.cumulativeMs ?? previousSubstage.cumulativeMs;

    if (updates.status === 'processing') {
      startedAt = updates.startedAt ?? now;
      completedAt = undefined;
      durationMs = undefined;

      // Clear tiers array when database_search starts to avoid duplicates
      if (substageKey === 'database_search' && previousSubstage.metadata?.tiers) {
        previousSubstage.metadata.tiers = [];
      }
    } else if (updates.status === 'success' || updates.status === 'failed') {
      if (!startedAt) {
        startedAt = previousSubstage.startedAt ?? now;
      }
      completedAt = updates.completedAt ?? now;
      if (typeof updates.durationMs === 'number') {
        durationMs = updates.durationMs;
      } else if (startedAt) {
        durationMs = completedAt - startedAt;
      }
    }

    // Update the substage (merge metadata to preserve tiers and other fields)
    entry.recognitionSubstages[substageKey] = {
      status: updates.status ?? previousSubstage.status,
      startedAt,
      completedAt,
      durationMs,
      cumulativeMs,
      metadata: updates.metadata
        ? { ...previousSubstage.metadata, ...updates.metadata }
        : previousSubstage.metadata,
      lastError: updates.lastError ?? previousSubstage.lastError,
      lastMessage: updates.lastMessage ?? previousSubstage.lastMessage
    };

    entry.lastUpdatedAt = now;
    detectionPipelineRef.current.set(detectionId, { ...entry });
    commitPipelineState();
  }, [commitPipelineState, ensurePipelineEntry]);

  // Parallel processing state
  const concurrentProcessingRef = useRef<Set<string>>(new Set()); // Track detections being processed
  const maxConcurrentProcessing = 3; // Maximum concurrent detections

  // Performance monitoring state
  const performanceMetrics = useRef({
    totalProcessed: 0,
    successfulRecognitions: 0,
    cacheHits: 0,
    contentCacheHits: 0,
    averageProcessingTime: 0,
    processingTimes: [] as number[],
    hashGenerationTimes: [] as number[],
    recognitionsByTier: {
      exact_match: 0,
      processed_detection: 0,
      recent_card: 0,
      fast_database: 0,
      comprehensive: 0
    },
    tierDurations: {} as Record<string, number[]>,
    lastResetTime: Date.now()
  });

  const updateLatestDebug = useCallback((partial: Partial<RecognitionDebugInfo>) => {
    setLatestRecognitionDebug(prev => ({
      status: 'processed_detection',
      timestamp: Date.now(),
      ...prev,
      ...partial,
    }));
  }, []);

  // Helper to clean up recognition context
  const cleanupRecognitionContext = useCallback((detectionId?: string) => {
    if (scanMode && detectionId) {
      pendingRecognitionContextsRef.current.delete(detectionId);
      debugLogger.scan(`🧹 [SCAN MODE] Cleaned up context for detection ${detectionId}. Remaining: ${pendingRecognitionContextsRef.current.size}`);
    } else if (!scanMode) {
      pendingRecognitionContextRef.current = null;
    }
  }, [scanMode]);

  const currentDetectionIndex = useRef<number>(0);
  const recognitionCache = useRef<Map<string, { cardId: string; timestamp: number; distance: number }>>(new Map());
  const contentCache = useRef<Map<string, { cardId: string; timestamp: number; distance: number; hashes: string[] }>>(new Map());
  const sortedDetectionsQueue = useRef<Detection[]>([]);
  const detectionCardMapRef = useRef<Map<string, string>>(new Map());
  const failedDetectionsRef = useRef<Set<string>>(new Set());
  
  // Function to update timestamps for recognized cards
  const updateCardTimestamp = useCallback((cardId: string) => {
    const currentTime = Date.now();
    setRecognizedCards(prev => {
      // Check if the card is already in the list
      const cardIndex = prev.findIndex(card => card.cardId === cardId);
      
      if (cardIndex >= 0) {
        // Update the timestamp for the existing card
        const updatedCards = [...prev];
        updatedCards[cardIndex] = { ...updatedCards[cardIndex], timestamp: currentTime };
        return updatedCards;
      }
      
      // If the card is not in the list, add it
      return [...prev, { cardId, timestamp: currentTime }];
    });
  }, []);
  
  // Function to clear all recognized cards and reset state
  const clearRecognizedCards = useCallback(() => {
    // Clear recognized cards
    setRecognizedCards([]);

    // Clear detection-card mapping
    detectionCardMapRef.current.clear();
    setDetectionCardMap(new Map());

    // Clear failed detections
    failedDetectionsRef.current.clear();
    setFailedDetections(new Set());

    // Clear processed image previews
    processedImagesRef.current.clear();
    setProcessedImages(new Map());

    // Reset processed detections
    processedDetections.current = [];

    // Reset current detection index
    currentDetectionIndex.current = 0;

    // Clear recognition caches
    recognitionCache.current.clear();
    contentCache.current.clear();
    pendingRecognitionContextRef.current = null;
    pendingRecognitionContextsRef.current.clear();

    // Drop recognition proposals with everything else. This is the session
    // reset (new scan session / "clear all"), so every retained crop is stale
    // by definition and holding it would let a consumer read pixels from a
    // card the user already cleared. clearSingleDetection deliberately does
    // NOT clear the store: it removes one detection's mapping, the proposals
    // are keyed by cardId, and they age out on their own maxAgeMs.
    recognitionProposalsRef.current.clear();

    // Reset processing state
    setIsProcessing(false);

    // Clear any errors
    setError(null);
    setLatestRecognitionDebug(null);
  }, []);

  // Function to clear a single detected card
  const clearSingleDetection = useCallback((detectionId: string) => {
    // Get the card ID associated with this detection before clearing
    const cardId = detectionCardMapRef.current.get(detectionId);

    // Remove from detection-card mapping
    detectionCardMapRef.current.delete(detectionId);
    setDetectionCardMap(prev => {
      const newMap = new Map(prev);
      newMap.delete(detectionId);
      return newMap;
    });

    // Remove from failed detections if present
    failedDetectionsRef.current.delete(detectionId);
    setFailedDetections(prev => {
      const newSet = new Set(prev);
      newSet.delete(detectionId);
      return newSet;
    });

    // Remove from processed detections
    processedDetections.current = processedDetections.current.filter(d => d.id !== detectionId);

    // Remove processed preview if present
    if (processedImagesRef.current.delete(detectionId)) {
      setProcessedImages(prev => {
        if (!prev.has(detectionId)) return prev;
        const next = new Map(prev);
        next.delete(detectionId);
        return next;
      });
    }

    // Clear from recognition cache. Purging by recomputed bbox key is
    // unreliable: the key quantizes the bbox to 10px while a "stationary"
    // detection legitimately jitters across several keys (each re-validation
    // writes a fresh one), and sortedDetectionsQueue may no longer hold this
    // detection at all — so purge every entry that resolved to this card.
    if (cardId) {
      recognitionCache.current.forEach((value, key) => {
        if (value.cardId === cardId) recognitionCache.current.delete(key);
      });
    } else {
      const detection = sortedDetectionsQueue.current.find(d => d.id === detectionId);
      if (detection) {
        const detectionHash = `${Math.round(detection.bbox.x/10)*10}_${Math.round(detection.bbox.y/10)*10}_${Math.round(detection.bbox.width/10)*10}_${Math.round(detection.bbox.height/10)*10}`;
        recognitionCache.current.delete(detectionHash);
      }
    }

    // Remove this card from recognized cards array if no other detections reference it
    if (cardId) {
      const hasOtherReferences = Array.from(detectionCardMapRef.current.values()).some(id => id === cardId);
      if (!hasOtherReferences) {
        setRecognizedCards(prev => prev.filter(card => card.cardId !== cardId));
      }
    }
  }, []);

  // Drop a stale recognition whose re-validations keep missing: the box is
  // still there but the card under it changed. Clears the detection→card
  // mapping and every cache entry that resolved to the stale card so normal
  // recognition resumes from fresh frames.
  const invalidateStaleRecognition = useCallback((detectionId: string) => {
    const staleCardId = detectionCardMapRef.current.get(detectionId);
    // No has() bail-out here: the ref can alias the state Map (it is
    // re-pointed at it after every commit), so a guard reading `prev` after
    // the ref delete would skip the update and never re-render.
    setDetectionCardMap(prev => {
      const newMap = new Map(prev);
      newMap.delete(detectionId);
      return newMap;
    });
    detectionCardMapRef.current.delete(detectionId);
    if (staleCardId) {
      recognitionCache.current.forEach((value, key) => {
        if (value.cardId === staleCardId) recognitionCache.current.delete(key);
      });
      const hasOtherReferences = Array.from(detectionCardMapRef.current.values()).some(id => id === staleCardId);
      if (!hasOtherReferences) {
        setRecognizedCards(prev => prev.filter(card => card.cardId !== staleCardId));
      }
    }
    detectionLogger.recognitionFailed(detectionId, 'revalidation_invalidated', 0, {
      reason: `Re-validation missed ${REVALIDATION_MISS_LIMIT}x in a row — dropping stale card`,
      staleCard: staleCardId
    });
  }, []);

  // Function to clear a single suggestion
  const clearSuggestion = useCallback((detectionId: string) => {
    // Clear from near-match tracker
    nearMatchTracker.current.delete(detectionId);

    // Clear from suggested cards
    setSuggestedCards(prev => {
      if (!prev.has(detectionId)) return prev;
      const next = new Map(prev);
      next.delete(detectionId);
      return next;
    });
  }, []);

  /**
   * The latest recognition proposal for a card — the Detection (pixels, quad,
   * bbox) that was dispatched to the worker for the pass that recognized it.
   * Read it synchronously at the top of a registration path, before any await:
   * a later read can have been evicted by a newer card.
   */
  const getRecognitionProposal = useCallback(
    (cardId: string, maxAgeMs: number = 5000): RecognitionProposal | null =>
      recognitionProposalsRef.current.get(cardId, maxAgeMs, Date.now()),
    []
  );

  const requestDetectionDebug = useCallback((detection: Detection) => {
    if (!worker.current || !detection) {
      return;
    }

    try {
      worker.current.postMessage({
        command: 'collect_debug',
        detection,
        includeProcessedImage: true,
      });
    } catch (error) {
      console.error('[useCardRecognizer] Failed to request detection debug capture', error);
    }
  }, []);

  // Process next batch of detections
  const processNextDetection = useCallback(() => {
    if (!worker.current) {
      setIsProcessing(false);
      return;
    }

    const now = performance.now();
    if (recognitionCooldownUntilRef.current > now) {
      const remaining = Math.max(0, recognitionCooldownUntilRef.current - now);
      if (!recognitionCooldownTimerRef.current) {
        recognitionCooldownTimerRef.current = setTimeout(() => {
          recognitionCooldownTimerRef.current = null;
          processNextDetectionRef.current();
        }, remaining);
      }
      if (debugLogger.isLoggingEnabled()) {
        debugLogger.cooldown(`⏳ [RECOGNITION] Cooling down for ${Math.round(remaining)}ms before next detection`);
      }
      return;
    }

    if (recognitionCooldownTimerRef.current) {
      clearTimeout(recognitionCooldownTimerRef.current);
      recognitionCooldownTimerRef.current = null;
    }

    // Check for failed detections that have exceeded the 5-second timeout
    // Skip this logic in scan mode since we want immediate processing without waiting for timeouts
    if (!scanMode) {
      const currentTime = Date.now();
      const timeoutMs = 5000; // 5 seconds

      processedDetections.current.forEach(detection => {
        if (detection.lastFailedTimestamp &&
            detection.failedAttempts &&
            detection.failedAttempts >= 5 &&
            (currentTime - detection.lastFailedTimestamp) >= timeoutMs) {

          // Reset the detection to allow retry
          detection.failedAttempts = 0;
          detection.lastFailedTimestamp = undefined;

          // Remove from failed detections set
          failedDetectionsRef.current.delete(detection.id);
          setFailedDetections(prev => {
            const newSet = new Set(prev);
            newSet.delete(detection.id);
            return newSet;
          });

          // Log the retry after timeout
          detectionLogger.recognitionRetry(detection.id, 0, timeoutMs);
        }
      });
    }

    // Find next detection that needs processing using sorted queue
    while (currentDetectionIndex.current < sortedDetectionsQueue.current.length) {
      const detection = sortedDetectionsQueue.current[currentDetectionIndex.current];
      const existingDetection = processedDetections.current.find(d => d.id === detection.id);
      
      // Skip detections with low confidence score (below 50% confidence threshold)
      if (detection.score < 0.50) {
        if (scanMode) {
          debugLogger.scan(`🚫 [SCAN MODE] Skipping detection ${detection.id} - LOW CONFIDENCE:`, {
            score: detection.score,
            threshold: 0.50
          });
        }
        detectionLogger.recognitionSkipped(detection.id, 'low_confidence', {
          score: detection.score,
          threshold: 0.50
        });
        currentDetectionIndex.current++;
        continue;
      }
      
      // Skip detections that overlap significantly with already processed ones
      // DISABLED in scan mode to allow processing of all detections
      if (!scanMode) {
        const hasOverlappingDetection = processedDetections.current.some(processed => {
          if (processed.id === detection.id) return false;
          const processedDetection = sortedDetectionsQueue.current.find(d => d.id === processed.id);
          if (!processedDetection) return false;

          // Calculate overlap area
          const xOverlap = Math.max(0, Math.min(
            detection.bbox.x + detection.bbox.width,
            processedDetection.bbox.x + processedDetection.bbox.width
          ) - Math.max(detection.bbox.x, processedDetection.bbox.x));

          const yOverlap = Math.max(0, Math.min(
            detection.bbox.y + detection.bbox.height,
            processedDetection.bbox.y + processedDetection.bbox.height
          ) - Math.max(detection.bbox.y, processedDetection.bbox.y));

          const overlapArea = xOverlap * yOverlap;
          const detectionArea = detection.bbox.width * detection.bbox.height;
          const overlapPercentage = overlapArea / detectionArea;

          // Skip if overlap is more than 70% and the processed detection is successful
          return overlapPercentage > 0.7 && processed.distance && processed.distance <= 80;
        });

        if (hasOverlappingDetection) {
          detectionLogger.recognitionSkipped(detection.id, 'overlapping_detection');
          currentDetectionIndex.current++;
          continue;
        }
      } else if (scanMode) {
        debugLogger.scan(`✅ [SCAN MODE] Processing detection ${detection.id} - OVERLAP CHECK DISABLED`);
      }

      // Get the card ID associated with this detection, if any
      const cardId = detectionCardMapRef.current.get(detection.id);

      // Check if this detection has matched with the same card multiple times
      const hasRepeatedMatch = existingDetection &&
                               cardId &&
                               existingDetection.matchedCardId === cardId &&
                               (existingDetection.matchCount || 0) >= 1;

      // Re-validation logic for stationary detections
      // Skip this logic in scan mode since we want to process every detection fresh
      const currentTime = Date.now();
      let needsRevalidation = false;

      if (!scanMode && existingDetection && revalidationThresholdMs > 0) {
        // Update movement tracking
        if (existingDetection.lastPosition) {
          const movementResult = hasDetectionMoved(detection.bbox, existingDetection.lastPosition, 0.15, 0.20, debugMode);
          if (movementResult.hasMoved) {
            // Detection moved - reset stationary state and update position
            existingDetection.isStationary = false;
            existingDetection.lastPosition = { ...detection.bbox };
            existingDetection.lastProcessedTimestamp = currentTime;
          } else {
            // Detection hasn't moved - mark as stationary
            existingDetection.isStationary = true;
          }
        } else {
          // First time tracking position
          existingDetection.lastPosition = { ...detection.bbox };
          existingDetection.lastProcessedTimestamp = currentTime;
          existingDetection.isStationary = false;
        }

        // Check if stationary detection needs re-validation
        if (existingDetection.isStationary &&
            existingDetection.lastProcessedTimestamp &&
            (currentTime - existingDetection.lastProcessedTimestamp) >= revalidationThresholdMs &&
            existingDetection.distance &&
            existingDetection.distance <= 70) {
          needsRevalidation = true;
          debugLogger.validation(`[Re-validation] Detection ${detection.id} is stationary for ${currentTime - existingDetection.lastProcessedTimestamp}ms, triggering re-validation`);
          detectionLogger.recognitionStarted(detection.id, currentDetectionIndex.current);
        }
      }

      // Generate a simple hash for detection region caching
      const detectionHash = `${Math.round(detection.bbox.x/10)*10}_${Math.round(detection.bbox.y/10)*10}_${Math.round(detection.bbox.width/10)*10}_${Math.round(detection.bbox.height/10)*10}`;

      // Check if we have a cached result for this region (unless cache is disabled, in scan mode, or re-validation is needed)
      // Skip cache during re-validation to ensure fresh image data is processed
      const cachedResult = (!disableCache && !scanMode && !needsRevalidation) ? recognitionCache.current.get(detectionHash) : null;
      if (cachedResult && (Date.now() - cachedResult.timestamp) < 30000) { // 30 second cache
        // Use cached result
        if (scanMode) {
          debugLogger.scan(`🚫 [SCAN MODE] This should never happen - using cached result for detection ${detection.id}:`, {
            cardId: cachedResult.cardId,
            detectionHash,
            disableCache,
            scanMode
          });
        }
        detectionLogger.cacheHit(detection.id, cachedResult.cardId, detectionHash);
        if (cachedResult.cardId) {
          updatePipelineMeta(detection.id, { cardId: cachedResult.cardId, lastKnownDistance: cachedResult.distance });
        }
        updatePipelineStage(detection.id, 'cleaning', { status: 'success', durationMs: 0 });
        updatePipelineStage(detection.id, 'recognition', { status: 'success', durationMs: 0 });
        updateCardTimestamp(cachedResult.cardId);
        detectionCardMapRef.current.set(detection.id, cachedResult.cardId);
        setDetectionCardMap(prev => {
          const newMap = new Map(prev);
          newMap.set(detection.id, cachedResult.cardId);
          return newMap;
        });

        // Update processed detection with cached result
        const existingIndex = processedDetections.current.findIndex(d => d.id === detection.id);
        if (existingIndex >= 0) {
          processedDetections.current[existingIndex] = {
            ...processedDetections.current[existingIndex],
            distance: cachedResult.distance,
            matchedCardId: cachedResult.cardId
          };
        }

        currentDetectionIndex.current++;
        continue;
      } else {
        if (scanMode) {
          debugLogger.scan(`✅ [SCAN MODE] Cache miss for detection ${detection.id} - PROCEEDING TO RECOGNITION:`, {
            detectionHash,
            disableCache,
            scanMode
          });
        } else if (needsRevalidation) {
          debugLogger.validation(`🔄 [Re-validation] Bypassing cache for detection ${detection.id} to process fresh image:`, {
            detectionHash,
            reason: 'Stationary detection re-validation'
          });
        }
        detectionLogger.cacheMiss(detection.id, detectionHash);
      }

      // *** ENHANCED SKIP LOGIC FOR ALREADY RECOGNIZED DETECTIONS ***
      // Skip detections that have already been successfully recognized and haven't moved significantly
      // DISABLED in scan mode to allow continuous re-recognition
      const isAlreadyRecognized = cardId && existingDetection && existingDetection.distance && existingDetection.distance <= 70;
      const hasNotMovedSignificantly = existingDetection && existingDetection.lastPosition &&
                                       !hasDetectionMoved(detection.bbox, existingDetection.lastPosition, 0.15, 0.20, debugMode).hasMoved;

      // Check if this is a recognized detection that hasn't moved
      // If re-validation is needed, we'll process it (don't skip)
      // If re-validation is NOT needed yet, skip the pipeline
      // Skip this logic entirely in scan mode
      if (!scanMode && isAlreadyRecognized && hasNotMovedSignificantly && !needsRevalidation) {
        // This detection is already recognized and stationary - skip until re-validation is needed
        if (cardId) {
          updateCardTimestamp(cardId);
        }

        // Update the position to track any micro-movements
        if (existingDetection.lastPosition) {
          existingDetection.lastPosition = { ...detection.bbox };
        }

        detectionLogger.recognitionSkipped(detection.id, 'already_recognized_stationary', {
          distance: existingDetection.distance,
          cardId: cardId,
          hasNotMoved: hasNotMovedSignificantly,
          lastProcessed: existingDetection.lastProcessedTimestamp ?
            `${currentTime - existingDetection.lastProcessedTimestamp}ms ago` : 'never',
          nextRevalidationIn: existingDetection.lastProcessedTimestamp && revalidationThresholdMs > 0 ?
            `${Math.max(0, revalidationThresholdMs - (currentTime - existingDetection.lastProcessedTimestamp))}ms` : 'disabled'
        });

        currentDetectionIndex.current++;
        continue;
      } else if (scanMode && isAlreadyRecognized && hasNotMovedSignificantly) {
        debugLogger.scan(`✅ [SCAN MODE] NOT skipping already recognized stationary detection ${detection.id}:`, {
          cardId,
          distance: existingDetection?.distance,
          hasNotMoved: hasNotMovedSignificantly,
          needsRevalidation
        });
      } else if (!scanMode && needsRevalidation) {
        debugLogger.validation(`🔄 [Re-validation] Processing stationary detection ${detection.id} for re-validation:`, {
          cardId,
          distance: existingDetection?.distance,
          timeSinceLastProcessed: existingDetection?.lastProcessedTimestamp ?
            `${currentTime - existingDetection.lastProcessedTimestamp}ms` : 'never'
        });
      }

      // Skip detections that:
      // 1. Have distance <= 70 (certain match) AND don't need re-validation (but have moved) - DISABLED in scan mode
      // 2. Are currently being processed by the worker - DISABLED in scan mode for continuous processing
      // 3. Have 5+ failed attempts (either cleaning or recognition) - DISABLED in scan mode
      // 4. Have matched with the same card multiple times - DISABLED in scan mode
      // A worker pass for this detection is already outstanding. This guard
      // must NOT be gated on !needsRevalidation: re-validation bypasses the
      // skip below, and without it the same detection would be re-posted on
      // every detector frame until the first response lands.
      if (existingDetection?.inProgress && !scanMode) {
        detectionLogger.recognitionSkipped(detection.id, 'in_progress');
        currentDetectionIndex.current++;
        continue;
      }

      if (existingDetection && !needsRevalidation && !scanMode && (
          existingDetection.inProgress ||
          (existingDetection.distance && existingDetection.distance <= 70 && !hasNotMovedSignificantly) ||
          (existingDetection.failedAttempts || 0) >= 5 ||
          hasRepeatedMatch
        )) {

        // This logic is completely disabled in scan mode - no skipping for any reason except very basic checks
        debugLogger.processing(`🚫 [NON-SCAN MODE] Skipping detection ${detection.id}:`, {
          inProgress: existingDetection.inProgress,
          distance: existingDetection.distance,
          failedAttempts: existingDetection.failedAttempts,
          hasRepeatedMatch,
          hasNotMovedSignificantly
        });
        // If this is a good detection with a recognized card, update its timestamp
        if ((existingDetection.distance && existingDetection.distance <= 70) || hasRepeatedMatch) {
          if (cardId) {
            // Update the timestamp for this card
            updateCardTimestamp(cardId);
          }
          if (existingDetection.distance && existingDetection.distance <= 70) {
            detectionLogger.recognitionSkipped(detection.id, 'already_recognized_moved', {
              distance: existingDetection.distance,
              cardId: cardId,
              hasMoved: !hasNotMovedSignificantly
            });
          } else if (hasRepeatedMatch) {
            detectionLogger.recognitionSkipped(detection.id, 'repeated_match', {
              cardId: cardId,
              matchCount: existingDetection.matchCount
            });
          }
        } else if (existingDetection.inProgress) {
          detectionLogger.recognitionSkipped(detection.id, 'in_progress');
        } else if ((existingDetection.failedAttempts || 0) >= 5) {
          detectionLogger.recognitionSkipped(detection.id, 'max_attempts_reached', {
            attempts: existingDetection.failedAttempts
          });
        }

        if ((existingDetection.failedAttempts || 0) >= 5) {
          failedDetectionsRef.current.add(detection.id);
          setFailedDetections(prev => new Set([...prev, detection.id]));
        }
        currentDetectionIndex.current++;

        continue;
      }
      
      // Mark this detection as in progress
      if (scanMode) {
        debugLogger.scan(`🚀 [SCAN MODE] Starting to process detection ${detection.id}:`, {
          bbox: detection.bbox,
          score: detection.score,
          existingDetection: !!existingDetection,
          currentTime: Date.now()
        });
      }

      if (existingDetection) {
        updateProcessedDetection(detection.id, {
          inProgress: true,
          stage: 'preprocessing',
          wasRevalidation: needsRevalidation,
          // Stamp the re-validation at dispatch: the next frames see the
          // threshold as not yet elapsed (self-healing pacing even if the
          // worker never answers this pass).
          ...(needsRevalidation ? { lastProcessedTimestamp: Date.now() } : {})
        });
      } else {
        addToProcessedDetections({
          id: detection.id,
          timestamp: detection.timestamp || performance.now(),
          inProgress: true,
          failedAttempts: 0,
          stage: 'preprocessing'
        });
      }
      updatePipelineStage(detection.id, 'cleaning', { status: 'processing' });
      updatePipelineStage(detection.id, 'recognition', { status: 'pending' });
      
      setIsProcessing(true);
      
      // Get recent cards sorted by timestamp (most recent first).
      // During re-validation the detection's own currently-mapped card is
      // dropped: the worker's Tier 2 searches exactly these cards and
      // early-exits, so leaving the stale card in would let it re-confirm
      // itself — for the same reason processedDetections is withheld below.
      const staleCardId = needsRevalidation
        ? detectionCardMapRef.current.get(detection.id)
        : undefined;
      const recentCards = [...recognizedCards]
        .sort((a, b) => b.timestamp - a.timestamp)
        .filter(card => card.cardId !== staleCardId)
        .slice(0, 10); // Only use top 10 most recent cards
      
      // Log recognition started
      const queuePosition = currentDetectionIndex.current;
      const processingStartTime = performance.now();
      detectionLogger.recognitionStarted(detection.id, queuePosition);
      detectionLogger.workerProcessing(detection.id, 'image_cleaning', processingStartTime);
      
      const contextData = {
        detectionId: detection.id,
        recentCards,
      };

      if (scanMode) {
        // In scan mode, store multiple contexts to support concurrent processing
        pendingRecognitionContextsRef.current.set(detection.id, contextData);
        debugLogger.scan(`📝 [SCAN MODE] Stored context for detection ${detection.id}. Total contexts: ${pendingRecognitionContextsRef.current.size}`);
      } else {
        // In non-scan mode, use single context (original behavior)
        pendingRecognitionContextRef.current = contextData;
      }

      if (scanMode) {
        debugLogger.scan(`📤 [SCAN MODE] Sending detection ${detection.id} to unified worker:`, {
          command: 'process_detection',
          detectionId: detection.id,
          bbox: detection.bbox,
          score: detection.score
        });
      }

      // Remember THIS detection object before it is posted. The post below is
      // a structured clone with no transfer list, so the main thread keeps
      // owning these pixels and a consumer can rectify them again later
      // (recognition-proposals.ts). Must stay before the post and must stay
      // clone-only: adding a transfer list would neuter the buffer we just
      // recorded.
      //
      // THE ONLY DISPATCH PATH. `processNextDetection` is the single place
      // that posts `process_detection` — the first frame for a detection and a
      // re-validation of one already mapped to a card both come through here
      // (`needsRevalidation` only changes what is *sent*, not where from), and
      // `recordDispatch` sits above both. The other `process_detection` in
      // this file is the debug log object a few lines up, not a post. If a
      // second post site is ever added it MUST call `recordDispatch` first:
      // without it the reply is unresolvable, and the store then throws away
      // the card's proposal rather than hand out a previous copy's pixels
      // (see `resolve()` in recognition-proposals.ts).
      recognitionProposalsRef.current.recordDispatch(detection, Date.now());

      // Send to unified worker for end-to-end processing.
      // During re-validation the processedDetections list is withheld: it
      // seeds the worker's Tier-1 cache with the OLD card's hashes, which can
      // "confirm" a stale match against the fresh crop and early-exit before
      // the full database ever sees it. Re-validation exists to distrust
      // prior state, so it must search the full database.
      worker.current.postMessage({
        command: 'process_detection',
        detection,
        processedDetections: scanMode || needsRevalidation ? [] : processedDetections.current.slice(0, 10), // Limit to 10 for performance in non-scan mode
        recentCards,
        debugMode: debugMode,
        includeProcessedImage: debugMode
      });

      // Throttle from the dispatch, not from the answer: the worker's own
      // duration varies with the tier that resolves the card, and pacing on
      // "when it finished" would let a fast tier run the phone flat out again.
      const throttleMs = recognitionIntervalRef.current;
      if (throttleMs > 0) {
        recognitionCooldownUntilRef.current = Math.max(
          recognitionCooldownUntilRef.current,
          performance.now() + throttleMs
        );
      }
      return;
    }
    
    // If we get here, we've processed all detections
    setIsProcessing(false);
  }, [detections, debugMode, scanMode, updatePipelineMeta, updatePipelineStage]);
  
  useEffect(() => {
    processNextDetectionRef.current = processNextDetection;
  }, [processNextDetection]);

  // Initialize the unified worker and message handler - only once on mount
  useEffect(() => {
    // Don't create worker if it already exists
    if (worker.current) return;
    // The caller has not decided which recognizer yet: start nothing.
    if (recognizer === null) return;
    
    try {
      // Create the unified recognition worker
      if (!worker.current) {
        worker.current = createWorker(recognizer);
      }
      
      // Initialize the unified worker with gameId and debugMode
      if (worker.current) {
        worker.current.postMessage({
          command: 'initialize',
          gameId: gameId,
          debugMode: debugMode,
          allowedCardIds: allowedCardIdsRef.current
        });
      }

      
      // Set up message handler for recognition worker
      if (worker.current) {
        worker.current.onmessage = (e) => {
          let message = e.data;
          // The hash worker applies the set filter itself; the learned one
          // does not, so its out-of-filter answers become a plain miss here.
          if (recognizer === 'embedding' && message.type === 'recognized_card'
            && message.cardId && !isAllowedCard(message.cardId)) {
            message = {
              type: 'status',
              status: 'processed_detection',
              detectionId: message.detectionId,
              success: false,
              details: { stage: 'recognition', reason: 'outside_card_filter', message: `best ${message.cardId}` },
            };
          }
          const messageType = message.type || message.command;
          
          switch (messageType) {
            case 'debug':
              // Log image to debug
              if (message.imageData) {
                logImageDataAsImage(message.imageData);
              }
              break;

            case 'processed_image':
              if (message.detectionId && message.imageData) {
                const stagesArray = Array.isArray(message.stages)
                  ? (message.stages as DetectionDebugStage[]).map(stage => ({
                      key: stage.key,
                      label: stage.label,
                      imageData: stage.imageData,
                      durationMs: stage.durationMs,
                      elapsedMs: stage.elapsedMs,
                    }))
                  : undefined;

                if (stagesArray && !stagesArray.some(stage => stage.key === 'processed')) {
                  stagesArray.push({
                    key: 'processed',
                    label: 'Processed (Final)',
                    imageData: message.imageData as ImageData,
                    durationMs: undefined,
                    elapsedMs: undefined,
                  });
                }

                const debugPayload: DetectionDebugImages = {
                  processed: message.imageData as ImageData,
                  raw: message.rawImage as ImageData | undefined,
                  stages: stagesArray,
                };

                processedImagesRef.current.set(message.detectionId, debugPayload);
                setProcessedImages(prev => {
                  const next = new Map(prev);
                  next.set(message.detectionId, debugPayload);
                  return next;
                });

                updateLatestDebug({
                  status: 'processed_detection',
                  detectionId: message.detectionId,
                  processedImageData: message.imageData as ImageData,
                  timestamp: Date.now(),
                });
              }
              break;

            case 'cleaning_debug':
              if (message.detectionId) {
                const stagesArray = Array.isArray(message.stages)
                  ? (message.stages as DetectionDebugStage[]).map(stage => ({
                      key: stage.key,
                      label: stage.label,
                      imageData: stage.imageData,
                      durationMs: stage.durationMs,
                      elapsedMs: stage.elapsedMs,
                    }))
                  : undefined;

                const debugPayload: DetectionDebugImages = {
                  processed: undefined,
                  raw: message.rawImage as ImageData | undefined,
                  stages: stagesArray,
                };

                processedImagesRef.current.set(message.detectionId, debugPayload);
                setProcessedImages(prev => {
                  const next = new Map(prev);
                  next.set(message.detectionId, debugPayload);
                  return next;
                });

                updateLatestDebug({
                  status: 'cleaning_failed',
                  detectionId: message.detectionId,
                  durationMs: undefined,
                  timestamp: message.timestamp || Date.now(),
                  details: {
                    reason: message.failureReason,
                    message: message.failureMessage,
                  },
                });
              }
              break;

            case 'recognition_substage':
              // Handle recognition substage updates from worker
              if (message.detectionId && message.substage && message.updates) {
                updateRecognitionSubstage(
                  message.detectionId,
                  message.substage as RecognitionSubstageKey,
                  message.updates
                );
              }
              break;

            case 'recognition_substage_tier':
              // Handle tier-level updates for database_search substage
              if (message.detectionId && message.substage && message.tier) {
                const entry = ensurePipelineEntry(message.detectionId);

                // Ensure recognitionSubstages exists
                if (!entry.recognitionSubstages) {
                  entry.recognitionSubstages = {
                    hash_generation: { status: 'pending' },
                    database_search: { status: 'pending' },
                    match_selection: { status: 'pending' }
                  };
                }

                const substageKey = message.substage as RecognitionSubstageKey;
                const substage = entry.recognitionSubstages[substageKey];

                // Ensure metadata and tiers array exist
                if (!substage.metadata) {
                  substage.metadata = {};
                }
                if (!substage.metadata.tiers) {
                  substage.metadata.tiers = [];
                }

                // Add tier information
                substage.metadata.tiers.push(message.tier);

                entry.lastUpdatedAt = Date.now();
                detectionPipelineRef.current.set(message.detectionId, { ...entry });
                commitPipelineState();
              }
              break;

            case 'performance_metric':
              // Handle performance metrics from worker
              if (message.metric === 'recognition_success' && message.tier) {
                const tier = message.tier as keyof typeof performanceMetrics.current.recognitionsByTier;
                if (tier in performanceMetrics.current.recognitionsByTier) {
                  performanceMetrics.current.recognitionsByTier[tier]++;

                  // Track tier durations for averages
                  if (message.durationMs) {
                    if (!performanceMetrics.current.tierDurations) {
                      performanceMetrics.current.tierDurations = {};
                    }
                    if (!performanceMetrics.current.tierDurations[tier]) {
                      performanceMetrics.current.tierDurations[tier] = [];
                    }
                    performanceMetrics.current.tierDurations[tier].push(message.durationMs);

                    // Keep only the last 100 measurements for each tier
                    if (performanceMetrics.current.tierDurations[tier].length > 100) {
                      performanceMetrics.current.tierDurations[tier] = performanceMetrics.current.tierDurations[tier].slice(-100);
                    }
                  }
                }
              }

              // Track hash generation performance
              if (message.metric === 'hash_generation_complete' && message.durationMs) {
                if (!performanceMetrics.current.hashGenerationTimes) {
                  performanceMetrics.current.hashGenerationTimes = [];
                }
                performanceMetrics.current.hashGenerationTimes.push(message.durationMs);

                // Keep only the last 100 measurements
                if (performanceMetrics.current.hashGenerationTimes.length > 100) {
                  performanceMetrics.current.hashGenerationTimes = performanceMetrics.current.hashGenerationTimes.slice(-100);
                }
              }
              break;

            case 'recognized_card': {
              // Captured BEFORE the map write below — the swap-detection
              // (cardChanged) further down needs the PREVIOUS mapping, and
              // reading the ref after the write would always see the new
              // card, making that branch unreachable.
              const previousCardId = message.detectionId
                ? detectionCardMapRef.current.get(message.detectionId)
                : undefined;

              // Turn the in-flight dispatch into a recognition proposal: the
              // crop that produced this card id, looked up by detectionId —
              // never by the (re-sorted) detections queue, which by now can
              // point at a different card. Null means the dispatch is gone
              // (reset, TTL, duplicate reply) and callers simply get no
              // proposal for the card.
              if (message.detectionId && message.cardId) {
                recognitionProposalsRef.current.resolve(
                  message.detectionId,
                  message.cardId,
                  Date.now()
                );
              }

              // IMPORTANT: Update detection-card mapping FIRST, before pipeline stage update
              // This prevents the near-match bypass useEffect from firing before the map is populated
              if (message.detectionId && message.cardId) {
                detectionCardMapRef.current.set(message.detectionId, message.cardId);
                setDetectionCardMap(prev => {
                  const newMap = new Map(prev);
                  newMap.set(message.detectionId, message.cardId);
                  return newMap;
                });
              }

              // Log recognition success (distance 0 is a perfect match, not a
              // missing value — never truthiness-check it)
              if (message.cardId && message.detectionId && typeof message.distance === 'number') {
                const processingTime = Date.now() - (processedDetections.current.find(d => d.id === message.detectionId)?.timestamp || Date.now());
                detectionLogger.recognitionSuccess(
                  message.detectionId,
                  message.cardId,
                  message.distance,
                  processingTime
                );
                detectionLogger.workerCardMatch(message.detectionId, message.cardId, message.distance, 'hash_match');
                detectionLogger.performanceMetric('worker', 'total_processing_time', processingTime, 'ms');
                updatePipelineStage(message.detectionId, 'recognition', { status: 'success' });
                updatePipelineMeta(message.detectionId, {
                  cardId: message.cardId,
                  lastKnownDistance: message.distance,
                  matchedHashType: message.matchedHashType,
                  matchedHashValue: message.matchedHashValue,
                  queryHash: message.queryHash
                });

                updateLatestDebug({
                  status: 'recognized',
                  detectionId: message.detectionId,
                  cardId: message.cardId,
                  distance: message.distance,
                  durationMs: processingTime,
                  timestamp: message.timestamp || Date.now(),
                });
              }

              // Update recognized card ID
              if (message.cardId) {
                updateCardTimestamp(message.cardId);
              }

              // Handle scan mode detection cleanup
              if (message.detectionId && message.cardId) {
                // In scan mode, don't clear other detections to allow rapid continuous recognition
                if (!scanMode) {
                  // Clear pending detections so users can aim at a new card immediately
                  sortedDetectionsQueue.current = sortedDetectionsQueue.current.filter(d => d.id === message.detectionId);
                  // Keep the successfully recognized detection and limit processedDetections to prevent accumulation
                  const recognizedDetection = processedDetections.current.find(d => d.id === message.detectionId);
                  if (recognizedDetection) {
                    // Move recognized detection to front and trim old ones
                    processedDetections.current = processedDetections.current.filter(d => d.id !== message.detectionId);
                    processedDetections.current.unshift(recognizedDetection);
                    // Limit to MAX_PROCESSED_DETECTIONS to prevent accumulation
                    if (processedDetections.current.length > MAX_PROCESSED_DETECTIONS) {
                      processedDetections.current = processedDetections.current.slice(0, MAX_PROCESSED_DETECTIONS);
                    }
                  }
                }
              }
              
              // Mark the detection as no longer in progress and update confidence if a card was found
              if (message.detectionId && typeof message.distance === 'number') {
                // Find the detection to cache the result (unless cache is disabled or in scan mode)
                const detection = sortedDetectionsQueue.current.find(d => d.id === message.detectionId);
                if (!disableCache && !scanMode && detection && message.cardId && message.distance <= 80) {
                  // Cache the recognition result
                  const detectionHash = `${Math.round(detection.bbox.x/10)*10}_${Math.round(detection.bbox.y/10)*10}_${Math.round(detection.bbox.width/10)*10}_${Math.round(detection.bbox.height/10)*10}`;
                  recognitionCache.current.set(detectionHash, {
                    cardId: message.cardId,
                    timestamp: Date.now(),
                    distance: message.distance
                  });
                }

                const processedDetection = processedDetections.current.find(d => d.id === message.detectionId);
                if (processedDetection) {
                  const currentCardId = message.cardId;
                  const isSameCard = currentCardId && processedDetection.matchedCardId === currentCardId;

                  // Handle re-validation: update on a different card; a miss
                  // (no match) keeps the existing card visible to prevent
                  // flickering — but only REVALIDATION_MISS_LIMIT times in a
                  // row. After that the card under the box has almost
                  // certainly been swapped and the stale match is dropped.
                  const existingCardId = previousCardId;
                  const newCardId = message.cardId;
                  const cardChanged = newCardId && existingCardId && newCardId !== existingCardId;
                  const wasRevalidation = processedDetection.wasRevalidation === true;
                  const misses = wasRevalidation && !newCardId
                    ? (processedDetection.revalidationMisses || 0) + 1
                    : 0;
                  const invalidateStale =
                    wasRevalidation && !newCardId && !!existingCardId && misses >= REVALIDATION_MISS_LIMIT;

                  if (cardChanged) {
                    // Confirmed swap: the mapping is already updated to the
                    // new card, but the OLD card's recognitionCache entries
                    // (one per 10px-quantized bbox key it drifted across)
                    // would re-assert it on the very next frame's cache hit —
                    // purge them, and drop the old card from recognizedCards
                    // when nothing references it anymore.
                    recognitionCache.current.forEach((value, key) => {
                      if (value.cardId === existingCardId) recognitionCache.current.delete(key);
                    });
                    const stillReferenced = Array.from(detectionCardMapRef.current.values())
                      .some(id => id === existingCardId);
                    if (!stillReferenced) {
                      setRecognizedCards(prev => prev.filter(card => card.cardId !== existingCardId));
                    }
                    detectionLogger.recognitionSuccess(message.detectionId, newCardId, message.distance, 0);
                  } else if (invalidateStale) {
                    invalidateStaleRecognition(message.detectionId);
                  } else if (!newCardId && existingCardId) {
                    // Re-validation missed — keep the existing card visible for now
                    detectionLogger.recognitionFailed(message.detectionId, 'revalidation_no_match', 0, {
                      reason: 'Re-validation did not find a match, keeping existing card visible',
                      existingCard: existingCardId,
                      misses
                    });
                  }

                  // Store the current hash for future comparisons
                  const newValidationHash = message.imageDataHashes && message.imageDataHashes.length > 0
                    ? message.imageDataHashes[0]
                    : processedDetection.lastValidationHash;

                  updateProcessedDetection(message.detectionId, {
                    inProgress: false,
                    stage: undefined,
                    distance: invalidateStale ? undefined : message.distance,
                    failedAttempts: 0, // Reset failed attempts on successful processing
                    matchedCardId: invalidateStale
                      ? undefined
                      : currentCardId || processedDetection.matchedCardId, // Keep existing if no new match
                    matchCount: invalidateStale
                      ? 0
                      : isSameCard ? (processedDetection.matchCount || 0) + 1 : (currentCardId ? 1 : processedDetection.matchCount),
                    imageDataHashes: message.imageDataHashes,
                    lastValidationHash: newValidationHash,
                    lastProcessedTimestamp: Date.now(),
                    wasRevalidation: false,
                    revalidationMisses: invalidateStale ? 0 : misses
                  });
                }
              }
              
              // Clean up context and continue processing
              // max(), not assignment: a slower performance mode may already
              // have armed a longer gap at dispatch, and a success must never
              // shorten it.
              const cooldownTarget = Math.max(
                recognitionCooldownUntilRef.current,
                performance.now() + RECOGNITION_SUCCESS_COOLDOWN_MS
              );
              recognitionCooldownUntilRef.current = cooldownTarget;
              if (recognitionCooldownTimerRef.current) {
                clearTimeout(recognitionCooldownTimerRef.current);
                recognitionCooldownTimerRef.current = null;
              }
              debugLogger.cooldown(`✅ [RECOGNITION] Card ${message.cardId ?? 'unknown'} recognized — pausing for ${RECOGNITION_SUCCESS_COOLDOWN_MS}ms`, {
                detectionId: message.detectionId,
                cardId: message.cardId,
                distance: message.distance,
              });

              cleanupRecognitionContext(message.detectionId);
              currentDetectionIndex.current++;
              processNextDetectionRef.current();
              break;
            }
              
            case 'status':
              // Handle cleaning status messages from unified worker
              if (message.status === 'cleaning_success' && message.detectionId) {
                // Log successful cleaning with duration
                detectionLogger.workerCleaningSuccess(message.detectionId, message.details?.duration || 0);
                // Update stage to recognition
                updateProcessedDetection(message.detectionId, { stage: 'recognition' });
                updatePipelineStage(message.detectionId, 'cleaning', {
                  status: 'success',
                  durationMs: message.details?.duration,
                  lastError: undefined,
                  lastMessage: undefined,
                });
                updatePipelineStage(message.detectionId, 'recognition', { status: 'processing' });
              } else if (message.status === 'cleaning_failed' && message.detectionId) {
                updateLatestDebug({
                  status: 'cleaning_failed',
                  detectionId: message.detectionId,
                  durationMs: message.details?.duration,
                  timestamp: Date.now(),
                  details: message.details,
                });

                const detection = processedDetections.current.find(d => d.id === message.detectionId);
                if (detection) {
                  const newFailedAttempts = (detection.failedAttempts || 0) + 1;
                  detectionLogger.workerCleaningFailed(message.detectionId, 'image_cleaning_failed', message.details?.duration || 0);
                  detectionLogger.recognitionFailed(message.detectionId, 'cleaning_failed', newFailedAttempts, message.details);

                  if (newFailedAttempts >= 5) {
                    failedDetectionsRef.current.add(message.detectionId);
                    setFailedDetections(prev => new Set([...prev, message.detectionId]));
                  }

                  updateProcessedDetection(message.detectionId, {
                    inProgress: false,
                    stage: undefined,
                    failedAttempts: newFailedAttempts,
                    lastFailedTimestamp: Date.now()
                  });
                }

                updatePipelineStage(message.detectionId, 'cleaning', {
                  status: 'failed',
                  durationMs: message.details?.duration,
                  lastError: message.details?.reason || message.details?.stage || 'cleaning_failed',
                  lastMessage: message.details?.message,
                });
                updatePipelineStage(message.detectionId, 'recognition', { status: 'pending' });

                currentDetectionIndex.current++;
                cleanupRecognitionContext(message.detectionId);
                processNextDetectionRef.current();
              }

              // If status includes a detectionId, mark it as processed
              if (message.detectionId && ['processed_detection', 'recognition_failed'].includes(message.status)) {
                updateProcessedDetection(message.detectionId, { inProgress: false, stage: undefined });
              }

              if (message.status === 'processed_detection') {
                cleanupRecognitionContext(message.detectionId);

                // processed_detection only comes from failed recognition attempts
                // Success cases send 'recognized_card' type instead
                const detectionId = message.detectionId;
                if (detectionId) {
                  const detection = processedDetections.current.find(d => d.id === detectionId);
                  if (detection) {
                    const newFailedAttempts = (detection.failedAttempts || 0) + 1;

                    // Log recognition failure
                    detectionLogger.recognitionFailed(detectionId, 'recognition_no_match', newFailedAttempts, {
                      reason: 'All recognition tiers failed to find matches',
                      attempts: newFailedAttempts
                    });

                    // Mark as failed if max attempts reached
                    if (newFailedAttempts >= 5) {
                      failedDetectionsRef.current.add(detectionId);
                      setFailedDetections(prev => new Set([...prev, detectionId]));

                      // Move to next detection after max failures
                      currentDetectionIndex.current++;
                    }
                    // If not at max attempts, don't advance index to retry same detection

                    updateProcessedDetection(detectionId, {
                      inProgress: false,
                      failedAttempts: newFailedAttempts,
                      lastFailedTimestamp: Date.now()
                    });
                  }
                } else {
                  // No detection ID - move to next
                  currentDetectionIndex.current++;
                }

                if (detectionId) {
                  updatePipelineStage(detectionId, 'recognition', {
                    status: 'failed',
                    lastError: 'recognition_no_match',
                    lastMessage: 'All recognition tiers failed to match',
                  });
                }

                processNextDetectionRef.current();
              }
              
              // Handle cleaning failures similar to recognition failures
              if ((message.status === 'cleaning_failed' || message.status === 'recognition_failed') && message.detectionId) {
                updateLatestDebug({
                  status: message.status,
                  detectionId: message.detectionId,
                  durationMs: message.details?.duration,
                  timestamp: Date.now(),
                  details: message.details,
                });

                // A failed RE-VALIDATION pass counts as an invalidation miss:
                // after REVALIDATION_MISS_LIMIT consecutive misses the stale
                // mapping is dropped (see invalidateStaleRecognition).
                const failedProcessed = processedDetections.current.find(d => d.id === message.detectionId);
                const failedWasRevalidation = failedProcessed?.wasRevalidation === true;
                const failedMisses = failedWasRevalidation
                  ? (failedProcessed?.revalidationMisses || 0) + 1
                  : (failedProcessed?.revalidationMisses || 0);
                const failedInvalidateStale =
                  failedWasRevalidation &&
                  failedMisses >= REVALIDATION_MISS_LIMIT &&
                  detectionCardMapRef.current.has(message.detectionId);
                if (failedInvalidateStale) {
                  invalidateStaleRecognition(message.detectionId);
                }

                processedDetections.current = processedDetections.current.map(d => {
                  if (d.id === message.detectionId) {
                    const newFailedAttempts = (d.failedAttempts || 0) + 1;
                    
                    // Log the failure with worker context
                    if (message.status === 'cleaning_failed') {
                      detectionLogger.workerCleaningFailed(message.detectionId, 'image_cleaning_failed', message.details?.duration || 0);
                    } else {
                      detectionLogger.workerNoMatch(message.detectionId, 'no_matching_card', message.details || {});
                    }
                    
                    detectionLogger.recognitionFailed(
                      message.detectionId, 
                      message.status, 
                      newFailedAttempts, 
                      message.details
                    );
                    
                    // If this detection has failed 5 or more times, add it to the failedDetections set
                    if (newFailedAttempts >= 5 && !failedInvalidateStale) {
                      failedDetectionsRef.current.add(message.detectionId);
                      setFailedDetections(prev => new Set([...prev, message.detectionId]));
                    }
                    return {
                      ...d,
                      inProgress: false,
                      stage: undefined,
                      failedAttempts: failedInvalidateStale ? 0 : newFailedAttempts,
                      lastFailedTimestamp: Date.now(),
                      wasRevalidation: false,
                      revalidationMisses: failedInvalidateStale ? 0 : failedMisses,
                      // Pace re-validation retries at the threshold cadence
                      // instead of every detector pass, and clear the stale
                      // match state when invalidating so the detection is
                      // recognized fresh instead of skipped as "failed".
                      ...(failedWasRevalidation ? { lastProcessedTimestamp: Date.now() } : {}),
                      ...(failedInvalidateStale
                        ? { matchedCardId: undefined, distance: undefined, matchCount: 0 }
                        : {})
                    };
                  }
                  return d;
                });

                if (message.status === 'recognition_failed') {
                  updatePipelineStage(message.detectionId, 'recognition', {
                    status: 'failed',
                    durationMs: message.details?.duration,
                    lastError: message.details?.reason || 'recognition_failed',
                    lastMessage: message.details?.message,
                  });
                } else if (message.status === 'cleaning_failed') {
                  updatePipelineStage(message.detectionId, 'cleaning', {
                    status: 'failed',
                    durationMs: message.details?.duration,
                    lastError: message.details?.reason || 'cleaning_failed',
                    lastMessage: message.details?.message,
                  });
                }

                cleanupRecognitionContext(message.detectionId);
                currentDetectionIndex.current++;
                processNextDetectionRef.current();
              }
              break;
              
            case 'error':
              setError(message.message || message.error);
              
              // If error includes a detectionId, mark it as no longer in progress and increment failed attempts
              if (message.detectionId) {
                updatePipelineStage(message.detectionId, 'recognition', {
                  status: 'failed',
                  lastError: message.message || message.error,
                  lastMessage: 'Worker reported an error during recognition'
                });
                processedDetections.current = processedDetections.current.map(d => {
                  if (d.id === message.detectionId) {
                    const newFailedAttempts = (d.failedAttempts || 0) + 1;
                    
                    // Log the error
                    detectionLogger.recognitionFailed(
                      message.detectionId, 
                      'error', 
                      newFailedAttempts, 
                      { error: message.message || message.error }
                    );
                    
                    // If this detection has failed 5 or more times, add it to the failedDetections set
                    if (newFailedAttempts >= 5) {
                      failedDetectionsRef.current.add(message.detectionId);
                      setFailedDetections(prev => new Set([...prev, message.detectionId]));
                    }
                    return { 
                      ...d, 
                      inProgress: false,
                      stage: undefined,
                      failedAttempts: newFailedAttempts,
                      lastFailedTimestamp: Date.now()
                    };
                  }
                  return d;
                });
              }
              
              // Continue to next detection even on error
              cleanupRecognitionContext(message.detectionId);
              currentDetectionIndex.current++;
              processNextDetectionRef.current();
              break;

            case 'near_match_candidates':
              // Track this detection's near-matches over time
              if (!message.detectionId || !message.candidates || message.candidates.length === 0) {
                break;
              }

              const detId = message.detectionId;
              const candidates = message.candidates; // [{cardId, distance, similarity, tier}]

              // Get or create tracker for this detection
              let tracker = nearMatchTracker.current.get(detId);
              if (!tracker) {
                tracker = { history: [], lastUpdated: Date.now() };
                nearMatchTracker.current.set(detId, tracker);
              }

              // Add to history (each candidate from this frame)
              candidates.forEach((c: any) => {
                tracker!.history.push({
                  cardId: c.cardId,
                  distance: c.distance,
                  similarity: c.similarity,
                  timestamp: Date.now()
                });
              });

              // Keep only last 15 entries per detection
              if (tracker.history.length > 15) {
                tracker.history = tracker.history.slice(-15);
              }
              tracker.lastUpdated = Date.now();

              // Analyze: which cards appear 3+ times in last 15 frames?
              const cardOccurrences = new Map<string, {
                count: number,
                minDistance: number,
                maxSimilarity: number
              }>();

              tracker.history.forEach(entry => {
                const existing = cardOccurrences.get(entry.cardId) || {
                  count: 0,
                  minDistance: 999,
                  maxSimilarity: 0
                };
                cardOccurrences.set(entry.cardId, {
                  count: existing.count + 1,
                  minDistance: Math.min(existing.minDistance, entry.distance),
                  maxSimilarity: Math.max(existing.maxSimilarity, entry.similarity)
                });
              });

              // Filter: only cards with 3+ occurrences
              const suggestions = Array.from(cardOccurrences.entries())
                .filter(([_, data]) => data.count >= 3)
                .map(([cardId, data]) => ({
                  cardId,
                  distance: data.minDistance,
                  similarity: data.maxSimilarity,
                  occurrences: data.count
                }))
                .sort((a, b) => a.distance - b.distance) // Closest first
                .slice(0, 3); // Top 3 suggestions

              // Update UI if we have suggestions (minimum 3 occurrences)
              if (suggestions.length > 0) {
                setSuggestedCards(prev => {
                  const next = new Map(prev);
                  next.set(detId, {
                    candidates: suggestions,
                    detectionId: detId
                  });
                  return next;
                });
              }
              break;

            case 'debug_near_matches':
              // Store near-match data in pipeline for debug display
              if (message.detectionId && message.nearMatches) {
                updatePipelineMeta(message.detectionId, {
                  nearMatches: message.nearMatches
                });
              }
              break;

            case 'debug_top_matches':
              if (!debugMode) {
                return
              }

              // Log debug information about top matches from recognition tiers
              if (debugLogger.isLoggingEnabled()) {
                console.group(`🔍 ${message.tier} - Detection ${message.detectionId}`);
                console.log(`⏱️ Duration: ${message.durationMs?.toFixed(2)}ms`);
                console.log(`🎯 Threshold: ${message.threshold}`);
                console.log(`📊 Total Candidates: ${message.totalCandidates}`);
                console.log(`🔗 Image Hashes:`, message.imageHashes);

                if (message.skipped) {
                  console.log(`⏭️ Skipped: ${message.skipped}`);
                } else {
                  console.log(`✅ Accepted Matches (${message.acceptedMatches?.length || 0}):`);
                  message.acceptedMatches?.forEach((match: any, i: number) => {
                    console.log(`  ${i + 1}. ${match.cardId} (distance: ${match.distance}, similarity: ${match.similarity}%)`);
                  });

                  console.log(`📋 All Top Matches (${message.topMatches?.length || 0}):`);
                  message.topMatches?.forEach((match: any, i: number) => {
                    const status = match.distance <= message.threshold ? '✅' : '❌';
                    console.log(`  ${status} ${i + 1}. ${match.cardId} (distance: ${match.distance}, similarity: ${match.similarity}%)`);
                  });
                }

                if (message.note) {
                  console.log(`📝 Note: ${message.note}`);
                }

                if (message.recentCardsCount !== undefined) {
                  console.log(`📚 Recent Cards Count: ${message.recentCardsCount}`);
                }

                console.groupEnd();
              }
              break;

            default:
              console.warn('[useCardRecognizer] Unknown message type from worker:', messageType);
          }
        };
        
        worker.current.onerror = () => {
          setError('Error initializing card recognition worker');
          setIsProcessing(false);
        };
      }
    } catch (err) {
      setError('Error creating card recognition worker');
    }
    
    return () => {
      if (recognitionCooldownTimerRef.current) {
        clearTimeout(recognitionCooldownTimerRef.current);
        recognitionCooldownTimerRef.current = null;
      }
      recognitionCooldownUntilRef.current = 0;

      if (worker.current) {
        worker.current.terminate();
        worker.current = null;
      }
      
      // Reset all state
      setRecognizedCards([]);
      setIsProcessing(false);
      setError(null);
      detectionCardMapRef.current.clear();
      setDetectionCardMap(new Map());
      failedDetectionsRef.current.clear();
      setFailedDetections(new Set());
      processedDetections.current = [];
      currentDetectionIndex.current = 0;
      recognitionCache.current.clear();
      contentCache.current.clear();
      pendingRecognitionContextRef.current = null;
      pendingRecognitionContextsRef.current.clear();
      // Game change / reinitialize: the worker is being torn down, so every
      // in-flight dispatch will never be answered and every proposal belongs
      // to the previous game's card ids.
      recognitionProposalsRef.current.clear();
      processedImagesRef.current.clear();
      setProcessedImages(new Map());
      detectionPipelineRef.current.clear();
      setDetectionPipelineState(new Map());
    };
  }, [gameId, debugMode, scanMode, recognizer]); // Reinitialize when any of these change

  // Push set-filter changes to the worker without tearing down / reloading the hash database
  useEffect(() => {
    if (!worker.current) return;

    worker.current.postMessage({
      command: 'set_card_filter',
      allowedCardIds
    });

    // Cached results predate the new filter, so they may point at now-excluded cards
    recognitionCache.current.clear();
    contentCache.current.clear();
    nearMatchTracker.current.clear();
    setSuggestedCards(new Map());
  }, [allowedCardIds]);

  // Sync state to refs
  useEffect(() => {
    detectionCardMapRef.current = detectionCardMap;
    failedDetectionsRef.current = failedDetections;
  }, [detectionCardMap, failedDetections]);

  // Reset processed previews when debug mode disabled
  useEffect(() => {
    if (!debugMode) {
      processedImagesRef.current.clear();
      setProcessedImages(new Map());
    }
  }, [debugMode]);
  
  // Enhanced cache cleanup with content-based cache
  useEffect(() => {
    const cleanup = setInterval(() => {
      const now = Date.now();
      const cacheTimeout = 300000; // 5 minutes

      // Clean coordinate-based cache
      recognitionCache.current.forEach((value, key) => {
        if (now - value.timestamp > cacheTimeout) {
          recognitionCache.current.delete(key);
        }
      });

      // Clean content-based cache
      contentCache.current.forEach((value, key) => {
        if (now - value.timestamp > cacheTimeout) {
          contentCache.current.delete(key);
        }
      });
    }, 30000); // Clean up every 30 seconds

    return () => clearInterval(cleanup);
  }, []);

  // Clean up old near-match trackers (after 10 seconds of no updates)
  useEffect(() => {
    const cleanupTrackers = setInterval(() => {
      const now = Date.now();
      nearMatchTracker.current.forEach((tracker, detectionId) => {
        if (now - tracker.lastUpdated > 10000) {
          nearMatchTracker.current.delete(detectionId);
          setSuggestedCards(prev => {
            if (!prev.has(detectionId)) return prev;
            const next = new Map(prev);
            next.delete(detectionId);
            return next;
          });
        }
      });
    }, 5000); // Check every 5 seconds

    return () => clearInterval(cleanupTrackers);
  }, []);
  
  // Process detections whenever they change
  useEffect(() => {
    // Skip if worker not ready or no detections
    if (!worker.current || detections.length === 0) return;
    
    if (detections.length > 0) {
      // Opportunistic prune: dispatches whose reply never came would otherwise
      // pin a full-resolution crop until the cap evicted them.
      recognitionProposalsRef.current.pruneInflight(Date.now());

      // Reset the current index
      currentDetectionIndex.current = 0;
      pendingRecognitionContextRef.current = null;
      pendingRecognitionContextsRef.current.clear();
      
      // Update the processed detections list with new detections
      // Keep existing processed detections but update with new scores
      const existingIds = new Set(processedDetections.current.map(d => d.id));
      
      // Add new detections using LRU cache helper
      detections.forEach(d => {
        ensurePipelineEntry(d.id, { createdAt: d.timestamp ?? Date.now() });
        if (!existingIds.has(d.id)) {
          addToProcessedDetections({
            id: d.id,
            timestamp: performance.now(),
            inProgress: false
          });
        }
      });
      
      // Sort detections by confidence score (higher confidence first) for priority processing
      sortedDetectionsQueue.current = [...detections].sort((a, b) => b.score - a.score);
      
      // Start processing
      processNextDetectionRef.current();
    }
  }, [detections, ensurePipelineEntry]);
  
  return {
    recognizedCards,
    isProcessing,
    error,
    detectionCardMap,
    failedDetections,
    latestRecognitionDebug,
    detectionPipeline: detectionPipelineState,
    processedImages,
    suggestedCards,
    clearRecognizedCards,
    clearSingleDetection,
    clearSuggestion,
    setRecognizedCards,
    setDetectionCardMap,
    performanceMetrics: {
      hashGenerationTimes: performanceMetrics.current.hashGenerationTimes,
      recognitionsByTier: performanceMetrics.current.recognitionsByTier,
      tierDurations: performanceMetrics.current.tierDurations
    },
    requestDetectionDebug,
    getRecognitionProposal
  };
};

function logImageDataAsImage(imageData: ImageData) {
  const canvas = document.createElement('canvas');
  canvas.width = imageData.width;
  canvas.height = imageData.height;
  
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return;
  }
  ctx.putImageData(imageData, 0, 0);
  
  // Image data can be shown in console for debugging if needed
  // const dataUrl = canvas.toDataURL();
  
}
