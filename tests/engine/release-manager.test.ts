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
  loadRecoveryJournal,
  saveRecoveryJournal,
  StaleDeploymentPlanError,
} from '../../engine/release/state-store';
import type { BuildManifest } from '../../engine/types';

describe('engine/release ReleaseManager', () => {
  const repoRoot = process.cwd();
  let sharedManifest: BuildManifest;
  let tmpBuildDir: string;

  beforeAll(async () => {
    tmpBuildDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leandeploy-rel-'));
    sharedManifest = await runBuildPipeline({
      repoRoot,
      mode: 'intelligent',
      outputDir: tmpBuildDir,
      reuseCache: false,
      runChecks: false,
      changedFilesOverride: ['packages/shared/text.ts'],
      targetCommit: 'commit-shared-v2',
    });
  }, 20_000);

  it('establishes verified initial baseline v1 and executes a selective release to v2', async () => {
    const lambda = new InMemoryLambdaAdapter();
    const store = new InMemoryStateStoreAdapter();
    const manager = new ReleaseManager(lambda, store);

    const beforeInit = await manager.discoverLiveState('live');
    expect(beforeInit.every((s) => s.liveAliasVersion === null)).toBe(true);

    const baselineState = await manager.initializeBaselineRelease({
      environment: 'dev',
      baselineCommit: 'commit-init-v1',
    });

    expect(baselineState.lastSuccessfulCommit).toBe('commit-init-v1');
    expect(baselineState.services['image-service']?.liveVersion).toBe('1');
    expect(baselineState.services['text-service']?.liveVersion).toBe('1');
    expect(baselineState.services['utility-service']?.liveVersion).toBe('1');

    const result = await manager.executeRelease({
      environment: 'dev',
      manifest: sharedManifest,
      repoRoot,
      uploadArtifactsToS3: true,
      expectedBaseCommit: 'commit-init-v1',
    });

    expect(result.status).toBe('COMMITTED');
    expect(result.promotedServices).toEqual(['text-service', 'utility-service']);
    expect(result.state.lastSuccessfulCommit).toBe('commit-shared-v2');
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
      baselineCommit: 'commit-init-v1',
    });

    lambda.failCandidateSmokeFor.add('leandeploy-text-service:2');

    const result = await manager.executeRelease({
      environment: 'dev',
      manifest: sharedManifest,
      repoRoot,
      expectedBaseCommit: 'commit-init-v1',
    });

    expect(result.status).toBe('ABORTED_PRE_PROMOTION');
    expect(result.promotedServices).toEqual([]);
    expect(result.state.lastSuccessfulCommit).toBe('commit-init-v1');
    expect((await lambda.getAlias('leandeploy-text-service', 'live'))?.functionVersion).toBe('1');
    expect((await lambda.getAlias('leandeploy-utility-service', 'live'))?.functionVersion).toBe('1');
  });

  it('performs automatic compensating rollback on partial alias promotion failure', async () => {
    const lambda = new InMemoryLambdaAdapter();
    const store = new InMemoryStateStoreAdapter();
    const manager = new ReleaseManager(lambda, store);

    await manager.initializeBaselineRelease({
      environment: 'dev',
      baselineCommit: 'commit-init-v1',
    });

    // text-service promotes to v2, then utility-service alias update fails!
    lambda.failAliasUpdateFor.add('leandeploy-utility-service:2');

    const result = await manager.executeRelease({
      environment: 'dev',
      manifest: sharedManifest,
      repoRoot,
      expectedBaseCommit: 'commit-init-v1',
    });

    expect(result.status).toBe('ROLLED_BACK');
    expect(result.promotedServices).toEqual(['text-service']);
    expect(result.rolledBackServices).toEqual(['text-service']);
    expect(result.state.lastSuccessfulCommit).toBe('commit-init-v1');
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
      baselineCommit: 'commit-init-v1',
    });

    lambda.failLiveVerifyFor.add('leandeploy-utility-service:2');

    const result = await manager.executeRelease({
      environment: 'dev',
      manifest: sharedManifest,
      repoRoot,
      expectedBaseCommit: 'commit-init-v1',
    });

    expect(result.status).toBe('ROLLED_BACK');
    expect(result.promotedServices).toEqual(['text-service', 'utility-service']);
    expect([...result.rolledBackServices].sort()).toEqual(['text-service', 'utility-service']);
    expect(result.state.lastSuccessfulCommit).toBe('commit-init-v1');
    expect((await lambda.getAlias('leandeploy-text-service', 'live'))?.functionVersion).toBe('1');
    expect((await lambda.getAlias('leandeploy-utility-service', 'live'))?.functionVersion).toBe('1');
  });

  it('recovers an interrupted release from its S3 recovery journal', async () => {
    const lambda = new InMemoryLambdaAdapter();
    const store = new InMemoryStateStoreAdapter();
    const manager = new ReleaseManager(lambda, store);

    await manager.initializeBaselineRelease({
      environment: 'dev',
      baselineCommit: 'commit-init-v1',
    });

    // Simulate a process crash mid-promotion after text-service moved from v1 -> v2.
    await lambda.updateAlias('leandeploy-text-service', 'live', '2');
    await saveRecoveryJournal(store, {
      schemaVersion: '1.0',
      releaseId: 'rel-crashed-01',
      environment: 'dev',
      baseCommit: 'commit-init-v1',
      targetCommit: 'commit-shared-v2',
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

  it('rejects stale deployment plans and concurrent locked releases', async () => {
    const lambda = new InMemoryLambdaAdapter();
    const store = new InMemoryStateStoreAdapter();
    const manager = new ReleaseManager(lambda, store);

    await manager.initializeBaselineRelease({
      environment: 'dev',
      baselineCommit: 'commit-newer-v2',
    });

    await expect(
      manager.executeRelease({
        environment: 'dev',
        manifest: sharedManifest,
        repoRoot,
        expectedBaseCommit: 'commit-older-v1',
      }),
    ).rejects.toThrow(StaleDeploymentPlanError);

    await acquireDeploymentLock(store, 'dev', 'other-active-release', 60_000);
    await expect(
      manager.executeRelease({
        environment: 'dev',
        manifest: sharedManifest,
        repoRoot,
        expectedBaseCommit: 'commit-newer-v2',
      }),
    ).rejects.toThrow(DeploymentLockError);
  });

  it('enforces lock and stale-plan rejection even on NO_OP (0-service) releases', async () => {
    const lambda = new InMemoryLambdaAdapter();
    const store = new InMemoryStateStoreAdapter();
    const manager = new ReleaseManager(lambda, store);

    await manager.initializeBaselineRelease({
      environment: 'dev',
      baselineCommit: 'commit-newer-v2',
    });

    const noOpManifest: BuildManifest = {
      ...sharedManifest,
      gitCommit: 'commit-docs-v3',
      services: sharedManifest.services.map((s) => ({ ...s, status: 'skipped' })),
      actualMeasurements: {
        ...sharedManifest.actualMeasurements,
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
        expectedBaseCommit: 'commit-older-v1',
      }),
    ).rejects.toThrow(StaleDeploymentPlanError);
  });
});
