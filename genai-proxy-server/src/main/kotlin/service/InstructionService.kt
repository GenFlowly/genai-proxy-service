package com.genflowly.service

import com.genflowly.models.IndexKind
import com.genflowly.messages.HasServerMessage
import com.genflowly.messages.InstructionMessage
import com.genflowly.messages.ModerationMessage
import com.genflowly.messages.ServerMessage
import com.genflowly.messages.params
import com.genflowly.messages.requireInput
import com.genflowly.models.FrozenPart
import com.genflowly.models.InstructionBlock
import com.genflowly.models.PartBlock
import com.genflowly.models.TextBlock
import com.genflowly.repository.PartFollowerRepository
import com.genflowly.di.AppScope
import com.genflowly.models.api.GetCustomerInstructionListResponse
import com.genflowly.models.ShareRole
import com.genflowly.models.VersionReason
import com.genflowly.models.VersionedType
import com.genflowly.repository.EntityVersionRepository
import com.genflowly.repository.EntityVersionRepository.VersionRow
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem
import com.genflowly.DynamoDBConstants
import com.genflowly.config.ConversationReads
import com.genflowly.config.ItemLimits
import com.genflowly.messages.ListRefusedException
import com.genflowly.models.api.DraftInfo
import com.genflowly.repository.ItemHead
import com.genflowly.utils.HeapWeight
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.mapNotNull
import com.genflowly.models.api.PartFollowerEntry
import com.genflowly.models.api.PartFollowerFailure
import com.genflowly.models.api.PartFollowersResponse
import com.genflowly.repository.CacheVersionRepository
import com.genflowly.models.api.InstructionResponse
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.InstructionRepository
import com.genflowly.repository.ShareRepository
import java.util.UUID
import kotlinx.coroutines.launch
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import com.genflowly.EmbeddingConstants
import com.genflowly.models.GeneratedPersona
import com.genflowly.models.RequestType
import com.genflowly.models.encoding.EncodingInstructionData
import com.genflowly.models.encoding.EncodingSaveInstructionRequest
import com.genflowly.providers.EncodingServerClient
import com.genflowly.providers.RetrievalServerClient
import mu.KotlinLogging

class InstructionForbiddenException(
    override val serverMessage: ServerMessage,
    override val params: Map<String, String> = emptyMap(),
) : SecurityException(serverMessage.text(params)), HasServerMessage

private val logger = KotlinLogging.logger {}

private const val PUBLIC_CUSTOMER_ID = "PUBLIC"

/**
 * The instruction (persona) domain: CRUD with immutable versioning, sharing
 * with role checks, default-instruction resolution, usage tracking, and
 * AI-generated persona metadata.
 */
