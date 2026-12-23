package com.genflowly.utils

import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit

/** How many independent reads one request runs at once. */
const val PARALLEL_READS = 16

/**
 * [transform] of each element, at most [parallelism] at once, the results in
 * this collection's order. The first failure cancels the rest and is thrown,
 * as a loop's would be.
 */
suspend fun <T, R> Iterable<T>.mapConcurrently(parallelism: Int, transform: suspend (T) -> R): List<R> =
    mapConcurrently(Semaphore(parallelism), transform)

/** [mapConcurrently] under a [gate] other work shares; never call it while holding one of the gate's permits. */
suspend fun <T, R> Iterable<T>.mapConcurrently(gate: Semaphore, transform: suspend (T) -> R): List<R> = coroutineScope {
    map { item -> async { gate.withPermit { transform(item) } } }.awaitAll()
}
