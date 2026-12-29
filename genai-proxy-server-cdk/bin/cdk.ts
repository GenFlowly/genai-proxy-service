#!/usr/bin/env node
import 'source-map-support/register';
import * as cdk from 'aws-cdk-lib';
import { DynamoDBStack } from '../lib/dynamodb-stack';
import { AuditStack } from '../lib/audit-stack';
import { checkWithNagPacks } from '../lib/nag';
import { STAGES } from '@genflowly/cdk-commons';
import { FlyioIamStack } from "../lib/flyio-iam-stack";
import {
    OneTimeDeploymentPerStageStack
} from "../lib/oneTimeDeploymentPerStage-stack";
import { KmsStack } from "../lib/kms-stack";
import { S3Stack } from "../lib/s3-stack";
import { RESOURCE_NAMES } from "../lib/constants";
import { GitHubOidcStack } from "../lib/github-oidc-stack";

const stageEnv = process.env.STAGE;
const stage: STAGES = stageEnv === 'production' ? STAGES.PROD : STAGES.BETA;

const app = new cdk.App();
checkWithNagPacks(app, stage);

new OneTimeDeploymentPerStageStack(app, 'BootstrapStack', { stage })

// Production only: its trail records the whole account, and prod-proxy-server.yml deploys it last.
if (stage === STAGES.PROD) {
    new AuditStack(app, `${RESOURCE_NAMES.GEN_AI_PROXY_SERVICE}-AuditStack`, { stage });
}

const dynamoDBStack = new DynamoDBStack(app, `${RESOURCE_NAMES.GEN_AI_PROXY_SERVICE}-DynamoDBStack`, {});
const kmsStack = new KmsStack(app, `${RESOURCE_NAMES.GEN_AI_PROXY_SERVICE}-KmsStack`, { stage })
const s3Stack = new S3Stack(app, `${RESOURCE_NAMES.GEN_AI_PROXY_SERVICE}-S3Stack`, { stage })

new FlyioIamStack(app, `${RESOURCE_NAMES.GEN_AI_PROXY_SERVICE}-FlyioIamStack`, {
    stage,
    dynamoDbTableList: dynamoDBStack.dynamoDbTableList,
    kmsKey: kmsStack.kmsKey,
    sealingKey: kmsStack.sealingKey,
    attachmentsBucket: s3Stack.attachmentsBucket,
    desktopReleasesBucket: s3Stack.desktopReleasesBucket,
});

// Deployed by hand, once per account; no workflow deploys it. Context: githubRepository
// (owner/name the roles trust) and githubOidcProviderArn (an existing GitHub OIDC provider).
new GitHubOidcStack(app, `${RESOURCE_NAMES.GEN_AI_PROXY_SERVICE}-GitHubOidcStack`, {
    stage,
    repository: app.node.tryGetContext('githubRepository') ?? 'GenFlowly/genai-proxy-service',
    oidcProviderArn: app.node.tryGetContext('githubOidcProviderArn'),
});
