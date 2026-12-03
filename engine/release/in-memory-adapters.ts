import { createHash } from 'node:crypto';
import type { ServiceName } from '../types';
import { SERVICE_FUNCTION_NAMES } from '../dependency/graph';
import { handler as imageHandler } from '../../services/image-service/handler';
import { handler as textHandler } from '../../services/text-service/handler';
import { handler as utilityHandler } from '../../services/utility-service/handler';
import type {
  LambdaAliasInfo,
  LambdaClientAdapter,
  LambdaInvokeResult,
  LambdaVersionInfo,
  S3StateStoreAdapter,
} from './types';

interface InMemoryFunctionState {
  latestZip: Buffer | null;
  latestCodeSha256: string;
  nextVersionNumber: number;
  versions: Map<string, { readonly codeSha256: string; readonly description: string; readonly failSmoke?: boolean }>;
  aliases: Map<string, LambdaAliasInfo>;
}

/**
 * Deterministic in-memory Lambda control-plane adapter for testing release promotions,
 * candidate failures, partial alias promotions, and compensating rollbacks without AWS charges.
 */
export class InMemoryLambdaAdapter implements LambdaClientAdapter {
  private readonly functions = new Map<string, InMemoryFunctionState>();
  public readonly failCandidateSmokeFor = new Set<string>();
  public readonly failAliasUpdateFor = new Set<string>();
  public readonly failLiveVerifyFor = new Set<string>();
  public readonly operationsLog: string[] = [];

  constructor(initialServices: readonly ServiceName[] = ['image-service', 'text-service', 'utility-service']) {
    for (const service of initialServices) {
      const fnName = SERVICE_FUNCTION_NAMES[service];
      this.functions.set(fnName, {
        latestZip: null,
        latestCodeSha256: createHash('sha256').update(`bootstrap-${fnName}`).digest('base64'),
        nextVersionNumber: 1,
        versions: new Map(),
        aliases: new Map(),
      });
    }
  }

  public async getAlias(functionName: string, aliasName: string): Promise<LambdaAliasInfo | null> {
    const fn = this.requireFunction(functionName);
    return fn.aliases.get(aliasName) ?? null;
  }

  public async createAlias(
    functionName: string,
    aliasName: string,
    functionVersion: string,
    description?: string,
  ): Promise<LambdaAliasInfo> {
    const fn = this.requireFunction(functionName);
    if (fn.aliases.has(aliasName)) {
      throw new Error(`Alias ${aliasName} already exists on ${functionName}`);
    }
    const info: LambdaAliasInfo = { aliasName, functionVersion, description };
    fn.aliases.set(aliasName, info);
    this.operationsLog.push(`createAlias:${functionName}:${aliasName}->v${functionVersion}`);
    return info;
  }

  public async updateAlias(
    functionName: string,
    aliasName: string,
    functionVersion: string,
    description?: string,
  ): Promise<LambdaAliasInfo> {
    const fn = this.requireFunction(functionName);
    if (this.failAliasUpdateFor.has(`${functionName}:${functionVersion}`)) {
      throw new Error(`Simulated alias promotion failure for ${functionName} -> v${functionVersion}`);
    }
    const info: LambdaAliasInfo = { aliasName, functionVersion, description };
    fn.aliases.set(aliasName, info);
    this.operationsLog.push(`updateAlias:${functionName}:${aliasName}->v${functionVersion}`);
    return info;
  }

  public async updateFunctionCode(
    functionName: string,
    zipBuffer: Buffer,
  ): Promise<{ readonly codeSha256: string }> {
    const fn = this.requireFunction(functionName);
    const codeSha256 = createHash('sha256').update(zipBuffer).digest('base64');
    fn.latestZip = zipBuffer;
    fn.latestCodeSha256 = codeSha256;
    this.operationsLog.push(`updateCode:${functionName}`);
    return { codeSha256 };
  }

  public async waitUntilFunctionUpdated(_functionName: string): Promise<void> {
    // Synchronous readiness in memory.
  }

  public async publishVersion(
    functionName: string,
    description: string,
    expectedCodeSha256?: string,
  ): Promise<LambdaVersionInfo> {
    const fn = this.requireFunction(functionName);
    if (expectedCodeSha256 && fn.latestCodeSha256 !== expectedCodeSha256) {
      throw new Error(
        `CodeSha256 mismatch publishing ${functionName}: expected ${expectedCodeSha256}, actual ${fn.latestCodeSha256}`,
      );
    }
    const version = String(fn.nextVersionNumber);
    fn.nextVersionNumber += 1;
    fn.versions.set(version, {
      codeSha256: fn.latestCodeSha256,
      description,
    });
    this.operationsLog.push(`publishVersion:${functionName}:v${version}`);
    return {
      version,
      codeSha256: fn.latestCodeSha256,
      description,
    };
  }

