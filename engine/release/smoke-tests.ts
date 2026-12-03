import type { ServiceName } from '../types';
import { SERVICE_FUNCTION_NAMES } from '../dependency/graph';
import type { LambdaClientAdapter } from './types';

export interface SmokeTestDefinition {
  readonly service: ServiceName;
  readonly payload: unknown;
  readonly validate: (response: unknown) => void;
}

export const SERVICE_SMOKE_TESTS: Readonly<Record<ServiceName, SmokeTestDefinition>> = {
  'image-service': {
    service: 'image-service',
    payload: { pixels: [0, 128, 255] },
    validate(response: unknown): void {
      const obj = response as Record<string, unknown> | null;
      if (
        !obj ||
        obj.pixelCount !== 3 ||
        !Array.isArray(obj.invertedPixels) ||
        obj.invertedPixels[0] !== 255 ||
        obj.invertedPixels[1] !== 127 ||
        obj.invertedPixels[2] !== 0
      ) {
        throw new Error(
          `image-service smoke validation failed; unexpected response: ${JSON.stringify(response)}`,
        );
      }
    },
  },
  'text-service': {
    service: 'text-service',
    payload: { text: '  Lean   Deploy  ' },
    validate(response: unknown): void {
      const obj = response as Record<string, unknown> | null;
      if (
        !obj ||
        obj.normalizedText !== 'Lean Deploy' ||
        obj.wordCount !== 2 ||
        obj.characterCount !== 11
      ) {
        throw new Error(
          `text-service smoke validation failed; unexpected response: ${JSON.stringify(response)}`,
        );
      }
    },
  },
  'utility-service': {
    service: 'utility-service',
    payload: { text: '  hello   world  ' },
    validate(response: unknown): void {
      const obj = response as Record<string, unknown> | null;
      const expectedHash =
        'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9';
      if (
        !obj ||
        obj.normalizedText !== 'hello world' ||
        obj.algorithm !== 'sha256' ||
        obj.hash !== expectedHash
      ) {
        throw new Error(
          `utility-service smoke validation failed; unexpected response: ${JSON.stringify(response)}`,
        );
      }
    },
  },
};

/**
 * Invokes a specific Lambda qualifier (numeric version or alias) and validates
 * HTTP 200, absence of FunctionError, and exact deterministic response payload.
 */
export async function runServiceSmokeTest(
  lambda: LambdaClientAdapter,
  service: ServiceName,
  qualifier: string,
  functionName: string = SERVICE_FUNCTION_NAMES[service],
): Promise<void> {
  const testDef = SERVICE_SMOKE_TESTS[service];
  const result = await lambda.invoke(functionName, qualifier, testDef.payload);

  if (result.statusCode < 200 || result.statusCode >= 300) {
    throw new Error(
      `Smoke test for ${functionName}:${qualifier} returned HTTP status ${result.statusCode}.`,
    );
  }

  if (result.functionError) {
    throw new Error(
      `Smoke test for ${functionName}:${qualifier} failed with Lambda FunctionError "${result.functionError}": ${JSON.stringify(result.payloadJson)}`,
    );
  }

  testDef.validate(result.payloadJson);
}
