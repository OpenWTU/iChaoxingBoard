package cn.openwtu.ichaoxingboard.update

import com.google.crypto.tink.subtle.Ed25519Verify
import java.io.File
import java.io.FileInputStream
import java.security.MessageDigest
import java.util.Base64

/**
 * 基于 Google Tink (`com.google.crypto.tink.subtle.Ed25519Verify`) 的 detached 签名校验器。
 * 签名对象为 manifest 文件的原始 UTF-8 字节；.sig 内容为 64 字节签名的标准 Base64 文本（校验前 trim）。
 */
object SignatureVerifier {
    const val ED25519_PUBLIC_KEY_BYTES = 32
    const val ED25519_SIGNATURE_BYTES = 64

    data class VerifyResult(
        val valid: Boolean,
        val reason: String? = null,
    )

    fun verifyDetached(
        rawManifestBytes: ByteArray,
        signatureBase64: String,
        keyId: String,
        publicKeyMap: Map<String, String>,
    ): VerifyResult {
        if (rawManifestBytes.isEmpty()) {
            return VerifyResult(false, "manifest 内容为空")
        }
        if (keyId.isBlank()) {
            return VerifyResult(false, "manifest 缺少 keyId")
        }
        val publicKeyBase64 = publicKeyMap[keyId]
            ?: return VerifyResult(false, "未找到 keyId=$keyId 对应的内置公钥")

        val publicKeyBytes = try {
            Base64.getDecoder().decode(publicKeyBase64.trim())
        } catch (_: Throwable) {
            return VerifyResult(false, "内置公钥 Base64 格式无效")
        }
        if (publicKeyBytes.size != ED25519_PUBLIC_KEY_BYTES) {
            return VerifyResult(false, "内置公钥长度异常（期望 32 字节，实际 ${publicKeyBytes.size} 字节）")
        }

        val signatureBytes = try {
            Base64.getDecoder().decode(signatureBase64.trim())
        } catch (_: Throwable) {
            return VerifyResult(false, "签名 Base64 格式无效")
        }
        if (signatureBytes.size != ED25519_SIGNATURE_BYTES) {
            return VerifyResult(false, "Ed25519 签名长度异常（期望 64 字节，实际 ${signatureBytes.size} 字节）")
        }

        return try {
            val verifier = Ed25519Verify(publicKeyBytes)
            verifier.verify(signatureBytes, rawManifestBytes)
            VerifyResult(true, null)
        } catch (_: Throwable) {
            VerifyResult(false, "Ed25519 签名校验失败")
        }
    }

    fun sha256Hex(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        val buffer = ByteArray(64 * 1024)
        FileInputStream(file).use { input ->
            while (true) {
                val read = input.read(buffer)
                if (read <= 0) break
                digest.update(buffer, 0, read)
            }
        }
        return bytesToHex(digest.digest())
    }

    fun sha256Hex(bytes: ByteArray): String {
        val digest = MessageDigest.getInstance("SHA-256")
        return bytesToHex(digest.digest(bytes))
    }

    private fun bytesToHex(bytes: ByteArray): String {
        val sb = StringBuilder(bytes.size * 2)
        for (b in bytes) {
            val v = b.toInt() and 0xFF
            if (v < 16) sb.append('0')
            sb.append(v.toString(16))
        }
        return sb.toString()
    }
}
