# Cost-Aware Build Analysis and Benchmark Results

## Measurement Methodology

LeanDeploy strictly separates **actual measured execution metrics** from **modeled AWS cost estimates**:

1. **Actual Measurements (`ActualBuildMeasurements`):**
   - High-resolution wall-clock duration (`performance.now()`) covering planning, bundling (`esbuild`), and deterministic archive creation (`jszip`).
   - Exact bundle byte size (`index.js`) and deployable archive byte size (`<service>.zip`).
   - Exact counts of services built, reused from fingerprint cache, and skipped.
2. **Modeled AWS Estimates (`EstimatedAwsCosts`):**
   - Explicitly labeled with `"Estimated AWS charges calculated from CostModelConfig; not billed invoice data."`
   - Default `CostModelConfig` parameters (configurable in `engine/pipeline/cost-model.ts`):
     - `codebuildComputeType`: `BUILD_GENERAL1_SMALL`
     - `codebuildUsdPerMinute`: `$0.005`
     - `sharedSetupSeconds`: `30` (when >= 1 service is built/deployed; `0` when 0 services are active)
     - `perServiceBuildSeconds`: `15` per newly built service
     - `perServiceReuseSeconds`: `2` per cache-reused service
     - `s3PutUsdPerRequest`: `$0.000005` (`servicesBuilt + 1` manifest upload when active)
     - `lambdaUpdateUsdPerRequest`: `$0.0000002` (`3` calls per active service: `UpdateFunctionCode`, `PublishVersion`, `UpdateAlias`)
     - AWS CodeBuild 1-minute minimum billing floor when CodeBuild runs (`Math.max(1, modeledCloudSeconds / 60)`).

## Measured Benchmark Comparison (Reproducible Harness)

Executed via `npm run benchmark` (`benchmarks/run-benchmark.ts`) across five reproducible change scenarios:

| Scenario | Strategy | Built / Skipped | Measured Duration (ms) | Total ZIP Size (bytes) | Modeled AWS Cost (USD) | Est. Savings vs Conventional |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: |
| **1. Image Handler** (`services/image-service/handler.ts`) | Conventional | `3 / 0` | `187.50` | `7,472` | `$0.006288` | — |
| | Path-Based | `1 / 2` | `36.03` | `2,462` | `$0.005011` | `20.30%` |
| | **LeanDeploy** | **`1 / 2`** | **`50.74`** | **`2,462`** | **`$0.005011`** | **`20.31%`** |
| **2. Text Handler** (`services/text-service/handler.ts`) | Conventional | `3 / 0` | `83.44` | `7,472` | `$0.006279` | — |
| | Path-Based | `1 / 2` | `37.15` | `2,441` | `$0.005011` | `20.19%` |
| | **LeanDeploy** | **`1 / 2`** | **`28.88`** | **`2,441`** | **`$0.005011`** | **`20.19%`** |
| **3. Shared Text** (`packages/shared/text.ts`) | Conventional | `3 / 0` | `82.33` | `7,472` | `$0.006279` | — |
| | Path-Based | `3 / 0` | `85.24` | `7,472` | `$0.006279` | `0.00%` |
| | **LeanDeploy** | **`2 / 1`** | **`57.73`** | **`5,010`** | **`$0.005020`** | **`20.05%`** |
| **4. Global Lockfile** (`package-lock.json`) | Conventional | `3 / 0` | `77.65` | `7,472` | `$0.006279` | — |
| | Path-Based | `3 / 0` | `75.62` | `7,472` | `$0.006278` | `0.02%` |
| | **LeanDeploy** | **`3 / 0`** | **`80.23`** | **`7,472`** | **`$0.006278`** | **`0.02%`** |
| **5. Docs Only** (`README.md`, `docs/`) | Conventional | `3 / 0` | `81.16` | `7,472` | `$0.006279` | — |
| | Path-Based | `0 / 3` | `0.98` | `0` | `$0.000000` | `100.00%` |
| | **LeanDeploy** | **`0 / 3`** | **`7.00`** | **`0`** | **`$0.000000`** | **`100.00%`** |

### Aggregate Totals Across All 5 Scenarios

| Metric | Conventional Full Build | Simple Path-Based | LeanDeploy Intelligent |
| :--- | :---: | :---: | :---: |
| **Total Services Built** | `15` | `8` | **`7`** (`8` skipped) |
| **Total Measured Build Time** | `512.08 ms` | `235.03 ms` | **`224.55 ms`** |
| **Total Deployable ZIP Payload** | `37,360 bytes` | `19,847 bytes` | **`17,385 bytes`** |
| **Modeled AWS Cost (USD)** | `$0.031404` | `$0.022579` | **`$0.021320`** |
| **Modeled Cost Reduction vs Conventional** | — | `28.10%` | **`32.11%`** |

## Key Engineering Insights

- **Why LeanDeploy Beats Simple Path-Based CI:** On `packages/shared/text.ts`, naive directory-prefix matching cannot determine which services depend on shared modules without risking broken partial deploys, so it falls back to building all `3` services (`7,472` bytes). LeanDeploy's reverse dependency traversal builds only `text-service` and `utility-service` (`5,010` bytes), saving `33%` of service builds in that scenario.
- **Deterministic Fingerprinting & Cache Reuse:** Each built artifact includes both a deterministic `sourceFingerprint` (over transitive dependencies + lockfile/tsconfig) and a deterministic `zipSha256` (fixed ZIP entry timestamps via `jszip`), enabling zero-rebuild artifact reuse when fingerprints match.
- **Zero-Build Short-Circuiting:** Documentation-only edits avoid CodeBuild execution and S3/Lambda API calls completely (`$0.000000` modeled cloud cost).
