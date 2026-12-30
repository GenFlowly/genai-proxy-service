package com.genflowly.activity.sync

import com.genflowly.Routes
import com.genflowly.activity.desktop.desktopRunnerRoutes
import com.genflowly.service.AccountEmbeddingModelService
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.DesktopReleaseService
import com.genflowly.utils.requireAuthenticatedCustomerId
import io.github.smiley4.ktoropenapi.get
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import kotlinx.serialization.Serializable

/** The account's embedding model as the Mac asks for it: null fields without an embedding key. */
@Serializable
data class SyncEmbeddingModelResponse(val model: String?, val vendor: String?, val modelName: String?)

/**
 * The model the Mac app makes its own vectors with (UA-637): the account's. Those stay on the Mac; the index makes the
 * account's from what the Mac syncs. Signed in like the runner's routes and gated on the Mac app's minimum version like them.
 */
fun Route.registerSyncEmbeddingModelRoute(
    accountModel: AccountEmbeddingModelService,
    customerProfileService: CustomerProfileService,
    releases: DesktopReleaseService? = null,
) {
    desktopRunnerRoutes(releases) {
        get(Routes.SYNC_EMBEDDING_MODEL, {
            tags("Sync")
            summary = "The account's embedding model"
            description = "{ model, vendor, modelName }: the vendor of the account's embedding key and the model it chose " +
                "(or the vendor's default), as `<provider>/<model>`; every field null without an embedding key, when a Mac " +
                "embeds on its own model."
        }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val model = accountModel.resolve(customerId)
            call.respond(SyncEmbeddingModelResponse(model?.id, model?.vendor?.name, model?.modelName))
        }
    }
}
