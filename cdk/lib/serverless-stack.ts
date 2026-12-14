import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as efs from 'aws-cdk-lib/aws-efs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';

export interface ServerlessStackProps extends cdk.StackProps {
  readonly awsRegion?: string;
  readonly environment?: string;
  readonly appName?: string;
  readonly frontendDomain?: string;
  readonly lambdaMemorySize?: number;
  readonly lambdaTimeout?: number;
  readonly enableSonarqube?: boolean;
  readonly sonarqubeCpu?: number;
  readonly sonarqubeMemory?: number;
  readonly vpcId?: string;
  readonly subnetIds?: string[];
  readonly availabilityZones?: string[];
}

export class ServerlessStack extends cdk.Stack {
  public readonly usersTable: dynamodb.Table;
  public readonly clientsTable: dynamodb.Table;
  public readonly workEntriesTable: dynamodb.Table;
  public readonly frontendBucket: s3.Bucket;
  public readonly apiFunction: lambda.Function;
  public readonly apiFunctionUrl: lambda.FunctionUrl;
  public readonly httpApi: apigwv2.HttpApi;

  constructor(scope: Construct, id: string, props: ServerlessStackProps = {}) {
    super(scope, id, props);

    const awsRegion = props.awsRegion ?? 'us-east-1';
    const environment = props.environment ?? 'production';
    const appName = props.appName ?? 'client-timesheet-app';
    const frontendDomain = props.frontendDomain ?? '';
    const lambdaMemorySize = props.lambdaMemorySize ?? 256;
    const lambdaTimeout = props.lambdaTimeout ?? 30;
    const enableSonarqube = props.enableSonarqube ?? true;
    const sonarqubeCpu = props.sonarqubeCpu ?? 512;
    const sonarqubeMemory = props.sonarqubeMemory ?? 2048;

    cdk.Tags.of(this).add('Environment', environment);
    cdk.Tags.of(this).add('Project', appName);
    cdk.Tags.of(this).add('ManagedBy', 'cdk');

    // =========================================================================
    // DynamoDB Tables
    // =========================================================================

    this.usersTable = new dynamodb.Table(this, 'UsersTable', {
      tableName: `${appName}-users`,
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      partitionKey: {
        name: 'email',
        type: dynamodb.AttributeType.STRING,
      },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    cdk.Tags.of(this.usersTable).add('Name', 'Users Table');

    this.clientsTable = new dynamodb.Table(this, 'ClientsTable', {
      tableName: `${appName}-clients`,
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      partitionKey: {
        name: 'id',
        type: dynamodb.AttributeType.STRING,
      },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    this.clientsTable.addGlobalSecondaryIndex({
      indexName: 'user_email-index',
      partitionKey: {
        name: 'user_email',
        type: dynamodb.AttributeType.STRING,
      },
      projectionType: dynamodb.ProjectionType.ALL,
    });
    cdk.Tags.of(this.clientsTable).add('Name', 'Clients Table');

    this.workEntriesTable = new dynamodb.Table(this, 'WorkEntriesTable', {
      tableName: `${appName}-work-entries`,
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      partitionKey: {
        name: 'id',
        type: dynamodb.AttributeType.STRING,
      },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    this.workEntriesTable.addGlobalSecondaryIndex({
      indexName: 'user_email-index',
      partitionKey: {
        name: 'user_email',
        type: dynamodb.AttributeType.STRING,
      },
      projectionType: dynamodb.ProjectionType.ALL,
    });
    this.workEntriesTable.addGlobalSecondaryIndex({
      indexName: 'client_id-index',
      partitionKey: {
        name: 'client_id',
        type: dynamodb.AttributeType.STRING,
      },
      projectionType: dynamodb.ProjectionType.ALL,
    });
    cdk.Tags.of(this.workEntriesTable).add('Name', 'Work Entries Table');

    // =========================================================================
    // S3 Bucket for Frontend (Static Website Hosting - intentionally public)
    // =========================================================================

    this.frontendBucket = new s3.Bucket(this, 'FrontendBucket', {
      bucketName: `${appName}-frontend-${this.account}`,
      websiteIndexDocument: 'index.html',
      websiteErrorDocument: 'index.html',
      blockPublicAccess: new s3.BlockPublicAccess({
        blockPublicAcls: false,
        blockPublicPolicy: false,
        ignorePublicAcls: false,
        restrictPublicBuckets: false,
      }),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });
    this.frontendBucket.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'PublicReadGetObject',
        effect: iam.Effect.ALLOW,
        principals: [new iam.AnyPrincipal()],
        actions: ['s3:GetObject'],
        resources: [this.frontendBucket.arnForObjects('*')],
      }),
    );
    cdk.Tags.of(this.frontendBucket).add('Name', 'Frontend Bucket');

    // =========================================================================
    // Lambda Function for Backend API
    // =========================================================================

    const lambdaRole = new iam.Role(this, 'LambdaRole', {
      roleName: `${appName}-lambda-role`,
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
      ],
      inlinePolicies: {
        'dynamodb-access': new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: [
                'dynamodb:GetItem',
                'dynamodb:PutItem',
                'dynamodb:UpdateItem',
                'dynamodb:DeleteItem',
                'dynamodb:Query',
                'dynamodb:Scan',
              ],
              resources: [
                this.usersTable.tableArn,
                `${this.usersTable.tableArn}/index/*`,
                this.clientsTable.tableArn,
                `${this.clientsTable.tableArn}/index/*`,
                this.workEntriesTable.tableArn,
                `${this.workEntriesTable.tableArn}/index/*`,
              ],
            }),
          ],
        }),
      },
    });

    this.apiFunction = new lambda.Function(this, 'ApiFunction', {
      functionName: `${appName}-api`,
      role: lambdaRole,
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'lambda.handler',
      memorySize: lambdaMemorySize,
      timeout: cdk.Duration.seconds(lambdaTimeout),
      code: lambda.Code.fromAsset(path.join(__dirname, '..', 'assets', 'lambda-placeholder.zip')),
      environment: {
        NODE_ENV: environment,
        DB_MODE: 'dynamodb',
        USERS_TABLE: this.usersTable.tableName,
        CLIENTS_TABLE: this.clientsTable.tableName,
        WORK_ENTRIES_TABLE: this.workEntriesTable.tableName,
        FRONTEND_URL: frontendDomain || this.frontendBucket.bucketWebsiteDomainName,
      },
    });

    this.apiFunctionUrl = this.apiFunction.addFunctionUrl({
      authType: lambda.FunctionUrlAuthType.NONE,
      cors: {
        allowedOrigins: ['*'],
        allowedMethods: [lambda.HttpMethod.ALL],
        allowedHeaders: ['*'],
        allowCredentials: false,
        maxAge: cdk.Duration.seconds(86400),
      },
    });

    // =========================================================================
    // API Gateway (HTTP API)
    // =========================================================================

    const lambdaIntegration = new HttpLambdaIntegration('LambdaIntegration', this.apiFunction, {
      payloadFormatVersion: apigwv2.PayloadFormatVersion.VERSION_2_0,
    });

    this.httpApi = new apigwv2.HttpApi(this, 'HttpApi', {
      apiName: `${appName}-api`,
      createDefaultStage: true,
      corsPreflight: {
        allowOrigins: ['*'],
        allowMethods: [
          apigwv2.CorsHttpMethod.GET,
          apigwv2.CorsHttpMethod.POST,
          apigwv2.CorsHttpMethod.PUT,
          apigwv2.CorsHttpMethod.DELETE,
          apigwv2.CorsHttpMethod.OPTIONS,
        ],
        allowHeaders: ['*'],
        allowCredentials: false,
        maxAge: cdk.Duration.seconds(86400),
      },
      defaultIntegration: lambdaIntegration,
    });

    // =========================================================================
    // SonarQube on Fargate Spot (Conditional)
    // =========================================================================

    let sonarqubeCluster: ecs.Cluster | undefined;
    let sonarqubeService: ecs.FargateService | undefined;

    if (enableSonarqube) {
      const vpc = this.resolveDefaultVpc(
        awsRegion,
        props.vpcId,
        props.subnetIds,
        props.availabilityZones,
      );
      const seenAzs = new Set<string>();
      const sonarqubeSubnets = vpc.publicSubnets
        .filter((subnet) => {
          if (seenAzs.has(subnet.availabilityZone)) {
            return false;
          }
          seenAzs.add(subnet.availabilityZone);
          return true;
        })
        .slice(0, 2);

      const sonarqubeSg = new ec2.SecurityGroup(this, 'SonarqubeSecurityGroup', {
        vpc,
        securityGroupName: `${appName}-sonarqube-sg`,
        description: 'Security group for SonarQube',
        allowAllOutbound: true,
      });
      sonarqubeSg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(9000), 'SonarQube Web UI');
      cdk.Tags.of(sonarqubeSg).add('Name', 'SonarQube Security Group');

      sonarqubeCluster = new ecs.Cluster(this, 'SonarqubeCluster', {
        clusterName: `${appName}-sonarqube`,
        vpc,
        containerInsightsV2: ecs.ContainerInsights.DISABLED,
      });

      const capacityProviderAssoc = new ecs.CfnClusterCapacityProviderAssociations(
        this,
        'SonarqubeCapacityProviders',
        {
          cluster: sonarqubeCluster.clusterName,
          capacityProviders: ['FARGATE_SPOT'],
          defaultCapacityProviderStrategy: [
            {
              capacityProvider: 'FARGATE_SPOT',
              weight: 1,
            },
          ],
        },
      );

      const ecsTaskExecutionRole = new iam.Role(this, 'EcsTaskExecutionRole', {
        roleName: `${appName}-sonarqube-execution-role`,
        assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
        managedPolicies: [
          iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AmazonECSTaskExecutionRolePolicy'),
        ],
        inlinePolicies: {
          'cloudwatch-logs': new iam.PolicyDocument({
            statements: [
              new iam.PolicyStatement({
                effect: iam.Effect.ALLOW,
                actions: [
                  'logs:CreateLogGroup',
                  'logs:CreateLogStream',
                  'logs:PutLogEvents',
                ],
                resources: [`arn:aws:logs:${awsRegion}:*:log-group:/ecs/${appName}-sonarqube:*`],
              }),
            ],
          }),
        },
      });

      const efsSg = new ec2.SecurityGroup(this, 'SonarqubeEfsSecurityGroup', {
        vpc,
        securityGroupName: `${appName}-sonarqube-efs-sg`,
        description: 'Security group for SonarQube EFS',
        allowAllOutbound: true,
      });
      efsSg.addIngressRule(sonarqubeSg, ec2.Port.tcp(2049), 'NFS from SonarQube');
      cdk.Tags.of(efsSg).add('Name', 'SonarQube EFS Security Group');

      const efsFileSystem = new efs.FileSystem(this, 'SonarqubeEfs', {
        vpc,
        vpcSubnets: { subnets: sonarqubeSubnets },
        securityGroup: efsSg,
        encrypted: false,
        lifecyclePolicy: efs.LifecyclePolicy.AFTER_7_DAYS,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });
      cdk.Tags.of(efsFileSystem).add('Name', 'SonarQube Data');

      const sonarqubeLogGroup = new logs.LogGroup(this, 'SonarqubeLogGroup', {
        logGroupName: `/ecs/${appName}-sonarqube`,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });

      const taskDefinition = new ecs.FargateTaskDefinition(this, 'SonarqubeTaskDefinition', {
        family: `${appName}-sonarqube`,
        cpu: sonarqubeCpu,
        memoryLimitMiB: sonarqubeMemory,
        executionRole: ecsTaskExecutionRole,
        volumes: [
          {
            name: 'sonarqube-data',
            efsVolumeConfiguration: {
              fileSystemId: efsFileSystem.fileSystemId,
            },
          },
        ],
      });

      taskDefinition.addContainer('sonarqube', {
        image: ecs.ContainerImage.fromRegistry('sonarqube:lts-community'),
        essential: true,
        portMappings: [
          {
            containerPort: 9000,
            hostPort: 9000,
            protocol: ecs.Protocol.TCP,
          },
        ],
        environment: {
          SONAR_ES_BOOTSTRAP_CHECKS_DISABLE: 'true',
        },
        logging: ecs.LogDrivers.awsLogs({
          streamPrefix: 'sonarqube',
          logGroup: sonarqubeLogGroup,
        }),
      });

      sonarqubeService = new ecs.FargateService(this, 'SonarqubeService', {
        serviceName: 'sonarqube',
        cluster: sonarqubeCluster,
        taskDefinition,
        desiredCount: 1,
        assignPublicIp: true,
        vpcSubnets: { subnets: sonarqubeSubnets },
        securityGroups: [sonarqubeSg],
        capacityProviderStrategies: [
          {
            capacityProvider: 'FARGATE_SPOT',
            weight: 1,
          },
        ],
      });
      sonarqubeService.node.addDependency(capacityProviderAssoc);
    }

    // =========================================================================
    // Outputs
    // =========================================================================

    new cdk.CfnOutput(this, 'ApiEndpoint', {
      value: this.httpApi.apiEndpoint,
      description: 'API Gateway endpoint URL',
    });

    new cdk.CfnOutput(this, 'LambdaFunctionUrl', {
      value: this.apiFunctionUrl.url,
      description: 'Lambda function URL (direct access)',
    });

    new cdk.CfnOutput(this, 'FrontendUrl', {
      value: this.frontendBucket.bucketWebsiteUrl,
      description: 'S3 website URL for frontend',
    });

    new cdk.CfnOutput(this, 'FrontendBucketOutput', {
      value: this.frontendBucket.bucketName,
      description: 'S3 bucket name for frontend deployment',
    });

    new cdk.CfnOutput(this, 'DynamoDbTables', {
      value: this.toJsonString({
        users: this.usersTable.tableName,
        clients: this.clientsTable.tableName,
        work_entries: this.workEntriesTable.tableName,
      }),
      description: 'DynamoDB table names',
    });

    new cdk.CfnOutput(this, 'LambdaFunctionName', {
      value: this.apiFunction.functionName,
      description: 'Lambda function name for deployments',
    });

    if (sonarqubeCluster && sonarqubeService) {
      new cdk.CfnOutput(this, 'SonarqubeClusterOutput', {
        value: sonarqubeCluster.clusterName,
        description: 'ECS cluster name for SonarQube',
      });

      new cdk.CfnOutput(this, 'SonarqubeServiceOutput', {
        value: sonarqubeService.serviceName,
        description: 'ECS service name for SonarQube',
      });
    }

    new cdk.CfnOutput(this, 'SonarqubeInfo', {
      value: enableSonarqube
        ? 'SonarQube runs on Fargate Spot. Get the public IP from ECS task. Default login: admin/admin'
        : 'SonarQube disabled',
      description: 'SonarQube access information',
    });
  }

  private resolveDefaultVpc(
    awsRegion: string,
    vpcId?: string,
    subnetIds?: string[],
    availabilityZones?: string[],
  ): ec2.IVpc {
    if (vpcId) {
      if (!subnetIds || subnetIds.length === 0) {
        if (!cdk.Token.isUnresolved(this.account)) {
          return ec2.Vpc.fromLookup(this, 'DefaultVpc', { vpcId });
        }
        throw new Error(
          'ServerlessStack requires "subnetIds" when "vpcId" is specified without AWS account lookup.',
        );
      }

      const azs =
        availabilityZones && availabilityZones.length === subnetIds.length
          ? availabilityZones
          : subnetIds.map((_, idx) => `${awsRegion}${String.fromCharCode(97 + idx)}`);

      return ec2.Vpc.fromVpcAttributes(this, 'DefaultVpc', {
        vpcId,
        availabilityZones: azs,
        publicSubnetIds: subnetIds,
      });
    }

    if (!cdk.Token.isUnresolved(this.account)) {
      return ec2.Vpc.fromLookup(this, 'DefaultVpc', { isDefault: true });
    }

    const defaultVpcId = new cdk.CfnParameter(this, 'DefaultVpcId', {
      type: 'AWS::EC2::VPC::Id',
      description: 'Default VPC ID (used when synthesizing without AWS account lookup)',
    });
    const defaultSubnetId1 = new cdk.CfnParameter(this, 'DefaultSubnetId1', {
      type: 'AWS::EC2::Subnet::Id',
      description: 'First default public subnet ID (used when synthesizing without AWS account lookup)',
    });
    const defaultSubnetId2 = new cdk.CfnParameter(this, 'DefaultSubnetId2', {
      type: 'AWS::EC2::Subnet::Id',
      description: 'Second default public subnet ID (used when synthesizing without AWS account lookup)',
    });

    return ec2.Vpc.fromVpcAttributes(this, 'DefaultVpc', {
      vpcId: defaultVpcId.valueAsString,
      availabilityZones: [`${awsRegion}a`, `${awsRegion}b`],
      publicSubnetIds: [defaultSubnetId1.valueAsString, defaultSubnetId2.valueAsString],
    });
  }
}
