package com.genflowly.models

import com.genflowly.messages.GenerationMessage
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.params
import com.genflowly.models.api.AIConfigPreferences

/** How long a context snapshot may grow, in rendered tokens (Settings › Defaults › Context). */
enum class SnapshotSize(val wire: String, val tokens: Int) {
    SMALL("small", 1200),
    MEDIUM("medium", 2000),
    LARGE("large", 3000);

    companion object {
        fun ofWire(value: String?): SnapshotSize? = entries.firstOrNull { it.wire == value }
    }
}

/** The context fields of one preferences save; null fields are left as stored. */
data class ContextPreferences(
    val snapshotsEnabled: Boolean? = null,
    val summarizeAtPercent: Int? = null,
    val turnsPerSnapshot: Int? = null,
    val snapshotSize: String? = null,
    val rebuildEvery: Int? = null,
    /** A blank model clears the stored choice. */
    val snapshotModel: AIConfig? = null,
) {
    companion object {
        /** Null when the save carries no context field at all. */
        fun of(prefs: AIConfigPreferences?): ContextPreferences? = prefs?.let {
            ContextPreferences(
                snapshotsEnabled = it.contextSnapshotsEnabled,
                summarizeAtPercent = it.contextSummarizeAtPercent,
                turnsPerSnapshot = it.contextTurnsPerSnapshot,
                snapshotSize = it.contextSnapshotSize,
                rebuildEvery = it.contextRebuildEvery,
                snapshotModel = it.contextSnapshotModel,
            )
        }?.takeIf { it != ContextPreferences() }
    }
}

/**
 * The account's context settings with every unset field at its default:
 * running snapshots of each conversation branch, when the thread is cut
 * behind one, and the model that writes them.
 */
data class ContextSettings(
    val enabled: Boolean = true,
    /** Share of the model's usable window the verbatim turns may fill before a snapshot stands in for older turns. */
    val summarizeAtPercent: Int = DEFAULT_SUMMARIZE_AT,
    /** C: the last C turns stay verbatim and a snapshot folds every C turns. */
    val turnsPerSnapshot: Int = DEFAULT_TURNS_PER_SNAPSHOT,
    val snapshotSize: SnapshotSize = SnapshotSize.MEDIUM,
    /** K: every K-th snapshot is rebuilt from the raw transcript instead of folded into the previous one. */
    val rebuildEvery: Int = DEFAULT_REBUILD_EVERY,
    /** Null: the helper model background tasks run on (the primary vendor's small default). */
    val snapshotModel: AIConfig? = null,
) {
    companion object {
        val SUMMARIZE_AT_CHOICES = listOf(50, 70, 85)
        const val DEFAULT_SUMMARIZE_AT = 70
        val TURNS_PER_SNAPSHOT_RANGE = 3..20
        const val DEFAULT_TURNS_PER_SNAPSHOT = 6
        val REBUILD_EVERY_RANGE = 1..20
        const val DEFAULT_REBUILD_EVERY = 5

        /** The stored preferences, defaults filling what was never set (or no longer validates). */
        fun of(prefs: AIConfigPreferences?): ContextSettings {
            if (prefs == null) return ContextSettings()
            return ContextSettings(
                enabled = prefs.contextSnapshotsEnabled ?: true,
                summarizeAtPercent = prefs.contextSummarizeAtPercent?.takeIf { it in SUMMARIZE_AT_CHOICES }
                    ?: DEFAULT_SUMMARIZE_AT,
                turnsPerSnapshot = prefs.contextTurnsPerSnapshot?.takeIf { it in TURNS_PER_SNAPSHOT_RANGE }
                    ?: DEFAULT_TURNS_PER_SNAPSHOT,
                snapshotSize = SnapshotSize.ofWire(prefs.contextSnapshotSize) ?: SnapshotSize.MEDIUM,
                rebuildEvery = prefs.contextRebuildEvery?.takeIf { it in REBUILD_EVERY_RANGE } ?: DEFAULT_REBUILD_EVERY,
                snapshotModel = prefs.contextSnapshotModel?.takeIf { it.model.isNotBlank() && it.aiVendor.name.isNotBlank() },
            )
        }

        /**
         * Refuses a save whose context fields are out of range, with the code
         * the apps translate. Null fields are left as stored, so they always pass.
         */
        fun validate(prefs: AIConfigPreferences?) {
            if (prefs == null) return
            prefs.contextSummarizeAtPercent?.let {
                if (it !in SUMMARIZE_AT_CHOICES) throw InvalidInputException(
                    GenerationMessage.GENERATION_CONTEXT_SUMMARIZE_AT_INVALID,
                    params("choices" to SUMMARIZE_AT_CHOICES.joinToString(", "))
                )
            }
            prefs.contextTurnsPerSnapshot?.let {
                if (it !in TURNS_PER_SNAPSHOT_RANGE) throw InvalidInputException(
                    GenerationMessage.GENERATION_CONTEXT_TURNS_PER_SNAPSHOT_INVALID,
                    params("min" to TURNS_PER_SNAPSHOT_RANGE.first, "max" to TURNS_PER_SNAPSHOT_RANGE.last)
                )
            }
            prefs.contextSnapshotSize?.let {
                if (SnapshotSize.ofWire(it) == null) throw InvalidInputException(
                    GenerationMessage.GENERATION_CONTEXT_SNAPSHOT_SIZE_INVALID,
                    params("choices" to SnapshotSize.entries.joinToString(", ") { size -> size.wire })
                )
            }
            prefs.contextRebuildEvery?.let {
                if (it !in REBUILD_EVERY_RANGE) throw InvalidInputException(
                    GenerationMessage.GENERATION_CONTEXT_REBUILD_EVERY_INVALID,
                    params("min" to REBUILD_EVERY_RANGE.first, "max" to REBUILD_EVERY_RANGE.last)
                )
            }
        }
    }
}
