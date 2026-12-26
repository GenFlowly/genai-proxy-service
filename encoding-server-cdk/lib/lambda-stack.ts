import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { STAGES } from '@genflowly/cdk-commons';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { DockerImageCode, DockerImageFunction } from 'aws-cdk-lib/aws-lambda';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as logs from 'aws-cdk-lib/aws-logs';
import { RESOURCE_NAMES } from "./constants";

export interface LambdaStackProps extends cdk.StackProps {
    stage: STAGES;
    rawEmailBucket: s3.IBucket;
    customerDocumentsBucket: s3.IBucket;
    ingestionQueue: sqs.IQueue;
    ingestionRepo: ecr.IRepository;
    parseAndChunkRepo: ecr.IRepository;
    // storeEmbeddingsRepo stays: the Voyage batch lambdas (accumulator +
    // poller) ride the store image via cmd, even though the store FUNCTION
    // itself was replaced by create-and-store.
    storeEmbeddingsRepo: ecr.IRepository;
    createAndStoreRepo: ecr.IRepository;
    createCollectionsRepo: ecr.IRepository;
    ingestionImageTag?: string;
    parseAndChunkImageTag?: string;
    storeEmbeddingsImageTag?: string;
    createAndStoreImageTag?: string;
    createCollectionsImageTag?: string;
    customerProfileTableName: string;
    customerVectorDBConfigTableName: string;
    customerNotesTableName: string;
    instructionsTableName: string;
    partsTableName: string;
    // Source tables the pipeline reads indexed text from: pipeline messages
    // carry ids only (encoding-server services/content_source.py).
    messageTableName: string;
    conversationTableName: string;
    customerMemoryTableName: string;
    // The proxy's registry of records not yet in the vector DB: the store
    // step deletes a record's row once its vectors are stored.
    vectorSyncPendingTableName: string;
    // Per-customer embedding (and vendor LLM) API keys — the proxy's
    // CustomerVendorApiKeys table, KMS-encrypted. Hosted embedding models
    // (voyage/openai) run on the customer's own key, or for a PAYGO customer
    // without one on a platform key (SystemApiKeys, below).
    customerApiKeyTableName: string;
    // Cost and Usage settings pages: per-customer usage/cost rollup (write) and
    // embedding model pricing (read) — see genai-proxy-server's
    // UsageRollupRepository/ModelCatalogService for the owning side.
    customerApiUsageTableName: string;
    aiModelCatalogTableName: string;
    // Platform API keys (the proxy's SystemApiKeys, read through its
    // kindIndex) and their per-key usage (SystemApiKeyUsage, kept with ADD),
    // for every lambda that calls a vendor with a key.
    systemApiKeysTableName: string;
    systemApiKeyUsageTableName: string;
    // PAYGO: the FREE caps item (#paygo-limits, read) and the System cache
    // versions item (SYSTEM#CACHE_VERSIONS, bumped when a vendor rejects a
    // platform key). Grants are limited to those two items.
    customerPreferencesTableName: string;
    // Auth0 client ids (comma-separated) whose tokens belong to the web app
    // and to the admin panel: a token's azp picks the caller's profile.
    reactAppAuth0ClientIds: string;
    adminPanelAuth0ClientIds: string;
    /** Retention of every lambda's log group. */
    logRetention: logs.RetentionDays;
}

// The ingest-email and purge-vectors functions are gone (UA-695, UA-725), but the deployed
// ApiGatewayStack still imports their ARNs until its own update in the same deploy drops the
// routes, and CloudFormation refuses to delete an export that is in use. These outputs keep each
// export under its original logical id and name with the same ARN, written out instead of read
// from the deleted function, so the LambdaStack update goes through. Remove them once every
// stage has deployed the ApiGatewayStack without those routes.
const RETIRED_FUNCTION_EXPORTS: Partial<Record<STAGES, Record<string, string>>> = {
    [STAGES.BETA]: {
        'ingest-email': 'ExportsOutputFnGetAttencodingservicedevelopmentingestemaillambda86FACD7DArn76A20F19',
        'purge-vectors': 'ExportsOutputFnGetAttencodingservicedevelopmentpurgevectorslambda9079C45AArn0BD5AFE4',
    },
    [STAGES.PROD]: {
        'ingest-email': 'ExportsOutputFnGetAttencodingserviceproductioningestemaillambda41210CD4Arn381CADF0',
        'purge-vectors': 'ExportsOutputFnGetAttencodingserviceproductionpurgevectorslambda7D633798Arn70944BF1',
    },
};

