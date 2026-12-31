package com.genflowly.service

import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.DELETED_AT_KEY
import com.genflowly.DynamoDBConstants.GRAPH_ID_KEY
import com.genflowly.DynamoDBConstants.NODE_ID_KEY
import com.genflowly.repository.GraphRepository
import io.mockk.coEvery
import io.mockk.every
import kotlinx.coroutines.flow.flow
import software.amazon.awssdk.services.dynamodb.model.AttributeValue

private typealias Row = Map<String, AttributeValue>

/** This mock lists [rows] of an owner as their agents, a page an agent. */
fun GraphRepository.answersGraphs(rows: (String) -> List<Row>) {
    every { graphPages(any(), *anyVararg()) } answers { val owner = firstArg<String>(); flow { rows(owner).forEach { emit(listOf(it)) } } }
}

/** This mock tells a sync of [rows], every agent there is, deleted ones too. */
fun GraphRepository.answersSync(rows: () -> Collection<Row>) {
    fun of(owner: String) = rows().filter { it[CUSTOMER_ID_KEY]?.s() == owner }
    every { syncedGraphPages(any()) } answers { val owner = firstArg<String>(); flow { of(owner).forEach { emit(listOf(it)) } } }
    coEvery { graphHeads(any(), any()) } answers { val ids = secondArg<Collection<String>>().toSet(); of(firstArg()).filter { it[GRAPH_ID_KEY]?.s() in ids } }
}

/** This mock lists [rows] of an owner as their steps, a page a step. */
fun GraphRepository.answersNodes(rows: (String) -> List<Row>) {
    every { nodePages(any(), *anyVararg()) } answers { val owner = firstArg<String>(); flow { rows(owner).forEach { emit(listOf(it)) } } }
}

/** This mock reads steps by id, whole or their types alone, from [rows], which say whose each one is. */
fun GraphRepository.answersNodesById(rows: () -> Map<String, List<Row>>) {
    fun saved(ids: Collection<String>) = rows().flatMap { (owner, nodes) -> nodes.map { mapOf(CUSTOMER_ID_KEY to AttributeValue.builder().s(owner).build()) + it } }
        .filter { it[NODE_ID_KEY]?.s() in ids }
    fun live(ids: Collection<String>) = saved(ids).filterNot { it.containsKey(DELETED_AT_KEY) }
    coEvery { getCustomerGraphNodes(any()) } answers { live(firstArg<Collection<String>>()) }
    coEvery { nodeTypesEverSaved(any()) } answers { saved(firstArg<Collection<String>>()) }
    coEvery { nodeTypes(any()) } answers { live(firstArg<Collection<String>>()) }
}
