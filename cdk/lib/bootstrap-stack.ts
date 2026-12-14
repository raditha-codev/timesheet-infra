import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';

export interface BootstrapStackProps extends cdk.StackProps {
  readonly awsRegion?: string;
  readonly allowDestroy?: boolean;
  readonly githubOrg?: string;
  readonly githubRepo?: string;
}

export class BootstrapStack extends cdk.Stack {
  public readonly stateBucket: s3.Bucket;
  public readonly lockTable: dynamodb.Table;
  public readonly ecrRepository: ecr.Repository;
  public readonly oidcProvider: iam.OpenIdConnectProvider;
  public readonly githubActionsRole: iam.Role;

  constructor(scope: Construct, id: string, props: BootstrapStackProps = {}) {
    super(scope, id, props);

    const awsRegion = props.awsRegion ?? 'us-east-1';
    const allowDestroy = props.allowDestroy ?? true;
    const githubOrg = props.githubOrg ?? 'Cognition-Partner-Workshops';
    const githubRepo = props.githubRepo ?? 'hosting-client-timesheet-app';
    const removalPolicy = allowDestroy ? cdk.RemovalPolicy.DESTROY : cdk.RemovalPolicy.RETAIN;

    cdk.Tags.of(this).add('Environment', 'shared');
    cdk.Tags.of(this).add('Project', 'client-timesheet-app');
    cdk.Tags.of(this).add('ManagedBy', 'cdk-bootstrap');

    this.stateBucket = new s3.Bucket(this, 'TerraformStateBucket', {
      bucketName: `client-timesheet-terraform-state-${this.account}`,
      versioned: true,
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      removalPolicy,
      autoDeleteObjects: allowDestroy,
    });
    cdk.Tags.of(this.stateBucket).add('Name', 'Terraform State Bucket');

    this.lockTable = new dynamodb.Table(this, 'TerraformLockTable', {
      tableName: 'client-timesheet-terraform-locks',
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      partitionKey: {
        name: 'LockID',
        type: dynamodb.AttributeType.STRING,
      },
      removalPolicy,
    });
    cdk.Tags.of(this.lockTable).add('Name', 'Terraform Lock Table');

    this.ecrRepository = new ecr.Repository(this, 'AppEcrRepository', {
      repositoryName: 'client-timesheet-app',
      imageTagMutability: ecr.TagMutability.MUTABLE,
      imageScanOnPush: true,
      removalPolicy,
      emptyOnDelete: allowDestroy,
      lifecycleRules: [
        {
          rulePriority: 1,
          description: 'Keep last 10 images',
          tagStatus: ecr.TagStatus.ANY,
          maxImageCount: 10,
        },
      ],
    });
    cdk.Tags.of(this.ecrRepository).add('Name', 'Client Timesheet App ECR');

    this.oidcProvider = new iam.OpenIdConnectProvider(this, 'GitHubActionsOidcProvider', {
      url: 'https://token.actions.githubusercontent.com',
      clientIds: ['sts.amazonaws.com'],
      thumbprints: ['6938fd4d98bab03faadb97b34396831e3780aea1'],
    });
    cdk.Tags.of(this.oidcProvider).add('Name', 'GitHub Actions OIDC Provider');

    this.githubActionsRole = new iam.Role(this, 'GitHubActionsDeployRole', {
      roleName: 'client-timesheet-github-actions-deploy',
      assumedBy: new iam.WebIdentityPrincipal(this.oidcProvider.openIdConnectProviderArn, {
        StringEquals: {
          'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
        },
        StringLike: {
          'token.actions.githubusercontent.com:sub': `repo:${githubOrg}/${githubRepo}:*`,
        },
      }),
      inlinePolicies: {
        'ecr-push-pull': new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              sid: 'ECRGetAuthToken',
              effect: iam.Effect.ALLOW,
              actions: ['ecr:GetAuthorizationToken'],
              resources: ['*'],
            }),
            new iam.PolicyStatement({
              sid: 'ECRPushPull',
              effect: iam.Effect.ALLOW,
              actions: [
                'ecr:BatchCheckLayerAvailability',
                'ecr:GetDownloadUrlForLayer',
                'ecr:BatchGetImage',
                'ecr:PutImage',
                'ecr:InitiateLayerUpload',
                'ecr:UploadLayerPart',
                'ecr:CompleteLayerUpload',
              ],
              resources: [this.ecrRepository.repositoryArn],
            }),
          ],
        }),
        'ec2-describe': new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              sid: 'EC2DescribeInstances',
              effect: iam.Effect.ALLOW,
              actions: ['ec2:DescribeInstances'],
              resources: ['*'],
              conditions: {
                StringEquals: {
                  'ec2:ResourceTag/Project': 'client-timesheet-app',
                },
              },
            }),
            new iam.PolicyStatement({
              sid: 'EC2DescribeAll',
              effect: iam.Effect.ALLOW,
              actions: ['ec2:DescribeInstances'],
              resources: ['*'],
            }),
          ],
        }),
        'ssm-send-command': new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              sid: 'SSMSendCommand',
              effect: iam.Effect.ALLOW,
              actions: ['ssm:SendCommand'],
              resources: [
                `arn:aws:ssm:${awsRegion}::document/AWS-RunShellScript`,
                `arn:aws:ec2:${awsRegion}:${this.account}:instance/*`,
              ],
              conditions: {
                StringEquals: {
                  'ssm:resourceTag/Project': 'client-timesheet-app',
                },
              },
            }),
            new iam.PolicyStatement({
              sid: 'SSMGetCommandInvocation',
              effect: iam.Effect.ALLOW,
              actions: ['ssm:GetCommandInvocation'],
              resources: ['*'],
            }),
          ],
        }),
        'lambda-deploy': new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              sid: 'LambdaUpdateCode',
              effect: iam.Effect.ALLOW,
              actions: [
                'lambda:UpdateFunctionCode',
                'lambda:GetFunction',
                'lambda:GetFunctionConfiguration',
              ],
              resources: [
                `arn:aws:lambda:${awsRegion}:${this.account}:function:client-timesheet-app-*`,
              ],
            }),
          ],
        }),
        's3-frontend-deploy': new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              sid: 'S3FrontendDeploy',
              effect: iam.Effect.ALLOW,
              actions: [
                's3:PutObject',
                's3:GetObject',
                's3:DeleteObject',
                's3:ListBucket',
              ],
              resources: [
                `arn:aws:s3:::client-timesheet-app-frontend-${this.account}`,
                `arn:aws:s3:::client-timesheet-app-frontend-${this.account}/*`,
              ],
            }),
            new iam.PolicyStatement({
              sid: 'TerraformStateAccess',
              effect: iam.Effect.ALLOW,
              actions: ['s3:GetObject', 's3:PutObject', 's3:ListBucket'],
              resources: [
                this.stateBucket.bucketArn,
                `${this.stateBucket.bucketArn}/*`,
              ],
            }),
            new iam.PolicyStatement({
              sid: 'DynamoDBStateLock',
              effect: iam.Effect.ALLOW,
              actions: [
                'dynamodb:GetItem',
                'dynamodb:PutItem',
                'dynamodb:DeleteItem',
              ],
              resources: [this.lockTable.tableArn],
            }),
          ],
        }),
        'ecs-sonarqube': new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              sid: 'ECSDescribe',
              effect: iam.Effect.ALLOW,
              actions: [
                'ecs:DescribeServices',
                'ecs:DescribeTasks',
                'ecs:ListTasks',
                'ecs:UpdateService',
              ],
              resources: ['*'],
              conditions: {
                StringEquals: {
                  'ecs:cluster': `arn:aws:ecs:${awsRegion}:${this.account}:cluster/client-timesheet-app-sonarqube`,
                },
              },
            }),
            new iam.PolicyStatement({
              sid: 'ECSClusterAccess',
              effect: iam.Effect.ALLOW,
              actions: [
                'ecs:DescribeServices',
                'ecs:DescribeTasks',
                'ecs:ListTasks',
                'ecs:UpdateService',
              ],
              resources: [
                `arn:aws:ecs:${awsRegion}:${this.account}:cluster/client-timesheet-app-sonarqube`,
                `arn:aws:ecs:${awsRegion}:${this.account}:service/client-timesheet-app-sonarqube/*`,
                `arn:aws:ecs:${awsRegion}:${this.account}:task/client-timesheet-app-sonarqube/*`,
              ],
            }),
            new iam.PolicyStatement({
              sid: 'EC2DescribeNetworkInterfaces',
              effect: iam.Effect.ALLOW,
              actions: ['ec2:DescribeNetworkInterfaces'],
              resources: ['*'],
            }),
          ],
        }),
      },
    });
    cdk.Tags.of(this.githubActionsRole).add('Name', 'GitHub Actions Deploy Role');

    new cdk.CfnOutput(this, 'TerraformStateBucketOutput', {
      value: this.stateBucket.bucketName,
      description: 'S3 bucket for Terraform state',
    });

    new cdk.CfnOutput(this, 'TerraformLockTableOutput', {
      value: this.lockTable.tableName,
      description: 'DynamoDB table for Terraform state locking',
    });

    new cdk.CfnOutput(this, 'EcrRepositoryUrlOutput', {
      value: this.ecrRepository.repositoryUri,
      description: 'ECR repository URL for the application',
    });

    new cdk.CfnOutput(this, 'EcrRepositoryNameOutput', {
      value: this.ecrRepository.repositoryName,
      description: 'ECR repository name',
    });

    new cdk.CfnOutput(this, 'AwsAccountIdOutput', {
      value: this.account,
      description: 'AWS Account ID',
    });

    new cdk.CfnOutput(this, 'GithubActionsRoleArnOutput', {
      value: this.githubActionsRole.roleArn,
      description: 'IAM Role ARN for GitHub Actions to assume via OIDC',
    });

    new cdk.CfnOutput(this, 'GithubActionsOidcProviderArnOutput', {
      value: this.oidcProvider.openIdConnectProviderArn,
      description: 'GitHub Actions OIDC Provider ARN',
    });
  }
}
