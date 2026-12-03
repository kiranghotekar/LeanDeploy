import * as cdk from 'aws-cdk-lib/core';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { LeanCodeBuildPipeline } from './constructs/lean-codebuild-pipeline';

export const DEFAULT_ARTIFACTS_BUCKET_NAME =
  'leandeploystack-artifactsbucket2aac5544-uzrwsszcsqbb';

export interface LeanDeployPipelineStackProps extends cdk.StackProps {
  /**
   * Existing S3 bucket name for source archives and build outputs.
   */
  readonly artifactsBucketName?: string;
  /**
   * Logical deployment environment name.
   */
  readonly environmentName?: string;
}

/**
 * Standalone CI/CD pipeline stack for LeanDeploy.
 * Kept separate from LeanDeployStack so CodeBuild updates never mutate existing
 * Lambda workloads or overwrite SDK-managed release code/aliases.
 */
export class LeanDeployPipelineStack extends cdk.Stack {
  public readonly pipeline: LeanCodeBuildPipeline;

  constructor(scope: Construct, id: string, props: LeanDeployPipelineStackProps = {}) {
    super(scope, id, props);

    const environmentName = props.environmentName ?? 'dev';
    const artifactsBucketName = props.artifactsBucketName ?? DEFAULT_ARTIFACTS_BUCKET_NAME;

    cdk.Tags.of(this).add('Project', 'LeanDeploy');
    cdk.Tags.of(this).add('ManagedBy', 'AWS-CDK');
    cdk.Tags.of(this).add('Environment', environmentName);

    const artifactsBucket = s3.Bucket.fromBucketName(
      this,
      'ExistingArtifactsBucket',
      artifactsBucketName,
    );

    this.pipeline = new LeanCodeBuildPipeline(this, 'CodeBuildPipeline', {
      artifactsBucket,
    });

    new cdk.CfnOutput(this, 'CodeBuildProjectName', {
      value: this.pipeline.project.projectName,
      description: 'AWS CodeBuild project name for LeanDeploy CI/CD',
    });

    new cdk.CfnOutput(this, 'CodeBuildLogGroupName', {
      value: this.pipeline.logGroup.logGroupName,
      description: 'CloudWatch LogGroup name for CodeBuild logs (7-day retention)',
    });

    new cdk.CfnOutput(this, 'CodeBuildSourceS3Uri', {
      value: `s3://${artifactsBucketName}/${this.pipeline.sourceObjectKey}`,
      description: 'S3 URI where packaged source zip is uploaded for CodeBuild runs',
    });
  }
}
