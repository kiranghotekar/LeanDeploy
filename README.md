# LeanDeploy

An AWS CDK-driven, cost-aware intelligent CI/CD framework featuring dependency-aware deployment orchestration and automated failure recovery.

## Purpose

LeanDeploy models service and package dependencies so CI/CD pipelines build and deploy only impacted components, keep AWS execution costs bounded, and recover automatically from deployment or runtime failures using AWS-native services.

> **Current Status:** Sample Lambda workloads, core AWS CDK infrastructure, and local Vitest unit/assertion tests are implemented and verified locally (account-agnostic synthesis targeting `ap-south-1`). Phase 01 remains open until cloud deployment and live Lambda invocation verification are completed.

## Technology Stack

- **Language & Runtime:** TypeScript, Node.js 24 (`nodejs24.x` Lambda runtime, `@types/node` v24)
- **Infrastructure as Code:** AWS CDK v2 (`aws-cdk-lib`, `constructs`, `aws-cdk`) with local `esbuild` bundling
- **AWS Services:** AWS Lambda, Amazon S3, AWS IAM, Amazon CloudWatch Logs (CodeBuild and the dependency engine will be added in later phases)
- **Testing & Tooling:** Vitest, `tsx`

## Implemented Workloads

### Shared Utilities (`packages/shared/text.ts`)

Provides reusable, bounded text validation and normalization (`MAX_TEXT_LENGTH = 10,000` characters) consumed by `text-service` and `utility-service`:

- Rejects non-object payloads, missing or non-string `text` fields, texts exceeding 10,000 characters, and empty/whitespace-only inputs with `TextValidationError`.
- Applies deterministic Unicode NFC normalization, trims leading/trailing whitespace, and collapses consecutive whitespace into single spaces.

### 1. `leandeploy-image-service` (`services/image-service/handler.ts`)

Independent workload (no imports from `packages/shared`) that accepts a bounded array (`1` to `4096` elements) of integer grayscale pixel values (`0–255`) and inverts each pixel via `255 - value`.

- **Sample Input:**

  ```json
  { "pixels": [0, 64, 128, 255] }
  ```

- **Expected Output:**

  ```json
  {
    "pixelCount": 4,
    "invertedPixels": [255, 191, 127, 0]
  }
  ```

- **Validation Errors (`ImageValidationError`):** Rejects non-objects, non-array or empty `pixels`, arrays exceeding `4096` elements, floats, `NaN`/`Infinity`, non-numbers, or integers outside `0–255`.

### 2. `leandeploy-text-service` (`services/text-service/handler.ts`)

Normalizes input text using `packages/shared/text.ts` and returns deterministic word and character counts.

- **Sample Input:**

  ```json
  { "text": "  Lean   Deploy\nCI/CD  framework  " }
  ```

- **Expected Output:**

  ```json
  {
    "normalizedText": "Lean Deploy CI/CD framework",
    "wordCount": 4,
    "characterCount": 27
  }
  ```

### 3. `leandeploy-utility-service` (`services/utility-service/handler.ts`)

Normalizes input text using `packages/shared/text.ts` and computes its deterministic SHA-256 hex digest with Node.js `node:crypto`.

- **Sample Input:**

  ```json
  { "text": "  hello   world  " }
  ```

- **Expected Output:**

  ```json
  {
    "normalizedText": "hello world",
    "algorithm": "sha256",
    "hash": "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9"
  }
  ```

## Core AWS Infrastructure (`LeanDeployStack`)

