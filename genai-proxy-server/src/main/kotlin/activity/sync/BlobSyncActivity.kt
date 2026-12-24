package com.genflowly.activity.sync

import com.genflowly.Routes
import com.genflowly.activity.desktop.desktopRunnerRoutes
import com.genflowly.activity.desktop.jsonBody
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.SyncMessage
import com.genflowly.messages.respondInternalError
import com.genflowly.messages.respondMessage
import com.genflowly.service.AttachmentService
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.DesktopReleaseService
import com.genflowly.utils.requireAuthenticatedCustomerId
import io.github.smiley4.ktoropenapi.post
import io.ktor.http.ContentType
import io.ktor.http.HttpStatusCode
import io.ktor.server.response.respondText
import io.ktor.server.routing.Route
import java.time.Duration
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** The most keys one call may name, put and get together. */
const val MAX_SYNC_BLOB_KEYS = 100

/**
 * The Mac's attachments both ways (UA-638): the sidecar names the attachment keys its sync
 * pushed or pulled, and gets presigned S3 URLs to move the bytes itself. Signed in and gated
 * like the runner's routes.
 */
fun Route.registerBlobSyncRoutes(
    attachments: AttachmentService,
    customerProfileService: CustomerProfileService,
    urlLifetime: Duration,
    releases: DesktopReleaseService? = null,
) {
    desktopRunnerRoutes(releases) {
        post(Routes.SYNC_BLOBS, {
            tags("Sync")
            summary = "Presigned URLs for the Mac's attachment blobs"
            description = "Body { put: [key], get: [key] }, every key under the account's own customers/<customerId>/ prefix " +
                "(else 403 SYNC_FORBIDDEN) and at most $MAX_SYNC_BLOB_KEYS keys in all (else 413 SYNC_TOO_LARGE). Answers " +
                "{ put: { key: url }, get: { key: url }, missing: [key], expiresAt }: a presigned PUT for each put key the bucket " +
                "lacks (a key it has needs no upload and isn't answered), a presigned GET for each get key it has, and the get " +
                "keys it lacks as missing. The URLs are good until expiresAt. A PUT binds no content type: send the bytes with " +
                "the type they are."
        }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val body = call.jsonBody() ?: return@post call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.INVALID_REQUEST_BODY)
            val put = body.keys("put") ?: return@post call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.INVALID_REQUEST_BODY)
            val get = body.keys("get") ?: return@post call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.INVALID_REQUEST_BODY)
            if (put.size + get.size > MAX_SYNC_BLOB_KEYS) {
                return@post call.respondMessage(
                    HttpStatusCode.PayloadTooLarge, SyncMessage.SYNC_TOO_LARGE,
                    "maxRows" to MAX_SYNC_BLOB_KEYS.toString(), "maxBytes" to (MAX_SYNC_PUSH_BYTES / 1024 / 1024).toString(),
                )
            }
            (put + get).firstOrNull { !attachments.ownsKey(customerId, it) }?.let { key ->
                return@post call.respondMessage(HttpStatusCode.Forbidden, SyncMessage.SYNC_FORBIDDEN, "table" to "blobs", "id" to key)
            }
            val urls = try {
                attachments.syncUrls(customerId, put, get, urlLifetime)
            } catch (e: Exception) {
                return@post call.respondInternalError(e)
            }
            val reply = buildJsonObject {
                put("put", buildJsonObject { urls.put.forEach { (key, url) -> put(key, url) } })
                put("get", buildJsonObject { urls.get.forEach { (key, url) -> put(key, url) } })
                put("missing", buildJsonArray { urls.missing.forEach { add(JsonPrimitive(it)) } })
                put("expiresAt", urls.expiresAt.toString())
            }
            call.respondText(reply.toString(), ContentType.Application.Json)
        }
    }
}

/** The body's [name] as a list of keys: absent or null is none; anything but an array of strings is null (refused). */
private fun JsonObject.keys(name: String): List<String>? {
    val value = this[name] ?: return emptyList()
    if (value is JsonNull) return emptyList()
    val array = value as? JsonArray ?: return null
    return array.map { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.content ?: return null }
}
