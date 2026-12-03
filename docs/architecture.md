# LeanDeploy Architecture

## System Overview

LeanDeploy separates **cloud infrastructure provisioning** (AWS CDK v2) from **dependency-aware build planning** and **automated application release management** (AWS SDK v3). This separation prevents infrastructure updates from accidentally overwriting independently managed Lambda release versions or live aliases.

```mermaid
flowchart TB
    Dev["Developer Commit / Git Diff"] --> Planner["Dependency Intelligence Engine (engine/dependency)"]
    Planner -->|"DeploymentPlan JSON"| Builder["Selective Packager & Cost Analyzer (engine/pipeline)"]

    subgraph AWS_CDK_Control["AWS CDK Control Plane (ap-south-1)"]
        CoreStack["LeanDeployStack (Workloads + S3 Bucket)"]
        PipeStack["LeanDeployPipelineStack (CodeBuild Project)"]
    end

    subgraph AWS_Runtime["AWS Runtime & Storage (ap-south-1)"]
        S3["ArtifactsBucket (AES-256, Versioned, SSL-Only, RETAIN)"]
        CB["CodeBuild (leandeploy-ci-pipeline, SMALL, 10m)"]
        L1["leandeploy-image-service (:live)"]
        L2["leandeploy-text-service (:live)"]
        L3["leandeploy-utility-service (:live)"]
        CW["CloudWatch LogGroups (7-day retention)"]
    end

    Builder -->|"ZIP artifacts + provenanced manifests"| ReleaseMgr["Release Manager (engine/release)"]
    Builder -->|"Clean Git archive + .leandeploy/source-metadata.json (tmp/source/)"| S3
    CB -->|"Consumes source-metadata.json & writes releases/codebuild/"| S3
    ReleaseMgr -->|"S3 state, conservative lock, recovery journal (state/)"| S3
    ReleaseMgr -->|"UpdateFunctionCode, PublishVersion, Smoke Test, UpdateAlias"| L1
    ReleaseMgr -->|"UpdateFunctionCode, PublishVersion, Smoke Test, UpdateAlias"| L2
    ReleaseMgr -->|"UpdateFunctionCode, PublishVersion, Smoke Test, UpdateAlias"| L3
    L1 --> CW
    L2 --> CW
    L3 --> CW
    CB --> CW
```

## Monorepo Component Architecture

| Layer | Directory / File | Responsibility |
| :--- | :--- | :--- |
| **Workload Services** | `services/image-service/handler.ts` | Independent bounded grayscale pixel inverter (`0-255`, max `4096` pixels) |
| **Workload Services** | `services/text-service/handler.ts` | Text normalization + word/character count (imports `packages/shared/text.ts`) |
| **Workload Services** | `services/utility-service/handler.ts` | Text normalization + SHA-256 digest via `node:crypto` (imports `packages/shared/text.ts`) |
| **Shared Libraries** | `packages/shared/text.ts` | Reusable Unicode NFC normalization, whitespace collapsing, length bounds (`10,000` chars) |
| **CDK Infrastructure** | `infra/lib/constructs/lean-lambda-service.ts` | Reusable L3 construct (`NodejsFunction` on `NODEJS_24_X`, isolated `iam.Role`, 7-day `LogGroup`) |
| **CDK Infrastructure** | `infra/lib/constructs/lean-codebuild-pipeline.ts` | Reusable L3 construct (`codebuild.Project`, `BUILD_GENERAL1_SMALL`, 10-min timeout, S3 source/artifacts) |
| **CDK Stacks** | `infra/lib/leandeploy-stack.ts` | Core workload Lambda shells and private retained `ArtifactsBucket` |
| **CDK Stacks** | `infra/lib/leandeploy-pipeline-stack.ts` | Standalone CodeBuild CI/CD pipeline stack isolated from workload releases |
| **Intelligence Engine** | `engine/dependency/` | Static import scanner, cycle detector, Git diff baseline validator, impact planner |
| **Build & Cost Pipeline** | `engine/pipeline/` | `esbuild` + deterministic `jszip` packager, fingerprint cache reuse, cost estimator |
| **Release & Recovery** | `engine/release/` | Serialized S3 lock, pre-flight drift/hash checks, smoke tests, alias promotion, recovery journal, `cloud:run` orchestrator |
| **Showcase & Benchmarks** | `engine/showcase/`, `benchmarks/` | Multi-strategy comparison harness, CLI report, local static HTML dashboard |

