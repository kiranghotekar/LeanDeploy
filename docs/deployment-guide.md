# Deployment Guide

## Environment Baseline

- **AWS Region:** `ap-south-1`
- **AWS CLI Profile:** `leandeploy` (IAM user `leandeploy-developer`)
- **CDK Bootstrap:** `CDKToolkit` (`CREATE_COMPLETE`, Bootstrap version `34`)
- **Deployed Core Stack (`LeanDeployStack`):** `CREATE_COMPLETE` at workload commit **`3f957fffb75af636dc777e6882186263dac0f55b` (`3f957ff`)**
  - Functions: `leandeploy-image-service`, `leandeploy-text-service`, `leandeploy-utility-service`
  - Artifact & State Bucket: `leandeploystack-artifactsbucket2aac5544-uzrwsszcsqbb`

## Stack Separation & Safe Deployment Rules

1. **Deploy ONLY `LeanDeployPipelineStack` during CI/CD setup.** Do **not** redeploy `LeanDeployStack` when configuring CodeBuild or updating CI tooling.
2. **Never overwrite SDK-managed Lambda code via CDK.** If `LeanDeployStack` ever requires an infrastructure-only update after live SDK releases begin, pass `-c leandeploy:pinnedArtifactsFile=...` so CloudFormation pins `Code` to the active release artifact in S3.
3. **Never deploy simulated or dirty provenance to AWS.** Real releases enforce 40-character Git SHAs, clean Git checkouts, verified `.leandeploy/source-metadata.json` tree hashes, live-alias drift checks, and ZIP SHA-256 verification before any AWS call.

---

## Additive IAM Policies (Least-Privilege JSON)

Replace `<ACCOUNT_ID>` with your 12-digit AWS account ID before applying.

### A. `LeanDeployCloudFormationExecutionPolicy`
*(Required by the CloudFormation execution role deploying `LeanDeployPipelineStack`)*

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ManageCodeBuildProject",
      "Effect": "Allow",
      "Action": [
        "codebuild:CreateProject",
        "codebuild:UpdateProject",
        "codebuild:DeleteProject",
        "codebuild:BatchGetProjects"
      ],
      "Resource": "arn:aws:codebuild:ap-south-1:<ACCOUNT_ID>:project/leandeploy-ci-pipeline"
    },
    {
      "Sid": "ManageCodeBuildServiceRole",
      "Effect": "Allow",
      "Action": [
        "iam:CreateRole",
        "iam:DeleteRole",
        "iam:GetRole",
        "iam:GetRolePolicy",
        "iam:PutRolePolicy",
        "iam:DeleteRolePolicy",
        "iam:ListRolePolicies",
        "iam:TagRole",
        "iam:UntagRole"
      ],
      "Resource": "arn:aws:iam::<ACCOUNT_ID>:role/leandeploy-ci-pipeline-role"
    },
    {
      "Sid": "PassOnlyCodeBuildServiceRole",
      "Effect": "Allow",
      "Action": "iam:PassRole",
      "Resource": "arn:aws:iam::<ACCOUNT_ID>:role/leandeploy-ci-pipeline-role",
      "Condition": {
        "StringEquals": {
          "iam:PassedToService": "codebuild.amazonaws.com"
        }
      }
    },
    {
      "Sid": "ManageNamedCodeBuildLogGroup",
      "Effect": "Allow",
      "Action": [
        "logs:CreateLogGroup",
        "logs:DeleteLogGroup",
        "logs:PutRetentionPolicy",
        "logs:TagResource",
        "logs:UntagResource",
        "logs:ListTagsForResource"
      ],
      "Resource": "arn:aws:logs:ap-south-1:<ACCOUNT_ID>:log-group:/aws/codebuild/leandeploy-ci-pipeline"
    },
    {
      "Sid": "DescribeLogGroupsForCloudFormation",
      "Effect": "Allow",
      "Action": "logs:DescribeLogGroups",
      "Resource": "arn:aws:logs:ap-south-1:<ACCOUNT_ID>:log-group:*"
    }
  ]
}
```

### B. `LeanDeployDeveloperPolicy` (Additive Permissions for `leandeploy-developer`)

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "CdkBootstrapRoleAssumptionAndStackRead",
      "Effect": "Allow",
      "Action": "sts:AssumeRole",
      "Resource": [
        "arn:aws:iam::<ACCOUNT_ID>:role/cdk-hnb659fds-deploy-role-<ACCOUNT_ID>-ap-south-1",
        "arn:aws:iam::<ACCOUNT_ID>:role/cdk-hnb659fds-lookup-role-<ACCOUNT_ID>-ap-south-1",
        "arn:aws:iam::<ACCOUNT_ID>:role/cdk-hnb659fds-file-publishing-role-<ACCOUNT_ID>-ap-south-1"
      ]
    },
    {
      "Sid": "DescribeCdkStacksReadOnly",
      "Effect": "Allow",
      "Action": [
        "cloudformation:DescribeStacks",
        "cloudformation:DescribeStackEvents"
      ],
      "Resource": [
        "arn:aws:cloudformation:ap-south-1:<ACCOUNT_ID>:stack/CDKToolkit/*",
        "arn:aws:cloudformation:ap-south-1:<ACCOUNT_ID>:stack/LeanDeployStack/*",
        "arn:aws:cloudformation:ap-south-1:<ACCOUNT_ID>:stack/LeanDeployPipelineStack/*"
      ]
    },
    {
      "Sid": "S3ListForMissingStateDetection",
      "Effect": "Allow",
      "Action": [
        "s3:ListBucket",
        "s3:GetBucketLocation"
      ],
      "Resource": "arn:aws:s3:::leandeploystack-artifactsbucket2aac5544-uzrwsszcsqbb"
    },
    {
      "Sid": "S3SourceUploadAndArtifactDownloads",
      "Effect": "Allow",
      "Action": [
        "s3:PutObject",
        "s3:GetObject",
        "s3:GetObjectVersion"
      ],
      "Resource": [
        "arn:aws:s3:::leandeploystack-artifactsbucket2aac5544-uzrwsszcsqbb/tmp/source/*",
        "arn:aws:s3:::leandeploystack-artifactsbucket2aac5544-uzrwsszcsqbb/releases/*"
      ]
    },
    {
      "Sid": "S3DeploymentStateAndLocks",
      "Effect": "Allow",
      "Action": [
        "s3:GetObject",
        "s3:PutObject",
        "s3:DeleteObject"
      ],
      "Resource": "arn:aws:s3:::leandeploystack-artifactsbucket2aac5544-uzrwsszcsqbb/state/deployments/*"
    },
    {
      "Sid": "RunAndInspectCodeBuild",
      "Effect": "Allow",
      "Action": [
        "codebuild:StartBuild",
        "codebuild:BatchGetBuilds",
        "codebuild:StopBuild"
      ],
      "Resource": "arn:aws:codebuild:ap-south-1:<ACCOUNT_ID>:project/leandeploy-ci-pipeline"
    },
    {
      "Sid": "ReadCodeBuildLogs",
      "Effect": "Allow",
      "Action": [
        "logs:GetLogEvents",
        "logs:FilterLogEvents",
        "logs:DescribeLogStreams"
      ],
      "Resource": "arn:aws:logs:ap-south-1:<ACCOUNT_ID>:log-group:/aws/codebuild/leandeploy-ci-pipeline:*"
    },
    {
      "Sid": "ManageLeanDeployLambdaVersionsAndAliases",
      "Effect": "Allow",
      "Action": [
        "lambda:GetAlias",
        "lambda:CreateAlias",
        "lambda:UpdateAlias",
        "lambda:UpdateFunctionCode",
        "lambda:PublishVersion",
        "lambda:ListVersionsByFunction",
        "lambda:GetFunctionConfiguration",
        "lambda:InvokeFunction"
      ],
      "Resource": [
        "arn:aws:lambda:ap-south-1:<ACCOUNT_ID>:function:leandeploy-image-service",
        "arn:aws:lambda:ap-south-1:<ACCOUNT_ID>:function:leandeploy-image-service:*",
        "arn:aws:lambda:ap-south-1:<ACCOUNT_ID>:function:leandeploy-text-service",
        "arn:aws:lambda:ap-south-1:<ACCOUNT_ID>:function:leandeploy-text-service:*",
        "arn:aws:lambda:ap-south-1:<ACCOUNT_ID>:function:leandeploy-utility-service",
        "arn:aws:lambda:ap-south-1:<ACCOUNT_ID>:function:leandeploy-utility-service:*"
      ]
    }
  ]
}
```

