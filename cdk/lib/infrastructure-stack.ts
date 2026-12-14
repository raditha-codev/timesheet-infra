import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';

export interface InfrastructureStackProps extends cdk.StackProps {
  readonly awsRegion?: string;
  readonly environment?: string;
  readonly instanceType?: string;
  readonly ecrRepositoryUrl?: string;
  readonly ecrRepositoryArn?: string;
  readonly appPort?: number;
  readonly vpcId?: string;
  readonly subnetIds?: string[];
  readonly availabilityZones?: string[];
}

export class InfrastructureStack extends cdk.Stack {
  public readonly securityGroup: ec2.SecurityGroup;
  public readonly instance: ec2.Instance;
  public readonly eip: ec2.CfnEIP;

  constructor(scope: Construct, id: string, props: InfrastructureStackProps = {}) {
    super(scope, id, props);

    const hasEcrUrl = Boolean(props.ecrRepositoryUrl);
    const hasEcrArn = Boolean(props.ecrRepositoryArn);
    if (hasEcrUrl !== hasEcrArn) {
      throw new Error(
        'InfrastructureStack requires both "ecrRepositoryUrl" and "ecrRepositoryArn" when overriding either.',
      );
    }

    const awsRegion = props.awsRegion ?? 'us-east-1';
    const environment = props.environment ?? 'production';
    const instanceType = props.instanceType ?? 't3.micro';
    const appPort = props.appPort ?? 3001;
    const ecrRepositoryUrl =
      props.ecrRepositoryUrl ||
      `${this.account}.dkr.ecr.${this.region}.${this.urlSuffix}/client-timesheet-app`;
    const ecrRepositoryArn =
      props.ecrRepositoryArn ||
      `arn:${this.partition}:ecr:${this.region}:${this.account}:repository/client-timesheet-app`;

    cdk.Tags.of(this).add('Environment', environment);
    cdk.Tags.of(this).add('Project', 'client-timesheet-app');

    const { vpc, omitInstanceAz } = this.resolveDefaultVpc(
      awsRegion,
      props.vpcId,
      props.subnetIds,
      props.availabilityZones,
    );

    this.securityGroup = new ec2.SecurityGroup(this, 'AppSecurityGroup', {
      vpc,
      securityGroupName: 'client-timesheet-app-sg',
      description: 'Security group for Client Timesheet App',
      allowAllOutbound: true,
    });
    this.securityGroup.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(80), 'HTTP');
    this.securityGroup.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), 'HTTPS');
    cdk.Tags.of(this.securityGroup).add('Name', 'client-timesheet-app-sg');

    const ec2Role = new iam.Role(this, 'Ec2Role', {
      roleName: 'client-timesheet-ec2-role',
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore'),
      ],
      inlinePolicies: {
        'ecr-access-policy': new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              sid: 'ECRGetAuthToken',
              effect: iam.Effect.ALLOW,
              actions: ['ecr:GetAuthorizationToken'],
              resources: ['*'],
            }),
            new iam.PolicyStatement({
              sid: 'ECRPullImages',
              effect: iam.Effect.ALLOW,
              actions: [
                'ecr:BatchCheckLayerAvailability',
                'ecr:GetDownloadUrlForLayer',
                'ecr:BatchGetImage',
              ],
              resources: [ecrRepositoryArn],
            }),
          ],
        }),
      },
    });
    cdk.Tags.of(ec2Role).add('Name', 'client-timesheet-ec2-role');

    const instanceProfile = new iam.InstanceProfile(this, 'Ec2InstanceProfile', {
      instanceProfileName: 'client-timesheet-ec2-profile',
      role: ec2Role,
    });

    const userDataScript = `#!/bin/bash
set -e

# Log all output
exec > >(tee /var/log/user-data.log|logger -t user-data -s 2>/dev/console) 2>&1

echo "Starting user data script..."

# Update system
dnf update -y

# Install and start SSM agent (required for SSM Session Manager access)
dnf install -y amazon-ssm-agent
systemctl enable amazon-ssm-agent
systemctl start amazon-ssm-agent

# Install Docker
dnf install -y docker
systemctl start docker
systemctl enable docker

# Add ec2-user to docker group
usermod -aG docker ec2-user

# Install AWS CLI (already installed on AL2023, but ensure it's available)
dnf install -y aws-cli

# Create app directory
mkdir -p /opt/app
mkdir -p /opt/app/data

# Create deployment script
cat > /opt/app/deploy.sh << 'DEPLOY_SCRIPT'
#!/bin/bash
set -e

AWS_REGION="${awsRegion}"
ECR_REPOSITORY="${ecrRepositoryUrl}"
APP_PORT="${appPort}"

echo "Logging into ECR..."
aws ecr get-login-password --region $AWS_REGION | docker login --username AWS --password-stdin $ECR_REPOSITORY

echo "Pulling latest image..."
docker pull $ECR_REPOSITORY:latest

echo "Stopping existing container..."
docker stop client-timesheet-app 2>/dev/null || true
docker rm client-timesheet-app 2>/dev/null || true

echo "Starting new container..."
docker run -d \\
  --name client-timesheet-app \\
  --restart unless-stopped \\
  -p 80:$APP_PORT \\
  -v /opt/app/data:/app/data \\
  -e NODE_ENV=production \\
  -e PORT=$APP_PORT \\
  -e DATABASE_PATH=/app/data/timesheet.db \\
  $ECR_REPOSITORY:latest

echo "Cleaning up old images..."
docker image prune -f

echo "Deployment complete!"
DEPLOY_SCRIPT

chmod +x /opt/app/deploy.sh

# Create systemd service for auto-restart
cat > /etc/systemd/system/client-timesheet-app.service << 'SERVICE'
[Unit]
Description=Client Timesheet App
After=docker.service
Requires=docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/opt/app/deploy.sh
ExecStop=/usr/bin/docker stop client-timesheet-app

[Install]
WantedBy=multi-user.target
SERVICE

systemctl daemon-reload
systemctl enable client-timesheet-app

echo "User data script completed successfully!"
`;

    // CloudFormation replaces AWS::EC2::Instance using create-before-destroy by default.
    this.instance = new ec2.Instance(this, 'AppInstance', {
      vpc,
      vpcSubnets: { subnets: [vpc.publicSubnets[0]] },
      instanceType: new ec2.InstanceType(instanceType),
      machineImage: ec2.MachineImage.latestAmazonLinux2023(),
      securityGroup: this.securityGroup,
      instanceProfile,
      blockDevices: [
        {
          deviceName: '/dev/xvda',
          volume: ec2.BlockDeviceVolume.ebs(20, {
            volumeType: ec2.EbsDeviceVolumeType.GP3,
            encrypted: true,
          }),
        },
      ],
      userData: ec2.UserData.custom(userDataScript),
    });
    if (omitInstanceAz) {
      const cfnInstance = this.instance.node.defaultChild as ec2.CfnInstance;
      cfnInstance.addPropertyDeletionOverride('AvailabilityZone');
    }
    cdk.Tags.of(this.instance).add('Name', 'client-timesheet-app');

    this.eip = new ec2.CfnEIP(this, 'AppEip', {
      instanceId: this.instance.instanceId,
      domain: 'vpc',
      tags: [
        { key: 'Name', value: 'client-timesheet-app-eip' },
        { key: 'Environment', value: environment },
        { key: 'Project', value: 'client-timesheet-app' },
      ],
    });

    new cdk.CfnOutput(this, 'InstanceId', {
      value: this.instance.instanceId,
      description: 'EC2 instance ID',
    });

    new cdk.CfnOutput(this, 'InstancePublicIp', {
      value: this.eip.ref,
      description: 'EC2 instance public IP (Elastic IP)',
    });

    new cdk.CfnOutput(this, 'InstancePublicDns', {
      value: this.instance.instancePublicDnsName,
      description: 'EC2 instance public DNS',
    });

    new cdk.CfnOutput(this, 'AppUrl', {
      value: `http://${this.eip.ref}`,
      description: 'Application URL',
    });

    new cdk.CfnOutput(this, 'SecurityGroupId', {
      value: this.securityGroup.securityGroupId,
      description: 'Security group ID',
    });
  }

  private resolveDefaultVpc(
    awsRegion: string,
    vpcId?: string,
    subnetIds?: string[],
    availabilityZones?: string[],
  ): { vpc: ec2.IVpc; omitInstanceAz: boolean } {
    if (vpcId) {
      if (!subnetIds || subnetIds.length === 0) {
        if (!cdk.Token.isUnresolved(this.account)) {
          return {
            vpc: ec2.Vpc.fromLookup(this, 'DefaultVpc', { vpcId }),
            omitInstanceAz: false,
          };
        }
        throw new Error(
          'InfrastructureStack requires "subnetIds" when "vpcId" is specified without AWS account lookup.',
        );
      }

      const hasExplicitAzs =
        availabilityZones !== undefined && availabilityZones.length === subnetIds.length;
      const azs = hasExplicitAzs
        ? availabilityZones
        : subnetIds.map((_, idx) => `${awsRegion}${String.fromCharCode(97 + idx)}`);

      return {
        vpc: ec2.Vpc.fromVpcAttributes(this, 'DefaultVpc', {
          vpcId,
          availabilityZones: azs,
          publicSubnetIds: subnetIds,
        }),
        omitInstanceAz: !hasExplicitAzs,
      };
    }

    if (!cdk.Token.isUnresolved(this.account)) {
      return {
        vpc: ec2.Vpc.fromLookup(this, 'DefaultVpc', { isDefault: true }),
        omitInstanceAz: false,
      };
    }

    const defaultVpcId = new cdk.CfnParameter(this, 'DefaultVpcId', {
      type: 'AWS::EC2::VPC::Id',
      description: 'Default VPC ID (used when synthesizing without AWS account lookup)',
    });
    const defaultSubnetId = new cdk.CfnParameter(this, 'DefaultSubnetId', {
      type: 'AWS::EC2::Subnet::Id',
      description: 'Default public subnet ID (used when synthesizing without AWS account lookup)',
    });

    return {
      vpc: ec2.Vpc.fromVpcAttributes(this, 'DefaultVpc', {
        vpcId: defaultVpcId.valueAsString,
        availabilityZones: [`${awsRegion}a`],
        publicSubnetIds: [defaultSubnetId.valueAsString],
      }),
      omitInstanceAz: true,
    };
  }
}
