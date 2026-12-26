package com.genflowly.models

import kotlinx.serialization.Serializable

/**
 * The onboarding body: [sub] must be the token's, and [name] is a display fallback for when
 * Auth0's /userinfo gives none. Nothing here decides anything: the app account comes from the
 * token's azp and the email from Auth0. Clients send more (email, client, picture, the rest of
 * the Auth0 user); it is read leniently and ignored.
 */
@Serializable
data class OnboardCustomerRequest(
    val sub: String,
    val name: String? = null,
)
