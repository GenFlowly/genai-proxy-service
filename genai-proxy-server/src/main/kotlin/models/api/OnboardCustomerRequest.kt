package com.genflowly.models

import kotlinx.serialization.Serializable

/**
 * The onboarding body. [sub] must be the token's; [name] and [picture] are display fallbacks
 * for when Auth0's /userinfo gives none. [email] is accepted from older clients and never
 * read: a profile's email comes from Auth0 alone.
 */
@Serializable
data class OnboardCustomerRequest(
    val sub: String,
    val client: String,
    val email: String? = null,
    val name: String? = null,
    val picture: String? = null
)
