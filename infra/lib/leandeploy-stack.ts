import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib/core';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { LeanLambdaService } from './constructs/lean-lambda-service';

export interface LeanDeployStackProps extends cdk.StackProps {
  /**
   * Logical deployment environment identifier (for example, dev, staging, or prod).
   */
  readonly environmentName?: string;
}

function findRepoRoot(startDir: string): string {
  let current = path.resolve(startDir);
  while (true) {
    if (fs.existsSync(path.join(current, 'package.json'))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return process.cwd();
    }
    current = parent;
  }
}

/**
 * Core Phase 01 infrastructure stack for LeanDeploy:
 * - Three independent Node.js 24.x sample workload Lambda services
 * - Isolated IAM execution roles and 7-day CloudWatch LogGroups
 * - One private, encrypted, versioned S3 artifact/state bucket with
 *   lifecycle expiration strictly scoped to temporary artifacts (`tmp/`).
 */
export class LeanDeployStack extends cdk.Stack {
  public readonly environmentName: string;
  public readonly imageService: LeanLambdaService;
  public readonly textService: LeanLambdaService;
  public readonly utilityService: LeanLambdaService;
  public readonly artifactsBucket: s3.Bucket;

  constructor(scope: Construct, id: string, props: LeanDeployStackProps = {}) {
    super(scope, id, props);

    this.environmentName = props.environmentName ?? 'dev';

    cdk.Tags.of(this).add('Project', 'LeanDeploy');
    cdk.Tags.of(this).add('ManagedBy', 'AWS-CDK');
    cdk.Tags.of(this).add('Environment', this.environmentName);

    const repoRoot = findRepoRoot(__dirname);

    this.imageService = new LeanLambdaService(this, 'ImageService', {
      serviceName: 'image-service',
      entry: path.join(repoRoot, 'services', 'image-service', 'handler.ts'),
      description: 'LeanDeploy sample workload: bounded grayscale pixel inversion',
    });

    this.textService = new LeanLambdaService(this, 'TextService', {
      serviceName: 'text-service',
      entry: path.join(repoRoot, 'services', 'text-service', 'handler.ts'),
      description: 'LeanDeploy sample workload: deterministic text word and character count',
    });

    this.utilityService = new LeanLambdaService(this, 'UtilityService', {
      serviceName: 'utility-service',
      entry: path.join(repoRoot, 'services', 'utility-service', 'handler.ts'),
      description: 'LeanDeploy sample workload: normalized text SHA-256 hashing',
    });

    // Private artifact and state bucket.
    // Key layout convention:
    // - `tmp/`      -> transient build/test scratch artifacts (expired after 7 days)
    // - `state/`    -> deployment metadata and dependency state (never auto-expired)
    // - `releases/` -> immutable rollback-required build artifacts (never auto-expired)
    this.artifactsBucket = new s3.Bucket(this, 'ArtifactsBucket', {
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      versioned: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      lifecycleRules: [
        {
          id: 'ExpireTemporaryArtifacts',
          prefix: 'tmp/',
          enabled: true,
          expiration: cdk.Duration.days(7),
          noncurrentVersionExpiration: cdk.Duration.days(7),
          abortIncompleteMultipartUploadAfter: cdk.Duration.days(1),
        },
      ],
    });

    new cdk.CfnOutput(this, 'ImageServiceFunctionName', {
      value: this.imageService.function.functionName,
      description: 'Lambda function name for the image-service workload',
    });

    new cdk.CfnOutput(this, 'TextServiceFunctionName', {
      value: this.textService.function.functionName,
      description: 'Lambda function name for the text-service workload',
    });

    new cdk.CfnOutput(this, 'UtilityServiceFunctionName', {
      value: this.utilityService.function.functionName,
      description: 'Lambda function name for the utility-service workload',
    });

    new cdk.CfnOutput(this, 'ArtifactsBucketName', {
      value: this.artifactsBucket.bucketName,
      description: 'Private S3 bucket for LeanDeploy artifacts and deployment state',
    });
  }
}
