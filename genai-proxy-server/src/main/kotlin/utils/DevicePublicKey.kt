package com.genflowly.utils

import java.math.BigInteger
import java.security.AlgorithmParameters
import java.security.KeyFactory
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
fun isP256PublicKey(base64: String): Boolean = runCatching { onP256(base64) }.getOrDefault(false)

private fun onP256(base64: String): Boolean {
    val der = Base64.getDecoder().decode(base64).takeIf { it.isNotEmpty() } ?: return false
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
