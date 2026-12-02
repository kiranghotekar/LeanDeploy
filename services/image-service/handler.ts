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
}

export interface ImageInversionOutput {
  readonly pixelCount: number;
  readonly invertedPixels: number[];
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
 * Lambda handler that validates grayscale pixels (0-255) and inverts each pixel via (255 - value).
 */
export async function handler(event: unknown): Promise<ImageInversionOutput> {
  const pixels = validatePixelsPayload(event);
  const invertedPixels = pixels.map((value) => MAX_PIXEL_VALUE - value);

  return {
    pixelCount: invertedPixels.length,
    invertedPixels,
  };
}