## Trusted Source Provenance & Release Safety Boundaries

Because AWS CodeBuild receives an S3 ZIP archive rather than a `.git` directory, LeanDeploy generates trusted provenance from a verified clean Git checkout prior to upload:

1. **Packaging (`engine/pipeline/packager.ts`)**: `packageRepositorySourceZip` verifies a clean working tree against HEAD (unless `allowDirty` is explicitly passed for local tests), computes `git diff <baseCommit>..HEAD`, hashes the packaged workspace tree (`sourceTreeSha256`), and embeds `.leandeploy/source-metadata.json` (`targetCommit`, `baseCommit`, `changedFiles`, `sourceTreeSha256`, `sourceArchiveKey`) inside `leandeploy-source.zip`.
2. **Planning & Building (`engine/dependency/planner.ts`, `engine/pipeline/builder.ts`)**: When `.git` is absent (such as inside CodeBuild), the planner and builder automatically load `.leandeploy/source-metadata.json`, verify `sourceTreeSha256` against the extracted workspace files, and stamp every `BuildManifest` with structured `BuildProvenance` (`trusted-source-metadata`, `git-local`, or `simulated-override`).
3. **Cloud Orchestration & Validation (`engine/release/cloud-orchestrator.ts`, `engine/release/release-manager.ts`)**: `cloud:run` reads the live S3 deployment state baseline (originally commit `3f957ff`), packages clean Git source, uploads to S3, runs `leandeploy-ci-pipeline`, downloads and verifies the CodeBuild `build-manifest.json` and ZIP SHA-256 digests, and blocks real AWS alias updates unless `--apply-release` is explicitly supplied under human approval. `ReleaseManager.executeRelease` rejects missing baselines, `simulated-override` provenance, target/base SHA mismatches, live-alias drift (`ReleaseStateMismatchError`), and tampered ZIP hashes.
4. **Conservative Lock & Failure Journal (`engine/release/state-store.ts`)**: Expired S3 release locks are **not** automatically stolen by another deployment; operators inspect and clear them explicitly with `release:unlock`. Promotion, verification, rollback, and final S3 state-commit failures record explicit terminal states (`ROLLED_BACK`, `RECOVERY_FAILED`, or `STATE_COMMIT_FAILED`) rather than claiming atomic cross-service transactions.

## AWS CDK Construct Library and Toolkit Usage

LeanDeploy directly uses the official **AWS CDK v2 Construct Library** (`aws-cdk-lib@^2.278.0`, `constructs@^10.8.1`) and **AWS CDK Toolkit CLI** (`aws-cdk@^2.1149.0`):

1. **L2 Curated Constructs** (`aws-cdk-lib`):
   - `aws-lambda-nodejs.NodejsFunction` with explicit `Runtime.NODEJS_24_X` and local `esbuild` bundling (`forceDockerBundling: false`).
   - `aws-s3.Bucket` with `BucketEncryption.S3_MANAGED`, `BlockPublicAccess.BLOCK_ALL`, `enforceSSL: true`, `versioned: true`, `RemovalPolicy.RETAIN`, and prefix-scoped `LifecycleRule` (`tmp/`).
   - `aws-codebuild.Project` with `ComputeType.SMALL`, `LinuxBuildImage.STANDARD_8_0` (`nodejs: 24`), `Source.s3(...)`, `Artifacts.s3(...)`, and `Duration.minutes(10)`.
   - `aws-iam.Role` and `aws-logs.LogGroup` (`RetentionDays.ONE_WEEK`) with explicit `.grantWrite(...)` scoped solely to each resource's log group ARN.
