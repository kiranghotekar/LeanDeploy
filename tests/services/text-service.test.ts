import { describe, expect, it } from 'vitest';
import { MAX_TEXT_LENGTH, TextValidationError } from '../../packages/shared/text';
import { handler } from '../../services/text-service/handler';

describe('services/text-service', () => {
  it('normalizes whitespace and computes exact word and character counts', async () => {
    const result = await handler({ text: '  Lean   Deploy\nCI/CD  framework  ' });
    expect(result).toEqual({
      normalizedText: 'Lean Deploy CI/CD framework',
      wordCount: 4,
      characterCount: 27,
    });
  });

  it('normalizes Unicode NFC consistently before counting characters', async () => {
    const result = await handler({ text: '  Cafe\u0301   bar  ' });
    expect(result).toEqual({
      normalizedText: 'Caf\u00e9 bar',
      wordCount: 2,
      characterCount: 8,
    });
  });

  it('produces deterministic results on repeated invocations', async () => {
    const first = await handler({ text: 'cost aware pipeline' });
    const second = await handler({ text: '  cost\taware\npipeline ' });
    expect(first).toEqual(second);
  });

  it.each([
    null,
    undefined,
    [],
    {},
    { text: 123 },
    { text: '' },
    { text: '   \n\t ' },
    { text: 'x'.repeat(MAX_TEXT_LENGTH + 1) },
  ])('rejects invalid input payload: %o', async (invalidPayload) => {
    await expect(handler(invalidPayload)).rejects.toThrow(TextValidationError);
  });
});
