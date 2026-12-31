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
import com.genflowly.models.api.DeviceChallengeResponse
import com.genflowly.models.api.GetDeviceAuditResponse
import com.genflowly.models.api.GetDevicesResponse
import com.genflowly.models.api.RegisterDeviceRequest
import com.genflowly.repository.CustomerDeviceRepository
import com.genflowly.repository.DeviceLimitException
import com.genflowly.repository.DeviceLimits
import com.genflowly.repository.DeviceRecord
import com.genflowly.repository.DeviceRegistration
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.DesktopReleaseService
import com.genflowly.service.DeviceKeyDeliveryService
import com.genflowly.service.KeyDeliveryUnavailableException
import com.genflowly.utils.desktopRunnerId
import com.genflowly.utils.DEVICE_PROOF_CONTEXT
import com.genflowly.utils.authenticatedAzp
import com.genflowly.utils.canonicalP256PublicKey
import com.genflowly.utils.deviceProofMessage
import com.genflowly.utils.newDeviceChallenge
import com.genflowly.utils.verifyDeviceSignature
import com.genflowly.utils.isRunnerId
import com.genflowly.utils.requireAuthenticatedCustomerId
import io.github.smiley4.ktoropenapi.get
import io.github.smiley4.ktoropenapi.post
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.ApplicationCall
import io.ktor.server.request.header
import io.ktor.server.request.receiveText
import io.ktor.server.request.userAgent
import io.ktor.server.response.header
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import kotlinx.serialization.json.Json
import java.time.Instant

/** How long a device challenge can be used. */
const val DEVICE_CHALLENGE_SECONDS = 120L
const val DEVICE_CHALLENGE_HEADER = "X-Device-Challenge"
const val DEVICE_SIGNATURE_HEADER = "X-Device-Signature"
private const val MAX_PROOF_HEADER_CHARS = 512

/** A Mac's name, as long as a host name gets. */
const val MAX_DEVICE_NAME_CHARS = 128

/** A P-256 SPKI public key is 91 bytes; anything much longer isn't one. */
private const val MAX_PUBLIC_KEY_CHARS = 512
private const val MAX_APP_VERSION_CHARS = 64
/** Room for the name of every kind of key an account can have. */
private const val MAX_AGAIN_CHARS = 2_000

/** The one curve a device key is made on. */
const val DEVICE_KEY_ALG = "P-256"


private val deviceJson = Json { ignoreUnknownKeys = true }

/**
 * The Macs signed in to an account (UA-633). A Mac registers its device key at an interactive
 * sign-in; the web app lists the account's Macs, revokes one, and reads which keys the cloud
 * handed it. Signed in like the runner's routes: an Auth0 JWT only (the Mac app's or the web
 * app's, never a developer API key), with the Mac app's minimum version gate
 * ([DesktopVersionGate]) for the Mac app alone. The Mac that asks is `current` in the list,
 * known by the runner id in its user agent. A new registration counts against [limits]. [access]
 * can keep registration, challenges and key delivery to the Mac app's own Auth0 applications,
 * and require key delivery to carry the Mac's signature over a one-use challenge, so a caller
 * that only knows a runner id gets no keys.
 */
