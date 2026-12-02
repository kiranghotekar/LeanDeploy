# LeanDeploy

An AWS CDK-driven, cost-aware intelligent CI/CD framework featuring dependency-aware deployment orchestration and automated failure recovery.

## Purpose

LeanDeploy models service and package dependencies to deploy only impacted components, optimize cloud CI/CD spend under tight cost guardrails, and recover automatically from failed pipeline stages using AWS-native serverless and build primitives.

> **Current Status:** Initial AWS CDK TypeScript infrastructure scaffold initialized (Phase 01 in progress). Local synthesis runs account-agnostic targeting `ap-south-1`.

## Technology Stack

- **Language & Runtime:** TypeScript, Node.js
- **Infrastructure as Code:** AWS CDK v2 (`aws-cdk-lib`, `constructs`, `aws-cdk`)
- **AWS SDK & Services:** AWS SDK v3, AWS Lambda, Amazon S3, AWS CodeBuild, AWS IAM, Amazon CloudWatch
- **Testing & Tooling:** Vitest, `tsx`

## Initial Directory Structure

```text
LeanDeploy/
├── infra/
│   ├── bin/             # CDK application entry point (leandeploy.ts)
│   └── lib/             # CDK infrastructure stacks (leandeploy-stack.ts)
├── services/
│   ├── image-service/   # Image workload service (upcoming phase)
│   ├── text-service/    # Text workload service (upcoming phase)
│   └── utility-service/ # Utility workload service (upcoming phase)
├── packages/
│   └── shared/          # Shared modules, contracts, and utilities
├── engine/              # Cost-aware & dependency-aware orchestration engine
├── tests/               # Vitest unit, infrastructure, and integration tests
├── benchmarks/          # Pipeline cost and execution benchmarks
├── docs/                # Architecture and design documentation
├── cdk.json             # AWS CDK CLI configuration and project context
├── tsconfig.json        # TypeScript compiler configuration
├── vitest.config.mts    # Vitest test runner configuration
└── package.json         # Project manifest and npm scripts
```

## Local Setup & Verification Commands

### Prerequisites

- Node.js (v20+ recommended) and npm
- AWS CLI configured with the `leandeploy` profile targeting `ap-south-1` (required only for remote AWS operations such as `diff`, `bootstrap`, or `deploy`; local `synth` is account-agnostic)

### Commands

```bash
# Install dependencies
npm install

# Run TypeScript type checking
npm run typecheck

# Compile TypeScript to dist/
npm run build

# List CDK stacks
npm run cdk:ls

# Synthesize CloudFormation template locally (account-agnostic, ap-south-1)
npm run cdk:synth

# Compare synthesized stack against deployed resources (uses profile leandeploy)
npm run cdk:diff

# Run Vitest test suite (once tests are added under tests/)
npm test
```
