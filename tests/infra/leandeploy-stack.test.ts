import { beforeAll, describe, expect, it } from 'vitest';
import * as cdk from 'aws-cdk-lib/core';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { LeanDeployStack } from '../../infra/lib/leandeploy-stack';
import { LeanDeployPipelineStack } from '../../infra/lib/leandeploy-pipeline-stack';

describe('LeanDeployStack', () => {
  let template: Template;

  beforeAll(() => {
    const app = new cdk.App();
    const stack = new LeanDeployStack(app, 'TestLeanDeployStack', {
      env: { region: 'ap-south-1' },
    });
    template = Template.fromStack(stack);
  }, 30_000);

  it('provisions exactly three Lambda functions with Node.js 24.x, 128 MB memory, and 10s timeout', () => {
    template.resourceCountIs('AWS::Lambda::Function', 3);

    for (const serviceName of ['image-service', 'text-service', 'utility-service']) {
      template.hasResourceProperties('AWS::Lambda::Function', {
        FunctionName: `leandeploy-${serviceName}`,
        Runtime: 'nodejs24.x',
        MemorySize: 128,
        Timeout: 10,
        Handler: 'index.handler',
      });
    }
  });

  it('creates separate execution roles per Lambda function without S3 permissions', () => {
    template.resourceCountIs('AWS::IAM::Role', 3);

    const functions = template.findResources('AWS::Lambda::Function');
    const roleRefs = Object.values(functions).map(
      (resource) =>
        (resource as { Properties: { Role: { 'Fn::GetAtt': [string, string] } } }).Properties.Role[
          'Fn::GetAtt'
        ][0],
    );
    expect(new Set(roleRefs).size).toBe(3);

    const policies = template.findResources('AWS::IAM::Policy');
    for (const policyResource of Object.values(policies)) {
      const statements = (
        policyResource as {
          Properties: { PolicyDocument: { Statement: Array<{ Action: string | string[] }> } };
        }
      ).Properties.PolicyDocument.Statement;

      for (const statement of statements) {
        const actions = Array.isArray(statement.Action) ? statement.Action : [statement.Action];
        for (const action of actions) {
          expect(action.startsWith('s3:')).toBe(false);
        }
      }
    }
  });

  it('does not create Lambda aliases or published versions', () => {
    template.resourceCountIs('AWS::Lambda::Alias', 0);
    template.resourceCountIs('AWS::Lambda::Version', 0);
  });

  it('configures explicit CloudWatch log groups with 7-day retention for each service', () => {
    template.resourceCountIs('AWS::Logs::LogGroup', 3);

    for (const serviceName of ['image-service', 'text-service', 'utility-service']) {
      template.hasResourceProperties('AWS::Logs::LogGroup', {
        LogGroupName: `/aws/lambda/leandeploy-${serviceName}`,
        RetentionInDays: 7,
      });
    }
  });

  it('creates one private, S3-encrypted, versioned, SSL-enforced, retained S3 bucket with tmp-only lifecycle expiration', () => {
    template.resourceCountIs('AWS::S3::Bucket', 1);

    template.hasResource('AWS::S3::Bucket', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        BucketEncryption: {
          ServerSideEncryptionConfiguration: [
            {
              ServerSideEncryptionByDefault: {
                SSEAlgorithm: 'AES256',
              },
            },
          ],
        },
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        },
        VersioningConfiguration: {
          Status: 'Enabled',
        },
        LifecycleConfiguration: {
          Rules: [
            {
              Id: 'ExpireTemporaryArtifacts',
              Prefix: 'tmp/',
              Status: 'Enabled',
              ExpirationInDays: 7,
              NoncurrentVersionExpiration: {
                NoncurrentDays: 7,
              },
              AbortIncompleteMultipartUpload: {
                DaysAfterInitiation: 1,
              },
            },
          ],
        },
      },
    });

    template.hasResourceProperties('AWS::S3::BucketPolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: 'Deny',
            Condition: {
              Bool: {
                'aws:SecureTransport': 'false',
              },
            },
          }),
        ]),
      },
    });
  });

  it('exports the three Lambda function names and S3 bucket name as stack outputs', () => {
    template.hasOutput('ImageServiceFunctionName', {});
    template.hasOutput('TextServiceFunctionName', {});
    template.hasOutput('UtilityServiceFunctionName', {});
    template.hasOutput('ArtifactsBucketName', {});
  });

  it('preserves SDK-managed Lambda code when pinnedArtifacts are supplied', () => {
    const app = new cdk.App();
    const stack = new LeanDeployStack(app, 'PinnedLeanDeployStack', {
      env: { region: 'ap-south-1' },
      pinnedArtifacts: {
        'text-service': {
          bucketName: 'leandeploystack-artifactsbucket2aac5544-uzrwsszcsqbb',
          objectKey: 'releases/text-service/abc123.zip',
          objectVersion: 'v42',
        },
      },
    });

    const pinnedTemplate = Template.fromStack(stack);
    pinnedTemplate.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'leandeploy-text-service',
      Code: {
        S3Bucket: 'leandeploystack-artifactsbucket2aac5544-uzrwsszcsqbb',
        S3Key: 'releases/text-service/abc123.zip',
        S3ObjectVersion: 'v42',
      },
    });
  }, 30_000);
});

