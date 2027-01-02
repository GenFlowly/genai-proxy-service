import { aws_dynamodb as dynamodb } from 'aws-cdk-lib';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import {
    createDefaultDynamoDbTable,
    CreateTableProps,
} from '@genflowly/cdk-commons';
import { acknowledgeNag } from './nag';

export interface DynamoDBStackProps extends cdk.StackProps {
}

export class DynamoDBStack extends cdk.Stack {

    public readonly dynamoDbTableList: dynamodb.ITable[] = []

    constructor(scope: Construct, id: string, props: DynamoDBStackProps) {
        super(scope, id, props);

        const createCustomerTableProps: CreateTableProps = {
            tableName: 'CustomerProfile',
            partitionKey: { name: 'sub', type: dynamodb.AttributeType.STRING },
            sortKey: {
                name: 'client',
                type: dynamodb.AttributeType.STRING
            },
            globalSecondaryIndexes: [
                {
                    indexName: 'customerIdIndex',
                    partitionKey: {
                        name: 'customerId',
                        type: dynamodb.AttributeType.STRING,
                    },
                    projectionType: dynamodb.ProjectionType.ALL,
                },
                {
                    // Admin lookup of a customer by email: one Query, no scan.
                    // Keyed on emailLower (email trimmed and lowercased, never
                    // blank), not on email: a legacy row whose email is "" would
                    // otherwise refuse every later write once the index exists.
                    // Sparse (rows without emailLower are absent). CloudFormation
                    // adds one GSI per table per deploy, so a deploy that adds
                    // this index must add no other index to CustomerProfile.
                    indexName: 'emailIndex',
                    partitionKey: {
                        name: 'emailLower',
                        type: dynamodb.AttributeType.STRING,
                    },
                    projectionType: dynamodb.ProjectionType.INCLUDE,
                    nonKeyAttributes: ['customerId', 'username', 'client', 'createdAt'],
                },
            ],
        };

        const createCustomerApiKeyTableProps: CreateTableProps = {
            tableName: 'CustomerVendorApiKeys',
            partitionKey: {
                name: 'customerId',
                type: dynamodb.AttributeType.STRING
            },
            sortKey: { name: 'aiVendor', type: dynamodb.AttributeType.STRING },
        };

        // Platform API keys managed from the admin panel, any number per
        // vendor. PK=keyId. kindIndex: PK kind, SK kindSort
        // "<vendor>#<status>#<keyId>", so the key pool loads one kind with one
        // Query and the admin list narrows to a vendor or a status by prefix.
        // The key itself is stored KMS-encrypted.
        const systemApiKeysTableProps: CreateTableProps = {
            tableName: 'SystemApiKeys',
            partitionKey: {
                name: 'keyId',
                type: dynamodb.AttributeType.STRING,
            },
            globalSecondaryIndexes: [
                {
                    indexName: 'kindIndex',
                    partitionKey: {
                        name: 'kind',
                        type: dynamodb.AttributeType.STRING,
                    },
                    sortKey: {
                        name: 'kindSort',
                        type: dynamodb.AttributeType.STRING,
                    },
                    projectionType: dynamodb.ProjectionType.ALL,
                },
            ],
        };

        // Per platform key usage, kept with ADD by the usage writers.
        // PK=keyId, SK=usageDate (starts with the UTC day "YYYY-MM-DD"), so a
        // key's date window is one key condition.
        const systemApiKeyUsageTableProps: CreateTableProps = {
            tableName: 'SystemApiKeyUsage',
            partitionKey: {
                name: 'keyId',
                type: dynamodb.AttributeType.STRING,
            },
            sortKey: {
                name: 'usageDate',
                type: dynamodb.AttributeType.STRING,
            },
        };

        // Per-model metadata (max output/input token limits) refreshed daily by
        // the proxy from the vendors' model APIs using the system keys.
        // PK=aiVendor, SK=model.
        const aiModelCatalogTableProps: CreateTableProps = {
            tableName: 'AIModelCatalog',
            partitionKey: {
                name: 'aiVendor',
                type: dynamodb.AttributeType.STRING
            },
            sortKey: { name: 'model', type: dynamodb.AttributeType.STRING },
        };

        // Per-customer usage/cost rollup backing the Cost and Usage settings
        // pages. Provisioned ahead of an earlier attempt at this feature that
        // never shipped — the table was empty, so its key schema is reused
        // rather than replaced. usageDate is NOT a bare date: it is
        // "{YYYY-MM-DD}#{category}#{dim2}#{dim3}" (category = llm|embedding|
        // vector_db|web_search; dim2/dim3 = vendor/model, or opType, or
        // searchDepth), so one bounded Query per customer per date range
        // ("usageDate BETWEEN from AND to~") returns every category/vendor/
        // model/op-type combination in range — no GSI, no conversation
        // fan-out. See genai-proxy-server/repository/UsageRollupRepository.kt.
        const customerApiUsageTableProps: CreateTableProps = {
            tableName: 'CustomerAIUsage',
            partitionKey: {
                name: 'customerId',
                type: dynamodb.AttributeType.STRING
            },
            sortKey: { name: 'usageDate', type: dynamodb.AttributeType.STRING },
        };

        // Admin-configurable per-unit rates for the two usage categories with
        // no real per-request vendor price (Vector DB ops, Web Search
        // credits) — priced at READ time, unlike AIModelCatalog which prices
        // LLM/embedding usage at write time. PK=category, SK=rateKey.
        const usageRateCardTableProps: CreateTableProps = {
            tableName: 'UsageRateCard',
            partitionKey: {
                name: 'category',
                type: dynamodb.AttributeType.STRING
            },
            sortKey: { name: 'rateKey', type: dynamodb.AttributeType.STRING },
        };

        const conversationTableProps: CreateTableProps = {
            tableName: 'Conversation',
            partitionKey: {
                name: 'customerId',
                type: dynamodb.AttributeType.STRING
            },
            sortKey: {
                name: 'conversationId',
                type: dynamodb.AttributeType.STRING
            },
            globalSecondaryIndexes: [

                {
                    // Enables paginated listing of all conversations for a customer,
                    // sorted newest-first by createdAt.
                    indexName: 'customerIdIndexV2',
                    partitionKey: {
                        name: 'customerId',
                        type: dynamodb.AttributeType.STRING,
                    },
                    sortKey: {
                        name: 'createdAt',
                        type: dynamodb.AttributeType.STRING,
                    },
                    projectionType: dynamodb.ProjectionType.INCLUDE,
                    nonKeyAttributes: ['conversationId', 'title', 'updatedAt', 'archivedAt'],
                },
                {
                    // Paginated listing ordered by last activity: updatedAt is
                    // bumped on every message write, so this index keeps the
                    // history sidebar sorted by most recently updated.
                    indexName: 'customerIdUpdatedAtIndex',
                    partitionKey: {
                        name: 'customerId',
                        type: dynamodb.AttributeType.STRING,
                    },
                    sortKey: {
                        name: 'updatedAt',
                        type: dynamodb.AttributeType.STRING,
                    },
                    projectionType: dynamodb.ProjectionType.INCLUDE,
                    nonKeyAttributes: ['conversationId', 'title', 'createdAt', 'archivedAt'],
                },
                {
                    // Lookup a conversation by id alone, needed to serve requests
                    // from users who have the conversation shared with them and
                    // therefore don't know the owner's customerId.
                    indexName: 'conversationIdIndex',
                    partitionKey: {
                        name: 'conversationId',
                        type: dynamodb.AttributeType.STRING,
                    },
                    projectionType: dynamodb.ProjectionType.ALL,
                },
                // CloudFormation permits only ONE GSI creation per stack update:
                // the two indexes below must reach an environment in two
                // sequential deploys (deploy with pinnedIndex first, then add
                // projectIndex), and the proxy-server code that queries them
                // ships only after both are ACTIVE.
                {
                    // Sparse: pinnedAt exists only while a conversation is pinned,
                    // so this index contains exactly the pinned set — presence is
                    // the flag, and the sort key yields newest-pinned-first without
                    // an in-memory sort. Serves GET /conversations/pinned without
                    // reading (and post-filtering) the customer's entire
                    // conversation partition.
                    indexName: 'pinnedIndex',
                    partitionKey: {
                        name: 'customerId',
                        type: dynamodb.AttributeType.STRING,
                    },
                    sortKey: {
                        name: 'pinnedAt',
                        type: dynamodb.AttributeType.STRING,
                    },
                    projectionType: dynamodb.ProjectionType.INCLUDE,
                    nonKeyAttributes: [
                        'conversationId',
                        'title',
                        'createdAt',
                        'updatedAt',
                        'archivedAt',
                        'projectId',
                        'parentConversationId',
                        'vendors',
                    ],
                },
                {
                    // Sparse: only project-assigned conversations carry projectId.
                    // Serves project-scoped listing/unassignment (project delete)
                    // without reading the whole customer partition. KEYS_ONLY
                    // projects the base keys (customerId, conversationId), which
                    // is all the delete path needs.
                    indexName: 'projectIndex',
                    partitionKey: {
                        name: 'projectId',
                        type: dynamodb.AttributeType.STRING,
                    },
                    sortKey: {
                        name: 'updatedAt',
                        type: dynamodb.AttributeType.STRING,
                    },
                    projectionType: dynamodb.ProjectionType.KEYS_ONLY,
                },
                // The only Conversation index change in its deploy (one GSI
                // creation per stack update); the proxy code that queries it
                // ships only after it is ACTIVE.
                {
                    // Sparse: only build-space rows carry buildCustomerId (equal
                    // to customerId); chat rows never enter. Serves the Build
                    // page's listing, newest activity first, with the same
                    // projection as customerIdUpdatedAtIndex.
                    indexName: 'buildUpdatedAtIndex',
                    partitionKey: {
                        name: 'buildCustomerId',
                        type: dynamodb.AttributeType.STRING,
                    },
                    sortKey: {
                        name: 'updatedAt',
                        type: dynamodb.AttributeType.STRING,
                    },
                    projectionType: dynamodb.ProjectionType.INCLUDE,
                    nonKeyAttributes: ['conversationId', 'title', 'createdAt', 'archivedAt'],
                },
                // The only Conversation index change in its deploy (one GSI
                // creation per stack update), after buildUpdatedAtIndex is
                // ACTIVE; the proxy's sync routes ship only after it is.
                {
                    // Sparse: only build-space rows carry buildCustomerId, and
                    // only those written since the Build sync exists carry
                    // syncSeq, the per-customer sequence number every
                    // build-space write takes (BuildSyncSequenceRepository).
                    // Serves the Mac app's pull, GET /api/v1/sync/build, in
                    // one total order with the same projection as
                    // buildUpdatedAtIndex; archived rows are the tombstones.
                    indexName: 'syncIndex',
                    partitionKey: {
                        name: 'buildCustomerId',
                        type: dynamodb.AttributeType.STRING,
                    },
                    sortKey: {
                        name: 'syncSeq',
                        type: dynamodb.AttributeType.NUMBER,
                    },
                    projectionType: dynamodb.ProjectionType.INCLUDE,
                    nonKeyAttributes: ['conversationId', 'title', 'createdAt', 'archivedAt'],
                },
            ],
        };

        const messageTableProps: CreateTableProps = {
            tableName: 'Message',
            partitionKey: {
                name: 'conversationId',
                type: dynamodb.AttributeType.STRING
            },
            sortKey: { name: 'messageId', type: dynamodb.AttributeType.STRING },
            globalSecondaryIndexes: [
                {
                    // Sparse worklist of messages pending a claim, oldest
                    // first (only rows with claimPending set appear). Part of
                    // the already-deployed purge/claim infra — see the
                    // PurgeJobs note below.
                    indexName: 'claimPendingIndex',
                    partitionKey: {
                        name: 'claimPending',
                        type: dynamodb.AttributeType.NUMBER,
                    },
                    sortKey: {
                        name: 'createdAt',
                        type: dynamodb.AttributeType.STRING,
                    },
                    projectionType: dynamodb.ProjectionType.KEYS_ONLY,
                },
                // The only Message index change in its deploy (one GSI creation
                // per stack update, and CloudFormation doesn't wait for the
                // backfill); the proxy code that queries it tolerates its
                // absence until it is ACTIVE.
                {
                    // A chat's messages in order, without their content: how many
                    // turns it has, where a page starts, and the usage before it.
                    // Never a text, attachment, tool, source, prompt, fact, error
                    // or activity attribute: a read of this index must stay small
                    // however long the chat. aiConfig is the only place a reply's
                    // vendor and model are stored ({aiVendor, model, maxTokens?,
                    // thinkingLevel?} per model asked, no content). A projection
                    // can't be changed, only dropped and built again. DynamoDB
                    // refuses a message whose sequence is present but no number.
                    indexName: 'conversationSequenceIndex',
                    partitionKey: {
                        name: 'conversationId',
                        type: dynamodb.AttributeType.STRING,
                    },
                    sortKey: {
                        name: 'sequence',
                        type: dynamodb.AttributeType.NUMBER,
                    },
                    projectionType: dynamodb.ProjectionType.INCLUDE,
                    nonKeyAttributes: [
                        'role',
                        'previousMessageId',
                        'customerId',
                        'createdAt',
                        'instructionId',
                        'instructionVersion',
                        'aiConfig',
                        'inputTokens',
                        'outputTokens',
                        'totalTokens',
                        'tokensReadFromCache',
                        'reasoningTokens',
                        'costUsd',
                        'reasoningCostUsd',
                        'usageByModelJson',
                    ],
                },
            ],
        };

        const customerPreferencesTableProps: CreateTableProps = {
            tableName: 'CustomerPreferences',
            partitionKey: {
                name: 'customerId',
                type: dynamodb.AttributeType.STRING
            },
        };

        const customerVectorDBConfigTableProps: CreateTableProps = {
            tableName: 'CustomerVectorDBConfig',
            partitionKey: {
                name: 'customerId',
                type: dynamodb.AttributeType.STRING
            },
        };

        // Per-customer, per-embedding-vendor list of models the customer's key
        // can actually embed, discovered by probing (EmbeddingModelCatalogService
        // in the proxy). PK = customerId, SK = vendor. A sentinel row
        // (customerId = "__SWEEP__") holds the weekly-sweep lease.
        const customerEmbeddingModelsTableProps: CreateTableProps = {
            tableName: 'CustomerEmbeddingModels',
            partitionKey: {
                name: 'customerId',
                type: dynamodb.AttributeType.STRING
            },
            sortKey: { name: 'vendor', type: dynamodb.AttributeType.STRING },
        };

        // Deprecated: the customer-BYO-Supabase-as-vector-DB feature is fully
        // removed from every service. This table is intentionally retained in
        // the stack for now — removing it requires a two-phase CloudFormation
        // migration (FlyioIamStack imports its ARN via a cross-stack export, so
        // the export can't be deleted in the same deploy that drops the table).
        // It is unused and PAY_PER_REQUEST, so it costs nothing while idle.
        const customerSupabaseConfigTableProps: CreateTableProps = {
            tableName: 'CustomerSupabaseConfig',
            partitionKey: {
                name: 'customerId',
                type: dynamodb.AttributeType.STRING
            },
        };

        const instructionsTableProps: CreateTableProps = {
            tableName: 'Instructions',
            partitionKey: {
                name: 'instructionId',
                type: dynamodb.AttributeType.STRING
            },
            sortKey: { name: 'version', type: dynamodb.AttributeType.NUMBER },
            globalSecondaryIndexes: [
                {
                    indexName: 'creatorIndex',
                    partitionKey: {
                        name: 'creator',
                        type: dynamodb.AttributeType.STRING
                    },
                    sortKey: {
                        name: 'version',
                        type: dynamodb.AttributeType.NUMBER
                    },
                    projectionType: dynamodb.ProjectionType.ALL,
                },
                {
                    indexName: 'creatorIndexV2',
                    partitionKey: {
                        name: 'creator',
                        type: dynamodb.AttributeType.STRING
                    },
                    sortKey: {
                        name: 'version',
                        type: dynamodb.AttributeType.NUMBER
                    },
                    projectionType: dynamodb.ProjectionType.ALL,
                }
            ],
        };

        // Parts: named, versioned pieces of prompt text placed in instructions.
        // Shaped like Instructions: immutable (partId, version) rows, the
        // creator's parts through creatorIndex.
        const partsTableProps: CreateTableProps = {
            tableName: 'Parts',
            partitionKey: {
                name: 'partId',
                type: dynamodb.AttributeType.STRING
            },
            sortKey: { name: 'version', type: dynamodb.AttributeType.NUMBER },
            globalSecondaryIndexes: [
                {
                    indexName: 'creatorIndex',
                    partitionKey: {
                        name: 'creator',
                        type: dynamodb.AttributeType.STRING
                    },
                    sortKey: {
                        name: 'version',
                        type: dynamodb.AttributeType.NUMBER
                    },
                    projectionType: dynamodb.ProjectionType.ALL,
                },
            ],
        };

        // Which instructions place which part, and how (follow latest or
        // pinned), kept with each instruction version: PK partId, SK
        // instructionId. instructionIdIndex answers the instruction side
        // (its parts, and the rows to delete with it); the sparse
        // pendingIndex holds only the re-renders still to land
        // (pendingFlag "1", by when they were marked), for the proxy's sweep.
        const partFollowersTableProps: CreateTableProps = {
            tableName: 'PartFollowers',
            partitionKey: {
                name: 'partId',
                type: dynamodb.AttributeType.STRING
            },
            sortKey: {
                name: 'instructionId',
                type: dynamodb.AttributeType.STRING
            },
            globalSecondaryIndexes: [
                {
                    indexName: 'instructionIdIndex',
                    partitionKey: {
                        name: 'instructionId',
                        type: dynamodb.AttributeType.STRING
                    },
                    sortKey: {
                        name: 'partId',
                        type: dynamodb.AttributeType.STRING
                    },
                    projectionType: dynamodb.ProjectionType.ALL,
                },
                {
                    indexName: 'pendingIndex',
                    partitionKey: {
                        name: 'pendingFlag',
                        type: dynamodb.AttributeType.STRING
                    },
                    sortKey: {
                        name: 'pendingAt',
                        type: dynamodb.AttributeType.STRING
                    },
                    projectionType: dynamodb.ProjectionType.INCLUDE,
                    nonKeyAttributes: ['pendingRender', 'pendingBy', 'failedCode', 'mode'],
                },
            ],
        };

        // Versioned graph nodes. PK=nodeId, SK=version (Number).
        // version=0 is always the current/live item and includes customerId for GSI indexing.
        // version=1,2,... are immutable history snapshots and omit customerId (sparse GSI).
        // This means the GSI only surfaces current-state items, never history.
        const customerGraphNodesTableProps: CreateTableProps = {
            tableName: 'CustomerGraphNodes',
            partitionKey: {
                name: 'nodeId',
                type: dynamodb.AttributeType.STRING,
            },
            sortKey: {
                name: 'version',
                type: dynamodb.AttributeType.NUMBER,
            },
            globalSecondaryIndexes: [
                {
                    // Lists current-state nodes for a customer (sparse: only v=0 items have customerId).
                    indexName: 'customerIdIndex',
                    partitionKey: {
                        name: 'customerId',
                        type: dynamodb.AttributeType.STRING,
                    },
                    sortKey: {
                        name: 'createdAt',
                        type: dynamodb.AttributeType.STRING,
                    },
                    projectionType: dynamodb.ProjectionType.ALL,
                },
            ],
        };

        // Versioned graphs. Same PK=graphId, SK=version pattern as CustomerGraphNodes.
        const customerGraphsTableProps: CreateTableProps = {
            tableName: 'CustomerGraphs',
            partitionKey: {
                name: 'graphId',
                type: dynamodb.AttributeType.STRING,
            },
            sortKey: {
                name: 'version',
                type: dynamodb.AttributeType.NUMBER,
            },
            globalSecondaryIndexes: [
                {
                    // Lists current-state graphs for a customer (sparse: only v=0 items have customerId).
                    indexName: 'customerIdIndex',
                    partitionKey: {
                        name: 'customerId',
                        type: dynamodb.AttributeType.STRING,
                    },
                    sortKey: {
                        name: 'createdAt',
                        type: dynamodb.AttributeType.STRING,
                    },
                    projectionType: dynamodb.ProjectionType.ALL,
                },
            ],
        };

        // Per-customer tool credentials.
        // PK=customerId, SK=toolType ("WEB_SEARCH", "CODE_EXECUTOR", "DATABASE_QUERY",
        //   "FILE_READER", "EMAIL", "CALENDAR").
        // credentials: KMS-encrypted JSON blob (shape is tool-specific).
        // authType: "api_key" | "oauth2" — determines how the proxy handles token refresh.
        // For oauth2 tools the blob also contains refresh_token, access_token, access_token_expiry.
        const customerToolCredentialsTableProps: CreateTableProps = {
            tableName: 'CustomerToolCredentials',
            partitionKey: {
                name: 'customerId',
                type: dynamodb.AttributeType.STRING,
            },
            sortKey: {
                name: 'toolType',
                type: dynamodb.AttributeType.STRING,
            },
        };

        // Per-customer declarative HTTP tools ("bring your own tool").
        // PK=customerId, SK=name (the model-facing tool name, ^[a-z][a-z0-9_]{2,63}$)
        //   — name-as-sort-key makes per-customer uniqueness a schema property.
        // description/parameters: what the model sees; parameters is a JSON string
        //   holding a restricted, non-nested JSON Schema object.
        // provider: "http" today — the seam value, "mcp" later.
        // request: JSON string call template. Its url's scheme+host are literal
        //   (placeholders rejected there), so a prompt-injected argument can never
        //   redirect the call to another host.
        // credentialRef: SK into CustomerToolCredentials, or "". This row holds NO
        //   secrets, ever — credential values stay KMS-encrypted in that table.
        // responseTransform: JSON string ({mode, path, maxChars}).
        // status: "draft" | "active" | "disabled" — only "active" is ever bound.
        // version: bumped on every save. origin/originRef: "manual" | "openapi" plus
        //   the spec URL that produced the row, for audit.
        const customerToolsTableProps: CreateTableProps = {
            tableName: 'CustomerTools',
            partitionKey: {
                name: 'customerId',
                type: dynamodb.AttributeType.STRING,
            },
            sortKey: {
                name: 'name',
                type: dynamodb.AttributeType.STRING,
            },
        };

        const sharedInstructionsTableProps: CreateTableProps = {
            tableName: 'SharedInstructions',
            partitionKey: {
                name: 'sharedWithCustomerId',
                type: dynamodb.AttributeType.STRING,
            },
            sortKey: {
                name: 'instructionId',
                type: dynamodb.AttributeType.STRING,
            },
            globalSecondaryIndexes: [
                {
                    indexName: 'instructionIdIndex',
                    partitionKey: {
                        name: 'instructionId',
                        type: dynamodb.AttributeType.STRING,
                    },
                    sortKey: {
                        name: 'sharedWithCustomerId',
                        type: dynamodb.AttributeType.STRING,
                    },
                    projectionType: dynamodb.ProjectionType.ALL,
                },
            ],
        };

        const sharedConversationsTableProps: CreateTableProps = {
            tableName: 'SharedConversations',
            partitionKey: {
                name: 'sharedWithCustomerId',
                type: dynamodb.AttributeType.STRING,
            },
            sortKey: {
                name: 'conversationId',
                type: dynamodb.AttributeType.STRING,
            },
            globalSecondaryIndexes: [
                {
                    indexName: 'conversationIdIndex',
                    partitionKey: {
                        name: 'conversationId',
                        type: dynamodb.AttributeType.STRING,
                    },
                    sortKey: {
                        name: 'sharedWithCustomerId',
                        type: dynamodb.AttributeType.STRING,
                    },
                    projectionType: dynamodb.ProjectionType.ALL,
                },
            ],
        };

        // One row per person who reported an item: PK=entityId, SK=reporterCustomerId.
        // The status index is the admin panel's list, newest first.
        const contentReportsTableProps: CreateTableProps = {
            tableName: 'ContentReports',
            partitionKey: {
                name: 'entityId',
                type: dynamodb.AttributeType.STRING,
            },
            sortKey: {
                name: 'reporterCustomerId',
                type: dynamodb.AttributeType.STRING,
            },
            globalSecondaryIndexes: [
                {
                    indexName: 'statusCreatedIndex',
                    partitionKey: {
                        name: 'status',
                        type: dynamodb.AttributeType.STRING,
                    },
                    sortKey: {
                        name: 'createdAt',
                        type: dynamodb.AttributeType.STRING,
                    },
                    projectionType: dynamodb.ProjectionType.ALL,
                },
            ],
        };

        // PK=blockerCustomerId answers "who did I block"; the index answers "who blocked me".
        const customerBlocksTableProps: CreateTableProps = {
            tableName: 'CustomerBlocks',
            partitionKey: {
                name: 'blockerCustomerId',
                type: dynamodb.AttributeType.STRING,
            },
            sortKey: {
                name: 'blockedCustomerId',
                type: dynamodb.AttributeType.STRING,
            },
            globalSecondaryIndexes: [
                {
                    indexName: 'blockedCustomerIdIndex',
                    partitionKey: {
                        name: 'blockedCustomerId',
                        type: dynamodb.AttributeType.STRING,
                    },
                    sortKey: {
                        name: 'blockerCustomerId',
                        type: dynamodb.AttributeType.STRING,
                    },
                    projectionType: dynamodb.ProjectionType.KEYS_ONLY,
                },
            ],
        };

        // Tracks how many distinct conversations each (customerId, instructionId) pair
        // has been used in, plus the timestamp of the most recent use.
        // PK=customerId, SK=instructionId.
        const instructionUsageTableProps: CreateTableProps = {
            tableName: 'InstructionUsage',
            partitionKey: {
                name: 'customerId',
                type: dynamodb.AttributeType.STRING,
            },
            sortKey: {
                name: 'instructionId',
                type: dynamodb.AttributeType.STRING,
            },
        };

        // Deduplication set — records which (conversationId, instructionId) pairs have
        // already been counted for a given customer, preventing double-counting when
        // a user sends multiple messages in the same conversation with the same persona.
        // PK=customerId, SK=convInstKey ("<conversationId>#<instructionId>").
        const instructionUsageSeenTableProps: CreateTableProps = {
            tableName: 'InstructionUsageSeen',
            partitionKey: {
                name: 'customerId',
                type: dynamodb.AttributeType.STRING,
            },
            sortKey: {
                name: 'convInstKey',
                type: dynamodb.AttributeType.STRING,
            },
        };

        const usernameLookupTableProps: CreateTableProps = {
            tableName: 'UsernameLookup',
            partitionKey: {
                name: 'username',
                type: dynamodb.AttributeType.STRING,
            },
            globalSecondaryIndexes: [
                {
                    indexName: 'recordTypeIndex',
                    partitionKey: {
                        name: 'recordType',
                        type: dynamodb.AttributeType.STRING,
                    },
                    sortKey: {
                        name: 'username',
                        type: dynamodb.AttributeType.STRING,
                    },
                    projectionType: dynamodb.ProjectionType.ALL,
                },
            ],
        };

        const customerNotesTableProps: CreateTableProps = {
            tableName: 'CustomerNotes',
            partitionKey: {
                name: 'customerId',
                type: dynamodb.AttributeType.STRING
            },
            sortKey: {
                name: 'noteKey',
                type: dynamodb.AttributeType.STRING
            },
            // Sparse index: only notes awaiting/undergoing batch embedding carry
            // `embedding_status`, so this index holds just the work queue and
            // shrinks to near-empty as the encoding-server accumulator drains it.
            globalSecondaryIndexes: [
                {
                    indexName: 'embedding-status-index',
                    partitionKey: {
                        name: 'embedding_status',
                        type: dynamodb.AttributeType.STRING,
                    },
                    projectionType: dynamodb.ProjectionType.ALL,
                },
            ],
        };

        // Long-term memories the system has learned about a customer from
        // conversations and notes. PK=customerId, SK=memoryId ("MEM#<uuid>" for
        // memory items; "META#..." items carry per-conversation extraction
        // bookkeeping and are filtered out of listings by key prefix).
        const customerMemoryTableProps: CreateTableProps = {
            tableName: 'CustomerMemory',
            partitionKey: {
                name: 'customerId',
                type: dynamodb.AttributeType.STRING,
            },
            sortKey: {
                name: 'memoryId',
                type: dynamodb.AttributeType.STRING,
            },
            // Sparse work queue (same pattern as CustomerNotes'
            // embedding-status-index): only "META#PENDING#<conversationId>"
            // rows carry `pendingShard` (constant "PENDING"), so this index
            // holds exactly the extraction jobs awaiting a run/retry and the
            // proxy's reconciler drains it by dueAt. It shrinks to near-empty
            // in steady state.
            globalSecondaryIndexes: [
                {
                    indexName: 'pending-extraction-index',
                    partitionKey: {
                        name: 'pendingShard',
                        type: dynamodb.AttributeType.STRING,
                    },
                    sortKey: {
                        name: 'dueAt',
                        type: dynamodb.AttributeType.STRING,
                    },
                    projectionType: dynamodb.ProjectionType.ALL,
                },
            ],
        };

        // Maps a request type (e.g. INSTRUCTION_PERSONA) to the agent graph
        // that serves it. PK=scope ("SYSTEM" for the global defaults, a
        // customerId for future per-customer overrides), SK=requestType, so
        // resolution is a single O(1) GetItem per scope.
        const requestAgentMapTableProps: CreateTableProps = {
            tableName: 'RequestAgentMap',
            partitionKey: {
                name: 'scope',
                type: dynamodb.AttributeType.STRING,
            },
            sortKey: {
                name: 'requestType',
                type: dynamodb.AttributeType.STRING,
            },
        };

        const customerDeveloperApiKeyTableProps: CreateTableProps = {
            tableName: 'CustomerDeveloperApiKeys',
            // SHA-256 hash of the key is the lookup key; the key itself is stored KMS-encrypted
            partitionKey: {
                name: 'keyHash',
                type: dynamodb.AttributeType.STRING
            },
            globalSecondaryIndexes: [
                {
                    indexName: 'customerIdIndex',
                    partitionKey: {
                        name: 'customerId',
                        type: dynamodb.AttributeType.STRING,
                    },
                    projectionType: dynamodb.ProjectionType.ALL,
                },
            ],
        };

        // The helper library: helper profiles (spawn_agent subagents) an
        // account defines once and any of its agents reuses. PK=customerId
        // ("System" for the read-only built-ins every account sees),
        // SK=helperId. No GSI: listing and lookups always carry the account.
        const customerHelpersTableProps: CreateTableProps = {
            tableName: 'CustomerHelpers',
            partitionKey: {
                name: 'customerId',
                type: dynamodb.AttributeType.STRING,
            },
            sortKey: {
                name: 'helperId',
                type: dynamodb.AttributeType.STRING,
            },
        };

        // What a coding agent may do, saved per chat, project or agent (an
        // agent's for its Try it runs). PK=customerId, SK=scope
        // ("chat#<conversationId>", "project#<projectId>" or
        // "agent#<graphId>"). No GSI: every access carries the account, and
        // the account purge deletes the partition.
        const codingPreferencesTableProps: CreateTableProps = {
            tableName: 'CodingPreferences',
            partitionKey: {
                name: 'customerId',
                type: dynamodb.AttributeType.STRING,
            },
            sortKey: {
                name: 'scope',
                type: dynamodb.AttributeType.STRING,
            },
        };

        // The MCP servers that run on the person's Mac (a coding agent may be
        // allowed to use them). PK=customerId, SK=serverId. Only the name, the
        // command, its arguments and the names of the secrets it needs: secret
        // values stay in the Mac's Keychain. The account purge deletes the
        // partition.
        const localMcpServersTableProps: CreateTableProps = {
            tableName: 'CustomerLocalMcpServers',
            partitionKey: {
                name: 'customerId',
                type: dynamodb.AttributeType.STRING,
            },
            sortKey: {
                name: 'serverId',
                type: dynamodb.AttributeType.STRING,
            },
        };

        // The Macs signed in to an account (UA-633). PK=customerId, SK=deviceId
        // (the Mac app's runner id): the Mac's name, its P-256 public key, when
        // it registered, was last seen and was revoked. The keys delivered to a
        // Mac are audit rows in the same partition, SK "AUDIT#<deviceId>#<time>#<rand>".
        // No GSI: every access carries the account, and the account purge
        // deletes the partition.
        const customerDevicesTableProps: CreateTableProps = {
            tableName: 'CustomerDevices',
            partitionKey: {
                name: 'customerId',
                type: dynamodb.AttributeType.STRING,
            },
            sortKey: {
                name: 'deviceId',
                type: dynamodb.AttributeType.STRING,
            },
        };

        // The audit record of each coding job (a Coding agent step's work on the
        // person's Mac): what ran, where (the local folder), at which level, the
        // git state before and after, and how it ended. PK=customerId, so the
        // account purge finds every job; SK=jobId. The run index finds a Try it
        // run's jobs, and the conversation index a chat's, to delete them with it.
        const codingJobsTableProps: CreateTableProps = {
            tableName: 'CodingJobs',
            partitionKey: {
                name: 'customerId',
                type: dynamodb.AttributeType.STRING,
            },
            sortKey: {
                name: 'jobId',
                type: dynamodb.AttributeType.STRING,
            },
            globalSecondaryIndexes: [
                {
                    indexName: 'runIdIndex',
                    partitionKey: {
                        name: 'runId',
                        type: dynamodb.AttributeType.STRING,
                    },
                    projectionType: dynamodb.ProjectionType.KEYS_ONLY,
                },
                {
                    indexName: 'conversationIdIndex',
                    partitionKey: {
                        name: 'conversationId',
                        type: dynamodb.AttributeType.STRING,
                    },
                    projectionType: dynamodb.ProjectionType.KEYS_ONLY,
                },
            ],
        };

        // Every event a coding job's runner sent, unshortened, and its diff.
        // PK=jobId; SK itemKey "e#<10-digit seq>" for an event (a conditional
        // put stores a retried batch once) or "diff#<4-digit n>" for a chunk
        // of the diff, each under the 400 KB item limit. Deleted with its job.
        const codingJobEventsTableProps: CreateTableProps = {
            tableName: 'CodingJobEvents',
            partitionKey: {
                name: 'jobId',
                type: dynamodb.AttributeType.STRING,
            },
            sortKey: {
                name: 'itemKey',
                type: dynamodb.AttributeType.STRING,
            },
        };

        // How each vendor + model's claims fared in an agent's comparison
        // runs (claims made, agreed, disputed, omitted, supported, contradicted,
        // no evidence). One row per vendor + model per run. PK (agentKey) the
        // customerId, so the account purge deletes the partition; SK (recordKey)
        // "graphId#recordedAt#runId#vendor#model", so an agent's UTC date range
        // is one key condition. No GSI: every read carries the account and the agent.
        const agentProviderStatsTableProps: CreateTableProps = {
            tableName: 'AgentProviderStats',
            partitionKey: {
                name: 'agentKey',
                type: dynamodb.AttributeType.STRING,
            },
            sortKey: {
                name: 'recordKey',
                type: dynamodb.AttributeType.STRING,
            },
        };

        // One customer's use of one agent, their own or a System one: chat
        // turns that ran it (atomic ADD) and when the last one did. PK=customerId,
        // SK=graphId, so a System agent's use is never shared between customers
        // and the account purge deletes the partition. No GSI: every read
        // carries the account.
        const customerAgentUsageTableProps: CreateTableProps = {
            tableName: 'CustomerAgentUsage',
            partitionKey: {
                name: 'customerId',
                type: dynamodb.AttributeType.STRING,
            },
            sortKey: {
                name: 'graphId',
                type: dynamodb.AttributeType.STRING,
            },
        };

        // Context snapshots of conversation branches, kept apart from the
        // Message table so the per-turn message reads (one Query per
        // conversation, unpaginated) never carry snapshot documents. PK
        // conversationId, SK itemKey: "SNAP#<replyId>" for the snapshot that
        // folds the branch up to that reply, "PENDING#<replyId>" for a fold
        // waiting to run or retry. Only pending rows carry `pendingShard`
        // (constant "PENDING"), so the sparse index holds exactly the queued
        // folds and the proxy's reconciler drains it by dueAt. Deleting a
        // conversation deletes its partition.
        const contextSnapshotsTableProps: CreateTableProps = {
            tableName: 'ContextSnapshots',
            partitionKey: {
                name: 'conversationId',
                type: dynamodb.AttributeType.STRING,
            },
            sortKey: {
                name: 'itemKey',
                type: dynamodb.AttributeType.STRING,
            },
            globalSecondaryIndexes: [
                {
                    indexName: 'pending-snapshot-index',
                    partitionKey: {
                        name: 'pendingShard',
                        type: dynamodb.AttributeType.STRING,
                    },
                    sortKey: {
                        name: 'dueAt',
                        type: dynamodb.AttributeType.STRING,
                    },
                    projectionType: dynamodb.ProjectionType.ALL,
                },
            ],
        };

        // The versioning system's history and drafts, for every versioned item
        // (agents, instructions, memories). PK entityKey "<TYPE>#<id>"; SK
        // versionKey "V#<10-digit version>" for a frozen version, or
        // "DRAFT#<customerId>" for one person's draft. An item's published
        // copy stays in its own table. customerId is the owner (a version) or
        // the author (a draft); the KEYS_ONLY index lets the account purge
        // find every row.
        const entityVersionsTableProps: CreateTableProps = {
            tableName: 'EntityVersions',
            partitionKey: {
                name: 'entityKey',
                type: dynamodb.AttributeType.STRING,
            },
            sortKey: {
                name: 'versionKey',
                type: dynamodb.AttributeType.STRING,
            },
            globalSecondaryIndexes: [
                {
                    indexName: 'customerIdIndex',
                    partitionKey: {
                        name: 'customerId',
                        type: dynamodb.AttributeType.STRING,
                    },
                    sortKey: {
                        name: 'entityKey',
                        type: dynamodb.AttributeType.STRING,
                    },
                    projectionType: dynamodb.ProjectionType.KEYS_ONLY,
                },
            ],
        };

        // The agent editor's saved test runs, kept until deleted. PK=customerId,
        // SK runKey "<graphId>#<startedAt>#<runId>", so an agent's runs are one
        // key condition, newest first, and the account purge deletes the
        // partition. The run's response and activity log live in the
        // attachments bucket under customers/<id>/agent-runs/.
        const agentTestRunsTableProps: CreateTableProps = {
            tableName: 'AgentTestRuns',
            partitionKey: {
                name: 'customerId',
                type: dynamodb.AttributeType.STRING,
            },
            sortKey: {
                name: 'runKey',
                type: dynamodb.AttributeType.STRING,
            },
        };

        // Customer-owned projects grouping conversations in the history
        // sidebar. PK=customerId, SK=projectId. No GSI: every access path
        // (list, get, rename, delete) already carries the authenticated
        // customerId. Conversations reference a project via a plain projectId
        // attribute on their Conversation row.
        const customerProjectsTableProps: CreateTableProps = {
            tableName: 'CustomerProjects',
            partitionKey: {
                name: 'customerId',
                type: dynamodb.AttributeType.STRING,
            },
            sortKey: {
                name: 'projectId',
                type: dynamodb.AttributeType.STRING,
            },
        };

        // Pending customer-document purge jobs (PK jobKey = one job; the
        // worker discovers due jobs via the pending-purge-index GSI instead
        // of a table scan). This table — plus the retrieval-server IAM user
        // and purge policies in flyio-iam-stack.ts — codifies infrastructure
        // that is already live in AWS ahead of its feature branch landing:
        // without it, every CD run wedges trying to delete the in-use
        // PurgeJobs ARN export (CloudFormation refuses while the deployed
        // FlyioIamStack imports it; see failed run 38835870063). Reconcile
        // with the purge feature's branch when it merges.
        const purgeJobsTableProps: CreateTableProps = {
            tableName: 'PurgeJobs',
            partitionKey: {
                name: 'jobKey',
                type: dynamodb.AttributeType.STRING,
            },
            globalSecondaryIndexes: [
                {
                    indexName: 'pending-purge-index',
                    partitionKey: {
                        name: 'pendingShard',
                        type: dynamodb.AttributeType.STRING,
                    },
                    sortKey: {
                        name: 'dueAt',
                        type: dynamodb.AttributeType.STRING,
                    },
                    projectionType: dynamodb.ProjectionType.ALL,
                },
            ],
        };

        // Records saved but not (yet) in the customer's vector DB, one row per
        // record: PK=customerId, SK="<type>#<key>" (conversation#<assistant
        // messageId>, notes#<noteKey>, memory#<memoryId>). Search keyword-matches
        // these so nothing saved is unfindable while its embed is in flight or
        // after it failed. The row is deleted once the vectors are stored (the
        // encoding-server store step, or the proxy's own retry). Rows whose
        // embed is scheduled for a retry carry `retryShard` (constant "RETRY"),
        // so the sparse index holds exactly the due work, drained by dueAt.
        const vectorSyncPendingTableProps: CreateTableProps = {
            tableName: 'VectorSyncPending',
            partitionKey: {
                name: 'customerId',
                type: dynamodb.AttributeType.STRING,
            },
            sortKey: {
                name: 'itemKey',
                type: dynamodb.AttributeType.STRING,
            },
            globalSecondaryIndexes: [
                {
                    indexName: 'retry-due-index',
                    partitionKey: {
                        name: 'retryShard',
                        type: dynamodb.AttributeType.STRING,
                    },
                    sortKey: {
                        name: 'dueAt',
                        type: dynamodb.AttributeType.STRING,
                    },
                    projectionType: dynamodb.ProjectionType.ALL,
                },
            ],
        };

        // One row per admin mutation. PK=adminCustomerId, SK=sk
        // "<ts>#<requestId>" (ts is UTC ISO-8601), so one admin's changes in a
        // window are one key condition. targetIndex (PK targetId, SK ts)
        // answers who changed a key, customer or vendor. expiresAt (epoch
        // seconds) is the TTL. Request bodies are kept only as a hash with
        // secret fields removed.
        const adminAuditLogTableProps: CreateTableProps = {
            tableName: 'AdminAuditLog',
            partitionKey: {
                name: 'adminCustomerId',
                type: dynamodb.AttributeType.STRING,
            },
            sortKey: {
                name: 'sk',
                type: dynamodb.AttributeType.STRING,
            },
            globalSecondaryIndexes: [
                {
                    indexName: 'targetIndex',
                    partitionKey: {
                        name: 'targetId',
                        type: dynamodb.AttributeType.STRING,
                    },
                    sortKey: {
                        name: 'ts',
                        type: dynamodb.AttributeType.STRING,
                    },
                    projectionType: dynamodb.ProjectionType.ALL,
                },
            ],
        };

        const customerTable = createDefaultDynamoDbTable(this, createCustomerTableProps);
        const customerApiKeyTable = createDefaultDynamoDbTable(this, createCustomerApiKeyTableProps);
        // SystemVendorApiKeys, the one-key-per-vendor table SystemApiKeys
        // replaced, was deleted (UA-510). Its slot in the grant list stays, by
        // name, so no table after it moves between FlyioIamStack's policies.
        const systemVendorApiKeyGrantSlot = dynamodb.Table.fromTableName(
            this, 'SystemVendorApiKeysGrantSlot', 'SystemVendorApiKeys',
        );
        const aiModelCatalogTable = createDefaultDynamoDbTable(this, aiModelCatalogTableProps);
        const customerApiUsageTable = createDefaultDynamoDbTable(this, customerApiUsageTableProps);
        const conversationTable = createDefaultDynamoDbTable(this, conversationTableProps);
        const messageTable = createDefaultDynamoDbTable(this, messageTableProps);
        const customerPreferencesTable = createDefaultDynamoDbTable(this, customerPreferencesTableProps);
        const customerVectorDBConfigTable = createDefaultDynamoDbTable(this, customerVectorDBConfigTableProps);
        const customerEmbeddingModelsTable = createDefaultDynamoDbTable(this, customerEmbeddingModelsTableProps);
        const customerSupabaseConfigTable = createDefaultDynamoDbTable(this, customerSupabaseConfigTableProps);
        const instructionsTable = createDefaultDynamoDbTable(this, instructionsTableProps);
        const customerGraphNodesTable = createDefaultDynamoDbTable(this, customerGraphNodesTableProps);
        const customerGraphsTable = createDefaultDynamoDbTable(this, customerGraphsTableProps);
        const customerToolCredentialsTable = createDefaultDynamoDbTable(this, customerToolCredentialsTableProps);
        const customerToolsTable = createDefaultDynamoDbTable(this, customerToolsTableProps);
        const sharedInstructionsTable = createDefaultDynamoDbTable(this, sharedInstructionsTableProps);
        const sharedConversationsTable = createDefaultDynamoDbTable(this, sharedConversationsTableProps);
        const contentReportsTable = createDefaultDynamoDbTable(this, contentReportsTableProps);
        const customerBlocksTable = createDefaultDynamoDbTable(this, customerBlocksTableProps);
        const instructionUsageTable = createDefaultDynamoDbTable(this, instructionUsageTableProps);
        const instructionUsageSeenTable = createDefaultDynamoDbTable(this, instructionUsageSeenTableProps);
        const usernameLookupTable = createDefaultDynamoDbTable(this, usernameLookupTableProps);
        const customerNotesTable = createDefaultDynamoDbTable(this, customerNotesTableProps);
        const customerDeveloperApiKeyTable = createDefaultDynamoDbTable(this, customerDeveloperApiKeyTableProps);
        const requestAgentMapTable = createDefaultDynamoDbTable(this, requestAgentMapTableProps);
        const customerMemoryTable = createDefaultDynamoDbTable(this, customerMemoryTableProps);
        const customerProjectsTable = createDefaultDynamoDbTable(this, customerProjectsTableProps);
        const customerHelpersTable = createDefaultDynamoDbTable(this, customerHelpersTableProps);
        const agentProviderStatsTable = createDefaultDynamoDbTable(this, agentProviderStatsTableProps);
        const codingPreferencesTable = createDefaultDynamoDbTable(this, codingPreferencesTableProps);
        const localMcpServersTable = createDefaultDynamoDbTable(this, localMcpServersTableProps);
        const codingJobsTable = createDefaultDynamoDbTable(this, codingJobsTableProps);
        const codingJobEventsTable = createDefaultDynamoDbTable(this, codingJobEventsTableProps);
        const customerAgentUsageTable = createDefaultDynamoDbTable(this, customerAgentUsageTableProps);
        const entityVersionsTable = createDefaultDynamoDbTable(this, entityVersionsTableProps);
        const agentTestRunsTable = createDefaultDynamoDbTable(this, agentTestRunsTableProps);
        const purgeJobsTable = createDefaultDynamoDbTable(this, purgeJobsTableProps);
        const usageRateCardTable = createDefaultDynamoDbTable(this, usageRateCardTableProps);
        const vectorSyncPendingTable = createDefaultDynamoDbTable(this, vectorSyncPendingTableProps);
        const systemApiKeysTable = createDefaultDynamoDbTable(this, systemApiKeysTableProps);
        const systemApiKeyUsageTable = createDefaultDynamoDbTable(this, systemApiKeyUsageTableProps);
        const adminAuditLogTable = createDefaultDynamoDbTable(this, adminAuditLogTableProps);
        const contextSnapshotsTable = createDefaultDynamoDbTable(this, contextSnapshotsTableProps);
        const partsTable = createDefaultDynamoDbTable(this, partsTableProps);
        const partFollowersTable = createDefaultDynamoDbTable(this, partFollowersTableProps);
        const customerDevicesTable = createDefaultDynamoDbTable(this, customerDevicesTableProps);
        (adminAuditLogTable.node.defaultChild as dynamodb.CfnTable).timeToLiveSpecification = {
            attributeName: 'expiresAt',
            enabled: true,
        };
        // The proxy sets expiresAt on a finished deletion job only, and takes it off one that starts again.
        (purgeJobsTable.node.defaultChild as dynamodb.CfnTable).timeToLiveSpecification = {
            attributeName: 'expiresAt',
            enabled: true,
        };
        // The proxy sets each report's expiresAt (CONTENT_REPORT_RETENTION_DAYS after it was filed or resolved).
        (contentReportsTable.node.defaultChild as dynamodb.CfnTable).timeToLiveSpecification = {
            attributeName: 'expiresAt',
            enabled: true,
        };

        // Every table: 35 days of point-in-time recovery, the account's AWS managed DynamoDB
        // key (a customer managed key would need a KMS grant for every reader, the encoding
        // service's Lambdas among them), and no DeleteTable. CloudFormation applies a property
        // only when its template value changes, so a table recreated outside CloudFormation
        // keeps its own settings until then; each value is therefore spelled out in full.
        for (const construct of this.node.findAll()) {
            if (construct instanceof dynamodb.CfnTable) {
                construct.pointInTimeRecoverySpecification = {
                    pointInTimeRecoveryEnabled: true,
                    recoveryPeriodInDays: 35,
                };
                construct.sseSpecification = { sseEnabled: true, sseType: 'KMS' };
                construct.deletionProtectionEnabled = true;
                acknowledgeNag(construct, 'HIPAA.Security-DynamoDBInBackupPlan',
                    'Point-in-time recovery keeps 35 days of every table; an AWS Backup plan with a locked vault is tracked in UA-692');
            }
        }

        // Append new tables at the end: FlyioIamStack grants this list in
        // fixed-size groups, one managed policy per group, so appending never
        // moves a table between policies.
        this.dynamoDbTableList.push(
            customerTable, customerApiKeyTable, systemVendorApiKeyGrantSlot, aiModelCatalogTable, customerApiUsageTable,
            conversationTable, messageTable, customerPreferencesTable,
            customerVectorDBConfigTable, customerEmbeddingModelsTable, customerSupabaseConfigTable, instructionsTable,
            customerGraphNodesTable, customerGraphsTable,
            customerToolCredentialsTable, customerToolsTable, sharedInstructionsTable, sharedConversationsTable,
            instructionUsageTable, instructionUsageSeenTable,
            usernameLookupTable, customerNotesTable, customerDeveloperApiKeyTable,
            requestAgentMapTable, customerMemoryTable, customerProjectsTable,
            purgeJobsTable, usageRateCardTable, vectorSyncPendingTable, contentReportsTable, customerBlocksTable,
            customerHelpersTable, agentProviderStatsTable, customerAgentUsageTable,
            entityVersionsTable, agentTestRunsTable, codingPreferencesTable,
            codingJobsTable, codingJobEventsTable, localMcpServersTable,
            systemApiKeysTable, systemApiKeyUsageTable, adminAuditLogTable, contextSnapshotsTable,
            partsTable, partFollowersTable, customerDevicesTable
        );
    }
}
