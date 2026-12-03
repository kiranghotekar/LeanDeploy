export const SERVICE_NAMES = ['image-service', 'text-service', 'utility-service'] as const;

export type ServiceName = (typeof SERVICE_NAMES)[number];

export type NodeKind = 'service' | 'package';

export interface WorkspaceNode {
  readonly id: string;
  readonly kind: NodeKind;
  readonly pathPrefix: string;
  readonly entryFile?: string;
  readonly serviceName?: ServiceName;
  readonly dependsOn: readonly string[];
}

export type BaselineStatus = 'valid' | 'missing' | 'invalid' | 'divergent';

export interface SourceMetadata {
  readonly schemaVersion: '1.0';
  readonly generatedAt: string;
  readonly targetCommit: string;
  readonly baseCommit: string | null;
  readonly baselineStatus: BaselineStatus;
  readonly changedFiles: readonly string[];
  readonly fallbackToFullBuild: boolean;
  readonly fallbackReason: string | null;
  readonly sourceArchiveSha256: string;
  readonly fileCount: number;
  readonly gitCleanVerified: boolean;
}

export type BuildProvenanceSourceType =
  | 'git-local'
  | 'trusted-source-metadata'
  | 'simulated-override';

export interface BuildProvenance {
  readonly sourceType: BuildProvenanceSourceType;
  readonly targetCommit: string;
  readonly baseCommit: string | null;
  readonly sourceArchiveSha256?: string;
  readonly gitCleanVerified: boolean;
}

export interface GitDiffAnalysis {
  readonly status: BaselineStatus;
  readonly baseCommit: string | null;
  readonly targetCommit: string;
  readonly changedFiles: readonly string[];
  readonly fallbackReason: string | null;
}

export interface ServicePlanDecision {
  readonly service: ServiceName;
  readonly selected: boolean;
  readonly reasons: readonly string[];
  readonly impactChains: readonly string[][];
}

export interface DeploymentPlan {
  readonly schemaVersion: '1.0';
  readonly generatedAt: string;
  readonly targetCommit: string;
  readonly baseCommit: string | null;
  readonly baselineStatus: BaselineStatus;
  readonly fallbackToFullBuild: boolean;
  readonly fallbackReason: string | null;
  readonly changedFiles: readonly string[];
  readonly affectedNodes: readonly string[];
  readonly selectedServices: readonly ServicePlanDecision[];
  readonly skippedServices: readonly ServicePlanDecision[];
  readonly summary: {
    readonly selectedCount: number;
    readonly skippedCount: number;
    readonly selectedServiceNames: readonly ServiceName[];
    readonly skippedServiceNames: readonly ServiceName[];
  };
}

export type BuildMode = 'baseline' | 'intelligent' | 'path-based';

export interface ServiceBuildResult {
  readonly service: ServiceName;
  readonly functionName: string;
  readonly status: 'built' | 'reused' | 'skipped';
  readonly skipReason?: string;
  readonly bundlePath?: string;
  readonly zipPath?: string;
  readonly bundleSha256?: string;
  readonly zipSha256?: string;
  readonly sourceFingerprint?: string;
  readonly bundleSizeBytes: number;
  readonly zipSizeBytes: number;
  readonly durationMs: number;
}

export interface CostModelConfig {
  readonly codebuildComputeType: string;
  readonly codebuildUsdPerMinute: number;
  readonly s3PutUsdPerRequest: number;
  readonly lambdaUpdateUsdPerRequest: number;
  readonly sharedSetupSeconds: number;
  readonly perServiceBuildSeconds: number;
  readonly perServiceReuseSeconds: number;
}

export interface ActualBuildMeasurements {
  readonly totalDurationMs: number;
  readonly planDurationMs: number;
  readonly checkDurationMs: number;
  readonly bundleDurationMs: number;
  readonly servicesBuiltCount: number;
  readonly servicesReusedCount: number;
  readonly servicesSkippedCount: number;
  readonly totalBundleBytes: number;
  readonly totalZipBytes: number;
}

export interface EstimatedAwsCosts {
  readonly disclaimer: 'Estimated AWS charges calculated from CostModelConfig; not billed invoice data.';
  readonly assumedCodeBuildBillableMinutes: number;
  readonly estimatedCodeBuildUsd: number;
  readonly estimatedS3PutUsd: number;
  readonly estimatedLambdaApiUsd: number;
  readonly estimatedTotalUsd: number;
}

export interface BuildManifest {
  readonly schemaVersion: '1.0';
  readonly generatedAt: string;
  readonly gitCommit: string;
  readonly buildMode: BuildMode;
  readonly checksExecuted: boolean;
  readonly provenance: BuildProvenance;
  readonly plan?: DeploymentPlan;
  readonly services: readonly ServiceBuildResult[];
  readonly actualMeasurements: ActualBuildMeasurements;
  readonly estimatedAwsCosts: EstimatedAwsCosts;
}

export interface PipelineComparison {
  readonly baselineMode: BuildMode;
  readonly intelligentMode: BuildMode;
  readonly servicesBuiltBaseline: number;
  readonly servicesBuiltIntelligent: number;
  readonly servicesSkippedIntelligent: number;
  readonly durationSavedMs: number;
  readonly zipBytesSaved: number;
  readonly estimatedCostSavedUsd: number;
  readonly estimatedCostReductionPercent: number;
}