describe('LeanDeployPipelineStack', () => {
  let template: Template;

  beforeAll(() => {
    const app = new cdk.App();
    const stack = new LeanDeployPipelineStack(app, 'TestLeanDeployPipelineStack', {
      env: { region: 'ap-south-1' },
      artifactsBucketName: 'leandeploystack-artifactsbucket2aac5544-uzrwsszcsqbb',
    });
    template = Template.fromStack(stack);
  }, 30_000);

  it('provisions a cost-capped CodeBuild project with SMALL compute, 10m timeout, and S3 source/artifacts', () => {
    template.resourceCountIs('AWS::CodeBuild::Project', 1);
    template.hasResourceProperties('AWS::CodeBuild::Project', {
      Name: 'leandeploy-ci-pipeline',
      TimeoutInMinutes: 10,
      Environment: {
        ComputeType: 'BUILD_GENERAL1_SMALL',
        Image: 'aws/codebuild/standard:8.0',
        PrivilegedMode: false,
        Type: 'LINUX_CONTAINER',
      },
      Source: {
        Type: 'S3',
        BuildSpec: 'buildspec.yml',
        Location: 'leandeploystack-artifactsbucket2aac5544-uzrwsszcsqbb/tmp/source/leandeploy-source.zip',
      },
      Artifacts: {
        Type: 'S3',
        Location: 'leandeploystack-artifactsbucket2aac5544-uzrwsszcsqbb',
        Path: 'releases/codebuild',
        NamespaceType: 'BUILD_ID',
        Packaging: 'NONE',
      },
    });
  });

  it('configures an explicit CloudWatch LogGroup with 7-day retention and scoped IAM role', () => {
    template.resourceCountIs('AWS::Logs::LogGroup', 1);
    template.hasResourceProperties('AWS::Logs::LogGroup', {
      LogGroupName: '/aws/codebuild/leandeploy-ci-pipeline',
      RetentionInDays: 7,
    });

    template.resourceCountIs('AWS::IAM::Role', 1);
    template.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'leandeploy-ci-pipeline-role',
      AssumeRolePolicyDocument: {
        Statement: [
          {
            Action: 'sts:AssumeRole',
            Effect: 'Allow',
            Principal: { Service: 'codebuild.amazonaws.com' },
          },
        ],
      },
    });

    const policies = template.findResources('AWS::IAM::Policy');
    for (const policyResource of Object.values(policies)) {
      const statements = (
        policyResource as {
          Properties: { PolicyDocument: { Statement: Array<{ Resource: unknown }> } };
        }
      ).Properties.PolicyDocument.Statement;
      for (const stmt of statements) {
        expect(stmt.Resource).not.toBe('*');
      }
    }
  });

  it('does not define any Lambda functions or aliases in the pipeline stack', () => {
    template.resourceCountIs('AWS::Lambda::Function', 0);
    template.resourceCountIs('AWS::Lambda::Alias', 0);
  });
});
