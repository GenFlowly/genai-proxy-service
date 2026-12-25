package com.genflowly.utils

import com.genflowly.config.AppConfig

/**
 * Admin access is a config-driven allowlist checked after normal
 * authentication:
 *  - AppConfig.adminCustomerIds (ADMIN_CUSTOMER_IDS)
 *  - AppConfig.adminEmails (ADMIN_EMAILS): matched case-insensitively against
 *    the customer's profile email, which must be one Auth0 marked verified
 *    ([emailVerified]) and on AppConfig.adminEmailDomain
 * A customer matching either list is an admin. Both lists empty: nobody is.
 */
fun isAdminProfile(customerId: String, email: String?, emailVerified: Boolean, appConfig: AppConfig): Boolean {
    if (customerId.lowercase() in appConfig.adminCustomerIds) return true
    if (appConfig.adminEmails.isEmpty() || !emailVerified) return false
    val normalized = email?.trim()?.lowercase() ?: return false
    if (normalized.substringAfterLast('@', "") != appConfig.adminEmailDomain) return false
    return normalized in appConfig.adminEmails
}
