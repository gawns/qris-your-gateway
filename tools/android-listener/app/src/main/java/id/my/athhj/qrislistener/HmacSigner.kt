package id.my.athhj.qrislistener

import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

object HmacSigner {
    fun sign(secret: String, deviceId: String, timestamp: String, nonce: String, rawBody: String): String {
        val canonical = "$deviceId\n$timestamp\n$nonce\n$rawBody"
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(secret.toByteArray(Charsets.UTF_8), "HmacSHA256"))
        val digest = mac.doFinal(canonical.toByteArray(Charsets.UTF_8))
        return digest.joinToString("") { "%02x".format(it) }
    }
}
