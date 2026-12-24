package com.genflowly.messages

/** The Macs signed in to an account (UA-633): registering one, listing them, revoking one. */
enum class DeviceMessage(
    override val english: String,
    override val literals: Map<String, String> = emptyMap(),
) : ServerMessage {
    DEVICE_REVOKED("This Mac was removed from the account. It gets no more keys for it."),
    DEVICE_NOT_FOUND("No Mac '{deviceId}' is registered on this account."),
    DEVICE_INVALID("A Mac registers with its name (at most {maxName} characters), its P-256 public key and the app's version."),
}
