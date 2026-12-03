# LeanDeploy — Final MVP Showcase & Faculty Demo Guide

**Showcase Date:** December 4, 2026  
**AWS Account / Region / Profile:** `945032906059` (`leandeploy-developer`) · `ap-south-1` · `--profile leandeploy`  
**Live AWS Production Release State:** Commit `36df3ed` (`v2`, `:live` aliases verified; `v1` baseline `3f957ff` preserved)  
**Latest Verified Selective CodeBuild Run:** Commit `99ecbcc` (`packages/shared/text.ts` only -> builds `2/3`, skips `image-service`; **not deployed live**)

---

## 1. System Architecture & Component Ownership

LeanDeploy cleanly separates **declarative AWS CDK v2 infrastructure provisioning** (`LeanDeployStack` + `LeanDeployPipelineStack`) from **application CI/CD build planning and controlled AWS SDK v3 release orchestration** (`engine/dependency`, `engine/pipeline`, `engine/release`).

```mermaid
flowchart TB
    Dev["Git Commit / Clean Working Tree"] -->|"git diff <base>..HEAD"| Planner["Dependency Intelligence Engine<br/>(engine/dependency)"]
    Dev -->|"Clean ZIP + .leandeploy/source-metadata.json"| S3Src["S3 tmp/source/<sha>.zip"]
    Planner -->|"DeploymentPlan JSON"| Builder["Selective esbuild Packager & Cost Model<br/>(engine/pipeline)"]

    subgraph CDK["AWS CDK Control Plane (ap-south-1)"]
        CoreStack["LeanDeployStack<br/>3 Lambdas + ArtifactsBucket (RETAIN)"]
        PipeStack["LeanDeployPipelineStack<br/>leandeploy-ci-pipeline (SMALL, 10m)"]
    end

    subgraph AWS["Live AWS Runtime & State (ap-south-1)"]
        CB["AWS CodeBuild<br/>leandeploy-ci-pipeline"]
        S3["ArtifactsBucket<br/>leandeploystack-artifactsbucket2aac5544-uzrwsszcsqbb"]
        L1["leandeploy-image-service (:live -> v2)"]
        L2["leandeploy-text-service (:live -> v2)"]
        L3["leandeploy-utility-service (:live -> v2)"]
        CW["CloudWatch Logs (7-day retention)"]
    end

    S3Src --> CB
    CB -->|"Run tsc + vitest (103/103) & selective build"| S3
    S3 -->|"Download manifest + ZIPs + verify SHA-256"| Rel["Release Manager<br/>(engine/release)"]
    Rel -->|"S3 lock.json (IfNoneMatch: *) + current-state.json + recovery-journal/"| S3
    Rel -->|"UpdateFunctionCode -> PublishVersion -> Smoke Test -> UpdateAlias :live"| L1
    Rel -->|"UpdateFunctionCode -> PublishVersion -> Smoke Test -> UpdateAlias :live"| L2
    Rel -->|"UpdateFunctionCode -> PublishVersion -> Smoke Test -> UpdateAlias :live"| L3
    L1 --> CW
    L2 --> CW
    L3 --> CW
    CB --> CW
```

### CDK vs. Release Manager Ownership Boundary

| Layer / Resource | Owner | Responsibility |
| :--- | :--- | :--- |
| Lambda shells, IAM execution roles, 7-day LogGroups, S3 `ArtifactsBucket` | **AWS CDK** (`LeanDeployStack`) | Infrastructure provisioning (`CREATE_COMPLETE`) without clobbering `$LATEST` releases via `pinnedArtifacts` |
| Isolated CodeBuild project & CI role (`leandeploy-ci-pipeline`) | **AWS CDK** (`LeanDeployPipelineStack`) | Stateless build environment (`BUILD_GENERAL1_SMALL`, 10-min timeout, `S3` source & artifacts) |
| Source provenance, dependency graph, `esbuild` ZIPs, `$LATEST` updates, immutable versions, `:live` aliases, locks & journals | **Release Manager** (`engine/release`) | Provenance validation, drift checks, candidate smoke tests, alias promotion, automatic compensating rollback |

