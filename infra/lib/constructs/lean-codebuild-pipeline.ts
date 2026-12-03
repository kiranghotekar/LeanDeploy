import * as cdk from 'aws-cdk-lib/core';
import * as codebuild from 'aws-cdk-lib/aws-codebuild';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';

export interface LeanCodeBuildPipelineProps {
  /**
   * Existing S3 artifact bucket used for S3 source archives and build outputs.
   */
  readonly artifactsBucket: s3.IBucket;
  /**
   * Project prefix used for resource naming.
   *
   * @default "leandeploy"
   */
  readonly projectPrefix?: string;
  /**
   * S3 object key inside `artifactsBucket` containing zipped repository source.
   *
   * @default "tmp/source/leandeploy-source.zip"
   */
  readonly sourceObjectKey?: string;
  /**
   * Prefix inside `artifactsBucket` where CodeBuild publishes output artifacts.
   *
   * @default "releases/codebuild"
   */
  readonly artifactPrefix?: string;
  /**
   * Path to buildspec file inside the source archive.
   *
   * @default "buildspec.yml"
   */
  readonly buildSpecPath?: string;
  /**
   * Build execution timeout (kept short for cost protection).
   *
   * @default cdk.Duration.minutes(10)
   */
  readonly timeout?: cdk.Duration;
  /**
   * CloudWatch LogGroup retention period.
   *
   * @default logs.RetentionDays.ONE_WEEK
   */
  readonly logRetention?: logs.RetentionDays;
}

/**
 * Reusable cost-aware AWS CodeBuild construct for LeanDeploy.
 * Uses S3-packaged source (avoiding GitHub OAuth/webhook blockers),
 * BUILD_GENERAL1_SMALL compute, a 10-minute timeout, 7-day log retention,
 * and an explicit IAM role scoped strictly to the project log group and artifact bucket.
 */
export class LeanCodeBuildPipeline extends Construct {
  public readonly project: codebuild.Project;
  public readonly role: iam.Role;
  public readonly logGroup: logs.LogGroup;
  public readonly sourceObjectKey: string;

  constructor(scope: Construct, id: string, props: LeanCodeBuildPipelineProps) {
    super(scope, id);

    const projectPrefix = props.projectPrefix ?? 'leandeploy';
    const projectName = `${projectPrefix}-ci-pipeline`;
    this.sourceObjectKey = props.sourceObjectKey ?? 'tmp/source/leandeploy-source.zip';
    const artifactPrefix = props.artifactPrefix ?? 'releases/codebuild';

    this.logGroup = new logs.LogGroup(this, 'LogGroup', {
      logGroupName: `/aws/codebuild/${projectName}`,
      retention: props.logRetention ?? logs.RetentionDays.ONE_WEEK,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    this.role = new iam.Role(this, 'ServiceRole', {
      roleName: `${projectName}-role`,
      assumedBy: new iam.ServicePrincipal('codebuild.amazonaws.com'),
      description: `Scoped CodeBuild service role for ${projectName}`,
    });

    this.project = new codebuild.Project(this, 'Project', {
      projectName,
      description:
        'LeanDeploy CI/CD CodeBuild project (BUILD_GENERAL1_SMALL, 10m timeout, S3 source)',
      role: this.role,
      grantReportGroupPermissions: false,
      timeout: props.timeout ?? cdk.Duration.minutes(10),
      source: codebuild.Source.s3({
        bucket: props.artifactsBucket,
        path: this.sourceObjectKey,
      }),
      artifacts: codebuild.Artifacts.s3({
        bucket: props.artifactsBucket,
        path: artifactPrefix,
        includeBuildId: true,
        packageZip: false,
        encryption: true,
      }),
      environment: {
        buildImage: codebuild.LinuxBuildImage.STANDARD_8_0,
        computeType: codebuild.ComputeType.SMALL,
        privileged: false,
        environmentVariables: {
          LEANDEPLOY_MODE: {
            value: 'baseline',
            type: codebuild.BuildEnvironmentVariableType.PLAINTEXT,
          },
          LEANDEPLOY_ARTIFACTS_BUCKET: {
            value: props.artifactsBucket.bucketName,
            type: codebuild.BuildEnvironmentVariableType.PLAINTEXT,
          },
        },
      },
      buildSpec: codebuild.BuildSpec.fromSourceFilename(props.buildSpecPath ?? 'buildspec.yml'),
      logging: {
        cloudWatch: {
          logGroup: this.logGroup,
        },
      },
    });
  }
}
