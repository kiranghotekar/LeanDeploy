import {
  BatchGetBuildsCommand,
  CodeBuildClient,
  StartBuildCommand,
} from '@aws-sdk/client-codebuild';
import {
  CreateAliasCommand,
  GetAliasCommand,
  GetFunctionConfigurationCommand,
  InvokeCommand,
  LambdaClient,
  ListVersionsByFunctionCommand,
  PublishVersionCommand,
  UpdateAliasCommand,
  UpdateFunctionCodeCommand,
  waitUntilFunctionUpdatedV2,
} from '@aws-sdk/client-lambda';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { fromIni } from '@aws-sdk/credential-providers';
import type {
  CodeBuildBuildResult,
  CodeBuildClientAdapter,
  CodeBuildStartOptions,
  LambdaAliasInfo,
  LambdaClientAdapter,
  LambdaInvokeResult,
  LambdaVersionInfo,
  S3StateStoreAdapter,
} from './types';

export interface AwsClientConfig {
  readonly region?: string;
  readonly profile?: string;
}

function createCredentialsProvider(profile?: string) {
  return profile ? fromIni({ profile }) : undefined;
}

function isAwsErrorName(error: unknown, expectedNames: readonly string[]): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const err = error as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
  return (
    (typeof err.name === 'string' && expectedNames.includes(err.name)) ||
    (typeof err.Code === 'string' && expectedNames.includes(err.Code))
  );
}

/**
 * AWS SDK v3 implementation of Lambda release operations for LeanDeploy.
 */
export class AwsLambdaAdapter implements LambdaClientAdapter {
  private readonly client: LambdaClient;

  constructor(config: AwsClientConfig = {}) {
    const region = config.region ?? process.env.AWS_REGION ?? 'ap-south-1';
    const profile = config.profile ?? process.env.AWS_PROFILE ?? 'leandeploy';
    this.client = new LambdaClient({
      region,
      credentials: createCredentialsProvider(profile),
    });
  }

  public async getAlias(
    functionName: string,
    aliasName: string,
  ): Promise<LambdaAliasInfo | null> {
    try {
      const response = await this.client.send(
        new GetAliasCommand({
          FunctionName: functionName,
          Name: aliasName,
        }),
      );
      if (!response.Name || !response.FunctionVersion) {
        return null;
      }
      return {
        aliasName: response.Name,
        functionVersion: response.FunctionVersion,
        ...(response.Description ? { description: response.Description } : {}),
      };
    } catch (error) {
      if (isAwsErrorName(error, ['ResourceNotFoundException'])) {
        return null;
      }
      throw error;
    }
  }

  public async createAlias(
    functionName: string,
    aliasName: string,
    functionVersion: string,
    description?: string,
  ): Promise<LambdaAliasInfo> {
    const response = await this.client.send(
      new CreateAliasCommand({
        FunctionName: functionName,
        Name: aliasName,
        FunctionVersion: functionVersion,
        Description: description,
      }),
    );
    return {
      aliasName: response.Name ?? aliasName,
      functionVersion: response.FunctionVersion ?? functionVersion,
      ...(response.Description ? { description: response.Description } : {}),
    };
  }

  public async updateAlias(
    functionName: string,
    aliasName: string,
    functionVersion: string,
    description?: string,
  ): Promise<LambdaAliasInfo> {
    const response = await this.client.send(
      new UpdateAliasCommand({
        FunctionName: functionName,
        Name: aliasName,
        FunctionVersion: functionVersion,
        Description: description,
      }),
    );
    return {
      aliasName: response.Name ?? aliasName,
      functionVersion: response.FunctionVersion ?? functionVersion,
      ...(response.Description ? { description: response.Description } : {}),
    };
  }

  public async updateFunctionCode(
    functionName: string,
    zipBuffer: Buffer,
  ): Promise<{ readonly codeSha256: string }> {
    const response = await this.client.send(
      new UpdateFunctionCodeCommand({
        FunctionName: functionName,
        ZipFile: zipBuffer,
      }),
    );
    if (!response.CodeSha256) {
      throw new Error(`UpdateFunctionCode for ${functionName} did not return CodeSha256.`);
    }
    return { codeSha256: response.CodeSha256 };
  }