fun Route.registerDeviceRoutes(
    devices: CustomerDeviceRepository,
    customerProfileService: CustomerProfileService,
    releases: DesktopReleaseService? = null,
    keyDelivery: DeviceKeyDeliveryService? = null,
    limits: DeviceLimits = DeviceLimits(),
    access: DeviceAccess = DeviceAccess(),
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
            if (!call.fromDesktopApp(access)) return@post
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val body = runCatching { deviceJson.decodeFromString<RegisterDeviceRequest>(call.receiveText()) }.getOrNull()
                ?: return@post call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.INVALID_REQUEST_BODY)
            if (!isRunnerId(body.deviceId)) {
                return@post call.respondMessage(HttpStatusCode.BadRequest, DesktopMessage.DESKTOP_RUNNER_ID_INVALID, "runnerId" to body.deviceId)
            }
            val publicKey = body.canonicalPublicKey()
                ?: return@post call.respondMessage(HttpStatusCode.BadRequest, DeviceMessage.DEVICE_INVALID, "maxName" to MAX_DEVICE_NAME_CHARS)
            val registration = DeviceRegistration(body.deviceId, body.name.trim(), publicKey, body.alg, body.appVersion.trim())
            val record = try {
                devices.register(customerId, registration, limits)
            } catch (e: ConflictException) {
                return@post call.respond(HttpStatusCode.Conflict, errorResponse(e.serverMessage, e.params))
            } catch (e: DeviceLimitException) {
                if (!e.rateLimited) {
                    return@post call.respondMessage(HttpStatusCode.Conflict, DeviceMessage.DEVICE_LIMIT_REACHED, "max" to e.max)
                }
                call.response.header(HttpHeaders.RetryAfter, e.retryAfterSeconds.toString())
                return@post call.respondMessage(HttpStatusCode.TooManyRequests, DeviceMessage.DEVICE_REGISTRATIONS_RATE_LIMITED)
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

        post(Routes.DEVICE_CHALLENGE, {
            tags("Devices")
            summary = "A challenge for this Mac to sign"
            description = "Mac app only. { challenge, expiresAt }: one use, for ${DEVICE_CHALLENGE_SECONDS}s. The Mac signs " +
                "\"$DEVICE_PROOF_CONTEXT\\n<customerId>\\n<deviceId>\\n<challenge>\" (UTF-8) with its device key, ECDSA P-256 " +
                "SHA-256, DER, base64, and sends challenge and signature as $DEVICE_CHALLENGE_HEADER and $DEVICE_SIGNATURE_HEADER " +
                "on GET /devices/{deviceId}/keys. A new challenge replaces the last one. 403 DEVICE_REVOKED, 404 DEVICE_NOT_FOUND."
        }) {
            if (!call.fromDesktopApp(access)) return@post
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val deviceId = call.deviceIdOrReject() ?: return@post
            val record = devices.get(customerId, deviceId)
                ?: return@post call.respondMessage(HttpStatusCode.NotFound, DeviceMessage.DEVICE_NOT_FOUND, "deviceId" to deviceId)
            if (record.device.revokedAt != null) return@post call.respondMessage(HttpStatusCode.Forbidden, DeviceMessage.DEVICE_REVOKED)
            val challenge = newDeviceChallenge()
            val expiresAt = clock().plusSeconds(DEVICE_CHALLENGE_SECONDS)
            if (!devices.issueChallenge(customerId, deviceId, challenge, expiresAt)) {
                return@post call.respondMessage(HttpStatusCode.Forbidden, DeviceMessage.DEVICE_REVOKED)
            }
            call.respond(DeviceChallengeResponse(challenge, expiresAt.toString()))
        }

        if (keyDelivery != null) get(Routes.DEVICE_KEYS, {
            tags("Devices")
            summary = "The account's keys for this Mac"
            description = "Mac app only. The Mac proves it holds its device key: $DEVICE_CHALLENGE_HEADER and " +
                "$DEVICE_SIGNATURE_HEADER from POST /devices/{deviceId}/challenge (403 DEVICE_PROOF_INVALID for a signature " +
                "that doesn't verify or a challenge used or expired; 403 DEVICE_PROOF_REQUIRED without them once the proof " +
                "is required). ?since=<instant> narrows to keys set after it (or up to a minute before, which the Mac may have already), and those &again=<kind>/<vendor>,... names (a key that was " +
                "undelivered before). { keys[{ kind, vendor, updatedAt, setOn, blob }], " +
                "undelivered[{ kind, vendor, updatedAt }], now }: " +
                "each key encrypted for this Mac's device key by the engine (the proxy can't open it), one audit delivery per key; " +
                "undelivered are those it couldn't open. updatedAt is the key's savedAt, which a save names in knownSavedAt. " +
                "403 DEVICE_REVOKED once the account revoked the Mac, 404 DEVICE_NOT_FOUND for one it never registered, " +
                "503 KEY_STORE_UNAVAILABLE while the engine can't re-wrap."
        }) {
            if (!call.fromDesktopApp(access)) return@get
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val deviceId = call.deviceIdOrReject() ?: return@get
            val proof = call.deviceProof()
            if (proof == null && access.proofRequired) {
                return@get call.respondMessage(HttpStatusCode.Forbidden, DeviceMessage.DEVICE_PROOF_REQUIRED)
            }
            if (proof == null && desktopRunnerId(call.request.userAgent()) != deviceId) {
                return@get call.respondMessage(HttpStatusCode.Forbidden, GeneralMessage.FORBIDDEN)
            }
            val since = call.request.queryParameters["since"]?.takeIf { it.isNotBlank() }?.let { raw ->
                runCatching { Instant.parse(raw) }.getOrNull()
                    ?: return@get call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.INVALID_REQUEST_FORMAT)
            }
            val again = call.request.queryParameters["again"].orEmpty()
            if (again.length > MAX_AGAIN_CHARS) return@get call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.INVALID_REQUEST_FORMAT)
            val record = devices.get(customerId, deviceId)
                ?: return@get call.respondMessage(HttpStatusCode.NotFound, DeviceMessage.DEVICE_NOT_FOUND, "deviceId" to deviceId)
            if (record.device.revokedAt != null) return@get call.respondMessage(HttpStatusCode.Forbidden, DeviceMessage.DEVICE_REVOKED)
            if (proof != null) {
                val signed = deviceProofMessage(customerId, deviceId, proof.challenge)
                val valid = verifyDeviceSignature(record.publicKey, signed, proof.signature) &&
                    devices.consumeChallenge(customerId, deviceId, proof.challenge, clock())
                if (!valid) return@get call.respondMessage(HttpStatusCode.Forbidden, DeviceMessage.DEVICE_PROOF_INVALID)
            }
            try {
                call.respond(keyDelivery.deliver(customerId, record, since, again.split(',').filter { it.isNotBlank() }.toSet()))
            } catch (e: KeyDeliveryUnavailableException) {
                call.respondMessage(HttpStatusCode.ServiceUnavailable, KeyMessage.KEY_STORE_UNAVAILABLE)
            }
        }
    }
}

