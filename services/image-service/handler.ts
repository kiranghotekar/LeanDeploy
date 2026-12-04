export const MIN_PIXEL_VALUE = 0;
export const MAX_PIXEL_VALUE = 255;
export const MAX_PIXELS = 4096;

/**
 * Error thrown when image service input payloads fail validation rules.
 */
export class ImageValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImageValidationError';
  }
}

export interface ImageInversionInput {
  readonly pixels: readonly number[];
  readonly includeMinMax?: boolean;
}

export interface ImageInversionOutput {
  readonly pixelCount: number;
  readonly invertedPixels: number[];
  readonly minInverted?: number;
  readonly maxInverted?: number;
}

/**
 * Validates that the payload contains a bounded non-empty array of integer pixel
 * values in the inclusive range [0, 255].
 */
export function validatePixelsPayload(payload: unknown): readonly number[] {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new ImageValidationError('Input payload must be a JSON object containing a "pixels" array.');
  }

  const candidate = (payload as Record<string, unknown>).pixels;
  if (!Array.isArray(candidate)) {
    throw new ImageValidationError('Field "pixels" must be an array of integers.');
  }

  if (candidate.length === 0) {
    throw new ImageValidationError('Field "pixels" must contain at least 1 pixel.');
  }

  if (candidate.length > MAX_PIXELS) {
    throw new ImageValidationError(
      `Field "pixels" exceeds maximum length of ${MAX_PIXELS} pixels (received ${candidate.length}).`,
    );
  }

  for (let index = 0; index < candidate.length; index += 1) {
    const pixel: unknown = candidate[index];
    if (
      typeof pixel !== 'number' ||
      !Number.isInteger(pixel) ||
      pixel < MIN_PIXEL_VALUE ||
      pixel > MAX_PIXEL_VALUE
    ) {
      throw new ImageValidationError(
        `Invalid pixel at index ${index}: expected an integer between ${MIN_PIXEL_VALUE} and ${MAX_PIXEL_VALUE}.`,
      );
    }
  }

  return candidate as readonly number[];
}

/**
 * Inverts an individual validated 8-bit grayscale intensity value.
 */
export function invertPixel(value: number): number {
  return MAX_PIXEL_VALUE - value;
}

/**
 * Lambda handler that validates grayscale pixels (0-255) and inverts each pixel via (255 - value).
 */
export async function handler(event: unknown): Promise<ImageInversionOutput> {
  const pixels = validatePixelsPayload(event);
  const rawIncludeMinMax = (event as Record<string, unknown>).includeMinMax;
  if (rawIncludeMinMax !== undefined && typeof rawIncludeMinMax !== 'boolean') {
    throw new ImageValidationError('Optional field "includeMinMax" must be a boolean.');
  }

  const invertedPixels = pixels.map((value) => invertPixel(value));
  if (rawIncludeMinMax === true) {
    let minInverted = invertedPixels[0]!;
    let maxInverted = invertedPixels[0]!;
    for (let i = 1; i < invertedPixels.length; i += 1) {
      const val = invertedPixels[i]!;
      if (val < minInverted) minInverted = val;
      if (val > maxInverted) maxInverted = val;
    }
    return {
      pixelCount: invertedPixels.length,
      invertedPixels,
      minInverted,
      maxInverted,
    };
  }

  return {
    pixelCount: invertedPixels.length,
    invertedPixels,
  };
}
