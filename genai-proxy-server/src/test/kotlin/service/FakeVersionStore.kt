package com.genflowly.service

import com.genflowly.models.api.DraftInfo
import com.genflowly.DynamoDBConstants.CUSTOMER_GRAPHS_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_GRAPH_NODES_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.GRAPH_ID_KEY
import com.genflowly.DynamoDBConstants.DELETED_AT_KEY
import com.genflowly.DynamoDBConstants.ENTITY_KEY
import com.genflowly.DynamoDBConstants.ENTITY_VERSIONS_TABLE
import com.genflowly.DynamoDBConstants.NODE_ID_KEY
import com.genflowly.models.VersionReason
import com.genflowly.models.VersionedType
import com.genflowly.repository.EntityVersionRepository
import com.genflowly.repository.GraphRepository
import com.genflowly.repository.EntityVersionRepository.DraftRow
import com.genflowly.repository.EntityVersionRepository.VersionRow
import io.mockk.coEvery
import io.mockk.every
import io.mockk.mockk
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem

/**
 * The versioning store for tests: a commit or a transaction applies its
 * writes to [graphs] (by graphId), [nodes] (by owner) and [versions], hands
 * puts to other tables to [onPut], and keeps its version, as DynamoDB would,
 * without checking their conditions.
 */
