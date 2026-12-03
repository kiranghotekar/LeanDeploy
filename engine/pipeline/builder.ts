import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { getHeadCommitSha, isValidFullCommitSha } from '../dependency/git-diff';
import {
  DependencyGraph,
  normalizePosixPath,
  SERVICE_FUNCTION_NAMES,
} from '../dependency/graph';
import {
  createDeploymentPlan,
  loadSourceMetadataIfPresent,
} from '../dependency/planner';
import {
  type BuildManifest,
  type BuildMode,
  type BuildProvenance,
  type CostModelConfig,
  type DeploymentPlan,
  type PipelineComparison,
  SERVICE_NAMES,
  type ServiceBuildResult,
  type ServiceName,
  type SourceMetadata,
} from '../types';
import { DEFAULT_COST_MODEL, estimateBuildCost } from './cost-model';
import {
  bundleAndPackageService,
  computeServiceSourceFingerprint,
  sha256Buffer,
  verifySourceMetadataTreeHash,
} from './packager';

export interface RunBuildPipelineOptions {
  readonly repoRoot: string;
  readonly mode: BuildMode;
  readonly outputDir?: string;
  readonly cacheDir?: string;
  readonly reuseCache?: boolean;
  readonly runChecks?: boolean;
  readonly baseCommit?: string | null;
  readonly targetCommit?: string;
  readonly changedFilesOverride?: readonly string[];
  readonly sourceMetadata?: SourceMetadata;
  readonly sourceMetadataPath?: string;
  readonly graph?: DependencyGraph;
  readonly costModel?: CostModelConfig;
  readonly checkRunner?: (repoRoot: string) => void;
}

interface CachedArtifactMetadata {
  readonly service: ServiceName;
  readonly sourceFingerprint: string;
  readonly bundleSha256: string;
  readonly zipSha256: string;
  readonly bundleSizeBytes: number;
  readonly zipSizeBytes: number;
}

export function defaultQualityCheckRunner(repoRoot: string): void {
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  execFileSync(npmCmd, ['run', 'typecheck'], {
    cwd: repoRoot,
    stdio: 'pipe',
    shell: process.platform === 'win32',
  });
  execFileSync(npmCmd, ['test'], {
    cwd: repoRoot,
    stdio: 'pipe',
    shell: process.platform === 'win32',
  });
}

function selectServicesPathBased(
  changedFiles: readonly string[],
): { readonly selected: Set<ServiceName>; readonly reason: string } {
  if (changedFiles.length === 0) {
    return {
      selected: new Set(),
      reason: 'Path-based baseline: no changed files.',
    };
  }

  const selected = new Set<ServiceName>();
  let requiresAllFallback = false;

  for (const rawFile of changedFiles) {
    const file = normalizePosixPath(rawFile);
    if (file.startsWith('services/image-service/')) {
      selected.add('image-service');
    } else if (file.startsWith('services/text-service/')) {
      selected.add('text-service');
    } else if (file.startsWith('services/utility-service/')) {
      selected.add('utility-service');
    } else if (file === 'README.md' || file.startsWith('docs/') || file.endsWith('.md')) {
      // Docs-only paths ignored by simple path matcher
    } else {
      // Naive path-based CI cannot safely map shared packages (e.g. packages/shared/text.ts)
      // or global files to an exact subset, so it must rebuild all services defensively.
      requiresAllFallback = true;
    }
  }

  if (requiresAllFallback) {
    return {
      selected: new Set(SERVICE_NAMES),
      reason: 'Path-based conservative fallback across all services for non-service path change.',
    };
  }

  return {
    selected,
    reason: 'Direct path prefix match inside services/<name>/.',
  };
}

/**
 * Executes either a conventional baseline build (all services), simple path-based build,
 * or LeanDeploy dependency-aware selective build with optional artifact reuse and cost modeling.
 */
