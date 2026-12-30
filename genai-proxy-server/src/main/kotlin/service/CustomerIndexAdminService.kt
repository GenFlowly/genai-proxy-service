package com.genflowly.service

import com.genflowly.messages.AdminMessage
import com.genflowly.messages.PaygoMessage
import com.genflowly.messages.conflict
import com.genflowly.messages.invalidInput
import com.genflowly.messages.notFound
import com.genflowly.messages.requireInput
import com.genflowly.models.IndexEvent
import com.genflowly.models.IndexEventType
import com.genflowly.models.IndexKind
import com.genflowly.models.api.AdminCustomerIndexResponse
import com.genflowly.providers.IndexStatusClient
import com.genflowly.repository.CustomerProfileRepository
import java.time.Duration

/** An admin's look at how one customer's items stand in the index, and their request to have all of them looked at again. */
class CustomerIndexAdminService(
    private val profiles: CustomerProfileRepository,
    private val index: IndexEvents,
    private val path: EmbeddingPath,
    /** Null where the stage has no index. */
    private val status: IndexStatusClient?,
) {
    suspend fun status(targetCustomerId: String): AdminCustomerIndexResponse {
        val id = known(targetCustomerId)
        return AdminCustomerIndexResponse(setUp = status != null, takesSaves = path.byTheIndex, status = status?.of(id))
    }

    /**
     * Has the items of [targetCustomerId], or those of one [kind], looked at again. What has no vectors gets them, on the
     * customer's own key; items of another model's family stay as they are until the customer asks ([OlderItems]). Refused
     * within [REST] of the last one, which may still run.
     */
    suspend fun reindex(targetCustomerId: String, kind: String?) {
        val only = kind?.let { name ->
            IndexKind.entries.find { it.wire == name }
                ?: invalidInput(AdminMessage.ADMIN_INDEX_KIND_UNKNOWN, "validKinds" to IndexKind.entries.joinToString { it.wire })
        }
        val id = known(targetCustomerId)
        if (!path.byTheIndex) conflict(AdminMessage.ADMIN_INDEX_NOT_IN_USE)
        val now = index.now()
        val event = IndexEvent(IndexEventType.REINDEX, id, only, occurredAt = now)
        if (!index.requestWith(event, profiles.reindexNoted(id, now, unlessSince = now.minus(REST))))
            conflict(AdminMessage.ADMIN_REINDEX_TOO_SOON, "minutes" to REST.toMinutes())
    }

    private suspend fun known(targetCustomerId: String): String {
        val id = targetCustomerId.trim()
        val max = CustomerAccountAdminService.MAX_CUSTOMER_ID_LENGTH
        requireInput(id.isNotEmpty() && id.length <= max, PaygoMessage.PAYGO_CUSTOMER_ID_INVALID, "max" to max)
        if (profiles.getAccount(id) == null) notFound(PaygoMessage.PAYGO_CUSTOMER_NOT_FOUND, "customerId" to id)
        return id
    }

    companion object {
        /** The time the indexer needs for 10,000 items. */
        val REST: Duration = Duration.ofHours(1)
    }
}
