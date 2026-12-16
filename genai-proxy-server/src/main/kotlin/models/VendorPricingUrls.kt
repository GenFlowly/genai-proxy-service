package com.genflowly.models

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import mu.KotlinLogging
import java.net.URI

private val logger = KotlinLogging.logger {}

/**
 * Each vendor's public price page by provider catalog id
 * (resources/config/vendor-pricing-urls.json), for the admin allowlist's
 * "rate card" link. Only absolute https URLs are kept: the admin panel opens
 * them in a new tab, so nothing else may reach an href.
 */
object VendorPricingUrls {
    private const val RESOURCE = "/config/vendor-pricing-urls.json"

    val byProvider: Map<String, String> by lazy {
        val text = VendorPricingUrls::class.java.getResource(RESOURCE)?.readText()
        if (text == null) {
            logger.warn { "$RESOURCE is missing; no vendor has a rate card link" }
            emptyMap()
        } else {
            parse(text)
        }
    }

    fun of(providerId: String): String? = byProvider[providerId.lowercase()]

    internal fun parse(text: String): Map<String, String> =
        Json.parseToJsonElement(text).jsonObject["vendors"]?.jsonObject.orEmpty()
            .mapNotNull { (id, value) ->
                val url = (value as? JsonPrimitive)?.takeIf { it.isString }?.content?.trim()
                if (url != null && isHttpsUrl(url)) id.lowercase() to url
                else null.also { logger.warn { "Ignoring the pricing URL of $id: not an absolute https URL" } }
            }
            .toMap()

    private fun isHttpsUrl(url: String): Boolean = runCatching {
        val uri = URI(url)
        uri.scheme.equals("https", ignoreCase = true) && !uri.host.isNullOrBlank() && uri.userInfo == null
    }.getOrDefault(false)
}
