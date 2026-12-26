package com.genflowly.service

import com.genflowly.messages.HasServerMessage
import com.genflowly.messages.InstructionMessage
import com.genflowly.messages.ModerationMessage
import com.genflowly.messages.ServerMessage
import com.genflowly.messages.params
import com.genflowly.messages.requireInput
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
import com.genflowly.models.api.DraftInfo
import com.genflowly.models.api.PartFollowerEntry
import com.genflowly.models.api.PartFollowerFailure
import com.genflowly.models.api.PartFollowersResponse
import com.genflowly.repository.CacheVersionRepository
import com.genflowly.models.api.InstructionResponse
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.InstructionRepository
import com.genflowly.repository.ShareRepository
import java.util.UUID
import com.genflowly.utils.PARALLEL_READS
import com.genflowly.utils.mapConcurrently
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
) {
    private val composer = InstructionComposer(parts)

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

    /** The latest row of each of [ids] that exists, in [ids]' order, [PARALLEL_READS] at a time. */
    private suspend fun latestRows(ids: Collection<String>): List<com.genflowly.models.Instruction> =
        ids.mapConcurrently(PARALLEL_READS) { id ->
            instructionRepository.getLatestInstructionVersion(id)?.let { instructionRepository.getInstruction(id, it) }
        }.filterNotNull()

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
     * commits its next version through the versioning system.)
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
        val latestOfExisting = existingInstructionId?.let { instructionRepository.getLatestInstructionVersion(it) }
        val instructionId = if (existingInstructionId != null && latestOfExisting == null) existingInstructionId else newId()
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

        val copied = existingInstructionId != null && latestOfExisting != null
        val firstRow = VersionRow(
            version = version,
            ownerId = creator,
            authorId = customerId,
            createdAt = java.time.Instant.now().toString(),
            reason = (if (copied) VersionReason.FORKED else reason).name,
            details = if (copied) mapOf("forkedFrom" to existingInstructionId!!, "forkedFromVersion" to latestOfExisting.toString()) else emptyMap(),
            snapshot = InstructionSnapshot.of(newInstruction).toJson().toString(),
        )
        if (composed != null && versions != null) {
            val writes = composed.writes + instructionRepository.instructionPut(newInstruction) +
                versions.versionPut(VersionedType.INSTRUCTION, instructionId, firstRow) +
                followerChanges(instructionId, emptyList(), composed.blocks)
            check(versions.transact(writes, "create $instructionId")) { "Instruction $instructionId exists already" }
        } else {
            instructionRepository.saveInstruction(newInstruction)
            versions?.putVersionIfAbsent(VersionedType.INSTRUCTION, instructionId, firstRow)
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

    fun newId(): String = "INS-${UUID.randomUUID()}"

    /** The instruction [customerId] made from the Mac's [clientId], if a push made one. */
    suspend fun idForClient(customerId: String, clientId: String): String? =
        instructionRepository.getInstructionsByCreator(customerId).firstOrNull { it.syncClientId == clientId }?.id

    /** The Mac's id [instructionId] was made from, if a push made it. */
    suspend fun clientIdOf(instructionId: String): String? = instructionRepository.getInstruction(instructionId, 1)?.syncClientId

    /**
     * The latest version of every instruction [customerId] made or has
     * shared with them by name, with their role: what their Mac keeps. Public
     * ones and those of blocked creators are left out.
     */
    suspend fun syncedInstructions(customerId: String): List<Pair<com.genflowly.models.Instruction, ShareRole>> {
        val owned = instructionRepository.getInstructionsByCreator(customerId)
            .groupBy { it.id }.values.map { rows -> rows.maxBy { it.version ?: 1 } to ShareRole.OWNER }
        val shared = shareRepository.getSharedEntityIdsForCustomer(customerId, "INS-")
        val hidden = if (shared.isEmpty()) emptySet() else blockService.relatedCustomerIds(customerId)
        val ownedIds = owned.map { it.first.id }.toSet()
        return owned + shared.filter { it.first !in ownedIds }.mapNotNull { (id, role) ->
            latestRow(id)?.takeIf { it.creator !in hidden && it.creator != customerId }?.let { it to role }
        }
    }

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
                if (customerEntitlementService.getOrNull(customerId)?.canIndex == false) return@launch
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
            instructionRepository.getLatestInstructionVersion(id)?.let { instructionRepository.getInstruction(id, it) }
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
     * [instructionId] has a new version, a new share or is gone: its owner
     * ([creator], read when not given), everyone it's shared with and [also]
     * read their instructions again (the System counter for PUBLIC and
     * System), their Macs on their next sync pull.
     */
    suspend fun changed(instructionId: String, creator: String? = null, also: Collection<String> = emptyList()) {
        if (cacheVersions == null && syncChanges == null) return
        val sharedWith = try {
            shareRepository.getSharesForEntity(instructionId).map { it.first }
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (e: Exception) {
            logger.error(e) { "Couldn't read who $instructionId is shared with; their instructions may stay stale" }
            emptyList()
        }
        val everyone = listOfNotNull(creator ?: latestRow(instructionId)?.creator) + sharedWith + also
        cacheVersions?.bumpFor(CacheVersionRepository.Resource.INSTRUCTIONS, null, everyone)
        syncChanges?.mark(everyone.filter { it != PUBLIC_CUSTOMER_ID && it != DynamoDBConstants.SYSTEM_GRAPH_OWNER }, BuildSyncService.INSTRUCTIONS, instructionId)
    }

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
     * Whether [customerId] may read [instruction]: they created it, it is a
     * System instruction, or it is shared with them or with everyone and no
     * block stands between them and its creator.
     */
    suspend fun canRead(customerId: String, instruction: com.genflowly.models.Instruction): Boolean =
        instruction.creator == DynamoDBConstants.SYSTEM_GRAPH_OWNER || roleOf(customerId, instruction) != null

    /** [customerId]'s role on [instruction]; null when it isn't shared with them, or a block stands between them. */
    private suspend fun roleOf(customerId: String, instruction: com.genflowly.models.Instruction): ShareRole? {
        if (instruction.creator == customerId) return ShareRole.OWNER
        val sharedUsers = sharedUsersResolver.getUsersWithSharedEntity(instruction.id)
        val specificShare = sharedUsers.find { it.customerId == customerId }
        val publicShare = sharedUsers.find { it.customerId == PUBLIC_CUSTOMER_ID }
        if ((specificShare ?: publicShare) == null) return null
        if (customerId != PUBLIC_CUSTOMER_ID && blockService.isBlockedEitherWay(customerId, instruction.creator)) return null
        // The public share is read-only whatever its row says (SharePolicy grants it VIEW only).
        return if (specificShare?.role == ShareRole.EDIT) ShareRole.EDIT else ShareRole.VIEW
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

    /** Every version the customer can access, the latest of each with its part boxes: the list before it went latest-only. */
    suspend fun getCustomerInstructions(customerId: String): GetCustomerInstructionListResponse =
        GetCustomerInstructionListResponse(instructions = accessibleInstructions(customerId, withParts = true).map { it.second })

    /**
     * The latest version of each instruction the customer can see, newest
     * first, with their own use of it, their draft of it and its part boxes;
     * their new instructions that are only a draft come first, as version 0.
     */
    suspend fun listInstructions(customerId: String): GetCustomerInstructionListResponse {
        val latest = latestOf(accessibleInstructions(customerId, withParts = true))
        if (customerId == PUBLIC_CUSTOMER_ID) return GetCustomerInstructionListResponse(latest)
        val usage = try {
            instructionRepository.getInstructionUsages(customerId)
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (e: Exception) {
            logger.warn(e) { "Couldn't read the instruction usage of $customerId; the list goes without it" }
            emptyMap()
        }
        val drafts = versions?.let { it.getDrafts(VersionedType.INSTRUCTION, it.draftIdsOf(customerId, VersionedType.INSTRUCTION), customerId) }.orEmpty()
        val listed = latest.map { it.id }.toSet()
        val unpublished = drafts.filter { (id, draft) -> draft.baseVersion == 0 && id !in listed }
            .mapNotNull { (id, draft) -> unpublishedResponse(customerId, id, draft) }
            .sortedByDescending { it.draft?.updatedAt }
        val rows = latest.map { row ->
            row.copy(
                usageCount = usage[row.id]?.count ?: 0,
                lastUsedAt = usage[row.id]?.lastUsedAt,
                draft = drafts[row.id]?.let { DraftInfo(it.baseVersion, it.updatedAt) },
            )
        }
        return GetCustomerInstructionListResponse(instructions = unpublished + rows)
    }

    /** A new instruction that is only [customerId]'s [draft], as version 0. */
    private suspend fun unpublishedResponse(customerId: String, id: String, draft: EntityVersionRepository.DraftRow): InstructionResponse? {
        val snapshot = runCatching { InstructionSnapshot.from(jsonParser.parseToJsonElement(draft.snapshot)) }.getOrNull() ?: return null
        return InstructionResponse(
            id = id,
            version = 0,
            name = snapshot.name,
            instruction = InstructionRenderer.render(snapshot.content),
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
    suspend fun templates(customerId: String): GetCustomerInstructionListResponse {
        val hidden = if (customerId == PUBLIC_CUSTOMER_ID) emptySet() else blockService.relatedCustomerIds(customerId)
        val system = instructionRepository.getInstructionsByCreator(DynamoDBConstants.SYSTEM_GRAPH_OWNER)
            .groupBy { it.id }.values.map { rows -> rows.maxBy { it.version ?: 1 } }
        val systemIds = system.map { it.id }.toSet()
        val public = latestRows(
            shareRepository.getSharedEntityIdsForCustomer(PUBLIC_CUSTOMER_ID, "INS-").map { it.first }.filter { it !in systemIds }.distinct()
        )
        val shown = (system + public).filter { it.creator !in hidden }.sortedByDescending { it.createdAt.orEmpty() }
        val seen = readerOf(customerId, shown)
        return GetCustomerInstructionListResponse(
            instructions = shown.map { row -> responseOf(row, roleOf(customerId, row) ?: ShareRole.VIEW, customerId, seen) }
        )
    }

    private fun latestOf(rows: List<Pair<com.genflowly.models.Instruction, InstructionResponse>>): List<InstructionResponse> =
        rows.groupBy { it.first.id }.values
            .map { versions -> versions.maxBy { it.second.version } }
            .sortedByDescending { it.first.createdAt.orEmpty() }
            .map { it.second }

    /** Every accessible version, sorted by id and version desc, with the stored row it came from; [withParts]: the latest of each with its part boxes. */
    private suspend fun accessibleInstructions(
        customerId: String,
        withParts: Boolean = false,
    ): List<Pair<com.genflowly.models.Instruction, InstructionResponse>> {
        val ownedInstructions = instructionRepository.getInstructionsByCreator(customerId)

        // A signed-out reader has no shares of their own: PUBLIC's rows are the public set below.
        val sharedInstructionIds = if (customerId == PUBLIC_CUSTOMER_ID) emptyList()
            else shareRepository.getSharedEntityIdsForCustomer(customerId, "INS-")
        val publicInstructionIds = shareRepository.getSharedEntityIdsForCustomer("PUBLIC", "INS-")

        val roleMap = mutableMapOf<String, ShareRole>()
        // A public share is read-only whatever an old row says (SharePolicy grants PUBLIC VIEW only).
        publicInstructionIds.forEach { (id, _) -> roleMap[id] = ShareRole.VIEW }
        sharedInstructionIds.forEach { (id, role) ->
            if (role == ShareRole.EDIT || !roleMap.containsKey(id)) {
                roleMap[id] = role
            }
        }

        // A signed-out viewer has no identity to check, so public instructions stay listed for them.
        val hiddenCreators = if (customerId == PUBLIC_CUSTOMER_ID || roleMap.isEmpty()) emptySet()
            else blockService.relatedCustomerIds(customerId)

        val sharedInstructions = latestRows(roleMap.keys).filter { it.creator !in hiddenCreators }

        val allInstructions = (ownedInstructions + sharedInstructions).distinctBy { it.id to it.version }
        val latest = allInstructions.groupBy { it.id }.mapValues { (_, rows) -> rows.maxOf { it.version ?: 1 } }
        val seen = if (withParts) readerOf(customerId, allInstructions.filter { (it.version ?: 1) == latest[it.id] }) else null

        // Return all versions, sorted by ID and version desc; the latest of each with its part boxes.
        return allInstructions.sortedWith(
            compareBy<com.genflowly.models.Instruction> { it.id }.thenByDescending { it.version }
        ).map { instruction ->
            val role = if (instruction.creator == customerId) ShareRole.OWNER else roleMap[instruction.id] ?: ShareRole.VIEW
            val isLatest = (instruction.version ?: 1) == latest[instruction.id]
            instruction to responseOf(instruction, role, customerId.takeIf { withParts && isLatest }, seen)
        }
    }

    suspend fun getLatestCustomerInstructions(customerId: String): List<InstructionResponse> {
        val response = GetCustomerInstructionListResponse(instructions = accessibleInstructions(customerId).map { it.second })

        // Group by ID and find max version for each
        return response.instructions
            .groupBy { it.id }
            .mapValues { (_, versions) ->
                versions.maxByOrNull { it.version }
            }
            .values
            .filterNotNull()
            .sortedByDescending { it.version }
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
     * content always comes from DDB; the index knows only chunk text and
     * keys. A blank query returns all latest instructions. A customer without
     * a vector DB gets [com.genflowly.providers.SearchNotConfiguredException]
     * before anything is searched; other index failures propagate to the caller.
     */
    suspend fun searchInstructions(customerId: String, query: String): GetCustomerInstructionListResponse {
        val latestRows = accessibleInstructions(customerId, withParts = true)
            .groupBy { it.first.id }
            .values
            .mapNotNull { versions -> versions.maxByOrNull { it.second.version } }
            .sortedByDescending { it.second.version }
        val latest = latestRows.map { it.second }
        val q = query.trim()

        if (q.isEmpty()) {
            return GetCustomerInstructionListResponse(instructions = latest)
        }

        val accessibleById = latest.associateBy { it.id }
        customerEntitlementService.requireSearchable(customerId)
        val found = retrievalServerClient
            .search(
                customerId,
                q,
                topN = SEMANTIC_SEARCH_TOP_N,
                types = listOf("instructions"),
                allowedKeys = mapOf("instructions" to latest.map { it.id })
            )
            .mapNotNull { accessibleById[it.key] }
            .distinctBy { it.id }
        return GetCustomerInstructionListResponse(instructions = found)
    }

    /**
     * The latest versions of the customer's most-recently-used instructions,
     * ordered by recency. Instructions the customer can no longer access
     * (deleted or unshared) are silently dropped.
     */
    suspend fun getRecentlyUsedInstructions(customerId: String, limit: Int): GetCustomerInstructionListResponse {
        val recentIds = instructionRepository.getRecentlyUsedInstructionIds(customerId, limit)
        if (recentIds.isEmpty()) {
            return GetCustomerInstructionListResponse(instructions = emptyList())
        }

        val accessibleById = getLatestCustomerInstructions(customerId).associateBy { it.id }
        return GetCustomerInstructionListResponse(
            instructions = recentIds.mapNotNull { accessibleById[it] }
        )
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

    /** Takes [targetCustomerId] off [instructionId], as [SharePolicy.mayRevoke] allows [sharedByCustomerId]. */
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
        shareRepository.unshareEntityWithCustomer(instructionId, targetCustomerId)
        changed(instructionId, also = listOf(targetCustomerId))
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

    suspend fun getSharedUsersForInstruction(customerId: String, instructionId: String): List<com.genflowly.models.CustomerProfile> {
        val latestVersion = instructionRepository.getLatestInstructionVersion(instructionId)
        if (latestVersion != null) {
            val instruction = instructionRepository.getInstruction(instructionId, latestVersion)

            val isOwner = instruction != null && instruction.creator == customerId
            if (!isOwner) {
                val sharedUsers = sharedUsersResolver.getUsersWithSharedEntity(instructionId)
                val specificShare = sharedUsers.find { it.customerId == customerId }
                if (specificShare?.role != ShareRole.EDIT) {
                    throw editForbidden(customerId, instructionId)
                }
                return sharedUsersResolver.getUsersWithSharedEntityFor(customerId, instructionId)
            }

            return sharedUsersResolver.getUsersWithSharedEntity(instructionId)
        }
        return emptyList()
    }

    suspend fun deleteInstruction(customerId: String, instructionId: String) {
        // Deleting removes every version globally, so only the creator may do it;
        // shared users can merely un-share.
        val latestVersion = instructionRepository.getLatestInstructionVersion(instructionId)
        if (latestVersion != null) {
            val instruction = instructionRepository.getInstruction(instructionId, latestVersion)
            if (instruction != null && instruction.creator == customerId) {
                keyWrites?.requireMayDelete(customerId, VersionedType.INSTRUCTION, instructionId)
                // Reports on it lose its text first, so a failure here fails the delete and a retry redoes both.
                purge?.scrubReportsOn(instructionId)
                instructionRepository.deleteInstruction(instructionId)
                versions?.deleteItem(VersionedType.INSTRUCTION, instructionId)
                followers?.deleteForInstruction(instructionId)
                changed(instructionId, instruction.creator)
                // Hard-delete its embeddings asynchronously (same fire-and-forget
                // convention as notes); a failure leaves orphaned vectors but
                // never blocks or fails the delete itself.
                appScope.launch {
                    try {
                        retrievalServerClient.deleteInstructionVectors(customerId, instructionId)
                    } catch (e: Exception) {
                        logger.error(e) { "Error deleting vectors for instruction $instructionId" }
                    }
                }
            } else {
                throw SecurityException("Customer $customerId does not own instruction $instructionId or it does not exist")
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

    /** Fire-and-forget AI backfill of missing persona metadata (icon/category). */
    fun backfillInstructionsAsync(
        customerId: String,
        instructionsToCheck: List<InstructionResponse>
    ) {
        appScope.launch {
            try {
                for (instructionRes in instructionsToCheck) {
                    if (instructionRes.icon == null || instructionRes.category == null) {
                        val existing = instructionRepository.getInstruction(instructionRes.id, instructionRes.version)
                        if (existing != null) {
                            val generatedPersona = generateInstructionPersona(existing.instructions, customerId)
                            val backfilled = existing.copy(
                                category = generatedPersona.category,
                                icon = generatedPersona.icon,
                                color = generatedPersona.color,
                                tags = generatedPersona.tags
                            )
                            instructionRepository.saveInstruction(backfilled)
                            changed(existing.id, existing.creator)
                            logger.info { "AI backfilled instruction ${existing.id} for $customerId" }
                        }
                    }
                }
            } catch (e: Exception) {
                logger.error(e) { "Failed AI backfill for customer $customerId" }
            }
        }
    }

    companion object {
        private val jsonParser = Json { ignoreUnknownKeys = true }

        // Chunk hits collapse to one entry per instruction, so a modest
        // fan-out is enough to cover the accessible set.
        private const val SEMANTIC_SEARCH_TOP_N = 25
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
