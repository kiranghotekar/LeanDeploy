# Deployment Guide

## Environment Baseline

- **AWS Region:** `ap-south-1`
- **AWS CLI Profile:** `leandeploy` (IAM user `leandeploy-developer`)
- **CDK Bootstrap:** `CDKToolkit` (`CREATE_COMPLETE`, Bootstrap version `34`)
- **Deployed Core Stack:** `LeanDeployStack` (`CREATE_COMPLETE`)
  - Functions: `leandeploy-image-service`, `leandeploy-text-service`, `leandeploy-utility-service`
  - Artifact & State Bucket: `leandeploystack-artifactsbucket2aac5544-uzrwsszcsqbb`

## Stack Separation & Safe Deployment Rules

1. **Do not needlessly redeploy `LeanDeployStack`** once SDK-managed releases are active, or pass `pinnedArtifacts` so CloudFormation does not overwrite `$LATEST` release code.
2. **Deploy `LeanDeployPipelineStack` independently** to provision the AWS CodeBuild project (`leandeploy-ci-pipeline`) without mutating existing Lambda workloads or `ArtifactsBucket`.

## Required IAM Permissions for Cloud Operations

Ensure the `leandeploy-developer` IAM user (or CI runner) holds only scoped permissions required for the phase being executed:

### 1. Deploying `LeanDeployPipelineStack` via CDK
- `sts:AssumeRole` on `arn:aws:iam::<ACCOUNT_ID>:role/cdk-hnb659fds-*` (CDK bootstrap deploy/exec/file-publishing/lookup roles in `ap-south-1`)
- `cloudformation:DescribeStacks`, `cloudformation:GetTemplate`, `cloudformation:ListStacks`

### 2. Running CodeBuild CI (`leandeploy-ci-pipeline`)
- `s3:PutObject` on `arn:aws:s3:::leandeploystack-artifactsbucket2aac5544-uzrwsszcsqbb/tmp/source/leandeploy-source.zip`
- `codebuild:StartBuild`, `codebuild:BatchGetBuilds` on `leandeploy-ci-pipeline`
- `logs:GetLogEvents` on `/aws/codebuild/leandeploy-ci-pipeline`

### 3. Running Release Manager (`engine/release`)
- **Lambda** (scoped to `arn:aws:lambda:ap-south-1:<ACCOUNT_ID>:function:leandeploy-*`):
  - `lambda:GetAlias`, `lambda:CreateAlias`, `lambda:UpdateAlias`
  - `lambda:UpdateFunctionCode`, `lambda:PublishVersion`
  - `lambda:ListVersionsByFunction`, `lambda:GetFunctionConfiguration`, `lambda:InvokeFunction`
- **S3 State & Artifacts** (scoped to `leandeploystack-artifactsbucket2aac5544-uzrwsszcsqbb`):
  - `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject` on `state/deployments/*` (including `IfNoneMatch` conditional writes for locks)
  - `s3:PutObject`, `s3:GetObject` on `releases/*`

## Step-by-Step Cloud Commands (Execute Only After Approval)

### 1. Local Verification & Diff

```bash
npm run typecheck
npm run build
npm test
npm run cdk:synth
npx cdk diff LeanDeployPipelineStack --profile leandeploy --region ap-south-1
```

### 2. Deploy the Isolated CodeBuild Pipeline Stack

```bash
npx cdk deploy LeanDeployPipelineStack --profile leandeploy --region ap-south-1
```

### 3. Package & Upload Source for CodeBuild

```bash
npm run pipeline:package-source
aws s3 cp build-artifacts/source/leandeploy-source.zip \
  s3://leandeploystack-artifactsbucket2aac5544-uzrwsszcsqbb/tmp/source/leandeploy-source.zip \
  --profile leandeploy --region ap-south-1

aws codebuild start-build \
  --project-name leandeploy-ci-pipeline \
  --profile leandeploy --region ap-south-1
```

### 4. Establish Baseline Live Lambda Versions & Run Selective Release

```bash
# Inspect live aliases and $LATEST SHA-256 across all 3 existing functions
npx tsx engine/cli.ts release-discover --profile leandeploy --region ap-south-1

# Establish initial verified v1 + live alias from working $LATEST code
npx tsx engine/cli.ts release-init-baseline --commit $(git rev-parse HEAD) --profile leandeploy --region ap-south-1

# Build intelligent artifacts and execute safe release with smoke checks & rollback protection
npm run pipeline:intelligent -- --files packages/shared/text.ts
npx tsx engine/cli.ts release-apply --profile leandeploy --region ap-south-1

# Recover an interrupted release from its persisted S3 recovery journal (if needed)
npx tsx engine/cli.ts release-recover --release-id <RELEASE_ID> --env dev --profile leandeploy --region ap-south-1
```

### 5. Protecting SDK-Managed Code During Subsequent CDK Updates

Pass active S3 release artifacts via context when updating `LeanDeployStack` infrastructure after SDK releases are active:

```bash
npx cdk deploy LeanDeployStack -c leandeploy:pinnedArtifactsFile=.leandeploy/pinned-artifacts.json --profile leandeploy --region ap-south-1
```

## Retained S3 Bucket Cleanup Procedure

`ArtifactsBucket` uses `RemovalPolicy.RETAIN` and versioning. To delete it intentionally:

```bash
BUCKET_NAME="leandeploystack-artifactsbucket2aac5544-uzrwsszcsqbb"

aws s3api list-object-versions --bucket "$BUCKET_NAME" --profile leandeploy --region ap-south-1 \
  --query '{Objects: Versions[].{Key:Key,VersionId:VersionId}}' --output json > versions.json
aws s3api delete-objects --bucket "$BUCKET_NAME" --delete file://versions.json --profile leandeploy --region ap-south-1

aws s3api list-object-versions --bucket "$BUCKET_NAME" --profile leandeploy --region ap-south-1 \
  --query '{Objects: DeleteMarkers[].{Key:Key,VersionId:VersionId}}' --output json > markers.json
aws s3api delete-objects --bucket "$BUCKET_NAME" --delete file://markers.json --profile leandeploy --region ap-south-1

aws s3api delete-bucket --bucket "$BUCKET_NAME" --profile leandeploy --region ap-south-1
rm -f versions.json markers.json
```
