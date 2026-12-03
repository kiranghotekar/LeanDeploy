import * as cdk from 'aws-cdk-lib/core';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction, OutputFormat } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';

export interface LeanLambdaServiceProps {
  /**
   * Logical service name (for example, "image-service").
   */
  readonly serviceName: string;
  /**
   * Absolute path to the TypeScript Lambda handler entry file.
   */
  readonly entry: string;
  /**
   * Human-readable description of the Lambda function.
   */
  readonly description?: string;
  /**
   * Project prefix used for deterministic resource naming.
   *
   * @default "leandeploy"
   */
  readonly projectPrefix?: string;
  /**
   * Exported handler function name inside the entry module.
   *
   * @default "handler"
   */
  readonly handler?: string;
  /**
   * Allocated Lambda memory in MB.
   *
   * @default 128
   */
  readonly memorySize?: number;
  /**
   * Execution timeout for the Lambda function.
   *
   * @default cdk.Duration.seconds(10)
   */
  readonly timeout?: cdk.Duration;
  /**
   * Optional pre-built / SDK-managed Lambda code artifact.
   * When supplied, NodejsFunction skips local bundling so CDK infrastructure updates
   * do not overwrite independently managed release code with unpromoted workspace edits.
   */
  readonly pinnedCode?: lambda.Code;
  /**
   * Optional environment variables passed to the Lambda function.
   */
  readonly environment?: Record<string, string>;
  /**
   * CloudWatch Logs retention period.
   *
   * @default logs.RetentionDays.ONE_WEEK
   */
  readonly logRetention?: logs.RetentionDays;
}

/**
 * Reusable LeanDeploy Lambda service construct combining a Node.js 24.x function
 * bundled locally with esbuild, an isolated IAM execution role, and a scoped
 * CloudWatch LogGroup with explicit retention.
 */
export class LeanLambdaService extends Construct {
  public readonly function: NodejsFunction;
  public readonly executionRole: iam.Role;
  public readonly logGroup: logs.LogGroup;

  constructor(scope: Construct, id: string, props: LeanLambdaServiceProps) {
    super(scope, id);

    const projectPrefix = props.projectPrefix ?? 'leandeploy';
    const functionName = `${projectPrefix}-${props.serviceName}`;

    this.executionRole = new iam.Role(this, 'ExecutionRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: `Least-privilege execution role for ${functionName}`,
    });

    this.logGroup = new logs.LogGroup(this, 'LogGroup', {
      logGroupName: `/aws/lambda/${functionName}`,
      retention: props.logRetention ?? logs.RetentionDays.ONE_WEEK,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    this.function = new NodejsFunction(this, 'Function', {
      functionName,
      description: props.description,
      ...(props.pinnedCode ? { code: props.pinnedCode } : { entry: props.entry }),
      handler: props.handler ?? 'handler',
      runtime: lambda.Runtime.NODEJS_24_X,
      memorySize: props.memorySize ?? 128,
      timeout: props.timeout ?? cdk.Duration.seconds(10),
      role: this.executionRole,
      logGroup: this.logGroup,
      environment: props.environment,
      ...(props.pinnedCode
        ? {}
        : {
            bundling: {
              forceDockerBundling: false,
              format: OutputFormat.CJS,
              target: 'node24',
              minify: true,
              sourceMap: true,
            },
          }),
    });

    this.logGroup.grantWrite(this.executionRole).applyBefore(this.function);
  }
}
