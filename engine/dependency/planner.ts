import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  BaselineStatus,
  DeploymentPlan,
  ServiceName,
  ServicePlanDecision,
  SourceMetadata,
} from '../types';
import { SERVICE_NAMES } from '../types';
import {
  analyzeGitDiff,
  type GitCommandRunner,
  getHeadCommitSha,
  isValidFullCommitSha,
} from './git-diff';
import { DependencyGraph, normalizePosixPath } from './graph';

export interface CreateDeploymentPlanOptions {
  readonly repoRoot: string;
  readonly baseCommit?: string | null;
  readonly targetCommit?: string;
  readonly changedFilesOverride?: readonly string[];
  readonly sourceMetadata?: SourceMetadata;
  readonly sourceMetadataPath?: string;
  readonly verifySourceIntegrity?: (repoRoot: string, metadata: SourceMetadata) => boolean;
  readonly graph?: DependencyGraph;
  readonly gitRunner?: GitCommandRunner;
  readonly verifyWorkspaceImports?: boolean;
  readonly generatedAt?: string;
}

export function loadSourceMetadataIfPresent(
  repoRoot: string,
  explicitPath?: string,
): SourceMetadata | undefined {
  const candidatePath = explicitPath
    ? path.isAbsolute(explicitPath)
      ? explicitPath
      : path.join(repoRoot, explicitPath)
    : path.join(repoRoot, '.leandeploy', 'source-metadata.json');

  if (!fs.existsSync(candidatePath)) {
    if (explicitPath) {
      throw new Error(`Trusted source metadata file not found at: ${candidatePath}`);
    }
    return undefined;
  }

  return JSON.parse(fs.readFileSync(candidatePath, 'utf8')) as SourceMetadata;
}

const GLOBAL_TRIGGER_EXACT = new Set([
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'vitest.config.mts',
  'buildspec.yml',
  'cdk.json',
]);

const GLOBAL_TRIGGER_PREFIXES = ['infra/', 'engine/'];

const DOCS_ONLY_EXACT = new Set(['README.md', '.gitignore']);
const DOCS_ONLY_PREFIXES = ['docs/', 'benchmarks/', 'tests/'];

function classifyNonNodeFile(
  filePath: string,
): 'global' | 'docs-or-non-runtime' | 'unknown-source' {
  const normalized = normalizePosixPath(filePath);

  if (
    GLOBAL_TRIGGER_EXACT.has(normalized) ||
    GLOBAL_TRIGGER_PREFIXES.some((prefix) => normalized.startsWith(prefix))
  ) {
    return 'global';
  }

  if (
    DOCS_ONLY_EXACT.has(normalized) ||
    DOCS_ONLY_PREFIXES.some((prefix) => normalized.startsWith(prefix)) ||
    normalized.endsWith('.md')
  ) {
    return 'docs-or-non-runtime';
  }

  return 'unknown-source';
}

/**
 * Generates a deterministic JSON deployment plan from Git changes (or explicit changed files)
 * and the workspace dependency graph. Falls back safely to building all services whenever
 * baselines are invalid/missing/divergent or unmapped source dependencies/files change.
 */