class InstructionService(
    private val instructionRepository: InstructionRepository,
    private val shareRepository: ShareRepository,
    private val customerProfileRepository: CustomerProfileRepository,
    private val sharedUsersResolver: SharedUsersResolver,
    private val agentResolutionService: AgentResolutionService,
    private val generationAgentExecutor: GenerationAgentExecutor,
    private val encodingServerClient: EncodingServerClient,
    private val retrievalServerClient: RetrievalServerClient,
    private val appScope: AppScope,
    private val customerEntitlementService: CustomerEntitlementService,
    private val blockService: BlockService,
    private val contentFilter: ContentFilter,
    private val versions: EntityVersionRepository? = null,
    private val parts: PartService? = null,
    private val followers: PartFollowerRepository? = null,
    private val healer: RenderHealer? = null,
    private val cacheVersions: CacheVersionService? = null,
    private val syncChanges: com.genflowly.repository.SyncChangeRepository? = null,
    private val purge: com.genflowly.repository.PurgeRepository? = null,
    /** Refuses a developer key's delete of an instruction that can steer a Coding step. */
    private val keyWrites: DeveloperKeyWrites? = null,
    private val reads: ConversationReads = ConversationReads(),
    limits: ItemLimits = ItemLimits(),
    private val holds: BackgroundRunHolds = BackgroundRunHolds(),
    private val index: IndexEvents? = null,
) {
    /** Customers with a backfill under way: a page load signs in more than once. */
    private val backfilling = java.util.concurrent.ConcurrentHashMap.newKeySet<String>()
    private val composer = InstructionComposer(parts)
    private val readable = ReadableInstructions(instructionRepository) { reader, id, creator -> canRead(reader, id, creator) }
    private val publicItems = PublicItems(shareRepository, ID_PREFIX, limits)
    private val readers = ItemReaders(shareRepository, cacheVersions, syncChanges)

    /**
     * Resolve the instruction to use when a request selects none. Honors the
     * customer's fallback mode (preferred vs last-used) and ultimately falls back
     * to the SYSTEM default. Returns the full instruction or null if nothing
     * resolves (caller then proceeds with no instruction).
     */
    suspend fun getInstructionVersion(
        customerId: String,
        instructionId: String,
        version: Int,
        withParts: Boolean = false,
    ): InstructionResponse? {
        val instruction = instructionRepository.getInstruction(instructionId, version)

        if (instruction == null) return null

        val role = roleOf(customerId, instruction) ?: return null

        return responseOf(instruction, role, customerId.takeIf { withParts })
    }

    /** [instruction] as [role] sees it, with its part boxes as [partsReader] sees them when given, through [seen] when the request has one. */
    private suspend fun responseOf(
        instruction: com.genflowly.models.Instruction,
        role: ShareRole,
        partsReader: String? = null,
        seen: PartService.Reader? = null,
    ) = InstructionResponse(
        id = instruction.id,
        version = instruction.version ?: 1,
        name = instruction.name,
        instruction = instruction.instructions,
        icon = instruction.icon,
        color = instruction.color,
        category = instruction.category,
        tags = instruction.tags,
        role = role,
        createdAt = instruction.createdAt,
        blocks = instruction.content,
        parts = partsReader?.let { composer.describe(it, instruction.content, instruction.frozen, seen) }.orEmpty(),
    )

    /** A part reader for [readerId] with the parts every one of [rows] places already read; null without parts. */
    private suspend fun readerOf(readerId: String, rows: Collection<com.genflowly.models.Instruction>): PartService.Reader? =
        parts?.readerFor(readerId)?.also { reader -> reader.load(rows.flatMap { row -> row.content.filterIsInstance<PartBlock>().map { it.partId } }) }

    /** [blocks] as [authorId] publishes them on [instructionId] over [base] (see [InstructionComposer.compose]). */
    suspend fun compose(
        authorId: String,
        instructionId: String,
        blocks: List<InstructionBlock>,
        base: InstructionSnapshot?,
        system: Boolean = false,
        owner: String? = null,
    ) = composer.compose(authorId, instructionId, blocks, base, system, owner)

    /** Whether [customerId] can see [partId] now (within a cascade run, as the run read it). */
    suspend fun canSeePart(customerId: String, partId: String): Boolean = parts?.latestSeenBy(customerId, partId) != null

    /** What one cascade run of [partId] reads once (see [CascadePart]); null without parts. */
    suspend fun cascadePart(partId: String): CascadePart? = parts?.cascadePart(partId)

    /**
     * Creates an instruction. [existingInstructionId] is one the caller may
     * only read: they get a private copy of it. (Changing one they may edit
     * commits its next version through the versioning system.) One they can't
     * read is ignored as one that doesn't exist is.
     */
    suspend fun createInstruction(
        customerId: String,
        instructionName: String,
        instruction: String,
        existingInstructionId: String?,
        icon: String? = null,
        color: String? = null,
        tags: List<String>? = null,
        category: String? = null,
        bearerToken: String? = null,
        reason: VersionReason = VersionReason.CREATED,
        blocks: List<InstructionBlock>? = null,
        syncClientId: String? = null,
    ): InstructionResponse {
        val copied = existingInstructionId?.let { readable.head(customerId, it) }
        val instructionId = newId()
        val creator = customerId
        val role = ShareRole.OWNER
        val version = 1
        val composed = blocks?.let { composer.compose(customerId, instructionId, it, base = null) }
        val text = composed?.text ?: instruction
        if (composed != null) requireInput(text.isNotBlank(), InstructionMessage.INSTRUCTION_TEXT_BLANK)

        val newInstruction = com.genflowly.models.Instruction(
            id = instructionId,
            creator = creator,
            name = instructionName,
            instructions = text,
            version = version,
            icon = icon,
            color = color,
            tags = tags,
            category = category,
            blocks = composed?.blocks,
            frozen = composed?.frozen.orEmpty(),
            syncClientId = syncClientId,
        )

        val firstRow = VersionRow(
            version = version,
            ownerId = creator,
            authorId = customerId,
            createdAt = java.time.Instant.now().toString(),
            reason = (if (copied != null) VersionReason.FORKED else reason).name,
            details = copied?.let { mapOf("forkedFrom" to it.id, "forkedFromVersion" to it.version.toString()) }.orEmpty(),
            snapshot = InstructionSnapshot.of(newInstruction).toJson().toString(),
        )
        if (versions != null) {
            val writes = composed?.writes.orEmpty() + instructionRepository.instructionPut(newInstruction) +
                versions.versionPut(VersionedType.INSTRUCTION, instructionId, firstRow) +
                composed?.let { followerChanges(instructionId, emptyList(), it.blocks) }.orEmpty()
            check(versions.transact(writes, "create $instructionId")) { "Instruction $instructionId exists already" }
        } else {
            instructionRepository.saveInstruction(newInstruction)
        }
        changed(instructionId, creator)

        // Push the new version into the embedding pipeline (semantic search
        // index). Only when the caller is the creator: index rows are stamped
        // with the encoder's customer_id and the store step's delete-before-
        // insert is scoped to it, so a shared-EDIT save would strand the
        // creator's chunks of prior versions under a different partition.
        // Search doesn't care whose partition the rows are in (it filters by
        // instruction key), but each instruction's rows must stay under
        // exactly one customer. Fire-and-forget — indexing is best-effort;
        // DDB is the source of truth.
        if (bearerToken != null && creator == customerId) {
            encodeInstructionAsync(customerId, newInstruction, bearerToken)
        }
        composed?.let { indexNewParts(customerId, it, bearerToken) }

        return responseOf(newInstruction.copy(createdAt = java.time.Instant.now().toString()), role, customerId)
    }

    fun newId(): String = "$ID_PREFIX${UUID.randomUUID()}"

    /** The instruction [customerId] made from the Mac's [clientId], if a push made one. */
    suspend fun idForClient(customerId: String, clientId: String): String? =
        instructionRepository.findBySyncClientId(customerId, clientId)

    /** The Mac's id [instructionId] was made from, if a push made it. */
    suspend fun clientIdOf(instructionId: String): String? = instructionRepository.syncClientIdOf(instructionId)

    /**
     * The latest version of every instruction [customerId] made or has
     * shared with them by name, without its text and with their role, by id:
     * what their Mac keeps. Public ones and those of blocked creators are left out.
     */
    suspend fun syncedHeads(customerId: String): List<Pair<ItemHead, ShareRole>> = gathered(customerId) { gathering ->
        val own = instructionRepository.headsBy(customerId) { more -> gathering.take(more * HeapWeight.HEAD_BYTES) }
        val named = namedTo(customerId, own.mapTo(HashSet()) { it.id }, gathering)
        val hidden = if (named.isEmpty()) emptySet() else blockService.relatedCustomerIds(customerId)
        val shared = instructionRepository.heads(named.keys).filter { it.creator !in hidden && it.creator != customerId }
        (own.map { it to ShareRole.OWNER } + shared.map { it to named.getValue(it.id) }).sortedBy { it.first.id }
    }

    /** The whole versions [heads] name, about 1 MB of them read at a time. */
    fun rowsOf(heads: List<ItemHead>): Flow<com.genflowly.models.Instruction> = instructionRepository.rowsOf(heads)

    /** [customerId]'s draft of [instructionId] when that is all there is of it: a new instruction before its v1. */
    suspend fun unpublishedDraft(customerId: String, instructionId: String): EntityVersionRepository.DraftRow? {
        if (instructionRepository.getLatestInstructionVersion(instructionId, consistent = true) != null) return null
        return versions?.getDraft(VersionedType.INSTRUCTION, instructionId, customerId)?.takeIf { it.baseVersion == 0 }
    }

    /** v1 of [instructionId] as [authorId] commits its first draft, [composed] from its blocks. */
    fun firstVersion(authorId: String, instructionId: String, name: String, composed: InstructionComposer.Composed) =
        com.genflowly.models.Instruction(
            id = instructionId,
            creator = authorId,
            name = name.trim().ifBlank { fallbackName(composed.text) },
            instructions = composed.text,
            version = 1,
            blocks = composed.blocks,
            frozen = composed.frozen,
        )

    /**
     * Generates the persona (icon, colour, category, tags) of [instructionId]
     * v[version], whose text is [text], on [customerId]'s keys after the save
     * has answered, and stores it on that version's row. A failed generation
     * leaves the row as it is.
     */
    fun refreshPersonaAsync(customerId: String, instructionId: String, version: Int, text: String) {
        appScope.launch {
            val persona = personaOrNull(text, customerId) ?: return@launch
            try {
                instructionRepository.updatePersona(instructionId, version, persona)
                changed(instructionId)
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (e: Exception) {
                logger.warn(e) { "Couldn't store the persona of $instructionId v$version" }
            }
        }
    }

    /** Async push of an instruction version into the embedding pipeline. */
    private fun encodeInstructionAsync(
        customerId: String,
        instruction: com.genflowly.models.Instruction,
        bearerToken: String
    ) {
        appScope.launch {
            try {
                if (!customerEntitlementService.embedsIntoCollections(customerId)) return@launch
                val prefs = runCatching { customerProfileRepository.getAIConfigPreferences(customerId) }.getOrNull()
                encodingServerClient.encodeInstruction(
                    EncodingSaveInstructionRequest(
                        client = "instruction",
                        modelType = EmbeddingConstants.modelTypeFor(prefs?.embeddingModel),
                        modelName = prefs?.embeddingModel ?: EmbeddingConstants.MODEL_NAME,
                        data = EncodingInstructionData(
                            instruction_id = instruction.id,
                            instructionId = instruction.id,
                            version = instruction.version ?: 1,
                            name = instruction.name,
                            instructions = instruction.instructions,
                            category = instruction.category,
                            tags = instruction.tags,
                            created_at = java.time.Instant.now().toString(),
                            createdAt = java.time.Instant.now().toString()
                        )
                    ),
                    bearerToken
                )
            } catch (e: Exception) {
                logger.error(e) { "Failed to push instruction ${instruction.id} to embedding pipeline" }
            }
        }
    }

    /**
     * Creates the instruction/version, named [instructionName] (or as the
     * copied one, or after its first line), then generates its persona
     * metadata (icon, color, tags, category) via AI after it answers.
     */
    suspend fun createInstructionWithGeneratedPersona(
        customerId: String,
        instructionName: String?,
        instruction: String,
        existingInstructionId: String?,
        bearerToken: String? = null,
        blocks: List<InstructionBlock>? = null,
        syncClientId: String? = null,
    ): InstructionResponse {
        val previous = existingInstructionId?.let { id ->
            readable.head(customerId, id)?.let { instructionRepository.getInstruction(id, it.version) }
        }
        val effectiveName = instructionName?.takeIf { it.isNotBlank() }
            ?: previous?.name
            ?: fallbackName(blocks?.let { InstructionRenderer.render(it) } ?: instruction)

        val created = createInstruction(
            customerId = customerId,
            instructionName = effectiveName,
            instruction = instruction,
            existingInstructionId = existingInstructionId,
            icon = previous?.icon,
            color = previous?.color,
            tags = previous?.tags,
            category = previous?.category,
            bearerToken = bearerToken,
            blocks = blocks,
            syncClientId = syncClientId,
        )
        refreshPersonaAsync(customerId, created.id, created.version, created.instruction)
        return created
    }

    /**
     * The persona for [instruction] on [customerId]'s keys. A failed generation
     * (retired model, no key, bad output) never blocks the save: the version
     * keeps the previous one's metadata, and the list endpoint's backfill
     * fills in whatever is still missing later.
     */
    private suspend fun personaOrNull(instruction: String, customerId: String): GeneratedPersona? = try {
        generateInstructionPersona(instruction, customerId)
    } catch (e: kotlinx.coroutines.CancellationException) {
        throw e
    } catch (e: Exception) {
        logger.warn(e) { "Persona generation failed for $customerId; saving the instruction without it" }
        null
    }

    // ─── Versions ─────────────────────────────────────────────────────────────

    /** [instructionId]'s latest version and [customerId]'s role on it, read consistently; null when they can't see it. */
    suspend fun latestFor(customerId: String, instructionId: String): Pair<com.genflowly.models.Instruction, ShareRole>? {
        val instruction = latestRow(instructionId) ?: return null
        val role = roleOf(customerId, instruction) ?: return null
        return healed(instruction) to role
    }

    /** [instructionId]'s latest version, whoever asks, read consistently; null when it doesn't exist. */
    suspend fun latestRow(instructionId: String): com.genflowly.models.Instruction? {
        val latest = instructionRepository.getLatestInstructionVersion(instructionId, consistent = true) ?: return null
        return instructionRepository.getInstruction(instructionId, latest, consistent = true)
    }

    /** [latest], or the version that finishing the re-renders it still waits for commits. */
    private suspend fun healed(latest: com.genflowly.models.Instruction): com.genflowly.models.Instruction {
        if (healer == null || latest.content.none { it is PartBlock && it.version == null }) return latest
        return if (healer.heal(latest)) latestRow(latest.id) ?: latest else latest
    }

    /** The followers index writes for [instructionId]'s blocks becoming [after] from [before]. */
    fun followerChanges(instructionId: String, before: List<InstructionBlock>, after: List<InstructionBlock>): List<TransactWriteItem> =
        followers?.changes(
            instructionId, before.filterIsInstance<PartBlock>(), after.filterIsInstance<PartBlock>(), java.time.Instant.now().toString(),
        ).orEmpty()

    /**
     * [instructionId] has a new version, a new share or lost one: its owner
     * ([creator], read when not given), everyone it's shared with and [also]
     * read their instructions again (the System counter for PUBLIC and
     * System), their Macs on their next sync pull.
     */
    suspend fun changed(instructionId: String, creator: String? = null, also: Collection<String> = emptyList()) =
        readers.changed(instructionId, listOfNotNull(creator) + also) { creator ?: latestRow(instructionId)?.creator }

    /** [customerId] started or ended a draft: their list (which shows it) reads again. */
    suspend fun draftsChanged(customerId: String) {
        cacheVersions?.bumpFor(CacheVersionRepository.Resource.INSTRUCTIONS, customerId, emptyList())
    }

    /** [instructionId]'s name as [customerId] sees it; null when they can't. Nothing is re-rendered to answer. */
    suspend fun nameFor(customerId: String, instructionId: String): String? =
        latestRow(instructionId)?.takeIf { roleOf(customerId, it) != null }?.name

    /**
     * The instructions that place [partId] as [customerId] sees them: each one
     * they can see with how it places the part, how many they can't, and the
     * ones whose re-render was refused, with the code. Null when they can't
     * see the part.
     */
    suspend fun partFollowers(customerId: String, partId: String): PartFollowersResponse? {
        val parts = parts ?: return null
        val part = parts.latest(partId) ?: return null
        parts.accessOf(customerId, part) ?: return null
        val seen = followers?.followersOf(partId).orEmpty().map { it to nameFor(customerId, it.instructionId) }
        return PartFollowersResponse(
            followers = seen.mapNotNull { (row, name) ->
                name?.let { PartFollowerEntry(row.instructionId, it, row.mode, row.pinnedVersion) }
            },
            hidden = seen.count { it.second == null },
            failed = seen.mapNotNull { (row, name) ->
                if (name == null || row.failedCode == null) null else PartFollowerFailure(row.instructionId, name, row.failedCode)
            },
        )
    }

    suspend fun versionOf(instructionId: String, version: Int): com.genflowly.models.Instruction? =
        instructionRepository.getInstruction(instructionId, version, consistent = true)

    /**
     * Each of [partIds] as the newest version of [instructionId] that places it rendered it, without those
     * none places; none at all when [customerId] can't see the instruction.
     */
    suspend fun lastShown(customerId: String, instructionId: String, partIds: Set<String>): Map<String, FrozenPart> {
        if (latestRow(instructionId)?.let { roleOf(customerId, it) } == null) return emptyMap()
        return instructionRepository.lastShown(instructionId, partIds)
    }

    /** Every version of [instructionId], oldest first. */
    suspend fun allVersions(instructionId: String): List<com.genflowly.models.Instruction> =
        instructionRepository.listInstructionVersions(instructionId)

    /**
     * [current]'s next version as [authorId] commits it, [composed] from its
     * blocks, keeping its persona (the commit refreshes it after it answers:
     * [refreshPersonaAsync]). A shared instruction must pass the content rules.
     */
    suspend fun nextVersion(
        authorId: String,
        current: com.genflowly.models.Instruction,
        name: String,
        composed: InstructionComposer.Composed,
        version: Int,
    ): com.genflowly.models.Instruction {
        val text = composed.text
        val next = com.genflowly.models.Instruction(
            id = current.id,
            creator = current.creator,
            name = name.trim().ifBlank { null } ?: current.name.ifBlank { fallbackName(text) },
            instructions = text,
            version = version,
            icon = current.icon,
            color = current.color,
            tags = current.tags,
            category = current.category,
            blocks = composed.blocks,
            frozen = composed.frozen,
        )
        if (shareRepository.getSharesForEntity(current.id).isNotEmpty()) ensureInstructionIsShareable(current.id, next.name, text)
        return next
    }

    /** [nextVersion] of [text] alone: one text block. */
    suspend fun nextVersion(authorId: String, current: com.genflowly.models.Instruction, name: String, text: String, version: Int) =
        nextVersion(authorId, current, name, InstructionComposer.Composed(listOf(TextBlock(text)), emptyMap(), text), version)

    fun versionPut(instruction: com.genflowly.models.Instruction): TransactWriteItem = instructionRepository.instructionPut(instruction)

    /** Indexes [instruction] for search when [authorId] created it (see [createInstruction] for why). */
    fun indexVersion(authorId: String, instruction: com.genflowly.models.Instruction, bearerToken: String?) {
        if (bearerToken != null && instruction.creator == authorId) encodeInstructionAsync(authorId, instruction, bearerToken)
    }

    /** Indexes the parts [composed]'s new part boxes made, once the save that made them is done (see [PartService.indexVersion]). */
    fun indexNewParts(authorId: String, composed: InstructionComposer.Composed, bearerToken: String?) {
        composed.created.forEach { parts?.indexVersion(authorId, it, bearerToken) }
    }

    /**
     * Whether [customerId] may read [instructionId], which [creator] made: they
     * created it, it is a System instruction, or it is shared with them or with
     * everyone and no block stands between them and its creator.
     */
    suspend fun canRead(customerId: String, instructionId: String, creator: String): Boolean =
        creator == DynamoDBConstants.SYSTEM_GRAPH_OWNER || roleOf(customerId, instructionId, creator) != null

    /** [customerId]'s role on [instruction]; null when it isn't shared with them, or a block stands between them. */
    private suspend fun roleOf(customerId: String, instruction: com.genflowly.models.Instruction): ShareRole? =
        roleOf(customerId, instruction.id, instruction.creator)

    private suspend fun roleOf(customerId: String, instructionId: String, creator: String): ShareRole? {
        if (creator == customerId) return ShareRole.OWNER
        val shared = sharedUsersResolver.roleOn(instructionId, customerId) ?: return null
        if (customerId != PUBLIC_CUSTOMER_ID && blockService.isBlockedEitherWay(customerId, creator)) return null
        return if (shared == ShareRole.EDIT) ShareRole.EDIT else ShareRole.VIEW
    }

    /** The instruction's first line, without markdown markers, when nothing else names it. */
    private fun fallbackName(instruction: String): String =
        instruction.lineSequence()
            .map { it.trim().trimStart('#', '*', '-', '>', ' ').trimEnd('*') }
            .firstOrNull { it.isNotBlank() }
            ?.let { if (it.length > FALLBACK_NAME_CHARS) it.take(FALLBACK_NAME_CHARS - 1).trimEnd() + "…" else it }
            ?: "Untitled instruction"

    private fun ensureInstructionIsShareable(instructionId: String, name: String, text: String) {
        if (!contentFilter.isAllowed(name) || !contentFilter.isAllowed(text)) {
            logger.warn { "Refused shared instruction content on $instructionId: it breaks the content rules" }
            throw ContentBlockedException(ModerationMessage.CONTENT_BLOCKED)
        }
    }

    /**
     * What a caller can see, newest version of each, without the texts: their own, the ones shared with
     * them by name, and the public ones an answer has room for ([PublicItems]), with how many it hasn't.
     */
    private class Visible(
        val own: List<ItemHead>, val named: List<ItemHead>, val public: List<ItemHead>, val roles: Map<String, ShareRole>, val leftOut: Int,
    ) {
        val all: List<ItemHead> get() = own + named + public

        fun roleOf(id: String): ShareRole = roles[id] ?: ShareRole.VIEW
    }

    /**
     * What [customerId] can see: nothing of a blocked creator's, and their own and named ones never
     * among the public. A signed-out caller has no identity to have shares or blocks of.
     */
    private suspend fun visibleTo(customerId: String, gathering: ConversationReads.Gathering): Visible {
        val system = instructionRepository.headsBy(DynamoDBConstants.SYSTEM_GRAPH_OWNER).mapTo(HashSet()) { it.id }
        if (customerId == PUBLIC_CUSTOMER_ID) {
            val public = publicItems.select(system, emptySet(), { false }, instructionRepository::heads)
            gathering.take(public.heads.size * HeapWeight.HEAD_BYTES)
            return Visible(emptyList(), emptyList(), public.heads, emptyMap(), public.leftOut)
        }
        val own = instructionRepository.headsBy(customerId) { more -> gathering.take(more * HeapWeight.HEAD_BYTES) }
        val ownIds = own.mapTo(HashSet()) { it.id }
        val named = namedTo(customerId, ownIds, gathering)
        val hidden = blockService.relatedCustomerIds(customerId)
        val public = publicItems.select(system, hidden, { it.id in ownIds || it.id in named }, instructionRepository::heads)
        gathering.take(public.heads.size * HeapWeight.HEAD_BYTES)
        return Visible(
            own = own,
            named = instructionRepository.heads(named.keys).filter { it.creator !in hidden },
            public = public.heads,
            roles = named + ownIds.associateWith { ShareRole.OWNER },
            leftOut = public.leftOut,
        )
    }

    /** What is shared with [customerId] by name, with their role, but for their [own]. */
    private suspend fun namedTo(customerId: String, own: Set<String>, gathering: ConversationReads.Gathering): Map<String, ShareRole> {
        val named = HashMap<String, ShareRole>()
        shareRepository.itemsSharedWith(customerId, ID_PREFIX).collect { item ->
            if (item.id in own) return@collect
            gathering.take(HeapWeight.HEAD_BYTES)
            named[item.id] = if (item.role == ShareRole.EDIT) ShareRole.EDIT else ShareRole.VIEW
        }
        return named
    }

    /**
     * Runs [read] under [customerId]'s lease, everything it keeps counted ([ConversationReads.gather]);
     * past what one answer may take it is refused, INSTRUCTIONS_TOO_LARGE.
     */
    private suspend fun <T> gathered(customerId: String, read: suspend (ConversationReads.Gathering) -> T): T =
        reads.gather(customerId, tooLarge = { ListRefusedException(InstructionMessage.INSTRUCTIONS_TOO_LARGE) }, read = read)

    /** [rows], each counted and with the caller's role on it, in [into]. */
    private suspend fun Flow<com.genflowly.models.Instruction>.gatherInto(
        into: MutableList<Pair<com.genflowly.models.Instruction, ShareRole>>, gathering: ConversationReads.Gathering, roleOf: (String) -> ShareRole,
    ) = collect { row ->
        gathering.take(HeapWeight.ofInstruction(row))
        into += row to roleOf(row.id)
    }

    /** As much of [heads], publicly shared, as an answer has room for after what it holds in [into]. Answers how many it left out. */
    private suspend fun gatherPublic(
        heads: List<ItemHead>, into: MutableList<Pair<com.genflowly.models.Instruction, ShareRole>>, gathering: ConversationReads.Gathering,
    ): Int {
        val room = publicItems.Room()
        var leftOut = 0
        instructionRepository.rowsOf(heads).collect { row ->
            val weight = HeapWeight.ofInstruction(row)
            if (room.takes(row.creator, weight) && gathering.takeIfRoom(weight)) into += row to ShareRole.VIEW else leftOut++
        }
        return leftOut
    }

    /** The whole latest version of everything [customerId] can see, with their role on it, by id; with [everyVersion], all versions of their own, newest first. */
    private suspend fun accessibleInstructions(
        customerId: String, everyVersion: Boolean = false,
    ): List<Pair<com.genflowly.models.Instruction, ShareRole>> {
        val visible = gathered(customerId) { visibleTo(customerId, it) }
        val (rows, leftOut) = gathered(customerId) { gathering ->
            val rows = mutableListOf<Pair<com.genflowly.models.Instruction, ShareRole>>()
            // Their own come from the table: a cached copy may lack its persona, and a backfill would make it again.
            val own = if (everyVersion) instructionRepository.versionsBy(customerId) else instructionRepository.rowsOf(visible.own, fresh = true)
            own.gatherInto(rows, gathering) { ShareRole.OWNER }
            instructionRepository.rowsOf(visible.named).gatherInto(rows, gathering, visible::roleOf)
            rows to gatherPublic(visible.public, rows, gathering)
        }
        publicItems.countLeftOut(visible.leftOut + leftOut)
        return rows.sortedWith(compareBy<Pair<com.genflowly.models.Instruction, ShareRole>> { it.first.id }.thenByDescending { it.first.version })
    }

    /** [rows] as [customerId] gets them, each with its part boxes. */
    private suspend fun responsesOf(customerId: String, rows: List<Pair<com.genflowly.models.Instruction, ShareRole>>): List<InstructionResponse> {
        val seen = readerOf(customerId, rows.map { it.first })
        return rows.map { (row, role) -> responseOf(row, role, customerId, seen) }
    }

    /**
     * Every version of the customer's own and the latest of the others they can see, by id and newest
     * first, the latest of each with its part boxes: the list before it went latest-only. Only
     * developer keys ask for it.
     */
    suspend fun getCustomerInstructions(customerId: String): GetCustomerInstructionListResponse = reads.leased(customerId) {
        val rows = accessibleInstructions(customerId, everyVersion = customerId != PUBLIC_CUSTOMER_ID)
        val latest = rows.distinctBy { it.first.id }
        val described = responsesOf(customerId, latest).associateBy { it.id }
        GetCustomerInstructionListResponse(
            instructions = rows.map { (row, role) -> described.getValue(row.id).takeIf { it.version == (row.version ?: 1) } ?: responseOf(row, role) }
        )
    }

    /**
     * The latest version of each instruction the customer can see, newest
     * first, with their own use of it, their draft of it and its part boxes;
     * their new instructions that are only a draft come first, as version 0.
     */
    suspend fun listInstructions(customerId: String): GetCustomerInstructionListResponse = reads.leased(customerId) {
        val latest = responsesOf(customerId, accessibleInstructions(customerId).sortedByDescending { it.first.createdAt.orEmpty() })
        if (customerId == PUBLIC_CUSTOMER_ID) return@leased GetCustomerInstructionListResponse(latest)
        val usage = try {
            instructionRepository.getInstructionUsages(customerId)
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (e: Exception) {
            logger.warn(e) { "Couldn't read the instruction usage of $customerId; the list goes without it" }
            emptyMap()
        }
        val drafts = versions?.draftInfos(VersionedType.INSTRUCTION, customerId).orEmpty()
        val listed = latest.mapTo(HashSet()) { it.id }
        val unpublished = gathered(customerId) { gathering ->
            drafts.filter { (id, draft) -> draft.baseVersion == 0 && id !in listed }.keys
                .mapNotNull { id -> versions?.getDraft(VersionedType.INSTRUCTION, id, customerId, consistent = true)?.let { unpublishedResponse(customerId, id, it, gathering) } }
        }.sortedByDescending { it.draft?.updatedAt }
        val rows = latest.map { row ->
            row.copy(
                usageCount = usage[row.id]?.count ?: 0,
                lastUsedAt = usage[row.id]?.lastUsedAt,
                draft = drafts[row.id],
            )
        }
        GetCustomerInstructionListResponse(instructions = unpublished + rows)
    }

    /** A new instruction that is only [customerId]'s [draft], as version 0. */
    private suspend fun unpublishedResponse(
        customerId: String, id: String, draft: EntityVersionRepository.DraftRow, gathering: ConversationReads.Gathering,
    ): InstructionResponse? {
        val snapshot = runCatching { InstructionSnapshot.from(jsonParser.parseToJsonElement(draft.snapshot)) }.getOrNull() ?: return null
        val text = InstructionRenderer.render(snapshot.content)
        gathering.take(HeapWeight.ofInstruction(com.genflowly.models.Instruction(id, customerId, snapshot.name, text, blocks = snapshot.content)))
        return InstructionResponse(
            id = id,
            version = 0,
            name = snapshot.name,
            instruction = text,
            role = ShareRole.OWNER,
            blocks = snapshot.content,
            parts = composer.describe(customerId, snapshot.content, emptyMap()),
            draft = DraftInfo(draft.baseVersion, draft.updatedAt),
        )
    }

    /**
     * The latest version of every System instruction and every public one the
     * customer can see, newest first, with its blocks and part boxes: the
     * starting points of a new instruction.
     */
    suspend fun templates(customerId: String): GetCustomerInstructionListResponse = reads.leased(customerId) {
        val signedOut = customerId == PUBLIC_CUSTOMER_ID
        val hidden = if (signedOut) emptySet() else blockService.relatedCustomerIds(customerId)
        val (counted, roles, public) = gathered(customerId) { gathering ->
            val system = instructionRepository.headsBy(DynamoDBConstants.SYSTEM_GRAPH_OWNER)
            val systemIds = system.mapTo(HashSet()) { it.id }
            val roles = if (signedOut) emptyMap() else namedTo(customerId, emptySet(), gathering)
            // The caller's own and the ones they were given by name count as in their list, not as the public's.
            val public = publicItems.select(
                emptySet(), hidden, { it.id in systemIds || it.id in roles || it.sharedBy == customerId }, instructionRepository::heads,
            )
            gathering.take((system.size + public.heads.size + public.apart.size) * HeapWeight.HEAD_BYTES)
            val apart = instructionRepository.heads(public.apart.map { it.id }.filter { it !in systemIds })
            Triple((system + apart).filter { it.creator !in hidden }, roles, public)
        }
        val (rows, leftOut) = gathered(customerId) { gathering ->
            val rows = mutableListOf<Pair<com.genflowly.models.Instruction, ShareRole>>()
            instructionRepository.rowsOf(counted).collect { row ->
                gathering.take(HeapWeight.ofInstruction(row))
                rows += row to if (row.creator == customerId) ShareRole.OWNER else roles[row.id] ?: ShareRole.VIEW
            }
            rows to gatherPublic(public.heads, rows, gathering)
        }
        publicItems.countLeftOut(public.leftOut + leftOut)
        GetCustomerInstructionListResponse(responsesOf(customerId, rows.sortedByDescending { it.first.createdAt.orEmpty() }))
    }

    /** The latest version of everything [customerId] can see, newest version number first, without part boxes. */
    suspend fun getLatestCustomerInstructions(customerId: String): List<InstructionResponse> = reads.leased(customerId) {
        accessibleInstructions(customerId).sortedByDescending { it.first.version ?: 1 }.map { (row, role) -> responseOf(row, role) }
    }

    /**
     * Search over the latest version of every instruction the customer can
     * access — owned AND shared/SYSTEM. Semantic hits come from the vector
     * index (instruction text, name, category and tags are all embedded),
     * ordered by similarity. Each instruction is indexed exactly once, under
     * its creator; visibility is enforced at query time by sending the
     * accessible instruction ids as the index's allow-list, so sharing and
     * unsharing take effect on the next search with no index writes. The
     * index's search is hybrid (UA-637): words and vectors over the same
     * chunks, fused, so a customer without an embedding key still searches
     * by words. Hits are hydrated back from the accessible-latest set —
     * content always comes from DDB, and only an instruction whose current
     * text answers the query is a result ([IndexHits]). A blank query returns
     * all latest instructions. An index that couldn't be searched is an error,
     * never an empty answer.
     */
    suspend fun searchInstructions(customerId: String, query: String): GetCustomerInstructionListResponse = reads.leased(customerId) {
        val q = query.trim()
        if (q.isEmpty()) {
            val latest = accessibleInstructions(customerId).sortedByDescending { it.first.version ?: 1 }
            return@leased GetCustomerInstructionListResponse(responsesOf(customerId, latest))
        }

        val visible = gathered(customerId) { visibleTo(customerId, it) }
        val searched = visible.all.map { it.id }
        val found = retrievalServerClient.found(
            customerId,
            q,
            limit = SEMANTIC_SEARCH_TOP_N,
            types = listOf("instructions"),
            allowedFrom = mapOf("instructions" to visible.all.groupBy({ it.creator }, { it.id }))
        )
        val searchedIds = searched.toSet()
        val roles = HashMap<String, ShareRole>()
        val rows = gathered(customerId) { gathering ->
            val answering = found.shown(SEMANTIC_SEARCH_TOP_N) { hits ->
                val hitOf = hits.filter { it.key in searchedIds }.associateBy { it.key }
                // The engine can take seconds: what may be shown, and which text is the newest, is read after it.
                val heads = instructionRepository.heads(hitOf.keys, consistent = true).associateBy { it.id }
                roles += rolesNow(customerId, heads.values, shareRepository, blockService)
                instructionRepository.rowsOf(hitOf.keys.filter { it in roles }.mapNotNull { heads[it] }).mapNotNull { row ->
                    hitOf.getValue(row.id).answeredBy(row.currentText()) { row }
                }
            }
            mutableListOf<Pair<com.genflowly.models.Instruction, ShareRole>>().also { answering.gatherInto(it, gathering, roles::getValue) }
        }
        GetCustomerInstructionListResponse(responsesOf(customerId, rows), found.mode, customerEntitlementService.searchNotice(customerId, found.mode)?.name)
    }

    /**
     * The latest versions of the customer's most-recently-used instructions,
     * ordered by recency. Instructions the customer can no longer access
     * (deleted or unshared) are silently dropped.
     */
    suspend fun getRecentlyUsedInstructions(customerId: String, limit: Int): GetCustomerInstructionListResponse = reads.leased(customerId) {
        val heads = instructionRepository.heads(instructionRepository.getRecentlyUsedInstructionIds(customerId, limit))
        val roles = heads.mapNotNull { head -> roleOf(customerId, head.id, head.creator)?.let { head.id to it } }.toMap()
        val rows = gathered(customerId) { gathering ->
            mutableListOf<Pair<com.genflowly.models.Instruction, ShareRole>>()
                .also { instructionRepository.rowsOf(heads.filter { head -> head.id in roles }).gatherInto(it, gathering, roles::getValue) }
        }
        GetCustomerInstructionListResponse(rows.map { (row, role) -> responseOf(row, role) })
    }

    /**
     * Shares [instructionId] as [SharePolicy] allows [sharedByCustomerId]: its
     * creator, or a collaborator adding people as VIEW. A person not shared
     * with yet must be one the sharer may name ([SharedUsersResolver.mayShareWith]),
     * else it is refused as a block is.
     */
    suspend fun shareInstruction(instructionId: String, targetCustomerId: String, sharedByCustomerId: String, role: ShareRole) {
        SharePolicy.requireGrantable(role)
        val instruction = sharedRow(instructionId) ?: throw InstructionForbiddenException(InstructionMessage.INSTRUCTION_SHARE_FORBIDDEN)
        val shares = shareRepository.getShareRowsForEntity(instructionId)
        val isOwner = instruction.creator == sharedByCustomerId
        if (!isOwner && !isCollaborator(shares, sharedByCustomerId)) {
            throw InstructionForbiddenException(InstructionMessage.INSTRUCTION_SHARE_FORBIDDEN)
        }
        blockService.ensureNotBlocked(sharedByCustomerId, targetCustomerId)
        blockService.ensureNotBlocked(instruction.creator, targetCustomerId)
        val existing = shares.find { it.sharedWith == targetCustomerId }
        when (SharePolicy.grant(sharedByCustomerId, isOwner, targetCustomerId, role, existing)) {
            SharePolicy.Grant.UNCHANGED -> return
            SharePolicy.Grant.REFUSED -> throw InstructionForbiddenException(InstructionMessage.INSTRUCTION_SHARE_FORBIDDEN)
            SharePolicy.Grant.WRITE -> Unit
        }
        if (existing == null) {
            if (!sharedUsersResolver.mayShareWith(sharedByCustomerId, targetCustomerId)) throw UserBlockedException()
            ensureInstructionIsShareable(instructionId, instruction.name, instruction.instructions)
        }
        shareRepository.shareEntityWithCustomer(instructionId, targetCustomerId, sharedByCustomerId, role)
        changed(instructionId, instruction.creator)
    }

    /**
     * Takes [targetCustomerId] off [instructionId], as [SharePolicy.mayRevoke] allows [sharedByCustomerId].
     * Anyone may leave any id, so leaving has others read again only when there was a share.
     */
    suspend fun unshareInstruction(instructionId: String, targetCustomerId: String, sharedByCustomerId: String) {
        if (targetCustomerId != sharedByCustomerId) {
            val instruction = sharedRow(instructionId) ?: throw InstructionForbiddenException(InstructionMessage.INSTRUCTION_SHARE_FORBIDDEN)
            val shares = shareRepository.getShareRowsForEntity(instructionId)
            val isOwner = instruction.creator == sharedByCustomerId
            val isCollaborator = !isOwner && isCollaborator(shares, sharedByCustomerId)
            val existing = shares.find { it.sharedWith == targetCustomerId }
            if (!SharePolicy.mayRevoke(sharedByCustomerId, isOwner, isCollaborator, targetCustomerId, existing)) {
                throw InstructionForbiddenException(InstructionMessage.INSTRUCTION_SHARE_FORBIDDEN)
            }
        }
        val ended = shareRepository.unshareEntityWithCustomer(instructionId, targetCustomerId)
        if (ended || targetCustomerId != sharedByCustomerId) changed(instructionId, also = listOf(targetCustomerId))
    }

    /** The latest row of [instructionId], whose creator owns its shares. */
    private suspend fun sharedRow(instructionId: String): com.genflowly.models.Instruction? =
        instructionRepository.getLatestInstructionVersion(instructionId)?.let { instructionRepository.getInstruction(instructionId, it) }

    /** Whether [shares] give [customerId] EDIT directly: a public link makes no collaborator. */
    private fun isCollaborator(shares: List<com.genflowly.repository.ShareRow>, customerId: String): Boolean =
        shares.any { it.sharedWith == customerId && it.role == ShareRole.EDIT }

    private fun editForbidden(customerId: String, instructionId: String) = InstructionForbiddenException(
        InstructionMessage.INSTRUCTION_EDIT_FORBIDDEN,
        params("customerId" to customerId, "instructionId" to instructionId)
    )

    /**
     * Who [instructionId] is shared with: everyone for its creator, for an editor the people
     * [SharedUsersResolver] lets them see; nobody for one [customerId] can't read, as for one
     * that doesn't exist.
     */
    suspend fun getSharedUsersForInstruction(customerId: String, instructionId: String): List<com.genflowly.models.CustomerProfile> {
        val instruction = readable.head(customerId, instructionId) ?: return emptyList()
        if (instruction.creator == customerId) return sharedUsersResolver.getUsersWithSharedEntity(instructionId)
        if (sharedUsersResolver.roleOn(instructionId, customerId) != ShareRole.EDIT) throw editForbidden(customerId, instructionId)
        return sharedUsersResolver.getUsersWithSharedEntityFor(customerId, instructionId)
    }

    /**
     * Deletes every version of [instructionId] for everyone, so only its creator may; the people it's
     * shared with can merely un-share. One [customerId] can't read answers as one that's already gone.
     */
    suspend fun deleteInstruction(customerId: String, instructionId: String) {
        val instruction = readable.head(customerId, instructionId)
        if (instruction != null) {
            if (instruction.creator == customerId) {
                keyWrites?.requireMayDelete(customerId, VersionedType.INSTRUCTION, instructionId)
                // Reports on it lose its text first, so a failure here fails the delete and a retry redoes both.
                purge?.scrubReportsOn(instructionId)
                removing(customerId, instructionId) { instructionRepository.deleteInstruction(instructionId); true }
            } else {
                throw SecurityException("Customer $customerId does not own instruction $instructionId or it does not exist")
            }
        } else if (readers.toldOf(instructionId, customerId) && latestRow(instructionId) == null) {
            // What is left of a deletion that stopped after the instruction was gone: nobody loses anything by it.
            removing(customerId, instructionId) { true }
        }
    }

    /**
     * Takes back the instruction [instructionId], which [customerId] just made for something that then
     * couldn't be stored. One changed since stays: somebody uses it. Called again after it failed, it
     * finishes what is left of one that is gone already.
     */
    suspend fun takeBack(customerId: String, instructionId: String) {
        removing(customerId, instructionId) {
            instructionRepository.deleteUnchanged(customerId, instructionId) || instructionRepository.getLatestInstructionVersion(instructionId, consistent = true) == null
        }
    }

    /**
     * Removes [creator]'s instruction [instructionId] by [delete], then what it leaves: its versions, its
     * parts' followers, its embeddings and its shares, last of the rows: they say who is to be told of it. All of it stays when [delete] answers false.
     */
    private suspend fun removing(creator: String, instructionId: String, delete: suspend () -> Boolean) {
        val gone = index.deleting(creator, IndexKind.INSTRUCTION, instructionId) { readers.removing(instructionId, creator) {
            delete().also { gone ->
                if (gone) {
                    versions?.deleteItem(VersionedType.INSTRUCTION, instructionId)
                    followers?.deleteForInstruction(instructionId)
                    shareRepository.getSharesForEntity(instructionId).forEach { (sharedWith, _) -> shareRepository.unshareEntityWithCustomer(instructionId, sharedWith) }
                }
            }
        } }
        if (!gone) return
        // Hard-delete its embeddings asynchronously (same fire-and-forget
        // convention as notes); a failure leaves orphaned vectors but
        // never blocks or fails the delete itself.
        appScope.launch {
            try {
                retrievalServerClient.deleteInstructionVectors(creator, instructionId)
            } catch (e: Exception) {
                logger.error(e) { "Error deleting vectors for instruction $instructionId" }
            }
        }
    }

    /**
     * Tracks instruction (persona) usage strictly per (customerId, instructionId) pair,
     * counting each unique (conversationId, instructionId) combination at most once.
     * Any failure is swallowed with a warning so it never disrupts the generate-text flow.
     */
    suspend fun trackInstructionUsage(
        customerId: String,
        conversationId: String,
        instructionId: String
    ) {
        try {
            val isNew = instructionRepository.markInstructionUsageSeenIfNew(
                customerId, conversationId, instructionId
            )
            if (isNew) {
                val now = java.time.Instant.now().toString()
                instructionRepository.incrementInstructionUsage(customerId, instructionId, now)
            }
        } catch (e: Exception) {
            logger.warn { "Failed to track instruction usage for instructionId=$instructionId customerId=$customerId: ${e.message}" }
        }
    }

    suspend fun generateInstructionPersona(
        instructionText: String,
        customerId: String
    ): GeneratedPersona {

        val categoryJson = Json.encodeToString(com.genflowly.PERSONA_CATEGORIES)

        val agent = agentResolutionService.resolve(RequestType.INSTRUCTION_PERSONA, customerId)

        // Persona generation runs on the CUSTOMER's API keys (their
        // prioritized vendor/model configs, or keyed-vendor fallbacks),
        // trying providers in priority order. A JSON parse failure also
        // counts as a generation failure and moves on to the next provider.
        return generationAgentExecutor.executeWithCustomerFailover(
            agent = agent,
            variables = mapOf(
                "categoryJson" to categoryJson,
                "instructionText" to instructionText
            ),
            customerId = customerId,
            conversationId = "instruction-creation",
            operationName = "persona-generation",
            responseSchema = PERSONA_SCHEMA
        ) { responseText ->
            // Structured output makes the response guaranteed JSON; the brace
            // extraction only remains for providers that degrade to raw text.
            runCatching { jsonParser.decodeFromString<GeneratedPersona>(responseText.trim()) }
                .getOrElse {
                    val jsonString = responseText.substringAfter("{").substringBeforeLast("}")
                    jsonParser.decodeFromString("{$jsonString}")
                }
        }
    }

    /**
     * Generates, after the answer, the persona of each of [customerId]'s own [instructionsToCheck] that has
     * no icon or category. One they only see is its maker's to change. Only the persona is stored, and only on
     * a version that still exists: the call takes long enough for the instruction to be deleted meanwhile, and
     * `createdAt` is what the sync compares a Mac's edit with. One runs per customer at a time, and after a
     * failed generation none until [holds] lets go; without a key or an agent no vendor is asked,
     * so the sign-in after one is added generates at once.
     */
    fun backfillInstructionsAsync(
        customerId: String,
        instructionsToCheck: List<InstructionResponse>
    ) {
        // Their ids only: generating takes a while, and the texts would stay in memory with it.
        val missing = instructionsToCheck
            .filter { it.role == ShareRole.OWNER && (it.icon == null || it.category == null) }
            .map { it.id to it.version }
        if (missing.isEmpty() || holds.isBackfillPaused(customerId) || !backfilling.add(customerId)) return
        appScope.launch {
            try {
                for ((id, version) in missing) {
                    val text = instructionRepository.getInstruction(id, version)?.takeIf { it.creator == customerId }?.instructions ?: continue
                    instructionRepository.updatePersona(id, version, generateInstructionPersona(text, customerId))
                    changed(id, customerId)
                    logger.info { "AI backfilled instruction $id for $customerId" }
                }
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (e: NoCustomerAIKeyException) {
                logger.info { "No AI backfill for customer $customerId: ${e.message}" }
            } catch (e: RequestAgentUnresolvedException) {
                logger.warn { "No AI backfill for customer $customerId: ${e.message}" }
            } catch (e: Exception) {
                holds.pauseBackfill(customerId)
                logger.error(e) { "Failed AI backfill for customer $customerId" }
            }
        }.invokeOnCompletion { backfilling.remove(customerId) }
    }

    companion object {
        private val jsonParser = Json { ignoreUnknownKeys = true }

        // Chunk hits collapse to one entry per instruction, so a modest
        // fan-out is enough to cover the accessible set.
        private const val SEMANTIC_SEARCH_TOP_N = 25
        private const val ID_PREFIX = "INS-"
        private const val FALLBACK_NAME_CHARS = 60

        /** JSON Schema for [GeneratedPersona] — vendor-enforced during persona generation. */
        private val PERSONA_SCHEMA: JsonObject = buildJsonObject {
            put("type", "object")
            put("description", "Persona metadata for a system instruction.")
            putJsonObject("properties") {
                putJsonObject("name") { put("type", "string") }
                putJsonObject("icon") { put("type", "string") }
                putJsonObject("color") { put("type", "string") }
                putJsonObject("category") { put("type", "string") }
                putJsonObject("tags") {
                    put("type", "array")
                    putJsonObject("items") { put("type", "string") }
                }
            }
            putJsonArray("required") {
                add("name"); add("icon"); add("color"); add("category"); add("tags")
            }
            put("additionalProperties", false)
        }
    }
}
