import type { BuildManifest, ServiceName } from '../types';

export interface LambdaAliasInfo {
  readonly aliasName: string;
  readonly functionVersion: string;
  readonly description?: string;
}

export interface LambdaVersionInfo {
  readonly version: string;
  readonly codeSha256: string;
  readonly description?: string;
}

export interface LambdaInvokeResult {
  readonly statusCode: number;
  readonly functionError?: string;
  readonly payloadJson: unknown;
}

export interface LambdaClientAdapter {
  getAlias(functionName: string, aliasName: string): Promise<LambdaAliasInfo | null>;
  createAlias(
    functionName: string,
    aliasName: string,
    functionVersion: string,
    description?: string,
  ): Promise<LambdaAliasInfo>;
  updateAlias(
    functionName: string,
    aliasName: string,
    functionVersion: string,
    description?: string,
  ): Promise<LambdaAliasInfo>;
  updateFunctionCode(functionName: string, zipBuffer: Buffer): Promise<{ readonly codeSha256: string }>;
  waitUntilFunctionUpdated(functionName: string): Promise<void>;
  publishVersion(
    functionName: string,
    description: string,
    expectedCodeSha256?: string,
  ): Promise<LambdaVersionInfo>;
  listVersions(functionName: string): Promise<readonly LambdaVersionInfo[]>;
  getLatestCodeSha256(functionName: string): Promise<string>;
  invoke(functionName: string, qualifier: string, payload: unknown): Promise<LambdaInvokeResult>;
}

export interface ServiceReleaseRecord {
  readonly service: ServiceName;
  readonly functionName: string;
  readonly liveVersion: string;
  readonly previousVersion: string | null;
  readonly artifactZipSha256: string;
  readonly updatedAt: string;
}

export interface DeploymentState {
  readonly schemaVersion: '1.0';
  readonly environment: string;
  readonly lastSuccessfulCommit: string | null;
  readonly lastReleaseId: string | null;
  readonly updatedAt: string;
  readonly services: Readonly<Partial<Record<ServiceName, ServiceReleaseRecord>>>;
}

export type RecoveryJournalStatus =
  | 'STARTED'
  | 'CANDIDATES_PUBLISHED'
  | 'CANDIDATES_SMOKE_TESTED'
  | 'PROMOTING'
  | 'POST_PROMOTION_VERIFIED'
  | 'COMMITTED'
  | 'ABORTED_PRE_PROMOTION'
  | 'ROLLING_BACK'
  | 'ROLLED_BACK'
  | 'RECOVERY_FAILED';

export interface JournalServicePlanEntry {
  readonly service: ServiceName;
  readonly functionName: string;
  readonly previousLiveVersion: string | null;
  readonly candidateVersion?: string;
  readonly artifactZipSha256?: string;
  readonly promoted: boolean;
  readonly rolledBack: boolean;
}

export interface RecoveryJournal {
  readonly schemaVersion: '1.0';
  readonly releaseId: string;
  readonly environment: string;
  readonly baseCommit: string | null;
  readonly targetCommit: string;
  readonly aliasName: string;
  readonly status: RecoveryJournalStatus;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly failureReason?: string;
  readonly entries: JournalServicePlanEntry[];
}

export interface DeploymentLock {
  readonly releaseId: string;
  readonly acquiredAt: string;
  readonly expiresAt: string;
  readonly holder: string;
}

export interface S3StateStoreAdapter {
  getJson<T>(key: string): Promise<T | null>;
  putJson(key: string, value: unknown): Promise<void>;
  putJsonIfAbsent(key: string, value: unknown): Promise<boolean>;
  deleteObject(key: string): Promise<void>;
  putArtifactBuffer?(key: string, data: Buffer): Promise<void>;
}

export interface ReleaseExecutionOptions {
  readonly releaseId?: string;
  readonly environment?: string;
  readonly aliasName?: string;
  readonly manifest: BuildManifest;
  readonly repoRoot: string;
  readonly uploadArtifactsToS3?: boolean;
  readonly expectedBaseCommit?: string | null;
  readonly postPromotionHook?: (
    promotedServices: readonly ServiceName[],
  ) => Promise<void>;
}

export interface ReleaseExecutionResult {
  readonly releaseId: string;
  readonly status: 'COMMITTED' | 'ABORTED_PRE_PROMOTION' | 'ROLLED_BACK' | 'NO_OP';
  readonly durationMs: number;
  readonly promotedServices: readonly ServiceName[];
  readonly rolledBackServices: readonly ServiceName[];
  readonly failureReason?: string;
  readonly state: DeploymentState;
  readonly journal?: RecoveryJournal;
}
