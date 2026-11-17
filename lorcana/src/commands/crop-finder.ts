/**
 * Interactive Crop Finder Tool
 * Displays card images in the terminal and allows adjusting crop boundaries
 *
 * Run as `bun lorcana crop-finder`. Images come from settings.paths.imageDir;
 * the temporary .crop-preview.webp is written to process.cwd().
 *
 * Options:
 *   --left <px>    Initial left margin (default: 0)
 *   --top <px>     Initial top margin (default: 0)
 *   --width <px>   Initial crop width (calculates right margin)
 *   --height <px>  Initial crop height (calculates bottom margin)
 *   --card <id>    Start on specific card (e.g., "1-20", "4-36" for locations)
 *   --location     Use location card reference size (1536x1101 instead of 1101x1536)
 *
 * Controls:
 *   W/S - Increase/decrease top margin
 *   E/D - Increase/decrease bottom margin
 *   A/Z - Increase/decrease left margin
 *   F/V - Increase/decrease right margin
 *   N/P or ←/→ - Navigate between cards
 *   +/- - Adjust step size
 *   R - Reset crop values
 *   C - Copy command to clipboard
 *   Q or Ctrl+C - Quit
 */

import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import sharp from 'sharp';
import { parseArgs } from 'util';
import type { Command } from 'commander';
import { loadSettings } from '../config/settings';
import { rawArgsCommand } from './rawArgsCommand';

// Reference dimensions (official API card size)
// Non-location cards: portrait 1101x1536
// Location cards: landscape 1536x1101 (rotated 90°)
const STD_REF_WIDTH = 1101;
const STD_REF_HEIGHT = 1536;
const LOC_REF_WIDTH = 1536;
const LOC_REF_HEIGHT = 1101;

interface CropFinderArgs {
  left?: string;
  top?: string;
  width?: string;
  height?: string;
  card?: string;
  location?: boolean;
}

export interface CropValues {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

interface ImageInfo {
  width: number;
  height: number;
  path: string;
  filename: string;
}

/**
 * Sort card image filenames by set-number (e.g. "2-10.webp" after "2-9.webp").
 * Same comparator as the old inline sort.
 */
export function compareCardImageFilenames(a: string, b: string): number {
  const [setA, numA] = a.replace('.webp', '').split('-').map(Number);
  const [setB, numB] = b.replace('.webp', '').split('-').map(Number);
  return setA! - setB! || numA! - numB!;
}

/**
 * Scale reference crop margins to actual image dimensions.
 * Same rounding as the old CropFinder.getScaledCrop().
 */
export function scaleCropValues(
  refCrop: CropValues,
  refWidth: number,
  refHeight: number,
  imageWidth: number,
  imageHeight: number
): CropValues {
  const scaleX = imageWidth / refWidth;
  const scaleY = imageHeight / refHeight;
  return {
    left: Math.round(refCrop.left * scaleX),
    right: Math.round(refCrop.right * scaleX),
    top: Math.round(refCrop.top * scaleY),
    bottom: Math.round(refCrop.bottom * scaleY),
  };
}

// ANSI escape codes for styling
const ANSI = {
  clear: '\x1b[2J\x1b[H',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  reset: '\x1b[0m',
  cyan: '\x1b[36m',
  yellow: '\x1b[33m',
  green: '\x1b[32m',
  magenta: '\x1b[35m',
  blue: '\x1b[34m',
  red: '\x1b[31m',
};

class CropFinder {
  private images: string[] = [];
  private currentIndex = 0;
  // Crop values stored as reference pixels (relative to REF_WIDTH x REF_HEIGHT)
  private refCrop: CropValues = { top: 0, bottom: 0, left: 0, right: 0 };
  private imageInfo: ImageInfo | null = null;
  private rl: readline.Interface;
  private step = 10; // Pixel step for adjustments (in reference pixels)
  private inputBuffer = ''; // Buffer for escape sequences
  private initialWidth?: number;
  private initialHeight?: number;
  private startCard?: string;
  private isLocationMode: boolean;
  private REF_WIDTH: number;
  private REF_HEIGHT: number;
  private imagesDir: string;

