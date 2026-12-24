package com.genflowly.repository

import com.genflowly.DynamoDBConstants
import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.DELETED_AT_KEY
import com.genflowly.DynamoDBConstants.PROJECT_ID_KEY
import com.genflowly.DynamoDBConstants.PROJECT_NAME_KEY
import com.genflowly.DynamoDBConstants.SPACE_KEY
import com.genflowly.DynamoDBConstants.SYNC_SEQ_KEY
import com.genflowly.DynamoDBConstants.SYNC_UPDATED_AT_KEY
import com.genflowly.models.Space
import com.genflowly.models.api.Project
import com.genflowly.models.generateProjectId
import java.time.Instant
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import mu.KLogger
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.PutItemRequest
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.ReturnValue
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem
import software.amazon.awssdk.services.dynamodb.model.Update
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest

/**
 * Data access for the CustomerProjects table (PK=customerId, SK=projectId).
 * A project row holds only its name, its space (stored only when build) and
 * timestamps; membership lives on the Conversation rows as a projectId
 * attribute, owned by ConversationRepository. A deleted build project stays
 * as a tombstone row (deletedAt) for the Mac app's sync, and reads as gone.
 */
class ProjectRepository(
    private val dynamoDbClient: DynamoDbClient,
    private val logger: KLogger,
    /** Numbers every build-space write for the Mac app's sync; null leaves build rows unnumbered. */
    private val syncSequence: BuildSyncSequenceRepository? = null,
) {

    suspend fun createProject(
        customerId: String,
        name: String,
        space: Space = Space.CHAT
    ): Project = withContext(Dispatchers.IO) {
        val projectId = generateProjectId()
        val fields = mutableMapOf(
            CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
            PROJECT_ID_KEY to AttributeValue.builder().s(projectId).build(),
            PROJECT_NAME_KEY to AttributeValue.builder().s(name).build()
        )
        if (space == Space.BUILD) fields[SPACE_KEY] = AttributeValue.builder().s(Space.BUILD.wire).build()
        val item = withTimestamps(fields)
        dynamoDbClient.putItem(
            PutItemRequest.builder()
                .tableName(DynamoDBConstants.CUSTOMER_PROJECTS_TABLE)
                .item(item)
                .build()
        )
        if (space == Space.BUILD) stampBuildRow(customerId, projectId)
        logger.info { "Created project $projectId for customer $customerId" }
        val now = item["createdAt"]?.s() ?: Instant.now().toString()
        Project(projectId = projectId, name = name, createdAt = now, updatedAt = now, space = space)
    }

    suspend fun getProjects(customerId: String): List<Project> = withContext(Dispatchers.IO) {
        val items = mutableListOf<Map<String, AttributeValue>>()
        var exclusiveStartKey: Map<String, AttributeValue>? = null
        do {
            val builder = QueryRequest.builder()
                .tableName(DynamoDBConstants.CUSTOMER_PROJECTS_TABLE)
                .keyConditionExpression("$CUSTOMER_ID_KEY = :cid")
                .expressionAttributeValues(
                    mapOf(":cid" to AttributeValue.builder().s(customerId).build())
                )
            if (!exclusiveStartKey.isNullOrEmpty()) {
                builder.exclusiveStartKey(exclusiveStartKey)
            }
            val response = dynamoDbClient.query(builder.build())
            items.addAll(response.items())
            exclusiveStartKey = if (response.hasLastEvaluatedKey()) response.lastEvaluatedKey() else null
        } while (!exclusiveStartKey.isNullOrEmpty())

        items.mapNotNull { itemToProject(it) }
    }

    /**
     * One page of the customer's projects in the table's native key order
     * (projectId — the base table has no updatedAt sort, so a paged read
     * cannot be most-recently-updated-first; callers that need that ordering
     * use the fetch-all [getProjects]).
     */
    suspend fun getProjectsPage(
        customerId: String,
        pageSize: Int,
        exclusiveStartKey: String?
    ): Pair<List<Project>, String?> = withContext(Dispatchers.IO) {
        val builder = QueryRequest.builder()
            .tableName(DynamoDBConstants.CUSTOMER_PROJECTS_TABLE)
            .keyConditionExpression("$CUSTOMER_ID_KEY = :cid")
            .expressionAttributeValues(
                mapOf(":cid" to AttributeValue.builder().s(customerId).build())
            )
            .limit(pageSize)

        if (!exclusiveStartKey.isNullOrBlank()) {
            try {
                val keyMap: Map<String, String> = Json.decodeFromString(exclusiveStartKey)
                builder.exclusiveStartKey(keyMap.mapValues { (_, v) -> AttributeValue.builder().s(v).build() })
            } catch (e: Exception) {
                logger.warn { "Failed to parse projects exclusiveStartKey, starting from beginning: ${e.message}" }
            }
        }

        val response = dynamoDbClient.query(builder.build())
        val nextPageToken: String? = if (response.hasLastEvaluatedKey() && response.lastEvaluatedKey().isNotEmpty()) {
            Json.encodeToString(response.lastEvaluatedKey().mapValues { (_, v) -> v.s() ?: "" })
        } else null

        response.items().mapNotNull { itemToProject(it) } to nextPageToken
    }

    suspend fun getProject(customerId: String, projectId: String): Project? = withContext(Dispatchers.IO) {
        val response = dynamoDbClient.getItem(
            GetItemRequest.builder()
                .tableName(DynamoDBConstants.CUSTOMER_PROJECTS_TABLE)
                .key(projectKey(customerId, projectId))
                .build()
        )
        if (response.hasItem() && response.item().isNotEmpty()) itemToProject(response.item()) else null
    }

    /** Renames a project. Returns false when it no longer exists. */
    suspend fun renameProject(
        customerId: String,
        projectId: String,
        name: String
    ): Boolean = withContext(Dispatchers.IO) {
        try {
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(DynamoDBConstants.CUSTOMER_PROJECTS_TABLE)
                    .key(projectKey(customerId, projectId))
                    .updateExpression("SET #name = :name, #updatedAt = :now, #su = :now")
                    .conditionExpression("attribute_exists($PROJECT_ID_KEY) AND attribute_not_exists(#da)")
                    .expressionAttributeNames(mapOf("#name" to PROJECT_NAME_KEY, "#updatedAt" to "updatedAt", "#su" to SYNC_UPDATED_AT_KEY, "#da" to DELETED_AT_KEY))
                    .expressionAttributeValues(
                        mapOf(
                            ":name" to AttributeValue.builder().s(name).build(),
                            ":now" to AttributeValue.builder().s(Instant.now().toString()).build()
                        )
                    )
                    .apply { if (syncSequence != null) returnValues(ReturnValue.ALL_NEW) }
                    .build()
            ).let { if (Space.ofStored(it.attributes()?.get(SPACE_KEY)?.s()) == Space.BUILD) stampBuildRow(customerId, projectId) }
            true
        } catch (e: ConditionalCheckFailedException) {
            logger.warn { "Skipped rename of missing project $projectId for $customerId" }
            false
        }
    }

    /**
     * Leaves a chat project's row as its tombstone, deleted now and read as gone from then on, so
     * the Mac app's sync pull carries the deletion by its updatedAt. Returns false when it no
     * longer exists. Unassigning the project's conversations is the service's job, done before
     * this call so a mid-crash leaves a retryable state. A build project's is [tombstoneBuildProject].
     */
    suspend fun deleteProject(customerId: String, projectId: String): Boolean = withContext(Dispatchers.IO) {
        try {
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(DynamoDBConstants.CUSTOMER_PROJECTS_TABLE)
                    .key(projectKey(customerId, projectId))
                    .updateExpression("SET #da = :now, #ua = :now")
                    .conditionExpression("attribute_exists(#pid) AND attribute_not_exists(#da)")
                    .expressionAttributeNames(mapOf("#pid" to PROJECT_ID_KEY, "#da" to DELETED_AT_KEY, "#ua" to "updatedAt"))
                    .expressionAttributeValues(mapOf(":now" to s(Instant.now().toString())))
                    .build()
            )
            logger.info { "Deleted project $projectId for customer $customerId" }
            true
        } catch (e: ConditionalCheckFailedException) {
            false
        }
    }

    private fun projectKey(customerId: String, projectId: String) = mapOf(
        CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
        PROJECT_ID_KEY to AttributeValue.builder().s(projectId).build()
    )

    // ─── Build sync ──────────────────────────────────────────────────────────

    private fun requireSync(): BuildSyncSequenceRepository = syncSequence ?: error("Build sync is not configured")

    /** Numbers a build project's row for the sync. Best effort: the row's own write stands. */
    private suspend fun stampBuildRow(customerId: String, projectId: String) {
        val sequence = syncSequence ?: return
        try {
            sequence.allocate(customerId) { seq ->
                listOf(
                    Update.builder()
                        .tableName(DynamoDBConstants.CUSTOMER_PROJECTS_TABLE)
                        .key(projectKey(customerId, projectId))
                        .updateExpression("SET #ss = :seq")
                        .conditionExpression("attribute_exists(#pid)")
                        .expressionAttributeNames(mapOf("#ss" to SYNC_SEQ_KEY, "#pid" to PROJECT_ID_KEY))
                        .expressionAttributeValues(mapOf(":seq" to n(seq)))
                        .build()
                        .asItem()
                )
            }
        } catch (e: Exception) {
            logger.error(e) { "Build sync: could not number project $projectId" }
        }
    }

    /**
     * Writes a Mac's project of [space]: created when the server has none, else renamed when
     * [updatedAt] is later than the row's clock. False when the server's stood (the same or a
     * later clock, a deleted project, or one of the other space). A build row's clock is its
     * updatedAt, the Mac's time; a chat row keeps the Mac's time as its sync clock
     * ([SYNC_UPDATED_AT_KEY], falling back to updatedAt for a row the web made before any sync)
     * and moves its updatedAt to now, so the pull's time feed carries the change.
     */
    suspend fun upsertSyncedProject(customerId: String, projectId: String, name: String, createdAt: String, updatedAt: String, space: Space = Space.BUILD): Boolean {
        val names = mutableMapOf(
            "#pid" to PROJECT_ID_KEY, "#name" to PROJECT_NAME_KEY, "#sp" to SPACE_KEY, "#da" to DELETED_AT_KEY,
            "#ca" to "createdAt", "#ua" to "updatedAt",
        )
        val values = mutableMapOf(":name" to s(name), ":build" to s(Space.BUILD.wire), ":ca" to s(createdAt), ":u" to s(updatedAt))
        val update = if (space == Space.BUILD) Update.builder()
            .updateExpression("SET #name = :name, #sp = :build, #ca = if_not_exists(#ca, :ca), #ua = :u")
            .conditionExpression("attribute_not_exists(#pid) OR (#sp = :build AND attribute_not_exists(#da) AND #ua < :u)")
        else Update.builder()
            .updateExpression("SET #name = :name, #ca = if_not_exists(#ca, :ca), #ua = :now, #su = :u")
            .conditionExpression(
                "attribute_not_exists(#pid) OR ((attribute_not_exists(#sp) OR #sp <> :build) AND attribute_not_exists(#da) AND " +
                    "((attribute_not_exists(#su) AND #ua < :u) OR #su < :u))"
            )
            .also { names["#su"] = SYNC_UPDATED_AT_KEY; values[":now"] = s(Instant.now().toString()) }
        val built = update.tableName(DynamoDBConstants.CUSTOMER_PROJECTS_TABLE).key(projectKey(customerId, projectId))
            .expressionAttributeNames(names).expressionAttributeValues(values).build()
        if (space == Space.BUILD) return requireSync().allocate(customerId) { seq ->
            listOf(
                built.toBuilder()
                    .updateExpression(built.updateExpression() + ", #ss = :seq")
                    .expressionAttributeNames(names + ("#ss" to SYNC_SEQ_KEY))
                    .expressionAttributeValues(values + (":seq" to n(seq)))
                    .build()
                    .asItem()
            )
        } != null
        return withContext(Dispatchers.IO) {
            try {
                dynamoDbClient.updateItem(
                    UpdateItemRequest.builder().tableName(built.tableName()).key(built.key()).updateExpression(built.updateExpression())
                        .conditionExpression(built.conditionExpression()).expressionAttributeNames(built.expressionAttributeNames())
                        .expressionAttributeValues(built.expressionAttributeValues()).build()
                )
                true
            } catch (e: ConditionalCheckFailedException) {
                false
            }
        }
    }

    /**
     * Leaves a build project's row as its tombstone, deleted at [deletedAt] and numbered for the
     * sync; it reads as gone from then on. False when there is no live build project by that id.
     */
    suspend fun tombstoneBuildProject(customerId: String, projectId: String, deletedAt: String): Boolean =
        requireSync().allocate(customerId) { seq ->
            listOf(
                Update.builder()
                    .tableName(DynamoDBConstants.CUSTOMER_PROJECTS_TABLE)
                    .key(projectKey(customerId, projectId))
                    .updateExpression("SET #da = :d, #ua = :d, #ss = :seq")
                    .conditionExpression("attribute_exists(#pid) AND #sp = :build AND attribute_not_exists(#da)")
                    .expressionAttributeNames(mapOf("#pid" to PROJECT_ID_KEY, "#sp" to SPACE_KEY, "#da" to DELETED_AT_KEY, "#ua" to "updatedAt", "#ss" to SYNC_SEQ_KEY))
                    .expressionAttributeValues(mapOf(":build" to s(Space.BUILD.wire), ":d" to s(deletedAt), ":seq" to n(seq)))
                    .build()
                    .asItem()
            )
        } != null

    /** Every project row of the customer in [space], tombstones included, as stored. */
    suspend fun listProjectRows(customerId: String, space: Space = Space.BUILD): List<Map<String, AttributeValue>> = withContext(Dispatchers.IO) {
        dynamoDbClient.queryPaginator(
            QueryRequest.builder()
                .tableName(DynamoDBConstants.CUSTOMER_PROJECTS_TABLE)
                .keyConditionExpression("#cid = :cid")
                .filterExpression(if (space == Space.BUILD) "#sp = :build" else "attribute_not_exists(#sp) OR #sp <> :build")
                .expressionAttributeNames(mapOf("#cid" to CUSTOMER_ID_KEY, "#sp" to SPACE_KEY))
                .expressionAttributeValues(mapOf(":cid" to s(customerId), ":build" to s(Space.BUILD.wire)))
                .consistentRead(true)
                .build()
        ).items().toList()
    }

    private fun Update.asItem(): TransactWriteItem = TransactWriteItem.builder().update(this).build()
    private fun s(value: String): AttributeValue = AttributeValue.builder().s(value).build()
    private fun n(value: Long): AttributeValue = AttributeValue.builder().n(value.toString()).build()

    private fun itemToProject(item: Map<String, AttributeValue>): Project? {
        if (item.containsKey(DELETED_AT_KEY)) return null
        val projectId = item[PROJECT_ID_KEY]?.s() ?: return null
        val name = item[PROJECT_NAME_KEY]?.s() ?: return null
        return Project(
            projectId = projectId,
            name = name,
            createdAt = item["createdAt"]?.s() ?: "",
            updatedAt = item["updatedAt"]?.s() ?: "",
            space = Space.ofStored(item[SPACE_KEY]?.s())
        )
    }
}
