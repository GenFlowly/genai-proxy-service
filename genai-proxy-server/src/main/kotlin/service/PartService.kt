package com.genflowly.service

import com.genflowly.models.IndexKind
import com.genflowly.DynamoDBConstants
import com.genflowly.EmbeddingConstants
import com.genflowly.config.ConversationReads
import com.genflowly.config.ItemLimits
import com.genflowly.di.AppScope
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.ListRefusedException
import com.genflowly.messages.ModerationMessage
import com.genflowly.messages.PartMessage
import com.genflowly.messages.conflict
import com.genflowly.messages.forbidden
import com.genflowly.messages.invalidInput
import com.genflowly.messages.notFound
import com.genflowly.messages.requireInput
import com.genflowly.models.Part
import com.genflowly.models.PartScope
import com.genflowly.models.PartVisibility
import com.genflowly.models.ShareRole
import com.genflowly.models.VersionReason
import com.genflowly.models.VersionedType
import com.genflowly.models.api.DraftInfo
import com.genflowly.models.api.PartListResponse
import com.genflowly.models.api.PartResponse
import com.genflowly.models.api.PartSearchResponse
import com.genflowly.models.encoding.EncodingPartData
import com.genflowly.models.encoding.EncodingSavePartRequest
import com.genflowly.providers.EncodingServerClient
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.repository.CacheVersionRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.EntityVersionRepository
import com.genflowly.repository.EntityVersionRepository.VersionRow
import com.genflowly.repository.PartFollowerRepository
import com.genflowly.repository.ItemHead
import com.genflowly.repository.PartRepository
import com.genflowly.repository.ShareRepository
import java.time.Instant
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import com.genflowly.utils.HeapWeight
import com.genflowly.utils.PARALLEL_READS
import com.genflowly.utils.mapConcurrently
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.mapNotNull
import kotlinx.coroutines.flow.takeWhile
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import kotlin.coroutines.coroutineContext
import kotlinx.serialization.json.Json
import mu.KotlinLogging
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem

private val logger = KotlinLogging.logger {}

/** What deleting a part needs from the instructions that place it. */
interface PartUsers {
    /** [instructionId]'s name and whether [customerId] may edit it; null when they can't see it. */
    suspend fun of(customerId: String, instructionId: String): Pair<String, Boolean>?

    /** Commits [instructionId] with [partId]'s box turned into the text it rendered with, by [customerId]. */
    suspend fun freeze(customerId: String, instructionId: String, partId: String)
}

/**
 * Parts: named pieces of prompt text with their own versions, owned by their
 * creator and shared through the same share table as instructions (ids
 * `PRT-`; a share with PUBLIC puts a part in the Library).
 */
