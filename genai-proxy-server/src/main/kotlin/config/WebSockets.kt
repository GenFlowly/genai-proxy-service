package com.genflowly.config

import io.ktor.server.application.Application
import io.ktor.server.application.install
import io.ktor.server.websocket.WebSockets

/**
 * WebSockets for the voice session relay. A frame over [maxFrameBytes] (WEBSOCKET_MAX_FRAME_BYTES)
 * closes the session with 1009 before it is buffered: the largest legitimate client frame is an
 * `input_audio.append` of a few kilobytes (a 2048-sample PCM16 chunk, base64), so the default
 * leaves room for a client that sends a second of audio at once and no more.
 */
fun Application.configureWebSockets(maxFrameBytes: Long) {
    install(WebSockets) {
        pingPeriodMillis = 30_000
        timeoutMillis = 60_000
        maxFrameSize = maxFrameBytes
    }
}
