package com.genflowly.service

import com.genflowly.DynamoDBConstants.PART_CREATOR_KEY
import com.genflowly.DynamoDBConstants.PART_ID_KEY
import com.genflowly.DynamoDBConstants.PART_NAME_KEY
import com.genflowly.DynamoDBConstants.PART_TABLE
import com.genflowly.DynamoDBConstants.PART_TEXT_KEY
import com.genflowly.DynamoDBConstants.PART_VERSION_KEY
import com.genflowly.models.Part
import com.genflowly.models.ShareRole
import com.genflowly.repository.PartRepository
import com.genflowly.repository.ShareRepository
import com.genflowly.repository.ShareRow
import io.mockk.coEvery
import io.mockk.every
import io.mockk.mockk
import software.amazon.awssdk.services.dynamodb.model.AttributeValue

/** Parts rows and the share table for tests: [repo] and [shareRepo] answer from [rows] and [shares]. */
class FakePartStore {
    /** Parts rows by (id, version). */
    val rows = sortedMapOf<Pair<String, Int>, Part>(compareBy<Pair<String, Int>> { it.first }.thenBy { it.second })

    /** Shares by entity id: who it's shared with, and how. */
    val shares = mutableMapOf<String, MutableMap<String, ShareRole>>()

    /** Who added each share, by entity id and whom it's shared with; none for a [share] seeded without one. */
    val sharedBy = mutableMapOf<String, MutableMap<String, String>>()

    private val builder = PartRepository(mockk(relaxed = true), mockk(relaxed = true))

    val repo: PartRepository = mockk<PartRepository>(relaxed = true).also { repo ->
        coEvery { repo.getLatestVersion(any(), any()) } answers { latestOf(firstArg())?.version }
        coEvery { repo.getLatest(any(), any()) } answers { latestOf(firstArg()) }
        coEvery { repo.getLatestMany(any(), any()) } answers {
            firstArg<Collection<String>>().mapNotNull { id -> latestOf(id)?.let { id to it } }.toMap()
        }
        coEvery { repo.get(any(), any(), any()) } answers { rows[firstArg<String>() to secondArg<Int>()] }
        coEvery { repo.listVersions(any()) } answers { rows.filterKeys { it.first == firstArg<String>() }.values.toList() }
        coEvery { repo.listByCreator(any()) } answers { rows.values.filter { it.creator == firstArg<String>() } }
        every { repo.versionPut(any()) } answers { builder.versionPut(firstArg()) }
        coEvery { repo.delete(any()) } answers {
            val gone = rows.keys.filter { it.first == firstArg<String>() }
            gone.forEach { rows.remove(it) }
            gone.size
        }
    }

    val shareRepo: ShareRepository = mockk<ShareRepository>(relaxed = true).also { repo ->
        coEvery { repo.getSharesForEntity(any()) } answers { shares[firstArg()].orEmpty().map { it.key to it.value } }
        coEvery { repo.getShareRowsForEntity(any()) } answers {
            val id = firstArg<String>()
            shares[id].orEmpty().map { ShareRow(it.key, it.value, sharedBy[id]?.get(it.key)) }
        }
        coEvery { repo.getSharedEntityIdsForCustomer(any(), anyNullable()) } answers {
            val prefix = secondArg<String?>()
            shares.filter { prefix == null || it.key.startsWith(prefix) }
                .mapNotNull { (id, with) -> with[firstArg()]?.let { id to it } }
        }
        coEvery { repo.shareEntityWithCustomer(any(), any(), any(), any()) } answers {
            shares.getOrPut(firstArg()) { mutableMapOf() }[secondArg()] = arg(3)
            sharedBy.getOrPut(firstArg()) { mutableMapOf() }[secondArg()] = thirdArg()
            Unit
        }
        coEvery { repo.unshareEntityWithCustomer(any(), any()) } answers {
            shares[firstArg()]?.remove(secondArg<String>())
            Unit
        }
    }

    fun latestOf(id: String): Part? = rows.filterKeys { it.first == id }.values.maxByOrNull { it.version }

    /** Versions 1.. of [id], one per text, made by [creator]. */
    fun seed(id: String, creator: String, name: String, vararg texts: String) = texts.forEachIndexed { i, text ->
        rows[id to i + 1] = Part(id, creator, name, text, version = i + 1, createdAt = "2026-12-0${i + 1}T00:00:00Z")
    }

    fun share(id: String, with: String, role: ShareRole = ShareRole.VIEW, by: String? = null) {
        shares.getOrPut(id) { mutableMapOf() }[with] = role
        by?.let { sharedBy.getOrPut(id) { mutableMapOf() }[with] = it }
    }

    /** Keeps a Parts row a commit or a transaction puts; false for other tables. */
    fun onPut(table: String, item: Map<String, AttributeValue>): Boolean {
        if (table != PART_TABLE) return false
        val part = Part(
            id = item.getValue(PART_ID_KEY).s(),
            creator = item.getValue(PART_CREATOR_KEY).s(),
            name = item.getValue(PART_NAME_KEY).s(),
            text = item.getValue(PART_TEXT_KEY).s(),
            version = item.getValue(PART_VERSION_KEY).n().toInt(),
            createdAt = item["createdAt"]?.s(),
            syncClientId = item[com.genflowly.DynamoDBConstants.ITEM_SYNC_CLIENT_ID_KEY]?.s(),
        )
        rows[part.id to part.version] = part
        return true
    }
}