class PartService(
    private val parts: PartRepository,
    private val shares: ShareRepository,
    private val blocks: BlockService,
    private val contentFilter: ContentFilter,
    private val profiles: CustomerProfileRepository?,
    private val versions: EntityVersionRepository,
    private val followers: PartFollowerRepository? = null,
    private val users: PartUsers? = null,
    private val cacheVersions: CacheVersionService? = null,
    private val sharedUsers: SharedUsersResolver? = null,
    private val encoding: EncodingServerClient? = null,
    private val retrieval: RetrievalServerClient? = null,
    private val entitlements: CustomerEntitlementService? = null,
    private val appScope: AppScope? = null,
    private val syncChanges: com.genflowly.repository.SyncChangeRepository? = null,
    private val purge: com.genflowly.repository.PurgeRepository? = null,
    private val reads: ConversationReads = ConversationReads(),
    limits: ItemLimits = ItemLimits(),
    private val index: IndexEvents? = null,
) {
    private val publicItems = PublicItems(shares, ID_PREFIX, limits)
    private val readers = ItemReaders(shares, cacheVersions, syncChanges)

    /** A part [customerId] can see, with their role on it and who else can. */
    data class Access(val role: ShareRole, val visibility: PartVisibility)

    /**
     * Makes v1 of a new part, recorded as CREATED (from [fromInstructionId]
     * when made from text selected there), and indexes it for search on
     * [bearerToken].
     */
    suspend fun createPart(
        customerId: String,
        name: String,
        text: String,
        fromInstructionId: String? = null,
        bearerToken: String? = null,
        syncClientId: String? = null,
    ): PartResponse {
        val (part, writes) = newPart(customerId, name, text, fromInstructionId, syncClientId)
        check(versions.transact(writes, "create part ${part.id}")) { "Part ${part.id} exists already" }
        logger.info { "Created part ${part.id} for $customerId" }
        changed(part.id, customerId)
        indexVersion(customerId, part, bearerToken)
        return responseOf(part, Access(ShareRole.OWNER, PartVisibility.PRIVATE))
    }

    /**
     * Pushes [part] into the embedding pipeline when [authorId] created it:
     * its chunks live under the creator's customer id, and the store step
     * replaces the part's earlier chunks only there, so a sharee's commit
     * isn't indexed (search keyword-matches it until the creator's next
     * one). Best-effort, after the answer; the Parts row is the truth.
     */
    fun indexVersion(authorId: String, part: Part, bearerToken: String?) {
        if (bearerToken == null || part.creator != authorId) return
        val encoding = encoding ?: return
        val scope = appScope ?: return
        scope.launch {
            try {
                if (entitlements?.getOrNull(authorId)?.canIndex == false) return@launch
                val prefs = runCatching { profiles?.getAIConfigPreferences(authorId) }.getOrNull()
                val now = Instant.now().toString()
                encoding.encodePart(
                    EncodingSavePartRequest(
                        client = "part",
                        modelType = EmbeddingConstants.modelTypeFor(prefs?.embeddingModel),
                        modelName = prefs?.embeddingModel ?: EmbeddingConstants.MODEL_NAME,
                        data = EncodingPartData(
                            part_id = part.id,
                            partId = part.id,
                            version = part.version,
                            name = part.name,
                            text = part.text,
                            created_at = part.createdAt ?: now,
                            createdAt = part.createdAt ?: now,
                        ),
                    ),
                    bearerToken,
                )
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (e: Exception) {
                logger.error(e) { "Failed to push part ${part.id} to the embedding pipeline" }
            }
        }
    }

    /** v1 of a new part and the writes that store it with its CREATED version, for a caller's transaction. */
    fun newPart(
        customerId: String,
        name: String,
        text: String,
        fromInstructionId: String? = null,
        syncClientId: String? = null,
    ): Pair<Part, List<TransactWriteItem>> {
        return firstVersion(newId(), customerId, name, text, fromInstructionId, syncClientId)
    }

    /** v1 of [id] as [creator] made it and the writes that store it with its CREATED version. */
    private fun firstVersion(
        id: String,
        creator: String,
        name: String,
        text: String,
        fromInstructionId: String? = null,
        syncClientId: String? = null,
    ): Pair<Part, List<TransactWriteItem>> {
        val part = firstRow(id, creator, name, text).copy(syncClientId = syncClientId)
        val row = VersionRow(
            version = 1,
            ownerId = creator,
            authorId = creator,
            createdAt = part.createdAt!!,
            reason = VersionReason.CREATED.name,
            details = fromInstructionId?.let { mapOf("fromInstruction" to it) }.orEmpty(),
            snapshot = PartSnapshot.of(part).toJson().toString(),
        )
        return part to listOf(parts.versionPut(part), versions.versionPut(VersionedType.PART, id, row))
    }

    /** v1 of [id], made by [creator] with [name] and [text], which must make a part. */
    fun firstRow(id: String, creator: String, name: String, text: String): Part {
        val (cleanName, cleanText) = validated(name, text)
        val now = Instant.now().toString()
        return Part(id, creator, cleanName, cleanText, version = 1, createdAt = now, updatedAt = now)
    }

    fun newId(): String = "$ID_PREFIX${UUID.randomUUID()}"

    /** The part [customerId] made from the Mac's [clientId], if a push made one. */
    suspend fun idForClient(customerId: String, clientId: String): String? =
        parts.findBySyncClientId(customerId, clientId)

    /** The Mac's id [partId] was made from, if a push made it. */
    suspend fun clientIdOf(partId: String): String? = parts.syncClientIdOf(partId)

    /**
     * The latest version of every part [customerId] made or has shared with them by name, without its
     * text and with their role, by id: what their Mac keeps.
     */
    suspend fun syncedHeads(customerId: String): List<Pair<ItemHead, ShareRole>> =
        (listed(customerId, PartScope.MINE) + listed(customerId, PartScope.SHARED)).map { it.head to it.role }.distinctBy { it.first.id }.sortedBy { it.first.id }

    /** The whole versions [heads] name, about 1 MB of them read at a time. */
    fun rowsOf(heads: List<ItemHead>): Flow<Part> = parts.rowsOf(heads)

    /** [customerId]'s draft of [partId] when that is all there is of it: a new part before its v1. */
    suspend fun unpublishedDraft(customerId: String, partId: String): EntityVersionRepository.DraftRow? {
        if (parts.getLatestVersion(partId, consistent = true) != null) return null
        return versions.getDraft(VersionedType.PART, partId, customerId)?.takeIf { it.baseVersion == 0 }
    }

    /** [name] trimmed and [text], when they make a part; throws the reason otherwise. */
    fun validated(name: String, text: String): Pair<String, String> {
        val cleanName = name.trim()
        requireInput(cleanName.isNotEmpty(), PartMessage.PART_NAME_BLANK)
        requireInput(cleanName.length <= MAX_NAME_CHARS, PartMessage.PART_NAME_TOO_LONG, "max" to MAX_NAME_CHARS)
        requireInput(text.isNotBlank(), PartMessage.PART_TEXT_BLANK)
        requireInput(text.length <= MAX_TEXT_CHARS, PartMessage.PART_TEXT_TOO_LONG, "max" to MAX_TEXT_CHARS)
        return cleanName to text
    }

    /** [partId]'s latest version and [customerId]'s access to it, read consistently; null when they can't see it. */
    suspend fun latestFor(customerId: String, partId: String): Pair<Part, Access>? {
        val latest = parts.getLatest(partId, consistent = true) ?: return null
        return accessOf(customerId, latest)?.let { latest to it }
    }

    suspend fun versionOf(partId: String, version: Int): Part? = parts.get(partId, version, consistent = true)

    /** The latest version, whoever asks; null when the part doesn't exist. */
    suspend fun latest(partId: String, consistent: Boolean = false): Part? = parts.getLatest(partId, consistent)

    /** Every version of [partId], oldest first. */
    suspend fun allVersions(partId: String): List<Part> = parts.listVersions(partId)

    suspend fun getPart(customerId: String, partId: String): PartResponse? {
        val latest = parts.getLatest(partId) ?: return null
        val access = accessOf(customerId, latest) ?: return null
        return responseOf(latest, access)
    }

    suspend fun getPartVersion(customerId: String, partId: String, version: Int): PartResponse? {
        val latest = parts.getLatest(partId) ?: return null
        val access = accessOf(customerId, latest) ?: return null
        val row = parts.get(partId, version) ?: return null
        return responseOf(row, access)
    }

    /**
     * The latest version of each part in [scope]: the caller's own, the ones
     * shared with them by name, the Library's, or all of them; newest first,
     * [limit] at a time from [cursor].
     */
    suspend fun listParts(customerId: String, scope: PartScope, cursor: String?, limit: Int): PartListResponse = reads.leased(customerId) {
        val start = cursor?.let { it.toIntOrNull()?.takeIf { n -> n >= 0 } ?: invalidInput(GeneralMessage.INVALID_REQUEST) } ?: 0
        val size = limit.coerceIn(1, MAX_PAGE)
        val (drafts, existing) = coroutineScope {
            val drafts = async { versions.draftInfos(VersionedType.PART, customerId) }
            val existing = async { listed(customerId, scope) }
            drafts.await() to existing.await()
        }
        val shownIds = existing.mapTo(HashSet()) { it.head.id }
        val unpublished = if (scope == PartScope.MINE || scope == PartScope.ALL) {
            drafts.filter { (id, draft) -> draft.baseVersion == 0 && id !in shownIds }
                .map { (id, draft) -> Listed(ItemHead(id, version = 0, creator = customerId, updatedAt = draft.updatedAt), ShareRole.OWNER) }
        } else emptyList()
        val listed = (unpublished + existing).sortedWith(NEWEST_FIRST)
        val page = pageOf(customerId, listed.drop(start).take(size), reads.limits.readHeapBytes / 4)
        PartListResponse(
            parts = responsesOf(page.rows, unpublished.mapTo(HashSet()) { it.head.id }).map { it.copy(draft = drafts[it.id]) },
            nextCursor = (start + page.read).takeIf { it < listed.size }?.toString(),
        )
    }

    /** A page's parts, with the caller's role on each, and how many of the list's it took to fill it. */
    private class Page(val rows: List<Pair<Part, ShareRole>>, val read: Int)

    /**
     * [listed]'s parts whole, in their order, up to [most] of what one answer may take
     * ([ConversationReads.gather]): a page of large parts ends early, and says how far it came.
     */
    private suspend fun pageOf(customerId: String, listed: List<Listed>, most: Long): Page =
        reads.gather(customerId, minOf(reads.limits.readHeapBytes, (reads.current()?.held ?: 0) + most), ::tooLarge) { gathering ->
            val rows = mutableListOf<Pair<Part, ShareRole>>()
            var read = 0
            fun add(part: Part, role: ShareRole): Boolean = rows.addIfRoom(part, role, gathering)
            // Drafts and published parts are read apart, so each run of published ones is read together.
            for (run in listed.runs { it.head.version == 0 }) {
                if (run.first().head.version == 0) {
                    for (item in run) {
                        val draft = versions.getDraft(VersionedType.PART, item.head.id, customerId, consistent = true)?.takeIf { it.baseVersion == 0 }
                        val part = draft?.let { unpublished(customerId, item.head.id, it) }
                        if (part != null && !add(part, item.role)) return@gather Page(rows, read)
                        read++
                    }
                } else {
                    val roles = run.associate { it.head.id to it.role }
                    val before = read
                    var full = false
                    val at = run.withIndex().associate { (i, item) -> item.head.id to i }
                    parts.rowsOf(run.map { it.head }).takeWhile { part ->
                        add(part, roles.getValue(part.id)).also { if (it) read = before + at.getValue(part.id) + 1 else full = true }
                    }.collect()
                    if (full) return@gather Page(rows, read)
                    read = before + run.size
                }
            }
            Page(rows, read)
        }

    /** Whether [part] still fits the answer, and is in it then; an answer not even the first fits is refused. */
    private fun MutableList<Pair<Part, ShareRole>>.addIfRoom(part: Part, role: ShareRole, gathering: ConversationReads.Gathering): Boolean =
        gathering.takeIfRoom(HeapWeight.ofPart(part)).also { if (it) this += part to role else if (isEmpty()) throw tooLarge() }

    /** This list cut where [kind] changes. */
    private fun <T> List<T>.runs(kind: (T) -> Boolean): List<List<T>> =
        fold(mutableListOf<MutableList<T>>()) { runs, item ->
            if (runs.isNotEmpty() && kind(runs.last().last()) == kind(item)) runs.last() += item else runs += mutableListOf(item)
            runs
        }

    private fun tooLarge() = ListRefusedException(PartMessage.PARTS_TOO_LARGE)

    /** A new part that is only [customerId]'s [draft], as version 0 of what the draft holds. */
    private fun unpublished(customerId: String, id: String, draft: EntityVersionRepository.DraftRow): Part? {
        val snapshot = runCatching { PartSnapshot.from(Json.parseToJsonElement(draft.snapshot)) }.getOrNull() ?: return null
        return Part(id, customerId, snapshot.name, snapshot.text, version = 0, updatedAt = draft.updatedAt)
    }

    /**
     * [partId] has a new version, a new share or lost one: its owner
     * ([creator], read when not given), everyone it's shared with and [also]
     * read their parts again (the System counter for the Library), their
     * Macs on their next sync pull.
     */
    suspend fun changed(partId: String, creator: String? = null, also: Collection<String> = emptyList()) =
        readers.changed(partId, listOfNotNull(creator) + also) { creator ?: parts.getLatest(partId)?.creator }

    /** [customerId] started or ended a draft: their list (which shows it) reads again. */
    suspend fun draftsChanged(customerId: String) {
        cacheVersions?.bumpFor(CacheVersionRepository.Resource.PARTS, customerId, emptyList())
    }

    /** A part of a list before its text is read, and the caller's role on it. */
    private class Listed(val head: ItemHead, val role: ShareRole)

    /**
     * The latest version of each published part in [scope] and [customerId]'s
     * role on it, without the texts and blocked creators' parts left out:
     * what [listParts] lists and [searchParts] searches over. The Library's
     * are the ones an answer has room for ([PublicItems]).
     */
    private suspend fun listed(customerId: String, scope: PartScope): List<Listed> = reads.gather(customerId, tooLarge = ::tooLarge) { gathering ->
        val mine = if (scope == PartScope.MINE || scope == PartScope.ALL) {
            parts.headsBy(customerId) { more -> gathering.take(more * HeapWeight.HEAD_BYTES) }
        } else emptyList()
        val own = mine.mapTo(HashSet()) { it.id }
        val roles = HashMap<String, ShareRole>()
        if ((scope == PartScope.SHARED || scope == PartScope.ALL) && customerId != PUBLIC_CUSTOMER_ID) {
            shares.itemsSharedWith(customerId, ID_PREFIX).collect { item ->
                if (item.id in own) return@collect
                gathering.take(HeapWeight.HEAD_BYTES)
                roles[item.id] = item.role
            }
        }
        val hidden = blocks.relatedCustomerIds(customerId)
        val named = parts.heads(roles.keys).mapNotNull { head ->
            when {
                head.creator == customerId -> if (scope == PartScope.SHARED) null else Listed(head, ShareRole.OWNER)
                head.creator in hidden -> null
                else -> Listed(head, roles.getValue(head.id))
            }
        }
        val library = if (scope == PartScope.LIBRARY || scope == PartScope.ALL) {
            // The caller's own published parts are theirs, however many others the Library holds.
            val public = publicItems.select(emptySet(), hidden, { it.id in own || it.id in roles || it.sharedBy == customerId }, parts::heads)
            val published = parts.heads(public.apart.map { it.id }.filter { it !in own && it !in roles })
            gathering.take((public.heads.size + published.size) * HeapWeight.HEAD_BYTES)
            publicItems.countLeftOut(public.leftOut)
            (published + public.heads).map { Listed(it, if (it.creator == customerId) ShareRole.OWNER else ShareRole.VIEW) }
        } else emptyList()
        mine.map { Listed(it, ShareRole.OWNER) } + named + library
    }

    /**
     * [current]'s next version as committed with [name] and [text]. A part
     * someone else can see must pass the content rules.
     */
    suspend fun nextVersion(current: Part, name: String, text: String, version: Int): Part {
        val (cleanName, cleanText) = validated(name, text)
        if (shares.getSharesForEntity(current.id).isNotEmpty()) ensureShareable(current.id, cleanName, cleanText)
        return Part(current.id, current.creator, cleanName, cleanText, version)
    }

    fun versionPut(part: Part): TransactWriteItem = parts.versionPut(part)

    /**
     * Deletes every version of [partId], its drafts and its shares; only its
     * creator may, and for whom it is gone already nothing is left to do. While instructions place it, refused with PART_IN_USE
     * (params: the names the creator can see, the count, and how many they
     * can't edit), unless [freezeOwn] and they may edit every one: each then
     * gets a version with the part's box turned into the text it had.
     */
    suspend fun deletePart(customerId: String, partId: String, freezeOwn: Boolean = false) {
        val latest = parts.getLatest(partId, consistent = true)
        if (latest == null) {
            // What is left of a deletion that stopped after the part was gone: nobody loses anything by it.
            if (!readers.toldOf(partId, customerId)) notFound(PartMessage.PART_NOT_FOUND, "name" to partId)
            return remove(partId, customerId)
        }
        if (latest.creator != customerId) {
            if (accessOf(customerId, latest) != null) forbidden(PartMessage.PART_DELETE_FORBIDDEN)
            // Someone it was shared with once hears the same as when it is gone, so not whether it still is.
            if (!readers.toldOf(partId, customerId)) notFound(PartMessage.PART_NOT_FOUND, "name" to partId)
            return
        }
        val placed = followers?.followersOf(partId).orEmpty()
        if (placed.isNotEmpty()) {
            val seen = placed.map { it.instructionId to users?.of(customerId, it.instructionId) }
            val blocking = seen.filter { (_, access) -> access?.second != true }
            if (blocking.isNotEmpty() || !freezeOwn) {
                conflict(
                    PartMessage.PART_IN_USE,
                    "names" to blocking.ifEmpty { seen }.mapNotNull { it.second?.first }.joinToString(", "),
                    "count" to placed.size,
                    "blocking" to blocking.size,
                )
            }
            placed.forEach { users?.freeze(customerId, it.instructionId, partId) }
        }
        // Reports on it lose its text first, so a failure here fails the delete and a retry redoes both.
        purge?.scrubReportsOn(partId)
        remove(partId, customerId)
    }

    /** Deletes [creator]'s part [partId] with all that is stored of it, its shares last: they say who is to be told of it. */
    private suspend fun remove(partId: String, creator: String) {
        index.deleting(creator, IndexKind.PART, partId) { readers.removing(partId, creator) {
            parts.delete(partId)
            versions.deleteItem(VersionedType.PART, partId)
            followers?.deleteForPart(partId)
            shares.getSharesForEntity(partId).forEach { (sharedWith, _) -> shares.unshareEntityWithCustomer(partId, sharedWith) }
            true
        } }
        logger.info { "Deleted part $partId for $creator" }
        deleteVectorsAsync(creator, partId)
    }

    /** Hard-deletes [partId]'s chunks, kept under its creator [creator]; a failure leaves them orphaned, never fails the delete. */
    private fun deleteVectorsAsync(creator: String, partId: String) {
        val retrieval = retrieval ?: return
        appScope?.launch {
            try {
                retrieval.deletePartVectors(creator, partId)
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (e: Exception) {
                logger.error(e) { "Error deleting vectors for part $partId" }
            }
        }
    }

    /**
     * The latest version of each part in [scope] that matches [query], the
     * picker's search; a blank query lists them, newest first, as
     * [listParts] does without the drafts. Semantic hits come from the
     * vector index, each part indexed once under its creator and matched by
     * the allow-list of the scope's part ids, so sharing takes effect with
     * no index writes. The index's search is hybrid (UA-637): words and
     * vectors over the same chunks, fused, so a customer without an embedding
     * key still searches by words. Content always comes from the Parts rows,
     * and only a part whose current text answers [query] is a result ([IndexHits]).
     * A customer without a vector DB gets
     * [com.genflowly.providers.SearchNotConfiguredException] before anything
     * is searched; other index failures propagate.
     */
    suspend fun searchParts(customerId: String, scope: PartScope, query: String, limit: Int): PartSearchResponse = reads.leased(customerId) {
        val size = limit.coerceIn(1, MAX_PAGE)
        val inScope = listed(customerId, scope).sortedWith(NEWEST_FIRST)
        val q = query.trim()
        if (q.isEmpty()) return@leased PartSearchResponse(responsesOf(pageOf(customerId, inScope.take(size), reads.limits.readHeapBytes).rows))

        entitlements?.requireSearchable(customerId)
        if (inScope.isEmpty()) return@leased PartSearchResponse(emptyList())
        val searched = inScope.map { it.head.id }
        val vectors = retrieval ?: error("No retrieval server to search parts with")
        val found = vectors.found(
            customerId, q, limit = size,
            types = listOf(VECTOR_TYPE),
            allowedKeys = mapOf(VECTOR_TYPE to searched),
        )
        val searchedIds = searched.toSet()
        val roles = HashMap<String, ShareRole>()
        val answering = found.shown(size) { hits ->
            val hitOf = hits.filter { it.key in searchedIds }.associateBy { it.key }
            // The engine can take seconds: what may be shown, and which text is the newest, is read after it.
            val heads = parts.heads(hitOf.keys, consistent = true).associateBy { it.id }
            roles += rolesNow(customerId, heads.values, shares, blocks)
            parts.rowsOf(hitOf.keys.filter { it in roles }.mapNotNull { heads[it] }).mapNotNull { part ->
                hitOf.getValue(part.id).answeredBy(part.currentText()) { part }
            }
        }
        val rows = reads.gather(customerId, tooLarge = ::tooLarge) { gathering ->
            mutableListOf<Pair<Part, ShareRole>>().also { rows ->
                answering.takeWhile { rows.addIfRoom(it, roles.getValue(it.id), gathering) }.collect()
            }
        }
        PartSearchResponse(responsesOf(rows))
    }

    /**
     * Shares [partId] with [targetCustomerId] as [role]; PUBLIC puts it in the
     * Library. [SharePolicy] says who may: its creator, or a collaborator
     * adding people as VIEW (only the creator publishes). A block either way
     * refuses it, as does a person the sharer may not name
     * ([SharedUsersResolver.mayShareWith]), and a first share (publishing
     * included) must pass the content rules.
     */
    suspend fun sharePart(partId: String, targetCustomerId: String, sharedBy: String, role: ShareRole) {
        SharePolicy.requireGrantable(role)
        val part = requireOwnerOrEdit(sharedBy, partId)
        val shared = shares.getShareRowsForEntity(partId)
        val isOwner = part.creator == sharedBy
        if (!isOwner && !isCollaborator(shared, sharedBy)) forbidden(PartMessage.PART_SHARE_FORBIDDEN)
        blocks.ensureNotBlocked(sharedBy, targetCustomerId)
        blocks.ensureNotBlocked(part.creator, targetCustomerId)
        val existing = shared.find { it.sharedWith == targetCustomerId }
        when (SharePolicy.grant(sharedBy, isOwner, targetCustomerId, role, existing)) {
            SharePolicy.Grant.UNCHANGED -> return
            SharePolicy.Grant.REFUSED -> forbidden(PartMessage.PART_SHARE_FORBIDDEN)
            SharePolicy.Grant.WRITE -> Unit
        }
        if (existing == null) {
            if (targetCustomerId != SharePolicy.PUBLIC && sharedUsers?.mayShareWith(sharedBy, targetCustomerId) != true) throw UserBlockedException()
            ensureShareable(partId, part.name, part.text)
        }
        shares.shareEntityWithCustomer(partId, targetCustomerId, sharedBy, role)
        logger.info { "Shared part $partId with $targetCustomerId (${role.name}) by $sharedBy" }
        changed(partId, part.creator)
        cacheVersions?.bumpFor(CacheVersionRepository.Resource.INSTRUCTIONS, null, listOf(targetCustomerId))
    }

    /**
     * Takes [targetCustomerId] off [partId]'s shares, as [SharePolicy.mayRevoke]
     * allows [by]. Their instructions that place it keep the text they
     * rendered with. Either way the target's parts and their instructions'
     * part boxes read again. Anyone may leave any id, so leaving one they
     * had no share of has nobody read again.
     */
    suspend fun unsharePart(partId: String, targetCustomerId: String, by: String) {
        if (targetCustomerId != by) {
            val part = requireOwnerOrEdit(by, partId)
            val shared = shares.getShareRowsForEntity(partId)
            val isOwner = part.creator == by
            val isCollaborator = !isOwner && isCollaborator(shared, by)
            val existing = shared.find { it.sharedWith == targetCustomerId }
            if (!SharePolicy.mayRevoke(by, isOwner, isCollaborator, targetCustomerId, existing)) forbidden(PartMessage.PART_SHARE_FORBIDDEN)
        }
        val ended = shares.unshareEntityWithCustomer(partId, targetCustomerId)
        if (!ended && targetCustomerId == by) return
        logger.info { "Unshared part $partId from $targetCustomerId by $by" }
        changed(partId, also = listOf(targetCustomerId))
        cacheVersions?.bumpFor(CacheVersionRepository.Resource.INSTRUCTIONS, null, listOf(targetCustomerId))
    }

    /** Whether [shared] gives [customerId] EDIT directly: a public link makes no collaborator. */
    private fun isCollaborator(shared: List<com.genflowly.repository.ShareRow>, customerId: String): Boolean =
        shared.any { it.sharedWith == customerId && it.role == ShareRole.EDIT }

    /** Who [partId] is shared with: everyone for its creator, for an editor the people [SharedUsersResolver] lets them see. */
    suspend fun getSharedUsers(customerId: String, partId: String): List<com.genflowly.models.CustomerProfile> {
        val part = requireOwnerOrEdit(customerId, partId)
        return if (part.creator == customerId) sharedUsers?.getUsersWithSharedEntity(partId).orEmpty()
        else sharedUsers?.getUsersWithSharedEntityFor(customerId, partId).orEmpty()
    }

    /** [partId]'s latest version when [customerId] may share it; PART_NOT_FOUND when they can't see it. */
    private suspend fun requireOwnerOrEdit(customerId: String, partId: String): Part {
        val latest = parts.getLatest(partId, consistent = true) ?: notFound(PartMessage.PART_NOT_FOUND, "name" to partId)
        val access = accessOf(customerId, latest) ?: notFound(PartMessage.PART_NOT_FOUND, "name" to partId)
        if (!access.role.canEdit) forbidden(PartMessage.PART_SHARE_FORBIDDEN)
        return latest
    }

    /** [customerId]'s access to [part]; null when it isn't shared with them, or a block stands between them. */
    suspend fun accessOf(customerId: String, part: Part): Access? =
        accessFrom(customerId, part.creator, shares.getSharesForEntity(part.id)) { blocks.isBlockedEitherWay(customerId, part.creator) }

    /**
     * [partId]'s latest version, read consistently, when [customerId] can see
     * it; within a cascade run of [partId] ([CascadePart]) from what the run
     * read.
     */
    suspend fun latestSeenBy(customerId: String, partId: String): Part? {
        val run = coroutineContext[CascadePart]?.takeIf { it.partId == partId }
            ?: return latest(partId, consistent = true)?.takeIf { accessOf(customerId, it) != null }
        val latest = run.latest ?: return null
        return latest.takeIf { accessFrom(customerId, it.creator, run.shares) { blocks.isBlockedEitherWay(customerId, it.creator) } != null }
    }

    /** [partId]'s latest version and its shares, read once for a cascade run. */
    suspend fun cascadePart(partId: String) = CascadePart(partId, latest(partId, consistent = true), shares.getSharesForEntity(partId))

    /** [accessOf] a part [creator] made given its shares, asking [blockedEitherWay] only when a share would let [customerId] see it. */
    private suspend fun accessFrom(
        customerId: String,
        creator: String,
        shared: List<Pair<String, ShareRole>>,
        blockedEitherWay: suspend () -> Boolean,
    ): Access? {
        val visibility = visibilityOf(shared)
        if (creator == customerId) return Access(ShareRole.OWNER, visibility)
        val specific = shared.find { it.first == customerId }
        val public = shared.find { it.first == PUBLIC_CUSTOMER_ID }
        if ((specific ?: public) == null) return null
        if (customerId != PUBLIC_CUSTOMER_ID && blockedEitherWay()) return null
        // The Library (public) share is read-only whatever its row says (SharePolicy grants it VIEW only).
        val role = if (specific?.second == ShareRole.EDIT) ShareRole.EDIT else ShareRole.VIEW
        return Access(role, visibility)
    }

    /** What [show] makes of the latest version of each of [partIds] that [customerId] can see, by id; about 1 MB of them is held at a time. */
    suspend fun <T : Any> newest(customerId: String, partIds: Collection<String>, show: (Part) -> T?): Map<String, T> {
        val shown = HashMap<String, T>()
        val reader = readerFor(customerId).also { it.load(partIds) }
        val heads = partIds.distinct().mapNotNull { reader.latest(it) }.filter { reader.access(it) != null }
        parts.rowsOf(heads).collect { part -> show(part)?.let { shown[part.id] = it } }
        return shown
    }

    /** Those of [partIds] that [customerId] can see, one made or shared a moment ago included: the shares' index lags, their table doesn't. */
    suspend fun readable(customerId: String, partIds: Collection<String>): Set<String> =
        coroutineScope {
            val blocked = ConcurrentHashMap<String, Deferred<Boolean>>()
            parts.heads(partIds, consistent = true).mapConcurrently(PARALLEL_READS) { part ->
                val shared = if (part.creator == customerId) emptyList()
                else listOf(customerId, PUBLIC_CUSTOMER_ID).mapNotNull { with -> shares.getEntityShare(part.id, with)?.let { with to it } }
                part.id.takeIf {
                    accessFrom(customerId, part.creator, shared) {
                        blocked.computeIfAbsent(part.creator) { creator -> async { blocks.isBlockedEitherWay(customerId, creator) } }.await()
                    } != null
                }
            }.filterNotNull().toSet()
        }

    /** One reader's view of parts within a request (see [Reader]). */
    fun readerFor(readerId: String) = Reader(readerId)

    /**
     * Parts as [readerId] sees them within one request: each part's latest
     * version without its text, its shares, its creator's name and whether a block stands
     * between the reader and its creator, each read at most once. [load] reads what many parts need
     * at once, [PARALLEL_READS] at a time; a lookup it didn't cover reads on
     * its own.
     */
    inner class Reader internal constructor(private val readerId: String) {
        private val latestHeads = mutableMapOf<String, ItemHead?>()
        private val shareLists = mutableMapOf<String, List<Pair<String, ShareRole>>>()
        private val names = mutableMapOf<String, String?>()
        private val blockedCreators = mutableMapOf<String, Boolean>()

        suspend fun load(partIds: Collection<String>) {
            val unknown = partIds.distinct().filter { it !in latestHeads }
            if (unknown.isEmpty()) return
            val found = parts.heads(unknown).associateBy { it.id }
            unknown.forEach { latestHeads[it] = found[it] }
            val present = unknown.mapNotNull { found[it] }
            val gate = Semaphore(PARALLEL_READS)
            coroutineScope {
                val lists = async { present.filter { it.id !in shareLists }.mapConcurrently(gate) { it.id to sharesOf(it.id) } }
                val creators = async { usernamesOf(present.map { it.creator }.filter { it !in names }, gate) }
                shareLists.putAll(lists.await())
                names.putAll(creators.await())
            }
            present.filter { it.creator != readerId && readerId != PUBLIC_CUSTOMER_ID }
                .map { it.creator }.distinct().filter { it !in blockedCreators }
                .mapConcurrently(gate) { it to blocks.isBlockedEitherWay(readerId, it) }
                .forEach { (creator, blocked) -> blockedCreators[creator] = blocked }
        }

        suspend fun latest(partId: String): ItemHead? =
            if (partId in latestHeads) latestHeads[partId] else parts.getLatestHead(partId).also { latestHeads[partId] = it }

        suspend fun access(part: ItemHead): Access? {
            val shared = shareLists[part.id] ?: sharesOf(part.id).also { shareLists[part.id] = it }
            return accessFrom(readerId, part.creator, shared) { blockedWith(part.creator) }
        }

        /** What [accessFrom] reads of a part's shares: the reader's, the public one, and any other that says it has one. */
        private suspend fun sharesOf(partId: String): List<Pair<String, ShareRole>> = shares.getSharesForEntity(partId).let { all ->
            all.filter { (with, _) -> with == readerId || with == PUBLIC_CUSTOMER_ID }.ifEmpty { all.take(1) }
        }

        suspend fun creatorName(creator: String): String? = usernameOf(creator, names)

        /** [part]'s creator's username for a part the reader may not see: none when a block stands between them. */
        suspend fun shownCreatorName(part: ItemHead): String? =
            if (part.creator != readerId && readerId != PUBLIC_CUSTOMER_ID && blockedWith(part.creator)) null else creatorName(part.creator)

        private suspend fun blockedWith(creator: String): Boolean =
            blockedCreators[creator] ?: blocks.isBlockedEitherWay(readerId, creator).also { blockedCreators[creator] = it }
    }


    suspend fun responseOf(part: Part, access: Access, names: MutableMap<String, String?> = mutableMapOf()): PartResponse =
        PartResponse(
            id = part.id,
            version = part.version,
            name = part.name,
            text = part.text,
            role = access.role,
            creatorId = if (access.role == ShareRole.OWNER) part.creator else "",
            creatorName = usernameOf(part.creator, names),
            visibility = access.visibility,
            createdAt = part.createdAt,
            updatedAt = part.updatedAt,
        )

    /**
     * [rows] as responses, in their order: each part's visibility and each
     * creator's name read once, [PARALLEL_READS] at a time; [unpublished]
     * ids are drafts no one else sees.
     */
    private suspend fun responsesOf(rows: List<Pair<Part, ShareRole>>, unpublished: Set<String> = emptySet()): List<PartResponse> {
        val gate = Semaphore(PARALLEL_READS)
        val (visibility, names) = coroutineScope {
            val visibility = async {
                rows.map { it.first.id }.filter { it !in unpublished }.distinct().mapConcurrently(gate) { it to visibilityOf(it) }.toMap()
            }
            val names = async { usernamesOf(rows.map { it.first.creator }, gate) }
            visibility.await() to names.await().toMutableMap()
        }
        return rows.map { (part, role) -> responseOf(part, Access(role, visibility[part.id] ?: PartVisibility.PRIVATE), names) }
    }

    /** [customerId]'s username, read once per [names] (a missing one too). */
    suspend fun usernameOf(customerId: String, names: MutableMap<String, String?> = mutableMapOf()): String? {
        if (customerId in names) return names[customerId]
        return runCatching { profiles?.getCustomerProfileByCustomerId(customerId)?.get(DynamoDBConstants.USERNAME_KEY)?.s() }.getOrNull()
            .also { names[customerId] = it }
    }

    private suspend fun usernamesOf(creators: Collection<String>, gate: Semaphore): Map<String, String?> =
        creators.distinct().mapConcurrently(gate) { it to usernameOf(it) }.toMap()

    private suspend fun visibilityOf(partId: String): PartVisibility = visibilityOf(shares.getSharesForEntity(partId))

    private fun visibilityOf(shared: List<Pair<String, ShareRole>>): PartVisibility = when {
        shared.any { it.first == PUBLIC_CUSTOMER_ID } -> PartVisibility.PUBLIC
        shared.isNotEmpty() -> PartVisibility.SHARED
        else -> PartVisibility.PRIVATE
    }

    private fun ensureShareable(partId: String, name: String, text: String) {
        if (!contentFilter.isAllowed(name) || !contentFilter.isAllowed(text)) {
            logger.warn { "Refused shared part content on $partId: it breaks the content rules" }
            throw ContentBlockedException(ModerationMessage.CONTENT_BLOCKED)
        }
    }

    companion object {
        const val ID_PREFIX = "PRT-"
        const val MAX_NAME_CHARS = 200
        const val MAX_TEXT_CHARS = 350_000
        const val MAX_PAGE = 200
        const val DEFAULT_PAGE = 50
        /** The parts collections' type in the vector index. */
        const val VECTOR_TYPE = "parts"
        private const val PUBLIC_CUSTOMER_ID = "PUBLIC"
        private val NEWEST_FIRST = compareByDescending<Listed> { it.head.updatedAt ?: it.head.createdAt.orEmpty() }.thenBy { it.head.id }
    }
}
