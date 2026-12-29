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
import { iamPrincipalFromEnv, positiveNumberFromEnv, retentionDaysFromEnv } from "../lib/config";
import * as logs from 'aws-cdk-lib/aws-logs';

import { StepFunctionsV2Stack } from "../lib/stepfunctions-v2-stack";
import { IndexDataStack } from "../lib/index-data-stack";
import { IndexLambdaStack } from "../lib/index-lambda-stack";

const stageEnv = process.env.STAGE;
const stage: STAGES = stageEnv === 'production' ? STAGES.PROD : STAGES.BETA;

// Set by the deploy workflow from `aws sts get-caller-identity`.
const deployPrincipalArn = iamPrincipalFromEnv('DEPLOY_PRINCIPAL_ARN');

// Days every log group of the app keeps its events.
const logRetention = retentionDaysFromEnv('LOG_RETENTION_DAYS', logs.RetentionDays.THREE_MONTHS);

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
    customerApiUsageTableName: process.env.CUSTOMER_API_USAGE_TABLE_NAME || 'CustomerAIUsage',
    aiModelCatalogTableName: process.env.AI_MODEL_CATALOG_TABLE_NAME || 'AIModelCatalog',
    systemApiKeysTableName: process.env.SYSTEM_API_KEYS_TABLE_NAME || 'SystemApiKeys',
    systemApiKeyUsageTableName: process.env.SYSTEM_API_KEY_USAGE_TABLE_NAME || 'SystemApiKeyUsage',
    customerPreferencesTableName: process.env.CUSTOMER_PREFERENCES_TABLE_NAME || 'CustomerPreferences',
    // The proxy's azp -> app mapping (GitHub secrets of the same names);
    // unset falls back to the sub's web-app profile, as the proxy does.
    reactAppAuth0ClientIds: process.env.AUTH0_REACT_APP_CLIENT_IDS || '',
    adminPanelAuth0ClientIds: process.env.AUTH0_ADMIN_PANEL_CLIENT_IDS || '',
    logRetention,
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
    logRetention,
});



const apiGatewayStack = new ApiGatewayStack(app, `${RESOURCE_NAMES.ENCODING_SERVICE}-ApiGatewayStack`, {
    stage,
    ingestNotesLambda: lambdaStack.ingestNotesLambda,
    createCollectionsLambda: lambdaStack.createCollectionsLambda,
    auth0Domain: process.env.AUTH0_SPA_DOMAIN || 'dummy.auth0.com',
    throttle: {
        rateLimit: positiveNumberFromEnv('ENCODING_API_RATE_LIMIT', 50),
        burstLimit: positiveNumberFromEnv('ENCODING_API_BURST_LIMIT', 100),
    },
    logRetention,
    createCollectionsThrottle: {
        rateLimit: positiveNumberFromEnv('ENCODING_API_CREATE_COLLECTIONS_RATE_LIMIT', 5),
        burstLimit: positiveNumberFromEnv('ENCODING_API_CREATE_COLLECTIONS_BURST_LIMIT', 10),
    },
});

const indexDataStack = new IndexDataStack(app, `${RESOURCE_NAMES.ENCODING_SERVICE}-IndexDataStack`, {
    stage,
    operatorPrincipalArn: iamPrincipalFromEnv('INDEX_EVENTS_OPERATOR_ARN'),
});

const indexLambdaStack = new IndexLambdaStack(app, `${RESOURCE_NAMES.ENCODING_SERVICE}-IndexLambdaStack`, {
    stage,
    indexRepo: ecrStack.indexRepo,
    imageTag: process.env.INDEX_IMAGE_TAG || 'latest',
    eventsQueue: indexDataStack.eventsQueue,
    embeddingQueueTable: indexDataStack.embeddingQueueTable,
    postgresOwnerSecret: indexDataStack.postgresOwnerSecret,
    postgresWriterSecret: indexDataStack.postgresWriterSecret,
    tables: {
        CONVERSATION_TABLE: process.env.CONVERSATION_TABLE_NAME || 'Conversation',
        MESSAGE_TABLE: process.env.MESSAGE_TABLE_NAME || 'Message',
        CUSTOMER_MEMORY_TABLE: process.env.CUSTOMER_MEMORY_TABLE_NAME || 'CustomerMemory',
        INSTRUCTIONS_TABLE: process.env.INSTRUCTIONS_TABLE_NAME || 'Instructions',
        PARTS_TABLE: process.env.PARTS_TABLE_NAME || 'Parts',
        CUSTOMER_PREFERENCES_TABLE: process.env.CUSTOMER_PREFERENCES_TABLE_NAME || 'CustomerPreferences',
        CUSTOMER_API_KEY_TABLE: process.env.CUSTOMER_API_KEY_TABLE_NAME || 'CustomerVendorApiKeys',
        CUSTOMER_VECTOR_DB_CONFIG_TABLE: process.env.CUSTOMER_VECTOR_DB_CONFIG_TABLE_NAME || 'CustomerVectorDBConfig',
        EMBEDDING_MODEL_REGISTRY_TABLE: process.env.EMBEDDING_MODEL_REGISTRY_TABLE_NAME || 'EmbeddingModelRegistry',
        AI_MODEL_CATALOG_TABLE: process.env.AI_MODEL_CATALOG_TABLE_NAME || 'AIModelCatalog',
        CUSTOMER_API_USAGE_TABLE: process.env.CUSTOMER_API_USAGE_TABLE_NAME || 'CustomerAIUsage',
        SYSTEM_API_KEYS_TABLE: process.env.SYSTEM_API_KEYS_TABLE_NAME || 'SystemApiKeys',
        SYSTEM_API_KEY_USAGE_TABLE: process.env.SYSTEM_API_KEY_USAGE_TABLE_NAME || 'SystemApiKeyUsage',
    },
    embeddingDefaultModels: process.env.EMBEDDING_DEFAULT_MODELS || '',
    sweepIntervalMinutes: positiveNumberFromEnv('RAG_SWEEP_INTERVAL_MIN', 30),
    pollIntervalMinutes: positiveNumberFromEnv('RAG_POLL_INTERVAL_MIN', 10),
    embedIntervalMinutes: positiveNumberFromEnv('INDEX_EMBED_INTERVAL_MIN', 5),
    logRetention,
});