---

## 2. CI/CD & Controlled Release Flowchart

```mermaid
flowchart TD
    A["1. Developer Commits Change<br/>Verify Clean Tree"] --> B["2. Read Live Baseline from S3<br/>state/deployments/dev/current-state.json"]
    B --> C["3. Package Source ZIP + Embed<br/>.leandeploy/source-metadata.json (sourceTreeSha256)"]
    C --> D["4. Trigger AWS CodeBuild<br/>Pre-Build: tsc --noEmit + vitest run (103 tests)"]
    D --> E{"CodeBuild Build Phase<br/>--mode baseline vs intelligent"}
    E -->|"baseline"| F["Build All 3 Services<br/>image + text + utility"]
    E -->|"intelligent"| G["Verify sourceTreeSha256 & Analyze Diff"]
    G --> H{"Global Change or<br/>Missing/Invalid Baseline?"}
    H -->|"Yes (e.g. engine/, package.json)"| F
    H -->|"No (e.g. packages/shared/text.ts)"| I["Build Only Impacted Services<br/>Skip Unaffected Services"]
    F --> J["Upload Manifest + ZIPs to S3<br/>Download & Verify SHA-256 Locally"]
    I --> J
    J --> K{"Approved for Live Release?<br/>(release-apply)"}
    K -->|"No (--apply-release omitted)"| L["Stop Safely: Zero Live Mutation<br/>Artifacts Ready in build-artifacts/cloud/"]
    K -->|"Yes (Human-Approved release-apply)"| M["Acquire S3 Lock (IfNoneMatch: *)<br/>Check Live-Alias Drift & Provenance"]
    M --> N["UpdateFunctionCode + PublishVersion<br/>Smoke Test Candidate :<version>"]
    N -->|"Smoke Test Fails"| O["Abort Pre-Promotion<br/>:live Aliases Untouched"]
    N -->|"Smoke Test Passes"| P["UpdateAlias :live + Checkpoint Journal<br/>Post-Promotion Health Check on :live"]
    P -->|"Failure"| Q["Automatic Compensating Rollback<br/>Revert :live Aliases -> previousVersion"]
    P -->|"Success"| R["Persist S3 current-state.json + COMMITTED Journal<br/>Release Lock"]
```

---

## 3. Monorepo Dependency Graph

LeanDeploy parses static TypeScript imports (`engine/dependency/scanner.ts`), checks for cycles, and walks reverse dependency edges from changed files:

```mermaid
graph LR
    SharedText["packages/shared/text.ts<br/>(node: shared-text)"] --> TextSvc["services/text-service/handler.ts<br/>(node: text-service -> leandeploy-text-service)"]
    SharedText --> UtilSvc["services/utility-service/handler.ts<br/>(node: utility-service -> leandeploy-utility-service)"]
    ImgSvc["services/image-service/handler.ts<br/>(node: image-service -> leandeploy-image-service)<br/>[Independent]"]
```

- **Changing `packages/shared/text.ts`:** Impacts `shared-text` -> transitively selects **`text-service` + `utility-service`**, cleanly skips **`image-service`** (`2/3` built).
- **Changing `services/image-service/handler.ts`:** Selects only **`image-service`**, skips `text-service` + `utility-service` (`1/3` built).
- **Changing global files (`engine/`, `infra/`, `package-lock.json`, unknown files):** Triggers conservative full-build fallback (`3/3` built).
- **Changing docs (`README.md`, `docs/`):** Selects **`0/3`** services cleanly (`no-op`).

---

## 4. Real AWS Execution Results (Verified Evidence vs. Modeled Estimates)

