package com.genflowly.models

import com.genflowly.messages.SyncMessage
import com.genflowly.messages.invalidInput

/**
 * What a sync pull answers beyond the Build and Chat rows, opt-in per pull (`kinds`): the
 * memory operation log, and usage (which only pushes; naming it on a pull changes nothing).
 */
enum class SyncKind(val wire: String) {
    MEMORY_OPS("memoryOps"),
    USAGE("usage");

    companion object {
        /**
         * The kinds a pull names, comma-separated; absent or blank is none.
         * @throws com.genflowly.messages.InvalidInputException (→ 400) SYNC_KIND_INVALID for anything else.
         */
        fun parse(value: String?): Set<SyncKind> =
            value.orEmpty().split(',').map { it.trim() }.filter { it.isNotEmpty() }
                .map { name -> entries.find { it.wire == name } ?: invalidInput(SyncMessage.SYNC_KIND_INVALID, "kind" to name) }
                .toSet()
    }
}