class FakeVersionStore(
    private val graphs: MutableMap<String, Map<String, AttributeValue>> = mutableMapOf(),
    private val nodes: MutableMap<String, MutableList<Map<String, AttributeValue>>> = mutableMapOf(),
    private val onCommit: () -> Unit = {},
    private val onPut: (table: String, item: Map<String, AttributeValue>) -> Unit = { _, _ -> },
    private val onUpdate: (update: software.amazon.awssdk.services.dynamodb.model.Update) -> Unit = {},
    private val onDelete: (delete: software.amazon.awssdk.services.dynamodb.model.Delete) -> Unit = {},
) {
    /** Commits of the items this says yes to ("INSTRUCTION#<id>") are refused, as a failed condition would be. */
    var refuseCommits: (String) -> Boolean = { false }

    /** Every version committed, with its item's key ("AGENT#<graphId>"). */
    val versions = mutableListOf<Pair<String, VersionRow>>()

    /** Each person's draft, by "<item key>/<customerId>". */
    val drafts = mutableMapOf<String, DraftRow>()
    private val pendingDraftDeletes = mutableListOf<String>()

    private fun key(type: VersionedType, id: String) = "${type.name}#$id"

    private val builder = EntityVersionRepository(mockk(relaxed = true), mockk(relaxed = true))

    val repo: EntityVersionRepository = mockk<EntityVersionRepository>(relaxed = true).also { repo ->
        every { repo.versionPut(any(), any(), any()) } answers { builder.versionPut(firstArg(), secondArg(), thirdArg()) }
        coEvery { repo.transact(any(), any()) } answers {
            firstArg<List<TransactWriteItem>>().forEach(::apply)
            true
        }
        coEvery { repo.deleteItem(any(), any()) } answers {
            val key = key(firstArg(), secondArg())
            val gone = versions.count { it.first == key } + drafts.keys.count { it.startsWith("$key/") }
            versions.removeAll { it.first == key }
            drafts.keys.removeAll { it.startsWith("$key/") }
            gone
        }
        coEvery { repo.hasVersion(any(), any(), any()) } answers {
            versions.any { it.first == key(firstArg(), secondArg()) && it.second.version == thirdArg<Int>() }
        }
        coEvery { repo.putVersionIfAbsent(any(), any(), any()) } answers {
            val key = key(firstArg(), secondArg())
            val row = thirdArg<VersionRow>()
            if (versions.any { it.first == key && it.second.version == row.version }) false else { versions += key to row; true }
        }
        coEvery { repo.getVersion(any(), any(), any()) } answers {
            versions.lastOrNull { it.first == key(firstArg(), secondArg()) && it.second.version == thirdArg<Int>() }?.second
        }
        coEvery { repo.listVersions(any(), any(), anyNullable(), any()) } answers {
            val before = thirdArg<Int?>()
            versions.filter { it.first == key(firstArg(), secondArg()) }.map { it.second }
                .filter { before == null || it.version < before }.sortedByDescending { it.version }.take(arg(3))
        }
        coEvery { repo.changedAt(any(), any(), any(), any()) } answers {
            val made = versionsOf(firstArg(), secondArg()).filter { it.version <= thirdArg<Int>() }.sortedByDescending { it.version }
            val except = arg<Set<VersionReason>>(3).map { it.name }
            made.takeIf { it.firstOrNull()?.version == thirdArg<Int>() }?.firstOrNull { it.reason !in except }?.let { it.editedAt ?: it.createdAt }
        }
        coEvery { repo.getDraft(any(), any(), any(), any()) } answers { drafts[key(firstArg(), secondArg()) + "/" + thirdArg<String>()] }
        coEvery { repo.draftInfos(any(), any()) } answers {
            val prefix = "${firstArg<VersionedType>().name}#"
            val suffix = "/" + secondArg<String>()
            drafts.filterKeys { it.startsWith(prefix) && it.endsWith(suffix) }
                .entries.associate { (key, draft) -> key.removePrefix(prefix).removeSuffix(suffix) to DraftInfo(draft.baseVersion, draft.updatedAt) }
        }
        coEvery { repo.draftIdsOf(any(), any()) } answers {
            val prefix = "${secondArg<VersionedType>().name}#"
            drafts.keys.filter { it.startsWith(prefix) && it.endsWith("/" + firstArg<String>()) }
                .map { it.removePrefix(prefix).substringBeforeLast("/") }
        }
        coEvery { repo.saveDraft(any(), any(), any(), any(), any(), anyNullable(), anyNullable()) } answers {
            val at = key(firstArg(), secondArg()) + "/" + thirdArg<String>()
            val expected = arg<Long?>(5)
            if (drafts[at]?.rev != expected) return@answers null
            DraftRow(thirdArg(), arg(3), (expected ?: 0) + 1, "now", arg(4), arg(6)).also { drafts[at] = it }
        }
        coEvery { repo.deleteDraft(any(), any(), any(), anyNullable()) } answers {
            val at = key(firstArg(), secondArg()) + "/" + thirdArg<String>()
            if (drafts[at]?.rev != arg<Long?>(3)) false else { drafts.remove(at); true }
        }
        coEvery { repo.draftDelete(any(), any(), any(), any()) } answers {
            pendingDraftDeletes += key(firstArg(), secondArg()) + "/" + thirdArg<String>()
            TransactWriteItem.builder().build()
        }
        coEvery { repo.commitVersion(any(), any(), any(), any(), any(), anyNullable()) } answers {
            val key = "${firstArg<VersionedType>().name}#${secondArg<String>()}"
            if (refuseCommits(key)) {
                pendingDraftDeletes.clear()
                return@answers false
            }
            pendingDraftDeletes.forEach { drafts.remove(it) }
            pendingDraftDeletes.clear()
            (arg<List<TransactWriteItem>>(3) + arg<List<TransactWriteItem>>(4)).forEach(::apply)
            arg<VersionRow?>(5)?.let { baseline ->
                if (versions.none { it.first == key && it.second.version == baseline.version }) versions += key to baseline
            }
            versions += key to thirdArg<VersionRow>()
            onCommit()
            true
        }
    }

    fun versionsOf(graphId: String): List<VersionRow> = versions.filter { it.first == "AGENT#$graphId" }.map { it.second }

    fun versionsOf(type: VersionedType, id: String): List<VersionRow> = versions.filter { it.first == key(type, id) }.map { it.second }

    /** Answers [repo]'s reads of agents and steps from [graphs] and [nodes]. */
    fun backReadsOf(repo: GraphRepository) {
        coEvery { repo.getCustomerGraph(any()) } answers { graphs[firstArg()] }
        repo.answersNodes { owner -> nodes[owner].orEmpty().toList() }
        repo.answersNodesById { nodes }
        repo.answersGraphs { owner -> graphs.values.filter { it[CUSTOMER_ID_KEY]?.s() == owner } }
    }

    private fun apply(item: TransactWriteItem) {
        item.put()?.let { put ->
            val row = put.item()
            when (put.tableName()) {
                ENTITY_VERSIONS_TABLE -> versions += row.getValue(ENTITY_KEY).s() to versionRowOf(row)
                CUSTOMER_GRAPHS_TABLE -> graphs[row.getValue(GRAPH_ID_KEY).s()] = row
                CUSTOMER_GRAPH_NODES_TABLE -> {
                    val id = row.getValue(NODE_ID_KEY).s()
                    nodes.values.forEach { list -> list.removeAll { it[NODE_ID_KEY]?.s() == id } }
                    nodes.getOrPut(row.getValue(CUSTOMER_ID_KEY).s()) { mutableListOf() } += row
                }
                else -> onPut(put.tableName(), row)
            }
        }
        item.delete()?.let(onDelete)
        // An agent's commit updates only to soft-delete a step it no longer has.
        item.update()?.let { update ->
            if (update.tableName() != CUSTOMER_GRAPH_NODES_TABLE) return@let onUpdate(update)
            val id = update.key().getValue(NODE_ID_KEY).s()
            nodes.values.forEach { list -> list.removeAll { it[NODE_ID_KEY]?.s() == id } }
        }
    }

    private fun versionRowOf(item: Map<String, AttributeValue>) = VersionRow(
        version = item.getValue(EntityVersionRepository.VERSION).n().toInt(),
        ownerId = item.getValue(CUSTOMER_ID_KEY).s(),
        authorId = item.getValue(EntityVersionRepository.AUTHOR_ID).s(),
        createdAt = item.getValue(EntityVersionRepository.CREATED_AT).s(),
        reason = item.getValue(EntityVersionRepository.REASON).s(),
        message = item[EntityVersionRepository.MESSAGE]?.s(),
        details = item[EntityVersionRepository.DETAILS]?.m()?.mapValues { it.value.s() }.orEmpty(),
        snapshot = item[EntityVersionRepository.SNAPSHOT]?.s(),
        editedAt = item[EntityVersionRepository.EDITED_AT]?.s(),
    )
}
