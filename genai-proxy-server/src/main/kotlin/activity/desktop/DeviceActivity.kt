package com.genflowly.activity.desktop

import com.genflowly.Routes
import com.genflowly.config.AppConfig
import com.genflowly.messages.DesktopMessage
import com.genflowly.messages.DeviceMessage
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.KeyMessage
import com.genflowly.messages.ConflictException
import com.genflowly.messages.errorResponse
import com.genflowly.messages.respondMessage
import com.genflowly.models.api.CustomerDevice
import com.genflowly.models.api.GetDeviceAuditResponse
import com.genflowly.models.api.GetDevicesResponse
import com.genflowly.models.api.RegisterDeviceRequest
import com.genflowly.repository.CustomerDeviceRepository
import com.genflowly.repository.DeviceRecord
import com.genflowly.repository.DeviceRegistration
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.DesktopReleaseService
import com.genflowly.service.DeviceKeyDeliveryService
import com.genflowly.service.KeyDeliveryUnavailableException
import com.genflowly.utils.desktopRunnerId
import com.genflowly.utils.canonicalP256PublicKey
import com.genflowly.utils.sameDeviceKey
import com.genflowly.utils.isRunnerId
import com.genflowly.utils.requireAuthenticatedCustomerId
import io.github.smiley4.ktoropenapi.get
import io.github.smiley4.ktoropenapi.post
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.ApplicationCall
import io.ktor.server.request.receiveText
import io.ktor.server.request.userAgent
import io.ktor.server.response.header
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import kotlinx.serialization.json.Json
import java.time.Duration
import java.time.Instant

/** A Mac's name, as long as a host name gets. */
const val MAX_DEVICE_NAME_CHARS = 128

/** A P-256 SPKI public key is 91 bytes; anything much longer isn't one. */
private const val MAX_PUBLIC_KEY_CHARS = 512
private const val MAX_APP_VERSION_CHARS = 64

/** The one curve a device key is made on. */
const val DEVICE_KEY_ALG = "P-256"

/**
 * How many Macs an account may hold: [maxActive] registrations not revoked, and
 * [registrationsPerHour] new ones in any hour (DEVICE_MAX_ACTIVE, DEVICE_REGISTRATIONS_PER_HOUR).
 * A Mac refreshing its own registration counts against neither.
 */
data class DeviceLimits(
    val maxActive: Int = AppConfig.DEFAULT_DEVICE_MAX_ACTIVE,
    val registrationsPerHour: Int = AppConfig.DEFAULT_DEVICE_REGISTRATIONS_PER_HOUR,
) {
    companion object {
        fun of(appConfig: AppConfig) = DeviceLimits(
            appConfig.deviceMaxActive.takeIf { it > 0 } ?: AppConfig.DEFAULT_DEVICE_MAX_ACTIVE,
            appConfig.deviceRegistrationsPerHour.takeIf { it > 0 } ?: AppConfig.DEFAULT_DEVICE_REGISTRATIONS_PER_HOUR,
        )
    }
}

private val REGISTRATION_WINDOW: Duration = Duration.ofHours(1)

private val deviceJson = Json { ignoreUnknownKeys = true }

/**
 * The Macs signed in to an account (UA-633). A Mac registers its device key at an interactive
 * sign-in; the web app lists the account's Macs, revokes one, and reads which keys the cloud
 * handed it. Signed in like the runner's routes: an Auth0 JWT only (the Mac app's or the web
 * app's, never a developer API key), with the Mac app's minimum version gate
 * ([DesktopVersionGate]) for the Mac app alone. The Mac that asks is `current` in the list,
 * known by the runner id in its user agent. A new registration counts against [limits].
 */