export async function runBuildPipeline(
  options: RunBuildPipelineOptions,
): Promise<BuildManifest> {
  const totalStart = performance.now();
  const graph = options.graph ?? new DependencyGraph();
  const outputDir =
    options.outputDir ?? path.join(options.repoRoot, 'build-artifacts', options.mode);
  const cacheDir =
    options.cacheDir ?? path.join(options.repoRoot, 'build-artifacts', 'cache');
  const reuseCache = options.reuseCache ?? options.mode === 'intelligent';
  const runChecks = options.runChecks ?? false;

  fs.mkdirSync(outputDir, { recursive: true });
  if (reuseCache) {
    fs.mkdirSync(cacheDir, { recursive: true });
  }

  if (
    options.changedFilesOverride !== undefined &&
    (options.sourceMetadata !== undefined || options.sourceMetadataPath !== undefined)
  ) {
    throw new Error(
      'Cannot combine changedFilesOverride with trusted sourceMetadata or sourceMetadataPath.',
    );
  }

  const hasExplicitOverrides =
    options.changedFilesOverride !== undefined ||
    options.baseCommit !== undefined ||
    options.targetCommit !== undefined;

  const resolvedSourceMetadata =
    options.sourceMetadata ??
    (options.sourceMetadataPath
      ? loadSourceMetadataIfPresent(options.repoRoot, options.sourceMetadataPath)
      : !hasExplicitOverrides && !fs.existsSync(path.join(options.repoRoot, '.git'))
        ? loadSourceMetadataIfPresent(options.repoRoot)
        : undefined);

  if (resolvedSourceMetadata) {
    if (!isValidFullCommitSha(resolvedSourceMetadata.targetCommit)) {
      throw new Error(
        `Invalid targetCommit in trusted source metadata: "${resolvedSourceMetadata.targetCommit}"`,
      );
    }
    if (!resolvedSourceMetadata.gitCleanVerified) {
      throw new Error(
        'Trusted source metadata was not generated from a clean verified Git checkout (gitCleanVerified=false).',
      );
    }
    if (!verifySourceMetadataTreeHash(options.repoRoot, resolvedSourceMetadata)) {
      throw new Error(
        `Extracted source tree does not match trusted source metadata hash (${resolvedSourceMetadata.sourceArchiveSha256}).`,
      );
    }
  }

  let planDurationMs = 0;
  let plan: DeploymentPlan | undefined;
  let selectedServices = new Set<ServiceName>(SERVICE_NAMES);
  const skipReasons = new Map<ServiceName, string>();

  if (options.mode === 'intelligent') {
    const planStart = performance.now();
    plan = createDeploymentPlan({
      repoRoot: options.repoRoot,
      baseCommit: options.baseCommit,
      targetCommit: options.targetCommit,
      changedFilesOverride: options.changedFilesOverride,
      sourceMetadata: resolvedSourceMetadata,
      graph,
    });
    planDurationMs = Number((performance.now() - planStart).toFixed(2));
    selectedServices = new Set(plan.summary.selectedServiceNames);
    for (const skipped of plan.skippedServices) {
      skipReasons.set(skipped.service, skipped.reasons.join(' '));
    }
  } else if (options.mode === 'path-based') {
    const planStart = performance.now();
    const files = options.changedFilesOverride ?? [];
    const pathDecision = selectServicesPathBased(files);
    planDurationMs = Number((performance.now() - planStart).toFixed(2));
    selectedServices = pathDecision.selected;
    for (const service of SERVICE_NAMES) {
      if (!selectedServices.has(service)) {
        skipReasons.set(
          service,
          `Path-based pipeline skipped ${service} (${pathDecision.reason})`,
        );
      }
    }
  }

  let checkDurationMs = 0;
  if (runChecks) {
    const checkStart = performance.now();
    const runner = options.checkRunner ?? defaultQualityCheckRunner;
    runner(options.repoRoot);
    checkDurationMs = Number((performance.now() - checkStart).toFixed(2));
  }

  const bundleStart = performance.now();
  const serviceResults: ServiceBuildResult[] = [];

  for (const service of SERVICE_NAMES) {
    const functionName = SERVICE_FUNCTION_NAMES[service];

    if (!selectedServices.has(service)) {
      serviceResults.push({
        service,
        functionName,
        status: 'skipped',
        skipReason: skipReasons.get(service) ?? 'Not impacted by change set.',
        bundleSizeBytes: 0,
        zipSizeBytes: 0,
        durationMs: 0,
      });
      continue;
    }

    const sourceFingerprint = computeServiceSourceFingerprint(
      options.repoRoot,
      service,
      graph,
    );
    const cachedMetaPath = path.join(cacheDir, `${service}.json`);
    const cachedZipPath = path.join(cacheDir, `${service}.zip`);

    if (
      reuseCache &&
      fs.existsSync(cachedMetaPath) &&
      fs.existsSync(cachedZipPath)
    ) {
      const reuseStart = performance.now();
      const cachedMeta = JSON.parse(
        fs.readFileSync(cachedMetaPath, 'utf8'),
      ) as CachedArtifactMetadata;
      const cachedZipBytes = fs.readFileSync(cachedZipPath);

      if (
        cachedMeta.sourceFingerprint === sourceFingerprint &&
        sha256Buffer(cachedZipBytes) === cachedMeta.zipSha256
      ) {
        const targetZipPath = path.join(outputDir, `${service}.zip`);
        fs.writeFileSync(targetZipPath, cachedZipBytes);

        serviceResults.push({
          service,
          functionName,
          status: 'reused',
          zipPath: normalizePosixPath(path.relative(options.repoRoot, targetZipPath)),
          bundleSha256: cachedMeta.bundleSha256,
          zipSha256: cachedMeta.zipSha256,
          sourceFingerprint,
          bundleSizeBytes: cachedMeta.bundleSizeBytes,
          zipSizeBytes: cachedMeta.zipSizeBytes,
          durationMs: Number((performance.now() - reuseStart).toFixed(2)),
        });
        continue;
      }
    }

    const packaged = await bundleAndPackageService({
      repoRoot: options.repoRoot,
      service,
      outDir: outputDir,
      graph,
    });

    if (reuseCache) {
      const zipBuffer = fs.readFileSync(path.join(options.repoRoot, packaged.zipPath));
      fs.writeFileSync(cachedZipPath, zipBuffer);
      const meta: CachedArtifactMetadata = {
        service,
        sourceFingerprint: packaged.sourceFingerprint,
        bundleSha256: packaged.bundleSha256,
        zipSha256: packaged.zipSha256,
        bundleSizeBytes: packaged.bundleSizeBytes,
        zipSizeBytes: packaged.zipSizeBytes,
      };
      fs.writeFileSync(cachedMetaPath, JSON.stringify(meta, null, 2));
    }

    serviceResults.push({
      service,
      functionName,
      status: 'built',
      bundlePath: packaged.bundlePath,
      zipPath: packaged.zipPath,
      bundleSha256: packaged.bundleSha256,
      zipSha256: packaged.zipSha256,
      sourceFingerprint: packaged.sourceFingerprint,
      bundleSizeBytes: packaged.bundleSizeBytes,
      zipSizeBytes: packaged.zipSizeBytes,
      durationMs: packaged.durationMs,
    });
  }

  const bundleDurationMs = Number((performance.now() - bundleStart).toFixed(2));
  const totalDurationMs = Number((performance.now() - totalStart).toFixed(2));

  const actualMeasurements = {
    totalDurationMs,
    planDurationMs,
    checkDurationMs,
    bundleDurationMs,
    servicesBuiltCount: serviceResults.filter((s) => s.status === 'built').length,
    servicesReusedCount: serviceResults.filter((s) => s.status === 'reused').length,
    servicesSkippedCount: serviceResults.filter((s) => s.status === 'skipped').length,
    totalBundleBytes: serviceResults.reduce((sum, s) => sum + s.bundleSizeBytes, 0),
    totalZipBytes: serviceResults.reduce((sum, s) => sum + s.zipSizeBytes, 0),
  };

  const estimatedAwsCosts = estimateBuildCost(
    actualMeasurements,
    options.costModel ?? DEFAULT_COST_MODEL,
  );

  const resolvedCommit =
    options.targetCommit ??
    plan?.targetCommit ??
    resolvedSourceMetadata?.targetCommit ??
    getHeadCommitSha(options.repoRoot);

  const provenance: BuildProvenance = options.changedFilesOverride !== undefined
    ? {
        sourceType: 'simulated-override',
        targetCommit: resolvedCommit,
        baseCommit: options.baseCommit ?? 'simulated-baseline',
        gitCleanVerified: false,
      }
    : resolvedSourceMetadata
      ? {
          sourceType: 'trusted-source-metadata',
          targetCommit: resolvedSourceMetadata.targetCommit,
          baseCommit: resolvedSourceMetadata.baseCommit,
          sourceArchiveSha256: resolvedSourceMetadata.sourceArchiveSha256,
          gitCleanVerified: resolvedSourceMetadata.gitCleanVerified,
        }
      : {
          sourceType: 'git-local',
          targetCommit: resolvedCommit,
          baseCommit: plan?.baseCommit ?? options.baseCommit ?? null,
          gitCleanVerified: isValidFullCommitSha(resolvedCommit),
        };

  const manifest: BuildManifest = {
    schemaVersion: '1.0',
    generatedAt: new Date().toISOString(),
    gitCommit: resolvedCommit,
    buildMode: options.mode,
    checksExecuted: runChecks,
    provenance,
    ...(plan ? { plan } : {}),
    services: serviceResults,
    actualMeasurements,
    estimatedAwsCosts,
  };

  fs.writeFileSync(
    path.join(outputDir, 'manifest.json'),
    JSON.stringify(manifest, null, 2),
  );

  return manifest;
}