  constructor(args: CropFinderArgs, imagesDir: string) {
    this.rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });

    this.imagesDir = imagesDir;

    // Determine reference dimensions based on --location flag
    this.isLocationMode = args.location || false;
    this.REF_WIDTH = this.isLocationMode ? LOC_REF_WIDTH : STD_REF_WIDTH;
    this.REF_HEIGHT = this.isLocationMode ? LOC_REF_HEIGHT : STD_REF_HEIGHT;

    // Apply initial values from CLI args (these are reference pixels)
    this.refCrop.left = parseInt(args.left || '0', 10);
    this.refCrop.top = parseInt(args.top || '0', 10);
    this.initialWidth = args.width ? parseInt(args.width, 10) : undefined;
    this.initialHeight = args.height ? parseInt(args.height, 10) : undefined;
    this.startCard = args.card;
  }

  // Scale reference crop values to actual image dimensions
  private getScaledCrop(): CropValues {
    if (!this.imageInfo) return this.refCrop;
    return scaleCropValues(this.refCrop, this.REF_WIDTH, this.REF_HEIGHT, this.imageInfo.width, this.imageInfo.height);
  }

  async loadImages(): Promise<void> {
    const files = fs.readdirSync(this.imagesDir)
      .filter(f => f.endsWith('.webp'))
      .sort(compareCardImageFilenames);

    this.images = files;
    console.log(`Found ${files.length} card images`);

    // Find starting card if specified
    if (this.startCard) {
      const targetFilename = `${this.startCard}.webp`;
      const index = this.images.findIndex(f => f === targetFilename);
      if (index !== -1) {
        this.currentIndex = index;
        console.log(`Starting on card: ${this.startCard}`);
      } else {
        console.log(`Card ${this.startCard} not found, starting from first card`);
      }
    }
  }

  async loadCurrentImage(): Promise<void> {
    const filename = this.images[this.currentIndex]!;
    const imagePath = path.join(this.imagesDir, filename);
    const metadata = await sharp(imagePath).metadata();

    this.imageInfo = {
      width: metadata.width || 0,
      height: metadata.height || 0,
      path: imagePath,
      filename,
    };

    // Calculate refCrop.right/bottom from initial width/height (in reference pixels, only on first load)
    if (this.initialWidth !== undefined) {
      this.refCrop.right = Math.max(0, this.REF_WIDTH - this.refCrop.left - this.initialWidth);
      this.initialWidth = undefined; // Only apply once
    }
    if (this.initialHeight !== undefined) {
      this.refCrop.bottom = Math.max(0, this.REF_HEIGHT - this.refCrop.top - this.initialHeight);
      this.initialHeight = undefined; // Only apply once
    }
  }

  async displayImageWithCrop(): Promise<void> {
    if (!this.imageInfo) return;

    const { width, height } = this.imageInfo;
    const scaledCrop = this.getScaledCrop();
    const cropWidth = width - scaledCrop.left - scaledCrop.right;
    const cropHeight = height - scaledCrop.top - scaledCrop.bottom;

    // Create a temporary cropped image for preview
    const tempPath = path.join(process.cwd(), '.crop-preview.webp');

    await sharp(this.imageInfo.path)
      .extract({
        left: scaledCrop.left,
        top: scaledCrop.top,
        width: Math.max(1, cropWidth),
        height: Math.max(1, cropHeight),
      })
      .resize({ width: 400, fit: 'inside' }) // Resize for terminal display
      .toFile(tempPath);

    // Display using iTerm2 inline image protocol (works in iTerm2, VSCode terminal, etc.)
    await this.displayInlineImage(tempPath);

    // Clean up temp file
    fs.unlinkSync(tempPath);
  }

  async displayInlineImage(imagePath: string): Promise<void> {
    const imageData = fs.readFileSync(imagePath);
    const base64 = imageData.toString('base64');

    // iTerm2 inline image protocol
    const OSC = '\x1b]';
    const ST = '\x07';

    process.stdout.write(`${OSC}1337;File=inline=1;width=40;preserveAspectRatio=1:${base64}${ST}\n`);
  }

  displayControls(): void {
    if (!this.imageInfo) return;

    const { width, height } = this.imageInfo;
    const scaledCrop = this.getScaledCrop();
    const scaledCropWidth = width - scaledCrop.left - scaledCrop.right;
    const scaledCropHeight = height - scaledCrop.top - scaledCrop.bottom;

    // Reference crop dimensions
    const refCropWidth = this.REF_WIDTH - this.refCrop.left - this.refCrop.right;
    const refCropHeight = this.REF_HEIGHT - this.refCrop.top - this.refCrop.bottom;

    const isScaled = width !== this.REF_WIDTH || height !== this.REF_HEIGHT;

    console.log(`\n${ANSI.bold}${ANSI.cyan}═══════════════════════════════════════════════════════${ANSI.reset}`);
    console.log(`${ANSI.bold}Card:${ANSI.reset} ${this.imageInfo.filename} (${this.currentIndex + 1}/${this.images.length})`);
    const modeLabel = this.isLocationMode ? 'location' : 'standard';
    console.log(`${ANSI.bold}Size:${ANSI.reset} ${width} x ${height}px ${isScaled ? `${ANSI.dim}(ref: ${this.REF_WIDTH}x${this.REF_HEIGHT})${ANSI.reset}` : ''}`);
    console.log(`${ANSI.bold}Mode:${ANSI.reset} ${modeLabel} (ref: ${this.REF_WIDTH}x${this.REF_HEIGHT})`);
    console.log(`${ANSI.cyan}═══════════════════════════════════════════════════════${ANSI.reset}`);

    console.log(`\n${ANSI.bold}${ANSI.yellow}Crop Margins (step: ${this.step}px):${ANSI.reset}`);
    if (isScaled) {
      console.log(`  ${ANSI.green}[W]${ANSI.reset}+/${ANSI.red}[S]${ANSI.reset}- Top:    ${this.refCrop.top}px ${ANSI.dim}→ ${scaledCrop.top}px${ANSI.reset} (${(this.refCrop.top / this.REF_HEIGHT * 100).toFixed(1)}%)`);
      console.log(`  ${ANSI.green}[E]${ANSI.reset}+/${ANSI.red}[D]${ANSI.reset}- Bottom: ${this.refCrop.bottom}px ${ANSI.dim}→ ${scaledCrop.bottom}px${ANSI.reset} (${(this.refCrop.bottom / this.REF_HEIGHT * 100).toFixed(1)}%)`);
      console.log(`  ${ANSI.green}[A]${ANSI.reset}+/${ANSI.red}[Z]${ANSI.reset}- Left:   ${this.refCrop.left}px ${ANSI.dim}→ ${scaledCrop.left}px${ANSI.reset} (${(this.refCrop.left / this.REF_WIDTH * 100).toFixed(1)}%)`);
      console.log(`  ${ANSI.green}[F]${ANSI.reset}+/${ANSI.red}[V]${ANSI.reset}- Right:  ${this.refCrop.right}px ${ANSI.dim}→ ${scaledCrop.right}px${ANSI.reset} (${(this.refCrop.right / this.REF_WIDTH * 100).toFixed(1)}%)`);
    } else {
      console.log(`  ${ANSI.green}[W]${ANSI.reset}+/${ANSI.red}[S]${ANSI.reset}- Top:    ${this.refCrop.top}px (${(this.refCrop.top / this.REF_HEIGHT * 100).toFixed(1)}%)`);
      console.log(`  ${ANSI.green}[E]${ANSI.reset}+/${ANSI.red}[D]${ANSI.reset}- Bottom: ${this.refCrop.bottom}px (${(this.refCrop.bottom / this.REF_HEIGHT * 100).toFixed(1)}%)`);
      console.log(`  ${ANSI.green}[A]${ANSI.reset}+/${ANSI.red}[Z]${ANSI.reset}- Left:   ${this.refCrop.left}px (${(this.refCrop.left / this.REF_WIDTH * 100).toFixed(1)}%)`);
      console.log(`  ${ANSI.green}[F]${ANSI.reset}+/${ANSI.red}[V]${ANSI.reset}- Right:  ${this.refCrop.right}px (${(this.refCrop.right / this.REF_WIDTH * 100).toFixed(1)}%)`);
    }

    console.log(`\n${ANSI.bold}${ANSI.magenta}Result:${ANSI.reset}`);
    if (isScaled) {
      console.log(`  Reference: ${refCropWidth} x ${refCropHeight}px`);
      console.log(`  Actual:    ${scaledCropWidth} x ${scaledCropHeight}px`);
    } else {
      console.log(`  Crop area: ${refCropWidth} x ${refCropHeight}px`);
    }
    console.log(`  Aspect ratio: ${(refCropWidth / refCropHeight).toFixed(3)}`);

    const typeFlag = this.isLocationMode ? '--type location' : '--type non-location';
    console.log(`\n${ANSI.bold}${ANSI.blue}CLI Command:${ANSI.reset}`);
    console.log(`  bun lorcana crop ${typeFlag} --left ${this.refCrop.left} --top ${this.refCrop.top} --width ${refCropWidth} --height ${refCropHeight}`);

    console.log(`\n${ANSI.dim}[N/P or ←/→] Card | [+/-] Step | [R] Reset | [C] Copy | [Q] Quit${ANSI.reset}`);
  }

  async refresh(): Promise<void> {
    console.log(ANSI.clear);
    console.log(`${ANSI.bold}${ANSI.cyan}Lorcana Card Crop Finder${ANSI.reset}\n`);

    await this.displayImageWithCrop();
    this.displayControls();
  }

  copyToClipboard(): void {
    if (!this.imageInfo) return;

    const refCropWidth = this.REF_WIDTH - this.refCrop.left - this.refCrop.right;
    const refCropHeight = this.REF_HEIGHT - this.refCrop.top - this.refCrop.bottom;

    const typeFlag = this.isLocationMode ? '--type location' : '--type non-location';
    const command = `bun lorcana crop ${typeFlag} --left ${this.refCrop.left} --top ${this.refCrop.top} --width ${refCropWidth} --height ${refCropHeight}`;

    // Use pbcopy on macOS
    const { execSync } = require('child_process');
    try {
      execSync(`echo "${command}" | pbcopy`);
      console.log(`\n${ANSI.green}Copied to clipboard!${ANSI.reset}`);
    } catch {
      console.log(`\n${ANSI.yellow}Could not copy. Command: ${command}${ANSI.reset}`);
    }
  }

  async handleKeypress(key: string): Promise<boolean> {
    if (!this.imageInfo) return true;

    // Max values based on reference dimensions
    const maxTop = this.REF_HEIGHT - this.refCrop.bottom - 50;
    const maxBottom = this.REF_HEIGHT - this.refCrop.top - 50;
    const maxLeft = this.REF_WIDTH - this.refCrop.right - 50;
    const maxRight = this.REF_WIDTH - this.refCrop.left - 50;

    // Handle escape sequences (arrow keys)
    if (key === '\x1b') {
      this.inputBuffer = key;
      return true; // Wait for more input
    }

    if (this.inputBuffer === '\x1b' && key === '[') {
      this.inputBuffer += key;
      return true; // Wait for more input
    }

    if (this.inputBuffer === '\x1b[') {
      this.inputBuffer = ''; // Reset buffer
      if (key === 'C') { // Right arrow
        this.currentIndex = (this.currentIndex + 1) % this.images.length;
        await this.loadCurrentImage();
        return true;
      }
      if (key === 'D') { // Left arrow
        this.currentIndex = (this.currentIndex - 1 + this.images.length) % this.images.length;
        await this.loadCurrentImage();
        return true;
      }
      return true;
    }

    this.inputBuffer = ''; // Clear buffer for regular keys

    switch (key.toLowerCase()) {
      // Top: W (increase), S (decrease)
      case 'w':
        this.refCrop.top = Math.min(maxTop, this.refCrop.top + this.step);
        break;
      case 's':
        this.refCrop.top = Math.max(0, this.refCrop.top - this.step);
        break;

      // Bottom: E (increase), D (decrease)
      case 'e':
        this.refCrop.bottom = Math.min(maxBottom, this.refCrop.bottom + this.step);
        break;
      case 'd':
        this.refCrop.bottom = Math.max(0, this.refCrop.bottom - this.step);
        break;

      // Left: A (increase), Z (decrease)
      case 'a':
        this.refCrop.left = Math.min(maxLeft, this.refCrop.left + this.step);
        break;
      case 'z':
        this.refCrop.left = Math.max(0, this.refCrop.left - this.step);
        break;

      // Right: F (increase), V (decrease)
      case 'f':
        this.refCrop.right = Math.min(maxRight, this.refCrop.right + this.step);
        break;
      case 'v':
        this.refCrop.right = Math.max(0, this.refCrop.right - this.step);
        break;

      // Step adjustment
      case '+':
      case '=':
        this.step = Math.min(100, this.step + 5);
        break;
      case '-':
      case '_':
        this.step = Math.max(1, this.step - 5);
        break;

      // Navigation
      case 'n':
        this.currentIndex = (this.currentIndex + 1) % this.images.length;
        await this.loadCurrentImage();
        break;
      case 'p':
        this.currentIndex = (this.currentIndex - 1 + this.images.length) % this.images.length;
        await this.loadCurrentImage();
        break;

      // Reset
      case 'r':
        this.refCrop = { top: 0, bottom: 0, left: 0, right: 0 };
        break;

      // Copy
      case 'c':
        this.copyToClipboard();
        return true;

      // Quit
      case 'q':
      case '\x03': // Ctrl+C
        return false;
    }

    return true;
  }

  async runInteractive(): Promise<void> {
    await this.loadImages();

    if (this.images.length === 0) {
      console.log('No images found in', this.imagesDir);
      process.exit(1);
    }

    await this.loadCurrentImage();
    await this.refresh();

    // Enable raw mode for single keypress detection
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.setEncoding('utf8');

      process.stdin.on('data', async (key: string | Buffer) => {
        const shouldContinue = await this.handleKeypress(String(key));
        if (!shouldContinue) {
          console.log('\nExiting...');
          process.exit(0);
        }

        // Only refresh if not in the middle of an escape sequence
        if (!this.inputBuffer) {
          await this.refresh();
        }
      });
    } else {
      // Fallback to line-by-line input
      this.rl.on('line', async (line) => {
        const shouldContinue = await this.handleKeypress(line.trim());
        if (!shouldContinue) {
          this.rl.close();
          process.exit(0);
        }
        await this.refresh();
        this.rl.prompt();
      });

      this.rl.prompt();
    }
  }
}

/**
 * Execute the crop-finder tool (interactive; never resolves until quit).
 */
export async function executeCropFinderCommand(args: string[]): Promise<void> {
  // Parse CLI arguments (bare parseArgs, matching the old standalone script:
  // an unknown option throws)
  const { values } = parseArgs({
    args,
    options: {
      left: { type: 'string', default: '0' },
      top: { type: 'string', default: '0' },
      width: { type: 'string' },
      height: { type: 'string' },
      card: { type: 'string' },
      location: { type: 'boolean', default: false },
    },
    allowPositionals: false,
  });

  const imagesDir = path.join(loadSettings().paths.imageDir, 'cards', 'en', 'full');
  const finder = new CropFinder(values as CropFinderArgs, imagesDir);
  await finder.runInteractive().catch(console.error);
}

/** Commander factory (new registration — the old repo ran this as a standalone script). */
export function createCropFinderCommand(): Command {
  return rawArgsCommand(
    'crop-finder',
    'Interactive terminal tool to find crop values for card illustrations',
    executeCropFinderCommand
  );
}
