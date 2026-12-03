# Automated Failure Recovery & Ownership Boundary

## Non-Atomicity of Multi-Function Lambda Alias Updates

**Important Architectural Reality:** AWS Lambda provides atomic alias updates *within a single function*, **not across multiple Lambda functions**. There is no built-in distributed transaction across `leandeploy-image-service`, `leandeploy-text-service`, and `leandeploy-utility-service`.

If `text-service:live` updates from `v2 -> v3` and `utility-service:live` fails during promotion or post-promotion health verification, AWS leaves `text-service:live` on `v3` unless an external orchestrator compensates.

LeanDeploy solves this using a **S3-backed Release Saga + Recovery Journal** (`engine/release/release-manager.ts`).

## Release & Compensating Rollback Sequence

```mermaid
sequenceDiagram
    autonumber
    participant RM as Release Manager
    participant S3 as S3 State Store (ArtifactsBucket)
    participant L1 as text-service (Lambda)
    participant L2 as utility-service (Lambda)

    RM->>S3: PutObject lock.json (IfNoneMatch: *)
    RM->>S3: Read current-state.json & reject stale plans
    RM->>S3: Save recovery-journal (STARTED, prevLive=v2)

    RM->>L1: UpdateFunctionCode + PublishVersion (v3)
    RM->>L2: UpdateFunctionCode + PublishVersion (v3)
    RM->>S3: Update recovery-journal (CANDIDATES_PUBLISHED)

    RM->>L1: Invoke :3 (Smoke Test)
    RM->>L2: Invoke :3 (Smoke Test)
    Note over RM,L2: If any candidate smoke test fails, abort BEFORE touching :live aliases

    RM->>L1: UpdateAlias live -> v3
    RM->>S3: Checkpoint recovery-journal (text-service promoted=true)
    RM->>L2: UpdateAlias live -> v3
    RM->>S3: Checkpoint recovery-journal (utility-service promoted=true)

    RM->>L2: Invoke :live (Post-Promotion Health Check)
    L2-->>RM: Failure / FunctionError!

    RM->>S3: Update recovery-journal (ROLLING_BACK)
    RM->>L2: UpdateAlias live -> v2 (Compensating Rollback)
    RM->>L1: UpdateAlias live -> v2 (Compensating Rollback)
    RM->>S3: Update recovery-journal (ROLLED_BACK, baseline preserved at v2)
    RM->>S3: Delete lock.json
```

## Recovery Guarantees

1. **Serialized Execution via S3 Conditional Lease Lock:** `acquireDeploymentLock` writes `state/deployments/<env>/lock.json` using `PutObjectCommand` with `IfNoneMatch: '*'`. Concurrent releases fail immediately (`DeploymentLockError`), preventing race conditions. Expired locks are safely reclaimed after TTL expiry.
2. **Stale-Plan Rejection:** Before touching any Lambda function, `ReleaseManager` checks `plan.baseCommit === currentState.lastSuccessfulCommit`. Stale plans throw `StaleDeploymentPlanError`.
3. **Pre-Promotion Smoke Isolation:** Candidate code is uploaded to `$LATEST`, published as an immutable numbered version, and smoke-tested via qualified invocation (`<function>:<candidateVersion>`) **before** any `live` alias moves. Failures here result in `ABORTED_PRE_PROMOTION` with zero user-facing impact.
4. **Sequential Alias Checkpointing & Compensating Rollback:** Every `live` alias transition records `previousLiveVersion` and `promoted: true` in `state/deployments/<env>/recovery-journal/<releaseId>.json`. Any failure during partial promotion or post-promotion verification reverses all promoted aliases back to `previousLiveVersion`.
5. **Interrupted Release Recovery:** If the release runner process crashes mid-promotion, `recoverInterruptedRelease(env, releaseId)` (or CLI `npx tsx engine/cli.ts release-recover --release-id <id> --env dev --profile leandeploy --region ap-south-1`) reads the persisted journal and restores all `promoted: true` services to `previousLiveVersion`.
6. **Baseline Protection:** `lastSuccessfulCommit` in `current-state.json` is updated **only** in the final `COMMITTED` phase. Failed or rolled-back releases never advance the deployment baseline.

## Measured Recovery Benchmark

From `benchmarks/run-benchmark.ts` (simulated post-promotion verification failure on `utility-service:v3` after `text-service:v3` promoted):
- **Successful Selective Release (`commit-shared-v2`):** `COMMITTED` in `4.41 ms` (`text-service` and `utility-service` promoted to `v2`; `image-service` untouched at `v1`).
- **Failed Release Compensating Rollback (`commit-bad-v3`):** `ROLLED_BACK` in `5.24 ms`.
- **Restored Live Versions:** `image-service=1`, `text-service=2`, `utility-service=2`.
- **Baseline Commit Preserved:** `commit-shared-v2`.

## CDK vs Release Manager Ownership Boundary

| Resource / Attribute | Owner | Rationale |
| :--- | :--- | :--- |
| Lambda Function Shell (`MemorySize`, `Timeout`, `Runtime`, `Role`, `LogGroup`) | **AWS CDK** (`LeanDeployStack`) | Declarative infrastructure baseline |
| S3 Bucket (`ArtifactsBucket`), Encryption, SSL Policy, Lifecycle Rules | **AWS CDK** (`LeanDeployStack`) | Persistent shared infrastructure |
| CodeBuild CI Project & IAM Role | **AWS CDK** (`LeanDeployPipelineStack`) | Isolated CI stack (zero impact on workloads) |
| Application `$LATEST` Code Updates (post-bootstrap) | **Release Manager** (`engine/release`) | Dependency-aware selective deployments |
| Immutable `AWS::Lambda::Version` & `live` `AWS::Lambda::Alias` | **Release Manager** (`engine/release`) | Controlled promotion and automatic rollback |

To prevent `cdk deploy LeanDeployStack` from overwriting SDK-managed Lambda code after releases begin:
1. `LeanDeployStack` never defines `AWS::Lambda::Version` or `AWS::Lambda::Alias`.
2. `LeanDeployPipelineStack` is isolated in its own CloudFormation stack so CI/CD infrastructure updates never touch `LeanDeployStack`.
3. `LeanLambdaService` accepts an optional `pinnedCode` (`pinnedArtifacts` prop on `LeanDeployStack`), allowing infrastructure updates to pin CloudFormation's `Code` property to the active SDK release artifact in S3 rather than overwriting `$LATEST` with unpromoted local workspace code.
