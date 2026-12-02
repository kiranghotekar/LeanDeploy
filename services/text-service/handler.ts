import { validateAndNormalizeTextPayload } from '../../packages/shared/text';

export interface TextAnalysisOutput {
  readonly normalizedText: string;
  readonly wordCount: number;
  readonly characterCount: number;
}

/**
 * Lambda handler that normalizes input text and returns deterministic word and character counts.
 */
export async function handler(event: unknown): Promise<TextAnalysisOutput> {
  const normalizedText = validateAndNormalizeTextPayload(event);
  const wordCount = normalizedText.split(' ').length;

  return {
    normalizedText,
    wordCount,
    characterCount: normalizedText.length,
  };
}
