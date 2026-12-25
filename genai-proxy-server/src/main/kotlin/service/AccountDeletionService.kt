package com.genflowly.service

import com.genflowly.models.InstructionBlocksJson
import com.genflowly.models.PartBlock
import com.genflowly.models.VersionedType
import com.genflowly.DynamoDBConstants
import com.genflowly.config.AppConfig
import com.genflowly.di.AppScope
import com.genflowly.messages.AccountMessage
import com.genflowly.messages.HasServerMessage
import com.genflowly.messages.ServerMessage
import com.genflowly.observability.Metrics
import com.genflowly.providers.Auth0ManagementClient
import com.genflowly.providers.CodingJobsClient
import com.genflowly.providers.CustomerDocumentsPurger
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.providers.S3Provider
import com.genflowly.repository.PurgeRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.PurgeJob
import com.genflowly.repository.PurgeJobRepository
import com.genflowly.repository.PurgeJobType
import java.time.Duration
import java.time.Instant
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import org.slf4j.LoggerFactory
import software.amazon.awssdk.services.s3.model.S3Exception

/** The account can't be deleted this way (e.g. an admin-panel account). */
class AccountDeletionRefusedException(
    override val serverMessage: ServerMessage,
    override val params: Map<String, String> = emptyMap(),
) : Exception(serverMessage.text(params)), HasServerMessage

/**
 * Self-service account deletion.
 *
 * [requestDeletion] records a job in PurgeJobs, then cuts the login off from
 * the account before it returns: developer API keys, the profile row and the
 * username go first, so no request can reach the account again and the next
 * sign-in creates a new, empty account. [run] deletes everything else in
 * stages, each idempotent, recording the last stage that completed;
 * [PurgeJobWorker] re-runs any job that a restart or a failure interrupted,
 * with backoff.
 *
 * Everything that needs no vector DB goes first: the content (so the
 * encoding pipeline, which reloads text from the source rows, can't store
 * new vectors after the purge), the files and their versions, the Auth0
 * login, and every credential but the vector DB's. Then the vectors, and
 * last the credentials that reach them (the customer's vector DB row, and
 * the platform cluster assignment of a PAYGO customer, whose cluster gets
 * the customer back). A vector DB that can't be reached leaves only those
 * and the job open, retrying; [VectorPurgeEscalation] flags it for support
 * after a while. A reply still generating when deletion starts can write
 * after the content stage, so content, credentials and files are swept once
 * more [FINAL_SWEEP_DELAY] after the request.
 *
 * Everything the account owns is deleted, shared conversations included:
 * their links stop working and recipients lose access. Reports filed about
 * what it owned lose their excerpt and title, and reports it filed lose what
 * it wrote in them and its username; who reported what, and why, stays for
 * the moderation record. Messages the customer wrote in other
 * people's conversations stay with those conversations.
 * Coding jobs go with the chat they ran in, whoever ran them, and with the
 * account that ran them: its Macs' jobs in other people's chats go too, as
 * do its Mac app runners.
 */
