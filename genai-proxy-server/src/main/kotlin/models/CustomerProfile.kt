package com.genflowly.models

import kotlinx.serialization.Serializable

@Serializable
data class CustomerProfile(
    val customerId: String,
    val sub: String,
    val client: String,
    val email: String? = null,
    val name: String? = null,
    val picture: String? = null,
    val username: String? = null,
    val isDiscoverable: Boolean = false,
    val role: ShareRole? = null,
    val onboardingCompleted: Boolean = true,
    val aiDataConsentVersion: Int? = null,
    val aiDataConsentAt: String? = null,
    /** [AccountClass] name; null on a row the class migration has not reached. */
    val accountClass: String? = null,
    /** [AccountTier] name, for PAYGO. */
    val tier: String? = null
)
