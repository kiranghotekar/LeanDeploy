import * as fs from 'node:fs';
import * as path from 'node:path';
import { packageRepositorySourceZip, sha256Buffer } from '../pipeline/packager';
import type { BuildManifest, BuildMode } from '../types';
import { ReleaseManager } from './release-manager';
import { loadDeploymentState } from './state-store';
import type {
  CodeBuildBuildResult,
  CodeBuildClientAdapter,
  LambdaClientAdapter,
  ReleaseExecutionResult,
  S3StateStoreAdapter,
} from './types';

export interface CloudPipelineWorkflowOptions {
  readonly repoRoot: string;
  readonly environment?: string;
  readonly mode: BuildMode;
  readonly projectName?: string;
  readonly sourceObjectKey?: string;
  readonly baseCommitOverride?: string | null;
  readonly allowDirty?: boolean;
  readonly applyRelease?: boolean;
  readonly pollIntervalMs?: number;
  readonly codebuild: CodeBuildClientAdapter;
  readonly store: S3StateStoreAdapter;
  readonly lambda: LambdaClientAdapter;
}

export interface CloudPipelineWorkflowResult {
  readonly buildId: string;
  readonly buildStatus: CodeBuildBuildResult['buildStatus'];
  readonly codeBuildDurationMs: number;
  readonly sourceZipSha256: string;
  readonly targetCommit: string;
  readonly baseCommit: string | null;
  readonly manifest: BuildManifest;
  readonly downloadedDir: string;
  readonly releaseApplied: boolean;
  readonly releaseResult?: ReleaseExecutionResult;
}

/**
 * End-to-end cloud build-to-release orchestrator:
 * 1. Reads persisted S3 deployment baseline (or explicit --base)
 * 2. Packages clean-Git verified source + `.leandeploy/source-metadata.json`
 * 3. Uploads source archive to S3 and triggers AWS CodeBuild
 * 4. Polls build completion and downloads verified ZIPs + build manifest from S3
 * 5. Invokes ReleaseManager ONLY when `applyRelease === true` (human approval flag)
 */
export async function runCloudPipelineWorkflow(
  options: CloudPipelineWorkflowOptions,
): Promise<CloudPipelineWorkflowResult> {
  const environment = options.environment ?? 'dev';
  const projectName = options.projectName ?? 'leandeploy-ci-pipeline';
  const sourceObjectKey = options.sourceObjectKey ?? 'tmp/source/leandeploy-source.zip';
  const pollIntervalMs = options.pollIntervalMs ?? 5_000;

  if (!options.store.putArtifactBuffer || !options.store.downloadArtifactBuffer) {
    throw new Error('S3StateStoreAdapter must implement putArtifactBuffer and downloadArtifactBuffer.');
  }

  const currentState = await loadDeploymentState(options.store, environment);
  const effectiveBaseCommit =
    options.baseCommitOverride !== undefined
      ? options.baseCommitOverride
      : currentState.lastSuccessfulCommit;

  const sourceZipPath = path.join(
    options.repoRoot,
    'build-artifacts',
    'source',
    'leandeploy-source.zip',
  );
  const packagedSource = await packageRepositorySourceZip({
    repoRoot: options.repoRoot,
    outputZipPath: sourceZipPath,
    baseCommit: effectiveBaseCommit,
    allowDirty: options.allowDirty,
  });

  const sourceZipBuffer = fs.readFileSync(sourceZipPath);
  await options.store.putArtifactBuffer(sourceObjectKey, sourceZipBuffer);

  const { buildId } = await options.codebuild.startBuild({
    projectName,
    mode: options.mode,
    sourceZipSha256: packagedSource.zipSha256,
  });

  let buildResult = await options.codebuild.getBuild(buildId);
  while (buildResult.buildStatus === 'IN_PROGRESS') {
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    buildResult = await options.codebuild.getBuild(buildId);
  }

  if (buildResult.buildStatus !== 'SUCCEEDED') {
    throw new Error(
      `CodeBuild build "${buildId}" ended with status ${buildResult.buildStatus} (logs: ${buildResult.logsDeepLink ?? 'unavailable'}).`,
    );
  }

  const artifactPrefix = (
    buildResult.artifactKeyPrefix ??
    `releases/codebuild/${buildId.split(':').pop() ?? buildId}`
  ).replace(/\/+$/, '');
  const manifestS3Key = `${artifactPrefix}/build-artifacts/${options.mode}/manifest.json`;
  const manifestBuf = await options.store.downloadArtifactBuffer(manifestS3Key);
  if (!manifestBuf) {
    throw new Error(`CodeBuild manifest not found in S3 at "${manifestS3Key}".`);
  }

  const manifest = JSON.parse(manifestBuf.toString('utf8')) as BuildManifest;
  const safeBuildDirName = (buildId.split(':').pop() ?? buildId).replace(/[^A-Za-z0-9._-]/g, '_');
  const downloadedDir = path.join(
    options.repoRoot,
    'build-artifacts',
    'cloud',
    safeBuildDirName,
    options.mode,
  );
  fs.mkdirSync(downloadedDir, { recursive: true });

  const rewrittenServices = [];
  for (const svc of manifest.services) {
    if (svc.status !== 'built' && svc.status !== 'reused') {
      rewrittenServices.push(svc);
      continue;
    }
    const zipS3Key = `${artifactPrefix}/build-artifacts/${options.mode}/${svc.service}.zip`;
    const zipBuf = await options.store.downloadArtifactBuffer(zipS3Key);
    if (!zipBuf) {
      throw new Error(`CodeBuild service artifact not found in S3 at "${zipS3Key}".`);
    }
    const actualSha = sha256Buffer(zipBuf);
    if (svc.zipSha256 && actualSha !== svc.zipSha256) {
      throw new Error(
        `Downloaded S3 artifact SHA-256 mismatch for "${svc.service}": expected ${svc.zipSha256}, actual ${actualSha}.`,
      );
    }
    const localZipPath = path.join(downloadedDir, `${svc.service}.zip`);
    fs.writeFileSync(localZipPath, zipBuf);
    rewrittenServices.push({
      ...svc,
      zipPath: localZipPath,
    });
  }

  const localManifest: BuildManifest = {
    ...manifest,
    services: rewrittenServices,
  };
  fs.writeFileSync(
    path.join(downloadedDir, 'manifest.json'),
    JSON.stringify(localManifest, null, 2),
  );

  let releaseResult: ReleaseExecutionResult | undefined;
  if (options.applyRelease === true) {
    const manager = new ReleaseManager(options.lambda, options.store);
    releaseResult = await manager.executeRelease({
      environment,
      manifest: localManifest,
      repoRoot: options.repoRoot,
      uploadArtifactsToS3: true,
      allowSimulatedProvenance: false,
    });
  }

  return {
    buildId,
    buildStatus: buildResult.buildStatus,
    codeBuildDurationMs: buildResult.durationMs,
    sourceZipSha256: packagedSource.zipSha256,
    targetCommit: packagedSource.metadata.targetCommit,
    baseCommit: packagedSource.metadata.baseCommit,
    manifest: localManifest,
    downloadedDir,
    releaseApplied: options.applyRelease === true,
    ...(releaseResult ? { releaseResult } : {}),
  };
}
