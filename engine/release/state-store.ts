import type { DeploymentLock, DeploymentState, RecoveryJournal, S3StateStoreAdapter } from './types';

export function getStateObjectKey(environment: string): string {
  return `state/deployments/${environment}/current-state.json`;
}

export function getJournalObjectKey(environment: string, releaseId: string): string {
  return `state/deployments/${environment}/recovery-journal/${releaseId}.json`;
}

export function getLockObjectKey(environment: string): string {
  return `state/deployments/${environment}/lock.json`;
}

export function createEmptyDeploymentState(environment: string): DeploymentState {
  return {
    schemaVersion: '1.0',
    environment,
    lastSuccessfulCommit: null,
    lastReleaseId: null,
    updatedAt: new Date().toISOString(),
    services: {},
  };
}

export class DeploymentLockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeploymentLockError';
  }
}

export class StaleDeploymentPlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StaleDeploymentPlanError';
  }
}

export async function acquireDeploymentLock(
  store: S3StateStoreAdapter,
  environment: string,
  releaseId: string,
  ttlMs = 120_000,
): Promise<DeploymentLock> {
  const lockKey = getLockObjectKey(environment);
  const now = new Date();
  const lock: DeploymentLock = {
    releaseId,
    acquiredAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + ttlMs).toISOString(),
    holder: `${process.pid}@${process.platform}`,
  };

  const created = await store.putJsonIfAbsent(lockKey, lock);
  if (created) {
    return lock;
  }

  const existing = await store.getJson<DeploymentLock>(lockKey);
  if (existing && Date.parse(existing.expiresAt) > Date.now()) {
    throw new DeploymentLockError(
      `Deployment lock already held for environment "${environment}" by release "${existing.releaseId}" until ${existing.expiresAt}.`,
    );
  }

  // Expired lease lock: reclaim cleanly and serialize.
  await store.deleteObject(lockKey);
  const reclaimed = await store.putJsonIfAbsent(lockKey, lock);
  if (!reclaimed) {
    throw new DeploymentLockError(
      `Concurrent deployment acquired lock for environment "${environment}" during stale lock cleanup.`,
    );
  }
  return lock;
}

export async function releaseDeploymentLock(
  store: S3StateStoreAdapter,
  environment: string,
  releaseId: string,
): Promise<void> {
  const lockKey = getLockObjectKey(environment);
  const existing = await store.getJson<DeploymentLock>(lockKey);
  if (existing && existing.releaseId === releaseId) {
    await store.deleteObject(lockKey);
  }
}

export async function loadDeploymentState(
  store: S3StateStoreAdapter,
  environment: string,
): Promise<DeploymentState> {
  const existing = await store.getJson<DeploymentState>(getStateObjectKey(environment));
  return existing ?? createEmptyDeploymentState(environment);
}

export async function saveDeploymentState(
  store: S3StateStoreAdapter,
  state: DeploymentState,
): Promise<void> {
  await store.putJson(getStateObjectKey(state.environment), state);
}

export async function saveRecoveryJournal(
  store: S3StateStoreAdapter,
  journal: RecoveryJournal,
): Promise<void> {
  await store.putJson(getJournalObjectKey(journal.environment, journal.releaseId), journal);
}

export async function loadRecoveryJournal(
  store: S3StateStoreAdapter,
  environment: string,
  releaseId: string,
): Promise<RecoveryJournal | null> {
  return store.getJson<RecoveryJournal>(getJournalObjectKey(environment, releaseId));
}
