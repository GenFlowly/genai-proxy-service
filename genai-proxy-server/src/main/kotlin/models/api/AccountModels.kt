package com.genflowly.models.api

import kotlinx.serialization.Serializable

/** DELETE /api/v1/account body; [confirmation] must be "DELETE". */
@Serializable
data class DeleteAccountRequest(val confirmation: String? = null)

/**
 * DELETE /api/v1/account result. [notices] are server messages about what the
 * deletion can't do (ACCOUNT_LOGIN_NOT_DELETED when the Auth0 login can't be
 * removed); empty when it does everything.
 */
@Serializable
data class DeleteAccountResponse(val status: String, val notices: List<ErrorResponse> = emptyList())

/** DELETE /api/v1/credentials result: how many keys and credentials were removed. */
@Serializable
data class DeleteCredentialsResponse(val deleted: Int)
