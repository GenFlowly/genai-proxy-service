package com.genflowly.service

import com.genflowly.EmbeddingConstants
import com.genflowly.models.IndexEvent
import com.genflowly.models.IndexEventType
import com.genflowly.repository.CustomerProfileRepository

/**
 * What a customer saved before their embedding model moved to another family, whose vectors the new one's can't be compared
 * with. It is embedded again only when the customer asks, since their provider charges for every text of it.
 *
 * Their preferences keep the family that all of their items have been embedded with. It is noted before a key or a model
 * changes ([noteFamily]) and moves on when they ask, so what they are offered is always the difference to the model of now.
 * A model of the same family finds the older vectors as they are, and nothing is offered.
 *
 * It is noted while the stage's saves are turned back too ([EmbeddingPath]): on the day the index embeds again, a change
 * made meanwhile still waits for the customer.
 */
class OlderItems(
    private val profiles: CustomerProfileRepository,
    private val models: AccountEmbeddingModelService,
    private val entitlements: CustomerEntitlementService,
    private val index: IndexEvents,
) {
    /** Call it before anything changes the account's embedding model. The first family noted stays, however many changes follow. */
    suspend fun noteFamily(customerId: String) {
        if (!index.on) return
        val family = models.resolve(customerId, asOfNow = true)?.family ?: return
        profiles.noteEmbeddedFamily(customerId, family)
    }

    /** The model [customerId]'s older items could be embedded with again; null when they need nothing or it can't be done. */
    suspend fun offer(customerId: String): AccountEmbeddingModel? =
        if (!entitlements.indexEmbeds) null else moveOf(customerId)?.second?.takeIf { entitlements.getOrNull(customerId)?.canIndex == true }

    /**
     * Whether [customerId] hasn't asked yet. Until they do, nothing has the items without vectors of the new model queued,
     * because those with older vectors are among them.
     */
    suspend fun undecided(customerId: String): Boolean = moveOf(customerId) != null

    /** Has every item of [customerId] looked at again, once for a move however often it is asked; false when nothing is offered. */
    suspend fun embedAgain(customerId: String): Boolean {
        if (offer(customerId) == null) return false
        val (from, model) = moveOf(customerId) ?: return false
        fun event(type: IndexEventType) = IndexEvent(type, customerId, occurredAt = index.now())
        if (!index.requestWith(event(IndexEventType.REINDEX), profiles.embeddedFamilyMoves(customerId, from, model.family))) return false
        // Ends a wait that the key or the vector database before earned, which the other one doesn't.
        index.request(event(IndexEventType.QUEUE_MISSING))
        return true
    }

    private suspend fun moveOf(customerId: String): Pair<String, AccountEmbeddingModel>? {
        if (!index.on) return null
        val from = profiles.embeddedFamily(customerId) ?: return null
        return models.resolve(customerId, asOfNow = true)?.takeIf { it.family != from }?.let { from to it }
    }
}

/** The name of the vector space of this model: vectors of two models can be compared when it is the same. */
val AccountEmbeddingModel.family: String get() = EmbeddingConstants.familyOf(modelType, modelName)
