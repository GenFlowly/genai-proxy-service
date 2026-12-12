package com.genflowly.service

import com.genflowly.DynamoDBConstants.CUSTOMER_GRAPHS_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_GRAPH_NODES_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.GRAPH_ID_KEY
import com.genflowly.DynamoDBConstants.DELETED_AT_KEY
import com.genflowly.DynamoDBConstants.NODE_ID_KEY
import com.genflowly.models.VersionedType
import com.genflowly.repository.EntityVersionRepository
import com.genflowly.repository.GraphRepository
import com.genflowly.repository.EntityVersionRepository.DraftRow
import com.genflowly.repository.EntityVersionRepository.VersionRow
import io.mockk.coEvery
import io.mockk.mockk
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem

/**
 * The versioning store for tests: a commit applies its writes to [graphs]
 * (by graphId) and [nodes] (by owner), hands puts to other tables to
 * [onPut], and keeps its version, as DynamoDB would, without checking their
 * conditions.
 */
class FakeVersionStore(
    private val graphs: MutableMap<String, Map<String, AttributeValue>> = mutableMapOf(),
    private val nodes: MutableMap<String, MutableList<Map<String, AttributeValue>>> = mutableMapOf(),
    private val onCommit: () -> Unit = {},
    private val onPut: (table: String, item: Map<String, AttributeValue>) -> Unit = { _, _ -> },
    private val onUpdate: (update: software.amazon.awssdk.services.dynamodb.model.Update) -> Unit = {},
) {
    /** Every version committed, with its item's key ("AGENT#<graphId>"). */
    val versions = mutableListOf<Pair<String, VersionRow>>()

    /** Each person's draft, by "<item key>/<customerId>". */
    val drafts = mutableMapOf<String, DraftRow>()
    private val pendingDraftDeletes = mutableListOf<String>()

    private fun key(type: VersionedType, id: String) = "${type.name}#$id"

    val repo: EntityVersionRepository = mockk<EntityVersionRepository>(relaxed = true).also { repo ->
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
        coEvery { repo.getDraft(any(), any(), any()) } answers { drafts[key(firstArg(), secondArg()) + "/" + thirdArg<String>()] }
        coEvery { repo.saveDraft(any(), any(), any(), any(), any(), anyNullable(), anyNullable()) } answers {
            val at = key(firstArg(), secondArg()) + "/" + thirdArg<String>()
            val expected = arg<Long?>(5)
            if (drafts[at]?.rev != expected) return@answers null
            DraftRow(thirdArg(), arg(3), (expected ?: 0) + 1, "now", arg(4), arg(6)).also { drafts[at] = it }
        }
        coEvery { repo.deleteDraft(any(), any(), any(), anyNullable()) } answers {
            drafts.remove(key(firstArg(), secondArg()) + "/" + thirdArg<String>())
            true
        }
        coEvery { repo.draftDelete(any(), any(), any(), any()) } answers {
            pendingDraftDeletes += key(firstArg(), secondArg()) + "/" + thirdArg<String>()
            TransactWriteItem.builder().build()
        }
        coEvery { repo.commitVersion(any(), any(), any(), any(), any(), anyNullable()) } answers {
            pendingDraftDeletes.forEach { drafts.remove(it) }
            pendingDraftDeletes.clear()
            val key = "${firstArg<VersionedType>().name}#${secondArg<String>()}"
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
        coEvery { repo.listCustomerGraphNodes(any()) } answers { nodes[firstArg()].orEmpty().toList() }
        coEvery { repo.getCustomerGraphNodes(any()) } answers {
            val ids = firstArg<Collection<String>>().toSet()
            nodes.values.flatten().filter { it[NODE_ID_KEY]?.s() in ids && !it.containsKey(DELETED_AT_KEY) }
        }
        coEvery { repo.listCustomerGraphs(any()) } answers { graphs.values.filter { it[CUSTOMER_ID_KEY]?.s() == firstArg<String>() } }
    }

    private fun apply(item: TransactWriteItem) {
        item.put()?.let { put ->
            val row = put.item()
            when (put.tableName()) {
                CUSTOMER_GRAPHS_TABLE -> graphs[row.getValue(GRAPH_ID_KEY).s()] = row
                CUSTOMER_GRAPH_NODES_TABLE -> {
                    val id = row.getValue(NODE_ID_KEY).s()
                    nodes.values.forEach { list -> list.removeAll { it[NODE_ID_KEY]?.s() == id } }
                    nodes.getOrPut(row.getValue(CUSTOMER_ID_KEY).s()) { mutableListOf() } += row
                }
                else -> onPut(put.tableName(), row)
            }
        }
        // An agent's commit updates only to soft-delete a step it no longer has.
        item.update()?.let { update ->
            if (update.tableName() != CUSTOMER_GRAPH_NODES_TABLE) return@let onUpdate(update)
            val id = update.key().getValue(NODE_ID_KEY).s()
            nodes.values.forEach { list -> list.removeAll { it[NODE_ID_KEY]?.s() == id } }
        }
    }
}
