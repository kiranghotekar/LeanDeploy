import { createHash } from 'node:crypto';
import { validateAndNormalizeTextPayload } from '../../packages/shared/text';

export interface TextHashOutput {
  readonly normalizedText: string;
  readonly algorithm: 'sha256';
  readonly hash: string;
}

/**
 * Lambda handler that normalizes input text and calculates its SHA-256 hex digest.
 */
export async function handler(event: unknown): Promise<TextHashOutput> {
  const normalizedText = validateAndNormalizeTextPayload(event);
  const hash = createHash('sha256').update(normalizedText, 'utf8').digest('hex');

  return {
    normalizedText,
    algorithm: 'sha256',
    hash,
  };
}
