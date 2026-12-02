#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib/core';
import { LeanDeployStack } from '../lib/leandeploy-stack';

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

new LeanDeployStack(app, 'LeanDeployStack', {
  description:
    'LeanDeploy foundation stack for cost-aware intelligent CI/CD (Phase 01)',
  environmentName,
  env: {
    ...(targetAccount ? { account: targetAccount } : {}),
    region: targetRegion,
  },
});
