package com.genflowly

import com.genflowly.models.EmbeddingVendor
import kotlinx.serialization.Serializable

object DynamoDBConstants {
    const val CUSTOMER_PROFILE_TABLE = "CustomerProfile"
    const val SUB_PARTITION_KEY = "sub"
    const val CLIENT_SORT_KEY = "client"

    // Per-customer usage/cost rollup. usageDate (the sort key) is a composite
    // "{YYYY-MM-DD}#{category}#{dim2}#{dim3}" string, not a bare date — see
    // repository/UsageRollupRepository.kt for the full key scheme.
    const val CUSTOMER_USAGE_TABLE = "CustomerAIUsage"
    const val USAGE_DATE_SORT_KEY = "usageDate"
    const val USAGE_CATEGORY_KEY = "category"
    const val USAGE_VENDOR_KEY = "vendor"
    const val USAGE_DIM3_KEY = "dim3" // model | opType | searchDepth, depending on category

    // Admin-configurable per-unit rates for categories with no real per-request
    // vendor price (Vector DB ops, Web Search credits) — priced at READ time.
    // PK=category, SK=rateKey.
    const val USAGE_RATE_CARD_TABLE = "UsageRateCard"
    const val USAGE_RATE_KEY = "rateKey"
    const val USAGE_USD_RATE_KEY = "usdRate"

    const val CUSTOMER_API_KEY_TABLE = "CustomerVendorApiKeys"
    const val CUSTOMER_ID_KEY = "customerId"
    const val AI_VENDOR_KEY = "aiVendor"
    // Where a key row was last set (UA-634): "website", or the name of the Mac whose push set it.
    // On CustomerVendorApiKeys, CustomerVectorDBConfig and CustomerToolCredentials rows.
    const val KEY_SET_ON = "setOn"
    /** On a vendor key of an account being deleted: it is there for the deletion alone, and for everything else there is none. */
    const val HELD_FOR_DELETION_KEY = "heldForDeletion"
    const val KEY_SET_ON_WEBSITE = "website"
    // When the row's key was saved, on the same three tables: written by StoredKeys alone, and read
    // through KeyPlace.savedAt.
    const val KEY_SAVED_AT = "updatedAt"

    // System-wide (not per-customer) AI vendor API keys, managed from the
    // admin panel. PK=aiVendor so retrieval is a single O(1) GetItem.

    // Platform API keys, any number per vendor. PK keyId; kindIndex: PK kind,
    // SK kindSort "<vendor>#<status>#<keyId>". The key is stored KMS-encrypted.
    const val SYSTEM_API_KEYS_TABLE = "SystemApiKeys"
    const val SYSTEM_API_KEYS_KIND_INDEX = "kindIndex"
    // Per platform key usage, kept with ADD. PK keyId, SK usageDate (starts
    // with the UTC day "YYYY-MM-DD").
    const val SYSTEM_API_KEY_USAGE_TABLE = "SystemApiKeyUsage"

    // One row per admin mutation. PK adminCustomerId, SK sk "<ts>#<requestId>";
    // targetIndex: PK targetId, SK ts. TTL attribute expiresAt (epoch seconds).
    const val ADMIN_AUDIT_LOG_TABLE = "AdminAuditLog"
    const val ADMIN_AUDIT_LOG_TARGET_INDEX = "targetIndex"

    // Per-model metadata (token limits) refreshed daily from the vendors'
    // model APIs using the system keys. PK=aiVendor, SK=model.
    const val AI_MODEL_CATALOG_TABLE = "AIModelCatalog"
    const val MODEL_SORT_KEY = "model"

    const val CUSTOMER_DEVELOPER_API_KEY_TABLE = "CustomerDeveloperApiKeys"
    const val DEVELOPER_API_KEY_HASH_KEY = "keyHash"
    const val DEVELOPER_API_KEY_CUSTOMER_GSI = "customerIdIndex"

    const val CONVERSATION_TABLE = "Conversation"
    const val CONVERSATION_ID_KEY = "conversationId"
    const val CONVERSATION_CUSTOMER_GSI_KEY = "customerIdIndexV2"
    const val CONVERSATION_CUSTOMER_UPDATED_GSI_KEY = "customerIdUpdatedAtIndex"

    const val MESSAGE_TABLE = "Message"
    const val MESSAGE_ID_SORT_KEY = "messageId"
    const val CONTEXT_SNAPSHOT_FLAG = "contextSnapshot"
    // Lists a conversation's messages by number, without their content. Built
    // after the deploy that adds it, so only MessageSequenceIndex queries it.
    const val MESSAGE_SEQUENCE_GSI_KEY = "conversationSequenceIndex"