export class LambdaStack extends cdk.Stack {

    public readonly ingestNotesLambda: lambda.Function;
    public readonly parseAndChunkLambda: DockerImageFunction;
    public readonly createAndStoreLambda: DockerImageFunction;
    public readonly createCollectionsLambda: DockerImageFunction;
    public readonly zillizHeartbeatLambda: DockerImageFunction;
    public readonly pollVoyageBatchesLambda: DockerImageFunction;
    public readonly accumulateVoyageNotesLambda: DockerImageFunction;
    public readonly voyageBatchJobsTable: dynamodb.Table;

    constructor(scope: Construct, id: string, props: LambdaStackProps) {
        super(scope, id, props);

        // Import CustomerProfile table
        const customerProfileTable = dynamodb.Table.fromTableName(this, 'CustomerProfileTable', props.customerProfileTableName);
        const customerVectorDBConfigTable = dynamodb.Table.fromTableName(this, 'CustomerVectorDBConfigTable', props.customerVectorDBConfigTableName);
        // Imported with its sparse GSI so grants cover Query on the index (used by the notes accumulator)
        const customerNotesTable = dynamodb.Table.fromTableAttributes(this, 'CustomerNotesTable', {
            tableName: props.customerNotesTableName,
            grantIndexPermissions: true,
        });
        const NOTES_EMBEDDING_STATUS_INDEX = 'embedding-status-index';
        const instructionsTable = dynamodb.Table.fromTableName(this, 'InstructionsTable', props.instructionsTableName);
        const partsTable = dynamodb.Table.fromTableName(this, 'PartsTable', props.partsTableName);
        const messageTable = dynamodb.Table.fromTableName(this, 'MessageTable', props.messageTableName);
        const conversationTable = dynamodb.Table.fromTableName(this, 'ConversationTable', props.conversationTableName);
        const customerMemoryTable = dynamodb.Table.fromTableName(this, 'CustomerMemoryTable', props.customerMemoryTableName);
        const contentSourceEnv = {
            CUSTOMER_NOTES_TABLE: props.customerNotesTableName,
            MESSAGE_TABLE: props.messageTableName,
            CONVERSATION_TABLE: props.conversationTableName,
            INSTRUCTIONS_TABLE: props.instructionsTableName,
            PARTS_TABLE: props.partsTableName,
            CUSTOMER_MEMORY_TABLE: props.customerMemoryTableName,
        };
        const contentSourceTables = [customerNotesTable, messageTable, conversationTable, instructionsTable, partsTable, customerMemoryTable];
        const vectorSyncPendingTable = dynamodb.Table.fromTableName(this, 'VectorSyncPendingTable', props.vectorSyncPendingTableName);
        const vectorSyncPendingEnv = { VECTOR_SYNC_PENDING_TABLE: props.vectorSyncPendingTableName };
        const customerApiKeyTable = dynamodb.Table.fromTableName(this, 'CustomerVendorApiKeysTable', props.customerApiKeyTableName);
        const customerApiKeyEnv = { CUSTOMER_API_KEY_TABLE: props.customerApiKeyTableName };
        const customerApiUsageTable = dynamodb.Table.fromTableName(this, 'CustomerApiUsageTable', props.customerApiUsageTableName);
        const aiModelCatalogTable = dynamodb.Table.fromTableName(this, 'AIModelCatalogTable', props.aiModelCatalogTableName);
        const usageTrackingEnv = {
            CUSTOMER_API_USAGE_TABLE: props.customerApiUsageTableName,
            AI_MODEL_CATALOG_TABLE: props.aiModelCatalogTableName,
        };
        const systemApiKeysTable = dynamodb.Table.fromTableAttributes(this, 'SystemApiKeysTable', {
            tableName: props.systemApiKeysTableName,
            grantIndexPermissions: true,
        });
        const systemApiKeyUsageTable = dynamodb.Table.fromTableName(this, 'SystemApiKeyUsageTable', props.systemApiKeyUsageTableName);
        // Platform keys and clusters are read through this index only
        // (encoding_library.utils.platform_keys, SYSTEM_API_KEYS_KIND_INDEX default).
        const grantSystemApiKeysQuery = (fn: lambda.IFunction) => {
            fn.addToRolePolicy(new iam.PolicyStatement({
                actions: ['dynamodb:Query'],
                resources: [`${systemApiKeysTable.tableArn}/index/kindIndex`],
            }));
        };
        const customerPreferencesTable = dynamodb.Table.fromTableName(this, 'CustomerPreferencesTable', props.customerPreferencesTableName);
        // Stored vendor keys are KMS-encrypted by the proxy with one key
        // (genai-proxy-server-cdk KmsStack, export KMSKeyArn): the lambdas may
        // decrypt with that key and no other (UA-510).
        const vendorKeyArn = cdk.Fn.importValue('KMSKeyArn');
        // A key sealed on the device (UA-635) opens with the sealing key (KmsStack,
        // export SealingKMSKeyArn): the readers of CustomerVendorApiKeys and
        // CustomerVectorDBConfig unwrap with it and nothing else.
        const sealingKeyArn = cdk.Fn.importValue('SealingKMSKeyArn');
        const grantVendorKeyDecrypt = (fn: lambda.Function) => {
            fn.addToRolePolicy(new iam.PolicyStatement({
                actions: ['kms:Decrypt'],
                resources: [vendorKeyArn, sealingKeyArn],
            }));
            fn.addEnvironment('SEALING_KMS_KEY_ID', sealingKeyArn);
        };
        // Platform keys: the pool reads the kindIndex, marks a key the vendor
        // rejects INVALID and writes lastUsedAt (UpdateItem), and per-key
        // usage is kept with ADD.
        const grantSystemApiKeys = (fn: lambda.IFunction) => {
            grantSystemApiKeysQuery(fn);
            systemApiKeysTable.grant(fn, 'dynamodb:UpdateItem');
            systemApiKeyUsageTable.grant(fn, 'dynamodb:UpdateItem');
            fn.addToRolePolicy(new iam.PolicyStatement({
                actions: ['dynamodb:UpdateItem'],
                resources: [customerPreferencesTable.tableArn],
                conditions: { 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['SYSTEM#CACHE_VERSIONS'] } },
            }));
        };
        // PAYGO rules (encoding_library.utils.paygo) for every lambda that
        // picks an embedding key: the customer's class and tier (one Query on
        // CustomerProfile.customerIdIndex), their FREE cap counters (one
        // BatchGetItem on CustomerAIUsage) and the caps item.
        const paygoEnv = {
            CUSTOMER_PROFILE_TABLE_NAME: props.customerProfileTableName,
            CUSTOMER_API_USAGE_TABLE: props.customerApiUsageTableName,
            CUSTOMER_PREFERENCES_TABLE: props.customerPreferencesTableName,
            SYSTEM_API_KEYS_TABLE: props.systemApiKeysTableName,
            SYSTEM_API_KEY_USAGE_TABLE: props.systemApiKeyUsageTableName,
        };
        const grantPaygo = (fn: lambda.IFunction) => {
            fn.addToRolePolicy(new iam.PolicyStatement({
                actions: ['dynamodb:Query'],
                resources: [`${customerProfileTable.tableArn}/index/customerIdIndex`],
            }));
            customerApiUsageTable.grant(fn, 'dynamodb:BatchGetItem');
            fn.addToRolePolicy(new iam.PolicyStatement({
                actions: ['dynamodb:GetItem'],
                resources: [customerPreferencesTable.tableArn],
                conditions: { 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['#paygo-limits'] } },
            }));
        };

        // Platform vector DB clusters for PAYGO customers
        // (encoding_library.utils.platform_vector_db) in every lambda that
        // reaches a customer's vector DB: the cluster rows (SystemApiKeys
        // kindIndex), the customer's class and tier (CustomerProfile
        // customerIdIndex), each operation counted on its cluster
        // (SystemApiKeyUsage, ADD). `assigns`: the lambda may make a
        // customer's first assignment, one TransactWriteItems updating their
        // CustomerVectorDBConfig row and the cluster's assignedCustomers.
        const platformVectorDbEnv = {
            CUSTOMER_PROFILE_TABLE_NAME: props.customerProfileTableName,
            SYSTEM_API_KEYS_TABLE: props.systemApiKeysTableName,
            SYSTEM_API_KEY_USAGE_TABLE: props.systemApiKeyUsageTableName,
        };
        const grantPlatformVectorDb = (fn: lambda.IFunction, assigns: boolean) => {
            grantSystemApiKeysQuery(fn);
            systemApiKeyUsageTable.grant(fn, 'dynamodb:UpdateItem');
            fn.addToRolePolicy(new iam.PolicyStatement({
                actions: ['dynamodb:Query'],
                resources: [`${customerProfileTable.tableArn}/index/customerIdIndex`],
            }));
            if (assigns) {
                customerVectorDBConfigTable.grant(fn, 'dynamodb:UpdateItem');
                systemApiKeysTable.grant(fn, 'dynamodb:UpdateItem');
            }
        };

        // Each Milvus call a lambda makes for a customer is counted in their
        // CustomerAIUsage rollup (encoding_library.utils.usage_tracking
        // record_vector_db_op): one UpdateItem ADDing to the op's opCount.
        // create-and-store and the batch poller record embedding usage the same way.
        const vectorDbUsageEnv = { CUSTOMER_API_USAGE_TABLE: props.customerApiUsageTableName };
        const grantVectorDbUsage = (fn: lambda.IFunction) => {
            customerApiUsageTable.grant(fn, 'dynamodb:UpdateItem');
        };

        // The /aws/lambda/<name> groups already exist in the accounts, so the
        // retention is set on them (Custom::LogRetention), not by a new LogGroup.
        const functionLogs = { logRetention: props.logRetention };

        // Drives each lambda's log level and user-content gating — see
        // genai-proxy-server/development.md "Logging policy".
        const appEnv = { APP_ENV: props.stage === STAGES.PROD ? 'production' : 'development' };
        // The lambdas that resolve the caller's profile from the token
        // (encoding-server services/authorization_service.py).
        const callerProfileEnv = {
            CUSTOMER_PROFILE_TABLE_NAME: props.customerProfileTableName,
            AUTH0_REACT_APP_CLIENT_IDS: props.reactAppAuth0ClientIds,
            AUTH0_ADMIN_PANEL_CLIENT_IDS: props.adminPanelAuth0ClientIds,
        };

        /**
         * Ingest Notes Lambda
         * Validates notes payloads and pushes to SQS
         */
        this.ingestNotesLambda = new DockerImageFunction(this, `${RESOURCE_NAMES.ENCODING_SERVICE}-${props.stage}-ingest-notes-lambda`, {
            functionName: `${RESOURCE_NAMES.ENCODING_SERVICE}-${props.stage}-ingest-notes-lambda`,
            code: DockerImageCode.fromEcr(props.ingestionRepo, {
                tagOrDigest: props.ingestionImageTag || 'ingestion-latest',
                cmd: ['handlers.ingest_notes_lambda.handler'],
            }),
            memorySize: 512,
            timeout: cdk.Duration.seconds(900),
            architecture: lambda.Architecture.X86_64,
            ...functionLogs,
            environment: {
                ...appEnv,
                QUEUE_URL: props.ingestionQueue.queueUrl,
                ...callerProfileEnv,
            },
        });

        props.ingestionQueue.grantSendMessages(this.ingestNotesLambda);
        // The caller's profile: GetItem on (sub, client), Query on sub.
        customerProfileTable.grant(this.ingestNotesLambda, 'dynamodb:GetItem', 'dynamodb:Query');

        /**
         * Processing Workflow
         * Split into 4 steps: ParseAndChunk -> Encode -> Store Zilliz -> Store S3
         */

        // Per-model embedding config (chunkSize/chunkOverlap tokens), tunable
        // without a code deploy. PK=modelType, SK=modelName. Read at chunking
        // time by parse-and-chunk (realtime) and the notes accumulator (batch);
        // missing rows fall back to code defaults. Seed via
        // encoding-server/scripts/seed_model_registry.py.
        const embeddingModelRegistryTable = new dynamodb.Table(this, 'EmbeddingModelRegistryTable', {
            tableName: 'EmbeddingModelRegistry',
            partitionKey: { name: 'modelType', type: dynamodb.AttributeType.STRING },
            sortKey: { name: 'modelName', type: dynamodb.AttributeType.STRING },
            billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
            removalPolicy: cdk.RemovalPolicy.RETAIN, // operator-managed config
        });
        const modelRegistryEnv = { EMBEDDING_MODEL_REGISTRY_TABLE: embeddingModelRegistryTable.tableName };

        // 0. Parse And Chunk Lambda
        this.parseAndChunkLambda = new DockerImageFunction(this, `${RESOURCE_NAMES.ENCODING_SERVICE}-${props.stage}-parse-and-chunk-lambda`, {
            functionName: `${RESOURCE_NAMES.ENCODING_SERVICE}-${props.stage}-parse-and-chunk-lambda`,
            code: DockerImageCode.fromEcr(props.parseAndChunkRepo, {
                tagOrDigest: props.parseAndChunkImageTag || 'parse-and-chunk-latest',
                cmd: ['handlers.parse_and_chunk_lambda.handler'],
            }),
            memorySize: 3008,
            timeout: cdk.Duration.seconds(900),
            architecture: lambda.Architecture.X86_64,
            ...functionLogs,
            environment: {
                ...appEnv,
                JOBLIB_TEMP_FOLDER: '/tmp',
                ...modelRegistryEnv,
                ...customerApiKeyEnv,
                ...contentSourceEnv,
                ...paygoEnv,
            },
        });
        embeddingModelRegistryTable.grantReadData(this.parseAndChunkLambda);
        contentSourceTables.forEach((table) => table.grant(this.parseAndChunkLambda, 'dynamodb:GetItem'));
        // Semantic chunking (only) embeds, on the customer's own hosted-provider
        // key or a platform key; the FREE cap check and a key's lock run here.
        customerApiKeyTable.grant(this.parseAndChunkLambda, 'dynamodb:GetItem');
        grantSystemApiKeys(this.parseAndChunkLambda);
        grantPaygo(this.parseAndChunkLambda);
        grantVendorKeyDecrypt(this.parseAndChunkLambda);

        /**
         * Create-and-Store Lambda: embeds a Map-state batch and inserts it
         * into the vector DB in ONE invocation, so vectors never cross a Step
         * Functions state boundary (256KB payload cap —
         * States.DataLimitExceeded made messages over ~24K chars unembeddable).
         * Replaced the former create-embeddings + store-embeddings pair.
         */
        this.createAndStoreLambda = new DockerImageFunction(this, `${RESOURCE_NAMES.ENCODING_SERVICE}-${props.stage}-create-and-store-lambda`, {
            functionName: `${RESOURCE_NAMES.ENCODING_SERVICE}-${props.stage}-create-and-store-lambda`,
            code: DockerImageCode.fromEcr(props.createAndStoreRepo, {
                tagOrDigest: props.createAndStoreImageTag || 'create-and-store-latest',
                cmd: ['handlers.create_and_store_lambda.handler'],
            }),
            memorySize: 3008,
            timeout: cdk.Duration.seconds(900),
            architecture: lambda.Architecture.X86_64,
            ...functionLogs,
            environment: {
                ...appEnv,
                JOBLIB_TEMP_FOLDER: '/tmp',
                ...customerApiKeyEnv,
                ...contentSourceEnv,
                ...vectorSyncPendingEnv,
                CUSTOMER_VECTOR_DB_CONFIG_TABLE: props.customerVectorDBConfigTableName,
                ...usageTrackingEnv,
                ...paygoEnv,
            },
        });
        contentSourceTables.forEach((table) => table.grant(this.createAndStoreLambda, 'dynamodb:GetItem'));
        customerVectorDBConfigTable.grant(this.createAndStoreLambda, 'dynamodb:GetItem');
        grantPlatformVectorDb(this.createAndStoreLambda, true);
        // Embeds on the customer's own hosted-provider key (voyage/openai), or
        // a platform key for PAYGO customers.
        customerApiKeyTable.grant(this.createAndStoreLambda, 'dynamodb:GetItem');
        grantSystemApiKeys(this.createAndStoreLambda);
        grantPaygo(this.createAndStoreLambda);
        // Store step marks NOTE rows synced and stamps INSTRUCTION and PART
        // rows with their milvus_ids after insertion: a conditional
        // UpdateItem on the row it read (GetItem, above).
        [customerNotesTable, instructionsTable, partsTable].forEach(
            (table) => table.grant(this.createAndStoreLambda, 'dynamodb:UpdateItem')
        );
        vectorSyncPendingTable.grant(this.createAndStoreLambda, 'dynamodb:DeleteItem');
        // Cost and Usage: adds per-customer embedding usage after each embed call (UpdateItem; the
        // PAYGO cap read is grantPaygo's BatchGetItem), reads AIModelCatalog to price it. No Scan:
        // CustomerAIUsage is keyed by customer, so a Scan would list every customer (UA-708).
        grantVectorDbUsage(this.createAndStoreLambda);
        aiModelCatalogTable.grantReadData(this.createAndStoreLambda);
        grantVendorKeyDecrypt(this.createAndStoreLambda);

        // CloudFormation updates these downstream-first (create-and-store,
        // parse-and-chunk, ingest-notes) so no step receives a payload its
        // deployed version can't read: an older parse-and-chunk indexes an
        // empty string for an ids-only message and marks the note synced, and
        // an older create-and-store skips a chunk plan.
        this.parseAndChunkLambda.node.addDependency(this.createAndStoreLambda);
        this.ingestNotesLambda.node.addDependency(this.parseAndChunkLambda);

        /**
         * Voyage Batch pathway — customer-level batch embedding only: the
         * scheduled accumulator sweeps pending batch-mode notes into one Voyage
         * job, and a scheduled poller reconciles jobs when they complete.
         * Polling cost is flat (one poller per tick) regardless of how many
         * jobs are in flight. There is deliberately NO per-request batch route
         * through the ingestion pipeline — per-note batch jobs would cost the
         * full realtime compute plus batch bookkeeping.
         * Both Lambdas ride in the store-embeddings image (milvus-base) via cmd.
         */

        // Tracking table of in-flight batch jobs; poller queries by status.
        this.voyageBatchJobsTable = new dynamodb.Table(this, 'VoyageBatchJobsTable', {
            tableName: `${RESOURCE_NAMES.ENCODING_SERVICE}-${props.stage}-voyage-batch-jobs`,
            partitionKey: { name: 'batch_id', type: dynamodb.AttributeType.STRING },
            billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
            removalPolicy: cdk.RemovalPolicy.RETAIN, // stateful — never drop in-flight jobs
        });
        this.voyageBatchJobsTable.addGlobalSecondaryIndex({
            indexName: 'status-index',
            partitionKey: { name: 'status', type: dynamodb.AttributeType.STRING },
            projectionType: dynamodb.ProjectionType.ALL,
        });

        // Per-customer document store. Durable per-note/email objects live at
        // {customerId}/notes|emails/{id}.json; transient per-job staging lives
        // under _staging/{batchId}.json.
        const documentsEnv: Record<string, string> = {
            DOCUMENTS_BUCKET: props.customerDocumentsBucket.bucketName,
            STAGING_PREFIX: '_staging/',
            VOYAGE_BATCH_TABLE: this.voyageBatchJobsTable.tableName,
        };

        // Poller: reconciles all in-flight jobs; on completion downloads results
        // and stores them (reuses store logic → needs Zilliz creds + KMS + config).
        this.pollVoyageBatchesLambda = new DockerImageFunction(this, `${RESOURCE_NAMES.ENCODING_SERVICE}-${props.stage}-poll-voyage-batches-lambda`, {
            functionName: `${RESOURCE_NAMES.ENCODING_SERVICE}-${props.stage}-poll-voyage-batches-lambda`,
            code: DockerImageCode.fromEcr(props.storeEmbeddingsRepo, {
                tagOrDigest: props.storeEmbeddingsImageTag || 'store-embeddings-latest',
                cmd: ['handlers.poll_voyage_batches_lambda.handler'],
            }),
            memorySize: 512,
            timeout: cdk.Duration.seconds(900),
            architecture: lambda.Architecture.X86_64,
            ...functionLogs,
            environment: {
                ...appEnv,
                CUSTOMER_VECTOR_DB_CONFIG_TABLE: props.customerVectorDBConfigTableName,
                CUSTOMER_NOTES_TABLE: props.customerNotesTableName,
                ...vectorSyncPendingEnv,
                ...customerApiKeyEnv,
                ...documentsEnv,
                ...usageTrackingEnv,
                ...paygoEnv,
            },
        });
        props.customerDocumentsBucket.grantReadWrite(this.pollVoyageBatchesLambda);
        this.voyageBatchJobsTable.grantReadWriteData(this.pollVoyageBatchesLambda);
        customerVectorDBConfigTable.grant(this.pollVoyageBatchesLambda, 'dynamodb:GetItem');
        grantPlatformVectorDb(this.pollVoyageBatchesLambda, true);
        // Poller checks a note still exists (GetItem), marks it synced (store
        // step) and resets it on failure (UpdateItem).
        customerNotesTable.grant(this.pollVoyageBatchesLambda, 'dynamodb:GetItem', 'dynamodb:UpdateItem');
        vectorSyncPendingTable.grant(this.pollVoyageBatchesLambda, 'dynamodb:DeleteItem');
        // Polls/downloads a batch on the key it ran on: the job's customer's own
        // Voyage key, or the platform key the job names.
        customerApiKeyTable.grant(this.pollVoyageBatchesLambda, 'dynamodb:GetItem');
        grantSystemApiKeys(this.pollVoyageBatchesLambda);
        // Cost and Usage: records the completed batch job's embedding usage
        // (job row already carries customer_id/model_name) against the
        // catalog's batch-discounted rate (UpdateItem only, UA-708).
        grantVectorDbUsage(this.pollVoyageBatchesLambda);
        aiModelCatalogTable.grantReadData(this.pollVoyageBatchesLambda);
        grantVendorKeyDecrypt(this.pollVoyageBatchesLambda);

        // Accumulator: sweeps CustomerNotes for pending batch-mode notes, packs
        // them into one Voyage job per model, stages payload + records a row.
        // Table-driven bulk path — no per-note SQS/Step Functions.
        this.accumulateVoyageNotesLambda = new DockerImageFunction(this, `${RESOURCE_NAMES.ENCODING_SERVICE}-${props.stage}-accumulate-voyage-notes-lambda`, {
            functionName: `${RESOURCE_NAMES.ENCODING_SERVICE}-${props.stage}-accumulate-voyage-notes-lambda`,
            code: DockerImageCode.fromEcr(props.storeEmbeddingsRepo, {
                tagOrDigest: props.storeEmbeddingsImageTag || 'store-embeddings-latest',
                cmd: ['handlers.accumulate_voyage_notes_lambda.handler'],
            }),
            memorySize: 1024,
            timeout: cdk.Duration.seconds(900),
            architecture: lambda.Architecture.X86_64,
            ...functionLogs,
            environment: {
                ...appEnv,
                CUSTOMER_NOTES_TABLE: props.customerNotesTableName,
                NOTES_EMBEDDING_STATUS_INDEX,
                ...modelRegistryEnv,
                ...customerApiKeyEnv,
                ...documentsEnv,
                ...paygoEnv,
            },
        });
        embeddingModelRegistryTable.grantReadData(this.accumulateVoyageNotesLambda);
        props.customerDocumentsBucket.grantReadWrite(this.accumulateVoyageNotesLambda);
        this.voyageBatchJobsTable.grantReadWriteData(this.accumulateVoyageNotesLambda);
        // Finds pending notes through the sparse status index and claims,
        // stamps or resets each one (UpdateItem).
        this.accumulateVoyageNotesLambda.addToRolePolicy(new iam.PolicyStatement({
            actions: ['dynamodb:Query'],
            resources: [`${customerNotesTable.tableArn}/index/${NOTES_EMBEDDING_STATUS_INDEX}`],
        }));
        customerNotesTable.grant(this.accumulateVoyageNotesLambda, 'dynamodb:UpdateItem');
        // Resolves each pending note's Voyage key (the customer's own, or a
        // platform key for PAYGO) before grouping notes per key.
        customerApiKeyTable.grant(this.accumulateVoyageNotesLambda, 'dynamodb:GetItem');
        grantSystemApiKeys(this.accumulateVoyageNotesLambda);
        grantPaygo(this.accumulateVoyageNotesLambda);
        grantVendorKeyDecrypt(this.accumulateVoyageNotesLambda);

        // Sweep on a schedule (less frequent than the poller — accumulate first,
        // then let the poller reconcile). Cadence tunable per cost/latency needs.
        new events.Rule(this, 'VoyageNotesAccumulateSchedule', {
            ruleName: `${RESOURCE_NAMES.ENCODING_SERVICE}-${props.stage}-voyage-notes-accumulate`,
            schedule: events.Schedule.rate(cdk.Duration.minutes(30)),
            targets: [new targets.LambdaFunction(this.accumulateVoyageNotesLambda)],
        });

        // Fire the poller on a fixed schedule — flat cost, decoupled from volume.
        new events.Rule(this, 'VoyageBatchPollSchedule', {
            ruleName: `${RESOURCE_NAMES.ENCODING_SERVICE}-${props.stage}-voyage-batch-poll`,
            schedule: events.Schedule.rate(cdk.Duration.minutes(10)),
            targets: [new targets.LambdaFunction(this.pollVoyageBatchesLambda)],
        });

        /**
         * Create Collections Lambda
         * Explicit API endpoint handler for Zilliz collection generation
         */
        this.createCollectionsLambda = new DockerImageFunction(this, `${RESOURCE_NAMES.ENCODING_SERVICE}-${props.stage}-create-collections-lambda`, {
            functionName: `${RESOURCE_NAMES.ENCODING_SERVICE}-${props.stage}-create-collections-lambda`,
            code: DockerImageCode.fromEcr(props.createCollectionsRepo, {
                tagOrDigest: props.createCollectionsImageTag || 'create-collections-latest',
                cmd: ['handlers.create_collections_lambda.handler'],
            }),
            memorySize: 512,
            timeout: cdk.Duration.seconds(900),
            architecture: lambda.Architecture.X86_64,
            ...functionLogs,
            environment: {
                ...appEnv,
                CUSTOMER_VECTOR_DB_CONFIG_TABLE: props.customerVectorDBConfigTableName,
                ...platformVectorDbEnv,
                ...vectorDbUsageEnv,
                ...callerProfileEnv,
            },
        });

        customerProfileTable.grant(this.createCollectionsLambda, 'dynamodb:GetItem', 'dynamodb:Query');
        customerVectorDBConfigTable.grant(this.createCollectionsLambda, 'dynamodb:GetItem');
        grantPlatformVectorDb(this.createCollectionsLambda, false);
        grantVectorDbUsage(this.createCollectionsLambda);
        grantVendorKeyDecrypt(this.createCollectionsLambda);

        /**
         * Zilliz Heartbeat Lambda
         * One real read a day against every customer's connected cluster and
         * every platform cluster (whose capacity it records):
         * Zilliz suspends a free cluster after 7 days of inactivity, so a
         * customer away from the app would come back to a paused knowledge
         * base. Same image as create-collections with its own handler.
         */
        this.zillizHeartbeatLambda = new DockerImageFunction(this, `${RESOURCE_NAMES.ENCODING_SERVICE}-${props.stage}-zilliz-heartbeat-lambda`, {
            functionName: `${RESOURCE_NAMES.ENCODING_SERVICE}-${props.stage}-zilliz-heartbeat-lambda`,
            code: DockerImageCode.fromEcr(props.createCollectionsRepo, {
                tagOrDigest: props.createCollectionsImageTag || 'create-collections-latest',
                cmd: ['handlers.zilliz_heartbeat_lambda.handler'],
            }),
            memorySize: 512,
            timeout: cdk.Duration.seconds(900),
            architecture: lambda.Architecture.X86_64,
            ...functionLogs,
            environment: {
                ...appEnv,
                CUSTOMER_VECTOR_DB_CONFIG_TABLE: props.customerVectorDBConfigTableName,
                SYSTEM_API_KEYS_TABLE: props.systemApiKeysTableName,
            },
        });

        // Lists the customers with a cluster of their own (one Scan a day,
        // projected to customerId), then reads each one's credentials.
        customerVectorDBConfigTable.grant(this.zillizHeartbeatLambda, 'dynamodb:Scan', 'dynamodb:GetItem');
        // Platform clusters: read from the kindIndex, capacity written back
        // to each cluster's row.
        grantSystemApiKeysQuery(this.zillizHeartbeatLambda);
        systemApiKeysTable.grant(this.zillizHeartbeatLambda, 'dynamodb:UpdateItem');
        grantVendorKeyDecrypt(this.zillizHeartbeatLambda);

        new events.Rule(this, 'ZillizHeartbeatSchedule', {
            ruleName: `${RESOURCE_NAMES.ENCODING_SERVICE}-${props.stage}-zilliz-heartbeat`,
            schedule: events.Schedule.rate(cdk.Duration.days(1)),
            targets: [new targets.LambdaFunction(this.zillizHeartbeatLambda)],
        });

        for (const [name, outputId] of Object.entries(RETIRED_FUNCTION_EXPORTS[props.stage] ?? {})) {
            const functionName = `${RESOURCE_NAMES.ENCODING_SERVICE}-${props.stage}-${name}-lambda`;
            const output = new cdk.CfnOutput(this, `Retired-${name}-export`, {
                value: cdk.Fn.sub(`arn:\${AWS::Partition}:lambda:\${AWS::Region}:\${AWS::AccountId}:function:${functionName}`),
                exportName: `${this.stackName}:${outputId}`,
            });
            output.overrideLogicalId(outputId);
        }
    }
}
