package com.genflowly.utils

import com.fasterxml.jackson.core.JsonStreamContext
import net.logstash.logback.mask.ValueMasker

/**
 * Every string the JSON log encoder writes (message, stack trace, MDC and
 * argument fields) goes through [SecretRedaction.redactLog]. Wired in
 * logback.xml as the encoder's value masker, so a vendor error, an SDK
 * exception printing its request, or an upstream echoing a header can't put
 * a key into a log line whichever call site logged it.
 */
class LogValueMasker : ValueMasker {
    override fun mask(context: JsonStreamContext?, value: Any?): Any? =
        if (value is CharSequence) SecretRedaction.redactLog(value.toString()) else null
}