    const val CUSTOMER_PREFERENCES_TABLE = "CustomerPreferences"
    
    const val CUSTOMER_VECTOR_DB_CONFIG_TABLE = "CustomerVectorDBConfig"
    const val VENDOR_KEY = "vendor"

    // Per-customer, per-embedding-vendor list of models the customer's key can
    // actually embed (discovered by probing). PK = customerId, SK = vendor.
    const val CUSTOMER_EMBEDDING_MODELS_TABLE = "CustomerEmbeddingModels"


    const val INSTRUCTION_TABLE = "Instructions"
    const val INSTRUCTION_ID_KEY = "instructionId"
    const val INSTRUCTION_CREATOR_KEY = "creator"
    const val INSTRUCTION_NAME_KEY = "name"
    const val INSTRUCTION_CONTENT_KEY = "instructions"
    const val INSTRUCTION_VERSION_KEY = "version"
    const val INSTRUCTION_ICON_KEY = "icon"
    const val INSTRUCTION_COLOR_KEY = "color"
    const val INSTRUCTION_TAGS_KEY = "tags"
    const val INSTRUCTION_CATEGORY_KEY = "category"
    const val INSTRUCTION_CREATOR_GSI_KEY = "creatorIndexV2"
    // An instruction version's blocks and frozen part texts (JSON), kept only
    // when it has more than one text block; readers use INSTRUCTION_CONTENT_KEY.
    const val INSTRUCTION_BLOCKS_KEY = "blocks"
    const val INSTRUCTION_FROZEN_KEY = "frozen"

    // Parts: named, versioned pieces of prompt text placed in instructions.
    // Immutable (partId, version) rows, as Instructions.
    const val PART_TABLE = "Parts"
    const val PART_ID_KEY = "partId"
    const val PART_CREATOR_KEY = "creator"
    const val PART_NAME_KEY = "name"
    const val PART_TEXT_KEY = "text"
    const val PART_VERSION_KEY = "version"
    const val PART_CREATOR_GSI = "creatorIndex"

    // Which instructions place which part: PK partId, SK instructionId; the
    // instruction side through instructionIdIndex. [PART_FOLLOWER_MODE_KEY] is
    // "latest" or "pinned"; [PART_FOLLOWER_PENDING_RENDER_KEY] is the part
    // version a re-render of the instruction still waits for.
    const val PART_FOLLOWERS_TABLE = "PartFollowers"
    const val PART_FOLLOWER_INSTRUCTION_ID_KEY = "instructionId"
    const val PART_FOLLOWER_MODE_KEY = "mode"
    const val PART_FOLLOWER_PINNED_VERSION_KEY = "pinnedVersion"
    const val PART_FOLLOWER_PENDING_RENDER_KEY = "pendingRender"
    // Who committed the part version a re-render waits for, and the code a
    // re-render was refused with (the content filter's), kept until one lands.
    const val PART_FOLLOWER_PENDING_BY_KEY = "pendingBy"
    const val PART_FOLLOWER_FAILED_CODE_KEY = "failedCode"
    // A mark the sweep may finish: pendingFlag "1" (sparse) and when it was
    // marked or last claimed, the keys of pendingIndex. A refused re-render
    // drops out of it until the part's next commit marks it again.
    const val PART_FOLLOWER_PENDING_FLAG_KEY = "pendingFlag"
    const val PART_FOLLOWER_PENDING_AT_KEY = "pendingAt"
    const val PART_FOLLOWERS_PENDING_GSI = "pendingIndex"
    const val PART_FOLLOWERS_INSTRUCTION_GSI = "instructionIdIndex"

    const val CUSTOMER_GRAPH_NODES_TABLE = "CustomerGraphNodes"
    const val NODE_ID_KEY = "nodeId"
    const val NODE_TYPE_KEY = "nodeType"
    const val NODE_NAME_KEY = "name"
    const val NODE_CONFIG_KEY = "config"
    const val CUSTOMER_GRAPH_NODES_GSI_KEY = "customerIdIndex"

