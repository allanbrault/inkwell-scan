/**
 * Lorcana API Client
 *
 * Fetches Ravensburger's public Lorcana catalog (one unauthenticated GET per
 * language) and saves each response to the raw data directory.
 */

import fs from 'fs/promises';
import path from 'path';
import { logger } from './logger';
import { loadSettings } from '../config/settings';
import { loadExtensions } from '../extensions';

export interface ApiResponse {
  data: any;
  cached: boolean;
  timestamp: number;
}

export class LorcanaApiClient {
  private settings = loadSettings();

  /** settings.api.userAgent, unless a full build registers its own request profile. */
  private async userAgent(): Promise<string> {
    const extensions = await loadExtensions();
    return extensions?.api?.userAgent ?? this.settings.api.userAgent;
  }

  /**
   * Fetch catalog data for a specific language and save to raw files
   * @param language - Language to fetch (default: 'en')
   */
  async fetchCatalog(language: string = 'en'): Promise<ApiResponse> {
    if (!this.settings.api.supportedLanguages.includes(language)) {
      throw new Error(`Unsupported language: ${language}. Supported: ${this.settings.api.supportedLanguages.join(', ')}`);
    }

    logger.info(`Fetching catalog data for language: ${language}`);

    try {
      const catalogUrl = this.settings.api.catalogUrl.replace('{language}', language);

      const response = await fetch(catalogUrl, {
        method: 'GET',
        headers: {
          'Host': 'api.lorcana.ravensburger.com',
          'User-Agent': await this.userAgent(),
          'Accept': 'application/json'
        }
      });

      if (!response.ok) {
        throw new Error(`Failed to fetch catalog: HTTP ${response.status}`);
      }

      const data = await response.json();
      const apiResponse: ApiResponse = {
        data,
        cached: false,
        timestamp: Date.now()
      };

      // Save raw data to file
      await this.saveRawData('catalog', language, data);
      logger.debug(`Successfully fetched and saved catalog data for language: ${language}`);

      return apiResponse;

    } catch (error) {
      logger.error(`Failed to fetch catalog for language ${language}:`, error);
      throw error;
    }
  }

  /**
   * Save raw API data to file
   */
  private async saveRawData(endpoint: string, language: string, data: any): Promise<void> {
    try {
      // Ensure raw data directory exists
      await fs.mkdir(this.settings.paths.rawDataDir, { recursive: true });

      const rawFile = path.join(this.settings.paths.rawDataDir, `${endpoint}_${language}.json`);
      await fs.writeFile(rawFile, JSON.stringify(data, null, 2), 'utf-8');
      
      logger.debug(`Saved raw data to: ${rawFile}`);
    } catch (error) {
      logger.error(`Failed to save raw data for ${endpoint}_${language}:`, error);
      throw error; // Raw data saving failure should break the operation
    }
  }

  /**
   * Fetch catalog data for all supported languages and save to raw files
   */
  async fetchAllCatalogs(): Promise<Record<string, ApiResponse>> {
    logger.info('Fetching catalog data for all supported languages');
    
    const results: Record<string, ApiResponse> = {};
    const errors: string[] = [];

    for (const language of this.settings.api.supportedLanguages) {
      try {
        results[language] = await this.fetchCatalog(language);
      } catch (error) {
        const errorMsg = `Failed to fetch catalog for ${language}: ${error}`;
        logger.error(errorMsg);
        errors.push(errorMsg);
      }
    }

    if (errors.length > 0 && Object.keys(results).length === 0) {
      throw new Error(`Failed to fetch any catalog data. Errors: ${errors.join('; ')}`);
    }

    if (errors.length > 0) {
      logger.warn(`Some languages failed to fetch: ${errors.join('; ')}`);
    }

    logger.info(`Successfully fetched and saved catalog data for ${Object.keys(results).length} languages`);
    return results;
  }
}
