package com.genflowly.utils

import software.amazon.awssdk.services.dynamodb.model.DynamoDbException

/**
 * Vendor error text made safe to show, store or log. A vendor that refuses
 * a key often quotes it, whole or elided ("sk-abc...wxyz", "xa***yz"), and
 * the same wording comes back for keys that are only out of quota, so the
 * text is redacted before it reaches a response, a DynamoDB row or a log
 * line. Only `keyLast4` is ever meant to be visible.
 *
 * Replaced with [MARKER], in this order: every [redact] `secrets` value
 * verbatim; the value after a credential label ("api_key: …",
 * "Authorization: …") or in a credential query parameter ("?key=…");
 * `Bearer` tokens; tokens with a vendor key prefix;
 * masked forms with a visible head or tail ("****abcd", "ab***"); any run of
 * 20 or more key characters (letters, digits, `_ - + / =`) other than plain
 * words joined by `_`, `-` or `/` ("invalid_request_error"). Whitespace is
 * then collapsed and the result capped.
 */
object SecretRedaction {
    const val MARKER = "[redacted]"

    /** The cap for a vendor's message shown on its own, such as a toast's detail. */
    const val MAX_LENGTH = 200

    /** Longer input is cut before the patterns run, so a huge body costs no more than this. */
    private const val MAX_INPUT = 4_000

    /** Shortest secret replaced verbatim; anything shorter is too likely to be an ordinary word. */
    private const val MIN_SECRET_LENGTH = 8

    private const val KEY_CHARS = "A-Za-z0-9_\\-"

