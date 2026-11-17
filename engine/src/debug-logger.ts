// Debug logging utility with granular console logging controls
// Provides centralized debug logging with performance optimizations

export type LogCategory = 'scan' | 'recognition' | 'cooldown' | 'movement' | 'validation' | 'processing' | 'general';

export class DebugLogger {
  constructor(
    private debugMode: boolean = false,
    private consoleLoggingEnabled: boolean = false
  ) {}

  // Update settings - called when debug mode or console logging preferences change
  updateSettings(debugMode: boolean, consoleLoggingEnabled: boolean) {
    this.debugMode = debugMode;
    this.consoleLoggingEnabled = consoleLoggingEnabled;
  }

  // Get current settings
  getSettings() {
    return {
      debugMode: this.debugMode,
      consoleLoggingEnabled: this.consoleLoggingEnabled
    };
  }

  // Main debug logging method - only logs when both debug mode AND console logging enabled
  private debugLog(category: LogCategory, ...args: any[]) {
    if (this.debugMode && this.consoleLoggingEnabled) {
      console.log(...args);
    }
  }

  // Category-specific logging methods
  scan = (...args: any[]) => this.debugLog('scan', ...args);
  recognition = (...args: any[]) => this.debugLog('recognition', ...args);
  cooldown = (...args: any[]) => this.debugLog('cooldown', ...args);
  movement = (...args: any[]) => this.debugLog('movement', ...args);
  validation = (...args: any[]) => this.debugLog('validation', ...args);
  processing = (...args: any[]) => this.debugLog('processing', ...args);
  general = (...args: any[]) => this.debugLog('general', ...args);

  // Special logging methods that respect different rules

  // Always show actual errors and warnings regardless of debug settings
  warn = (...args: any[]) => console.warn(...args);
  error = (...args: any[]) => console.error(...args);

  // Info logs that only show in debug mode (but don't require console logging to be enabled)
  // Useful for critical debug info that should always show when debugging
  info = (...args: any[]) => {
    if (this.debugMode) {
      console.info(...args);
    }
  };

  // Performance-sensitive logging - only when specifically enabled
  verbose = (...args: any[]) => {
    if (this.debugMode && this.consoleLoggingEnabled) {
      console.log('[VERBOSE]', ...args);
    }
  };

  // Helper method to check if logging is enabled (useful for avoiding expensive operations)
  isLoggingEnabled(): boolean {
    return this.debugMode && this.consoleLoggingEnabled;
  }

  // Helper method to check if debug mode is enabled (regardless of console logging)
  isDebugMode(): boolean {
    return this.debugMode;
  }
}

// Create and export singleton instance
export const debugLogger = new DebugLogger(false, false);

// Export convenience methods for direct use
export const {
  scan: logScan,
  recognition: logRecognition,
  cooldown: logCooldown,
  movement: logMovement,
  validation: logValidation,
  processing: logProcessing,
  general: logGeneral,
  warn: logWarn,
  error: logError,
  info: logInfo,
  verbose: logVerbose
} = debugLogger;