class AccountDeletionService(
    private val purgeJobs: PurgeJobRepository,
    private val runner: PurgeJobRunner,
    private val purge: PurgeRepository,
    private val customerProfileRepository: CustomerProfileRepository,
    private val s3Provider: S3Provider,
    private val documentsPurger: CustomerDocumentsPurger,
    private val retrievalServerClient: RetrievalServerClient,
    private val auth0: Auth0ManagementClient,
    private val appScope: AppScope,
    /** The versioning system's history and drafts, deleted with the content. */
    private val entityVersions: com.genflowly.repository.EntityVersionRepository? = null,
    /** The coding jobs' audit records (CodingJobs and their events), deleted with the content. */
    private val codingAudit: com.genflowly.repository.CodingAuditRepository? = null,
    /** The retrieval server's coding jobs (prompt and result, diff included) and Mac app runners, deleted with the content. */
    private val codingJobs: CodingJobsClient? = null,
    /** Resolved logins, forgotten once the profile row is gone so the account stops resolving here at once. */
    private val authCache: AuthCache? = null,
    /** The platform vector DB cluster assignment, given back once the customer's vectors are gone. */
    private val vectorDbAssignments: com.genflowly.repository.PlatformVectorDbAssignmentRepository? = null,
    /** What an unreachable vector DB leads to; without it the job just keeps retrying. */
    private val vectorEscalation: VectorPurgeEscalation? = null,
    private val clock: () -> Instant = Instant::now,
) : PurgeJobHandler {
    private val logger = LoggerFactory.getLogger(AccountDeletionService::class.java)
    private val json = Json { ignoreUnknownKeys = true }

    /**
     * Starts deleting the account and returns once it is unreachable, with
     * what the deletion can't do for the customer to know (the login when
     * Auth0 management isn't configured; the job records it too).
     * Idempotent: asking again repeats the disconnect and leaves the rest to
     * the job already running. Throws when the disconnect fails; the job
     * stays, and the sweep retries it.
     */
    suspend fun requestDeletion(customerId: String): List<ServerMessage> {
        require(isDeletableCustomerId(customerId)) { "Not a deletable customer id" }
        val profile = customerProfileRepository.getCustomerProfileByCustomerId(customerId)
        val client = profile?.get(DynamoDBConstants.CLIENT_SORT_KEY)?.s()
        if (client == AppConfig.CLIENT_ADMIN_PANEL) {
            throw AccountDeletionRefusedException(AccountMessage.ACCOUNT_DELETE_ADMIN_PANEL_REFUSED)
        }

        val now = clock()
        val requested = PurgeJob(
            type = PurgeJobType.ACCOUNT,
            customerId = customerId,
            sub = profile?.get(DynamoDBConstants.SUB_PARTITION_KEY)?.s(),
            client = client,
            username = profile?.get(DynamoDBConstants.USERNAME_KEY)?.s(),
            requestedAt = now
        )
        val created = purgeJobs.createIfAbsent(requested, dueAt = now.plus(PurgeJobRunner.LEASE))
        val job = purgeJobs.get(PurgeJobType.ACCOUNT, customerId) ?: requested
        if (created) {
            Metrics.count("purge_job_total", 1.0, "type" to "account", "status" to "requested")
            logger.warn("Account deletion requested for customer {}", customerId)
        }

        try {
            disconnect(job)
            purgeJobs.recordStage(job, maxOf(job.stage, STAGE_DISCONNECTED), clock().plus(PurgeJobRunner.LEASE))
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            purgeJobs.reschedule(job, clock())
            throw e
        }
        val notices = buildList {
            if (!auth0.isConfigured) {
                warn(job, AUTH0_NOT_CONFIGURED)
                add(AccountMessage.ACCOUNT_LOGIN_NOT_DELETED)
            }
        }
        if (created) {
            appScope.launch { runner.execute(job.copy(stage = STAGE_DISCONNECTED), this@AccountDeletionService) }
        }
        return notices
    }

    /** One attempt from the job's recorded stage. Throws on failure, and the caller backs off. */
    override suspend fun run(job: PurgeJob): PurgeOutcome {
        val customerId = job.customerId
        var stage = resumeStage(job.stage)
        suspend fun completed(next: Int) {
            stage = next
            purgeJobs.recordStage(job, next, clock().plus(PurgeJobRunner.LEASE))
        }

        if (stage < STAGE_DISCONNECTED) { disconnect(job); completed(STAGE_DISCONNECTED) }
        if (stage < STAGE_CONTENT) { deleteContent(job); completed(STAGE_CONTENT) }
        if (stage < STAGE_FILES) { deleteFiles(job); completed(STAGE_FILES) }
        if (stage < STAGE_LOGIN) { deleteLogin(job); completed(STAGE_LOGIN) }
        if (stage < STAGE_CREDENTIALS) { deleteCredentials(customerId); completed(STAGE_CREDENTIALS) }
        if (stage < STAGE_VECTORS) { deleteVectors(job); completed(STAGE_VECTORS) }
        if (stage < STAGE_VECTOR_CREDENTIALS) { deleteVectorCredentials(customerId); completed(STAGE_VECTOR_CREDENTIALS) }

        val finalSweepAt = job.requestedAt.plus(FINAL_SWEEP_DELAY)
        if (clock().isBefore(finalSweepAt)) return PurgeOutcome.WaitUntil(finalSweepAt)
        deleteContent(job)
        deleteCredentials(customerId)
        deleteVectorCredentials(customerId)
        deleteFiles(job)
        return PurgeOutcome.Done
    }

    private suspend fun disconnect(job: PurgeJob) {
        purge.deleteDeveloperApiKeys(job.customerId)
        if (job.sub != null && job.client != null) {
            purge.deleteProfile(job.sub, job.client, job.customerId)
            authCache?.invalidate(job.sub, job.client)
        }
        job.username?.let { purge.deleteUsername(it, job.customerId) }
    }

    private suspend fun deleteContent(job: PurgeJob) {
        val customerId = job.customerId
        val conversations = purge.ownedConversationIds(customerId)
        // A chat's coding jobs go before the chat, whoever ran them, so a retry still finds them.
        codingJobs?.deleteConversationJobs(customerId, conversations)
        conversations.forEachIndexed { index, conversationId ->
            codingAudit?.deleteJobsOfConversation(conversationId)
            purge.scrubReportsOn(conversationId)
            purge.deleteConversation(customerId, conversationId)
            if ((index + 1) % LEASE_RENEW_EVERY == 0) purgeJobs.reschedule(job, clock().plus(PurgeJobRunner.LEASE))
        }
        purge.deleteSharesWith(customerId)
        purge.deleteBlocks(customerId)
        purge.scrubReportsBy(customerId)

        val instructions = purge.instructionIdsByCreator(customerId)
        val kept = instructions.intersect(instructionsUsedBySystemAgents())
        if (kept.isNotEmpty()) warn(job, "instructions_kept: ${kept.size} instruction(s) are used by System agents")
        (instructions - kept).forEach { purge.scrubReportsOn(it); purge.deleteInstruction(it) }
        val parts = purge.partIdsByCreator(customerId)
        val keptParts = parts.intersect(partsUsedBySystemInstructions(kept))
        if (keptParts.isNotEmpty()) warn(job, "parts_kept: ${keptParts.size} part(s) are used by System instructions")
        (parts - keptParts).forEach { purge.scrubReportsOn(it); purge.deletePart(it) }
        purge.ownedGraphIds(customerId).forEach { purge.deleteGraph(it) }
        purge.ownedNodeIds(customerId).forEach { purge.deleteNode(it) }
        purge.deleteRequestAgentOverrides(customerId)
        purge.deleteDeveloperApiKeys(customerId)
        purge.deleteProviderStats(customerId)
        // A kept instruction or part keeps its history; every other version and draft goes.
        entityVersions?.deleteAllOf(
            customerId,
            keep = kept.map { "${VersionedType.INSTRUCTION.name}#$it" }.toSet() + keptParts.map { "${VersionedType.PART.name}#$it" },
        )
        codingAudit?.deleteAll(customerId)
        codingJobs?.deleteCustomer(customerId)
        for ((table, sortKey) in CONTENT_PARTITIONS) purge.deleteCustomerPartition(customerId, table, sortKey)
        logger.info("Deleted the content of customer {} ({} conversation(s))", customerId, conversations.size)
    }

    /**
     * The customer's vectors, before the credentials that reach them: a
     * failure fails the attempt, so the job stays open and retries with
     * backoff (every 6 h at most) until they are gone, and
     * [VectorPurgeEscalation] tells support once it has taken too long.
     */
    private suspend fun deleteVectors(job: PurgeJob) {
        try {
            val deleted = retrievalServerClient.deleteCustomerVectors(job.customerId)
            logger.info("Deleted {} vector(s) of customer {}", deleted, job.customerId)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            vectorEscalation?.failed(job, e) ?: throw e
        }
    }

    /** Every key and connection setting but the vector DB's. */
    private suspend fun deleteCredentials(customerId: String) {
        for ((table, sortKey) in CREDENTIAL_PARTITIONS) purge.deleteCustomerPartition(customerId, table, sortKey)
    }

    /** The vector DB's connection: the platform cluster assignment, then the customer's row. */
    private suspend fun deleteVectorCredentials(customerId: String) {
        vectorDbAssignments?.release(customerId)?.let {
            logger.info("Released platform vector DB cluster {} of customer {}", it, customerId)
        }
        purge.deleteCustomerPartition(customerId, DynamoDBConstants.CUSTOMER_VECTOR_DB_CONFIG_TABLE, null)
    }

    private suspend fun deleteFiles(job: PurgeJob) {
        if (s3Provider.isConfigured) {
            val prefix = "customers/${job.customerId}/"
            val keys = s3Provider.listKeys(prefix)
            val failed = s3Provider.deleteObjects(keys)
            check(failed.isEmpty()) { "${failed.size} file(s) could not be deleted" }
            if (keys.isNotEmpty()) logger.info("Deleted {} file(s) of customer {}", keys.size, job.customerId)
            deleteFileVersions(job, prefix)
        } else {
            warn(job, "attachments_not_configured: ATTACHMENTS_BUCKET is not set")
        }
        if (documentsPurger.isConfigured) {
            val versions = documentsPurger.purgeCustomer(job.customerId)
            if (versions > 0) logger.info("Deleted {} note document version(s) of customer {}", versions, job.customerId)
        } else {
            warn(job, "customer_documents_not_configured: CUSTOMER_DOCUMENTS_BUCKET is not set")
        }
    }

    /**
     * The noncurrent versions the versioned bucket keeps of the customer's
     * files. Without s3:ListBucketVersions and s3:DeleteObjectVersion (403)
     * the job says so and goes on: the bucket's lifecycle rule expires them.
     */
    private suspend fun deleteFileVersions(job: PurgeJob, prefix: String) {
        try {
            val versions = s3Provider.deleteAllVersions(prefix)
            if (versions > 0) logger.info("Deleted {} file version(s) of customer {}", versions, job.customerId)
        } catch (e: S3Exception) {
            if (e.statusCode() != 403) throw e
            warn(job, VERSIONS_NOT_PERMITTED)
        }
    }

    private suspend fun deleteLogin(job: PurgeJob) {
        val sub = job.sub ?: return warn(job, "auth0_user_unknown: no login was recorded")
        if (purge.customerIdsForSub(sub).any { it != job.customerId }) {
            return warn(job, "auth0_user_kept: the login also holds another account")
        }
        when (auth0.deleteUser(sub)) {
            Auth0ManagementClient.DeleteResult.DELETED ->
                logger.info("Removed the Auth0 user of customer {}", job.customerId)
            Auth0ManagementClient.DeleteResult.NOT_FOUND ->
                logger.info("The Auth0 user of customer {} was already gone", job.customerId)
            Auth0ManagementClient.DeleteResult.NOT_CONFIGURED -> warn(job, AUTH0_NOT_CONFIGURED)
        }
    }

    /**
     * Instruction ids the System's nodes reference. Promoting an agent to a
     * System default moves its graph and nodes to System but leaves its
     * instructions with their creator, so deleting them would break that
     * default. A node config that isn't valid JSON is skipped: no agent can
     * run that node either.
     */
    private suspend fun instructionsUsedBySystemAgents(): Set<String> =
        purge.systemNodeConfigs().flatMap { config ->
            try {
                instructionRefs(json.parseToJsonElement(config))
            } catch (e: SerializationException) {
                emptyList()
            }
        }.toSet()

    /**
     * Part ids the System's instructions place, and the instructions kept
     * because System agents use them ([keptInstructions]): deleting those
     * parts would leave those instructions unable to render again.
     */
    private suspend fun partsUsedBySystemInstructions(keptInstructions: Set<String>): Set<String> =
        (purge.instructionBlocksByCreator(DynamoDBConstants.SYSTEM_GRAPH_OWNER) + keptInstructions.flatMap { purge.instructionBlocksOf(it) })
            .flatMap { InstructionBlocksJson.decodeBlocks(it).orEmpty() }
            .filterIsInstance<PartBlock>()
            .map { it.partId }
            .toSet()

    private suspend fun warn(job: PurgeJob, warning: String) {
        logger.warn("Account deletion for customer {}: {}", job.customerId, warning)
        purgeJobs.addWarning(job, warning)
    }

    companion object {
        const val STAGE_DISCONNECTED = 1
        const val STAGE_CONTENT = 2
        // 3 to 6 were vectors, credentials, files and login before the vectors moved last; see resumeStage.
        const val STAGE_FILES = 7
        const val STAGE_LOGIN = 8
        const val STAGE_CREDENTIALS = 9
        const val STAGE_VECTORS = 10
        const val STAGE_VECTOR_CREDENTIALS = 11

        /**
         * The stage to resume a job from. A job recorded under the old order
         * (3 vectors, 4 credentials, 5 files, 6 login) resumes where the new
         * order has done no less: before the files at 3 and 4 (the vectors or
         * credentials it repeats are already gone, and deleting them again is
         * harmless), after the files at 5, and at the final sweep at 6.
         */
        internal fun resumeStage(recorded: Int): Int = when (recorded) {
            3, 4 -> STAGE_CONTENT
            5 -> STAGE_FILES
            6 -> STAGE_VECTOR_CREDENTIALS
            else -> recorded
        }

        val FINAL_SWEEP_DELAY: Duration = Duration.ofMinutes(15)
        private const val LEASE_RENEW_EVERY = 100
        const val AUTH0_NOT_CONFIGURED = "auth0_not_configured: AUTH0_MGMT_* is not set, so the Auth0 user is kept"
        const val VERSIONS_NOT_PERMITTED =
            "file_versions_kept: s3:ListBucketVersions/s3:DeleteObjectVersion not granted; the bucket's lifecycle rule expires them"

        private val CUSTOMER_ID = Regex("^[A-Za-z0-9-]{1,64}$")
        private val RESERVED_IDS = setOf("system", "public")

        /** Ids we generate; anything else could widen a "customers/{id}/" or "{id}/" file prefix. */
        fun isDeletableCustomerId(customerId: String): Boolean =
            CUSTOMER_ID.matches(customerId) && customerId.lowercase() !in RESERVED_IDS

        /** The customer's partitions, other than conversations, deleted with the content. */
        private val CONTENT_PARTITIONS = listOf(
            DynamoDBConstants.CUSTOMER_NOTES_TABLE to DynamoDBConstants.NOTE_KEY,
            DynamoDBConstants.CUSTOMER_MEMORY_TABLE to DynamoDBConstants.MEMORY_ID_KEY,
            DynamoDBConstants.CUSTOMER_PREFERENCES_TABLE to null,
            DynamoDBConstants.CUSTOMER_PROJECTS_TABLE to DynamoDBConstants.PROJECT_ID_KEY,
            DynamoDBConstants.CUSTOMER_USAGE_TABLE to DynamoDBConstants.USAGE_DATE_SORT_KEY,
            DynamoDBConstants.INSTRUCTION_USAGE_TABLE to DynamoDBConstants.INSTRUCTION_ID_KEY,
            DynamoDBConstants.INSTRUCTION_USAGE_SEEN_TABLE to DynamoDBConstants.INSTRUCTION_USAGE_SEEN_SORT_KEY,
            DynamoDBConstants.VECTOR_SYNC_PENDING_TABLE to DynamoDBConstants.VECTOR_SYNC_ITEM_KEY,
            DynamoDBConstants.CUSTOMER_TOOLS_TABLE to DynamoDBConstants.TOOL_NAME_KEY,
            DynamoDBConstants.CUSTOMER_AGENT_USAGE_TABLE to DynamoDBConstants.GRAPH_ID_KEY,
            DynamoDBConstants.CUSTOMER_HELPERS_TABLE to DynamoDBConstants.HELPER_ID_KEY,
            DynamoDBConstants.AGENT_TEST_RUNS_TABLE to DynamoDBConstants.RUN_KEY,
            DynamoDBConstants.CODING_PREFERENCES_TABLE to DynamoDBConstants.CODING_PREFERENCE_SCOPE_KEY,
            DynamoDBConstants.LOCAL_MCP_SERVERS_TABLE to DynamoDBConstants.LOCAL_MCP_SERVER_ID_KEY,
            DynamoDBConstants.CUSTOMER_DEVICES_TABLE to DynamoDBConstants.DEVICE_ID_KEY,
        )

        /**
         * Keys and settings deleted before the vectors: deleting the vectors
         * reads only the vector DB row (CUSTOMER_VECTOR_DB_CONFIG_TABLE) and
         * the platform cluster assignment, which go after them.
         */
        private val CREDENTIAL_PARTITIONS = listOf(
            DynamoDBConstants.CUSTOMER_API_KEY_TABLE to DynamoDBConstants.AI_VENDOR_KEY,
            DynamoDBConstants.CUSTOMER_TOOL_CREDENTIALS_TABLE to DynamoDBConstants.TOOL_TYPE_KEY,
            DynamoDBConstants.CUSTOMER_EMBEDDING_MODELS_TABLE to DynamoDBConstants.VENDOR_KEY,
        )

        /**
         * Node-config keys holding an instruction id, in the snake_case the
         * retrieval server reads: `instruction_id` (a node's persona and each
         * TOOL_EXECUTOR subagent profile) and `harness_instruction_id`.
         */
        private val INSTRUCTION_REF_KEYS = setOf("instruction_id", "harness_instruction_id")

        /** Every non-blank instruction reference in a node config, at any depth. */
        internal fun instructionRefs(element: JsonElement): List<String> = when (element) {
            is JsonObject -> element.entries.flatMap { (key, value) ->
                val ref = if (key in INSTRUCTION_REF_KEYS) {
                    (value as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }
                } else null
                listOfNotNull(ref) + instructionRefs(value)
            }
            is JsonArray -> element.flatMap { instructionRefs(it) }
            else -> emptyList()
        }
    }
}