    const val CUSTOMER_GRAPHS_TABLE = "CustomerGraphs"
    const val GRAPH_ID_KEY = "graphId"
    const val GRAPH_NAME_KEY = "name"
    const val GRAPH_IS_DEFAULT_KEY = "isDefault"
    const val GRAPH_NODE_IDS_KEY = "nodeIds"
    const val GRAPH_EDGES_KEY = "edges"
    const val GRAPH_ENTRY_POINT_KEY = "entryPoint"
    const val GRAPH_MAX_ITERATIONS_KEY = "maxIterations"
    // Editor canvas layout: JSON {"positions":{"<nodeId>":{"x":n,"y":n}}}. Purely
    // presentational — never read by the graph runtime.
    const val GRAPH_LAYOUT_KEY = "layout"
    // The agent's name for the person's message ({original_query}); absent reads
    // "Prompt". Presentational: templates and the runtime keep the key.
    const val GRAPH_INPUT_NAME_KEY = "inputName"
    // AgentCategory name (CONVERSATION|CODE|MEMORY|TITLE_CREATOR|INSTRUCTIONS); may be
    // absent on graphs created before categories — responses then derive it from
    // the request-agent map, else default CONVERSATION. An agent with a Coding
    // agent step reads CODE whatever is stored.
    const val GRAPH_CATEGORY_KEY = "category"
    // One customer's use of one agent (theirs or a System one): PK customerId,
    // SK graphId. Chat turns that ran it (atomic ADD) and when the last one did
    // (UTC ISO-8601). Per customer, so a System agent's count is never shared.
    const val CUSTOMER_AGENT_USAGE_TABLE = "CustomerAgentUsage"
    const val GRAPH_USAGE_COUNT_KEY = "usageCount"
    const val GRAPH_LAST_USED_AT_KEY = "lastUsedAt"
    // The bundled template file (config/agent-templates) a System agent was
    // imported from; absent on every other graph, forks included.
    const val GRAPH_TEMPLATE_KEY = "template"
    const val CUSTOMER_GRAPHS_GSI_KEY = "customerIdIndex"

    // Owner (customerId attribute) of the admin-published default graph that
    // every customer without an own default graph falls back to: one graph,
    // edited in place via the admin panel; customer edits fork it into a
    // customer-owned copy.
    const val SYSTEM_GRAPH_OWNER = "System"

    // Shared versioning keys used by both CustomerGraphNodes and CustomerGraphs.
    // version=0 is always the current/live record; version=1,2,... are immutable history.
    const val VERSION_KEY = "version"
    const val LATEST_VERSION_KEY = "latestVersion"
    const val DELETED_AT_KEY = "deletedAt"
    const val ARCHIVED_AT_KEY = "archivedAt"
    const val PINNED_AT_KEY = "pinnedAt"
    // Distinct AI vendors that have answered in this conversation, denormalized
    // onto the Conversation row (String Set, ADDed on message write) so list
    // endpoints never have to read the Message table to render vendor badges.
    // Absent on rows created before denormalization — list reads lazily
    // backfill it from the messages.
    const val VENDORS_KEY = "vendors"
    // When the conversation's latest AI reply was saved, and when its owner last
    // read it (opened it, or sent in it). A reply after the read is unread: the
    // history list shows a dot. Absent on rows from before; no read means read.
    const val LAST_REPLY_AT_KEY = "lastReplyAt"
    const val LAST_READ_AT_KEY = "lastReadAt"
    // Sparse GSI (customerId, pinnedAt): contains exactly the pinned rows —
    // pinnedAt only exists while pinned — pre-sorted most-recently-pinned-first.
    const val CONVERSATION_PINNED_GSI_KEY = "pinnedIndex"
    // Sparse GSI (projectId, updatedAt), KEYS_ONLY: only project-assigned rows.
    const val CONVERSATION_PROJECT_GSI_KEY = "projectIndex"
    // The space a Conversation or CustomerProjects row is in ("build"); written
    // only on build rows, so absent means chat.
    const val SPACE_KEY = "space"
    // Equal to customerId, written only on build Conversation rows: the
    // partition key of the sparse buildUpdatedAtIndex (buildCustomerId,
    // updatedAt), which lists the Build page newest activity first.
    const val BUILD_CUSTOMER_ID_KEY = "buildCustomerId"
    const val CONVERSATION_BUILD_UPDATED_GSI_KEY = "buildUpdatedAtIndex"
    // The Mac app's offline-first Build sync (BuildSyncService). syncSeq is a
    // per-customer sequence number, written on every build-space write of a
    // Conversation, Message, CustomerProjects or CustomerGraphs row, and the
    // sort key of Conversation's sparse syncIndex (buildCustomerId, syncSeq):
    // the pull pages the build space in one total order. The counter is the
    // BUILD_SYNC_SEQ_KEY number attribute on the customer's CustomerPreferences
    // item, advanced in the same transaction as the row it numbers.
    const val SYNC_SEQ_KEY = "syncSeq"
    const val CONVERSATION_SYNC_GSI_KEY = "syncIndex"
    const val BUILD_SYNC_SEQ_KEY = "buildSyncSeq"
    // Beside the counter and advanced with it: the numbers of the conversations and agents
    // numbered last, which the indexes they are listed from may not show yet.
    const val BUILD_SYNC_RECENT_KEY = "buildSyncRecent"
    // Beside it too: the highest number taken in each second of the last half minute, and the
    // highest one before them, by epoch second.
    const val BUILD_SYNC_TIMES_KEY = "buildSyncTimes"
    // "usageSeq#<deviceId>" on the customer's CustomerPreferences item: the last usage row of
    // that Mac added to CustomerAIUsage, advanced in the transaction that adds the row.
    const val USAGE_SYNC_SEQ_PREFIX = "usageSeq#"
    // When a build row's synced fields (title, project, read mark; a project's
    // name) and its pin were last set, by a sync push or on the server: the
    // clocks last-writer-wins compares, apart from updatedAt, which every
    // message bumps.
    const val SYNC_UPDATED_AT_KEY = "syncUpdatedAt"
    const val PIN_UPDATED_AT_KEY = "pinUpdatedAt"
    // The agent a build conversation runs: a graph id, or a "bundled:" id of
    // an agent the Mac app ships.
    const val CONVERSATION_AGENT_ID_KEY = "agentId"
    // The Mac app's own id of a graph it created offline, kept on the live
    // graph row so a push that names it again finds the same agent.
    const val GRAPH_SYNC_CLIENT_ID_KEY = "syncClientId"
    // The same for a part or an instruction the Mac made, kept on its v1 row.
    const val ITEM_SYNC_CLIENT_ID_KEY = "syncClientId"
    // Conversation this one was forked from (POST /conversation/fork). Never
    // removed or updated after creation; the sidebar uses it to draw the fork
    // tree. A dangling value (parent archived/deleted) renders the fork flat.
    const val PARENT_CONVERSATION_ID_KEY = "parentConversationId"
    // Points at the durable agent run currently generating this conversation's
    // reply (DURABLE_AGENTS_DBOS_PLAN §5.8) — set while a /runs stream is live so
    // a page reload can rediscover and reattach; cleared when the run ends.
    const val PENDING_RUN_ID_KEY = "pendingRunId"
    // Set of the durable runs currently generating this conversation's reply — one
    // per vendor, since a multi-vendor turn fans out to N concurrent /runs. A
    // String Set so parallel vendor requests ADD/DELETE their own entry atomically
    // (the single PENDING_RUN_ID_KEY above only kept the last writer). Each element
    // encodes responseMessageId, runId, vendor, model. Cleared per-run as each ends.
    const val PENDING_RUNS_KEY = "pendingRuns"
    // The conversation's newest messages (String Set of RecentMessage.encode()),
    // added by whoever saves one: the message index lists a message a moment
    // after it is saved, and the next opening must have it already.
    const val RECENT_MESSAGES_KEY = "recentMessages"

