package com.genflowly.utils

import com.genflowly.config.AppConfig
import com.genflowly.service.CustomerProfileService
import io.ktor.server.application.ApplicationCall
import io.ktor.server.auth.jwt.JWTPrincipal
import io.ktor.server.auth.principal

/**
 * Admin access is a config-driven allowlist checked after normal
 * authentication:
 *  - the customer's profile email must be on AppConfig.adminEmailDomain
 *    (customerId-allowlisted accounts are exempt from the domain check)
 *  - AppConfig.adminEmails (ADMIN_EMAILS): matched case-insensitively against
 *    the customer's profile email
 *  - AppConfig.adminCustomerIds (ADMIN_CUSTOMER_IDS)
 * A customer matching either list is an admin. Both lists empty: nobody is.
 */
fun isAdminProfile(customerId: String, email: String?, appConfig: AppConfig): Boolean {
    if (customerId.lowercase() in appConfig.adminCustomerIds) return true
    if (appConfig.adminEmails.isEmpty()) return false
    val normalized = email?.trim()?.lowercase() ?: return false
    if (normalized.substringAfterLast('@', "") != appConfig.adminEmailDomain) return false
    return normalized in appConfig.adminEmails
}

/** [isAdminProfile] for a customer known only by id: one read of its profile through `customerIdIndex`. */
suspend fun isAdminCustomer(
    customerId: String,
    customerProfileService: CustomerProfileService,
    appConfig: AppConfig
): Boolean {
    if (customerId.lowercase() in appConfig.adminCustomerIds) return true
    if (appConfig.adminEmails.isEmpty()) return false
    val profile = customerProfileService.getProfileByCustomerId(customerId) ?: return false
    return isAdminProfile(customerId, profile["email"]?.s(), appConfig)
}

/**
 * Whether the caller, already resolved to [customerId], is an admin. A signed-in
 * caller's answer comes with its cached identity; a developer API key's needs a
 * profile read.
 */
suspend fun ApplicationCall.callerIsAdmin(
    customerId: String,
    customerProfileService: CustomerProfileService,
    appConfig: AppConfig
): Boolean {
    val jwt = principal<JWTPrincipal>()
    val sub = jwt?.payload?.getClaim("sub")?.asString()
        ?: return isAdminCustomer(customerId, customerProfileService, appConfig)
    val identity = customerProfileService.resolveIdentity(sub, jwt.payload.getClaim("azp").asString())
    return identity?.customerId == customerId && identity.isAdmin
}