> **Metric Transparency Rule:** Build IDs, statuses, phase durations, test counts, byte sizes, Lambda versions, and CodeSha256 digests below are **real observed AWS/local outputs**. AWS dollar charges (`estimatedTotalUsd`) are **modeled estimates** derived from `CostModelConfig`, not billed invoice line items.

### A. Real AWS CodeBuild Runs (`leandeploy-ci-pipeline` in `ap-south-1`)

| Run | CodeBuild ID | Git Range & Trigger | Tests (`PRE_BUILD`) | Services Built / Skipped | Total Output Bytes | CodeBuild Wall Clock | Modeled AWS Cost (`CostModelConfig`) |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **1. Conventional Baseline** | `leandeploy-ci-pipeline:25546fde-91c4-496b-9d1c-75d5bf8e3512` | `c9c71a0` (`--mode baseline`) | `99/99` passed | `3/3` built (`0` skipped) | `7,469` ZIP bytes | `34.44s` (`34,442 ms`) | `$0.006275` |
| **2. Intelligent (Global Fallback)** | `leandeploy-ci-pipeline:838ffd6c-367b-4735-a196-2f790e209beb` | `3f957ff -> 36df3ed` (`engine/`, `tests/`) | `103/103` passed (`5.40s`) | `3/3` built (safe global fallback) | `7,469` ZIP bytes | `35.40s` (`35,399 ms`) | `$0.006276` |
| **3. Selective Intelligent (Verified)** | `leandeploy-ci-pipeline:0155d568-e887-4f84-b404-f53a261794b2` | `36df3ed -> 99ecbcc` (`packages/shared/text.ts` only) | `103/103` passed (`5.40s`) | **`2/3` built (`text`, `utility`), `1/3` skipped (`image`)** | **`5,298` ZIP bytes (`-29.07%`)** | `35.61s` (`35,606 ms`, BUILD `50.3 ms`) | **`$0.005020` (`-20.0%` modeled)** |

**Why Container Wall Clock Remains ~35s While Selective Packaging Shrinks:**
- In CodeBuild Run #3 (`0155d568`), `PROVISIONING` (`3s`) + `DOWNLOAD_SOURCE` (`3s`) + `INSTALL` (`npm ci`, `19s`) + `PRE_BUILD` (`tsc` + `103` tests, `6s`) dominate small-repo container startup (`~31s`), whereas the `BUILD` phase selective planning (`2.4 ms`) + `esbuild`/ZIP bundling (`45.5 ms`, total `50.3 ms`) skipped `image-service` completely (zero `image-service.zip` in `build-artifacts/intelligent/` in S3 and locally, cutting selective bundle output from `4,393` to `2,845` bytes and ZIP bytes from `7,469` to `5,298` bytes).
- In multi-service enterprise monorepos where per-service compilation/bundling dominates (`15s+` per service), skipping unaffected services yields proportional wall-clock AND CodeBuild minute reductions as captured in LeanDeploy's multi-scenario benchmark.

### B. Controlled Live AWS Lambda Release (`v1 -> v2`)

| Milestone | Release / Baseline ID | Target Commit | Status & Duration | Live Lambda Alias State & SHA-256 Verification |
| :--- | :--- | :--- | :--- | :--- |
| **Baseline Initialization** | `baseline-1796312268709-aceca6e5` | `3f957ff` | Initialized in S3 `current-state.json` | All 3 `:live` aliases -> **`v1`** (`image`, `text`, `utility`) |
| **Controlled Release #1** | `rel-1796318769230-11a5bf16` | `36df3ed` (from manifest `838ffd6c`) | **`COMMITTED`** (`9.12s` / `9,120.67 ms`) | Published immutable **`v2`** (`v1` preserved); all 3 `:live` aliases moved to **`v2`**, smoke-tested, & verified live |

