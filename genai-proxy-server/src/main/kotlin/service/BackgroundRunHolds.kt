package com.genflowly.service

import com.genflowly.models.AIVendor
import com.genflowly.utils.TtlCache
import java.time.Duration

/**
 * What a customer's background generations hold back from after a failure that would only come again:
 * the models their vendors don't have, and the persona backfill after a failed one. A key they save ends
 * both ([forget]). Kept per process: another instance finds out for itself, by one failed call.
 */
class BackgroundRunHolds(nanoTime: () -> Long = System::nanoTime) {
    private data class GoneModel(val customerId: String, val vendor: AIVendor, val model: String)

    // Access to a model differs between accounts, and a vendor can still open one.
    private val gone = TtlCache<GoneModel, Unit>(MODEL_GONE_FOR, CAPACITY, nanoTime)
    private val paused = TtlCache<String, Unit>(BACKFILL_PAUSE, CAPACITY, nanoTime)

    fun modelGone(customerId: String, vendor: AIVendor, model: String) = gone.put(GoneModel(customerId, vendor, model), Unit)

    fun isModelGone(customerId: String, vendor: AIVendor, model: String): Boolean = gone.get(GoneModel(customerId, vendor, model)) != null

    fun pauseBackfill(customerId: String) = paused.put(customerId, Unit)

    fun isBackfillPaused(customerId: String): Boolean = paused.get(customerId) != null

    fun forget(customerId: String) {
        gone.invalidateIf { it.customerId == customerId }
        paused.invalidate(customerId)
    }

    companion object {
        val MODEL_GONE_FOR: Duration = Duration.ofHours(6)
        val BACKFILL_PAUSE: Duration = Duration.ofHours(1)
        private const val CAPACITY = 10_000
    }
}
