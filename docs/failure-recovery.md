# Automated Failure Recovery & Ownership Boundary

## Scope & Limitations (MVP)

**Important Architectural Reality:** AWS Lambda provides atomic alias updates *within a single function*, **not across multiple Lambda functions**. LeanDeploy does **not** claim production-grade distributed transactional atomicity across functions.

If `text-service:live` updates from `v1 -> v2` and `utility-service:live` fails during promotion or post-promotion verification, AWS leaves `text-service:live` on `v2` until compensating rollback executes.

LeanDeploy mitigates this for the MVP using an **S3-backed Release Saga + Recovery Journal** (`engine/release/release-manager.ts`) with conservative manual lock recovery.

## Release & Compensating Rollback Sequence

```mermaid
sequenceDiagram
    autonumber
    participant RM as Release Manager
    participant S3 as S3 State Store (ArtifactsBucket)
    participant L1 as text-service (Lambda)
    participant L2 as utility-service (Lambda)

    RM->>RM: Validate provenance, 40-char SHAs, & ZIP SHA-256 hashes
    RM->>S3: PutObject lock.json (IfNoneMatch: *, manual recovery only)
    RM->>S3: Read current-state.json & reject missing/stale plans
    RM->>L1: GetAlias :live (verify matches persisted liveVersion)
    RM->>L2: GetAlias :live (verify matches persisted liveVersion)
    RM->>S3: Save recovery-journal (STARTED, prevLive=v1)

    RM->>L1: UpdateFunctionCode + PublishVersion (v2)
    RM->>L2: UpdateFunctionCode + PublishVersion (v2)
    RM->>S3: Update recovery-journal (CANDIDATES_PUBLISHED)

    RM->>L1: Invoke :2 (Smoke Test)
    RM->>L2: Invoke :2 (Smoke Test)
    Note over RM,L2: If candidate smoke test fails, abort BEFORE touching :live aliases

    RM->>L1: UpdateAlias live -> v2
    RM->>S3: Checkpoint recovery-journal (text-service promoted=true)
    RM->>L2: UpdateAlias live -> v2
    RM->>S3: Checkpoint recovery-journal (utility-service promoted=true)

    RM->>L2: Invoke :live (Post-Promotion Health Check)
    L2-->>RM: Failure / FunctionError!

    RM->>S3: Update recovery-journal (ROLLING_BACK)
    RM->>L2: UpdateAlias live -> v1 + verify GetAlias == v1
    RM->>L1: UpdateAlias live -> v1 + verify GetAlias == v1
    RM->>S3: Update recovery-journal (ROLLED_BACK, baseline preserved at v1)
    RM->>S3: Delete lock.json
```

## Recovery & Safety Guarantees

1. **Conservative Manual Lock Protection:** `acquireDeploymentLock` writes `state/deployments/<env>/lock.json` via S3 conditional `PutObject` (`IfNoneMatch: "*"`). Even if a lock's TTL has elapsed, LeanDeploy **never** automatically overwrites or steals an existing lock while another deployment process might still be active. Operators recover any incomplete journal and run `npm run release:unlock -- --release-id <id> --confirm-inactive` after confirming no process is active.
2. **Pre-Flight Provenance & Integrity Guards:** Real AWS releases reject simulated `--files` overrides, `'unknown'`/`'simulated-baseline'` commits, missing initial baselines, function name mismatches, plan contradictions, and any ZIP whose SHA-256 differs from the CodeBuild manifest before mutating any AWS resource.
3. **Live-Alias State Drift Verification:** Before updating `$LATEST`, `ReleaseManager` validates that every selected service's actual AWS `:live` alias target matches `current-state.json`. Drift aborts immediately (`ReleaseStateMismatchError`).
4. **Pre-Promotion Smoke Isolation:** Candidate versions (`<fn>:<candidateVersion>`) are smoke-tested before any `:live` alias moves (`ABORTED_PRE_PROMOTION`).
5. **Verified Compensating Rollback:** During rollback, every promoted service is reverted to `previousLiveVersion` and verified via `GetAlias`. If rollback fails or cannot be verified, the journal records `RECOVERY_FAILED` and throws rather than falsely claiming `ROLLED_BACK`.
6. **State-Commit Failure Handling:** If live aliases promote and pass post-promotion verification but persisting `current-state.json` fails, the journal records `STATE_COMMIT_FAILED` and throws `StateCommitError` rather than falsely claiming `ROLLED_BACK` or `COMMITTED`.
7. **Interrupted Release Recovery:** Reconcile crashed mid-promotion runs with:

   ```powershell
   npx tsx engine/cli.ts release-recover --release-id <RELEASE_ID> --env dev --profile leandeploy --region ap-south-1
   ```

## CDK vs. Release Manager Ownership Boundary

| Resource / Attribute | Owner | Rationale |
| :--- | :--- | :--- |
| Lambda Shell (`MemorySize`, `Timeout`, `Runtime`, `Role`, `LogGroup`) | **AWS CDK** (`LeanDeployStack`) | Declarative infrastructure baseline |
| S3 Bucket (`ArtifactsBucket`), Encryption, SSL, Lifecycle | **AWS CDK** (`LeanDeployStack`) | Persistent shared storage |
| CodeBuild CI Project & Role (`leandeploy-ci-pipeline-role`) | **AWS CDK** (`LeanDeployPipelineStack`) | Isolated stack; never touches workloads |
| Post-Bootstrap `$LATEST` Code, Published Versions, `:live` Aliases | **Release Manager** (`engine/release`) | Dependency-aware selective release & rollback |