fun Route.registerDeviceRoutes(
    devices: CustomerDeviceRepository,
    customerProfileService: CustomerProfileService,
    releases: DesktopReleaseService? = null,
    keyDelivery: DeviceKeyDeliveryService? = null,
    limits: DeviceLimits = DeviceLimits(),
    clock: () -> Instant = Instant::now,
) {
    desktopRunnerRoutes(releases) {
        post(Routes.DEVICES, {
            tags("Devices")
            summary = "Register this Mac on the account"
            description = "Body { deviceId (the Mac app's runner id), name (at most $MAX_DEVICE_NAME_CHARS characters), " +
                "publicKey (P-256 SPKI, base64), alg (\"$DEVICE_KEY_ALG\"), appVersion }. Creates the Mac's row or " +
                "refreshes it: a Mac registers again at every sign-in, with the key it registered first " +
                "(409 DEVICE_KEY_CHANGED for another). 403 DEVICE_REVOKED once the account revoked it; a revoked Mac " +
                "that made a new key registers anew. A new Mac is refused past the account's limits: 409 " +
                "DEVICE_LIMIT_REACHED, 429 DEVICE_REGISTRATIONS_RATE_LIMITED."
        }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val body = runCatching { deviceJson.decodeFromString<RegisterDeviceRequest>(call.receiveText()) }.getOrNull()
                ?: return@post call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.INVALID_REQUEST_BODY)
            if (!isRunnerId(body.deviceId)) {
                return@post call.respondMessage(HttpStatusCode.BadRequest, DesktopMessage.DESKTOP_RUNNER_ID_INVALID, "runnerId" to body.deviceId)
            }
            val publicKey = body.canonicalPublicKey()
                ?: return@post call.respondMessage(HttpStatusCode.BadRequest, DeviceMessage.DEVICE_INVALID, "maxName" to MAX_DEVICE_NAME_CHARS)
            val existing = devices.get(customerId, body.deviceId)
            val newRegistration = existing == null || (existing.device.revokedAt != null && !sameDeviceKey(existing.publicKey, publicKey))
            if (newRegistration) {
                val counts = devices.registrationCounts(customerId, clock().minus(REGISTRATION_WINDOW))
                if (counts.active >= limits.maxActive) {
                    return@post call.respondMessage(HttpStatusCode.Conflict, DeviceMessage.DEVICE_LIMIT_REACHED, "max" to limits.maxActive)
                }
                if (counts.registeredSince >= limits.registrationsPerHour) {
                    call.response.header(HttpHeaders.RetryAfter, REGISTRATION_WINDOW.seconds.toString())
                    return@post call.respondMessage(HttpStatusCode.TooManyRequests, DeviceMessage.DEVICE_REGISTRATIONS_RATE_LIMITED)
                }
            }
            val registration = DeviceRegistration(body.deviceId, body.name.trim(), publicKey, body.alg, body.appVersion.trim())
            val record = try {
                devices.register(customerId, registration)
            } catch (e: ConflictException) {
                return@post call.respond(HttpStatusCode.Conflict, errorResponse(e.serverMessage, e.params))
            } ?: return@post call.respondMessage(HttpStatusCode.Forbidden, DeviceMessage.DEVICE_REVOKED)
            call.respond(record.shown(call))
        }

        get(Routes.DEVICES, {
            tags("Devices")
            summary = "The Macs signed in to this account"
            description = "{ devices[{ id, name, appVersion, registeredAt, lastSeenAt, revokedAt, current }] }, oldest first; " +
                "current is the Mac that asks."
        }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            call.respond(GetDevicesResponse(devices.list(customerId).map { it.shown(call) }))
        }

        post(Routes.DEVICE_REVOKE, {
            tags("Devices")
            summary = "Revoke a Mac"
            description = "The Mac gets no more keys for this account, and its next registration is refused " +
                "(DEVICE_REVOKED), on which it deletes the account's keys it holds. Revoking twice changes nothing. " +
                "404 DEVICE_NOT_FOUND for a Mac this account never registered."
        }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val deviceId = call.deviceIdOrReject() ?: return@post
            if (!devices.revoke(customerId, deviceId)) {
                return@post call.respondMessage(HttpStatusCode.NotFound, DeviceMessage.DEVICE_NOT_FOUND, "deviceId" to deviceId)
            }
            val record = devices.get(customerId, deviceId)
                ?: return@post call.respondMessage(HttpStatusCode.NotFound, DeviceMessage.DEVICE_NOT_FOUND, "deviceId" to deviceId)
            call.respond(record.shown(call))
        }

        get(Routes.DEVICE_AUDIT, {
            tags("Devices")
            summary = "The keys handed to a Mac"
            description = "{ deliveries[{ keyKind, vendor, at }] }, newest first, at most ${CustomerDeviceRepository.MAX_DELIVERIES}. " +
                "404 DEVICE_NOT_FOUND for a Mac this account never registered."
        }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val deviceId = call.deviceIdOrReject() ?: return@get
            devices.get(customerId, deviceId)
                ?: return@get call.respondMessage(HttpStatusCode.NotFound, DeviceMessage.DEVICE_NOT_FOUND, "deviceId" to deviceId)
            call.respond(GetDeviceAuditResponse(devices.deliveries(customerId, deviceId)))
        }

        if (keyDelivery != null) get(Routes.DEVICE_KEYS, {
            tags("Devices")
            summary = "The account's keys for this Mac"
            description = "Mac app only: the caller's runner id must be {deviceId}. ?since=<instant> narrows to keys set after it. " +
                "{ keys[{ kind, vendor, updatedAt, setOn, blob }], now }: each key encrypted for this Mac's device key by the engine " +
                "(the proxy can't open it), one audit delivery per key. 403 DEVICE_REVOKED once the account revoked the Mac, " +
                "404 DEVICE_NOT_FOUND for one it never registered, 503 KEY_STORE_UNAVAILABLE while the engine can't re-wrap."
        }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val deviceId = call.deviceIdOrReject() ?: return@get
            if (desktopRunnerId(call.request.userAgent()) != deviceId) {
                return@get call.respondMessage(HttpStatusCode.Forbidden, GeneralMessage.FORBIDDEN)
            }
            val since = call.request.queryParameters["since"]?.takeIf { it.isNotBlank() }?.let { raw ->
                runCatching { Instant.parse(raw) }.getOrNull()
                    ?: return@get call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.INVALID_REQUEST_FORMAT)
            }
            val record = devices.get(customerId, deviceId)
                ?: return@get call.respondMessage(HttpStatusCode.NotFound, DeviceMessage.DEVICE_NOT_FOUND, "deviceId" to deviceId)
            if (record.device.revokedAt != null) return@get call.respondMessage(HttpStatusCode.Forbidden, DeviceMessage.DEVICE_REVOKED)
            try {
                call.respond(keyDelivery.deliver(customerId, record, since))
            } catch (e: KeyDeliveryUnavailableException) {
                call.respondMessage(HttpStatusCode.ServiceUnavailable, KeyMessage.KEY_STORE_UNAVAILABLE)
            }
        }
    }
}

