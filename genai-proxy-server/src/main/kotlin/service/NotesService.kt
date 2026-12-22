package com.genflowly.service

import com.genflowly.EmbeddingConstants
import com.genflowly.di.AppScope
import com.genflowly.messages.HasServerMessage
import com.genflowly.messages.NoteMessage
import com.genflowly.models.api.SaveNoteRequest
import com.genflowly.models.api.CustomerNote
import com.genflowly.models.api.GetNotesResponse
import com.genflowly.models.encoding.EncodingNoteData
import com.genflowly.models.encoding.EncodingSaveNoteRequest
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.NotesRepository
import com.genflowly.repository.PendingVectorType
import com.genflowly.repository.VectorSyncPendingRepository
import com.genflowly.providers.EncodingServerClient
import com.genflowly.models.RequestType
import kotlinx.coroutines.launch
import org.slf4j.LoggerFactory

class NoteNotFoundException : Exception(NoteMessage.NOTE_NOT_FOUND.english), HasServerMessage {
    override val serverMessage = NoteMessage.NOTE_NOT_FOUND
    override val params = emptyMap<String, String>()
}

class NotesService(
    private val encodingServerClient: EncodingServerClient,
    private val contentDeletionService: ContentDeletionService,
    private val notesRepository: NotesRepository,
    private val customerProfileRepository: CustomerProfileRepository,
    private val agentResolutionService: AgentResolutionService,
    private val generationAgentExecutor: GenerationAgentExecutor,
    private val memoryExtractionService: MemoryExtractionService,
    private val customerEntitlementService: CustomerEntitlementService,
    private val vectorSyncPendingRepository: VectorSyncPendingRepository,
    private val appScope: AppScope
) {
    private val logger = LoggerFactory.getLogger(NotesService::class.java)

    /**
     * Records the note as not in the vector DB until the encoding-server's
     * store step deletes the row, so search keyword-matches it while its embed
     * is in flight — seconds for realtime customers, up to a batch cycle for
     * batch-mode ones.
     */
    private suspend fun markPendingEmbedding(customerId: String, noteKey: String) {
        try {
            vectorSyncPendingRepository.markPending(customerId, PendingVectorType.NOTE, noteKey)
        } catch (e: Exception) {
            logger.warn("Could not record note $noteKey as pending: ${e.message}")
        }
    }

    /**
     * Generates a short descriptive title for a note via the NOTE_TITLE agent
     * (the published RequestAgentMap graph), or null when no key is stored
     * / generation produced nothing usable.
     */
    private suspend fun createNoteTitle(customerId: String, noteContent: String): String? {
        return try {
            val agent = agentResolutionService.resolve(RequestType.NOTE_TITLE, customerId)
            val result = generationAgentExecutor.executeWithCustomerKey(
                agent = agent,
                // "content" feeds the merged Title Creator agent; "noteContent"
                // keeps pre-merge published templates rendering.
                variables = mapOf(
                    "content" to noteContent.take(4000),
                    "noteContent" to noteContent.take(4000)
                ),
                customerId = customerId,
                conversationId = "note-title-generation"
            )

            val title = result.text.trim().removePrefix("\"").removeSuffix("\"").trim().take(200)
            if (title.isBlank()) null else title
        } catch (e: Exception) {
            logger.warn("Failed to generate note title for customer $customerId: ${e.message}")
            null
        }
    }

    suspend fun getNotes(customerId: String): GetNotesResponse {
        val items = notesRepository.getNotes(customerId)
        val notes = items.map { item ->
            CustomerNote(
                noteKey = item["noteKey"]?.s() ?: "",
                noteValue = item["noteValue"]?.s() ?: "",
                title = item["title"]?.s() ?: "Untitled",
                // noteCreatedAt is the client-supplied creation time; createdAt is the DDB write time
                createdAt = item["noteCreatedAt"]?.s() ?: item["createdAt"]?.s() ?: "",
                updatedAt = item["updatedAt"]?.s() ?: ""
            )
        }.sortedByDescending { it.createdAt }
        return GetNotesResponse(notes = notes)
    }

    // Generate a title only for notes still on the default title and with
    // enough content to say something meaningful about
    private fun shouldGenerateTitle(title: String, content: String): Boolean =
        (title.isBlank() || title == "Untitled") && content.trim().length >= 15

    suspend fun saveNoteAsync(customerId: String, request: SaveNoteRequest, token: String): String? {
        val requestTitle = request.data.title.takeIf { it.isNotBlank() && it != "Untitled" }

        // 1. Save to DynamoDB
        notesRepository.saveNote(
            customerId = customerId,
            noteKey = request.data.note_key,
            noteValue = request.data.note_value,
            title = request.data.title,
            createdAt = request.data.created_at
        )

        // Intermediate autosaves stop here; encoding and title generation only
        // run on the final save of an editing session (idle/blur/tab close)
        if (!request.encode) {
            return requestTitle
        }

        // Fire-and-forget: learn about the user from the finished note (the
        // encode flag already marks end-of-editing, so no extra debounce here)
        memoryExtractionService.maybeExtractFromNoteAsync(
            customerId, request.data.note_key, request.data.title, request.data.note_value
        )

        // 2. Title generation via the retrieval server, only while the note
        // still has no real title. Awaited so the response carries the title
        // back to the client, which updates its header and sidebar from it.
        var effectiveTitle = requestTitle
        if (shouldGenerateTitle(request.data.title, request.data.note_value)) {
            try {
                val title = createNoteTitle(customerId, request.data.note_value)
                if (!title.isNullOrBlank()) {
                    notesRepository.updateNoteTitle(customerId, request.data.note_key, title)
                    logger.info("Generated title for note ${request.data.note_key} (${title.length} chars)")
                    effectiveTitle = title
                }
            } catch (e: Exception) {
                logger.error("Error generating note title for ${request.data.note_key}", e)
            }
        }

        // 3. Delivery to embedding, only when the note can be both embedded and
        // stored. Flags that can't be read must not drop the note.
        if (customerEntitlementService.getOrNull(customerId)?.canIndex == false) {
            return effectiveTitle
        }
        markPendingEmbedding(customerId, request.data.note_key)

        // Batch-mode customers are swept from CustomerNotes by the encoding
        // server's accumulator, so we just flag the note here and skip the
        // synchronous /encode-notes call. Realtime customers keep the existing
        // async push.
        val prefs = try {
            customerProfileRepository.getAIConfigPreferences(customerId)
        } catch (e: Exception) {
            logger.error("Could not read embedding preferences for $customerId; defaulting to realtime", e)
            null
        }
        if (prefs?.embeddingMode == "batch") {
            val model = prefs.embeddingModelNotes ?: prefs.embeddingModel ?: EmbeddingConstants.MODEL_NAME
            try {
                notesRepository.markNotePendingEmbedding(customerId, request.data.note_key, EmbeddingConstants.modelTypeFor(model), model)
                logger.info("Flagged note ${request.data.note_key} for batch embedding ($model)")
            } catch (e: Exception) {
                logger.error("Failed to flag note ${request.data.note_key} for batch embedding", e)
            }
            return effectiveTitle
        }

        // Realtime: async call to encoding server
        val encodingRequest = EncodingSaveNoteRequest(
            dataType = "NOTE",
            client = request.client,
            modelType = EmbeddingConstants.modelTypeFor(prefs?.embeddingModelNotes ?: prefs?.embeddingModel),
            modelName = prefs?.embeddingModelNotes ?: prefs?.embeddingModel ?: EmbeddingConstants.MODEL_NAME,
            chunkSize = request.chunkSize,
            chunkOverlap = request.chunkOverlap,
            data = EncodingNoteData(
                note_key = request.data.note_key,
                noteKey = request.data.note_key,
                note_id = request.data.note_key,
                note_value = request.data.note_value,
                noteValue = request.data.note_value,
                title = effectiveTitle ?: request.data.title,
                created_at = request.data.created_at,
                createdAt = request.data.created_at
            )
        )
        appScope.launch {
            encodingServerClient.encodeNote(encodingRequest, token)
        }

        return effectiveTitle
    }

    /**
     * Permanently deletes a note everywhere it is stored (see
     * [ContentDeletionService]). Throws NoteNotFoundException when the note
     * doesn't exist.
     */
    suspend fun deleteNote(customerId: String, noteKey: String) {
        notesRepository.getNote(customerId, noteKey) ?: throw NoteNotFoundException()
        contentDeletionService.requestNoteDeletion(customerId, noteKey)
    }
}
