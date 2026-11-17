import { debugLogger } from './debug-logger';

export type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';

export interface DetectionLogEntry {
  timestamp: number;
  sessionId: string;
  detectionId?: string;
  cardId?: string;
  level: LogLevel;
  component: string;
  event: string;
  message: string;
  data?: any;
  duration?: number;
}

export interface DetectionMetrics {
  detectionCount: number;
  recognitionAttempts: number;
  successfulRecognitions: number;
  failedRecognitions: number;
  cacheHits: number;
  cacheMisses: number;
  averageProcessingTime: number;
}

export interface PerformanceBreakdown {
  imagePreprocessing: number;
  hashGeneration: number;
  databaseComparison: number;
  totalRecognition: number;
}

export interface HashGenerationStats {
  dhashTime: number;
  rotationTime: number;
  zoomTime: number;
  totalVariations: number;
  avgTimePerVariation: number;
}

export interface DatabaseComparisonStats {
  totalComparisons: number;
  hammingCalculations: number;
  avgComparisonTime: number;
  cacheHitRate: number;
}

class DetectionLogger {
  private sessionId: string;
  private logs: DetectionLogEntry[] = [];
  private metrics: DetectionMetrics = {
    detectionCount: 0,
    recognitionAttempts: 0,
    successfulRecognitions: 0,
    failedRecognitions: 0,
    cacheHits: 0,
    cacheMisses: 0,
    averageProcessingTime: 0
  };
  private processingTimes: number[] = [];
  private cleaningTimes: number[] = [];
  private hashGenerationTimes: number[] = [];
  private databaseComparisonTimes: number[] = [];
  private rotationTimes: number[] = [];
  private zoomTimes: number[] = [];
  private hammingCalculationCounts: number[] = [];
  private maxLogs = 1000; // Keep only last 1000 logs for memory management
  private debugEnabled = false; // Control console logging
  private isWorkerContext = false; // Track if we're in a worker
  /**
   * Stamped into every subsequent entry's `data` so a `getRecentLogs()` export
   * is attributable to the configuration that produced it (today: the scanner
   * profile id). Empty until a consumer calls `setContext`.
   */
  private context: Record<string, unknown> = {};