    private val LABELLED = Regex(
        "(?i)\\b(authorization|x-api-key|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|token|secret|password)" +
            "([\"']?\\s*[:=]\\s*[\"']?)(?:bearer\\s+)?[^\\s\"',;&}\\]]+"
    )
    private val QUERY_PARAM = Regex("(?i)([?&][a-z_\\-]*(?:key|token|secret|signature|sig)=)[^&\\s\"'#]+")
    private val BEARER = Regex("(?i)\\bbearer\\s+[A-Za-z0-9._~+/=\\-]+")
    private val JWT = Regex("\\beyJ[A-Za-z0-9_\\-]{8,}\\.[A-Za-z0-9_\\-]{8,}\\.[A-Za-z0-9_\\-]{8,}")
    private val VENDOR_PREFIXED = Regex(
        "(?<![A-Za-z0-9])(?:sk-|sk_|xai-|gsk_|pa-|AIza|hf_|tvly-|ek_|gfy_|fm2_|ghp_|github_pat_|xoxb-|xoxp-)" +
            "(?:[$KEY_CHARS*\\u2026]|\\.{2,})++"
    )
    private val MASKED_WITH_TAIL = Regex("(?<![$KEY_CHARS])[$KEY_CHARS]*+(?:\\*{2,}|\\u2026|\\.{3,})[$KEY_CHARS]++")
    private val MASKED_WITH_HEAD = Regex("(?<![$KEY_CHARS])[$KEY_CHARS]{2,}+\\*{2,}+")
    // Log lines carry markdown, whose bold is exactly two asterisks ("**For every pitch**"), so a
    // masked key there needs three or more ("xa***yz", "sk-********abcd") or an ellipsis.
    private val MASKED_WITH_TAIL_LOG = Regex("(?<![$KEY_CHARS])[$KEY_CHARS]*+(?:\\*{3,}|\\u2026|\\.{3,})[$KEY_CHARS]++")
    private val MASKED_WITH_HEAD_LOG = Regex("(?<![$KEY_CHARS])[$KEY_CHARS]{2,}+\\*{3,}+")
    private val LONG_RUN = Regex("(?<![$KEY_CHARS+/])[$KEY_CHARS+/]{20,}+=*+")
    private val SECRET_RUN = Regex("(?<![$KEY_CHARS+/])[$KEY_CHARS+/]{32,}+=*+")
    private val PLAIN_WORDS = Regex("[a-z]+(?:[_/\\-][a-z]+)+")
    private val UUID = Regex("(?i)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
    private val HEX = Regex("(?i)[0-9a-f_\\-]+")
    private val WHITESPACE = Regex("\\s+")
    private val TRAILING_FRAGMENT = Regex("[^\\s]*$")

    /**
     * [text] with every key-shaped token replaced by [MARKER], whitespace
     * collapsed, capped at [maxLength]; null when nothing is left. Pass the
     * key the vendor was given in [secrets] whenever the caller has it.
     */
    fun redact(text: String?, vararg secrets: String?, maxLength: Int = MAX_LENGTH): String? {
        if (text.isNullOrBlank()) return null
        var out = if (text.length > MAX_INPUT) text.take(MAX_INPUT).replace(TRAILING_FRAGMENT, "") else text
        for (secret in secrets) {
            if (secret != null && secret.length >= MIN_SECRET_LENGTH) out = out.replace(secret, MARKER)
        }
        out = patterns(out, forLog = false)
        out = LONG_RUN.replace(out) { if (PLAIN_WORDS.matches(it.value)) it.value else MARKER }
        return out.replace(WHITESPACE, " ").trim().take(maxLength).trim().takeIf { it.isNotEmpty() }
    }

    /**
     * [text] for a log line: the same tokens as [redact] replaced, but no
     * cut, no cap, whitespace kept, and only runs that look like a secret and
     * not like an id masked (32+ characters mixing cases and digits), so
     * uuids, hex hashes and `run_…` ids stay readable in Grafana. Null when
     * nothing changed, which is what a logstash ValueMasker means by "leave it".
     */
    fun redactLog(text: String?): String? {
        if (text.isNullOrEmpty()) return null
        var out = patterns(text, forLog = true)
        out = SECRET_RUN.replace(out) { if (looksLikeSecret(it.value)) MARKER else it.value }
        return out.takeIf { it != text }
    }

    private fun patterns(text: String, forLog: Boolean): String {
        var out = LABELLED.replace(text) { "${it.groupValues[1]}${it.groupValues[2]}$MARKER" }
        out = QUERY_PARAM.replace(out) { "${it.groupValues[1]}$MARKER" }
        out = BEARER.replace(out, "Bearer $MARKER")
        out = JWT.replace(out, MARKER)
        out = VENDOR_PREFIXED.replace(out, MARKER)
        out = (if (forLog) MASKED_WITH_TAIL_LOG else MASKED_WITH_TAIL).replace(out, MARKER)
        return (if (forLog) MASKED_WITH_HEAD_LOG else MASKED_WITH_HEAD).replace(out, MARKER)
    }

    private fun looksLikeSecret(run: String): Boolean {
        if (UUID.matches(run) || HEX.matches(run)) return false
        return run.any { it.isLowerCase() } && run.any { it.isUpperCase() } && run.any { it.isDigit() }
    }
}

/** Longest message kept per throwable in [redactedForLog]. */
private const val LOGGED_MESSAGE_LENGTH = 500

/** Causes followed by [redactedForLog]; deeper ones are dropped. */
private const val LOGGED_CAUSE_DEPTH = 8

/**
 * A copy of this throwable for a log line: each throwable down the cause chain keeps its class
 * name and stack trace, and its message goes through [SecretRedaction.redact]. A failure's
 * message can quote a key, a vendor's reply or the request; where it was thrown is what the log
 * needs. Suppressed throwables are left out. A request that DynamoDB calls invalid is logged by that
 * alone: its message quotes the values sent.
 */
fun Throwable.redactedForLog(): Throwable = LoggedFailure(this, 0)

private fun Throwable.quotesItsRequest() = (this as? DynamoDbException)?.awsErrorDetails()?.errorCode() == "ValidationException"

private class LoggedFailure(original: Throwable, depth: Int) : RuntimeException(
    listOfNotNull(original.javaClass.name, if (original.quotesItsRequest()) "ValidationException" else SecretRedaction.redact(original.message, maxLength = LOGGED_MESSAGE_LENGTH))
        .joinToString(": "),
    original.cause?.takeIf { it !== original && depth < LOGGED_CAUSE_DEPTH }?.let { LoggedFailure(it, depth + 1) },
) {
    init {
        stackTrace = original.stackTrace
    }

    /** The original's trace is copied in; capturing this constructor's own would be wasted work. */
    override fun fillInStackTrace(): Throwable = this
}
