package com.genflowly.service

import com.genflowly.DynamoDBConstants
import com.genflowly.messages.VersionMessage
import com.genflowly.messages.conflict
import com.genflowly.messages.forbidden
import com.genflowly.messages.invalidInput
import com.genflowly.messages.notFound
import com.genflowly.messages.requireInput
import com.genflowly.models.VersionReason
import com.genflowly.models.VersionedType
import com.genflowly.models.api.CommitRequest
import com.genflowly.models.api.CommitResponse
import com.genflowly.models.api.DraftResponse
import com.genflowly.models.api.DraftSummary
import com.genflowly.models.api.RestoreRequest
import com.genflowly.models.api.SaveDraftRequest
import com.genflowly.models.api.VersionDetailResponse
import com.genflowly.models.api.VersionHistoryResponse
import com.genflowly.models.api.VersionSummary
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.EntityVersionRepository
import com.genflowly.repository.EntityVersionRepository.DraftRow
import com.genflowly.repository.EntityVersionRepository.VersionRow
import java.time.Instant
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import mu.KotlinLogging
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem

private val logger = KotlinLogging.logger {}

/**
 * An item as published: what chats and the apps run, and whether the caller
 * may change it. [version] 0 is a new item only its author's draft holds:
 * its first commit publishes v1.
 */
data class Published(
    val ownerId: String,
    val version: Int,
    val snapshot: JsonElement,
    val editable: Boolean,
    val createdAt: String? = null,
)

/** The writes that make a snapshot the published copy, and what follows once they're done. */
data class Publication(
    val items: List<TransactWriteItem>,
    /** The snapshot as it is stored (new steps get their real ids). */
    val snapshot: JsonElement,
    val afterCommit: suspend () -> Unit = {},
)

/** What one kind of item tells the versioning system about itself. */
interface VersionedAdapter {
    val type: VersionedType

    /** The item as [customerId] sees it published; null when it's gone or not theirs to see. */
    suspend fun published(customerId: String, id: String): Published?

    /**
     * A System item as an admin edits it for every customer, editable; null when it's gone, not
     * a System item, or of a kind admins don't edit this way.
     */
    suspend fun publishedSystem(id: String): Published? = null

    /**
     * [snapshot] in this item's shape, without what isn't part of it; throws
     * [com.genflowly.messages.InvalidInputException] when it isn't one.
     */
    fun normalize(snapshot: JsonElement): JsonElement

    /**
     * Checks [snapshot] and returns the writes that publish it as [version],
     * each conditioned on [published] (null: a new item) still being current.
     * [bearerToken] is the author's, for work that follows on their behalf.
     */
    suspend fun publish(
        authorId: String,
        id: String,
        published: Published?,
        snapshot: JsonElement,
        version: Int,
        bearerToken: String? = null,
    ): Publication

    /** [snapshot], a version of an item of [ownerId]'s, as text for [customerId], for comparing versions. */
    suspend fun render(customerId: String, snapshot: JsonElement, ownerId: String): String

    /** What of [snapshot] a commit compares with the published copy to tell whether anything changed: all of it by default. */
    fun comparable(snapshot: JsonElement): JsonElement = snapshot

    /** [snapshot], an older version's, as Restore puts it into a draft: as it is by default. */
    fun restorable(snapshot: JsonElement): JsonElement = snapshot

    /** [customerId] started a draft of [id] or ended one without a commit. */
    suspend fun draftChanged(customerId: String, id: String) {}

    /**
     * The item as published, whoever may see it, for a change the system
     * makes on its owner's behalf ([VersioningService.commitSystem]); null
     * when it's gone or of a kind the system doesn't change this way.
     */
    suspend fun publishedForSystem(id: String): Published? = null

    /**
     * [publish] as the system re-renders the item: nobody's visibility applies
     * and nothing that follows a person's commit runs. The Build sync shows it with [syncUpdatedAt], when given.
     */
    suspend fun republish(authorId: String, id: String, published: Published, snapshot: JsonElement, version: Int, syncUpdatedAt: String? = null): Publication =
        publish(authorId, id, published, snapshot, version)

    /** The versions it had before the versioning system kept them: by default, the published copy. */
    suspend fun legacyVersions(id: String, published: Published): List<VersionRow> = listOf(
        VersionRow(
            version = published.version,
            ownerId = published.ownerId,
            authorId = published.ownerId,
            createdAt = published.createdAt ?: Instant.now().toString(),
            reason = VersionReason.BASELINE.name,
            snapshot = published.snapshot.toString(),
        )
    )
}

