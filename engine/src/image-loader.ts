/**
 * Browser image IO for the hash debug tool:
 * file / drag-drop / clipboard -> ImageData, and ImageData -> PNG data URL or
 * download. `validateImageDimensions` is pure and unit-tested.
 */

export interface DimensionCheck {
  valid: boolean
  message?: string
}

export const MIN_DEBUG_IMAGE_SIZE = 100
export const MAX_DEBUG_IMAGE_SIZE = 4096

/** Guards the transformation pipeline against unusable inputs. */
export function validateImageDimensions(size: { width: number; height: number }): DimensionCheck {
  if (size.width < MIN_DEBUG_IMAGE_SIZE || size.height < MIN_DEBUG_IMAGE_SIZE) {
    return {
      valid: false,
      message: `Image is too small. Minimum size is ${MIN_DEBUG_IMAGE_SIZE}x${MIN_DEBUG_IMAGE_SIZE} pixels.`,
    }
  }
  if (size.width > MAX_DEBUG_IMAGE_SIZE || size.height > MAX_DEBUG_IMAGE_SIZE) {
    return {
      valid: false,
      message: `Image is too large. Maximum size is ${MAX_DEBUG_IMAGE_SIZE}x${MAX_DEBUG_IMAGE_SIZE} pixels.`,
    }
  }
  return { valid: true }
}

/** Decode an image File into raw ImageData (smoothing off — hashes must be stable). */
export async function loadImageFromFile(file: File): Promise<ImageData> {
  if (!file.type.startsWith('image/')) throw new Error('File must be an image')

  const url = URL.createObjectURL(file)
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image()
      img.onload = () => resolve(img)
      img.onerror = () => reject(new Error('Failed to load image'))
      img.src = url
    })

    const canvas = document.createElement('canvas')
    canvas.width = image.naturalWidth || image.width
    canvas.height = image.naturalHeight || image.height
    const ctx = canvas.getContext('2d', { alpha: false })
    if (!ctx) throw new Error('Failed to get canvas context')
    ctx.imageSmoothingEnabled = false
    ctx.drawImage(image, 0, 0)
    return ctx.getImageData(0, 0, canvas.width, canvas.height)
  } finally {
    URL.revokeObjectURL(url)
  }
}

/** First image on the clipboard, or null when the paste carried none. */
export async function loadImageFromClipboard(event: ClipboardEvent): Promise<ImageData | null> {
  const items = event.clipboardData?.items
  if (!items) return null
  for (const item of Array.from(items)) {
    if (!item.type.startsWith('image/')) continue
    const file = item.getAsFile()
    if (file) return loadImageFromFile(file)
  }
  return null
}

export function imageDataToDataURL(imageData: ImageData): string {
  const canvas = document.createElement('canvas')
  canvas.width = imageData.width
  canvas.height = imageData.height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Failed to get canvas context')
  ctx.putImageData(imageData, 0, 0)
  return canvas.toDataURL('image/png')
}

export function downloadImageData(imageData: ImageData, filename: string): void {
  const link = document.createElement('a')
  link.href = imageDataToDataURL(imageData)
  link.download = filename
  link.click()
}