/** The registration's device key in its stored form ([canonicalP256PublicKey]), or null when the registration isn't valid. */
private fun RegisterDeviceRequest.canonicalPublicKey(): String? {
    val trimmedName = name.trim()
    if (trimmedName.isEmpty() || trimmedName.length > MAX_DEVICE_NAME_CHARS) return null
    if (alg != DEVICE_KEY_ALG) return null
    if (appVersion.isBlank() || appVersion.length > MAX_APP_VERSION_CHARS) return null
    if (publicKey.isBlank() || publicKey.length > MAX_PUBLIC_KEY_CHARS) return null
    return canonicalP256PublicKey(publicKey)
}

/** The device as the caller sees it: current when the caller is that Mac. */
private fun DeviceRecord.shown(call: ApplicationCall): CustomerDevice =
    device.copy(current = desktopRunnerId(call.request.userAgent()) == device.id)

/** The path's device id, or null after answering 400 for one that isn't a runner id. */
private suspend fun ApplicationCall.deviceIdOrReject(): String? {
    val deviceId = parameters["deviceId"]?.lowercase()
    if (isRunnerId(deviceId)) return deviceId
    respondMessage(HttpStatusCode.BadRequest, DesktopMessage.DESKTOP_RUNNER_ID_INVALID, "runnerId" to deviceId)
    return null
}
