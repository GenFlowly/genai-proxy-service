package com.genflowly.service

import com.genflowly.models.FrozenPart
import com.genflowly.models.Instruction
import com.genflowly.models.ShareRole
import com.genflowly.repository.InstructionRepository
import com.genflowly.repository.ItemHead
import io.mockk.coEvery
import io.mockk.every
import kotlinx.coroutines.flow.asFlow

/** [Instruction] as a list knows it before it reads its text. */
fun Instruction.head(): ItemHead = ItemHead(id, version ?: 1, creator, createdAt, storedBytes = 4096)

/** This mock answers what [shares] (entity id → who, with which role) let someone do as the real one does. */
fun SharedUsersResolver.answersRoles(shares: (String) -> List<Pair<String, ShareRole>>) {
    val resolver = this
    coEvery { resolver.roleOn(any(), any()) } answers {
        val rows = shares(firstArg()).toMap()
        val own = rows[secondArg()].takeIf { secondArg<String>() != "PUBLIC" }
        own ?: ShareRole.VIEW.takeIf { "PUBLIC" in rows }
    }
}

/** This mock answers every list read (heads, whole rows, finds) from [rows], all versions of all instructions. */
fun InstructionRepository.answersFrom(rows: () -> Collection<Instruction>) {
    val repo = this
    fun newest(of: (Instruction) -> Boolean) = rows().filter(of).groupBy { it.id }.values.map { all -> all.maxBy { it.version ?: 1 } }
    coEvery { repo.heads(any(), any()) } answers {
        val byId = newest { true }.associateBy { it.id }
        firstArg<Collection<String>>().mapNotNull { byId[it]?.head() }
    }
    coEvery { repo.head(any(), any()) } answers { newest { it.id == firstArg<String>() }.firstOrNull()?.head() }
    coEvery { repo.nameOf(any(), any()) } answers {
        val version = secondArg<Int?>()
        val row = if (version == null) newest { it.id == firstArg<String>() }.firstOrNull() else rows().firstOrNull { it.id == firstArg<String>() && it.version == version }
        row?.let { InstructionRepository.Named(it.name, it.creator) }
    }
    coEvery { repo.headsBy(any(), any()) } answers {
        newest { it.creator == firstArg<String>() }.map { it.head() }.also { secondArg<(Int) -> Unit>()(it.size) }
    }
    every { repo.rowsOf(any(), any()) } answers {
        val byKey = rows().associateBy { it.id to (it.version ?: 1) }
        firstArg<List<ItemHead>>().mapNotNull { byKey[it.id to it.version] }.asFlow()
    }
    every { repo.versionsBy(any()) } answers { rows().filter { it.creator == firstArg<String>() }.asFlow() }
    coEvery { repo.findVersion(any(), any(), any()) } answers {
        rows().filter { it.creator == firstArg<String>() && it.name == secondArg<String>() && it.instructions == thirdArg<String>() }
            .maxByOrNull { it.version ?: 1 }?.head()
    }
    coEvery { repo.findBySyncClientId(any(), any()) } answers {
        rows().firstOrNull { it.creator == firstArg<String>() && it.syncClientId == secondArg<String>() }?.id
    }
    coEvery { repo.lastShown(any(), any()) } answers {
        val frozen = rows().filter { it.id == firstArg<String>() }.sortedBy { it.version ?: 1 }.fold(emptyMap<String, FrozenPart>()) { shown, row -> shown + row.frozen }
        frozen.filterKeys { it in secondArg<Set<String>>() }
    }
    coEvery { repo.syncClientIdOf(any()) } answers { rows().firstOrNull { it.id == firstArg<String>() && it.version == 1 }?.syncClientId }
}
