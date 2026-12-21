package com.genflowly.models.api

import kotlinx.serialization.EncodeDefault
import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.Serializable

/**
 * Standard error payload returned by all endpoints on 4xx/5xx responses; built by
 * [com.genflowly.messages.errorResponse]. [code] names a
 * [com.genflowly.messages.ServerMessage] the apps translate, filling in [params]; [error] is
 * its English text, and [detail] is text the server didn't write, shown after it as is (never
 * on a 5xx). [requestId] is on every 5xx: the X-Request-Id the server logged the failure under.
 * It is left out of the body when null, so a 4xx body is the same as before it existed.
 */
@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class ErrorResponse(
    val error: String,
    val code: String,
    val params: Map<String, String>? = null,
    val detail: String? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER) val requestId: String? = null,
)

/**
 * Standard `{"status": "success"}` payload returned by mutation endpoints.
 */
@Serializable
data class StatusResponse(val status: String)

/**
 * Standard `{"success": true}` payload returned by profile-settings endpoints.
 */
@Serializable
data class SuccessResponse(val success: Boolean)
