import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { SERVICE_FUNCTION_NAMES } from '../dependency/graph';
import { SERVICE_NAMES, type ServiceName } from '../types';
import { runServiceSmokeTest } from './smoke-tests';
import {
  acquireDeploymentLock,
  loadDeploymentState,
  loadRecoveryJournal,
  releaseDeploymentLock,
  saveDeploymentState,
  saveRecoveryJournal,
  StaleDeploymentPlanError,
} from './state-store';
import type {
  DeploymentState,
  JournalServicePlanEntry,
  LambdaClientAdapter,
  RecoveryJournal,
  ReleaseExecutionOptions,
  ReleaseExecutionResult,
  S3StateStoreAdapter,
  ServiceReleaseRecord,
} from './types';

export interface DiscoveredServiceLiveState {
  readonly service: ServiceName;
  readonly functionName: string;
  readonly liveAliasVersion: string | null;
  readonly latestCodeSha256: string;
  readonly publishedVersionCount: number;
}

/**
 * Coordinates safe, serialized, multi-service Lambda releases with immutable version
 * publishing, candidate smoke tests, alias promotion, S3 deployment-state persistence,
 * recovery journals, and automatic compensating rollback on failure.
 *
 * NOTE: Multi-function Lambda alias updates across services are NOT atomic in AWS.
 * This manager uses an explicit recovery journal and compensating rollback to restore
 * all modified `live` aliases back to `previousLiveVersion` when a failure occurs.
 */
export class ReleaseManager {
  private readonly lambda: LambdaClientAdapter;
  private readonly store: S3StateStoreAdapter;

  constructor(lambda: LambdaClientAdapter, store: S3StateStoreAdapter) {
    this.lambda = lambda;
    this.store = store;
  }

  /**
   * Discovers current live alias targets and published versions across all services.
   */
  public async discoverLiveState(
    aliasName = 'live',
    services: readonly ServiceName[] = SERVICE_NAMES,
  ): Promise<readonly DiscoveredServiceLiveState[]> {
    const discovered: DiscoveredServiceLiveState[] = [];

    for (const service of services) {
      const functionName = SERVICE_FUNCTION_NAMES[service];
      const [aliasInfo, versions, latestCodeSha256] = await Promise.all([
        this.lambda.getAlias(functionName, aliasName),
        this.lambda.listVersions(functionName),
        this.lambda.getLatestCodeSha256(functionName),
      ]);

      discovered.push({
        service,
        functionName,
        liveAliasVersion: aliasInfo?.functionVersion ?? null,
        latestCodeSha256,
        publishedVersionCount: versions.filter((v) => v.version !== '$LATEST').length,
      });
    }

    return discovered;
  }

  /**
   * Establishes a verified baseline live version (v1) and `live` alias from the
   * existing working `$LATEST` Lambda code before any future release or recovery tests.
   */
  public async initializeBaselineRelease(options: {
    readonly environment?: string;
    readonly aliasName?: string;
    readonly baselineCommit: string;
    readonly services?: readonly ServiceName[];
  }): Promise<DeploymentState> {
    const environment = options.environment ?? 'dev';
    const aliasName = options.aliasName ?? 'live';
    const services = options.services ?? SERVICE_NAMES;
    const releaseId = `baseline-${Date.now()}-${randomUUID().slice(0, 8)}`;

    await acquireDeploymentLock(this.store, environment, releaseId);
    try {
      const currentState = await loadDeploymentState(this.store, environment);
      const nextServices: Partial<Record<ServiceName, ServiceReleaseRecord>> = {
        ...currentState.services,
      };

      for (const service of services) {
        const functionName = SERVICE_FUNCTION_NAMES[service];
        const existingAlias = await this.lambda.getAlias(functionName, aliasName);
        if (existingAlias) {
          await runServiceSmokeTest(this.lambda, service, aliasName, functionName);
          const latestSha = await this.lambda.getLatestCodeSha256(functionName);
          nextServices[service] = {
            service,
            functionName,
            liveVersion: existingAlias.functionVersion,
            previousVersion: currentState.services[service]?.previousVersion ?? null,
            artifactZipSha256: currentState.services[service]?.artifactZipSha256 ?? latestSha,
            updatedAt: new Date().toISOString(),
          };
          continue;
        }

        const latestSha = await this.lambda.getLatestCodeSha256(functionName);
        const published = await this.lambda.publishVersion(
          functionName,
          `LeanDeploy initial verified baseline (${options.baselineCommit})`,
          latestSha,
        );
        await runServiceSmokeTest(this.lambda, service, published.version, functionName);
        await this.lambda.createAlias(
          functionName,
          aliasName,
          published.version,
          `Initial verified live version for ${options.baselineCommit}`,
        );

        nextServices[service] = {
          service,
          functionName,
          liveVersion: published.version,
          previousVersion: null,
          artifactZipSha256: latestSha,
          updatedAt: new Date().toISOString(),
        };
      }

      const nextState: DeploymentState = {
        schemaVersion: '1.0',
        environment,
        lastSuccessfulCommit: options.baselineCommit,
        lastReleaseId: releaseId,
        updatedAt: new Date().toISOString(),
        services: nextServices,
      };
      await saveDeploymentState(this.store, nextState);
      return nextState;
    } finally {
      await releaseDeploymentLock(this.store, environment, releaseId);
    }
  }