/** An edit a Mac pushed after making it: made at [editedAt], shown by the Build sync with [shownAt], later than the version before it. */
data class PushedEdit(val editedAt: String, val shownAt: String)

/**
 * The one versioning system for every kind of item: drafts that save as a
 * person edits, Commit that turns a draft into the next frozen version and
 * the published copy in one transaction, history, Compare and Restore.
 *
 * With `admin` true the caller is an admin editing a System item through the
 * admin API: only System items are found, the draft is the admin's own, and
 * a commit is recorded as [VersionReason.ADMIN] with the admin as author.
 */
class VersioningService(
    private val repo: EntityVersionRepository,
    private val profiles: CustomerProfileRepository?,
    adapters: List<VersionedAdapter>,
    /** Refuses a developer key's writes of what can steer a Coding step; without it, none is refused here. */
    private val keyWrites: DeveloperKeyWrites? = null,
) {
    private val adapters = adapters.associateBy { it.type }

    fun adapter(type: VersionedType): VersionedAdapter =
        adapters[type] ?: invalidInput(VersionMessage.VERSION_TYPE_UNKNOWN, "type" to type.path)

    suspend fun history(
        customerId: String, type: VersionedType, id: String, before: Int?, limit: Int, admin: Boolean = false,
    ): VersionHistoryResponse {
        val adapter = adapter(type)
        val published = visible(adapter, customerId, id, admin)
        adopt(adapter, id, published)
        val page = limit.coerceIn(1, MAX_PAGE)
        val rows = repo.listVersions(type, id, before, page + 1)
        val shown = rows.take(page)
        val names = usernames(shown.map { it.authorId })
        val draft = if (published.editable) repo.getDraft(type, id, customerId) else null
        return VersionHistoryResponse(
            type = type.path,
            entityId = id,
            publishedVersion = published.version,
            versions = shown.map { summary(it, names, AuthorView(customerId, published.editable || admin)) },
            nextBefore = if (rows.size > page) shown.last().version else null,
            draft = draft?.let(::draftSummary),
        )
    }

    suspend fun version(customerId: String, type: VersionedType, id: String, version: Int, admin: Boolean = false): VersionDetailResponse {
        val adapter = adapter(type)
        val published = visible(adapter, customerId, id, admin)
        adopt(adapter, id, published)
        val row = repo.getVersion(type, id, version) ?: notFound(VersionMessage.VERSION_NOT_FOUND, "version" to version)
        val snapshot = parse(row.snapshot ?: "null")
        return VersionDetailResponse(
            summary(row, usernames(listOf(row.authorId)), AuthorView(customerId, published.editable || admin)),
            snapshot,
            adapter.render(customerId, snapshot, published.ownerId),
        )
    }

    suspend fun draft(customerId: String, type: VersionedType, id: String, admin: Boolean = false): DraftResponse {
        val published = visible(adapter(type), customerId, id, admin)
        val draft = if (published.editable) repo.getDraft(type, id, customerId) else null
        return draftResponse(type, id, published, draft)
    }

    /** The snapshot [customerId] is editing: their draft, else the published one. */
    suspend fun workingSnapshot(customerId: String, type: VersionedType, id: String): Pair<Published, DraftRow?> {
        val published = editable(adapter(type), customerId, id)
        return published to repo.getDraft(type, id, customerId)
    }

    /** Starts [customerId]'s draft of a new item [id] with [snapshot]: version 0, which nobody else sees, until its first commit. */
    suspend fun startDraft(customerId: String, type: VersionedType, id: String, snapshot: JsonElement): DraftResponse {
        val normalized = adapter(type).normalize(snapshot)
        keyWrites?.requireMayWrite(customerId, type, id, null, normalized)
        val text = normalized.toString()
        requireInput(text.length <= MAX_SNAPSHOT_CHARS, VersionMessage.VERSION_DRAFT_INVALID, "problem" to "it is too large")
        val saved = repo.saveDraft(type, id, customerId, 0, text, expectedRev = null) ?: conflict(VersionMessage.VERSION_DRAFT_CHANGED)
        logger.info { "Started a draft of new ${type.name} $id for $customerId" }
        adapter(type).draftChanged(customerId, id)
        return DraftResponse(publishedVersion = 0, draft = draftSummary(saved), snapshot = parse(saved.snapshot))
    }

    suspend fun saveDraft(
        customerId: String, type: VersionedType, id: String, req: SaveDraftRequest, admin: Boolean = false,
    ): DraftResponse {
        val adapter = adapter(type)
        val published = editable(adapter, customerId, id, admin)
        val normalized = adapter.normalize(req.snapshot)
        keyWrites?.requireMayWrite(customerId, type, id, published, normalized)
        val text = normalized.toString()
        requireInput(text.length <= MAX_SNAPSHOT_CHARS, VersionMessage.VERSION_DRAFT_INVALID, "problem" to "it is too large")
        adopt(adapter, id, published)
        val current = repo.getDraft(type, id, customerId)
        val saved = repo.saveDraft(type, id, customerId, req.baseVersion, text, req.rev, current?.restoredFrom)
            ?: conflict(VersionMessage.VERSION_DRAFT_CHANGED)
        if (current == null) adapter.draftChanged(customerId, id)
        return draftResponse(type, id, published, saved)
    }

    suspend fun discardDraft(customerId: String, type: VersionedType, id: String, rev: Long?, admin: Boolean = false): DraftResponse {
        val adapter = adapter(type)
        val published = editable(adapter, customerId, id, admin)
        keyWrites?.requireMayWrite(customerId, type, id, published, repo.getDraft(type, id, customerId)?.snapshot?.let(::parse))
        if (!repo.deleteDraft(type, id, customerId, rev)) conflict(VersionMessage.VERSION_DRAFT_CHANGED)
        adapter.draftChanged(customerId, id)
        return draftResponse(type, id, published, null)
    }

    suspend fun restore(customerId: String, type: VersionedType, id: String, req: RestoreRequest, admin: Boolean = false): DraftResponse {
        val adapter = adapter(type)
        val published = editable(adapter, customerId, id, admin)
        adopt(adapter, id, published)
        val row = repo.getVersion(type, id, req.version) ?: notFound(VersionMessage.VERSION_NOT_FOUND, "version" to req.version)
        val restored = row.snapshot?.let { adapter.restorable(parse(it)) }
        keyWrites?.requireMayWrite(customerId, type, id, published, restored)
        val snapshot = restored?.toString() ?: "null"
        val saved = repo.saveDraft(type, id, customerId, published.version, snapshot, req.rev, req.version)
            ?: conflict(VersionMessage.VERSION_DRAFT_CHANGED)
        if (req.rev == null) adapter.draftChanged(customerId, id)
        return draftResponse(type, id, published, saved)
    }

    suspend fun commit(
        customerId: String,
        type: VersionedType,
        id: String,
        req: CommitRequest,
        bearerToken: String? = null,
        admin: Boolean = false,
    ): CommitResponse {
        val adapter = adapter(type)
        val message = req.message?.trim()?.takeIf { it.isNotEmpty() }
        requireInput((message?.length ?: 0) <= MAX_MESSAGE_CHARS, VersionMessage.VERSION_MESSAGE_TOO_LONG, "max" to MAX_MESSAGE_CHARS)
        val published = editable(adapter, customerId, id, admin)
        val draft = repo.getDraft(type, id, customerId)
            ?: invalidInput(VersionMessage.VERSION_NOTHING_TO_COMMIT, "version" to published.version)
        if (draft.rev != req.rev) conflict(VersionMessage.VERSION_DRAFT_CHANGED)
        if (draft.baseVersion != published.version && !rebaseable(type, id, draft.baseVersion, published.version)) {
            conflict(VersionMessage.VERSION_CHANGED_SINCE_DRAFT, "base" to draft.baseVersion, "current" to published.version)
        }
        val snapshot = parse(draft.snapshot)
        keyWrites?.requireMayWrite(customerId, type, id, published, snapshot)
        val created = published.version == 0
        if (!created && canonical(adapter.comparable(snapshot)) == canonical(adapter.comparable(published.snapshot))) {
            repo.deleteDraft(type, id, customerId, draft.rev)
            invalidInput(VersionMessage.VERSION_NOTHING_TO_COMMIT, "version" to published.version)
        }
        adopt(adapter, id, published)
        val next = published.version + 1
        val publication = adapter.publish(customerId, id, published, snapshot, next, bearerToken)
        val reason = when {
            admin -> VersionReason.ADMIN
            created -> VersionReason.CREATED
            draft.restoredFrom != null -> VersionReason.RESTORED
            else -> VersionReason.COMMITTED
        }
        val row = VersionRow(
            version = next,
            ownerId = published.ownerId,
            authorId = customerId,
            createdAt = Instant.now().toString(),
            reason = reason.name,
            message = message,
            details = draft.restoredFrom?.let { mapOf("restoredFrom" to it.toString()) }.orEmpty(),
            snapshot = publication.snapshot.toString(),
        )
        val committed = repo.commitVersion(
            type, id, row, publication.items, extra = listOf(repo.draftDelete(type, id, customerId, draft.rev)),
        )
        if (!committed) {
            val now = lookup(adapter, customerId, id, admin)
            if (now != null && now.version != published.version) {
                conflict(VersionMessage.VERSION_CHANGED_SINCE_DRAFT, "base" to draft.baseVersion, "current" to now.version)
            }
            conflict(VersionMessage.VERSION_DRAFT_CHANGED)
        }
        logger.info { "Committed ${type.name} $id v$next by $customerId (${reason.name})" }
        publication.afterCommit()
        return CommitResponse(next)
    }

    /**
     * Commits [snapshot] as [authorId]'s next version without a draft: a save
     * from an app that doesn't keep drafts, or a change the system makes. The
     * same as the published one commits nothing; returns the version that's
     * published afterwards.
     */
    suspend fun commitSnapshot(
        authorId: String,
        type: VersionedType,
        id: String,
        snapshot: JsonElement,
        reason: VersionReason,
        message: String? = null,
        details: Map<String, String> = emptyMap(),
        bearerToken: String? = null,
    ): Int {
        val adapter = adapter(type)
        val published = editable(adapter, authorId, id)
        val normalized = adapter.normalize(snapshot)
        keyWrites?.requireMayWrite(authorId, type, id, published, normalized)
        if (canonical(adapter.comparable(normalized)) == canonical(adapter.comparable(published.snapshot))) return published.version
        adopt(adapter, id, published)
        val next = published.version + 1
        val publication = adapter.publish(authorId, id, published, normalized, next, bearerToken)
        val row = VersionRow(
            version = next,
            ownerId = published.ownerId,
            authorId = authorId,
            createdAt = Instant.now().toString(),
            reason = reason.name,
            message = message,
            details = details,
            snapshot = publication.snapshot.toString(),
        )
        if (!repo.commitVersion(type, id, row, publication.items)) conflict(VersionMessage.VERSION_DRAFT_CHANGED)
        logger.info { "Committed ${type.name} $id v$next by $authorId (${reason.name}, no draft)" }
        publication.afterCommit()
        return next
    }

    /**
     * Commits [snapshot], made from version [base], as the system's change to
     * an item on its owner's behalf, authored by [authorId] (a part
     * re-rendered into the instructions that follow it): no one's editability
     * or visibility is checked, and nothing else is skipped. Refused with
     * VERSION_DRAFT_CHANGED once another version than [base] is published. A
     * snapshot identical to the published one commits nothing; returns the
     * version published afterwards. [pushed] says when an edit that a Mac made earlier was made.
     */
    suspend fun commitSystem(
        authorId: String,
        type: VersionedType,
        id: String,
        base: Int,
        snapshot: JsonElement,
        reason: VersionReason,
        details: Map<String, String> = emptyMap(),
        pushed: PushedEdit? = null,
    ): Int {
        val adapter = adapter(type)
        val published = adapter.publishedForSystem(id) ?: notFound(VersionMessage.VERSION_ITEM_NOT_FOUND)
        if (published.version != base) conflict(VersionMessage.VERSION_DRAFT_CHANGED)
        val normalized = adapter.normalize(snapshot)
        if (canonical(normalized) == canonical(published.snapshot)) return published.version
        adopt(adapter, id, published)
        val next = published.version + 1
        val publication = adapter.republish(authorId, id, published, normalized, next, pushed?.shownAt)
        val row = VersionRow(
            editedAt = pushed?.editedAt,
            version = next,
            ownerId = published.ownerId,
            authorId = authorId,
            createdAt = Instant.now().toString(),
            reason = reason.name,
            details = details,
            snapshot = publication.snapshot.toString(),
        )
        if (!repo.commitVersion(type, id, row, publication.items)) conflict(VersionMessage.VERSION_DRAFT_CHANGED)
        logger.info { "Committed ${type.name} $id v$next by $authorId (${reason.name}, system)" }
        publication.afterCommit()
        return next
    }

    /**
     * When somebody last edited an item, whose latest version is [version], made at [madeAt]: the versions a part's
     * change made of an instruction ([VersionReason.OF_A_PART]) hold its last edit and aren't one.
     */
    suspend fun editedAt(type: VersionedType, id: String, version: Int, madeAt: String?): String? =
        repo.changedAt(type, id, version, except = VersionReason.OF_A_PART) ?: madeAt

    /**
     * Whether a draft started from [base] still commits onto [current]: every
     * version since was the system re-rendering a part, so the draft's own
     * content publishes onto the current one.
     */
    private suspend fun rebaseable(type: VersionedType, id: String, base: Int, current: Int): Boolean {
        if (base < 1 || base >= current) return false
        val since = repo.listVersions(type, id, before = current + 1, limit = current - base)
        return since.size == current - base && since.all { it.reason == VersionReason.PART_UPDATED.name }
    }

    /**
     * Records the versions an item had before this system kept them, the
     * first time it is touched: by default its published copy, numbered as
     * it is, so numbers only go up.
     */
    suspend fun adopt(adapter: VersionedAdapter, id: String, published: Published) {
        if (published.version == 0 || repo.hasVersion(adapter.type, id, published.version)) return
        adapter.legacyVersions(id, published).forEach { repo.putVersionIfAbsent(adapter.type, id, it) }
    }

    private suspend fun lookup(adapter: VersionedAdapter, customerId: String, id: String, admin: Boolean): Published? =
        if (admin) adapter.publishedSystem(id) else adapter.published(customerId, id)

    private suspend fun visible(adapter: VersionedAdapter, customerId: String, id: String, admin: Boolean = false): Published =
        lookup(adapter, customerId, id, admin) ?: notFound(VersionMessage.VERSION_ITEM_NOT_FOUND)

    private suspend fun editable(adapter: VersionedAdapter, customerId: String, id: String, admin: Boolean = false): Published =
        visible(adapter, customerId, id, admin).also { if (!it.editable) forbidden(VersionMessage.VERSION_NOT_EDITABLE) }

    private suspend fun draftResponse(type: VersionedType, id: String, published: Published, draft: DraftRow?) = DraftResponse(
        publishedVersion = published.version,
        draft = draft?.let(::draftSummary),
        snapshot = draft?.let { parse(it.snapshot) },
        rebaseable = draft != null && rebaseable(type, id, draft.baseVersion, published.version),
    )

    private fun draftSummary(draft: DraftRow) = DraftSummary(draft.baseVersion, draft.rev, draft.updatedAt, draft.restoredFrom)

    /**
     * Who reads a version's author: [viewer], and whether they can edit the
     * item ([editor]: its owner, an editor it is shared with, or an admin on
     * a System item).
     */
    private data class AuthorView(val viewer: String, val editor: Boolean)

    /**
     * A version as [view] may see it. The author's customer id goes only to
     * the author ("System" to everyone): anyone else gets "", which still
     * reads as someone else's. The author's username goes to the item's
     * editors and the author, not to someone who only reads it (a public
     * link's reader, say), as a shared item's owner lookup does.
     */
    private fun summary(row: VersionRow, names: Map<String, String>, view: AuthorView) = VersionSummary(
        version = row.version,
        createdAt = row.createdAt,
        authorId = row.authorId.takeIf { it == view.viewer || it == DynamoDBConstants.SYSTEM_GRAPH_OWNER } ?: "",
        authorName = names[row.authorId]?.takeIf { view.editor || row.authorId == view.viewer },
        reason = row.reason,
        message = row.message,
        details = row.details,
    )

    private suspend fun usernames(customerIds: List<String>): Map<String, String> =
        customerIds.distinct().filter { it.isNotBlank() && it != DynamoDBConstants.SYSTEM_GRAPH_OWNER }.mapNotNull { id ->
            runCatching { profiles?.getCustomerProfileByCustomerId(id)?.get(DynamoDBConstants.USERNAME_KEY)?.s() }
                .getOrNull()?.let { id to it }
        }.toMap()

    private fun parse(text: String): JsonElement = try {
        json.parseToJsonElement(text)
    } catch (e: Exception) {
        invalidInput(VersionMessage.VERSION_DRAFT_INVALID, "problem" to "it is not JSON")
    }

    companion object {
        const val MAX_MESSAGE_CHARS = 500
        const val MAX_PAGE = 100
        /** A snapshot shares a 400 KB DynamoDB item with its version's other fields. */
        const val MAX_SNAPSHOT_CHARS = 350_000
        private val json = Json { ignoreUnknownKeys = true }

        /** [element] with object keys sorted, so two snapshots compare by content. */
        fun canonical(element: JsonElement): String = when (element) {
            is JsonObject -> element.entries.sortedBy { it.key }
                .joinToString(",", "{", "}") { (k, v) -> "\"$k\":${canonical(v)}" }
            is JsonArray -> element.joinToString(",", "[", "]") { canonical(it) }
            else -> element.toString()
        }
    }
}
