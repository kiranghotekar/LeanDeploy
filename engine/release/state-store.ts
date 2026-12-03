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

export class ReleaseValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReleaseValidationError';
  }
}

export class ReleaseStateMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReleaseStateMismatchError';
  }
}

export class StateCommitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StateCommitError';
  }
}

/**
 * Acquires a conservative serialized deployment lock in S3 using conditional PutObject
 * (`IfNoneMatch: "*"`). Never automatically takes over an existing lock (even if expired)
 * while an earlier process might still be active; requires explicit manual verification and
 * `manualClearDeploymentLock` if a prior runner crashed.
 */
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
  if (existing) {
    const expiredNote =
      Date.parse(existing.expiresAt) <= Date.now()
        ? ' (TTL elapsed, but automatic takeover is disabled for safety)'
        : '';
    throw new DeploymentLockError(
      `Deployment lock already held for environment "${environment}" by release "${existing.releaseId}" (holder=${existing.holder}, acquired=${existing.acquiredAt}, expires=${existing.expiresAt})${expiredNote}. Verify no deployment process is running, recover any incomplete journal, then run release-unlock manually.`,
    );
  }

  throw new DeploymentLockError(
    `Concurrent deployment lock contention detected for environment "${environment}".`,
  );
}

/**
 * Manually clears a stale/orphaned deployment lock after verifying no process is active
 * and any interrupted recovery journal has been reconciled.
 */
export async function manualClearDeploymentLock(options: {
  readonly store: S3StateStoreAdapter;
  readonly environment: string;
  readonly expectedReleaseId: string;
  readonly confirmInactive: boolean;
}): Promise<boolean> {
  if (!options.confirmInactive) {
    throw new DeploymentLockError(
      'Refusing to clear deployment lock without explicit confirmInactive=true confirmation.',
    );
  }

  const lockKey = getLockObjectKey(options.environment);
  const existing = await options.store.getJson<DeploymentLock>(lockKey);
  if (!existing) {
    return false;
  }

  if (existing.releaseId !== options.expectedReleaseId) {
    throw new DeploymentLockError(
      `Lock releaseId mismatch: expected "${options.expectedReleaseId}", found "${existing.releaseId}".`,
    );
  }

  await options.store.deleteObject(lockKey);
  return true;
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
