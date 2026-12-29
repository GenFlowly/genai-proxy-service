import { Port } from 'aws-cdk-lib/aws-ec2';
import { Runtime } from 'aws-cdk-lib/aws-lambda';

const HTTP_PORT: Port = Port.tcp(80);

export const RESOURCE_NAMES = {
    // Gen AI Proxy Service
    GEN_AI_PROXY_SERVICE: 'gen-ai-proxy-service',
};

// The runtime of every Python Lambda this app deploys: the repository's .python-version
// (tools/ci/check-python-version.py fails on any other).
export const PYTHON_LAMBDA_RUNTIME = Runtime.PYTHON_3_12;

// CDK bootstrap qualifier — fixed constant used by CDK across all accounts
export const CDK_BOOTSTRAP_QUALIFIER = 'hnb659fds';
export const CDK_DEPLOY_ROLE_NAME = (account: string, region: string) =>
    `cdk-${CDK_BOOTSTRAP_QUALIFIER}-deploy-role-${account}-${region}`;
