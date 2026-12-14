#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { BootstrapStack } from '../lib/bootstrap-stack';
import { InfrastructureStack } from '../lib/infrastructure-stack';
import { ServerlessStack } from '../lib/serverless-stack';

function getStringContext(app: cdk.App, key: string, defaultValue: string): string {
  const value = app.node.tryGetContext(key);
  if (value === undefined || value === null) {
    return defaultValue;
  }
  return String(value);
}

function getBooleanContext(app: cdk.App, key: string, defaultValue: boolean): boolean {
  const value = app.node.tryGetContext(key);
  if (value === undefined || value === null) {
    return defaultValue;
  }
  if (typeof value === 'boolean') {
    return value;
  }
  return String(value).toLowerCase() === 'true';
}

function getNumberContext(app: cdk.App, key: string, defaultValue: number): number {
  const value = app.node.tryGetContext(key);
  if (value === undefined || value === null) {
    return defaultValue;
  }
  const parsed = Number(value);
  if (Number.isNaN(parsed)) {
    throw new Error(`Context "${key}" must be a valid number, received: ${value}`);
  }
  return parsed;
}

const app = new cdk.App();

const awsRegion = getStringContext(app, 'awsRegion', 'us-east-1');
const account = process.env.CDK_DEFAULT_ACCOUNT;
const env: cdk.Environment | undefined = account ? { account, region: awsRegion } : undefined;

const allowDestroy = getBooleanContext(app, 'allowDestroy', true);
const githubOrg = getStringContext(app, 'githubOrg', 'Cognition-Partner-Workshops');
const githubRepo = getStringContext(app, 'githubRepo', 'hosting-client-timesheet-app');

const environment = getStringContext(app, 'environment', 'production');
const instanceType = getStringContext(app, 'instanceType', 't3.micro');
const ecrRepositoryUrl = getStringContext(app, 'ecrRepositoryUrl', '');
const ecrRepositoryArn = getStringContext(app, 'ecrRepositoryArn', '');
const appPort = getNumberContext(app, 'appPort', 3001);

const appName = getStringContext(app, 'appName', 'client-timesheet-app');
const frontendDomain = getStringContext(app, 'frontendDomain', '');
const lambdaMemorySize = getNumberContext(app, 'lambdaMemorySize', 256);
const lambdaTimeout = getNumberContext(app, 'lambdaTimeout', 30);
const enableSonarqube = getBooleanContext(app, 'enableSonarqube', true);
const sonarqubeCpu = getNumberContext(app, 'sonarqubeCpu', 512);
const sonarqubeMemory = getNumberContext(app, 'sonarqubeMemory', 2048);

const vpcId = app.node.tryGetContext('vpcId') as string | undefined;
const subnetIdsRaw = app.node.tryGetContext('subnetIds') as string | string[] | undefined;
const subnetIds = Array.isArray(subnetIdsRaw)
  ? subnetIdsRaw
  : typeof subnetIdsRaw === 'string' && subnetIdsRaw.length > 0
    ? subnetIdsRaw.split(',').map((s) => s.trim())
    : undefined;
const availabilityZonesRaw = app.node.tryGetContext('availabilityZones') as
  | string
  | string[]
  | undefined;
const availabilityZones = Array.isArray(availabilityZonesRaw)
  ? availabilityZonesRaw
  : typeof availabilityZonesRaw === 'string' && availabilityZonesRaw.length > 0
    ? availabilityZonesRaw.split(',').map((s) => s.trim())
    : undefined;

new BootstrapStack(app, 'BootstrapStack', {
  env,
  awsRegion,
  allowDestroy,
  githubOrg,
  githubRepo,
});

new InfrastructureStack(app, 'InfrastructureStack', {
  env,
  awsRegion,
  environment,
  instanceType,
  ecrRepositoryUrl,
  ecrRepositoryArn,
  appPort,
  vpcId,
  subnetIds,
  availabilityZones,
});

new ServerlessStack(app, 'ServerlessStack', {
  env,
  awsRegion,
  environment,
  appName,
  frontendDomain,
  lambdaMemorySize,
  lambdaTimeout,
  enableSonarqube,
  sonarqubeCpu,
  sonarqubeMemory,
  vpcId,
  subnetIds,
  availabilityZones,
});
