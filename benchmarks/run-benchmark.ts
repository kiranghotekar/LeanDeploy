import * as fs from 'node:fs';
import * as path from 'node:path';
import { getHeadCommitSha } from '../engine/dependency/git-diff';
import { compareBuilds, runBuildPipeline } from '../engine/pipeline/builder';
import { DEFAULT_COST_MODEL } from '../engine/pipeline/cost-model';
import { InMemoryLambdaAdapter, InMemoryStateStoreAdapter } from '../engine/release/in-memory-adapters';
import { ReleaseManager } from '../engine/release/release-manager';
import type { BuildManifest, BuildMode, CostModelConfig, ServiceName } from '../engine/types';
import { BENCHMARK_SCENARIOS } from './scenarios';

export interface StrategyBenchmarkMetrics {
  readonly strategy: BuildMode;
  readonly servicesBuilt: number;
  readonly servicesSkipped: number;
  readonly selectedServices: readonly ServiceName[];
  readonly elapsedDurationMs: number;
  readonly totalZipBytes: number;
  readonly estimatedAwsCostUsd: number;
}

export interface ScenarioBenchmarkResult {
  readonly scenarioId: string;
  readonly scenarioName: string;
  readonly changedFiles: readonly string[];
  readonly conventional: StrategyBenchmarkMetrics;
  readonly pathBased: StrategyBenchmarkMetrics;
  readonly intelligent: StrategyBenchmarkMetrics;
  readonly intelligentVsConventional: {
    readonly servicesSkipped: number;
    readonly durationSavedMs: number;
    readonly zipBytesSaved: number;
    readonly estimatedCostSavedUsd: number;
    readonly estimatedCostReductionPercent: number;
  };
}

export interface RecoveryBenchmarkResult {
  readonly baselineInitServices: number;
  readonly successfulReleaseStatus: string;
  readonly successfulReleaseDurationMs: number;
  readonly partialPromotionFailureStatus: string;
  readonly rollbackDurationMs: number;
  readonly promotedBeforeFailure: readonly ServiceName[];
  readonly rolledBackServices: readonly ServiceName[];
  readonly restoredLiveVersions: Readonly<Record<ServiceName, string | null>>;
  readonly lastSuccessfulCommitPreserved: string | null;
}

export interface BenchmarkReport {
  readonly schemaVersion: '1.0';
  readonly generatedAt: string;
  readonly costModelAssumptions: CostModelConfig;
  readonly note: string;
  readonly scenarios: readonly ScenarioBenchmarkResult[];
  readonly totals: {
    readonly conventionalServicesBuilt: number;
    readonly pathBasedServicesBuilt: number;
    readonly intelligentServicesBuilt: number;
    readonly intelligentServicesSkipped: number;
    readonly conventionalTotalDurationMs: number;
    readonly pathBasedTotalDurationMs: number;
    readonly intelligentTotalDurationMs: number;
    readonly conventionalTotalZipBytes: number;
    readonly pathBasedTotalZipBytes: number;
    readonly intelligentTotalZipBytes: number;
    readonly conventionalEstimatedUsd: number;
    readonly pathBasedEstimatedUsd: number;
    readonly intelligentEstimatedUsd: number;
    readonly intelligentSavingsVsConventionalPercent: number;
    readonly intelligentSavingsVsPathBasedPercent: number;
  };
  readonly recoveryBenchmark: RecoveryBenchmarkResult;
}

function toMetrics(manifest: BuildManifest): StrategyBenchmarkMetrics {
  const built = manifest.services
    .filter((s) => s.status === 'built' || s.status === 'reused')
    .map((s) => s.service);

  return {
    strategy: manifest.buildMode,
    servicesBuilt:
      manifest.actualMeasurements.servicesBuiltCount +
      manifest.actualMeasurements.servicesReusedCount,
    servicesSkipped: manifest.actualMeasurements.servicesSkippedCount,
    selectedServices: built,
    elapsedDurationMs: manifest.actualMeasurements.totalDurationMs,
    totalZipBytes: manifest.actualMeasurements.totalZipBytes,
    estimatedAwsCostUsd: manifest.estimatedAwsCosts.estimatedTotalUsd,
  };
}

/**
 * Executes reproducible local benchmarks comparing Conventional Full Build,
 * Simple Path-Based CI, and LeanDeploy Dependency-Aware CI across five change scenarios,
 * followed by a multi-service automated recovery benchmark.
 */
