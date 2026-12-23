package com.genflowly.service

/**
 * The Mac's ids of one kind of synced item and the server's, for one push.
 * A Mac id names the item made from it on an earlier push, found by the
 * client id kept on that item ([find]), or the one this push makes through
 * the kind's own create path; a server id ([isClientId] false) names itself.
 * [ids] answers the reply's id map, so a re-push after a lost reply finds
 * the same items and answers the same map.
 */
class SyncIdMapper(
    private val isClientId: (String) -> Boolean,
    private val find: suspend (clientId: String) -> String?,
) {
    /** The Mac's ids this push resolved or created, to the server's. */
    val ids = linkedMapOf<String, String>()

    /** The server id [id] names now; null when it is a Mac id nothing was made from yet. */
    suspend fun serverId(id: String): String? {
        if (!isClientId(id)) return id
        return ids[id] ?: find(id)?.also { ids[id] = it }
    }

    /**
     * Applies one pushed row: [update]s the item [id] names, or when it names
     * none yet [create]s it (null: refused) and records the server id it got.
     * Answers the server id, or null when nothing was made.
     */
    suspend fun apply(id: String, create: suspend () -> String?, update: suspend (serverId: String) -> Unit): String? {
        serverId(id)?.let { existing ->
            update(existing)
            return existing
        }
        val created = create() ?: return null
        ids[id] = created
        return created
    }
}