**Verified Live Lambda `:live` States (`ap-south-1`):**
- `leandeploy-image-service:live` -> **`v2`** (`CodeSha256: oBQXWTgAO8IIbfrrhhs3ePXCRnpxcgnQIlYIxUKsrJ0=`; `v1` preserved: `yclCj+Dz2yx0drqk3F3V2WzFWdZKouiGqA3WIt5ihPk=`)
- `leandeploy-text-service:live` -> **`v2`** (`CodeSha256: EIJF5D2NyXCOOSQ+1/OFg/W6RknunUbJ63aQuBouK6E=`; `v1` preserved: `8YObpQeeyI2Yj61XbKJ+/WOsuMhbNi5ZYoiIlHUHvMM=`)
- `leandeploy-utility-service:live` -> **`v2`** (`CodeSha256: pWHDUc7LHkV+iDn0bBynY/QbtI0v5VJKx4xXoxYBgKA=`; `v1` preserved: `3Kle2bY+HaAg7kuqTPJ8tbI+1SmwPECI1FaaBCrItL8=`)

### C. Local 5-Scenario Benchmark Totals (`npm run benchmark`)

Measured locally across `image-handler-change`, `text-handler-change`, `shared-text-change`, `global-lockfile-change`, and `docs-only-change`:
- **Conventional Full Build:** `15` service builds · `38,810` ZIP bytes · `$0.031408` modeled AWS cost
- **Path-Based Naive CI:** `8` service builds (`3/3` on `shared-text`) · `20,575` ZIP bytes · `$0.022584` modeled AWS cost
- **LeanDeploy Intelligent:** `7` service builds (`8` skipped) · `18,113` ZIP bytes (**`53.33%` ZIP reduction**) · `$0.021328` modeled AWS cost (**`32.09%` modeled cost reduction vs. conventional**, `5.56%` vs. path-based)

---

## 5. Failure Recovery Validation Summary (Simulated & Regression-Tested)

> **Safety Distinction:** Failure injections run strictly via `InMemoryLambdaAdapter` + `InMemoryStateStoreAdapter` (`npm run release:simulate` and Vitest) — never breaking live AWS Lambdas.

1. **`npm run release:simulate` (In-Memory E2E):**
   - Promotes `v1 -> v2` (`COMMITTED` on `text-service` + `utility-service`, keeping `image-service` on `v1`).
   - Injects `SimulatedPostPromotionFailure` on `leandeploy-utility-service:live (v3)`, triggers compensating rollback (`ROLLED_BACK`), reverts `utility-service` and `text-service` back to `v2`, and preserves `lastSuccessfulCommit`.
2. **All `14/14` Automated Regression Tests (`tests/engine/release-manager.test.ts`):**
   - Verified baseline `v1 -> v2` selective promotion.
   - Pre-promotion candidate smoke test failure -> `ABORTED_PRE_PROMOTION` (live aliases untouched).
   - Partial promotion failure and post-promotion live health-check failure -> verified compensating rollback (`ROLLED_BACK`).
   - Interrupted crash recovery (`release-recover`) including crashes after `UpdateAlias` succeeds before `promoted=true` is written to the journal.
   - Recovery reconciliation when S3 `current-state.json` succeeds (`36df3ed`) but the final `COMMITTED` journal write fails (reconciles forward to `COMMITTED` instead of rolling back).
   - Strict rejection of split-brain state/alias drift, missing baselines, corrupted ZIP hashes, and `simulated-override` manifests, plus conservative manual unlock (`release:unlock`).

---

## 6. Timed 5–7 Minute Showcase Script (PowerShell-Safe Commands)

### Pre-Demo Warmup (2 Minutes Before Presenting)

```powershell
Set-Location C:\Users\kghot\LeanDeploy
npm run benchmark
npm run showcase -- --files packages/shared/text.ts
```

Verify `build-artifacts\showcase.html` opens cleanly (or start `npm run showcase:serve` and open `http://127.0.0.1:4173` in a browser tab).

---

