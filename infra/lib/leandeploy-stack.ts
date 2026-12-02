import * as cdk from 'aws-cdk-lib/core';
import { Construct } from 'constructs';

export interface LeanDeployStackProps extends cdk.StackProps {
  /**
   * Logical deployment environment identifier (for example, dev, staging, or prod).
   */
  readonly environmentName?: string;
}

/**
 * Initial Phase 01 foundation stack for the LeanDeploy framework.
 * Provisioned AWS resources will be introduced in later project phases.
 */
export class LeanDeployStack extends cdk.Stack {
  public readonly environmentName: string;

  constructor(scope: Construct, id: string, props: LeanDeployStackProps = {}) {
    super(scope, id, props);

    this.environmentName = props.environmentName ?? 'dev';

    cdk.Tags.of(this).add('Project', 'LeanDeploy');
    cdk.Tags.of(this).add('ManagedBy', 'AWS-CDK');
    cdk.Tags.of(this).add('Environment', this.environmentName);
  }
}
