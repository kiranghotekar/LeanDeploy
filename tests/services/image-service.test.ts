import { describe, expect, it } from 'vitest';
import {
  handler,
  ImageValidationError,
  MAX_PIXELS,
} from '../../services/image-service/handler';

describe('services/image-service', () => {
  it('inverts valid grayscale pixel values using (255 - value)', async () => {
    const result = await handler({ pixels: [0, 64, 128, 255] });
    expect(result).toEqual({
      pixelCount: 4,
      invertedPixels: [255, 191, 127, 0],
    });
  });

  it('produces deterministic output across repeated invocations', async () => {
    const input = { pixels: [10, 20, 30, 245] };
    const first = await handler(input);
    const second = await handler(input);
    expect(first).toEqual(second);
  });

  it('accepts payloads up to MAX_PIXELS', async () => {
    const pixels = Array.from({ length: MAX_PIXELS }, (_, idx) => idx % 256);
    const result = await handler({ pixels });
    expect(result.pixelCount).toBe(MAX_PIXELS);
    expect(result.invertedPixels[0]).toBe(255);
    expect(result.invertedPixels[255]).toBe(0);
  });

  it.each([
    null,
    undefined,
    'not-an-object',
    [0, 255],
    {},
    { pixels: '0,255' },
    { pixels: [] },
    { pixels: [-1] },
    { pixels: [256] },
    { pixels: [12.5] },
    { pixels: [Number.NaN] },
    { pixels: [Number.POSITIVE_INFINITY] },
    { pixels: ['128'] },
  ])('rejects invalid input payload: %o', async (invalidPayload) => {
    await expect(handler(invalidPayload)).rejects.toThrow(ImageValidationError);
  });

  it('rejects pixel arrays exceeding MAX_PIXELS', async () => {
    const oversized = new Array<number>(MAX_PIXELS + 1).fill(100);
    await expect(handler({ pixels: oversized })).rejects.toThrow(/exceeds maximum length/);
  });

  it('includes minInverted and maxInverted when includeMinMax is true', async () => {
    const result = await handler({ pixels: [0, 64, 128, 255], includeMinMax: true });
    expect(result).toEqual({
      pixelCount: 4,
      invertedPixels: [255, 191, 127, 0],
      minInverted: 0,
      maxInverted: 255,
    });
  });

  it('rejects non-boolean includeMinMax values', async () => {
    await expect(handler({ pixels: [0, 255], includeMinMax: 'yes' })).rejects.toThrow(
      ImageValidationError,
    );
  });

  it('includes averageInverted when includeAverage is true and supports combined summary flags', async () => {
    const avgOnly = await handler({ pixels: [0, 64, 128, 255], includeAverage: true });
    expect(avgOnly).toEqual({
      pixelCount: 4,
      invertedPixels: [255, 191, 127, 0],
      averageInverted: 143.25,
    });

    const combined = await handler({
      pixels: [0, 64, 128, 255],
      includeMinMax: true,
      includeAverage: true,
    });
    expect(combined).toEqual({
      pixelCount: 4,
      invertedPixels: [255, 191, 127, 0],
      minInverted: 0,
      maxInverted: 255,
      averageInverted: 143.25,
    });
  });

  it('rejects non-boolean includeAverage values', async () => {
    await expect(handler({ pixels: [0, 255], includeAverage: 1 })).rejects.toThrow(
      ImageValidationError,
    );
  });
});
