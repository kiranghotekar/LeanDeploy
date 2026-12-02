import { describe, expect, it } from 'vitest';
import {
  extractTextInput,
  MAX_TEXT_LENGTH,
  normalizeText,
  TextValidationError,
  validateAndNormalizeTextPayload,
} from '../../packages/shared/text';

describe('packages/shared/text', () => {
  describe('extractTextInput', () => {
    it('extracts a valid string field from a payload object', () => {
      expect(extractTextInput({ text: 'hello world' })).toBe('hello world');
    });

    it.each([null, undefined, 'string', 123, ['hello'], {}, { body: 'hello' }, { text: 42 }])(
      'rejects invalid payload: %o',
      (invalidPayload) => {
        expect(() => extractTextInput(invalidPayload)).toThrow(TextValidationError);
      },
    );

    it('rejects text exceeding MAX_TEXT_LENGTH', () => {
      const oversized = 'a'.repeat(MAX_TEXT_LENGTH + 1);
      expect(() => extractTextInput({ text: oversized })).toThrow(/exceeds maximum length/);
    });
  });

  describe('normalizeText', () => {
    it('trims and collapses consecutive whitespace deterministically', () => {
      expect(normalizeText('  Lean\t\nDeploy   CI/CD  ')).toBe('Lean Deploy CI/CD');
    });

    it('applies Unicode NFC normalization', () => {
      const decomposed = 'Cafe\u0301  service';
      const precomposed = 'Caf\u00e9 service';
      expect(normalizeText(decomposed)).toBe(precomposed);
    });

    it.each(['', '   ', '\n\t  '])('rejects empty or whitespace-only text: %j', (blankText) => {
      expect(() => normalizeText(blankText)).toThrow(TextValidationError);
    });

    it('rejects raw text exceeding MAX_TEXT_LENGTH', () => {
      const oversized = 'x'.repeat(MAX_TEXT_LENGTH + 1);
      expect(() => normalizeText(oversized)).toThrow(TextValidationError);
    });
  });

  describe('validateAndNormalizeTextPayload', () => {
    it('validates and normalizes text at the exact boundary length', () => {
      const boundary = 'a'.repeat(MAX_TEXT_LENGTH);
      expect(validateAndNormalizeTextPayload({ text: boundary })).toBe(boundary);
    });
  });
});
