package com.genflowly.service

import com.genflowly.messages.AttachmentMessage
import com.genflowly.messages.requireInput
import com.genflowly.providers.S3Provider
import java.time.Duration
import java.time.Instant
import java.util.UUID
import com.genflowly.models.AttachmentUpload
import com.genflowly.models.MAX_ATTACHMENT_SIZE_BYTES
import com.genflowly.models.MAX_PDF_SIZE_BYTES
import com.genflowly.models.attachmentS3Key
import com.genflowly.models.isPdfAttachmentMediaType
import com.genflowly.models.normalizeAttachmentMediaType
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import org.slf4j.LoggerFactory

/**
 * Attachment uploads/downloads: media-type normalization, id minting,
 * customer-scoped S3 keys and presigned URL orchestration. S3Provider stays a
 * thin presigning client underneath.
 */
class AttachmentService(
    private val s3Provider: S3Provider
) {
    private val logger = LoggerFactory.getLogger("AttachmentService")

    /**
     * Mints an attachment id and presigns the upload. Any media type is
     * accepted: the declared type is normalized (blank or malformed values
     * become application/octet-stream, never rejected) and the retrieval-server
     * later converts/compresses the image for each LLM vendor. The returned
     * [AttachmentUpload.mediaType] is the effective type bound into the
     * presigned PUT — the client must upload with exactly that Content-Type.
     * Throws IllegalArgumentException with a client-facing message for a
     * non-positive size, a PDF over [MAX_PDF_SIZE_BYTES] or anything else over
     * [MAX_ATTACHMENT_SIZE_BYTES]. The declared size is advisory (a presigned
     * PUT can't enforce a size at S3), so the generation validator HEADs the
     * stored object and re-checks the real size before it reaches the model.
     */
    suspend fun createUploadUrl(customerId: String, mediaType: String?, sizeBytes: Long): AttachmentUpload {
        requireInput(sizeBytes >= 1, AttachmentMessage.ATTACHMENT_SIZE_TOO_SMALL)

        val effectiveMediaType = normalizeAttachmentMediaType(mediaType)
        if (isPdfAttachmentMediaType(effectiveMediaType)) {
            requireInput(
                sizeBytes <= MAX_PDF_SIZE_BYTES,
                AttachmentMessage.ATTACHMENT_UPLOAD_PDF_TOO_LARGE,
                "maxMb" to MAX_PDF_SIZE_BYTES / (1024 * 1024)
            )
        } else {
            requireInput(
                sizeBytes <= MAX_ATTACHMENT_SIZE_BYTES,
                AttachmentMessage.ATTACHMENT_UPLOAD_TOO_LARGE,
                "maxMb" to MAX_ATTACHMENT_SIZE_BYTES / (1024 * 1024)
            )
        }
        val attachmentId = UUID.randomUUID().toString()
        val s3Key = attachmentS3Key(customerId, attachmentId)
        val uploadUrl = s3Provider.presignPut(s3Key, effectiveMediaType)

        // The declared type is raw client input of any length: log a bounded prefix only
        logger.info(
            "Presigned attachment upload for customer {}: id={} declaredMediaType={} mediaType={} sizeBytes={}",
            customerId, attachmentId, mediaType?.take(100), effectiveMediaType, sizeBytes
        )

        return AttachmentUpload(
            attachmentId = attachmentId,
            s3Key = s3Key,
            mediaType = effectiveMediaType,
            uploadUrl = uploadUrl
        )
    }

    /**
     * Presigned GET URL for an attachment owned by the authenticated customer,
     * or null when no such object exists. The key embeds the customerId, so a
     * customer can only ever address their own objects.
     */
    suspend fun getViewUrl(customerId: String, attachmentId: String): String? {
        val s3Key = attachmentS3Key(customerId, attachmentId)
        if (s3Provider.head(s3Key) == null) return null
        return s3Provider.presignGet(s3Key)
    }

    /** The presigned URLs a Mac's blob sync asked for (UA-638), each good until [expiresAt]. */
    data class SyncUrls(val put: Map<String, String>, val get: Map<String, String>, val missing: List<String>, val expiresAt: Instant)

    /**
     * Whether [key] is one of the customer's own attachment keys: under their prefix, with no
     * segment that could leave it. The same check as the generation validator's.
     */
    fun ownsKey(customerId: String, key: String): Boolean =
        key.startsWith("customers/$customerId/") && key.split('/').none { it.isEmpty() || it == "." || it == ".." }

    /**
     * For the Mac's blob sync: a presigned PUT for each of [put] the bucket lacks (one it has
     * needs no upload), a presigned GET for each of [get] it has, and the rest of [get] as
     * missing. Every key must pass [ownsKey] first; the caller checks. The PUT binds no content
     * type: the Mac sends the type its bytes say, and S3 keeps it.
     */
    suspend fun syncUrls(customerId: String, put: List<String>, get: List<String>, lifetime: Duration): SyncUrls = coroutineScope {
        val keys = (put + get).distinct()
        val present = keys.map { key -> async { key to (s3Provider.head(key) != null) } }.awaitAll().toMap()
        val expiresAt = Instant.now().plus(lifetime)
        val uploads = put.distinct().filter { present[it] == false }.map { key -> async { key to s3Provider.presignPut(key, null, lifetime) } }
        val downloads = get.distinct().filter { present[it] == true }.map { key -> async { key to s3Provider.presignGet(key, lifetime) } }
        val missing = get.distinct().filter { present[it] == false }
        logger.info("Blob sync for customer {}: put={} get={} missing={}", customerId, uploads.size, downloads.size, missing.size)
        SyncUrls(uploads.awaitAll().toMap(), downloads.awaitAll().toMap(), missing, expiresAt)
    }
}
