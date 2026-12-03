# Live Faculty Showcase Demo Guide (5–7 Minutes)

This guide provides a reproducible **5-to-7-minute** demonstration script covering architecture, dependency-aware planning, cost savings benchmarks, automated failure recovery, and optional approved AWS cloud invocations.

## Pre-Demo Preparation (Run Before Stepping on Stage)

```bash
npm run typecheck
npm run build
npm test
npm run benchmark
npm run showcase
```

Verify `build-artifacts/showcase.html` and `build-artifacts/benchmarks/benchmark-report.json` exist.

---

## Timed Demonstration Script

### Segment 1 (0:00 – 1:00) — Problem & Architecture Overview
- Open [architecture.md](architecture.md) and explain the core problem: conventional monorepo CI/CD pipelines rebuild and redeploy **all** microservices on every commit, wasting compute and risking regressions across unaffected services.
- Highlight LeanDeploy's three-service graph:
  - `leandeploy-image-service` (independent)
  - `leandeploy-text-service` -> depends on `packages/shared/text.ts`
  - `leandeploy-utility-service` -> depends on `packages/shared/text.ts`
- Show [infra/lib/leandeploy-stack.ts](../infra/lib/leandeploy-stack.ts) and [infra/lib/leandeploy-pipeline-stack.ts](../infra/lib/leandeploy-pipeline-stack.ts), noting the CDK vs Release Manager ownership boundary.

### Segment 2 (1:00 – 2:30) — Dependency Intelligence Engine Live Demo
Run the planner live across three contrasting scenarios (note: `--files` flags run in local `simulated-override` mode; real AWS CodeBuild and `release-apply` runs enforce Git-derived provenance anchored to the live baseline commit, originally `3f957fffb75af636dc777e6882186263dac0f55b`):

```bash
# 1. Shared module change -> selects text-service and utility-service, skips image-service
npm run plan -- --files packages/shared/text.ts

# 2. Documentation-only change -> selects 0 services
npm run plan -- --files README.md,docs/architecture.md

# 3. Unknown source path or global lockfile -> safe full-build fallback (all 3 services)
npm run plan -- --files package-lock.json
npm run plan -- --files packages/unknown/helper.ts
```

Point out the human-readable `reasons` and `impactChains` (`shared-text -> text-service`, `shared-text -> utility-service`), plus safe fallback on unknown files or invalid/missing baselines.

### Segment 3 (2:30 – 4:00) — Cost-Aware Build & Multi-Strategy Benchmark
Run and display the showcase report and HTML dashboard:

```bash
npm run showcase
```

Optionally launch the local browser view (`Ctrl+C` when done):

```bash
npm run showcase:serve
# Open http://127.0.0.1:4173
```

Highlight the measured 5-scenario benchmark totals:
- **Conventional Full Build:** `15` service builds, `512.08 ms`, `37,360` ZIP bytes, `$0.031404` modeled AWS cost.
- **Simple Path-Based CI:** `8` service builds, `235.03 ms`, `19,847` ZIP bytes, `$0.022579` modeled AWS cost (rebuilds all 3 on `packages/shared/text.ts`).
- **LeanDeploy Intelligent:** `7` service builds (`8` skipped), `224.55 ms`, `17,385` ZIP bytes, `$0.021320` modeled AWS cost (**32.11%** modeled savings vs conventional, **53.5%** ZIP reduction).

### Segment 4 (4:00 – 5:30) — Automated Failure Recovery Demonstration
Run the simulated end-to-end release + rollback CLI (`--files` / in-memory simulation only, not live AWS mutations) and recovery test suite live:

```bash
npm run release:simulate
npx vitest run tests/engine/release-manager.test.ts
```

Walk through the verified scenarios:
1. Initial baseline discovery & immutable version -> `live` alias initialization (`3f957ff` baseline on AWS).
2. Selective promotion of only impacted services (`text-service` + `utility-service`).
3. Pre-promotion smoke test failure (`ABORTED_PRE_PROMOTION` — `live` alias untouched).
4. Partial promotion failure -> automatic compensating rollback of promoted aliases.
5. Post-promotion health check failure -> automatic rollback of all promoted services (`ROLLED_BACK` in local in-memory simulation) with `lastSuccessfulCommit` preserved.
6. Explicit conservative failure states & controls: `STATE_COMMIT_FAILED` (live aliases promoted but final S3 state write failed), `RECOVERY_FAILED` (rollback alias verification failed), rejected `simulated-override` provenance/drift checks, plus `release-recover` and manual `release:unlock` for stale/interrupted locks.

### Segment 5 (5:30 – 6:30) — Live AWS Cloud Verification (Optional / Approval-Gated)
Using the existing deployed functions in `ap-south-1` (`--profile leandeploy`), demonstrate real cloud execution (zero mutation):

```bash
aws lambda invoke --function-name leandeploy-image-service \
  --payload '{"pixels":[0,128,255]}' --cli-binary-format raw-in-base64-out \
  --profile leandeploy --region ap-south-1 build-artifacts/cloud-image-out.json
type build-artifacts/cloud-image-out.json

aws lambda invoke --function-name leandeploy-text-service \
  --payload '{"text":"  Lean   Deploy  "}' --cli-binary-format raw-in-base64-out \
  --profile leandeploy --region ap-south-1 build-artifacts/cloud-text-out.json
type build-artifacts/cloud-text-out.json

aws lambda invoke --function-name leandeploy-utility-service \
  --payload '{"text":"  hello   world  "}' --cli-binary-format raw-in-base64-out \
  --profile leandeploy --region ap-south-1 build-artifacts/cloud-utility-out.json
type build-artifacts/cloud-utility-out.json
```

If `LeanDeployPipelineStack` is deployed and `live` aliases are initialized under human approval, demonstrate end-to-end cloud build orchestration (`cloud:run` packages clean Git source with `.leandeploy/source-metadata.json`, runs CodeBuild, and stops cleanly for approval unless `--apply-release` is passed):

```bash
npx tsx engine/cli.ts release-discover --profile leandeploy --region ap-south-1
npm run cloud:run -- --bucket leandeploystack-artifactsbucket2aac5544-uzrwsszcsqbb
```