    // Tool credentials — per-customer, per-toolType
    const val CUSTOMER_TOOL_CREDENTIALS_TABLE = "CustomerToolCredentials"
    const val TOOL_TYPE_KEY = "toolType"
    const val TOOL_AUTH_TYPE_KEY = "authType"
    const val TOOL_CREDENTIALS_KEY = "credentials"
    // Plain-JSON NON-SECRET per-tool config (e.g. WEB_SEARCH's
    // max_searches_per_turn). Never encrypted; may exist without credentials.
    // Read by the retrieval-server's ToolCredentialResolver in the same
    // GetItem as the credentials.
    const val TOOL_SETTINGS_KEY = "settings"
    // Where the row's credentials may be sent: JSON {"key", "addresses"}, `key` the SHA-256 (hex) of
    // the stored credentials it was written for. The engine reads it (graph/tool_credentials.py);
    // no list, or one for other credentials, means the key hasn't one yet (ConnectorKeyAddresses).
    const val TOOL_KEY_ADDRESSES_KEY = "keyAddresses"
    // The item KeyAddressMigration writes once every connector key has its list. In the keys' own
    // table, so that the engine can read it wherever it can read a key.
    const val KEY_ADDRESS_MIGRATION_ITEM_ID = "SYSTEM#MIGRATION#KEY_ADDRESSES"
    const val KEY_ADDRESS_MIGRATION_SORT_KEY = "DONE"
    // The web search key and its settings: onboarding and Settings > Tools save
    // them under this toolType, and the retrieval-server's web_search tool reads it.
    const val WEB_SEARCH_TOOL_TYPE = "WEB_SEARCH"
    // The toolTypes the platform's own tools keep their key or settings under.
    // A connector that names one shares it, and removing the connector never
    // removes it.
    val BUILT_IN_TOOL_TYPES = setOf(WEB_SEARCH_TOOL_TYPE)

