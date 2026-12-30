package com.genflowly.activity.sync

import com.genflowly.Routes
import com.genflowly.activity.desktop.desktopRunnerRoutes
import com.genflowly.messages.DesktopMessage
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.ServerMessage
import com.genflowly.messages.SyncMessage
import com.genflowly.messages.respondMessage
import com.genflowly.providers.EngineReply
import com.genflowly.providers.EngineVectorsClient
import com.genflowly.service.AccountEmbeddingModelService
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.DesktopReleaseService
import com.genflowly.service.EmbeddingPath
import com.genflowly.service.ReadableItems
import com.genflowly.utils.requireAuthenticatedCustomerId
import io.github.smiley4.ktoropenapi.get
import io.github.smiley4.ktoropenapi.post
import io.ktor.http.ContentType
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.ApplicationCall
import io.ktor.server.request.receiveText
import io.ktor.server.response.respond
import io.ktor.server.response.respondText
import io.ktor.server.routing.Route
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import mu.KotlinLogging

private val lenientJson = Json { ignoreUnknownKeys = true }
private val logger = KotlinLogging.logger {}

/** The account's embedding model as the Mac asks for it: null fields without an embedding key. */
@Serializable
data class SyncEmbeddingModelResponse(val model: String?, val vendor: String?, val modelName: String?)

/**
 * The Mac app's vectors (UA-637): after a sync, the sidecar asks which model the account embeds with and
 * pushes the vectors it made on it into the account's own vector DB, through the engine. Signed in like the
 * runner's routes and gated on the Mac app's minimum version like them. A push whose model isn't the
 * account's is refused (409 SYNC_EMBEDDING_MODEL_MISMATCH): the Mac resolves the model again and re-embeds.
 * Chat rows go no further than here unless the customer turned chat indexing on (UA-793), and an instruction's
 * or a part's only while the account may read the item ([ReadableItems]). An installed Mac app checks neither
 * itself. It marks every row of a push as sent on a 200, whatever it says was stored, and sends them all again on
 * anything else. Where the index embeds ([EmbeddingPath]) none of them is stored: it embeds the synced item itself.
 */
fun Route.registerVectorSyncRoutes(
    vectors: EngineVectorsClient,
    accountModel: AccountEmbeddingModelService,
    customerProfileService: CustomerProfileService,
    readableItems: ReadableItems,
    maxRows: Int,
    path: EmbeddingPath,
    releases: DesktopReleaseService? = null,
) {
    desktopRunnerRoutes(releases) {
        get(Routes.SYNC_EMBEDDING_MODEL, {
            tags("Sync")
            summary = "The account's embedding model"
            description = "{ model, vendor, modelName }: the vendor of the account's embedding key and the model it chose " +
                "(or the vendor's default), as `<provider>/<model>`; every field null without an embedding key, when a Mac " +
                "embeds on its own model and pushes nothing."
        }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val model = accountModel.resolve(customerId)
            call.respond(SyncEmbeddingModelResponse(model?.id, model?.vendor?.name, model?.modelName))
        }

        post(Routes.SYNC_VECTORS, {
            tags("Sync")
            summary = "Push vectors the Mac made on the account's model"
            description = "Body { model, modelRevision, chunkParams, rows[{ id, itemId, chunk, dataType, text, metadata, vector }] }, " +
                "at most $maxRows rows (413 SYNC_VECTORS_TOO_MANY). model must be the account's (409 " +
                "SYNC_EMBEDDING_MODEL_MISMATCH). Conversation rows are left out unless the account's indexChats preference " +
                "is on, instruction and part rows unless the account may read the item (503 when either can't be read: push again). Relayed to the engine, which writes them into the account's vector DB: { upserted }, 409 VECTOR_DB_NOT_CONFIGURED without one, 409 VECTORS_COLLECTION_STALE when " +
                "the collection there holds vectors of another revision or size of the model, which these can't be compared with."
        }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val text = call.receiveText()
            val body = text.asJsonObject() ?: return@post call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.INVALID_REQUEST_BODY)
            val rows = body["rows"] as? JsonArray ?: return@post call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.INVALID_REQUEST_BODY)
            if (rows.size > maxRows) {
                return@post call.respondMessage(HttpStatusCode.PayloadTooLarge, SyncMessage.SYNC_VECTORS_TOO_MANY, "maxRows" to maxRows.toString())
            }
            if (!call.modelIsTheAccounts(body, accountModel, customerId)) return@post
            if (path.byTheIndex) return@post call.respond(NONE_STORED)
            val allowed = try {
                rows.withoutChatsUnlessIndexed(customerId, customerProfileService).withoutUnreadableItems(customerId, readableItems)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                // A 200 would have the Mac mark the rows as pushed; on a 503 it keeps them and tries again.
                logger.warn(e) { "Vectors of $customerId not taken: can't read whether they may be" }
                return@post call.respondMessage(HttpStatusCode.ServiceUnavailable, DesktopMessage.DESKTOP_UNAVAILABLE)
            }
            when {
                allowed.size == rows.size -> call.relayEngine(vectors.upsert(customerId, text))
                allowed.isEmpty() -> call.respond(NONE_STORED)
                else -> call.relayEngine(vectors.upsert(customerId, JsonObject(body + ("rows" to JsonArray(allowed))).toString()))
            }
        }

        post(Routes.SYNC_VECTORS_DELETE, {
            tags("Sync")
            summary = "Delete items' vectors the Mac removed"
            description = "Body { model, itemIds[], dataType? }: the items' chunks go from the account's vector DB. " +
                "model must be the account's (409 SYNC_EMBEDDING_MODEL_MISMATCH). Answers { deleted }."
        }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val text = call.receiveText()
            val body = text.asJsonObject() ?: return@post call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.INVALID_REQUEST_BODY)
            if (!call.modelIsTheAccounts(body, accountModel, customerId)) return@post
            call.relayEngine(vectors.delete(customerId, text))
        }
    }
}

