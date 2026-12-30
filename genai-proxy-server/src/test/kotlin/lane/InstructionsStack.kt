package com.genflowly.lane

import com.genflowly.DynamoDBConstants.CUSTOMER_PREFERENCES_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PROFILE_TABLE
import com.genflowly.DynamoDBConstants.ENTITY_VERSIONS_TABLE
import com.genflowly.DynamoDBConstants.INSTRUCTION_TABLE
import com.genflowly.DynamoDBConstants.INSTRUCTION_USAGE_TABLE
import com.genflowly.DynamoDBConstants.PART_FOLLOWERS_TABLE
import com.genflowly.DynamoDBConstants.PART_TABLE
import com.genflowly.DynamoDBConstants.SHARED_INSTRUCTIONS_TABLE
import com.genflowly.contract.DynamoDbLocal
import com.genflowly.di.AppScope
import com.genflowly.providers.EncodingServerClient
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.providers.SearchAnswer
import com.genflowly.providers.SearchVectorHit
import com.genflowly.repository.BuildSyncSequenceRepository
import com.genflowly.repository.CacheVersionRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.EntityVersionRepository
import com.genflowly.repository.InstructionRepository
import com.genflowly.repository.PartFollowerRepository
import com.genflowly.repository.PartRepository
import com.genflowly.repository.ShareRepository
import com.genflowly.repository.SyncChangeRepository
import com.genflowly.service.BlockService
import com.genflowly.service.CacheVersionService
import com.genflowly.service.ContentFilter
import com.genflowly.service.EmbeddingPath
import com.genflowly.service.InstructionService
import com.genflowly.service.InstructionVersionAdapter
import com.genflowly.service.PartRenderCascade
import com.genflowly.service.PartService
import com.genflowly.service.PartUsers
import com.genflowly.service.PartVersionAdapter
import com.genflowly.service.RenderHealer
import com.genflowly.service.SharedUsersResolver
import com.genflowly.service.VersioningService
import com.genflowly.service.entitlementServiceWith
import io.mockk.coEvery
import io.mockk.mockk
import kotlinx.coroutines.Job
import kotlinx.coroutines.joinAll
import mu.KotlinLogging
import software.amazon.awssdk.services.dynamodb.DynamoDbClient

/**
 * Parts and instructions on DynamoDB Local, wired as di/Modules.kt wires them:
 * the real repositories, sharing, cache versions, the Build sync feed, the
 * versioning service and the render cascade. Only what leaves the proxy is a
 * stub: the encoding server, the persona model and the retrieval server,
 * whose vector search answers the first [SEMANTIC_HITS] part ids it is
 * allowed (so search builds a mixed semantic and keyword answer). No one is
 * blocked. [ddb] is DynamoDB Local's client, or one that also counts calls.
 */
class InstructionsStack(
    private val ddb: DynamoDbClient = DynamoDbLocal.client,
    path: EmbeddingPath = EmbeddingPath(byTheIndex = false),
    private val encoding: EncodingServerClient = mockk(relaxed = true),
) {
    private val logger = KotlinLogging.logger("InstructionsStack")

    val partRepository = PartRepository(ddb, logger)
    val shares = ShareRepository(ddb, logger)
    private val versions = EntityVersionRepository(ddb, logger)
    private val followers = PartFollowerRepository(ddb)
    private val profiles = CustomerProfileRepository(ddb, logger)
    private val feed = SyncChangeRepository(ddb, BuildSyncSequenceRepository(ddb, logger))
    private val cacheVersions = CacheVersionService(CacheVersionRepository(ddb))
    private val sharedUsers = SharedUsersResolver(shares, profiles)
    private val entitlements = entitlementServiceWith(path = path)
    private val scope = AppScope()
    private val retrieval = mockk<RetrievalServerClient>(relaxed = true).also { client ->
        coEvery { client.search(any(), any(), any(), any(), any()) } answers {
            val allowed = arg<Map<String, Map<String, List<String>>>?>(4)?.values?.flatMap { it.values.flatten() }.orEmpty()
            SearchAnswer(allowed.take(minOf(arg<Int>(2), SEMANTIC_HITS)).map { SearchVectorHit("PART", it, "", 0.5, IN_EVERY_TEXT, 1, "") })
        }
    }
    private val blocks = mockk<BlockService>(relaxed = true).also {
        coEvery { it.isBlockedEitherWay(any(), any()) } returns false
        coEvery { it.relatedCustomerIds(any()) } returns emptySet()
    }

    private lateinit var cascade: PartRenderCascade
    private lateinit var instructionService: InstructionService

    val parts = PartService(
        partRepository, shares, blocks, ContentFilter(emptyList()), profiles, versions,
        followers = followers,
        users = object : PartUsers {
            override suspend fun of(customerId: String, instructionId: String) =
                instructionService.latestFor(customerId, instructionId)?.let { (row, role) -> row.name to role.canEdit }

            override suspend fun freeze(customerId: String, instructionId: String, partId: String) =
                cascade.freeze(customerId, instructionId, partId)
        },
        cacheVersions = cacheVersions, sharedUsers = sharedUsers, encoding = encoding, retrieval = retrieval,
        entitlements = entitlements, appScope = scope, syncChanges = feed,
    )

    val instructions: InstructionService = InstructionService(
        InstructionRepository(ddb, logger), shares, profiles, sharedUsers, mockk(relaxed = true), mockk(relaxed = true),
        encoding, retrieval, scope, entitlements, blocks, ContentFilter(emptyList()), versions,
        parts = parts, followers = followers, healer = RenderHealer { cascade.heal(it) },
        cacheVersions = cacheVersions, syncChanges = feed,
    ).also { instructionService = it }

    val versioning = VersioningService(
        versions, profiles, listOf(InstructionVersionAdapter(instructions), PartVersionAdapter(parts, cascade = { cascade })),
    )

    init {
        cascade = PartRenderCascade(followers, instructions, versioning)
    }

    /** Onboards [customerIds] as people anyone can find by username, so a share may name them. */
    suspend fun discoverable(vararg customerIds: String) = customerIds.forEach { id ->
        profiles.onboardCustomer("sub-$id", "REACT_APP", id, null, id, null)
        profiles.updateDiscoverability("sub-$id", "REACT_APP", true)
    }

    /** Waits for the work commits leave running (indexing, personas), so it doesn't overlap a timing. */
    suspend fun backgroundWorkDone() = scope.coroutineContext[Job]!!.children.toList().joinAll()

    companion object {
        const val SEMANTIC_HITS = 10

        /** A chunk every part of the lane still has, so each hit is a result. */
        const val IN_EVERY_TEXT = "."

        /** Empties every table the stack reads or writes. */
        fun recreateTables() = DynamoDbLocal.recreate(
            PART_TABLE, PART_FOLLOWERS_TABLE, INSTRUCTION_TABLE, INSTRUCTION_USAGE_TABLE, ENTITY_VERSIONS_TABLE,
            SHARED_INSTRUCTIONS_TABLE, CUSTOMER_PROFILE_TABLE, CUSTOMER_PREFERENCES_TABLE,
        )
    }
}