### Segment 1 (0:00 – 1:15) — Problem & Architecture
- **Narrative:** Show the Mermaid diagrams in Section 1–3 above. Explain why rebuilding an entire monorepo wastes CI compute and increases blast radius, why LeanDeploy separates AWS CDK stack ownership from SDK-driven Lambda releases, and how S3 source provenance solves CodeBuild's missing `.git` problem.

### Segment 2 (1:15 – 2:30) — Live Dependency Intelligence Planner (Local, Zero Cost)

```powershell
# 1. Shared library change -> selects text-service & utility-service, skips image-service
npm run plan -- --files packages/shared/text.ts

# 2. Docs-only change -> selects 0/3 services
npm run plan -- --files README.md,docs/architecture.md

# 3. Unknown source path / lockfile -> conservative 3/3 fallback
npm run plan -- --files package-lock.json
```

### Segment 3 (2:30 – 3:45) — Real AWS Selective CodeBuild Proof & Cost Dashboard
- Show the local selective showcase report and browser dashboard:

```powershell
npm run showcase -- --files packages/shared/text.ts
# Switch to http://127.0.0.1:4173 if showcase:serve is running
```

- Show the **real AWS selective CodeBuild evidence** downloaded from build `0155d568-e887-4f84-b404-f53a261794b2` (`99ecbcc` vs `36df3ed`):

```powershell
# Inspect selective manifest generated inside AWS CodeBuild (2/3 built, image-service skipped)
type build-artifacts\cloud\0155d568-e887-4f84-b404-f53a261794b2\intelligent\manifest.json

# Verify only text-service.zip & utility-service.zip exist in S3 intelligent artifacts
aws s3 ls s3://leandeploystack-artifactsbucket2aac5544-uzrwsszcsqbb/releases/codebuild/0155d568-e887-4f84-b404-f53a261794b2/leandeploy-ci-pipeline/build-artifacts/intelligent/ --profile leandeploy --region ap-south-1
```

### Segment 4 (3:45 – 5:00) — Automated Failure Recovery & Regression Suite

```powershell
# Live simulation of partial release + automated compensating rollback (in-memory only)
npm run release:simulate

# Run all 14 recovery edge-case tests
npx vitest run tests/engine/release-manager.test.ts --reporter=verbose
```

### Segment 5 (5:00 – 6:15) — Read-Only Live AWS Infrastructure & `:live` Lambda Execution

> **PowerShell Tip:** Always write JSON payloads with spaces to UTF-8 (no BOM) via Node `fs.writeFileSync` + `--payload fileb://...` so PowerShell 5.1 argument splitting or UTF-8 BOMs never corrupt Lambda JSON input.

```powershell
# 1. Discover live Lambda alias versions & code hashes (read-only)
npx tsx engine/cli.ts release-discover --profile leandeploy --region ap-south-1

# 2. Read current S3 deployment state (baseline 36df3ed / rel-1796318769230-11a5bf16)
aws s3 cp s3://leandeploystack-artifactsbucket2aac5544-uzrwsszcsqbb/state/deployments/dev/current-state.json - --profile leandeploy --region ap-south-1

# 3. Invoke all 3 live AWS Lambdas on :live alias (v2) cleanly without PowerShell BOM/quoting issues
node -e "const fs=require('fs'); fs.mkdirSync('build-artifacts',{recursive:true}); fs.writeFileSync('build-artifacts/payload-img.json','{\"pixels\":[0,64,128,255]}'); fs.writeFileSync('build-artifacts/payload-txt.json','{\"text\":\"  Lean   Deploy  \"}'); fs.writeFileSync('build-artifacts/payload-utl.json','{\"text\":\"  hello   world  \"}');"

aws lambda invoke --function-name leandeploy-image-service --qualifier live --payload fileb://build-artifacts/payload-img.json --profile leandeploy --region ap-south-1 build-artifacts/cloud-image-out.json
type build-artifacts/cloud-image-out.json

aws lambda invoke --function-name leandeploy-text-service --qualifier live --payload fileb://build-artifacts/payload-txt.json --profile leandeploy --region ap-south-1 build-artifacts/cloud-text-out.json
type build-artifacts/cloud-text-out.json

aws lambda invoke --function-name leandeploy-utility-service --qualifier live --payload fileb://build-artifacts/payload-utl.json --profile leandeploy --region ap-south-1 build-artifacts/cloud-utility-out.json
type build-artifacts/cloud-utility-out.json
```