private val NONE_STORED = JsonObject(mapOf("upserted" to JsonPrimitive(0)))

private fun String.asJsonObject(): JsonObject? = runCatching { lenientJson.parseToJsonElement(this) as? JsonObject }.getOrNull()

/**
 * The rows that may leave the proxy: a chat's only when the customer indexes chats, and a row that doesn't
 * name a kind known to need no opt-in counts as a chat's. Throws when the preference can't be read.
 */
private suspend fun JsonArray.withoutChatsUnlessIndexed(customerId: String, profiles: CustomerProfileService): List<JsonElement> {
    val (free, chats) = partition { it.text("dataType") in KINDS_WITHOUT_OPT_IN }
    if (chats.isEmpty()) return this
    return if (profiles.indexesChats(customerId)) this else free
}

private val KINDS_WITHOUT_OPT_IN = ReadableItems.KINDS + "memory"

/** Without the rows of instructions and parts that [customerId] may not read now. Throws when that can't be read. */
private suspend fun List<JsonElement>.withoutUnreadableItems(customerId: String, readableItems: ReadableItems): List<JsonElement> {
    val items = mapNotNull { row -> row.text("dataType")?.takeIf { it in ReadableItems.KINDS }?.let { it to row.text("itemId") } }.distinct()
    if (items.isEmpty()) return this
    val readable = items.groupBy({ it.first }, { it.second }).flatMap { (kind, ids) -> readableItems.of(customerId, kind, ids.filterNotNull()).map { kind to it } }.toSet()
    return filter { row -> row.text("dataType") !in ReadableItems.KINDS || (row.text("dataType") to row.text("itemId")) in readable }
}

private fun JsonElement.text(field: String): String? = ((this as? JsonObject)?.get(field) as? JsonPrimitive)?.contentOrNull

/** True when the body's model is the account's; otherwise the 409 is sent and false comes back. */
private suspend fun ApplicationCall.modelIsTheAccounts(body: JsonObject, accountModel: AccountEmbeddingModelService, customerId: String): Boolean {
    val model = (body["model"] as? JsonPrimitive)?.contentOrNull.orEmpty()
    val expected = accountModel.resolve(customerId)?.id
    if (model.isNotEmpty() && model == expected) return true
    respondMessage(HttpStatusCode.Conflict, SyncMessage.SYNC_EMBEDDING_MODEL_MISMATCH, "model" to model, "expected" to expected.orEmpty())
    return false
}

/**
 * The engine's answer: a success as it came, a refusal (400, 409, 413) rebuilt from its code alone,
 * as one of [RELAYED_CODES] with only the params that code's text names, so no text of the engine's
 * reaches the Mac; an unknown code is INVALID_REQUEST. Anything else means it couldn't be reached.
 */
private suspend fun ApplicationCall.relayEngine(reply: EngineReply) {
    if (reply.ok) return respondText(reply.body, ContentType.Application.Json, HttpStatusCode.fromValue(reply.status))
    if (reply.status !in RELAYED_REFUSALS) return respondMessage(HttpStatusCode.ServiceUnavailable, DesktopMessage.DESKTOP_UNAVAILABLE)
    val refusal = runCatching { lenientJson.parseToJsonElement(reply.body) as? JsonObject }.getOrNull()
    val message = RELAYED_CODES[(refusal?.get("code") as? JsonPrimitive)?.contentOrNull] ?: GeneralMessage.INVALID_REQUEST
    val named = PLACEHOLDER.findAll(message.english).map { it.groupValues[1] }.toSet()
    val params = (refusal?.get("params") as? JsonObject).orEmpty()
        .filterKeys { it in named }
        .mapNotNull { (key, value) -> (value as? JsonPrimitive)?.contentOrNull?.let { key to it.filterNot(Char::isISOControl).take(MAX_PARAM_LENGTH) } }
    respondMessage(HttpStatusCode.fromValue(reply.status), message, *params.toTypedArray())
}

private val RELAYED_REFUSALS = setOf(400, 409, 413)
private val RELAYED_CODES: Map<String, ServerMessage> = listOf(
    GeneralMessage.INVALID_REQUEST, GeneralMessage.INVALID_REQUEST_BODY,
    SyncMessage.VECTORS_TOO_MANY_ROWS, SyncMessage.VECTORS_COLLECTION_STALE,
    SyncMessage.VECTOR_DB_NOT_CONFIGURED, SyncMessage.EMBEDDING_KEY_MISSING,
).associateBy { it.name }
private val PLACEHOLDER = Regex("""\{([A-Za-z][A-Za-z0-9]*)\}""")
private const val MAX_PARAM_LENGTH = 64
