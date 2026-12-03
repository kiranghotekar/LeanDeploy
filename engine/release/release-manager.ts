import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { isValidFullCommitSha } from '../dependency/git-diff';
import { SERVICE_FUNCTION_NAMES } from '../dependency/graph';
import { sha256Buffer } from '../pipeline/packager';
import { SERVICE_NAMES, type ServiceName } from '../types';
import { runServiceSmokeTest } from './smoke-tests';
import {
  acquireDeploymentLock,
  loadDeploymentState,
  loadRecoveryJournal,
  releaseDeploymentLock,
  ReleaseStateMismatchError,
  ReleaseValidationError,
  saveDeploymentState,
  saveRecoveryJournal,
  StaleDeploymentPlanError,
  StateCommitError,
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
 * Coordinates serialized multi-service Lambda releases with immutable version publishing,
 * candidate smoke tests, alias promotion, S3 deployment-state persistence, recovery journals,
 * conservative manual-recovery locks, and compensating rollback on failure.
 *
 * NOTE: Multi-function Lambda alias updates across services are NOT atomic in AWS.
 * This is an MVP compensating-rollback release manager using an S3 recovery journal;
 * it does not provide distributed multi-resource transactional atomicity.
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
   * Establishes a verified baseline live version and `live` alias from the
   * existing working `$LATEST` Lambda code before any future release or recovery tests.
   */
  public async initializeBaselineRelease(options: {
    readonly environment?: string;
    readonly aliasName?: string;
    readonly baselineCommit: string;
    readonly services?: readonly ServiceName[];
    readonly allowSimulatedCommit?: boolean;
  }): Promise<DeploymentState> {
    const environment = options.environment ?? 'dev';
    const aliasName = options.aliasName ?? 'live';
    const services = options.services ?? SERVICE_NAMES;

    if (!options.allowSimulatedCommit && !isValidFullCommitSha(options.baselineCommit)) {
      throw new ReleaseValidationError(
        `Invalid baseline commit "${options.baselineCommit}": real AWS baseline initialization requires a full 40-character Git SHA (for example, 3f957fffb75af636dc777e6882186263dac0f55b).`,
      );
    }

    const releaseId = `baseline-${Date.now()}-${randomUUID().slice(0, 8)}`;

    await acquireDeploymentLock(this.store, environment, releaseId);
    try {
      const currentState = await loadDeploymentState(this.store, environment);
      if (
        currentState.lastSuccessfulCommit !== null &&
        currentState.lastSuccessfulCommit !== options.baselineCommit
      ) {
        throw new ReleaseStateMismatchError(
          `Deployment baseline is already initialized at "${currentState.lastSuccessfulCommit}" (cannot overwrite with "${options.baselineCommit}").`,
        );
      }

      const nextServices: Partial<Record<ServiceName, ServiceReleaseRecord>> = {
        ...currentState.services,
      };

      for (const service of services) {
        const functionName = SERVICE_FUNCTION_NAMES[service];
        const existingAlias = await this.lambda.getAlias(functionName, aliasName);
        if (existingAlias) {
          if (existingAlias.functionVersion === '$LATEST') {
            throw new ReleaseStateMismatchError(
              `Existing alias "${aliasName}" on ${functionName} points to $LATEST instead of an immutable published version.`,
            );
          }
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
   * Executes a dependency-selected release with strict provenance/manifest validation,
   * live-alias state drift verification, serialized S3 locking, candidate smoke tests,
   * recovery journaling, and compensating alias rollback on promotion or post-promotion failure.
   */
  public async executeRelease(
    options: ReleaseExecutionOptions,
  ): Promise<ReleaseExecutionResult> {
    const startedAtMs = performance.now();
    const environment = options.environment ?? 'dev';
    const aliasName = options.aliasName ?? 'live';
    const releaseId =
      options.releaseId ?? `rel-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const allowSimulated = options.allowSimulatedProvenance === true;

    const { manifest } = options;

    // 1. Pre-flight provenance & manifest integrity verification BEFORE acquiring locks or mutating AWS.
    if (!allowSimulated) {
      if (manifest.provenance?.sourceType === 'simulated-override') {
        throw new ReleaseValidationError(
          'Refusing real AWS release from a simulated-override build manifest (--files override is for local demos only).',
        );
      }
      if (!isValidFullCommitSha(manifest.gitCommit)) {
        throw new ReleaseValidationError(
          `Refusing release with non-commit target gitCommit="${manifest.gitCommit}". Real releases require a 40-character Git SHA.`,
        );
      }
      if (manifest.buildMode === 'intelligent') {
        if (!manifest.plan) {
          throw new ReleaseValidationError(
            'Intelligent build manifest is missing structured deployment plan.',
          );
        }
        if (manifest.plan.targetCommit !== manifest.gitCommit) {
          throw new ReleaseValidationError(
            `Manifest gitCommit (${manifest.gitCommit}) does not match plan.targetCommit (${manifest.plan.targetCommit}).`,
          );
        }
        if (!isValidFullCommitSha(manifest.plan.baseCommit)) {
          throw new ReleaseValidationError(
            `Refusing release with missing or simulated plan baseline (${String(manifest.plan.baseCommit)}).`,
          );
        }
      }
    }

    const builtServices = manifest.services.filter(
      (s) => s.status === 'built' || s.status === 'reused',
    );

    const validatedZipBuffers = new Map<ServiceName, Buffer>();
    for (const svc of builtServices) {
      if (!SERVICE_NAMES.includes(svc.service)) {
        throw new ReleaseValidationError(`Unknown service name in manifest: "${String(svc.service)}".`);
      }
      const expectedFnName = SERVICE_FUNCTION_NAMES[svc.service];
      if (svc.functionName !== expectedFnName) {
        throw new ReleaseValidationError(
          `Manifest functionName mismatch for ${svc.service}: expected "${expectedFnName}", got "${svc.functionName}".`,
        );
      }
      if (manifest.plan) {
        if (
          !manifest.plan.summary.selectedServiceNames.includes(svc.service) ||
          manifest.plan.summary.skippedServiceNames.includes(svc.service)
        ) {
          throw new ReleaseValidationError(
            `Manifest built service "${svc.service}" contradicts deployment plan selection.`,
          );
        }
      }
      if (!svc.zipPath || !svc.zipSha256) {
        throw new ReleaseValidationError(
          `Manifest service "${svc.service}" is missing zipPath or zipSha256.`,
        );
      }
      const zipAbsPath = path.isAbsolute(svc.zipPath)
        ? svc.zipPath
        : path.join(options.repoRoot, svc.zipPath);
      if (!fs.existsSync(zipAbsPath)) {
        throw new ReleaseValidationError(
          `Artifact ZIP for "${svc.service}" does not exist on disk: ${zipAbsPath}`,
        );
      }
      const zipBuffer = fs.readFileSync(zipAbsPath);
      const actualHash = sha256Buffer(zipBuffer);
      if (actualHash !== svc.zipSha256) {
        throw new ReleaseValidationError(
          `Artifact ZIP SHA-256 mismatch for "${svc.service}": expected ${svc.zipSha256}, actual ${actualHash}.`,
        );
      }
      validatedZipBuffers.set(svc.service, zipBuffer);
    }

    await acquireDeploymentLock(this.store, environment, releaseId);

    try {
      const currentState = await loadDeploymentState(this.store, environment);

      // 2. Baseline presence & stale-plan rejection.
      const planBase =
        options.expectedBaseCommit !== undefined
          ? options.expectedBaseCommit
          : (manifest.plan?.baseCommit ?? manifest.provenance?.baseCommit ?? null);

      if (!allowSimulated && currentState.lastSuccessfulCommit === null) {
        throw new StaleDeploymentPlanError(
          `No initial deployment baseline exists in environment "${environment}". Run release-init-baseline with commit 3f957ff... before executing releases.`,
        );
      }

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

      if (!allowSimulated && planBase === null && builtServices.length > 0) {
        throw new StaleDeploymentPlanError(
          'Missing deployment baseline in plan/manifest; real AWS releases require a verified baseCommit matching current deployed state.',
        );
      }

      if (builtServices.length === 0) {
        const updatedState: DeploymentState = {
          ...currentState,
          lastSuccessfulCommit: manifest.gitCommit,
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

      // 3. Validate persisted state against actual live aliases BEFORE any AWS Lambda mutation.
      const entries: JournalServicePlanEntry[] = [];
      for (const svc of builtServices) {
        const actualAlias = await this.lambda.getAlias(svc.functionName, aliasName);
        const persistedRecord = currentState.services[svc.service];

        if (!allowSimulated) {
          if (!persistedRecord || !actualAlias) {
            throw new ReleaseStateMismatchError(
              `Missing live baseline or alias "${aliasName}" for ${svc.functionName} in environment "${environment}". Run release-init-baseline first.`,
            );
          }
          if (actualAlias.functionVersion !== persistedRecord.liveVersion) {
            throw new ReleaseStateMismatchError(
              `State drift detected for ${svc.functionName}: persisted state expects "${aliasName}" -> v${persistedRecord.liveVersion}, but AWS alias currently points to v${actualAlias.functionVersion}.`,
            );
          }
        } else if (
          persistedRecord &&
          actualAlias &&
          actualAlias.functionVersion !== persistedRecord.liveVersion
        ) {
          throw new ReleaseStateMismatchError(
            `State drift detected for ${svc.functionName}: persisted state expects "${aliasName}" -> v${persistedRecord.liveVersion}, but live alias points to v${actualAlias.functionVersion}.`,
          );
        }

        entries.push({
          service: svc.service,
          functionName: svc.functionName,
          previousLiveVersion: actualAlias?.functionVersion ?? null,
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
        targetCommit: manifest.gitCommit,
        aliasName,
        status: 'STARTED',
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        entries,
      };
      await saveRecoveryJournal(this.store, journal);

      // Phase A: Upload candidate code and publish immutable numbered versions.
      for (let idx = 0; idx < builtServices.length; idx += 1) {
        const svc = builtServices[idx]!;
        const entry = entries[idx]!;
        const zipBuffer = validatedZipBuffers.get(svc.service)!;

        if (options.uploadArtifactsToS3 && this.store.putArtifactBuffer) {
          const artifactKey = `releases/${svc.service}/${manifest.gitCommit}-${svc.zipSha256?.slice(0, 12) ?? 'pkg'}.zip`;
          await this.store.putArtifactBuffer(artifactKey, zipBuffer);
        }

        const { codeSha256 } = await this.lambda.updateFunctionCode(svc.functionName, zipBuffer);
        await this.lambda.waitUntilFunctionUpdated(svc.functionName);
        const published = await this.lambda.publishVersion(
          svc.functionName,
          `LeanDeploy release ${releaseId} (${manifest.gitCommit})`,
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

      // Phase E: Persist new baseline ONLY after all promotions & verifications succeed.
      // Never falsely report ROLLED_BACK if state persistence fails after live aliases moved.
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
        lastSuccessfulCommit: manifest.gitCommit,
        lastReleaseId: releaseId,
        updatedAt: committedAt,
        services: nextServices,
      };

      try {
        await saveDeploymentState(this.store, nextState);
      } catch (stateCommitError) {
        const msg = `Live Lambda aliases promoted and verified, but persisting S3 deployment state failed: ${(stateCommitError as Error).message}`;
        try {
          await saveRecoveryJournal(this.store, {
            ...journal,
            status: 'STATE_COMMIT_FAILED',
            failureReason: msg,
            updatedAt: new Date().toISOString(),
            entries: [...entries],
          });
        } catch {
          // Best-effort journal update; preserve original StateCommitError.
        }
        throw new StateCommitError(msg);
      }

      try {
        journal = {
          ...journal,
          status: 'COMMITTED',
          updatedAt: committedAt,
          entries: [...entries],
        };
        await saveRecoveryJournal(this.store, journal);
      } catch (journalCommitError) {
        const msg = `Live Lambda aliases and S3 deployment state committed, but persisting final COMMITTED recovery journal failed: ${(journalCommitError as Error).message}`;
        throw new StateCommitError(msg);
      }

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
      if (
        journal.status === 'COMMITTED' ||
        journal.status === 'ROLLED_BACK' ||
        journal.status === 'ABORTED_PRE_PROMOTION'
      ) {
        return journal;
      }

      const currentState = await loadDeploymentState(this.store, environment);

      // Inspect both S3 deployment state and actual AWS Lambda aliases before deciding
      // whether this release already committed forward or must roll back.
      if (
        currentState.lastReleaseId === journal.releaseId &&
        currentState.lastSuccessfulCommit === journal.targetCommit
      ) {
        const reconciledEntries: JournalServicePlanEntry[] = [];
        for (const entry of journal.entries) {
          const liveAlias = await this.lambda.getAlias(entry.functionName, journal.aliasName);
          const actualVersion = liveAlias?.functionVersion ?? null;
          const recordedVersion = currentState.services[entry.service]?.liveVersion ?? null;

          if (
            entry.candidateVersion === null ||
            actualVersion !== entry.candidateVersion ||
            recordedVersion !== entry.candidateVersion
          ) {
            const mismatchMsg = `State/alias split-brain detected during recovery of release ${journal.releaseId} on ${entry.functionName}: S3 current-state records v${recordedVersion ?? 'missing'} for ${journal.targetCommit}, while AWS alias "${journal.aliasName}" points to v${actualVersion ?? 'missing'} (expected candidate v${entry.candidateVersion ?? 'missing'}).`;
            const failedJournal: RecoveryJournal = {
              ...journal,
              status: 'RECOVERY_FAILED',
              failureReason: mismatchMsg,
              updatedAt: new Date().toISOString(),
            };
            await saveRecoveryJournal(this.store, failedJournal);
            throw new ReleaseStateMismatchError(mismatchMsg);
          }

          reconciledEntries.push({
            ...entry,
            promoted: true,
            rolledBack: false,
          });
        }

        const committedJournal: RecoveryJournal = {
          schemaVersion: journal.schemaVersion,
          releaseId: journal.releaseId,
          environment: journal.environment,
          baseCommit: journal.baseCommit,
          targetCommit: journal.targetCommit,
          aliasName: journal.aliasName,
          status: 'COMMITTED',
          startedAt: journal.startedAt,
          updatedAt: new Date().toISOString(),
          entries: reconciledEntries,
        };
        await saveRecoveryJournal(this.store, committedJournal);
        return committedJournal;
      }

      if (currentState.lastSuccessfulCommit !== journal.baseCommit) {
        const staleMsg = `Refusing recovery of release "${journal.releaseId}" (baseCommit=${journal.baseCommit ?? 'null'}): S3 current-state already points to commit "${currentState.lastSuccessfulCommit ?? 'null'}" (release "${currentState.lastReleaseId ?? 'none'}").`;
        const failedJournal: RecoveryJournal = {
          ...journal,
          status: 'RECOVERY_FAILED',
          failureReason: staleMsg,
          updatedAt: new Date().toISOString(),
        };
        await saveRecoveryJournal(this.store, failedJournal);
        throw new ReleaseStateMismatchError(staleMsg);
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
        let entry = entries[idx]!;
        const liveAlias = await this.lambda.getAlias(entry.functionName, journal.aliasName);
        const actualVersion = liveAlias?.functionVersion ?? null;

        // Detect live alias movement even when the process crashed after UpdateAlias/CreateAlias
        // and before persisting `promoted=true` to the S3 recovery journal.
        const aliasOnCandidate =
          entry.candidateVersion !== null && actualVersion === entry.candidateVersion;
        const aliasOnPrevious = actualVersion === entry.previousLiveVersion;

        if (!aliasOnCandidate && !aliasOnPrevious) {
          throw new ReleaseStateMismatchError(
            `Cannot reconcile ${entry.functionName}:${journal.aliasName} during rollback: actual version "${actualVersion ?? 'missing'}" matches neither previousLiveVersion "${entry.previousLiveVersion ?? 'missing'}" nor candidateVersion "${entry.candidateVersion ?? 'missing'}".`,
          );
        }

        if (aliasOnCandidate && !entry.promoted) {
          entry = {
            ...entry,
            promoted: true,
          };
          entries[idx] = entry;
        }

        if (!entry.promoted && aliasOnPrevious) {
          continue;
        }

        if (aliasOnPrevious && entry.promoted) {
          if (!entry.rolledBack) {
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
          continue;
        }

        if (entry.previousLiveVersion === null) {
          throw new Error(
            `Cannot automatically roll back ${entry.functionName}: no previousLiveVersion existed prior to release ${journal.releaseId}.`,
          );
        }

        await this.lambda.updateAlias(
          entry.functionName,
          journal.aliasName,
          entry.previousLiveVersion,
          `Compensating rollback from failed release ${journal.releaseId}`,
        );

        const verifiedAlias = await this.lambda.getAlias(entry.functionName, journal.aliasName);
        if (!verifiedAlias || verifiedAlias.functionVersion !== entry.previousLiveVersion) {
          throw new Error(
            `Rollback verification failed for ${entry.functionName}: expected alias "${journal.aliasName}" -> v${entry.previousLiveVersion}, got v${verifiedAlias?.functionVersion ?? 'missing'}.`,
          );
        }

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
      try {
        await saveRecoveryJournal(this.store, failedJournal);
      } catch {
        // Best-effort journal persistence.
      }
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