  constructor() {
    this.sessionId = `session_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

    // Detect if we're in a worker context
    this.isWorkerContext = typeof window === 'undefined' && typeof self !== 'undefined' && typeof (self as any).importScripts === 'function';
  }

  // Enable or disable debug logging
  setDebugEnabled(enabled: boolean) {
    this.debugEnabled = enabled;
  }

  // Get debug state
  isDebugEnabled(): boolean {
    return this.debugEnabled;
  }

  /**
   * Replace the context stamped into every later entry. Keys with an
   * `undefined` value are dropped, so `setContext({ profileId: undefined })`
   * clears that key; `setContext({})` clears everything.
   */
  setContext(context: Record<string, unknown>) {
    const next: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(context)) {
      if (value !== undefined) next[key] = value;
    }
    this.context = next;
  }

  getContext(): Record<string, unknown> {
    return { ...this.context };
  }

  private stampContext(data: any): any {
    if (Object.keys(this.context).length === 0) return data;
    if (data === undefined || data === null) return { ...this.context };
    // Entry data is always a plain object today; anything else is left alone
    // rather than being wrapped and changing its shape for existing readers.
    if (typeof data !== 'object' || Array.isArray(data)) return data;
    return { ...this.context, ...data };
  }

  private log(level: LogLevel, component: string, event: string, message: string, data?: any, detectionId?: string, cardId?: string, duration?: number) {
    const entry: DetectionLogEntry = {
      timestamp: Date.now(),
      sessionId: this.sessionId,
      detectionId,
      cardId,
      level,
      component,
      event,
      message,
      data: this.stampContext(data),
      duration
    };

    // Add to internal log
    this.logs.push(entry);
    
    // Trim logs if too many
    if (this.logs.length > this.maxLogs) {
      this.logs = this.logs.slice(-this.maxLogs);
    }

    // Update metrics
    this.updateMetrics(event, duration);

    // Console output with colors
    this.logToConsole(entry);
  }

  private updateMetrics(event: string, duration?: number) {
    switch (event) {
      case 'detection_created':
        this.metrics.detectionCount++;
        break;
      case 'recognition_started':
        this.metrics.recognitionAttempts++;
        break;
      case 'recognition_success':
        this.metrics.successfulRecognitions++;
        if (duration) {
          this.processingTimes.push(duration);
          this.metrics.averageProcessingTime = this.processingTimes.reduce((a, b) => a + b, 0) / this.processingTimes.length;
        }
        break;
      case 'recognition_failed':
        this.metrics.failedRecognitions++;
        break;
      case 'cache_hit':
        this.metrics.cacheHits++;
        break;
      case 'cache_miss':
        this.metrics.cacheMisses++;
        break;
    }
  }

  private logToConsole(entry: DetectionLogEntry) {
    // Only log to console if debug is enabled AND console logging is enabled
    if (!this.debugEnabled || !debugLogger.isLoggingEnabled()) {
      return;
    }
    
    const { timestamp, detectionId, cardId, level, component, event, message, data, duration } = entry;
    
    // Color mapping for different log levels
    const colors = {
      DEBUG: '#6B7280', // Gray
      INFO: '#3B82F6',  // Blue
      WARN: '#F59E0B',  // Yellow
      ERROR: '#EF4444'  // Red
    };

    // Format timestamp
    const time = new Date(timestamp).toLocaleTimeString();
    
    // Create log prefix
    const prefix = `[${time}] [${level}] [${component}] [${event}]`;
    const detectionInfo = detectionId ? ` [Det:${detectionId.slice(-8)}]` : '';
    const cardInfo = cardId ? ` [Card:${cardId}]` : '';
    const durationInfo = duration ? ` (${duration}ms)` : '';
    
    const fullPrefix = `${prefix}${detectionInfo}${cardInfo}${durationInfo}`;

    // Log to console with appropriate method and color
    const logMethod = level === 'ERROR' ? 'error' : level === 'WARN' ? 'warn' : 'log';
    
    console[logMethod](
      `%c${fullPrefix}`,
      `color: ${colors[level]}; font-weight: bold;`,
      message,
      data ? data : ''
    );
  }

  // Detection lifecycle events
  detectionCreated(detectionId: string, confidence: number, bbox: any) {
    this.log('INFO', 'detector', 'detection_created', 
      `Detection created with confidence ${(confidence * 100).toFixed(1)}%`, 
      { confidence, bbox }, detectionId);
  }

  detectionStabilized(detectionId: string, iou: number) {
    this.log('DEBUG', 'detector', 'detection_stabilized', 
      `Detection stabilized (IOU: ${iou.toFixed(3)})`, 
      { iou }, detectionId);
  }

  detectionTimeout(detectionId: string, age: number) {
    this.log('DEBUG', 'detector', 'detection_timeout', 
      `Detection timed out after ${age}ms`, 
      { age }, detectionId);
  }

  detectionRemoved(detectionId: string, reason: string) {
    this.log('DEBUG', 'detector', 'detection_removed', 
      `Detection removed: ${reason}`, 
      { reason }, detectionId);
  }

  // Recognition lifecycle events
  recognitionStarted(detectionId: string, queuePosition: number) {
    this.log('INFO', 'recognizer', 'recognition_started', 
      `Recognition started (queue position: ${queuePosition})`, 
      { queuePosition }, detectionId);
  }

  recognitionSkipped(detectionId: string, reason: string, data?: any) {
    this.log('DEBUG', 'recognizer', 'recognition_skipped', 
      `Recognition skipped: ${reason}`, 
      { reason, ...data }, detectionId);
  }

  recognitionSuccess(detectionId: string, cardId: string, distance: number, duration: number) {
    this.log('INFO', 'recognizer', 'recognition_success', 
      `Card recognized: ${cardId} (distance: ${distance})`, 
      { distance }, detectionId, cardId, duration);
  }

  recognitionFailed(detectionId: string, reason: string, attempt: number, data?: any) {
    this.log('WARN', 'recognizer', 'recognition_failed', 
      `Recognition failed (attempt ${attempt}): ${reason}`, 
      { reason, attempt, ...data }, detectionId);
  }

  recognitionRetry(detectionId: string, attempt: number, delay: number) {
    this.log('INFO', 'recognizer', 'recognition_retry', 
      `Recognition retry ${attempt} after ${delay}ms`, 
      { attempt, delay }, detectionId);
  }

  // Cache events
  cacheHit(detectionId: string, cardId: string, hash: string) {
    this.log('DEBUG', 'recognizer', 'cache_hit', 
      `Cache hit for card ${cardId}`, 
      { hash }, detectionId, cardId);
  }

  cacheMiss(detectionId: string, hash: string) {
    this.log('DEBUG', 'recognizer', 'cache_miss', 
      `Cache miss for hash ${hash.slice(0, 12)}...`, 
      { hash }, detectionId);
  }

  // Worker events
  workerProcessing(detectionId: string, stage: string, startTime: number) {
    this.log('DEBUG', 'worker', 'processing_stage', 
      `Processing stage: ${stage}`, 
      { stage, startTime }, detectionId);
  }

  workerCleaningSuccess(detectionId: string, duration: number) {
    this.log('DEBUG', 'worker', 'cleaning_success',
      `Image cleaning completed`,
      {}, detectionId, undefined, duration);

    // Track cleaning times for average calculation
    this.cleaningTimes.push(duration);

    // Keep only last 100 cleaning times for memory management
    if (this.cleaningTimes.length > 100) {
      this.cleaningTimes = this.cleaningTimes.slice(-100);
    }
  }

  workerCleaningFailed(detectionId: string, error: string, duration: number) {
    this.log('ERROR', 'worker', 'cleaning_failed', 
      `Image cleaning failed: ${error}`, 
      { error }, detectionId, undefined, duration);
  }

  workerHashGenerated(detectionId: string, hashCount: number, duration: number) {
    this.log('DEBUG', 'worker', 'hash_generated', 
      `Generated ${hashCount} hashes`, 
      { hashCount }, detectionId, undefined, duration);
  }

  workerCardMatch(detectionId: string, cardId: string, distance: number, matchType: string) {
    this.log('INFO', 'worker', 'card_match', 
      `Card match found: ${cardId} (${matchType}, distance: ${distance})`, 
      { matchType, distance }, detectionId, cardId);
  }

  workerNoMatch(detectionId: string, reason: string, data?: any) {
    this.log('WARN', 'worker', 'no_match', 
      `No card match: ${reason}`, 
      { reason, ...data }, detectionId);
  }

  // Hash generation events
  hashGenerationStarted(detectionId: string, operation: string, details: any) {
    this.log('DEBUG', 'hash', 'generation_started',
      `Hash generation started: ${operation}`,
      details, detectionId);
  }

  hashGenerationCompleted(detectionId: string, operation: string, duration: number, details: any) {
    this.log('DEBUG', 'hash', 'generation_completed',
      `Hash generation completed: ${operation}`,
      { ...details, duration }, detectionId, undefined, duration);

    // Track timing based on operation type
    if (operation.includes('dhash')) {
      this.hashGenerationTimes.push(duration);
    } else if (operation.includes('rotation')) {
      this.rotationTimes.push(duration);
    } else if (operation.includes('zoom')) {
      this.zoomTimes.push(duration);
    }

    // Keep only last 100 measurements for memory management
    if (this.hashGenerationTimes.length > 100) {
      this.hashGenerationTimes = this.hashGenerationTimes.slice(-100);
    }
    if (this.rotationTimes.length > 100) {
      this.rotationTimes = this.rotationTimes.slice(-100);
    }
    if (this.zoomTimes.length > 100) {
      this.zoomTimes = this.zoomTimes.slice(-100);
    }
  }

  databaseComparisonStarted(detectionId: string, hashCount: number, databaseSize: number) {
    this.log('DEBUG', 'database', 'comparison_started',
      `Database comparison started: ${hashCount} hashes vs ${databaseSize} entries`,
      { hashCount, databaseSize }, detectionId);
  }

  databaseComparisonCompleted(detectionId: string, duration: number, comparisons: number, matches: number) {
    this.log('DEBUG', 'database', 'comparison_completed',
      `Database comparison completed: ${matches} matches from ${comparisons} comparisons`,
      { comparisons, matches }, detectionId, undefined, duration);

    this.databaseComparisonTimes.push(duration);
    this.hammingCalculationCounts.push(comparisons);

    // Keep only last 100 measurements for memory management
    if (this.databaseComparisonTimes.length > 100) {
      this.databaseComparisonTimes = this.databaseComparisonTimes.slice(-100);
    }
    if (this.hammingCalculationCounts.length > 100) {
      this.hammingCalculationCounts = this.hammingCalculationCounts.slice(-100);
    }
  }

  // Performance events
  performanceMetric(component: string, metric: string, value: number, unit: string) {
    this.log('DEBUG', 'performance', 'metric',
      `${component} ${metric}: ${value}${unit}`,
      { metric, value, unit });
  }

  // Utility methods
  getMetrics(): DetectionMetrics {
    return { ...this.metrics };
  }

  getAverageCleaningTime(): number {
    if (this.cleaningTimes.length === 0) {
      return 0;
    }
    return this.cleaningTimes.reduce((a, b) => a + b, 0) / this.cleaningTimes.length;
  }

  getPerformanceBreakdown(): PerformanceBreakdown {
    return {
      imagePreprocessing: this.getAverageCleaningTime(),
      hashGeneration: this.hashGenerationTimes.length > 0
        ? this.hashGenerationTimes.reduce((a, b) => a + b, 0) / this.hashGenerationTimes.length
        : 0,
      databaseComparison: this.databaseComparisonTimes.length > 0
        ? this.databaseComparisonTimes.reduce((a, b) => a + b, 0) / this.databaseComparisonTimes.length
        : 0,
      totalRecognition: this.metrics.averageProcessingTime
    };
  }

  getHashGenerationStats(): HashGenerationStats {
    return {
      dhashTime: this.hashGenerationTimes.length > 0
        ? this.hashGenerationTimes.reduce((a, b) => a + b, 0) / this.hashGenerationTimes.length
        : 0,
      rotationTime: this.rotationTimes.length > 0
        ? this.rotationTimes.reduce((a, b) => a + b, 0) / this.rotationTimes.length
        : 0,
      zoomTime: this.zoomTimes.length > 0
        ? this.zoomTimes.reduce((a, b) => a + b, 0) / this.zoomTimes.length
        : 0,
      totalVariations: this.hashGenerationTimes.length,
      avgTimePerVariation: this.hashGenerationTimes.length > 0
        ? this.hashGenerationTimes.reduce((a, b) => a + b, 0) / this.hashGenerationTimes.length
        : 0
    };
  }

  getDatabaseComparisonStats(): DatabaseComparisonStats {
    const totalComparisons = this.hammingCalculationCounts.reduce((a, b) => a + b, 0);
    const totalCacheOperations = this.metrics.cacheHits + this.metrics.cacheMisses;

    return {
      totalComparisons,
      hammingCalculations: this.hammingCalculationCounts.length,
      avgComparisonTime: this.databaseComparisonTimes.length > 0
        ? this.databaseComparisonTimes.reduce((a, b) => a + b, 0) / this.databaseComparisonTimes.length
        : 0,
      cacheHitRate: totalCacheOperations > 0
        ? (this.metrics.cacheHits / totalCacheOperations) * 100
        : 0
    };
  }

  getRecentLogs(count: number = 100): DetectionLogEntry[] {
    return this.logs.slice(-count);
  }

  getLogsByDetection(detectionId: string): DetectionLogEntry[] {
    return this.logs.filter(log => log.detectionId === detectionId);
  }

  getLogsByEvent(event: string): DetectionLogEntry[] {
    return this.logs.filter(log => log.event === event);
  }

  clearLogs() {
    this.logs = [];
    this.metrics = {
      detectionCount: 0,
      recognitionAttempts: 0,
      successfulRecognitions: 0,
      failedRecognitions: 0,
      cacheHits: 0,
      cacheMisses: 0,
      averageProcessingTime: 0
    };
    this.processingTimes = [];
    this.cleaningTimes = [];
    this.hashGenerationTimes = [];
    this.databaseComparisonTimes = [];
    this.rotationTimes = [];
    this.zoomTimes = [];
    this.hammingCalculationCounts = [];
  }

  // Print summary
  printSummary() {
    // Only print summary if debug is enabled AND console logging is enabled
    if (!this.debugEnabled || !debugLogger.isLoggingEnabled()) {
      return;
    }
    
    console.group('🔍 Detection System Summary');
    console.log('📊 Metrics:', this.metrics);
    console.log('🏆 Success Rate:', 
      this.metrics.recognitionAttempts > 0 
        ? `${((this.metrics.successfulRecognitions / this.metrics.recognitionAttempts) * 100).toFixed(1)}%`
        : 'N/A'
    );
    console.log('💾 Cache Hit Rate:', 
      (this.metrics.cacheHits + this.metrics.cacheMisses) > 0 
        ? `${((this.metrics.cacheHits / (this.metrics.cacheHits + this.metrics.cacheMisses)) * 100).toFixed(1)}%`
        : 'N/A'
    );
    console.log('📝 Total Logs:', this.logs.length);
    console.groupEnd();
  }
}

// Create singleton instance
export const detectionLogger = new DetectionLogger();

// Export for debugging (client-side only, not in workers)
if (typeof window !== 'undefined' && window !== null && typeof (self as any).importScripts === 'undefined') {
  (window as any).detectionLogger = detectionLogger;
}