---

## 7. Anticipated Faculty Viva Q&A

1. **Q: Why didn't CodeBuild wall-clock time drop from 35s to 23s during the selective 2-of-3 cloud build (`0155d568`)?**  
   **A:** Fixed container cold-start (`PROVISIONING` `3s`, `DOWNLOAD_SOURCE` `3s`), dependency install (`npm ci` `19s`), and full pre-build verification (`tsc` + `103` Vitest tests = `6s`) account for `~31s` regardless of how many services bundle. Inside the `BUILD` phase itself (`50.3 ms`), LeanDeploy built only `2/3` ZIPs (`5,298` bytes vs `7,469` bytes — `29.07%` smaller output, `image-service` skipped completely). On larger repositories with heavier per-service compilation/Docker builds, skipping entire service builds saves both build minutes and downstream Lambda promotion calls.

2. **Q: Why does AWS CodeBuild need `.leandeploy/source-metadata.json` instead of calling `git diff` directly inside the container?**  
   **A:** AWS CodeBuild downloads an extracted S3 ZIP (`DOWNLOAD_SOURCE`), which has no `.git` history. To avoid falling back to full builds blindly or trusting spoofable flags, `packageRepositorySourceZip` verifies a clean local Git tree, computes `git diff <base>..HEAD` + `sourceTreeSha256`, and embeds `.leandeploy/source-metadata.json`. Inside CodeBuild, the planner/builder verifies `sourceTreeSha256` against every extracted file before accepting selective planning. Real AWS `release-apply` explicitly rejects unverified `--files` (`simulated-override`) manifests.

3. **Q: Can LeanDeploy guarantee cross-Lambda atomic transactions during multi-service releases?**  
   **A:** No—AWS Lambda `UpdateAlias` is atomic per function, not across multiple functions. Instead of claiming impossible distributed atomicity, LeanDeploy implements a **S3-backed Release Saga + Recovery Journal**: pre-promotion smoke tests on immutable candidate versions block bad code before `:live` moves (`ABORTED_PRE_PROMOTION`); post-promotion failures trigger verified compensating rollbacks to `previousLiveVersion` (`ROLLED_BACK`); and S3 crash-recovery reconciles interrupted runs forward or backward by checking both S3 state and real AWS `:live` aliases rather than blindly assuming state.

4. **Q: Why is `LeanDeployStack` separated from `LeanDeployPipelineStack`, and why doesn't `cdk deploy` manage `:live` aliases?**  
   **A:** Keeping infrastructure stacks decoupled prevents CI/CD pipeline tweaks from redeploying workload shells, and separating CDK provisioning from `ReleaseManager` prevents a routine `cdk deploy` from reverting `$LATEST` code or clobbering independently promoted `:live` Lambda versions (enforced via `pinnedArtifacts` and regression-tested in `tests/infra/leandeploy-stack.test.ts`).

5. **Q: Why is `leandeploy-ci-pipeline` capped at `BUILD_GENERAL1_SMALL` and 10 minutes?**  
   **A:** Cost safety and AWS Free Plan awareness: single-project small Linux compute (`$0.005/min` modeled) with S3 lifecycle auto-expiration on `tmp/` (`7-day` retention) and CloudWatch `7-day` log retention prevents runaway compute bills or orphaned build artifacts during automated pipelines.
