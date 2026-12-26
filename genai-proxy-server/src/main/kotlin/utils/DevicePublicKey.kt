package com.genflowly.utils

import java.math.BigInteger
import java.security.AlgorithmParameters
import java.security.KeyFactory
import java.security.SecureRandom
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECFieldFp
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECParameterSpec
import java.security.spec.X509EncodedKeySpec
import java.util.Base64

private val P256: ECParameterSpec = AlgorithmParameters.getInstance("EC")
    .apply { init(ECGenParameterSpec("secp256r1")) }
    .getParameterSpec(ECParameterSpec::class.java)

/**
 * Whether [base64] is a device public key the cloud may seal keys to: base64 of a DER X.509
 * SubjectPublicKeyInfo holding an EC key on P-256 (secp256r1), encoded exactly as the JDK
 * encodes it (the Mac app's Node `spki`/`der` export is), whose point lies on the curve.
 */
fun isP256PublicKey(base64: String): Boolean = canonicalP256PublicKey(base64) != null

/**
 * [base64] as the one form a device key is stored and compared in: standard, padded base64 of
 * its DER. Null when it isn't a device key ([isP256PublicKey]). Base64 has more than one
 * spelling of the same bytes (unused trailing bits, missing padding), so a key is never
 * compared as the text it arrived in.
 */
fun canonicalP256PublicKey(base64: String): String? =
    runCatching { derOf(base64)?.takeIf(::onP256) }.getOrNull()?.let { Base64.getEncoder().encodeToString(it) }

/** Whether two stored or presented device keys are the same key: the same DER whatever their base64, or the same text when either isn't base64. */
fun sameDeviceKey(a: String?, b: String?): Boolean {
    if (a == null || b == null) return false
    val left = runCatching { derOf(a) }.getOrNull()
    val right = runCatching { derOf(b) }.getOrNull()
    return if (left == null || right == null) a == b else left.contentEquals(right)
}

private fun derOf(base64: String): ByteArray? = Base64.getDecoder().decode(base64.trim()).takeIf { it.isNotEmpty() }

private fun onP256(der: ByteArray): Boolean {
    val key = KeyFactory.getInstance("EC").generatePublic(X509EncodedKeySpec(der)) as? ECPublicKey ?: return false
    val params = key.params
    if (params.curve != P256.curve || params.generator != P256.generator || params.order != P256.order || params.cofactor != P256.cofactor) {
        return false
    }
    if (!key.encoded.contentEquals(der)) return false
    val p = (P256.curve.field as ECFieldFp).p
    val x = key.w.affineX ?: return false
    val y = key.w.affineY ?: return false
    if (x.signum() < 0 || y.signum() < 0 || x >= p || y >= p) return false
    val left = y.modPow(BigInteger.TWO, p)
    val right = x.modPow(BigInteger.valueOf(3), p).add(P256.curve.a.multiply(x)).add(P256.curve.b).mod(p)
    return left == right
}

/** What a Mac signs to prove it holds its device key: the context line, then the account, the device and the challenge. */
const val DEVICE_PROOF_CONTEXT = "gfy-device-proof:v1"

private val challengeRandom = SecureRandom()

/** A one-use challenge: 32 random bytes, base64url without padding. */
fun newDeviceChallenge(): String =
    Base64.getUrlEncoder().withoutPadding().encodeToString(ByteArray(32).also(challengeRandom::nextBytes))

/** The text a Mac signs for [challenge]: "gfy-device-proof:v1\n<customerId>\n<deviceId>\n<challenge>". */
fun deviceProofMessage(customerId: String, deviceId: String, challenge: String): String =
    listOf(DEVICE_PROOF_CONTEXT, customerId, deviceId, challenge).joinToString("\n")

/** Whether [signatureBase64] (ECDSA P-256 SHA-256, DER) over [message] (UTF-8) verifies with the device key [publicKeyBase64]. */
fun verifyDeviceSignature(publicKeyBase64: String, message: String, signatureBase64: String): Boolean = runCatching {
    val der = derOf(publicKeyBase64)?.takeIf(::onP256) ?: return false
    val key = KeyFactory.getInstance("EC").generatePublic(X509EncodedKeySpec(der))
    Signature.getInstance("SHA256withECDSA").run {
        initVerify(key)
        update(message.toByteArray(Charsets.UTF_8))
        verify(Base64.getDecoder().decode(signatureBase64.trim()))
    }
}.getOrDefault(false)