2. **Custom L3 Patterns**:
   - `LeanLambdaService` (`infra/lib/constructs/lean-lambda-service.ts`) composes a `NodejsFunction`, dedicated least-privilege `iam.Role`, and 7-day `logs.LogGroup` into one repeatable unit.
   - `LeanCodeBuildPipeline` (`infra/lib/constructs/lean-codebuild-pipeline.ts`) composes a cost-capped `codebuild.Project`, dedicated `iam.Role`, and 7-day `logs.LogGroup`.
3. **AWS CDK Toolkit (`cdk` CLI)**:
   - Used via `npm run cdk:ls`, `npm run cdk:synth`, and `npm run cdk:diff` (`--profile leandeploy --region ap-south-1`) with `npx tsx infra/bin/leandeploy.ts` configured in `cdk.json`.

## Evaluation of Official AWS CDK Blocks (`aws/cdk-blocks`)

> **Integration Status:** LeanDeploy **does not** install or integrate `@aws-cdk-blocks/*`. All infrastructure and runtime code uses the standard AWS CDK v2 Construct Library (`aws-cdk-lib`) and AWS SDK v3 (`@aws-sdk/client-lambda`, `@aws-sdk/client-s3`, `@aws-sdk/client-codebuild`).

### What Official AWS CDK Blocks Provides

Based on official AWS documentation and the [`aws/cdk-blocks`](https://github.com/aws/cdk-blocks) repository, **AWS CDK Blocks** (`@aws-cdk-blocks/*`) is an open-source expansion of the AWS CDK where each "Block" bundles:
1. A standard CDK construct provisioning AWS resources with security defaults.
2. Typed runtime SDK/API client code for application logic.
3. A local offline implementation (using conditional exports) enabling `npm run dev` without AWS credentials.

Examples include `KVStore` (DynamoDB), `Database` (Aurora PostgreSQL / Aurora DSQL), `FileBucket` (S3 presigned URLs), `Auth` (Cognito), and `ApiNamespace`.

### Architectural Assessment for LeanDeploy

| Evaluation Criterion | Standard `aws-cdk-lib` + AWS SDK v3 (Chosen) | AWS CDK Blocks (`@aws-cdk-blocks/*`) |
| :--- | :--- | :--- |
| **Control-Plane Granularity** | Full access to `PublishVersion`, `UpdateAlias`, `GetAlias`, S3 `IfNoneMatch: "*"` conditional locks, `CodeBuild` S3 source, and explicit `NodejsFunction.code` pinning. | Optimized for full-stack app blocks (CRUD APIs, Cognito Auth, DynamoDB KV) rather than CI/CD deployment control-plane primitives. |
| **Release Ownership Boundary** | Clean separation between CDK stack shells and SDK-managed Lambda aliases/versions. | Tightly couples infrastructure constructs and runtime bindings by design. |
| **AWS Free Plan & Resource Footprint** | Zero extra services (`DynamoDB`, `Cognito`, `API Gateway`, `Aurora` avoided); reuses one retained S3 bucket + existing Lambdas. | Built-in blocks frequently provision Cognito, DynamoDB, or API Gateway resources unnecessary for LeanDeploy's scope. |
| **Offline Local Testability** | Achieved cleanly in LeanDeploy via explicit `LambdaClientAdapter` and `S3StateStoreAdapter` interfaces with in-memory implementations for Vitest. | Built-in local dev runtime via conditional exports (valuable for full-stack apps, not needed for our CI/CD adapters). |

**Conclusion:** Standard `aws-cdk-lib` v2 L2/L3 constructs paired with typed AWS SDK v3 adapters remain the right technical fit for LeanDeploy's CI/CD control plane. CDK Blocks could be evaluated post-MVP only if LeanDeploy adds a hosted multi-user control-plane web API requiring Cognito authentication or DynamoDB persistence.
