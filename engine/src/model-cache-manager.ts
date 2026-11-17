/**
 * Model Cache Manager
 *
 * Utilities for managing browser cache of TensorFlow.js model files.
 * Provides cache clearing and validation for fixing corrupted model downloads
 * on iOS Safari and other browsers.
 */

export interface ModelIntegrityManifest {
  version: string;
  modelName: string;
  totalSize: number;
  files: {
    [filename: string]: {
      size: number;
      sha256?: string;
      type: 'model-manifest' | 'weights' | 'tflite';
    };
  };
  minimumRequiredSize: number;
  description?: string;
}

/**
 * Clear all browser caches (Cache API + force reload)
 * This is the nuclear option for fixing corrupted model files
 */
export async function clearAllModelCaches(modelPath: string): Promise<void> {
  const results: string[] = [];

  try {
    // 1. Clear Cache API entries
    if ('caches' in self) {
      const cacheNames = await caches.keys();
      results.push(`Found ${cacheNames.length} cache(s)`);

      for (const cacheName of cacheNames) {
        const cache = await caches.open(cacheName);
        const requests = await cache.keys();

        // Delete all model-related entries
        let deletedCount = 0;
        for (const request of requests) {
          if (request.url.includes(modelPath)) {
            const deleted = await cache.delete(request);
            if (deleted) deletedCount++;
          }
        }

        if (deletedCount > 0) {
          results.push(`Cleared ${deletedCount} entries from cache "${cacheName}"`);
        }
      }
    } else {
      results.push('Cache API not available (worker context)');
    }

    console.log('[ModelCacheManager] Cache clearing results:', results);
  } catch (error) {
    console.error('[ModelCacheManager] Error clearing caches:', error);
    throw new Error(`Failed to clear model caches: ${error}`);
  }
}

/**
 * Clear all browser caches from main thread (not worker)
 * Use this when you have access to window and document
 */
export async function clearAllCachesFromMainThread(): Promise<void> {
  const results: string[] = [];

  try {
    if ('caches' in window) {
      const cacheNames = await caches.keys();
      results.push(`Found ${cacheNames.length} cache(s) to clear`);

      // Delete all caches
      for (const cacheName of cacheNames) {
        const deleted = await caches.delete(cacheName);
        if (deleted) {
          results.push(`Deleted cache: ${cacheName}`);
        }
      }

      console.log('[ModelCacheManager] Cleared all caches:', results);
    }

    // Also clear localStorage for good measure (if needed)
    // Uncomment if you store model-related data in localStorage
    // localStorage.clear();

    return;
  } catch (error) {
    console.error('[ModelCacheManager] Error clearing caches:', error);
    throw new Error(`Failed to clear browser caches: ${error}`);
  }
}

/**
 * Validate model file integrity by checking response size
 * Returns true if the file appears to be complete
 */
export async function validateModelFileSize(
  url: string,
  expectedSize: number,
  tolerance: number = 0
): Promise<{ valid: boolean; actualSize: number; expectedSize: number; error?: string }> {
  try {
    const response = await fetch(url, {
      method: 'HEAD',
      cache: 'no-cache',
    });

    if (!response.ok) {
      return {
        valid: false,
        actualSize: 0,
        expectedSize,
        error: `HTTP ${response.status}: ${response.statusText}`,
      };
    }

    const contentLength = response.headers.get('content-length');
    if (!contentLength) {
      return {
        valid: false,
        actualSize: 0,
        expectedSize,
        error: 'No Content-Length header',
      };
    }

    const actualSize = parseInt(contentLength, 10);
    const sizeDiff = Math.abs(actualSize - expectedSize);
    const valid = sizeDiff <= tolerance;

    return {
      valid,
      actualSize,
      expectedSize,
      error: valid ? undefined : `Size mismatch: got ${actualSize}, expected ${expectedSize}`,
    };
  } catch (error) {
    return {
      valid: false,
      actualSize: 0,
      expectedSize,
      error: `Fetch error: ${error}`,
    };
  }
}

/**
 * Load and parse model integrity manifest
 */
export async function loadModelIntegrityManifest(modelPath: string): Promise<ModelIntegrityManifest | null> {
  try {
    const manifestUrl = `${modelPath}/model-integrity.json`;
    const response = await fetch(manifestUrl, {
      cache: 'no-cache',
    });

    if (!response.ok) {
      console.warn('[ModelCacheManager] No integrity manifest found:', manifestUrl);
      return null;
    }

    const manifest: ModelIntegrityManifest = await response.json();
    return manifest;
  } catch (error) {
    console.warn('[ModelCacheManager] Error loading integrity manifest:', error);
    return null;
  }
}

/**
 * Validate all model files against integrity manifest
 */
export async function validateModelIntegrity(
  modelPath: string,
  manifest: ModelIntegrityManifest
): Promise<{ valid: boolean; errors: string[] }> {
  const errors: string[] = [];

  try {
    for (const [filename, fileInfo] of Object.entries(manifest.files)) {
      if (fileInfo.type !== 'weights') continue; // Only validate binary weight files

      const fileUrl = `${modelPath}/${filename}`;
      const result = await validateModelFileSize(fileUrl, fileInfo.size, 100); // 100 bytes tolerance

      if (!result.valid) {
        errors.push(`${filename}: ${result.error}`);
      }
    }

    return {
      valid: errors.length === 0,
      errors,
    };
  } catch (error) {
    errors.push(`Validation error: ${error}`);
    return {
      valid: false,
      errors,
    };
  }
}

/**
 * Hard reload the page with cache bypass
 * This forces the browser to re-download everything
 */
export function hardReloadPage(): void {
  if (typeof window !== 'undefined') {
    // Use location.reload(true) equivalent for modern browsers
    window.location.href = window.location.href.split('?')[0] + '?nocache=' + Date.now();
  }
}