    // Per-customer declarative HTTP tools. PK=customerId, SK=name (the
    // model-facing tool name), so per-customer name uniqueness is a schema
    // property. The row never contains a secret: credentialRef points at a
    // CustomerToolCredentials sort key, and the values stay encrypted there.
    const val CUSTOMER_TOOLS_TABLE = "CustomerTools"
    const val TOOL_NAME_KEY = "name"
    const val TOOL_DESCRIPTION_KEY = "description"
    const val TOOL_PARAMETERS_KEY = "parameters"
    const val TOOL_PROVIDER_KEY = "provider"
    const val TOOL_REQUEST_KEY = "request"
    const val TOOL_CREDENTIAL_REF_KEY = "credentialRef"
    const val TOOL_RESPONSE_TRANSFORM_KEY = "responseTransform"
    const val TOOL_STATUS_KEY = "status"
    const val TOOL_ORIGIN_KEY = "origin"
    const val TOOL_ORIGIN_REF_KEY = "originRef"
    const val TOOL_DISCOVERED_TOOLS_KEY = "discoveredTools"
    const val TOOL_LAST_DRY_RUN_AT_KEY = "lastDryRunAt"
    // What the last successful dry run tested (CustomerTool.definitionFingerprint).
    const val TOOL_DRY_RUN_FINGERPRINT_KEY = "dryRunFingerprint"
    const val TOOL_LABEL_KEY = "label"

    const val SHARED_INSTRUCTIONS_TABLE = "SharedInstructions"
    const val SHARED_WITH_CUSTOMER_ID_KEY = "sharedWithCustomerId"
    const val SHARED_BY_CUSTOMER_ID_KEY = "sharedByCustomerId"
    const val ENTITY_ROLE_KEY = "role"

    const val SHARED_CONVERSATIONS_TABLE = "SharedConversations"
    const val SHARED_CONVERSATIONS_GSI_KEY = "conversationIdIndex"

    // GSI on Conversation table keyed by conversationId only, enabling lookup
    // of a conversation without knowing its owner (needed for shared conversations).
    const val CONVERSATION_ID_GSI_KEY = "conversationIdIndex"

    // Instruction usage tracking
    const val INSTRUCTION_USAGE_TABLE = "InstructionUsage"
    const val INSTRUCTION_USAGE_COUNT_KEY = "usageCount"
    const val INSTRUCTION_LAST_USED_KEY = "lastUsedAt"

    // Deduplication set — ensures each (conversationId, instructionId) pair is
    // counted at most once per customer.
    const val INSTRUCTION_USAGE_SEEN_TABLE = "InstructionUsageSeen"
    const val INSTRUCTION_USAGE_SEEN_SORT_KEY = "convInstKey" // "<conversationId>#<instructionId>"
    // When the pair was first seen; rows written before 2026-11-06 have none.
    const val INSTRUCTION_USAGE_SEEN_AT_KEY = "seenAt"

    const val CUSTOMER_NOTES_TABLE = "CustomerNotes"
    const val NOTE_KEY = "noteKey"

    // Long-term memories learned about a customer from conversations and notes.
    // PK=customerId, SK=memoryId. Memory items use the "MEM#" sort-key prefix;
    // "META#CONV#<conversationId>" items carry per-conversation extraction
    // bookkeeping (debounce state) and never appear in listings.
    const val CUSTOMER_MEMORY_TABLE = "CustomerMemory"
    const val MEMORY_ID_KEY = "memoryId"
    const val MEMORY_ITEM_PREFIX = "MEM#"
    // A memory's immutable change log, "MEMCHG#<uuid>#<createdAt>#<suffix>",
    // and usage log, "MEMUSE#<uuid>#<turnStartedAt>#<messageId>" (written by
    // the retrieval server, which shares this key format). Neither prefix
    // matches "MEM#", so memory listings never see them.
    const val MEMORY_CHANGE_PREFIX = "MEMCHG#"
    const val MEMORY_USAGE_PREFIX = "MEMUSE#"
    /** One row per extraction run: what the memory agent read, decided and cost. */
    const val MEMORY_RUN_PREFIX = "MEMRUN#"
    // The memory sync's operation log, "MEMOP#<13-digit ms>#<uuid>": every change to a memory,
    // the cloud's or one a Mac pushed, numbered on the account's sync sequence (SYNC_SEQ_KEY) when
    // it changed the server's copy. A Mac's row doubles as the proof its operation was applied.
    const val MEMORY_OP_PREFIX = "MEMOP#"
    // hitCount always equals the memory's number of usage rows: each row is
    // written and deleted in one transaction with its hit. lastUsedAt is the
    // newest row's usedAt.
    const val MEMORY_HIT_COUNT_KEY = "hitCount"
    const val MEMORY_LAST_USED_AT_KEY = "lastUsedAt"
    const val MEMORY_USED_AT_KEY = "usedAt"
    // Placement key for Profile in a memory's placements map; every other key
    // is a project id.
    const val MEMORY_PROFILE_PLACEMENT = "PROFILE"
    const val MEMORY_CONV_META_PREFIX = "META#CONV#"
    // Durable extraction work queue: one row per conversation awaiting an
    // extraction run/retry, drained by the reconciler via the sparse GSI
    // (only pending rows carry the constant pendingShard attribute).
    const val MEMORY_PENDING_PREFIX = "META#PENDING#"
    const val MEMORY_PENDING_SHARD_KEY = "pendingShard"
    const val MEMORY_PENDING_SHARD_VALUE = "PENDING"
    const val MEMORY_PENDING_DUE_AT_KEY = "dueAt"
    const val MEMORY_PENDING_INDEX = "pending-extraction-index"

