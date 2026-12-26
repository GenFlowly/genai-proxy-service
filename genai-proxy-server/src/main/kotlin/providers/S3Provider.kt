package com.genflowly.providers

import com.genflowly.models.AttachmentObjectInfo
import java.time.Duration
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import mu.KLogger
import software.amazon.awssdk.core.sync.RequestBody
import software.amazon.awssdk.services.s3.S3Client
import software.amazon.awssdk.services.s3.model.Delete
import software.amazon.awssdk.services.s3.model.DeleteObjectsRequest
import software.amazon.awssdk.services.s3.model.GetObjectRequest
import software.amazon.awssdk.services.s3.model.HeadObjectRequest
import software.amazon.awssdk.services.s3.model.HeadObjectResponse
import software.amazon.awssdk.services.s3.model.ListObjectVersionsRequest
import software.amazon.awssdk.services.s3.model.ListObjectsV2Request
import software.amazon.awssdk.services.s3.model.NoSuchKeyException
import software.amazon.awssdk.services.s3.model.ObjectIdentifier
import software.amazon.awssdk.services.s3.model.PutObjectRequest
import software.amazon.awssdk.services.s3.presigner.S3Presigner
import software.amazon.awssdk.services.s3.presigner.model.GetObjectPresignRequest
import software.amazon.awssdk.services.s3.presigner.model.PutObjectPresignRequest

class S3Provider(
    private val s3Client: S3Client,
    private val s3Presigner: S3Presigner,
    private val logger: KLogger,
    private val bucket: String
) {

    /**
     * Presigned URL the browser PUTs the image bytes to. A content type given is part of the
     * signature; without one the uploader's own Content-Type header is stored as it comes.
     */
    suspend fun presignPut(
        key: String,
        mediaType: String?,
        expiry: Duration = Duration.ofMinutes(15)
    ): String = withContext(Dispatchers.IO) {
        requireBucket()
        val objectRequest = PutObjectRequest.builder()
            .bucket(bucket)
            .key(key)
            .apply { mediaType?.let { contentType(it) } }
            .build()
        val presignRequest = PutObjectPresignRequest.builder()
            .signatureDuration(expiry)
            .putObjectRequest(objectRequest)
            .build()
        s3Presigner.presignPutObject(presignRequest).url().toString()
    }

    /** Presigned URL the browser GETs to render a stored attachment. */
    suspend fun presignGet(
        key: String,
        expiry: Duration = Duration.ofHours(1)
    ): String = withContext(Dispatchers.IO) {
        requireBucket()
        val objectRequest = GetObjectRequest.builder()
            .bucket(bucket)
            .key(key)
            .build()
        val presignRequest = GetObjectPresignRequest.builder()
            .signatureDuration(expiry)
            .getObjectRequest(objectRequest)
            .build()
        s3Presigner.presignGetObject(presignRequest).url().toString()
    }

    /** Object metadata, or null when the key does not exist. */
    suspend fun head(key: String): AttachmentObjectInfo? = withContext(Dispatchers.IO) {
        requireBucket()
        try {
            val response: HeadObjectResponse = s3Client.headObject(
                HeadObjectRequest.builder().bucket(bucket).key(key).build()
            )
            AttachmentObjectInfo(sizeBytes = response.contentLength(), contentType = response.contentType())
        } catch (e: NoSuchKeyException) {
            null
        } catch (e: Exception) {
            logger.error(e) { "Failed to head S3 object $key" }
            throw e
        }
    }

    /** Stores [text] at [key]. */
    suspend fun putText(key: String, text: String, contentType: String = "application/json") = withContext(Dispatchers.IO) {
        requireBucket()
        s3Client.putObject(
            PutObjectRequest.builder().bucket(bucket).key(key).contentType(contentType).build(),
            RequestBody.fromString(text),
        )
        Unit
    }

    /** The text at [key], or null when there is none. */
    suspend fun getText(key: String): String? = withContext(Dispatchers.IO) {
        requireBucket()
        try {
            s3Client.getObjectAsBytes(GetObjectRequest.builder().bucket(bucket).key(key).build()).asUtf8String()
        } catch (e: NoSuchKeyException) {
            null
        }
    }

    /** False when ATTACHMENTS_BUCKET is unset (a local run without S3). */
    val isConfigured: Boolean get() = bucket.isNotBlank()

    /** Every key under [prefix]. */
    suspend fun listKeys(prefix: String): List<String> = withContext(Dispatchers.IO) {
        requireBucket()
        s3Client.listObjectsV2Paginator(ListObjectsV2Request.builder().bucket(bucket).prefix(prefix).build())
            .contents()
            .map { it.key() }
    }

    /** Deletes [keys], up to 1,000 per request. Returns the keys S3 failed to delete. */
    suspend fun deleteObjects(keys: List<String>): List<String> = withContext(Dispatchers.IO) {
        requireBucket()
        keys.distinct().chunked(MAX_KEYS_PER_DELETE).flatMap { batch ->
            s3Client.deleteObjects(
                DeleteObjectsRequest.builder()
                    .bucket(bucket)
                    .delete(
                        Delete.builder()
                            .objects(batch.map { ObjectIdentifier.builder().key(it).build() })
                            .quiet(true)
                            .build()
                    )
                    .build()
            ).errors().map { it.key() }
        }
    }

    /**
     * Deletes, by version id, every version and delete marker of the keys
     * under [prefix] that [matches] accepts. The bucket is versioned, so an
     * object [deleteObjects] removed leaves its bytes behind as a noncurrent
     * version until the lifecycle rule expires it; an erasure takes those
     * too. Needs s3:ListBucketVersions and s3:DeleteObjectVersion; without
     * them S3 answers 403 (an S3Exception). Returns how many it deleted.
     * Throws when S3 refuses any.
     */
    suspend fun deleteAllVersions(prefix: String, matches: (String) -> Boolean = { true }): Int = withContext(Dispatchers.IO) {
        requireBucket()
        val versions = s3Client.listObjectVersionsPaginator(ListObjectVersionsRequest.builder().bucket(bucket).prefix(prefix).build())
            .flatMap { page ->
                page.versions().filter { matches(it.key()) }.map { ObjectIdentifier.builder().key(it.key()).versionId(it.versionId()).build() } +
                    page.deleteMarkers().filter { matches(it.key()) }.map { ObjectIdentifier.builder().key(it.key()).versionId(it.versionId()).build() }
            }
        val failed = versions.chunked(MAX_KEYS_PER_DELETE).sumOf { batch ->
            s3Client.deleteObjects(
                DeleteObjectsRequest.builder().bucket(bucket).delete(Delete.builder().objects(batch).quiet(true).build()).build()
            ).errors().size
        }
        check(failed == 0) { "$failed file version(s) could not be deleted" }
        versions.size
    }

    private fun requireBucket() {
        check(bucket.isNotBlank()) { "ATTACHMENTS_BUCKET environment variable is not set" }
    }

    private companion object {
        const val MAX_KEYS_PER_DELETE = 1000
    }
}
