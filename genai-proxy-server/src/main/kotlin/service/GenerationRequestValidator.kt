package com.genflowly.service

import com.genflowly.messages.GenerationMessage
import com.genflowly.messages.invalidInput
import com.genflowly.messages.requireInput
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.AttachmentRef
import com.genflowly.models.AttachmentKind
import com.genflowly.models.ACCEPTED_ATTACHMENT_KINDS
import com.genflowly.models.MAX_ATTACHMENTS_PER_MESSAGE
import com.genflowly.models.MAX_ATTACHMENT_SIZE_BYTES
import com.genflowly.models.MAX_PDFS_PER_MESSAGE
import com.genflowly.models.MAX_PDF_SIZE_BYTES
import com.genflowly.models.PDF_MEDIA_TYPE
import com.genflowly.models.ToolDefinition
import com.genflowly.models.ToolResult
import com.genflowly.models.attachmentKind
import com.genflowly.providers.S3Provider

/**
 * The longest vendor, model, thinking level, message id or instruction id and version a turn keeps, and the most models one
 * message is sent to: far more than any app sends. They are kept on the message and in the message index, which is read for a
 * whole conversation at a time.
 */
const val MAX_TURN_FIELD_CHARS = 200
const val MAX_TURN_MODELS = 50

/**
 * Validates the caller-supplied parts of a generation request — attachments
 * and tool definitions/results — before any orchestration work starts.
 * Failures throw IllegalArgumentException with a client-facing message.
 */
class GenerationRequestValidator(
    private val s3Provider: S3Provider
) {

    /** Refuses a turn sent to more than [MAX_TURN_MODELS], or with a value or an id ([ids], by field) of more than [MAX_TURN_FIELD_CHARS]. */
    fun validateLengths(aiConfig: List<AIConfig>, vararg ids: Pair<String, String?>) {
        requireInput(aiConfig.size <= MAX_TURN_MODELS, GenerationMessage.GENERATION_TOO_MANY_MODELS, "max" to MAX_TURN_MODELS)
        val ofModels = aiConfig.flatMap { listOf("aiVendor" to it.aiVendor.name, "model" to it.model, "thinkingLevel" to it.thinkingLevel) }
        for ((field, value) in ofModels + ids) {
            requireInput((value?.length ?: 0) <= MAX_TURN_FIELD_CHARS, GenerationMessage.GENERATION_FIELD_TOO_LONG, "field" to field, "max" to MAX_TURN_FIELD_CHARS)
        }
    }

    /**
     * Rejects more than [MAX_ATTACHMENTS_PER_MESSAGE] attachments (and more than
     * [MAX_PDFS_PER_MESSAGE] PDFs), attachments the caller doesn't own (key must
     * sit under the authenticated customer's prefix), ones of an unaccepted kind
     * (see [ACCEPTED_ATTACHMENT_KINDS] — they would otherwise be silently left
     * out of the model's input), and ones that were never actually uploaded.
     * Every attachment is HEADed: an image is refused over
     * [MAX_ATTACHMENT_SIZE_BYTES], a PDF unless it is really `application/pdf`
     * and within [MAX_PDF_SIZE_BYTES] — this is the authoritative size gate,
     * since the presigned PUT can't bound the upload at S3. Runs only for the
     * current turn's attachments — history attachments were validated when their
     * message was created. Throws IllegalArgumentException with a client-facing
     * message (the generation route maps it to a 400).
     */
    suspend fun validateAttachments(attachments: List<AttachmentRef>, customerId: String) {
        if (attachments.isEmpty()) return
        requireInput(
            attachments.size <= MAX_ATTACHMENTS_PER_MESSAGE,
            GenerationMessage.GENERATION_TOO_MANY_ATTACHMENTS,
            "max" to MAX_ATTACHMENTS_PER_MESSAGE
        )
        val pdfCount = attachments.count { attachmentKind(it.mediaType) == AttachmentKind.PDF }
        requireInput(pdfCount <= MAX_PDFS_PER_MESSAGE, GenerationMessage.GENERATION_TOO_MANY_PDFS, "max" to MAX_PDFS_PER_MESSAGE)
        for (attachment in attachments) {
            requireInput(
                owns(customerId, attachment.s3Key),
                GenerationMessage.GENERATION_ATTACHMENT_NOT_OWNED,
                "attachmentId" to attachment.attachmentId
            )
            val kind = attachmentKind(attachment.mediaType)
            requireInput(
                kind in ACCEPTED_ATTACHMENT_KINDS,
                GenerationMessage.GENERATION_ATTACHMENT_TYPE_UNSUPPORTED,
                "attachmentId" to attachment.attachmentId,
                "mediaType" to attachment.mediaType.take(100)
            )
            val info = s3Provider.head(attachment.s3Key)
                ?: invalidInput(GenerationMessage.GENERATION_ATTACHMENT_NOT_UPLOADED, "attachmentId" to attachment.attachmentId)
            if (kind == AttachmentKind.PDF) {
                requireInput(
                    info.contentType == PDF_MEDIA_TYPE,
                    GenerationMessage.GENERATION_ATTACHMENT_NOT_PDF,
                    "attachmentId" to attachment.attachmentId,
                    "contentType" to info.contentType?.take(100)
                )
                requireInput(
                    info.sizeBytes <= MAX_PDF_SIZE_BYTES,
                    GenerationMessage.GENERATION_PDF_TOO_LARGE,
                    "attachmentId" to attachment.attachmentId,
                    "maxMb" to MAX_PDF_SIZE_BYTES / (1024 * 1024)
                )
            } else {
                requireInput(
                    info.sizeBytes <= MAX_ATTACHMENT_SIZE_BYTES,
                    GenerationMessage.GENERATION_ATTACHMENT_TOO_LARGE,
                    "attachmentId" to attachment.attachmentId,
                    "maxMb" to MAX_ATTACHMENT_SIZE_BYTES / (1024 * 1024)
                )
            }
        }
    }

    /**
     * Native tool types (computer use etc.) are Anthropic-only; tool-result image
     * S3 keys must belong to the authenticated customer.
     */
    fun validateTools(
        tools: List<ToolDefinition>,
        toolResults: List<ToolResult>,
        vendors: List<AIVendor>,
        customerId: String
    ) {
        val nativeTypes = tools.mapNotNull { it.type }.filter { it != "function" }
        if (nativeTypes.isNotEmpty()) {
            requireInput(
                vendors.all { it == AIVendor.CLAUDE },
                GenerationMessage.GENERATION_NATIVE_TOOLS_CLAUDE_ONLY,
                "types" to nativeTypes
            )
        }
        for (result in toolResults) {
            for (img in result.images) {
                requireInput(img.data != null || img.s3Key != null, GenerationMessage.GENERATION_TOOL_RESULT_IMAGE_EMPTY)
                img.s3Key?.let {
                    requireInput(owns(customerId, it), GenerationMessage.GENERATION_TOOL_RESULT_IMAGE_NOT_OWNED)
                }
            }
        }
    }

    /** Whether [key] is one of [customerId]'s own objects: under their prefix, with no segment that could leave it. */
    private fun owns(customerId: String, key: String): Boolean =
        key.startsWith("customers/$customerId/") && key.split('/').none { it.isEmpty() || it == "." || it == ".." }
}
