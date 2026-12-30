#!/usr/bin/env node
import 'source-map-support/register';
import * as cdk from 'aws-cdk-lib';
import { STAGES } from '@genflowly/cdk-commons';
import { EcrStack } from "../lib/ecr-stack";
import { S3Stack } from "../lib/s3-stack";
import { RESOURCE_NAMES } from "../lib/constants";
import { iamPrincipalFromEnv, positiveNumberFromEnv, retentionDaysFromEnv } from "../lib/config";
import * as logs from 'aws-cdk-lib/aws-logs';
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
new S3Stack(app, `${RESOURCE_NAMES.ENCODING_SERVICE}-S3Stack`, { stage });

const indexDataStack = new IndexDataStack(app, `${RESOURCE_NAMES.ENCODING_SERVICE}-IndexDataStack`, {
    stage,
    alertEmails: process.env.ADMIN_EMAILS || '',
});

new IndexLambdaStack(app, `${RESOURCE_NAMES.ENCODING_SERVICE}-IndexLambdaStack`, {
    stage,
    indexRepo: ecrStack.indexRepo,
    imageTag: process.env.INDEX_IMAGE_TAG || 'latest',
    eventsQueue: indexDataStack.eventsQueue,
    eventsDeadLetterQueue: indexDataStack.eventsDeadLetterQueue,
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
