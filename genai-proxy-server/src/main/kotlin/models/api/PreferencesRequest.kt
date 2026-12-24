package com.genflowly.models.api

import kotlinx.serialization.Serializable
import com.genflowly.models.AIConfig

@Serializable
data class PreferencesRequest(
    val aiConfigPreferences: AIConfigPreferences? = null,
    val otherPreferences: Map<String, String>? = null
)

@Serializable
data class AIConfigPreferences(
    val preferredModels: List<AIConfig>? = null,
    // Embedding delivery for notes: "realtime" (synchronous /encode-notes) or
    // "batch" (swept from CustomerNotes into a Voyage batch job). Defaults to
    // realtime when unset. embeddingModel names the batch model (e.g. voyage-4-large).
    val embeddingMode: String? = null,
    // One embedding model for all of the customer's data (UA-637: the model
    // follows the account's embedding key; this names the key's model), chosen
    // once and then locked (a different model on a later save is refused with
    // 409). Older clients' per-category fields are taken in and ignored, never
    // stored or answered.
    val embeddingModel: String? = null,
    val embeddingModelConversations: String? = null,
    val embeddingModelNotes: String? = null,
    // Read-only: when the embedding model was first chosen (ISO-8601). Null
    // for a model chosen before locking existed. Ignored on save.
    val embeddingModelChosenAt: String? = null,
    // Preferred conversation agent (graphId). Empty string clears the
    // preference (revert to the server-side default agent); null leaves it
    // unchanged.
    val preferredAgentId: String? = null,
    // The Build page's preferred Code agent (graphId), kept like preferredAgentId.
    val preferredCodeAgentId: String? = null,
    // Memory switches (Settings > Defaults > Learned facts). Null = never set,
    // which means on; null on a save leaves the stored value unchanged.
    val memoryLearnFromChats: Boolean? = null,
    val memoryLearnFromNotes: Boolean? = null,
    val memoryUseInReplies: Boolean? = null,
    // Index chats for search (Settings > Defaults > Search index). Null =
    // never set, which means off; null on a save leaves the stored value
    // unchanged.
    val indexChats: Boolean? = null,
    // Context snapshots (Settings > Defaults > Context); see ContextSettings
    // for ranges and defaults. Null = never set, which means the default;
    // null on a save leaves the stored value unchanged, and an out-of-range
    // value is refused with a GENERATION_CONTEXT_* code.
    val contextSnapshotsEnabled: Boolean? = null,
    // 50, 70 or 85.
    val contextSummarizeAtPercent: Int? = null,
    // C, 3..20.
    val contextTurnsPerSnapshot: Int? = null,
    // "small" | "medium" | "large".
    val contextSnapshotSize: String? = null,
    // K, 1..20 snapshots.
    val contextRebuildEvery: Int? = null,
    // Vendor + model the snapshots run on; the vendor needs a stored key. A
    // blank model on a save clears it back to the default helper model.
    val contextSnapshotModel: AIConfig? = null,
)
