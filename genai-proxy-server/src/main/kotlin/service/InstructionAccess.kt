package com.genflowly.service

import com.genflowly.DynamoDBConstants.SYSTEM_GRAPH_OWNER
import com.genflowly.models.Instruction
import com.genflowly.repository.InstructionRepository
import com.genflowly.repository.ItemHead
import com.genflowly.utils.PARALLEL_READS
import com.genflowly.utils.mapConcurrently

/** Whether a customer may read an instruction somebody else made ([InstructionService.canRead]). */
fun interface InstructionAccess {
    suspend fun canRead(customerId: String, instructionId: String, creator: String): Boolean
}

/**
 * Instructions read by an id a request or a stored item names: the one rule for what a customer's agents and
 * helpers may name, and for what an export or a step shows of it. Their own, a System one, or one [access] lets
 * them read; without [access] only the first two. One they may not read is answered as one that doesn't exist.
 * Here that takes the same reads too; other lookups by id answer alike but may read less for a missing one, which
 * is accepted: ids are random, so the time taken only says something about an id the caller already has.
 */
class ReadableInstructions(private val instructions: InstructionRepository, private val access: InstructionAccess? = null) {

    /** The newest version of [id] without its text, when [customerId] may read it. */
    suspend fun head(customerId: String, id: String, consistent: Boolean = false): ItemHead? {
        val head = instructions.head(id, consistent)
        return head.takeIf { mayRead(customerId, id, head?.creator) }
    }

    /** What [id]'s [version], or its newest, is called, when [customerId] may read it. */
    suspend fun name(customerId: String, id: String, version: Int?): String? = named(customerId, id, version)?.name

    /** Those of [ids] that [customerId] may read, one made a moment ago included. */
    suspend fun readable(customerId: String, ids: Collection<String>): Set<String> = headsOf(customerId, ids, consistent = true).map { it.id }.toSet()

    private suspend fun headsOf(customerId: String, ids: Collection<String>, consistent: Boolean = false): List<ItemHead> =
        ids.distinct().mapConcurrently(PARALLEL_READS) { head(customerId, it, consistent) }.filterNotNull()

    /** What [show] makes of the newest version of each of [ids] that [customerId] may read, by id; about 1 MB of them is held at a time. */
    suspend fun <T : Any> newest(customerId: String, ids: Collection<String>, show: (Instruction) -> T?): Map<String, T> {
        val shown = HashMap<String, T>()
        instructions.rowsOf(headsOf(customerId, ids)).collect { row -> show(row)?.let { shown[row.id] = it } }
        return shown
    }

    private suspend fun named(customerId: String, id: String, version: Int?): InstructionRepository.Named? {
        val named = instructions.nameOf(id, version)
        return named.takeIf { mayRead(customerId, id, named?.creator) }
    }

    private suspend fun mayRead(customerId: String, id: String, creator: String?): Boolean =
        creator == customerId || creator == SYSTEM_GRAPH_OWNER || access?.canRead(customerId, id, creator ?: NOBODY) == true

    private companion object {
        /** Who made an instruction that doesn't exist: no customer has this id. */
        const val NOBODY = "NOBODY"
    }
}