    // Records saved but not (yet) in the customer's vector DB. PK=customerId,
    // SK="<type>#<key>". Rows scheduled for an embed retry carry the constant
    // retryShard, so the sparse retry-due-index holds exactly the due work.
    const val VECTOR_SYNC_PENDING_TABLE = "VectorSyncPending"
    const val VECTOR_SYNC_ITEM_KEY = "itemKey"
    const val VECTOR_SYNC_RETRY_SHARD_KEY = "retryShard"
    const val VECTOR_SYNC_RETRY_SHARD_VALUE = "RETRY"
    const val VECTOR_SYNC_DUE_AT_KEY = "dueAt"
    const val VECTOR_SYNC_RETRY_INDEX = "retry-due-index"

    // Deletions in progress, one row per account, conversation or note (PK
    // jobKey: "ACCOUNT#<customerId>", "CONVERSATION#<customerId>#<id>",
    // "NOTE#<customerId>#<noteKey>"). Pending jobs carry the constant
    // pendingShard, so the sparse pending-purge-index holds exactly the jobs
    // still to run.
    const val PURGE_JOBS_TABLE = "PurgeJobs"
    const val PURGE_JOBS_PENDING_INDEX = "pending-purge-index"
    // Customer-owned projects grouping conversations in the history sidebar.
    // PK=customerId, SK=projectId. Conversations reference a project via a
    // plain projectId attribute on their Conversation row (REMOVEd on project
    // delete — deleting a project never deletes its conversations).
    const val CUSTOMER_PROJECTS_TABLE = "CustomerProjects"
    const val PROJECT_ID_KEY = "projectId"
    const val PROJECT_NAME_KEY = "name"

    // Username reservation/lookup — PK=username; recordTypeIndex GSI supports
    // prefix search across USER records.
    const val USERNAME_LOOKUP_TABLE = "UsernameLookup"
    const val USERNAME_KEY = "username"
    const val USERNAME_RECORD_TYPE_KEY = "recordType"
    const val USERNAME_RECORD_TYPE_GSI = "recordTypeIndex"

    // Reports of shared content: PK=entityId, SK=reporterCustomerId. The index
    // lists one status newest first.
    const val CONTENT_REPORTS_TABLE = "ContentReports"
    const val CONTENT_REPORTS_STATUS_GSI = "statusCreatedIndex"
    const val ENTITY_ID_KEY = "entityId"
    const val REPORTER_CUSTOMER_ID_KEY = "reporterCustomerId"
    const val REPORT_STATUS_KEY = "status"
    const val CREATED_AT_KEY = "createdAt"

    // Who blocked whom: PK=blockerCustomerId, SK=blockedCustomerId. The
    // keys-only index answers "who blocked me".
    const val CUSTOMER_BLOCKS_TABLE = "CustomerBlocks"
    const val CUSTOMER_BLOCKS_BLOCKED_GSI = "blockedCustomerIdIndex"
    const val BLOCKER_CUSTOMER_ID_KEY = "blockerCustomerId"
    const val BLOCKED_CUSTOMER_ID_KEY = "blockedCustomerId"

    // GSI on CustomerProfile keyed by customerId (profiles are stored under sub+client).
    const val CUSTOMER_PROFILE_CUSTOMER_ID_GSI = "customerIdIndex"
    // Sparse GSI on CustomerProfile keyed by emailLower (email trimmed and
    // lowercased, written only when non-blank); projects customerId, username,
    // client and createdAt (plus the table keys sub and client).
    const val CUSTOMER_PROFILE_EMAIL_GSI = "emailIndex"
    const val CUSTOMER_PROFILE_EMAIL_LOWER_KEY = "emailLower"

    // GSI on SharedInstructions keyed by instructionId (who is an entity shared with).
    const val SHARED_INSTRUCTIONS_GSI_KEY = "instructionIdIndex"

