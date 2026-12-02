import { describe, expect, it } from 'vitest';
import { MAX_TEXT_LENGTH, TextValidationError } from '../../packages/shared/text';
import { handler } from '../../services/utility-service/handler';

describe('services/utility-service', () => {
  it('normalizes text and returns deterministic SHA-256 hex digest', async () => {
    const result = await handler({ text: '  hello   world  ' });
    expect(result).toEqual({
      normalizedText: 'hello world',
      algorithm: 'sha256',
      hash: 'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9',
    });
  });

  it('produces identical digests for whitespace-equivalent and NFC-equivalent inputs', async () => {
    const decomposed = await handler({ text: '  Cafe\u0301\t\ndeploy  ' });
    const precomposed = await handler({ text: 'Caf\u00e9 deploy' });
    expect(decomposed).toEqual(precomposed);
  });

  it.each([
    null,
    undefined,
    ['hello'],
    {},
    { text: true },
    { text: '' },
    { text: '   \t\n ' },
    { text: 'z'.repeat(MAX_TEXT_LENGTH + 1) },
  ])('rejects invalid input payload: %o', async (invalidPayload) => {
    await expect(handler(invalidPayload)).rejects.toThrow(TextValidationError);
  });
});
