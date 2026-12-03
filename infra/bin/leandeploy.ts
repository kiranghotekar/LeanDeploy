#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib/core';
import { LeanDeployStack } from '../lib/leandeploy-stack';
import {
  DEFAULT_ARTIFACTS_BUCKET_NAME,
  LeanDeployPipelineStack,
} from '../lib/leandeploy-pipeline-stack';

const DEFAULT_REGION = 'ap-south-1';

function getContextString(app: cdk.App, key: string): string | undefined {
  const value: unknown = app.node.tryGetContext(key);
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

const app = new cdk.App();

const targetRegion =
  getContextString(app, 'leandeploy:region') ??
  process.env.CDK_DEFAULT_REGION ??
  DEFAULT_REGION;

const targetAccount =
  getContextString(app, 'leandeploy:account') ??
  process.env.CDK_DEFAULT_ACCOUNT;

const environmentName = getContextString(app, 'leandeploy:env') ?? 'dev';

const artifactsBucketName =
  getContextString(app, 'leandeploy:artifactsBucketName') ??
  DEFAULT_ARTIFACTS_BUCKET_NAME;

new LeanDeployStack(app, 'LeanDeployStack', {
  description:
    'LeanDeploy foundation stack for cost-aware intelligent CI/CD (Phase 01)',
  environmentName,
  env: {
    ...(targetAccount ? { account: targetAccount } : {}),
    region: targetRegion,
  },
});

new LeanDeployPipelineStack(app, 'LeanDeployPipelineStack', {
  description:
    'LeanDeploy AWS CodeBuild CI/CD pipeline stack (isolated from workload releases)',
  environmentName,
  artifactsBucketName,
  env: {
    ...(targetAccount ? { account: targetAccount } : {}),
    region: targetRegion,
  },
});
