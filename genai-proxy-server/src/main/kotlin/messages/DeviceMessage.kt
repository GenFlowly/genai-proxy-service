package com.genflowly.messages

/** The Macs signed in to an account (UA-633): registering one, listing them, revoking one. */
enum class DeviceMessage(
    override val english: String,
    override val literals: Map<String, String> = emptyMap(),
) : ServerMessage {
    DEVICE_REVOKED("This Mac was removed from the account. It gets no more keys for it."),
    DEVICE_NOT_FOUND("No Mac '{deviceId}' is registered on this account."),
    DEVICE_INVALID("A Mac registers with its name (at most {maxName} characters), its P-256 public key and the app's version."),
    DEVICE_KEY_CHANGED("This Mac is registered with a different device key. Remove it from the account's Macs, then sign in on it again."),
    DEVICE_LIMIT_REACHED("This account already has {max} Macs signed in. Remove one from the account's Macs first."),
    DEVICE_REGISTRATIONS_RATE_LIMITED("Too many new Macs were added to this account in the last hour. Try again later."),
    DEVICE_CLIENT_NOT_ALLOWED("Only the Mac app can register a Mac or receive its keys."),
    DEVICE_PROOF_REQUIRED("This Mac has to prove it holds its device key. Update the Mac app."),
    DEVICE_PROOF_INVALID("This Mac's proof of its device key didn't check out. Sign in on it again."),
}