  public async waitUntilFunctionUpdated(functionName: string): Promise<void> {
    await waitUntilFunctionUpdatedV2(
      { client: this.client, maxWaitTime: 60 },
      { FunctionName: functionName },
    );
  }

  public async publishVersion(
    functionName: string,
    description: string,
    expectedCodeSha256?: string,
  ): Promise<LambdaVersionInfo> {
    const response = await this.client.send(
      new PublishVersionCommand({
        FunctionName: functionName,
        Description: description,
        CodeSha256: expectedCodeSha256,
      }),
    );
    if (!response.Version || !response.CodeSha256) {
      throw new Error(`PublishVersion for ${functionName} returned incomplete metadata.`);
    }
    return {
      version: response.Version,
      codeSha256: response.CodeSha256,
      ...(response.Description ? { description: response.Description } : {}),
    };
  }

  public async listVersions(functionName: string): Promise<readonly LambdaVersionInfo[]> {
    const response = await this.client.send(
      new ListVersionsByFunctionCommand({
        FunctionName: functionName,
      }),
    );
    return (response.Versions ?? [])
      .filter((v) => v.Version && v.CodeSha256)
      .map((v) => ({
        version: v.Version!,
        codeSha256: v.CodeSha256!,
        ...(v.Description ? { description: v.Description } : {}),
      }));
  }

  public async getLatestCodeSha256(functionName: string): Promise<string> {
    const response = await this.client.send(
      new GetFunctionConfigurationCommand({
        FunctionName: functionName,
        Qualifier: '$LATEST',
      }),
    );
    if (!response.CodeSha256) {
      throw new Error(`Unable to read CodeSha256 for ${functionName}:$LATEST`);
    }
    return response.CodeSha256;
  }

  public async invoke(
    functionName: string,
    qualifier: string,
    payload: unknown,
  ): Promise<LambdaInvokeResult> {
    const response = await this.client.send(
      new InvokeCommand({
        FunctionName: functionName,
        Qualifier: qualifier,
        Payload: Buffer.from(JSON.stringify(payload), 'utf8'),
      }),
    );
    const raw = response.Payload
      ? Buffer.from(response.Payload).toString('utf8')
      : 'null';
    let payloadJson: unknown = null;
    try {
      payloadJson = JSON.parse(raw);
    } catch {
      payloadJson = raw;
    }
    return {
      statusCode: response.StatusCode ?? 500,
      ...(response.FunctionError ? { functionError: response.FunctionError } : {}),
      payloadJson,
    };
  }
}

/**
 * AWS SDK v3 S3 state, artifact, and lock adapter using conditional PutObject (`IfNoneMatch: "*"`)
 * for serialized deployment locks and persistent deployment-state/recovery-journal JSON.
 */
export class AwsS3StateStoreAdapter implements S3StateStoreAdapter {
  private readonly client: S3Client;
  private readonly bucketName: string;

  constructor(bucketName: string, config: AwsClientConfig = {}) {
    const region = config.region ?? process.env.AWS_REGION ?? 'ap-south-1';
    const profile = config.profile ?? process.env.AWS_PROFILE ?? 'leandeploy';
    this.bucketName = bucketName;
    this.client = new S3Client({
      region,
      credentials: createCredentialsProvider(profile),
    });
  }

