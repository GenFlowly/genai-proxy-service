package com.genflowly.models.api

import kotlinx.serialization.Serializable

/** What a Mac sends at an interactive sign-in (UA-633): who it is, and the public half of its device key. */
@Serializable
data class RegisterDeviceRequest(
    /** The Mac app's runner id. */
    val deviceId: String,
    /** The Mac's name, as its host name says. */
    val name: String,
    /** The device key's public half, SPKI, base64. */
    val publicKey: String,
    /** The key's curve: "P-256". */
    val alg: String,
    val appVersion: String,
)

/** A Mac signed in to the account, as the device list shows it; never its public key. */
@Serializable
data class CustomerDevice(
    val id: String,
    val name: String,
    val appVersion: String,
    val registeredAt: String,
    val lastSeenAt: String,
    val revokedAt: String? = null,
    /** True for the Mac that asked, known by its user agent's runner id. */
    val current: Boolean = false,
)

@Serializable
data class GetDevicesResponse(val devices: List<CustomerDevice>)

/** One key the account's cloud handed a Mac: which kind, for which vendor, when. */
@Serializable
data class KeyDelivery(val keyKind: String, val vendor: String, val at: String)

@Serializable
data class GetDeviceAuditResponse(val deliveries: List<KeyDelivery>)

/**
 * One of the account's keys as a Mac pulls it (UA-634): which kind ("llm", "embedding", "vectordb",
 * "search"), the vendor as the cloud stores it, when and where it was last set, and the key itself
 * encrypted for that Mac's device key by the engine (graph.device_keys): nothing here opens it.
 */
@Serializable
data class DeviceKey(
    val kind: String,
    val vendor: String,
    val updatedAt: String,
    val setOn: String,
    val blob: kotlinx.serialization.json.JsonObject,
)

/** A key that is stored and that the engine couldn't open: a Mac that is to replace it has to know its version. */
@Serializable
data class UndeliveredKey(val kind: String, val vendor: String, val updatedAt: String)

/** The keys set after `since`, those of them that couldn't be handed over, and the server's clock to pull from next time. */
@Serializable
data class GetDeviceKeysResponse(val keys: List<DeviceKey>, val undelivered: List<UndeliveredKey>, val now: String)

/** A challenge for a Mac to sign with its device key, usable once until [expiresAt] (ISO-8601 UTC). */
@Serializable
data class DeviceChallengeResponse(val challenge: String, val expiresAt: String)