  public async listVersions(functionName: string): Promise<readonly LambdaVersionInfo[]> {
    const fn = this.requireFunction(functionName);
    const list: LambdaVersionInfo[] = [
      { version: '$LATEST', codeSha256: fn.latestCodeSha256 },
    ];
    for (const [version, info] of fn.versions.entries()) {
      list.push({ version, codeSha256: info.codeSha256, description: info.description });
    }
    return list;
  }

  public async getLatestCodeSha256(functionName: string): Promise<string> {
    return this.requireFunction(functionName).latestCodeSha256;
  }

  public async invoke(
    functionName: string,
    qualifier: string,
    payload: unknown,
  ): Promise<LambdaInvokeResult> {
    const fn = this.requireFunction(functionName);

    let resolvedVersion = qualifier;
    const alias = fn.aliases.get(qualifier);
    if (alias) {
      resolvedVersion = alias.functionVersion;
      if (this.failLiveVerifyFor.has(`${functionName}:${resolvedVersion}`)) {
        return {
          statusCode: 200,
          functionError: 'Unhandled',
          payloadJson: {
            errorType: 'SimulatedPostPromotionFailure',
            errorMessage: `Post-promotion health check failed on ${functionName}:${qualifier} (v${resolvedVersion})`,
          },
        };
      }
    }

    if (
      resolvedVersion !== '$LATEST' &&
      this.failCandidateSmokeFor.has(`${functionName}:${resolvedVersion}`)
    ) {
      return {
        statusCode: 200,
        functionError: 'Unhandled',
        payloadJson: {
          errorType: 'SimulatedSmokeFailure',
          errorMessage: `Candidate smoke check failed for ${functionName}:v${resolvedVersion}`,
        },
      };
    }

    try {
      const output = await this.dispatchLocalHandler(functionName, payload);
      return { statusCode: 200, payloadJson: output };
    } catch (error) {
      return {
        statusCode: 200,
        functionError: 'Unhandled',
        payloadJson: { errorMessage: (error as Error).message },
      };
    }
  }

  private async dispatchLocalHandler(functionName: string, payload: unknown): Promise<unknown> {
    if (functionName === SERVICE_FUNCTION_NAMES['image-service']) {
      return imageHandler(payload);
    }
    if (functionName === SERVICE_FUNCTION_NAMES['text-service']) {
      return textHandler(payload);
    }
    if (functionName === SERVICE_FUNCTION_NAMES['utility-service']) {
      return utilityHandler(payload);
    }
    throw new Error(`Unknown function ${functionName}`);
  }

  private requireFunction(functionName: string): InMemoryFunctionState {
    const fn = this.functions.get(functionName);
    if (!fn) {
      throw new Error(`Function "${functionName}" does not exist.`);
    }
    return fn;
  }
}

/**
 * In-memory atomic S3 state store adapter supporting conditional PutObject (`IfNoneMatch: "*"`).
 */
export class InMemoryStateStoreAdapter implements S3StateStoreAdapter {
  private readonly objects = new Map<string, string>();
  public readonly binaryArtifacts = new Map<string, Buffer>();

  public async getJson<T>(key: string): Promise<T | null> {
    const raw = this.objects.get(key);
    return raw === undefined ? null : (JSON.parse(raw) as T);
  }

  public async putJson(key: string, value: unknown): Promise<void> {
    this.objects.set(key, JSON.stringify(value, null, 2));
  }

  public async putJsonIfAbsent(key: string, value: unknown): Promise<boolean> {
    if (this.objects.has(key)) {
      return false;
    }
    this.objects.set(key, JSON.stringify(value, null, 2));
    return true;
  }

  public async deleteObject(key: string): Promise<void> {
    this.objects.delete(key);
  }

  public async putArtifactBuffer(key: string, data: Buffer): Promise<void> {
    this.binaryArtifacts.set(key, Buffer.from(data));
  }

  public async downloadArtifactBuffer(key: string): Promise<Buffer | null> {
    const buf = this.binaryArtifacts.get(key);
    return buf ? Buffer.from(buf) : null;
  }
}