    // The versioning system's history and drafts for every versioned item
    // (agents, instructions, memories). PK entityKey "<TYPE>#<id>"; SK
    // versionKey "V#<10-digit version>" (a frozen version) or
    // "DRAFT#<customerId>" (one person's draft). customerId is the owner of a
    // version or the author of a draft, indexed KEYS_ONLY for the account purge.
    const val ENTITY_VERSIONS_TABLE = "EntityVersions"
    // The agent editor's saved test runs: PK customerId, SK runKey
    // "<graphId>#<startedAt>#<runId>"; each run's record is in the
    // attachments bucket under customers/<id>/agent-runs/.
    const val AGENT_TEST_RUNS_TABLE = "AgentTestRuns"
    const val RUN_KEY = "runKey"
    const val ENTITY_KEY = "entityKey"
    const val ENTITY_VERSION_KEY = "versionKey"
    const val ENTITY_VERSIONS_GSI = "customerIdIndex"

    // How each vendor + model's claims fared in an agent's comparison runs:
    // PK (agentKey) the customerId, so the account purge finds every row, SK
    // (recordKey) "graphId#recordedAt#runId#vendor#model".
    const val AGENT_PROVIDER_STATS_TABLE = "AgentProviderStats"
    const val PROVIDER_STATS_AGENT_KEY = "agentKey"
    const val PROVIDER_STATS_RECORD_KEY = "recordKey"

    // Context snapshots of conversation branches: PK conversationId, SK
    // itemKey "SNAP#<replyId>" (the snapshot folding the branch up to that
    // reply) or "PENDING#<replyId>" (a fold queued for a run or retry; only
    // these carry pendingShard, so the sparse index is the work queue).
    const val CONTEXT_SNAPSHOTS_TABLE = "ContextSnapshots"
    const val CONTEXT_SNAPSHOT_ITEM_KEY = "itemKey"
    const val CONTEXT_SNAPSHOT_PREFIX = "SNAP#"
    const val CONTEXT_SNAPSHOT_PENDING_PREFIX = "PENDING#"
    const val CONTEXT_SNAPSHOT_PENDING_INDEX = "pending-snapshot-index"

    // The helper library (spawn_agent subagent profiles). PK customerId
    // ("System" for the built-ins every account sees), SK helperId.
    const val CUSTOMER_HELPERS_TABLE = "CustomerHelpers"
    const val HELPER_ID_KEY = "helperId"

    // What a coding agent may do, per chat, project or agent. PK customerId,
    // SK scope: "chat#<conversationId>", "project#<projectId>" or "agent#<graphId>".
    const val CODING_PREFERENCES_TABLE = "CodingPreferences"
    const val CODING_JOBS_TABLE = "CodingJobs"
    const val CODING_JOBS_RUN_INDEX = "runIdIndex"
    const val CODING_JOBS_CONVERSATION_INDEX = "conversationIdIndex"
    const val CODING_JOB_EVENTS_TABLE = "CodingJobEvents"
    const val CODING_JOB_ID_KEY = "jobId"
    const val CODING_ITEM_KEY = "itemKey"
    const val CODING_PREFERENCE_SCOPE_KEY = "scope"

    // The MCP servers that run on the person's Mac. PK customerId, SK serverId.
    // Secret names only: their values stay in the Mac's Keychain.
    const val LOCAL_MCP_SERVERS_TABLE = "CustomerLocalMcpServers"
    const val LOCAL_MCP_SERVER_ID_KEY = "serverId"

    // The Macs signed in to an account (UA-633). PK customerId, SK deviceId (the Mac app's
    // runner id): the Mac's name, its P-256 public key, when it registered and was last seen,
    // and when it was revoked. The keys delivered to a Mac are audit rows in the same partition,
    // SK "AUDIT#<deviceId>#<time>#<rand>". The account purge deletes the partition.
    const val CUSTOMER_DEVICES_TABLE = "CustomerDevices"
    const val DEVICE_ID_KEY = "deviceId"
    const val DEVICE_AUDIT_PREFIX = "AUDIT#"

    // Request-type → agent-graph mapping. PK=scope ("SYSTEM" for global
    // defaults, a customerId for future per-customer overrides), SK=requestType.
    const val REQUEST_AGENT_MAP_TABLE = "RequestAgentMap"
    const val REQUEST_AGENT_SCOPE_KEY = "scope"
    const val REQUEST_AGENT_REQUEST_TYPE_KEY = "requestType"
    const val REQUEST_AGENT_MAP_KEY = "mapKey"
    const val REQUEST_AGENT_GRAPH_ID_KEY = "graphId"
    const val REQUEST_AGENT_ENABLED_KEY = "enabled"
    const val REQUEST_AGENT_UPDATED_BY_KEY = "updatedBy"
}

