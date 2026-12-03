import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { runBuildPipeline } from '../../engine/pipeline/builder';
import {
  InMemoryLambdaAdapter,
  InMemoryStateStoreAdapter,
} from '../../engine/release/in-memory-adapters';
import { ReleaseManager } from '../../engine/release/release-manager';
import {
  acquireDeploymentLock,
  DeploymentLockError,
  getJournalObjectKey,
  getLockObjectKey,
  loadRecoveryJournal,
  manualClearDeploymentLock,
  ReleaseStateMismatchError,
  ReleaseValidationError,
  saveRecoveryJournal,
  StaleDeploymentPlanError,
  StateCommitError,
} from '../../engine/release/state-store';
import type { BuildManifest } from '../../engine/types';

const SHA_V1 = '1111111111111111111111111111111111111111';
const SHA_V2 = '2222222222222222222222222222222222222222';
const SHA_V3 = '3333333333333333333333333333333333333333';

describe('engine/release ReleaseManager', () => {
  const repoRoot = process.cwd();
  let trustedSharedManifest: BuildManifest;
  let simulatedManifest: BuildManifest;
  let tmpBuildDir: string;

  beforeAll(async () => {
    tmpBuildDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leandeploy-rel-'));
    const built = await runBuildPipeline({
      repoRoot,
      mode: 'intelligent',
      outputDir: tmpBuildDir,
      reuseCache: false,
      runChecks: false,
      changedFilesOverride: ['packages/shared/text.ts'],
      baseCommit: SHA_V1,
      targetCommit: SHA_V2,
    });
    simulatedManifest = built;
    trustedSharedManifest = {
      ...built,
      provenance: {
        sourceType: 'trusted-source-metadata',
        targetCommit: SHA_V2,
        baseCommit: SHA_V1,
        sourceArchiveSha256: 'a'.repeat(64),
        gitCleanVerified: true,
      },
      plan: built.plan
        ? {
            ...built.plan,
            baseCommit: SHA_V1,
            targetCommit: SHA_V2,
          }
        : undefined,
    };
  }, 20_000);

  it('establishes verified initial baseline v1 and executes a selective release to v2', async () => {
    const lambda = new InMemoryLambdaAdapter();
    const store = new InMemoryStateStoreAdapter();
    const manager = new ReleaseManager(lambda, store);

    const beforeInit = await manager.discoverLiveState('live');
    expect(beforeInit.every((s) => s.liveAliasVersion === null)).toBe(true);

    const baselineState = await manager.initializeBaselineRelease({
      environment: 'dev',
      baselineCommit: SHA_V1,
    });

    expect(baselineState.lastSuccessfulCommit).toBe(SHA_V1);
    expect(baselineState.services['image-service']?.liveVersion).toBe('1');
    expect(baselineState.services['text-service']?.liveVersion).toBe('1');
    expect(baselineState.services['utility-service']?.liveVersion).toBe('1');

    const result = await manager.executeRelease({
      environment: 'dev',
      manifest: trustedSharedManifest,
      repoRoot,
      uploadArtifactsToS3: true,
    });

    expect(result.status).toBe('COMMITTED');
    expect(result.promotedServices).toEqual(['text-service', 'utility-service']);
    expect(result.state.lastSuccessfulCommit).toBe(SHA_V2);
    expect(result.state.services['text-service']?.liveVersion).toBe('2');
    expect(result.state.services['text-service']?.previousVersion).toBe('1');
    expect(result.state.services['utility-service']?.liveVersion).toBe('2');
    expect(result.state.services['image-service']?.liveVersion).toBe('1');
    expect(store.binaryArtifacts.size).toBe(2);
  });

  it('aborts pre-promotion without modifying live aliases when candidate smoke test fails', async () => {
    const lambda = new InMemoryLambdaAdapter();
    const store = new InMemoryStateStoreAdapter();
    const manager = new ReleaseManager(lambda, store);

    await manager.initializeBaselineRelease({
      environment: 'dev',
      baselineCommit: SHA_V1,
    });

    lambda.failCandidateSmokeFor.add('leandeploy-text-service:2');

    const result = await manager.executeRelease({
      environment: 'dev',
      manifest: trustedSharedManifest,
      repoRoot,
    });

    expect(result.status).toBe('ABORTED_PRE_PROMOTION');
    expect(result.promotedServices).toEqual([]);
    expect(result.state.lastSuccessfulCommit).toBe(SHA_V1);
    expect((await lambda.getAlias('leandeploy-text-service', 'live'))?.functionVersion).toBe('1');
    expect((await lambda.getAlias('leandeploy-utility-service', 'live'))?.functionVersion).toBe('1');
  });

  it('performs automatic compensating rollback on partial alias promotion failure', async () => {
    const lambda = new InMemoryLambdaAdapter();
    const store = new InMemoryStateStoreAdapter();
    const manager = new ReleaseManager(lambda, store);

    await manager.initializeBaselineRelease({
      environment: 'dev',
      baselineCommit: SHA_V1,
    });

    lambda.failAliasUpdateFor.add('leandeploy-utility-service:2');

    const result = await manager.executeRelease({
      environment: 'dev',
      manifest: trustedSharedManifest,
      repoRoot,
    });

    expect(result.status).toBe('ROLLED_BACK');
    expect(result.promotedServices).toEqual(['text-service']);
    expect(result.rolledBackServices).toEqual(['text-service']);
    expect(result.state.lastSuccessfulCommit).toBe(SHA_V1);
    expect((await lambda.getAlias('leandeploy-text-service', 'live'))?.functionVersion).toBe('1');
    expect((await lambda.getAlias('leandeploy-utility-service', 'live'))?.functionVersion).toBe('1');
    expect(result.journal?.status).toBe('ROLLED_BACK');
  });

  it('automatically restores all promoted aliases after failed post-promotion live verification', async () => {
    const lambda = new InMemoryLambdaAdapter();
    const store = new InMemoryStateStoreAdapter();
    const manager = new ReleaseManager(lambda, store);

    await manager.initializeBaselineRelease({
      environment: 'dev',
      baselineCommit: SHA_V1,
    });

    lambda.failLiveVerifyFor.add('leandeploy-utility-service:2');

    const result = await manager.executeRelease({
      environment: 'dev',
      manifest: trustedSharedManifest,
      repoRoot,
    });

    expect(result.status).toBe('ROLLED_BACK');
    expect(result.promotedServices).toEqual(['text-service', 'utility-service']);
    expect([...result.rolledBackServices].sort()).toEqual(['text-service', 'utility-service']);
    expect(result.state.lastSuccessfulCommit).toBe(SHA_V1);
    expect((await lambda.getAlias('leandeploy-text-service', 'live'))?.functionVersion).toBe('1');
    expect((await lambda.getAlias('leandeploy-utility-service', 'live'))?.functionVersion).toBe('1');
  });

  it('recovers an interrupted release from its S3 recovery journal', async () => {
    const lambda = new InMemoryLambdaAdapter();
    const store = new InMemoryStateStoreAdapter();
    const manager = new ReleaseManager(lambda, store);

    await manager.initializeBaselineRelease({
      environment: 'dev',
      baselineCommit: SHA_V1,
    });

    await lambda.updateAlias('leandeploy-text-service', 'live', '2');
    await saveRecoveryJournal(store, {
      schemaVersion: '1.0',
      releaseId: 'rel-crashed-01',
      environment: 'dev',
      baseCommit: SHA_V1,
      targetCommit: SHA_V2,
      aliasName: 'live',
      status: 'PROMOTING',
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      entries: [
        {
          service: 'text-service',
          functionName: 'leandeploy-text-service',
          previousLiveVersion: '1',
          candidateVersion: '2',
          promoted: true,
          rolledBack: false,
        },
        {
          service: 'utility-service',
          functionName: 'leandeploy-utility-service',
          previousLiveVersion: '1',
          candidateVersion: '2',
          promoted: false,
          rolledBack: false,
        },
      ],
    });

    const recovered = await manager.recoverInterruptedRelease('dev', 'rel-crashed-01');
    expect(recovered.status).toBe('ROLLED_BACK');
    expect((await lambda.getAlias('leandeploy-text-service', 'live'))?.functionVersion).toBe('1');

    const storedJournal = await loadRecoveryJournal(store, 'dev', 'rel-crashed-01');
    expect(storedJournal?.status).toBe('ROLLED_BACK');
    expect(getJournalObjectKey('dev', 'rel-crashed-01')).toContain('recovery-journal');
  });

  it('rejects simulated provenance, missing baselines, corrupted ZIPs, and non-SHA baseline commits', async () => {
    const lambda = new InMemoryLambdaAdapter();
    const store = new InMemoryStateStoreAdapter();
    const manager = new ReleaseManager(lambda, store);

    await expect(
      manager.initializeBaselineRelease({
        environment: 'dev',
        baselineCommit: 'unknown',
      }),
    ).rejects.toThrow(ReleaseValidationError);

    // Real release must reject simulated-override provenance
    await expect(
      manager.executeRelease({
        environment: 'dev',
        manifest: simulatedManifest,
        repoRoot,
      }),
    ).rejects.toThrow(ReleaseValidationError);

    // Real release must reject missing initial baseline in S3 state
    await expect(
      manager.executeRelease({
        environment: 'dev',
        manifest: trustedSharedManifest,
        repoRoot,
      }),
    ).rejects.toThrow(StaleDeploymentPlanError);

    await manager.initializeBaselineRelease({
      environment: 'dev',
      baselineCommit: SHA_V1,
    });

    // Tampered ZIP SHA-256 must fail before any Lambda code update
    const tamperedManifest: BuildManifest = {
      ...trustedSharedManifest,
      services: trustedSharedManifest.services.map((s) =>
        s.service === 'text-service' ? { ...s, zipSha256: '0'.repeat(64) } : s,
      ),
    };
    await expect(
      manager.executeRelease({
        environment: 'dev',
        manifest: tamperedManifest,
        repoRoot,
      }),
    ).rejects.toThrow(/Artifact ZIP SHA-256 mismatch/);
  });

  it('detects live-alias vs persisted-state drift before updating any code', async () => {
    const lambda = new InMemoryLambdaAdapter();
    const store = new InMemoryStateStoreAdapter();
    const manager = new ReleaseManager(lambda, store);

    await manager.initializeBaselineRelease({
      environment: 'dev',
      baselineCommit: SHA_V1,
    });

    // External manual mutation moves text-service:live out from under persisted state
    await lambda.updateAlias('leandeploy-text-service', 'live', '99');

    await expect(
      manager.executeRelease({
        environment: 'dev',
        manifest: trustedSharedManifest,
        repoRoot,
      }),
    ).rejects.toThrow(ReleaseStateMismatchError);
  });

  it('refuses automatic takeover of expired locks and supports conservative manual unlock', async () => {
    const lambda = new InMemoryLambdaAdapter();
    const store = new InMemoryStateStoreAdapter();
    const manager = new ReleaseManager(lambda, store);

    await manager.initializeBaselineRelease({
      environment: 'dev',
      baselineCommit: SHA_V1,
    });

    // Write an ALREADY-EXPIRED lock (ttlMs = -1000); automatic takeover must still refuse!
    await acquireDeploymentLock(store, 'dev', 'stalled-release-99', -1_000);

    await expect(
      manager.executeRelease({
        environment: 'dev',
        manifest: trustedSharedManifest,
        repoRoot,
      }),
    ).rejects.toThrow(DeploymentLockError);

    // Manual unlock requires confirmInactive=true and matching releaseId
    await expect(
      manualClearDeploymentLock({
        store,
        environment: 'dev',
        expectedReleaseId: 'stalled-release-99',
        confirmInactive: false,
      }),
    ).rejects.toThrow(DeploymentLockError);

    const cleared = await manualClearDeploymentLock({
      store,
      environment: 'dev',
      expectedReleaseId: 'stalled-release-99',
      confirmInactive: true,
    });
    expect(cleared).toBe(true);
    expect(await store.getJson(getLockObjectKey('dev'))).toBeNull();
  });

  it('handles S3 state-commit failure and rollback failure without falsely reporting ROLLED_BACK', async () => {
    const lambda = new InMemoryLambdaAdapter();
    const innerStore = new InMemoryStateStoreAdapter();
    let failStateSave = false;
    const flakyStore = {
      getJson: innerStore.getJson.bind(innerStore),
      putJsonIfAbsent: innerStore.putJsonIfAbsent.bind(innerStore),
      deleteObject: innerStore.deleteObject.bind(innerStore),
      putArtifactBuffer: innerStore.putArtifactBuffer.bind(innerStore),
      async putJson(key: string, value: unknown): Promise<void> {
        if (failStateSave && key.endsWith('current-state.json')) {
          throw new Error('Simulated S3 PutObject failure during state commit');
        }
        await innerStore.putJson(key, value);
      },
    };

    const manager = new ReleaseManager(lambda, flakyStore);
    await manager.initializeBaselineRelease({
      environment: 'dev',
      baselineCommit: SHA_V1,
    });

    failStateSave = true;
    await expect(
      manager.executeRelease({
        releaseId: 'rel-state-fail',
        environment: 'dev',
        manifest: trustedSharedManifest,
        repoRoot,
      }),
    ).rejects.toThrow(StateCommitError);

    const stateFailJournal = await loadRecoveryJournal(innerStore, 'dev', 'rel-state-fail');
    expect(stateFailJournal?.status).toBe('STATE_COMMIT_FAILED');

    // Now test rollback failure recording RECOVERY_FAILED instead of ROLLED_BACK
    failStateSave = false;
    const lambda2 = new InMemoryLambdaAdapter();
    const store2 = new InMemoryStateStoreAdapter();
    const manager2 = new ReleaseManager(lambda2, store2);
    await manager2.initializeBaselineRelease({
      environment: 'dev',
      baselineCommit: SHA_V1,
    });

    lambda2.failLiveVerifyFor.add('leandeploy-utility-service:2');
    lambda2.failAliasUpdateFor.add('leandeploy-text-service:1');

    await expect(
      manager2.executeRelease({
        releaseId: 'rel-rb-fail',
        environment: 'dev',
        manifest: trustedSharedManifest,
        repoRoot,
      }),
    ).rejects.toThrow(/Simulated alias promotion failure/);

    const rbFailJournal = await loadRecoveryJournal(store2, 'dev', 'rel-rb-fail');
    expect(rbFailJournal?.status).toBe('RECOVERY_FAILED');
  });

  it('rejects stale plans including on NO_OP releases', async () => {
    const lambda = new InMemoryLambdaAdapter();
    const store = new InMemoryStateStoreAdapter();
    const manager = new ReleaseManager(lambda, store);

    await manager.initializeBaselineRelease({
      environment: 'dev',
      baselineCommit: SHA_V2,
    });

    const noOpManifest: BuildManifest = {
      ...trustedSharedManifest,
      gitCommit: SHA_V3,
      plan: trustedSharedManifest.plan
        ? {
            ...trustedSharedManifest.plan,
            baseCommit: SHA_V1,
            targetCommit: SHA_V3,
            summary: {
              selectedCount: 0,
              skippedCount: 3,
              selectedServiceNames: [],
              skippedServiceNames: ['image-service', 'text-service', 'utility-service'],
            },
          }
        : undefined,
      services: trustedSharedManifest.services.map((s) => ({ ...s, status: 'skipped' })),
      actualMeasurements: {
        ...trustedSharedManifest.actualMeasurements,
        servicesBuiltCount: 0,
        servicesReusedCount: 0,
        servicesSkippedCount: 3,
      },
    };

    await expect(
      manager.executeRelease({
        environment: 'dev',
        manifest: noOpManifest,
        repoRoot,
      }),
    ).rejects.toThrow(StaleDeploymentPlanError);
  });

  it('reconciles live aliases promoted before crash even when promoted=false in persisted recovery journal', async () => {
    const lambda = new InMemoryLambdaAdapter();
    const store = new InMemoryStateStoreAdapter();
    const manager = new ReleaseManager(lambda, store);

    await manager.initializeBaselineRelease({
      environment: 'dev',
      baselineCommit: SHA_V1,
    });

    // Simulate candidate publishing + live promotion of BOTH services on AWS,
    // where the process crashed BEFORE persisting promoted=true for utility-service
    // (or before persisting promoted=true for any entry).
    await lambda.updateAlias('leandeploy-text-service', 'live', '2');
    await lambda.updateAlias('leandeploy-utility-service', 'live', '2');

    await saveRecoveryJournal(store, {
      schemaVersion: '1.0',
      releaseId: 'rel-crashed-before-journal',
      environment: 'dev',
      baseCommit: SHA_V1,
      targetCommit: SHA_V2,
      aliasName: 'live',
      status: 'PROMOTING',
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      entries: [
        {
          service: 'text-service',
          functionName: 'leandeploy-text-service',
          previousLiveVersion: '1',
          candidateVersion: '2',
          promoted: false,
          rolledBack: false,
        },
        {
          service: 'utility-service',
          functionName: 'leandeploy-utility-service',
          previousLiveVersion: '1',
          candidateVersion: '2',
          promoted: false,
          rolledBack: false,
        },
      ],
    });

    const recovered = await manager.recoverInterruptedRelease('dev', 'rel-crashed-before-journal');
    expect(recovered.status).toBe('ROLLED_BACK');
    expect((await lambda.getAlias('leandeploy-text-service', 'live'))?.functionVersion).toBe('1');
    expect((await lambda.getAlias('leandeploy-utility-service', 'live'))?.functionVersion).toBe('1');
    expect(recovered.entries.every((e) => e.promoted && e.rolledBack)).toBe(true);
  });

  it('reconciles interrupted rollback idempotently and refuses unexpected out-of-band alias drift', async () => {
    const lambda = new InMemoryLambdaAdapter();
    const store = new InMemoryStateStoreAdapter();
    const manager = new ReleaseManager(lambda, store);

    await manager.initializeBaselineRelease({
      environment: 'dev',
      baselineCommit: SHA_V1,
    });

    // Case 1: Alias was already rolled back on AWS before rolledBack=true was written to journal.
    await lambda.updateAlias('leandeploy-utility-service', 'live', '2');
    await saveRecoveryJournal(store, {
      schemaVersion: '1.0',
      releaseId: 'rel-mid-rollback',
      environment: 'dev',
      baseCommit: SHA_V1,
      targetCommit: SHA_V2,
      aliasName: 'live',
      status: 'ROLLING_BACK',
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      entries: [
        {
          service: 'text-service',
          functionName: 'leandeploy-text-service',
          previousLiveVersion: '1',
          candidateVersion: '2',
          promoted: true,
          rolledBack: false,
        },
        {
          service: 'utility-service',
          functionName: 'leandeploy-utility-service',
          previousLiveVersion: '1',
          candidateVersion: '2',
          promoted: true,
          rolledBack: false,
        },
      ],
    });

    const recovered = await manager.recoverInterruptedRelease('dev', 'rel-mid-rollback');
    expect(recovered.status).toBe('ROLLED_BACK');
    expect((await lambda.getAlias('leandeploy-utility-service', 'live'))?.functionVersion).toBe('1');
    expect(recovered.entries.every((e) => e.rolledBack)).toBe(true);

    // Case 2: Out-of-band version '99' on AWS must fail recovery with ReleaseStateMismatchError.
    await lambda.updateAlias('leandeploy-text-service', 'live', '99');
    await saveRecoveryJournal(store, {
      schemaVersion: '1.0',
      releaseId: 'rel-drift-during-recovery',
      environment: 'dev',
      baseCommit: SHA_V1,
      targetCommit: SHA_V2,
      aliasName: 'live',
      status: 'PROMOTING',
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      entries: [
        {
          service: 'text-service',
          functionName: 'leandeploy-text-service',
          previousLiveVersion: '1',
          candidateVersion: '2',
          promoted: false,
          rolledBack: false,
        },
      ],
    });

    await expect(
      manager.recoverInterruptedRelease('dev', 'rel-drift-during-recovery'),
    ).rejects.toThrow(ReleaseStateMismatchError);
    const failedJournal = await loadRecoveryJournal(store, 'dev', 'rel-drift-during-recovery');
    expect(failedJournal?.status).toBe('RECOVERY_FAILED');
    expect((await lambda.getAlias('leandeploy-text-service', 'live'))?.functionVersion).toBe('99');
  });

  it('reconciles forward to COMMITTED without rolling back when current-state.json succeeded but COMMITTED journal update failed', async () => {
    const lambda = new InMemoryLambdaAdapter();
    const innerStore = new InMemoryStateStoreAdapter();
    let failCommittedJournalSave = true;

    const flakyJournalStore = {
      getJson: innerStore.getJson.bind(innerStore),
      putJsonIfAbsent: innerStore.putJsonIfAbsent.bind(innerStore),
      deleteObject: innerStore.deleteObject.bind(innerStore),
      putArtifactBuffer: innerStore.putArtifactBuffer.bind(innerStore),
      async putJson(key: string, value: unknown): Promise<void> {
        if (
          failCommittedJournalSave &&
          key === getJournalObjectKey('dev', 'rel-journal-commit-fail') &&
          typeof value === 'object' &&
          value !== null &&
          (value as { status?: string }).status === 'COMMITTED'
        ) {
          throw new Error('Simulated S3 failure when writing final COMMITTED recovery journal');
        }
        await innerStore.putJson(key, value);
      },
    };

    const manager = new ReleaseManager(lambda, flakyJournalStore);
    await manager.initializeBaselineRelease({
      environment: 'dev',
      baselineCommit: SHA_V1,
    });

    await expect(
      manager.executeRelease({
        releaseId: 'rel-journal-commit-fail',
        environment: 'dev',
        manifest: trustedSharedManifest,
        repoRoot,
      }),
    ).rejects.toThrow(StateCommitError);

    // S3 current-state.json is already updated to SHA_V2 / v2, while journal stayed PROMOTING.
    const persistedState = await innerStore.getJson<{ lastSuccessfulCommit: string; lastReleaseId: string }>(
      'state/deployments/dev/current-state.json',
    );
    expect(persistedState?.lastSuccessfulCommit).toBe(SHA_V2);
    expect(persistedState?.lastReleaseId).toBe('rel-journal-commit-fail');
    expect((await loadRecoveryJournal(innerStore, 'dev', 'rel-journal-commit-fail'))?.status).toBe(
      'PROMOTING',
    );

    // Clear transient S3 fault and run recovery: must verify AWS aliases == v2 + S3 state == v2 and mark COMMITTED.
    failCommittedJournalSave = false;
    const recovered = await manager.recoverInterruptedRelease('dev', 'rel-journal-commit-fail');
    expect(recovered.status).toBe('COMMITTED');
    expect(recovered.failureReason).toBeUndefined();
    expect(recovered.entries.every((e) => e.promoted && !e.rolledBack)).toBe(true);
    expect((await lambda.getAlias('leandeploy-text-service', 'live'))?.functionVersion).toBe('2');
    expect((await lambda.getAlias('leandeploy-utility-service', 'live'))?.functionVersion).toBe('2');
  });

  it('refuses forward commit or silent rollback on split-brain mismatch between current-state.json and AWS aliases', async () => {
    const lambda = new InMemoryLambdaAdapter();
    const store = new InMemoryStateStoreAdapter();
    const manager = new ReleaseManager(lambda, store);

    await manager.initializeBaselineRelease({
      environment: 'dev',
      baselineCommit: SHA_V1,
    });

    // Simulate current-state.json committed at v2, text-service at v2, but utility-service alias still on v1 (split-brain).
    await lambda.updateAlias('leandeploy-text-service', 'live', '2');
    await store.putJson('state/deployments/dev/current-state.json', {
      schemaVersion: '1.0',
      environment: 'dev',
      lastSuccessfulCommit: SHA_V2,
      lastReleaseId: 'rel-split-brain',
      updatedAt: new Date().toISOString(),
      services: {
        'image-service': {
          service: 'image-service',
          functionName: 'leandeploy-image-service',
          liveVersion: '1',
          previousVersion: null,
          artifactZipSha256: 'hash1',
          updatedAt: new Date().toISOString(),
        },
        'text-service': {
          service: 'text-service',
          functionName: 'leandeploy-text-service',
          liveVersion: '2',
          previousVersion: '1',
          artifactZipSha256: 'hash2',
          updatedAt: new Date().toISOString(),
        },
        'utility-service': {
          service: 'utility-service',
          functionName: 'leandeploy-utility-service',
          liveVersion: '2',
          previousVersion: '1',
          artifactZipSha256: 'hash3',
          updatedAt: new Date().toISOString(),
        },
      },
    });
    await saveRecoveryJournal(store, {
      schemaVersion: '1.0',
      releaseId: 'rel-split-brain',
      environment: 'dev',
      baseCommit: SHA_V1,
      targetCommit: SHA_V2,
      aliasName: 'live',
      status: 'PROMOTING',
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      entries: [
        {
          service: 'text-service',
          functionName: 'leandeploy-text-service',
          previousLiveVersion: '1',
          candidateVersion: '2',
          promoted: true,
          rolledBack: false,
        },
        {
          service: 'utility-service',
          functionName: 'leandeploy-utility-service',
          previousLiveVersion: '1',
          candidateVersion: '2',
          promoted: false,
          rolledBack: false,
        },
      ],
    });

    await expect(manager.recoverInterruptedRelease('dev', 'rel-split-brain')).rejects.toThrow(
      ReleaseStateMismatchError,
    );
    expect((await loadRecoveryJournal(store, 'dev', 'rel-split-brain'))?.status).toBe(
      'RECOVERY_FAILED',
    );
    expect((await lambda.getAlias('leandeploy-text-service', 'live'))?.functionVersion).toBe('2');
    expect((await lambda.getAlias('leandeploy-utility-service', 'live'))?.functionVersion).toBe('1');
  });
});