/**
 * Who may register a Mac, ask for its challenge and receive its keys: tokens of the Mac app's
 * Auth0 applications ([desktopClientIds], AUTH0_DESKTOP_CLIENT_IDS; empty: any signed-in app),
 * and whether key delivery needs the device-key proof (DEVICE_KEY_PROOF_REQUIRED). Listing and
 * revoking Macs stay open to the web app.
 */
data class DeviceAccess(
    val desktopClientIds: Set<String> = emptySet(),
    val proofRequired: Boolean = false,
) {
    companion object {
        fun of(appConfig: AppConfig) = DeviceAccess(appConfig.desktopAuth0ClientIds, appConfig.deviceKeyProofRequired)
    }
}

/** A challenge and its signature, as GET /devices/{deviceId}/keys carries them. */
private data class DeviceProof(val challenge: String, val signature: String)

/** The proof headers, both present and of a plausible size, or null when the call carries none. */
private fun ApplicationCall.deviceProof(): DeviceProof? {
    val challenge = request.header(DEVICE_CHALLENGE_HEADER)?.trim()?.takeIf { it.isNotEmpty() && it.length <= MAX_PROOF_HEADER_CHARS }
    val signature = request.header(DEVICE_SIGNATURE_HEADER)?.trim()?.takeIf { it.isNotEmpty() && it.length <= MAX_PROOF_HEADER_CHARS }
    return if (challenge != null && signature != null) DeviceProof(challenge, signature) else null
}

/** False, after answering 403 DEVICE_CLIENT_NOT_ALLOWED, when [access] limits these routes to the Mac app and the token isn't its. */
private suspend fun ApplicationCall.fromDesktopApp(access: DeviceAccess): Boolean {
    if (access.desktopClientIds.isEmpty()) return true
    if (authenticatedAzp()?.trim()?.lowercase() in access.desktopClientIds) return true
    respondMessage(HttpStatusCode.Forbidden, DeviceMessage.DEVICE_CLIENT_NOT_ALLOWED)
    return false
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