// Custom response headers forming part of the API contract. Every header
// added here must also be exposed via exposeHeader() in the CORS config
// (Application.kt), or browser clients cannot read it.
object ResponseHeaders {
    const val CONVERSATION_ID = "X-Conversation-Id"
    const val MESSAGE_ID = "X-Message-Id"
    const val RESPONSE_MESSAGE_ID = "X-Response-Message-Id"
    const val AI_VENDOR = "X-Ai-Vendor"
    const val INSTRUCTION_ID = "X-Instruction-Id"
    const val INSTRUCTION_VERSION = "X-Instruction-Version"

    // Nginx/proxy hint disabling response buffering for streamed responses.
    // Not part of the client-facing contract, so not CORS-exposed.
    const val ACCEL_BUFFERING = "X-Accel-Buffering"
}

// Scope value in RequestAgentMap for the global default mappings. The agents
// and instructions those mappings reference are ordinary customer-owned
// resources (owned by the mapping admin's account).
const val SYSTEM_SCOPE = "SYSTEM"

// Platform-standard embedding model, sent explicitly on every encoding-server
// call. Collection creation and encoding must agree on this: the model
// fixes the vector dimension baked into the Milvus collection schema, and
// retrieval resolves the query encoder from the collection's stored metadata.
object EmbeddingConstants {
    const val MODEL_TYPE = "voyage"
    const val MODEL_NAME = "voyage-4-large"
    /** What an OpenAI embedding key embeds with until the account chooses a model (AppConfig.embeddingDefaultModels overrides). */
    const val OPENAI_MODEL_NAME = "text-embedding-3-small"

    /** The embedding vendor a model name belongs to by its naming convention, or null for a name neither owns. */
    fun vendorFor(modelName: String): EmbeddingVendor? = when {
        modelName.startsWith("voyage") -> EmbeddingVendor.VOYAGE
        modelName.startsWith("text-embedding") -> EmbeddingVendor.OPENAI
        else -> null
    }

    fun defaultModelFor(vendor: EmbeddingVendor): String = when (vendor) {
        EmbeddingVendor.OPENAI -> OPENAI_MODEL_NAME
        else -> MODEL_NAME
    }

    /**
     * Provider ("model_type") for an embedding model name. The customer
     * preference stores only the model name (AIConfigPreferences.embeddingModel),
     * so callers derive the provider from the vendor's naming convention —
     * voyage-* is Voyage, text-embedding-* is OpenAI.
     */
    fun modelTypeFor(modelName: String?): String = when {
        modelName == null -> MODEL_TYPE
        modelName.startsWith("voyage") -> "voyage"
        modelName.startsWith("text-embedding") -> "openai"
        else -> MODEL_TYPE
    }

    /** The models whose vectors can be compared with each other: FAMILIES of encoding_library/adapters/dynamo_registry.py. */
    private val VOYAGE_4 = setOf("voyage-4-large", "voyage-4", "voyage-4-lite", "voyage-4-nano")

    /** The name of a model's vector space: its family's, else its own. */
    fun familyOf(modelType: String, modelName: String): String = if (modelName in VOYAGE_4) "voyage-4" else "$modelType/$modelName"
}

// Node type of a locally-executed single-LLM-call graph node whose config
// references the instruction (system prompt) to use.
const val GENERATION_NODE_TYPE = "GENERATION"
const val TOOL_EXECUTOR_NODE_TYPE = "TOOL_EXECUTOR"
const val PARALLEL_NODE_TYPE = "PARALLEL"
const val FOR_EACH_NODE_TYPE = "FOR_EACH"
const val LOOP_NODE_TYPE = "LOOP"
const val ROUTE_NODE_TYPE = "ROUTE"
const val APPROVAL_NODE_TYPE = "APPROVAL"
@Serializable
data class PersonaCategory(
    val categoryName: String,
    val baseIcon: String,
    val baseColor: String
)

val PERSONA_CATEGORIES = listOf(
    PersonaCategory("Writing/editing", "🖊️", "#4F46E5"), // Indigo
    PersonaCategory("Research", "🔍", "#059669"), // Emerald
    PersonaCategory("Coding", "💻", "#2563EB"), // Blue
    PersonaCategory("Planning", "📅", "#D97706"), // Amber
    PersonaCategory("Analysis", "📊", "#7C3AED"), // Violet
    PersonaCategory("Teaching", "📚", "#0891B2"), // Cyan
    PersonaCategory("Creative ideation", "✨", "#DB2777"), // Pink
    PersonaCategory("Security/compliance", "🛡️", "#DC2626"), // Red
    PersonaCategory("Customer support", "🎧", "#65A30D"), // Lime
    PersonaCategory("Data work", "🗄️", "#475569")  // Slate
)