export async function runBenchmarkSuite(options: {
  readonly repoRoot: string;
  readonly outputJsonPath?: string;
  readonly costModel?: CostModelConfig;
}): Promise<BenchmarkReport> {
  const costModel: CostModelConfig = options.costModel ?? DEFAULT_COST_MODEL;

  const benchWorkDir = path.join(options.repoRoot, 'build-artifacts', 'benchmarks', 'runs');
  fs.mkdirSync(benchWorkDir, { recursive: true });
  const targetCommit = getHeadCommitSha(options.repoRoot);

  const scenarioResults: ScenarioBenchmarkResult[] = [];

  for (const scenario of BENCHMARK_SCENARIOS) {
    const scenarioDir = path.join(benchWorkDir, scenario.id);

    const conventionalManifest = await runBuildPipeline({
      repoRoot: options.repoRoot,
      mode: 'baseline',
      outputDir: path.join(scenarioDir, 'conventional'),
      reuseCache: false,
      runChecks: false,
      targetCommit,
      changedFilesOverride: scenario.changedFiles,
      costModel,
    });

    const pathBasedManifest = await runBuildPipeline({
      repoRoot: options.repoRoot,
      mode: 'path-based',
      outputDir: path.join(scenarioDir, 'path-based'),
      reuseCache: false,
      runChecks: false,
      targetCommit,
      changedFilesOverride: scenario.changedFiles,
      costModel,
    });

    const intelligentManifest = await runBuildPipeline({
      repoRoot: options.repoRoot,
      mode: 'intelligent',
      outputDir: path.join(scenarioDir, 'intelligent'),
      reuseCache: false,
      runChecks: false,
      targetCommit,
      changedFilesOverride: scenario.changedFiles,
      costModel,
    });

    const comparison = compareBuilds(conventionalManifest, intelligentManifest);

    scenarioResults.push({
      scenarioId: scenario.id,
      scenarioName: scenario.name,
      changedFiles: scenario.changedFiles,
      conventional: toMetrics(conventionalManifest),
      pathBased: toMetrics(pathBasedManifest),
      intelligent: toMetrics(intelligentManifest),
      intelligentVsConventional: {
        servicesSkipped: comparison.servicesSkippedIntelligent,
        durationSavedMs: comparison.durationSavedMs,
        zipBytesSaved: comparison.zipBytesSaved,
        estimatedCostSavedUsd: comparison.estimatedCostSavedUsd,
        estimatedCostReductionPercent: comparison.estimatedCostReductionPercent,
      },
    });
  }

  const recoveryBenchmark = await runRecoveryBenchmark(options.repoRoot, benchWorkDir);

  const conventionalServicesBuilt = scenarioResults.reduce(
    (sum, s) => sum + s.conventional.servicesBuilt,
    0,
  );
  const pathBasedServicesBuilt = scenarioResults.reduce(
    (sum, s) => sum + s.pathBased.servicesBuilt,
    0,
  );
  const intelligentServicesBuilt = scenarioResults.reduce(
    (sum, s) => sum + s.intelligent.servicesBuilt,
    0,
  );
  const intelligentServicesSkipped = scenarioResults.reduce(
    (sum, s) => sum + s.intelligent.servicesSkipped,
    0,
  );

  const conventionalTotalDurationMs = Number(
    scenarioResults.reduce((sum, s) => sum + s.conventional.elapsedDurationMs, 0).toFixed(2),
  );
  const pathBasedTotalDurationMs = Number(
    scenarioResults.reduce((sum, s) => sum + s.pathBased.elapsedDurationMs, 0).toFixed(2),
  );
  const intelligentTotalDurationMs = Number(
    scenarioResults.reduce((sum, s) => sum + s.intelligent.elapsedDurationMs, 0).toFixed(2),
  );

  const conventionalTotalZipBytes = scenarioResults.reduce(
    (sum, s) => sum + s.conventional.totalZipBytes,
    0,
  );
  const pathBasedTotalZipBytes = scenarioResults.reduce(
    (sum, s) => sum + s.pathBased.totalZipBytes,
    0,
  );
  const intelligentTotalZipBytes = scenarioResults.reduce(
    (sum, s) => sum + s.intelligent.totalZipBytes,
    0,
  );

  const conventionalEstimatedUsd = Number(
    scenarioResults.reduce((sum, s) => sum + s.conventional.estimatedAwsCostUsd, 0).toFixed(6),
  );
  const pathBasedEstimatedUsd = Number(
    scenarioResults.reduce((sum, s) => sum + s.pathBased.estimatedAwsCostUsd, 0).toFixed(6),
  );
  const intelligentEstimatedUsd = Number(
    scenarioResults.reduce((sum, s) => sum + s.intelligent.estimatedAwsCostUsd, 0).toFixed(6),
  );

  const report: BenchmarkReport = {
    schemaVersion: '1.0',
    generatedAt: new Date().toISOString(),
    costModelAssumptions: costModel,
    note: 'elapsedDurationMs and totalZipBytes are actual local measurements; estimatedAwsCostUsd values are modeled estimates.',
    scenarios: scenarioResults,
    totals: {
      conventionalServicesBuilt,
      pathBasedServicesBuilt,
      intelligentServicesBuilt,
      intelligentServicesSkipped,
      conventionalTotalDurationMs,
      pathBasedTotalDurationMs,
      intelligentTotalDurationMs,
      conventionalTotalZipBytes,
      pathBasedTotalZipBytes,
      intelligentTotalZipBytes,
      conventionalEstimatedUsd,
      pathBasedEstimatedUsd,
      intelligentEstimatedUsd,
      intelligentSavingsVsConventionalPercent:
        conventionalEstimatedUsd > 0
          ? Number(
              (
                ((conventionalEstimatedUsd - intelligentEstimatedUsd) /
                  conventionalEstimatedUsd) *
                100
              ).toFixed(2),
            )
          : 0,
      intelligentSavingsVsPathBasedPercent:
        pathBasedEstimatedUsd > 0
          ? Number(
              (
                ((pathBasedEstimatedUsd - intelligentEstimatedUsd) / pathBasedEstimatedUsd) *
                100
              ).toFixed(2),
            )
          : 0,
    },
    recoveryBenchmark,
  };

  const outJson =
    options.outputJsonPath ??
    path.join(options.repoRoot, 'build-artifacts', 'benchmarks', 'benchmark-report.json');
  fs.mkdirSync(path.dirname(outJson), { recursive: true });
  fs.writeFileSync(outJson, JSON.stringify(report, null, 2));

  return report;
}

