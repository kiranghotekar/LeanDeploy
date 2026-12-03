# LeanDeploy

**LeanDeploy: An AWS CDK-Driven Cost-Aware Intelligent CI/CD Framework with Dependency-Aware Deployment and Automated Failure Recovery.**

LeanDeploy models static workspace dependencies and Git diffs to build, package, smoke-test, and deploy only impacted serverless workloads while guarding multi-service Lambda releases with S3-backed state locking, recovery journals, and automatic compensating rollback.

> **Current Status (Showcase-Ready MVP):** Both AWS CDK stacks (`LeanDeployStack` and `LeanDeployPipelineStack`) are `CREATE_COMPLETE` in `ap-south-1`. Real AWS CodeBuild CI runs succeeded for baseline (`25546fde`), full-fallback (`838ffd6c`), and selective 2-of-3 build (`0155d568` at commit `99ecbcc`, skipping `image-service` and reducing output ZIP bytes by `29.07%`). Live AWS Lambda `:live` aliases were initialized at `3f957ff` (`v1`) and promoted via a controlled release (`rel-1796318769230-11a5bf16`) to commit `36df3ed` (`v2`), with `v1` preserved for rollback. Commit `99ecbcc` remains intentionally un-deployed in live Lambda aliases for showcase verification.

## Architecture & Documentation

- [**Final Showcase & Demo Package**](docs/FINAL_DEMO_GUIDE.md) — Verified AWS deployment results, architecture/pipeline/dependency diagrams, real CodeBuild vs selective benchmark comparisons, 5–7 minute PowerShell demo script, and faculty Viva Q&A.
- [Architecture & CDK Evaluation](docs/architecture.md) — System Mermaid diagram, AWS CDK v2 Construct Library/Toolkit usage, and official AWS CDK Blocks evaluation.
- [Dependency Intelligence Engine](docs/dependency-engine.md) — Import verification, cycle detection, reverse traversal, Git baseline checks, and change-impact matrix.
- [Cost-Aware Build Analysis](docs/cost-analysis.md) — Benchmark methodology separating actual measurements from modeled AWS costs across 5 scenarios.
- [Automated Failure Recovery](docs/failure-recovery.md) — Sequence diagram, non-atomicity of multi-Lambda aliases, S3 locks/journals, compensating rollback, and CDK ownership boundary.
- [Deployment Guide](docs/deployment-guide.md) — IAM permission requirements, stack deployment commands, and retained S3 bucket cleanup procedure.
- [Original Demo Script](docs/demo-guide.md) — Pre-cloud baseline walkthrough.

## Technology Stack

- **Language & Runtime:** TypeScript, Node.js 24 (`nodejs24.x` Lambda runtime, `@types/node` v24)
- **Infrastructure as Code:** AWS CDK v2 (`aws-cdk-lib`, `constructs`, `aws-cdk`)
- **AWS SDK & Services:** AWS SDK v3 (`@aws-sdk/client-lambda`, `@aws-sdk/client-s3`, `@aws-sdk/client-codebuild`, `@aws-sdk/credential-providers`), AWS Lambda, Amazon S3, AWS CodeBuild, AWS IAM, Amazon CloudWatch Logs
- **Build, Packaging & Testing:** `esbuild`, `jszip`, `tsx`, Vitest

## Implemented Workloads

- **`services/image-service/handler.ts`** (`leandeploy-image-service`): Independent bounded grayscale pixel inverter (`0–255`, max `4096` pixels). Sample `{ "pixels": [0, 64, 128, 255] }` -> `{ "pixelCount": 4, "invertedPixels": [255, 191, 127, 0] }`.
- **`services/text-service/handler.ts`** (`leandeploy-text-service`): Imports `packages/shared/text.ts`; normalizes text and computes counts. Sample `{ "text": "  Lean   Deploy\nCI/CD  framework  " }` -> `{ "normalizedText": "Lean Deploy CI/CD framework", "wordCount": 4, "characterCount": 27 }`.
- **`services/utility-service/handler.ts`** (`leandeploy-utility-service`): Imports `packages/shared/text.ts`; computes SHA-256 hex digest. Sample `{ "text": "  hello   world  " }` -> `{ "normalizedText": "hello world", "algorithm": "sha256", "hash": "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9" }`.

## Measured Benchmark Summary

Across five reproducible scenarios (`image-handler`, `text-handler`, `shared-text`, `global-lockfile`, `docs-only`):
- **Conventional Full Build:** `15` service builds | `512.08 ms` measured | `37,360` ZIP bytes | `$0.031404` modeled AWS cost
- **Simple Path-Based CI:** `8` service builds | `235.03 ms` measured | `19,847` ZIP bytes | `$0.022579` modeled AWS cost
- **LeanDeploy Intelligent:** `7` service builds (`8` skipped) | `224.55 ms` measured | `17,385` ZIP bytes | `$0.021320` modeled AWS cost (**32.11%** modeled cost reduction vs conventional)
- **Failure Recovery Benchmark:** Automated compensating rollback across partial promotion restored `live` aliases in `5.24 ms` locally while preserving the last successful baseline commit.

## Directory Structure

```text
LeanDeploy/
├── infra/
│   ├── bin/leandeploy.ts                 # CDK app (LeanDeployStack + LeanDeployPipelineStack)
│   └── lib/
│       ├── constructs/
│       │   ├── lean-lambda-service.ts    # Node.js 24 Lambda + isolated IAM + 7-day LogGroup
│       │   └── lean-codebuild-pipeline.ts# Cost-capped CodeBuild construct (SMALL, 10m, S3 source)
│       ├── leandeploy-stack.ts           # Core workloads & private retained S3 bucket
│       └── leandeploy-pipeline-stack.ts  # Isolated CodeBuild CI/CD pipeline stack
├── services/                             # Three TypeScript Lambda workloads
├── packages/shared/text.ts               # Shared bounded text validation & normalization
├── engine/
│   ├── dependency/                       # Graph, import scanner, git diff analyzer, planner
│   ├── pipeline/                         # esbuild/jszip packager, cache reuse, cost model
│   ├── release/                          # AWS SDK v3 release manager, locks, recovery journal
│   ├── showcase/                         # CLI & static HTML showcase generator
│   └── cli.ts                            # Unified CLI entrypoint
├── benchmarks/                           # Multi-strategy & failure recovery benchmark harness
├── tests/                                # Vitest unit, integration, and CDK assertion tests
├── docs/                                 # Architecture, dependency, cost, recovery, deploy, demo guides
└── buildspec.yml                         # AWS CodeBuild specification
```

## Quick Commands

```bash
# Typecheck, build, and test
npm run typecheck
npm run build
npm test

# CDK synthesis & diff (ap-south-1)
npm run cdk:ls
npm run cdk:synth
npm run cdk:diff

# Dependency planner & selective pipelines (local, zero AWS cost)
npm run plan -- --files packages/shared/text.ts
npm run pipeline:baseline
npm run pipeline:intelligent -- --files packages/shared/text.ts
npm run pipeline:compare -- --files packages/shared/text.ts

# Cloud source packaging & orchestration (ap-south-1, leandeploy profile)
npm run pipeline:package-source -- --base 3f957fffb75af636dc777e6882186263dac0f55b
npm run cloud:run -- --mode intelligent --profile leandeploy --region ap-south-1

# Benchmarks, simulated recovery & local showcase dashboard
npm run benchmark
npm run release:simulate
npm run showcase
npm run showcase:serve
```