/**
 * Compares a baseline full build against an intelligent selective build.
 */
export function compareBuilds(
  baseline: BuildManifest,
  intelligent: BuildManifest,
): PipelineComparison {
  const baselineActive =
    baseline.actualMeasurements.servicesBuiltCount +
    baseline.actualMeasurements.servicesReusedCount;
  const intelligentActive =
    intelligent.actualMeasurements.servicesBuiltCount +
    intelligent.actualMeasurements.servicesReusedCount;

  const durationSavedMs = Number(
    (
      baseline.actualMeasurements.totalDurationMs -
      intelligent.actualMeasurements.totalDurationMs
    ).toFixed(2),
  );
  const zipBytesSaved =
    baseline.actualMeasurements.totalZipBytes -
    intelligent.actualMeasurements.totalZipBytes;
  const estimatedCostSavedUsd = Number(
    (
      baseline.estimatedAwsCosts.estimatedTotalUsd -
      intelligent.estimatedAwsCosts.estimatedTotalUsd
    ).toFixed(6),
  );

  const estimatedCostReductionPercent =
    baseline.estimatedAwsCosts.estimatedTotalUsd > 0
      ? Number(
          (
            (estimatedCostSavedUsd / baseline.estimatedAwsCosts.estimatedTotalUsd) *
            100
          ).toFixed(2),
        )
      : 0;

  return {
    baselineMode: baseline.buildMode,
    intelligentMode: intelligent.buildMode,
    servicesBuiltBaseline: baselineActive,
    servicesBuiltIntelligent: intelligentActive,
    servicesSkippedIntelligent: intelligent.actualMeasurements.servicesSkippedCount,
    durationSavedMs,
    zipBytesSaved,
    estimatedCostSavedUsd,
    estimatedCostReductionPercent,
  };
}