async function runRecoveryBenchmark(
  repoRoot: string,
  benchWorkDir: string,
): Promise<RecoveryBenchmarkResult> {
  const benchCommitV1 = 'aaaa111111111111111111111111111111111111';
  const benchCommitV2 = 'bbbb222222222222222222222222222222222222';
  const benchCommitV3 = 'cccc333333333333333333333333333333333333';

  const lambda = new InMemoryLambdaAdapter();
  const store = new InMemoryStateStoreAdapter();
  const manager = new ReleaseManager(lambda, store);

  await manager.initializeBaselineRelease({
    environment: 'bench',
    baselineCommit: benchCommitV1,
  });

  const sharedManifest = await runBuildPipeline({
    repoRoot,
    mode: 'intelligent',
    outputDir: path.join(benchWorkDir, 'recovery-shared-build'),
    reuseCache: false,
    runChecks: false,
    changedFilesOverride: ['packages/shared/text.ts'],
    baseCommit: benchCommitV1,
    targetCommit: benchCommitV2,
  });

  const goodRelease = await manager.executeRelease({
    environment: 'bench',
    manifest: sharedManifest,
    repoRoot,
    expectedBaseCommit: benchCommitV1,
    allowSimulatedProvenance: true,
  });

  // Intentionally fail post-promotion verification on utility-service v3 after
  // text-service v3 is promoted, triggering automatic compensating rollback to v2.
  lambda.failLiveVerifyFor.add('leandeploy-utility-service:3');

  const failingManifest: BuildManifest = {
    ...sharedManifest,
    gitCommit: benchCommitV3,
  };

  const rollbackRelease = await manager.executeRelease({
    environment: 'bench',
    manifest: failingManifest,
    repoRoot,
    expectedBaseCommit: benchCommitV2,
    allowSimulatedProvenance: true,
  });

  const imageAlias = await lambda.getAlias('leandeploy-image-service', 'live');
  const textAlias = await lambda.getAlias('leandeploy-text-service', 'live');
  const utilityAlias = await lambda.getAlias('leandeploy-utility-service', 'live');

  return {
    baselineInitServices: 3,
    successfulReleaseStatus: goodRelease.status,
    successfulReleaseDurationMs: goodRelease.durationMs,
    partialPromotionFailureStatus: rollbackRelease.status,
    rollbackDurationMs: rollbackRelease.durationMs,
    promotedBeforeFailure: rollbackRelease.promotedServices,
    rolledBackServices: rollbackRelease.rolledBackServices,
    restoredLiveVersions: {
      'image-service': imageAlias?.functionVersion ?? null,
      'text-service': textAlias?.functionVersion ?? null,
      'utility-service': utilityAlias?.functionVersion ?? null,
    },
    lastSuccessfulCommitPreserved: rollbackRelease.state.lastSuccessfulCommit,
  };
}
