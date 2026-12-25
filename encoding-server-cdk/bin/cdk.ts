#!/usr/bin/env node
import 'source-map-support/register';
import * as cdk from 'aws-cdk-lib';
import { STAGES } from '@genflowly/cdk-commons';
import { EcrStack } from "../lib/ecr-stack";
import { S3Stack } from "../lib/s3-stack";
import { SqsStack } from "../lib/sqs-stack";
import { LambdaStack } from "../lib/lambda-stack";
import { ApiGatewayStack } from "../lib/apigateway-stack";
import { RESOURCE_NAMES } from "../lib/constants";

import { StepFunctionsV2Stack } from "../lib/stepfunctions-v2-stack";

const stageEnv = process.env.STAGE;
const stage: STAGES = stageEnv === 'production' ? STAGES.PROD : STAGES.BETA;

// Set by the deploy workflow from `aws sts get-caller-identity`.
const deployPrincipalArn = process.env.DEPLOY_PRINCIPAL_ARN || undefined;
if (deployPrincipalArn && !/^arn:aws:iam::\d{12}:(user|role)\//.test(deployPrincipalArn)) {
    throw new Error(`DEPLOY_PRINCIPAL_ARN must be an IAM user or role ARN, got: ${deployPrincipalArn}`);
}

// A positive number from the environment, or the default when unset.
function positiveNumberFromEnv(name: string, fallback: number): number {
    const raw = process.env[name];
    if (raw === undefined || raw.trim() === '') return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0) {
        throw new Error(`${name} must be a positive number, got: ${raw}`);
    }
    return value;
}

const app = new cdk.App();

const ecrStack = new EcrStack(app, `${RESOURCE_NAMES.ENCODING_SERVICE}-EcrStack`, { stage, deployPrincipalArn });
const s3Stack = new S3Stack(app, `${RESOURCE_NAMES.ENCODING_SERVICE}-S3Stack`, { stage });
const sqsStack = new SqsStack(app, `${RESOURCE_NAMES.ENCODING_SERVICE}-SqsStack`, { stage });
const lambdaStack = new LambdaStack(app, `${RESOURCE_NAMES.ENCODING_SERVICE}-LambdaStack`, {
    stage,
    ingestionQueue: sqsStack.ingestionQueue,
    rawEmailBucket: s3Stack.rawEmailBucket,
    customerDocumentsBucket: s3Stack.customerDocumentsBucket,
    ingestionRepo: ecrStack.ingestionRepo,
    parseAndChunkRepo: ecrStack.parseAndChunkRepo,
    storeEmbeddingsRepo: ecrStack.storeEmbeddingsRepo,
    createAndStoreRepo: ecrStack.createAndStoreRepo,
    createCollectionsRepo: ecrStack.createCollectionsRepo,
    ingestionImageTag: process.env.INGESTION_IMAGE_TAG || 'latest',
    parseAndChunkImageTag: process.env.PARSE_AND_CHUNK_IMAGE_TAG || 'latest',
    storeEmbeddingsImageTag: process.env.STORE_EMBEDDINGS_IMAGE_TAG || 'latest',
    createAndStoreImageTag: process.env.CREATE_AND_STORE_IMAGE_TAG || 'latest',
    createCollectionsImageTag: process.env.CREATE_COLLECTIONS_IMAGE_TAG || 'latest',
    customerProfileTableName: process.env.CUSTOMER_PROFILE_TABLE_NAME || 'CustomerProfile',
    customerVectorDBConfigTableName: process.env.CUSTOMER_VECTOR_DB_CONFIG_TABLE_NAME || 'CustomerVectorDBConfig',
    customerNotesTableName: process.env.CUSTOMER_NOTES_TABLE_NAME || 'CustomerNotes',
    instructionsTableName: process.env.INSTRUCTIONS_TABLE_NAME || 'Instructions',
    partsTableName: process.env.PARTS_TABLE_NAME || 'Parts',
    messageTableName: process.env.MESSAGE_TABLE_NAME || 'Message',
    conversationTableName: process.env.CONVERSATION_TABLE_NAME || 'Conversation',
    customerMemoryTableName: process.env.CUSTOMER_MEMORY_TABLE_NAME || 'CustomerMemory',
    vectorSyncPendingTableName: process.env.VECTOR_SYNC_PENDING_TABLE_NAME || 'VectorSyncPending',
    customerApiKeyTableName: process.env.CUSTOMER_API_KEY_TABLE_NAME || 'CustomerVendorApiKeys',
    purgeAllowedClientIds: process.env.PURGE_ALLOWED_CLIENT_IDS,
    customerApiUsageTableName: process.env.CUSTOMER_API_USAGE_TABLE_NAME || 'CustomerAIUsage',
    aiModelCatalogTableName: process.env.AI_MODEL_CATALOG_TABLE_NAME || 'AIModelCatalog',
    systemApiKeysTableName: process.env.SYSTEM_API_KEYS_TABLE_NAME || 'SystemApiKeys',
    systemApiKeyUsageTableName: process.env.SYSTEM_API_KEY_USAGE_TABLE_NAME || 'SystemApiKeyUsage',
    customerPreferencesTableName: process.env.CUSTOMER_PREFERENCES_TABLE_NAME || 'CustomerPreferences',
});

const stepFunctionsV2Stack = new StepFunctionsV2Stack(app, `${RESOURCE_NAMES.ENCODING_SERVICE}-StepFunctionsV2Stack`, {
    stage: stage,
    ingestionQueue: sqsStack.ingestionQueue,
    deadLetterQueue: sqsStack.deadLetterQueue,
    parseAndChunkRepo: ecrStack.parseAndChunkRepo,
    parseAndChunkImageTag: process.env.PARSE_AND_CHUNK_IMAGE_TAG || 'latest',
    parseAndChunkLambda: lambdaStack.parseAndChunkLambda,
    createAndStoreLambda: lambdaStack.createAndStoreLambda,
    alertEmails: process.env.ADMIN_EMAILS,
});



const apiGatewayStack = new ApiGatewayStack(app, `${RESOURCE_NAMES.ENCODING_SERVICE}-ApiGatewayStack`, {
    stage,
    ingestNotesLambda: lambdaStack.ingestNotesLambda,
    createCollectionsLambda: lambdaStack.createCollectionsLambda,
    purgeVectorsLambda: lambdaStack.purgeVectorsLambda,
    auth0Domain: process.env.AUTH0_SPA_DOMAIN || 'dummy.auth0.com',
    createCollectionsThrottle: {
        rateLimit: positiveNumberFromEnv('ENCODING_API_CREATE_COLLECTIONS_RATE_LIMIT', 5),
        burstLimit: positiveNumberFromEnv('ENCODING_API_CREATE_COLLECTIONS_BURST_LIMIT', 10),
    },
});
