import { beforeAll, describe, expect, it } from 'vitest';
import * as cdk from 'aws-cdk-lib/core';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { LeanDeployStack } from '../../infra/lib/leandeploy-stack';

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
});