  public async getJson<T>(key: string): Promise<T | null> {
    try {
      const response = await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucketName,
          Key: key,
        }),
      );
      if (!response.Body) {
        return null;
      }
      const text = await response.Body.transformToString('utf8');
      return JSON.parse(text) as T;
    } catch (error) {
      if (isAwsErrorName(error, ['NoSuchKey', 'NotFound'])) {
        return null;
      }
      throw error;
    }
  }

  public async putJson(key: string, value: unknown): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucketName,
        Key: key,
        Body: JSON.stringify(value, null, 2),
        ContentType: 'application/json',
      }),
    );
  }

  public async putJsonIfAbsent(key: string, value: unknown): Promise<boolean> {
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucketName,
          Key: key,
          Body: JSON.stringify(value, null, 2),
          ContentType: 'application/json',
          IfNoneMatch: '*',
        }),
      );
      return true;
    } catch (error) {
      if (isAwsErrorName(error, ['PreconditionFailed', 'ConditionalRequestConflict'])) {
        return false;
      }
      throw error;
    }
  }

  public async deleteObject(key: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({
        Bucket: this.bucketName,
        Key: key,
      }),
    );
  }

  public async putArtifactBuffer(key: string, data: Buffer): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucketName,
        Key: key,
        Body: data,
        ContentType: 'application/zip',
      }),
    );
  }

  public async downloadArtifactBuffer(key: string): Promise<Buffer | null> {
    try {
      const response = await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucketName,
          Key: key,
        }),
      );
      if (!response.Body) {
        return null;
      }
      const bytes = await response.Body.transformToByteArray();
      return Buffer.from(bytes);
    } catch (error) {
      if (isAwsErrorName(error, ['NoSuchKey', 'NotFound'])) {
        return null;
      }
      throw error;
    }
  }
}

/**
 * AWS SDK v3 CodeBuild client wrapper for triggering builds and fetching S3 artifact locations.
 */
export class AwsCodeBuildAdapter implements CodeBuildClientAdapter {
  private readonly client: CodeBuildClient;

  constructor(config: AwsClientConfig = {}) {
    const region = config.region ?? process.env.AWS_REGION ?? 'ap-south-1';
    const profile = config.profile ?? process.env.AWS_PROFILE ?? 'leandeploy';
    this.client = new CodeBuildClient({
      region,
      credentials: createCredentialsProvider(profile),
    });
  }

  public async startBuild(options: CodeBuildStartOptions): Promise<{ readonly buildId: string }> {
    const envOverrides = [
      {
        name: 'LEANDEPLOY_MODE',
        value: options.mode,
        type: 'PLAINTEXT' as const,
      },
      ...(options.sourceZipSha256
        ? [
            {
              name: 'LEANDEPLOY_SOURCE_ZIP_SHA256',
              value: options.sourceZipSha256,
              type: 'PLAINTEXT' as const,
            },
          ]
        : []),
    ];

    const response = await this.client.send(
      new StartBuildCommand({
        projectName: options.projectName,
        environmentVariablesOverride: envOverrides,
      }),
    );
    if (!response.build?.id) {
      throw new Error(`CodeBuild StartBuild on "${options.projectName}" did not return a build ID.`);
    }
    return { buildId: response.build.id };
  }

  public async getBuild(buildId: string): Promise<CodeBuildBuildResult> {
    const response = await this.client.send(
      new BatchGetBuildsCommand({
        ids: [buildId],
      }),
    );
    const build = response.builds?.[0];
    if (!build) {
      throw new Error(`CodeBuild build "${buildId}" not found.`);
    }

    const startTime = build.startTime?.getTime();
    const endTime = build.endTime?.getTime() ?? Date.now();
    const durationMs = startTime ? Math.max(0, endTime - startTime) : 0;

    let artifactBucketName: string | undefined;
    let artifactKeyPrefix: string | undefined;
    const s3Location = build.artifacts?.location;
    if (s3Location?.startsWith('arn:aws:s3:::')) {
      const remainder = s3Location.slice('arn:aws:s3:::'.length);
      const slashIndex = remainder.indexOf('/');
      if (slashIndex > 0) {
        artifactBucketName = remainder.slice(0, slashIndex);
        artifactKeyPrefix = remainder.slice(slashIndex + 1).replace(/\/+$/, '');
      } else {
        artifactBucketName = remainder;
      }
    }

    const status = (build.buildStatus ?? 'IN_PROGRESS') as CodeBuildBuildResult['buildStatus'];

    return {
      buildId,
      buildStatus: status,
      durationMs,
      ...(artifactBucketName ? { artifactBucketName } : {}),
      ...(artifactKeyPrefix ? { artifactKeyPrefix } : {}),
      ...(build.logs?.deepLink ? { logsDeepLink: build.logs.deepLink } : {}),
    };
  }
}
