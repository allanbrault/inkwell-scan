/**
 * Configuration utilities for Lorcana CLI
 *
 * This module will handle loading and managing configuration files
 * for the Lorcana card data management system.
 */

export interface LorcanaConfig {
  // Configuration interface will be expanded in later steps
  version: string;
}

export const DEFAULT_CONFIG: LorcanaConfig = {
  version: '1.0.0'
};

// Placeholder for configuration loading logic
export function loadConfig(): LorcanaConfig {
  return DEFAULT_CONFIG;
}
