package com.genflowly.utils

/** The longest profile picture URL kept; Auth0's and Gravatar's are far shorter. */
const val MAX_PICTURE_URL_CHARS = 2048

/** The longest display name kept. */
const val MAX_PROFILE_NAME_CHARS = 256

/**
 * [raw] when it can be a profile picture other people's apps load: an https URL with a host,
 * no user info, no whitespace or control characters, at most [MAX_PICTURE_URL_CHARS]. Null otherwise.
 */
fun profilePictureUrl(raw: String?): String? {
    val value = raw?.trim()?.takeIf { it.isNotEmpty() && it.length <= MAX_PICTURE_URL_CHARS } ?: return null
    if (value.any { it.isWhitespace() || it.isISOControl() }) return null
    val uri = runCatching { java.net.URI(value) }.getOrNull() ?: return null
    if (uri.scheme != "https" || uri.host.isNullOrBlank() || uri.rawUserInfo != null) return null
    return value
}

/** [raw] trimmed, without control characters and at most [MAX_PROFILE_NAME_CHARS]; null when nothing is left. */
fun profileName(raw: String?): String? =
    raw?.filterNot { it.isISOControl() }?.trim()?.takeIf { it.isNotEmpty() }?.take(MAX_PROFILE_NAME_CHARS)

private val EMAIL_ADDRESS = Regex("[^\\s@]+@[^\\s@]+")

/**
 * A profile's display name [raw] as anyone but its owner gets it: null when it holds an email address,
 * which is the name Auth0 gives whoever signed up with one. The apps show no name then.
 */
fun nameShownToOthers(raw: String?): String? = raw?.takeUnless { EMAIL_ADDRESS.containsMatchIn(it) }