export function createDeploymentPlan(options: CreateDeploymentPlanOptions): DeploymentPlan {
  const graph = options.graph ?? new DependencyGraph();
  const generatedAt = options.generatedAt ?? new Date().toISOString();

  let workspaceImportError: string | null = null;
  if (options.verifyWorkspaceImports !== false) {
    try {
      graph.verifyWorkspaceImports(options.repoRoot);
    } catch (error) {
      workspaceImportError = (error as Error).message;
    }
  }

  let baselineStatus: BaselineStatus;
  let baseCommit: string | null;
  let targetCommit: string;
  let changedFiles: readonly string[];
  let diffFallbackReason: string | null = null;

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

  if (options.changedFilesOverride !== undefined) {
    baselineStatus = 'valid';
    baseCommit = options.baseCommit ?? 'simulated-baseline';
    targetCommit =
      options.targetCommit ?? getHeadCommitSha(options.repoRoot, options.gitRunner);
    changedFiles = Array.from(
      new Set(options.changedFilesOverride.map(normalizePosixPath)),
    ).sort();
  } else if (resolvedSourceMetadata) {
    if (!isValidFullCommitSha(resolvedSourceMetadata.targetCommit)) {
      throw new Error(
        `Invalid targetCommit in trusted source metadata: "${resolvedSourceMetadata.targetCommit}"`,
      );
    }
    if (!resolvedSourceMetadata.gitCleanVerified) {
      throw new Error(
        'Source metadata was not generated from a clean verified Git checkout (gitCleanVerified=false).',
      );
    }
    if (
      options.verifySourceIntegrity &&
      !options.verifySourceIntegrity(options.repoRoot, resolvedSourceMetadata)
    ) {
      throw new Error(
        `Source tree SHA-256 verification failed against trusted source metadata (${resolvedSourceMetadata.sourceArchiveSha256}).`,
      );
    }

    baselineStatus = resolvedSourceMetadata.baselineStatus;
    baseCommit = resolvedSourceMetadata.baseCommit;
    targetCommit = resolvedSourceMetadata.targetCommit;
    changedFiles = Array.from(
      new Set(resolvedSourceMetadata.changedFiles.map(normalizePosixPath)),
    ).sort();
    diffFallbackReason = resolvedSourceMetadata.fallbackToFullBuild
      ? (resolvedSourceMetadata.fallbackReason ??
        'Trusted source metadata requested safe full-build fallback.')
      : null;
  } else {
    const diff = analyzeGitDiff({
      repoRoot: options.repoRoot,
      baseCommit: options.baseCommit,
      targetCommit: options.targetCommit,
      gitRunner: options.gitRunner,
    });
    baselineStatus = diff.status;
    baseCommit = diff.baseCommit;
    targetCommit = diff.targetCommit;
    changedFiles = diff.changedFiles;
    diffFallbackReason = diff.fallbackReason;
  }

  if (workspaceImportError !== null) {
    return buildFullFallbackPlan({
      generatedAt,
      targetCommit,
      baseCommit,
      baselineStatus,
      changedFiles,
      fallbackReason: `Workspace dependency verification failed (${workspaceImportError}); falling back to safe full build.`,
    });
  }

  if (diffFallbackReason !== null) {
    return buildFullFallbackPlan({
      generatedAt,
      targetCommit,
      baseCommit,
      baselineStatus,
      changedFiles,
      fallbackReason: diffFallbackReason,
    });
  }

  const affectedNodes = new Set<string>();
  const serviceReasons = new Map<ServiceName, Set<string>>();
  const serviceChains = new Map<ServiceName, string[][]>();
  const globalReasons: string[] = [];
  const unknownSourceReasons: string[] = [];
  const nonRuntimeFiles: string[] = [];

  for (const service of SERVICE_NAMES) {
    serviceReasons.set(service, new Set());
    serviceChains.set(service, []);
  }

  for (const changedFile of changedFiles) {
    const node = graph.matchFileToNode(changedFile);
    if (node) {
      affectedNodes.add(node.id);
      const impacted = graph.resolveImpactedServices(node.id);
      for (const [serviceName, chains] of impacted.entries()) {
        for (const chain of chains) {
          serviceChains.get(serviceName)!.push(chain);
          if (chain.length === 1) {
            serviceReasons
              .get(serviceName)!
              .add(`Direct modification to ${changedFile} (${node.id}).`);
          } else {
            serviceReasons
              .get(serviceName)!
              .add(
                `Transitive dependency impact from ${changedFile}: ${chain.join(' -> ')}.`,
              );
          }
        }
      }
      continue;
    }

    const classification = classifyNonNodeFile(changedFile);
    if (classification === 'global') {
      globalReasons.push(`Global configuration or shared toolchain file changed: ${changedFile}.`);
    } else if (classification === 'unknown-source') {
      unknownSourceReasons.push(
        `Unknown or unmapped file path changed (${changedFile}); refusing to ignore potentially shared code.`,
      );
    } else {
      nonRuntimeFiles.push(changedFile);
    }
  }

  const fallbackTriggers = [...globalReasons, ...unknownSourceReasons];
  if (fallbackTriggers.length > 0) {
    return buildFullFallbackPlan({
      generatedAt,
      targetCommit,
      baseCommit,
      baselineStatus,
      changedFiles,
      affectedNodes: Array.from(affectedNodes).sort(),
      fallbackReason: fallbackTriggers.join(' '),
    });
  }

  const selectedServices: ServicePlanDecision[] = [];
  const skippedServices: ServicePlanDecision[] = [];

  for (const service of SERVICE_NAMES) {
    const reasons = Array.from(serviceReasons.get(service)!).sort();
    const chains = serviceChains.get(service)!;

    if (reasons.length > 0) {
      selectedServices.push({
        service,
        selected: true,
        reasons,
        impactChains: chains,
      });
    } else {
      const skipReason =
        changedFiles.length === 0
          ? 'No changed files detected between baseline and target commit.'
          : nonRuntimeFiles.length === changedFiles.length
            ? `Only documentation or non-runtime files changed (${nonRuntimeFiles.join(', ')}).`
            : `Not impacted directly or transitively by changed nodes (${Array.from(affectedNodes).sort().join(', ') || 'none'}).`;

      skippedServices.push({
        service,
        selected: false,
        reasons: [skipReason],
        impactChains: [],
      });
    }
  }

  return {
    schemaVersion: '1.0',
    generatedAt,
    targetCommit,
    baseCommit,
    baselineStatus,
    fallbackToFullBuild: false,
    fallbackReason: null,
    changedFiles,
    affectedNodes: Array.from(affectedNodes).sort(),
    selectedServices,
    skippedServices,
    summary: {
      selectedCount: selectedServices.length,
      skippedCount: skippedServices.length,
      selectedServiceNames: selectedServices.map((s) => s.service),
      skippedServiceNames: skippedServices.map((s) => s.service),
    },
  };
}

function buildFullFallbackPlan(args: {
  readonly generatedAt: string;
  readonly targetCommit: string;
  readonly baseCommit: string | null;
  readonly baselineStatus: BaselineStatus;
  readonly changedFiles: readonly string[];
  readonly affectedNodes?: readonly string[];
  readonly fallbackReason: string;
}): DeploymentPlan {
  const selectedServices: ServicePlanDecision[] = SERVICE_NAMES.map((service) => ({
    service,
    selected: true,
    reasons: [args.fallbackReason],
    impactChains: [[service]],
  }));

  return {
    schemaVersion: '1.0',
    generatedAt: args.generatedAt,
    targetCommit: args.targetCommit,
    baseCommit: args.baseCommit,
    baselineStatus: args.baselineStatus,
    fallbackToFullBuild: true,
    fallbackReason: args.fallbackReason,
    changedFiles: args.changedFiles,
    affectedNodes: args.affectedNodes ?? [],
    selectedServices,
    skippedServices: [],
    summary: {
      selectedCount: selectedServices.length,
      skippedCount: 0,
      selectedServiceNames: selectedServices.map((s) => s.service),
      skippedServiceNames: [],
    },
  };
}
