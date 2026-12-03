export const MAX_TEXT_LENGTH = 10_000;

const WHITESPACE_RUN_REGEX = /\s+/g;

function assertWithinMaxTextLength(value: string, fieldLabel: string): void {
  if (value.length > MAX_TEXT_LENGTH) {
    throw new TextValidationError(
      `${fieldLabel} exceeds maximum length of ${MAX_TEXT_LENGTH} characters (received ${value.length}).`,
    );
  }
}

/**
 * Error thrown when input text payloads fail validation rules.
 */
export class TextValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TextValidationError';
  }
}

export interface TextInputPayload {
  readonly text: string;
}

/**
 * Extracts and validates a raw text string from an untrusted Lambda payload.
 */
export function extractTextInput(payload: unknown): string {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new TextValidationError('Input payload must be a JSON object containing a "text" string.');
  }

  const candidate = (payload as Record<string, unknown>).text;
  if (typeof candidate !== 'string') {
    throw new TextValidationError('Field "text" must be a string.');
  }

  assertWithinMaxTextLength(candidate, 'Field "text"');

  return candidate;
}

/**
 * Applies deterministic Unicode NFC normalization, trims leading/trailing whitespace,
 * and collapses consecutive whitespace sequences into single spaces.
 */
export function normalizeText(rawText: string): string {
  if (typeof rawText !== 'string') {
    throw new TextValidationError('Input text must be a string.');
  }

  assertWithinMaxTextLength(rawText, 'Input text');

  const normalized = rawText.normalize('NFC').trim().replace(WHITESPACE_RUN_REGEX, ' ');
  if (normalized.length === 0) {
    throw new TextValidationError('Input text must not be empty or whitespace-only.');
  }

  return normalized;
}

/**
 * Validates a Lambda text payload and returns deterministically normalized text.
 */
export function validateAndNormalizeTextPayload(payload: unknown): string {
  const rawText = extractTextInput(payload);
  return normalizeText(rawText);
}