  /**
   * Executes a dependency-selected release with stale-plan validation, lock protection,
   * candidate publishing + smoke verification, recovery journal updates, and automatic
   * compensating alias rollback on promotion or post-promotion failure.
   */
  public async executeRelease(
    options: ReleaseExecutionOptions,
  ): Promise<ReleaseExecutionResult> {
    const startedAtMs = performance.now();
    const environment = options.environment ?? 'dev';
    const aliasName = options.aliasName ?? 'live';
    const releaseId =
      options.releaseId ?? `rel-${Date.now()}-${randomUUID().slice(0, 8)}`;

    const builtServices = options.manifest.services.filter(
      (s) => s.status === 'built' || s.status === 'reused',
    );

    await acquireDeploymentLock(this.store, environment, releaseId);

    try {
      const currentState = await loadDeploymentState(this.store, environment);

      // Stale-plan rejection: verify the plan's baseline matches current live state.
      const planBase =
        options.expectedBaseCommit !== undefined
          ? options.expectedBaseCommit
          : (options.manifest.plan?.baseCommit ?? null);

      if (
        currentState.lastSuccessfulCommit !== null &&
        planBase !== null &&
        planBase !== 'simulated-baseline' &&
        planBase !== currentState.lastSuccessfulCommit
      ) {
        throw new StaleDeploymentPlanError(
          `Stale deployment plan rejected: plan baseline "${planBase}" does not match current deployed baseline "${currentState.lastSuccessfulCommit}".`,
        );
      }

      if (builtServices.length === 0) {
        const updatedState: DeploymentState = {
          ...currentState,
          lastSuccessfulCommit: options.manifest.gitCommit,
          lastReleaseId: releaseId,
          updatedAt: new Date().toISOString(),
        };
        await saveDeploymentState(this.store, updatedState);
        return {
          releaseId,
          status: 'NO_OP',
          durationMs: Number((performance.now() - startedAtMs).toFixed(2)),
          promotedServices: [],
          rolledBackServices: [],
          state: updatedState,
        };
      }

      const entries: JournalServicePlanEntry[] = [];
      for (const svc of builtServices) {
        const currentAlias = await this.lambda.getAlias(svc.functionName, aliasName);
        entries.push({
          service: svc.service,
          functionName: svc.functionName,
          previousLiveVersion: currentAlias?.functionVersion ?? null,
          artifactZipSha256: svc.zipSha256,
          promoted: false,
          rolledBack: false,
        });
      }

      let journal: RecoveryJournal = {
        schemaVersion: '1.0',
        releaseId,
        environment,
        baseCommit: currentState.lastSuccessfulCommit,
        targetCommit: options.manifest.gitCommit,
        aliasName,
        status: 'STARTED',
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        entries,
      };
      await saveRecoveryJournal(this.store, journal);

      // Phase A: Upload candidate code and publish immutable numbered versions (without touching live aliases).
      for (let idx = 0; idx < builtServices.length; idx += 1) {
        const svc = builtServices[idx]!;
        const entry = entries[idx]!;
        if (!svc.zipPath) {
          throw new Error(`Built service "${svc.service}" is missing zipPath.`);
        }
        const zipAbsPath = path.isAbsolute(svc.zipPath)
          ? svc.zipPath
          : path.join(options.repoRoot, svc.zipPath);
        const zipBuffer = fs.readFileSync(zipAbsPath);

        if (options.uploadArtifactsToS3 && this.store.putArtifactBuffer) {
          const artifactKey = `releases/${svc.service}/${options.manifest.gitCommit}-${svc.zipSha256?.slice(0, 12) ?? 'pkg'}.zip`;
          await this.store.putArtifactBuffer(artifactKey, zipBuffer);
        }

        const { codeSha256 } = await this.lambda.updateFunctionCode(svc.functionName, zipBuffer);
        await this.lambda.waitUntilFunctionUpdated(svc.functionName);
        const published = await this.lambda.publishVersion(
          svc.functionName,
          `LeanDeploy release ${releaseId} (${options.manifest.gitCommit})`,
          codeSha256,
        );

        entries[idx] = {
          ...entry,
          candidateVersion: published.version,
        };
      }

      journal = {
        ...journal,
        status: 'CANDIDATES_PUBLISHED',
        updatedAt: new Date().toISOString(),
        entries: [...entries],
      };
      await saveRecoveryJournal(this.store, journal);

      // Phase B: Candidate-version smoke testing BEFORE promoting any live alias.
      try {
        for (const entry of entries) {
          await runServiceSmokeTest(
            this.lambda,
            entry.service,
            entry.candidateVersion!,
            entry.functionName,
          );
        }
      } catch (smokeError) {
        const failureReason = (smokeError as Error).message;
        journal = {
          ...journal,
          status: 'ABORTED_PRE_PROMOTION',
          failureReason,
          updatedAt: new Date().toISOString(),
          entries: [...entries],
        };
        await saveRecoveryJournal(this.store, journal);

        return {
          releaseId,
          status: 'ABORTED_PRE_PROMOTION',
          durationMs: Number((performance.now() - startedAtMs).toFixed(2)),
          promotedServices: [],
          rolledBackServices: [],
          failureReason,
          state: currentState,
          journal,
        };
      }

      journal = {
        ...journal,
        status: 'CANDIDATES_SMOKE_TESTED',
        updatedAt: new Date().toISOString(),
        entries: [...entries],
      };
      await saveRecoveryJournal(this.store, journal);

      // Phase C: Promote `live` aliases sequentially while journaling each transition.
      journal = {
        ...journal,
        status: 'PROMOTING',
        updatedAt: new Date().toISOString(),
      };
      await saveRecoveryJournal(this.store, journal);

      const promotedServices: ServiceName[] = [];

      try {
        for (let idx = 0; idx < entries.length; idx += 1) {
          const entry = entries[idx]!;
          const targetVersion = entry.candidateVersion!;
          if (entry.previousLiveVersion === null) {
            await this.lambda.createAlias(
              entry.functionName,
              aliasName,
              targetVersion,
              `LeanDeploy release ${releaseId}`,
            );
          } else {
            await this.lambda.updateAlias(
              entry.functionName,
              aliasName,
              targetVersion,
              `LeanDeploy release ${releaseId}`,
            );
          }

          entries[idx] = {
            ...entry,
            promoted: true,
          };
          promotedServices.push(entry.service);

          journal = {
            ...journal,
            updatedAt: new Date().toISOString(),
            entries: [...entries],
          };
          await saveRecoveryJournal(this.store, journal);
        }

        // Phase D: Post-promotion live verification across all promoted aliases.
        for (const entry of entries) {
          await runServiceSmokeTest(this.lambda, entry.service, aliasName, entry.functionName);
        }

        if (options.postPromotionHook) {
          await options.postPromotionHook(promotedServices);
        }
      } catch (promotionError) {
        const failureReason = (promotionError as Error).message;
        const rolledBackServices = await this.performCompensatingRollback(
          journal,
          entries,
          failureReason,
        );

        return {
          releaseId,
          status: 'ROLLED_BACK',
          durationMs: Number((performance.now() - startedAtMs).toFixed(2)),
          promotedServices,
          rolledBackServices,
          failureReason,
          state: currentState,
          journal: (await loadRecoveryJournal(this.store, environment, releaseId)) ?? journal,
        };
      }

      // Phase E: Commit new baseline ONLY after all promotions & verifications succeed.
      const nextServices: Partial<Record<ServiceName, ServiceReleaseRecord>> = {
        ...currentState.services,
      };
      const committedAt = new Date().toISOString();

      for (const entry of entries) {
        nextServices[entry.service] = {
          service: entry.service,
          functionName: entry.functionName,
          liveVersion: entry.candidateVersion!,
          previousVersion: entry.previousLiveVersion,
          artifactZipSha256: entry.artifactZipSha256 ?? '',
          updatedAt: committedAt,
        };
      }

      const nextState: DeploymentState = {
        schemaVersion: '1.0',
        environment,
        lastSuccessfulCommit: options.manifest.gitCommit,
        lastReleaseId: releaseId,
        updatedAt: committedAt,
        services: nextServices,
      };
      await saveDeploymentState(this.store, nextState);

      journal = {
        ...journal,
        status: 'COMMITTED',
        updatedAt: committedAt,
        entries: [...entries],
      };
      await saveRecoveryJournal(this.store, journal);

      return {
        releaseId,
        status: 'COMMITTED',
        durationMs: Number((performance.now() - startedAtMs).toFixed(2)),
        promotedServices,
        rolledBackServices: [],
        state: nextState,
        journal,
      };
    } finally {
      await releaseDeploymentLock(this.store, environment, releaseId);
    }
  }

