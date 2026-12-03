#!/usr/bin/env node
import * as fs from 'node:fs';
import * as cdk from 'aws-cdk-lib/core';
import {
  LeanDeployStack,
  type PinnedReleaseArtifact,
} from '../lib/leandeploy-stack';
import {
  DEFAULT_ARTIFACTS_BUCKET_NAME,
  LeanDeployPipelineStack,
} from '../lib/leandeploy-pipeline-stack';

const DEFAULT_REGION = 'ap-south-1';

function getContextString(app: cdk.App, key: string): string | undefined {
  const value: unknown = app.node.tryGetContext(key);
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function getPinnedArtifacts(
  app: cdk.App,
): Readonly<Record<string, PinnedReleaseArtifact>> | undefined {
  const inlineJson = getContextString(app, 'leandeploy:pinnedArtifacts');
  if (inlineJson) {
    return JSON.parse(inlineJson) as Readonly<Record<string, PinnedReleaseArtifact>>;
  }
  const filePath = getContextString(app, 'leandeploy:pinnedArtifactsFile');
  if (filePath && fs.existsSync(filePath)) {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as Readonly<
      Record<string, PinnedReleaseArtifact>
    >;
  }
  return undefined;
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

const pinnedArtifacts = getPinnedArtifacts(app);

new LeanDeployStack(app, 'LeanDeployStack', {
  description:
    'LeanDeploy foundation stack for cost-aware intelligent CI/CD (Phase 01)',
  environmentName,
  ...(pinnedArtifacts ? { pinnedArtifacts } : {}),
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
