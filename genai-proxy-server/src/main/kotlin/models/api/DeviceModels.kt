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
