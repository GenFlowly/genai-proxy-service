package com.genflowly.utils

import com.genflowly.config.AppConfig
import java.text.Normalizer
import java.util.Locale

/**
 * Admin access is a config-driven allowlist checked after normal
 * authentication:
 *  - AppConfig.adminCustomerIds (ADMIN_CUSTOMER_IDS)
 *  - AppConfig.adminEmails (ADMIN_EMAILS): matched against the customer's
 *    profile email, which must be one Auth0 marked verified ([emailVerified]),
 *    plain ASCII ([adminEmailOf]), on AppConfig.adminEmailDomain, and from a
 *    sign-in on one of AppConfig.adminConnections when that is set
 * A customer matching either list is an admin. Both lists empty: nobody is.
 */
fun isAdminProfile(customerId: String, sub: String?, email: String?, emailVerified: Boolean, appConfig: AppConfig): Boolean {
    if (customerId.lowercase() in appConfig.adminCustomerIds) return true
    if (appConfig.adminEmails.isEmpty() || !emailVerified) return false
    if (!isAdminConnection(sub, appConfig)) return false
    val normalized = adminEmailOf(email) ?: return false
    if (normalized.substringAfterLast('@', "") != appConfig.adminEmailDomain) return false
    return normalized in appConfig.adminEmails
}

/**
 * [email] trimmed and lowercased for the admin checks, or null unless it is plain printable
 * ASCII that Unicode compatibility normalization (NFKC) leaves as it is. Lowercasing maps some
 * other characters onto ASCII letters (the Kelvin sign U+212A onto 'k'), so such an address
 * could otherwise match an allowlisted one it isn't.
 */
fun adminEmailOf(email: String?): String? {
    val trimmed = email?.trim()?.takeIf { it.isNotEmpty() } ?: return null
    if (trimmed.any { it.code !in 0x21..0x7E }) return null
    if (Normalizer.normalize(trimmed, Normalizer.Form.NFKC) != trimmed) return null
    return trimmed.lowercase(Locale.ROOT)
}

/** Whether the Auth0 connection [sub] signed in with (its prefix before '|') may hold admin, per AppConfig.adminConnections. */
fun isAdminConnection(sub: String?, appConfig: AppConfig): Boolean {
    if (appConfig.adminConnections.isEmpty()) return true
    val connection = sub?.substringBefore('|', "")?.trim()?.lowercase()?.takeIf { it.isNotEmpty() } ?: return false
    return connection in appConfig.adminConnections
}