  /**
   * Recovers an interrupted release from its persisted S3 recovery journal by restoring
   * all partially promoted aliases back to their tracked `previousLiveVersion`.
   */
  public async recoverInterruptedRelease(
    environment: string,
    releaseId: string,
  ): Promise<RecoveryJournal> {
    const recoveryLockId = `recover-${releaseId}`;
    await acquireDeploymentLock(this.store, environment, recoveryLockId);
    try {
      const journal = await loadRecoveryJournal(this.store, environment, releaseId);
      if (!journal) {
        throw new Error(
          `Recovery journal "${releaseId}" not found in environment "${environment}".`,
        );
      }
      if (journal.status === 'COMMITTED' || journal.status === 'ROLLED_BACK') {
        return journal;
      }

      const entries = journal.entries.map((e) => ({ ...e }));
      await this.performCompensatingRollback(
        journal,
        entries,
        journal.failureReason ?? 'Interrupted release recovered via recovery journal.',
      );

      return (await loadRecoveryJournal(this.store, environment, releaseId)) ?? journal;
    } finally {
      await releaseDeploymentLock(this.store, environment, recoveryLockId);
    }
  }

  private async performCompensatingRollback(
    journal: RecoveryJournal,
    entries: JournalServicePlanEntry[],
    failureReason: string,
  ): Promise<ServiceName[]> {
    let rollingBackJournal: RecoveryJournal = {
      ...journal,
      status: 'ROLLING_BACK',
      failureReason,
      updatedAt: new Date().toISOString(),
      entries: [...entries],
    };
    await saveRecoveryJournal(this.store, rollingBackJournal);

    const rolledBackServices: ServiceName[] = [];

    try {
      for (let idx = entries.length - 1; idx >= 0; idx -= 1) {
        const entry = entries[idx]!;
        if (!entry.promoted || entry.previousLiveVersion === null) {
          continue;
        }

        await this.lambda.updateAlias(
          entry.functionName,
          journal.aliasName,
          entry.previousLiveVersion,
          `Compensating rollback from failed release ${journal.releaseId}`,
        );

        entries[idx] = {
          ...entry,
          rolledBack: true,
        };
        rolledBackServices.push(entry.service);

        rollingBackJournal = {
          ...rollingBackJournal,
          updatedAt: new Date().toISOString(),
          entries: [...entries],
        };
        await saveRecoveryJournal(this.store, rollingBackJournal);
      }
    } catch (rollbackError) {
      const failedJournal: RecoveryJournal = {
        ...rollingBackJournal,
        status: 'RECOVERY_FAILED',
        failureReason: `${failureReason} | Compensating rollback error: ${(rollbackError as Error).message}`,
        updatedAt: new Date().toISOString(),
        entries: [...entries],
      };
      await saveRecoveryJournal(this.store, failedJournal);
      throw rollbackError;
    }

    const finalJournal: RecoveryJournal = {
      ...rollingBackJournal,
      status: 'ROLLED_BACK',
      updatedAt: new Date().toISOString(),
      entries: [...entries],
    };
    await saveRecoveryJournal(this.store, finalJournal);

    return rolledBackServices;
  }
}