- **Reusable Construct (`infra/lib/constructs/lean-lambda-service.ts`):** Provisions a `NodejsFunction` (`Runtime.NODEJS_24_X`, local `esbuild` CJS bundling targeting `node24`, `128` MB memory, `10`s timeout), a dedicated `iam.Role` scoped exclusively to `logs:CreateLogStream` and `logs:PutLogEvents` on its own log group, and an explicit CloudWatch `LogGroup` (`/aws/lambda/leandeploy-<service>`, 7-day retention).
- **Workload Functions:** `leandeploy-image-service`, `leandeploy-text-service`, and `leandeploy-utility-service`. None of the sample handlers are granted S3 permissions, and no Lambda aliases or published versions are created yet.
- **Private Artifact & State Bucket (`ArtifactsBucket`):** S3-managed AES-256 encryption, `BLOCK_ALL` public access block, SSL-only bucket policy (`aws:SecureTransport: false` denied), versioning enabled, `RemovalPolicy.RETAIN`, and a lifecycle rule expiring **only** `tmp/` objects/noncurrent versions after 7 days (leaving `state/` deployment metadata and `releases/` rollback artifacts untouched).
- **Stack Outputs:** `ImageServiceFunctionName`, `TextServiceFunctionName`, `UtilityServiceFunctionName`, and `ArtifactsBucketName`.

### Retained S3 Bucket Cleanup Procedure

Because `ArtifactsBucket` uses `RemovalPolicy.RETAIN` and versioning, deleting the CloudFormation stack leaves the bucket intact to protect deployment state and rollback artifacts. To delete it permanently when decommissioning:

```bash
# 1. Replace <BUCKET_NAME> with the ArtifactsBucketName stack output
BUCKET_NAME="<BUCKET_NAME>"

# 2. Delete all object versions (requires jq or AWS CLI query + xargs)
aws s3api list-object-versions \
  --bucket "$BUCKET_NAME" \
  --profile leandeploy \
  --region ap-south-1 \
  --query '{Objects: Versions[].{Key:Key,VersionId:VersionId}}' \
  --output json > versions.json
aws s3api delete-objects --bucket "$BUCKET_NAME" --delete file://versions.json --profile leandeploy --region ap-south-1

# 3. Delete all delete markers (if present)
aws s3api list-object-versions \
  --bucket "$BUCKET_NAME" \
  --profile leandeploy \
  --region ap-south-1 \
  --query '{Objects: DeleteMarkers[].{Key:Key,VersionId:VersionId}}' \
  --output json > markers.json
aws s3api delete-objects --bucket "$BUCKET_NAME" --delete file://markers.json --profile leandeploy --region ap-south-1

# 4. Delete the empty bucket and clean up temporary JSON files
aws s3api delete-bucket --bucket "$BUCKET_NAME" --profile leandeploy --region ap-south-1
rm -f versions.json markers.json
```

## Directory Structure

```text
LeanDeploy/
├── infra/
│   ├── bin/
│   │   └── leandeploy.ts                 # CDK app entry point (ap-south-1)
│   └── lib/
│       ├── constructs/
│       │   └── lean-lambda-service.ts    # Reusable Node.js 24 Lambda construct
│       └── leandeploy-stack.ts           # Core LeanDeploy CDK stack
├── services/
│   ├── image-service/handler.ts          # Independent pixel-inversion Lambda
│   ├── text-service/handler.ts           # Text normalization & count Lambda
│   └── utility-service/handler.ts        # Normalized text SHA-256 Lambda
├── packages/
│   └── shared/text.ts                    # Shared bounded text validation & normalization
├── tests/
│   ├── infra/leandeploy-stack.test.ts    # CDK Template assertion tests
│   ├── packages/shared-text.test.ts      # Shared utility unit tests
│   └── services/                         # Handler unit tests
├── engine/                               # Deployment/recovery engine (upcoming phase)
├── benchmarks/                           # Cost & performance benchmarks (upcoming phase)
├── docs/                                 # Architecture docs (upcoming phase)
├── cdk.json                              # AWS CDK CLI configuration and watch paths
├── tsconfig.json                         # TypeScript compiler configuration
├── vitest.config.mts                     # Vitest runner configuration
└── package.json                          # Dependencies and npm scripts
```

## Local Setup & Verification Commands

```bash
# Install dependencies
npm install

# Run TypeScript type checking
npm run typecheck

# Compile TypeScript to dist/
npm run build

# Run Vitest unit and CDK assertion tests
npm test

# List CDK stacks
npm run cdk:ls

# Synthesize CloudFormation template locally (account-agnostic, ap-south-1)
npm run cdk:synth

# Compare synthesized stack against deployed resources (uses profile leandeploy)
npm run cdk:diff
```
