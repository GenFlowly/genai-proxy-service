package com.genflowly.service

import com.genflowly.DynamoDBConstants.CUSTOMER_BLOCKS_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PROFILE_TABLE
import com.genflowly.DynamoDBConstants.ENTITY_VERSIONS_TABLE
import com.genflowly.DynamoDBConstants.INSTRUCTION_TABLE
import com.genflowly.DynamoDBConstants.INSTRUCTION_USAGE_TABLE
import com.genflowly.DynamoDBConstants.PART_TABLE
import com.genflowly.DynamoDBConstants.SHARED_INSTRUCTIONS_TABLE
import com.genflowly.config.ConversationLimits
import com.genflowly.config.ConversationReads
import com.genflowly.config.ItemLimits
import com.genflowly.contract.DynamoDbLocal
import com.genflowly.contract.LocalDatabase
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.repository.CustomerBlockRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.EntityVersionRepository
import com.genflowly.repository.InstructionRepository
import com.genflowly.repository.PartRepository
import com.genflowly.repository.ShareRepository
import io.mockk.mockk
import mu.KotlinLogging
import software.amazon.awssdk.services.dynamodb.DynamoDbClient

/** The instruction and part lists over the real repositories on [ddb], as one instance with these limits wires them. */
class ItemLists(ddb: DynamoDbClient, val reads: ConversationReads, limits: ItemLimits = ItemLimits()) {
    constructor(ddb: DynamoDbClient, conversations: ConversationLimits = ConversationLimits(), limits: ItemLimits = ItemLimits()) :
        this(ddb, ConversationReads(conversations), limits)

    private val logger = KotlinLogging.logger("ItemLists")
    val shares = ShareRepository(ddb, logger)
    val blocks = CustomerBlockRepository(ddb, logger)
    val versions = EntityVersionRepository(ddb, logger)
    val instructionRepository = InstructionRepository(ddb, logger, limits.textCacheBytes)
    val partRepository = PartRepository(ddb, logger, limits.textCacheBytes)
    val retrieval = mockk<RetrievalServerClient>()
    private val profiles = CustomerProfileRepository(ddb, logger)
    private val sharedUsers = SharedUsersResolver(shares, profiles)
    private val blockService = BlockService(blocks, shares, mockk(), mockk(), instructionRepository, profiles)
    private val filter = ContentFilter(emptyList())
    val parts = PartService(partRepository, shares, blockService, filter, profiles, versions, retrieval = retrieval, sharedUsers = sharedUsers, reads = reads, limits = limits)
    val instructions = InstructionService(
        instructionRepository, shares, profiles, sharedUsers, mockk(), mockk(), mockk(), retrieval, mockk(), mockk(relaxed = true), blockService, filter,
        versions = versions, parts = parts, reads = reads, limits = limits,
    )

    companion object {
        fun recreateTables(database: LocalDatabase = DynamoDbLocal) = database.recreate(
            INSTRUCTION_TABLE, PART_TABLE, SHARED_INSTRUCTIONS_TABLE, ENTITY_VERSIONS_TABLE, CUSTOMER_BLOCKS_TABLE, CUSTOMER_PROFILE_TABLE,
            INSTRUCTION_USAGE_TABLE,
        )
    }
}