---

## Consolidated Cloud Execution Plan (Execute Only After Approval)

### Step 1 — Verify Template-Only CDK Diff (`--method=template`)
```powershell
npx cdk diff LeanDeployPipelineStack --method=template --profile leandeploy --region ap-south-1
```

### Step 2 — Deploy Isolated CodeBuild Pipeline Stack
```powershell
npx cdk deploy LeanDeployPipelineStack --profile leandeploy --region ap-south-1
```

### Step 3 — Initialize Verified Live Aliases From Original Workload Baseline (`3f957ff`)
```powershell
npx tsx engine/cli.ts release-discover --profile leandeploy --region ap-south-1
npx tsx engine/cli.ts release-init-baseline --commit 3f957fffb75af636dc777e6882186263dac0f55b --profile leandeploy --region ap-south-1
```

### Step 4 — Package Clean Git Source & Run One Baseline CodeBuild Execution
```powershell
# Uploads source with .leandeploy/source-metadata.json, starts CodeBuild (baseline), downloads & verifies artifacts (stops before release)
npm run cloud:run -- --mode baseline --base 3f957fffb75af636dc777e6882186263dac0f55b --profile leandeploy --region ap-south-1
```

### Step 5 — Run Intelligent CodeBuild Execution Using Actual Git-Derived Metadata
```powershell
# Reads persisted S3 baseline commit (3f957ff...), packages clean Git checkout + diff metadata, builds only impacted services in CodeBuild
npm run cloud:run -- --mode intelligent --profile leandeploy --region ap-south-1
```

### Step 6 — Execute Controlled Selective Release (After Reviewing CodeBuild Manifest)
```powershell
npm run cloud:run -- --mode intelligent --apply-release --profile leandeploy --region ap-south-1
```

### Step 7 — Manual Interrupted Recovery & Lock Clearance (Only If Needed)
```powershell
# Reconcile an incomplete S3 recovery journal
npx tsx engine/cli.ts release-recover --release-id <RELEASE_ID> --env dev --profile leandeploy --region ap-south-1

# Clear a stale/orphaned lock only after confirming no runner process is active
npm run release:unlock -- --release-id <RELEASE_ID> --confirm-inactive --env dev --profile leandeploy --region ap-south-1
```

---

## Retained S3 Bucket Cleanup Procedure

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
