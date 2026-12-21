package cn.openwtu.ichaoxingboard.update

import cn.openwtu.ichaoxingboard.BuildConfig
import java.net.URI

/**
 * 壳与运行时自动更新配置中心。
 * 所有远端地址与公钥默认由 Gradle BuildConfig 注入，便于生产环境在 CI 中轮换密钥或切换镜像。
 */
object UpdateConfig {
    const val SUPPORTED_API_LEVEL = 1

    const val SEED_RUNTIME_VERSION = "1.0.0"
    const val SEED_RUNTIME_VERSION_CODE = 1_000_000L
    const val SEED_RUNTIME_BUILD = "seed"

    const val MAX_MANIFEST_BYTES = 256L * 1024L
    const val MAX_SIGNATURE_BYTES = 4096L
    const val MAX_RUNTIME_ZIP_BYTES = 100L * 1024L * 1024L
    const val MAX_SHELL_APK_BYTES = 180L * 1024L * 1024L
    const val MAX_ZIP_ENTRIES = 4096
    const val MAX_ZIP_UNCOMPRESSED_BYTES = 250L * 1024L * 1024L

    const val AUTO_CHECK_INTERVAL_MS = 24L * 60L * 60L * 1000L
    const val TRIAL_HEALTH_TIMEOUT_MS = 30_000L
    const val TRIAL_HEALTH_STABLE_MS = 10_000L
    const val TRIAL_HEALTH_POLL_INTERVAL_MS = 1_000L
    const val MAX_DB_BACKUPS = 2

    const val HTTP_CONNECT_TIMEOUT_MS = 10_000
    const val HTTP_READ_TIMEOUT_MS = 15_000
    const val DOWNLOAD_READ_TIMEOUT_MS = 30_000
    const val MAX_HTTP_RETRIES = 3

    const val NOTIFICATION_CHANNEL_ID = "app_updates"
    const val NOTIFICATION_ID_RUNTIME = 2001
    const val NOTIFICATION_ID_SHELL = 2002

    val runtimeManifestUrl: String
        get() = BuildConfig.UPDATE_RUNTIME_MANIFEST_URL

    val runtimeSignatureUrl: String
        get() = "${BuildConfig.UPDATE_RUNTIME_MANIFEST_URL}.sig"

    val appManifestUrl: String
        get() = BuildConfig.UPDATE_APP_MANIFEST_URL

    val appSignatureUrl: String
        get() = "${BuildConfig.UPDATE_APP_MANIFEST_URL}.sig"

    val githubReleasesApiUrl: String
        get() = BuildConfig.UPDATE_GITHUB_RELEASES_URL

    val userAgent: String
        get() = "iChaoxingBoard/${BuildConfig.VERSION_NAME} (Android)"

    val shellVersionCode: Long
        get() = BuildConfig.VERSION_CODE.toLong()

    val shellVersionName: String
        get() = BuildConfig.VERSION_NAME

    /**
     * 解析 BuildConfig 中注入的公钥映射表，格式为：
     * `keyId1:base64Raw32ByteKey1,keyId2:base64Raw32ByteKey2`
     * 支持同时内置多把公钥以平滑完成密钥轮换。
     */
    fun publicKeys(): Map<String, String> = parsePublicKeySpec(BuildConfig.UPDATE_PUBLIC_KEYS)

    fun parsePublicKeySpec(spec: String): Map<String, String> {
        val result = LinkedHashMap<String, String>()
        for (entry in spec.split(',')) {
            val trimmed = entry.trim()
            if (trimmed.isEmpty()) continue
            val idx = trimmed.indexOf(':')
            if (idx <= 0 || idx >= trimmed.length - 1) continue
            val keyId = trimmed.substring(0, idx).trim()
            val keyValue = trimmed.substring(idx + 1).trim()
            if (keyId.isNotEmpty() && keyValue.isNotEmpty()) {
                result[keyId] = keyValue
            }
        }
        return result
    }

    /** 强制仅允许 HTTPS URL，拒绝明文 HTTP、file:// 或缺少主机的地址。 */
    fun isHttpsUrl(rawUrl: String): Boolean {
        val trimmed = rawUrl.trim()
        if (trimmed.isEmpty()) return false
        return try {
            val uri = URI(trimmed)
            uri.scheme.equals("https", ignoreCase = true) && !uri.host.isNullOrBlank()
        } catch (_: Throwable) {
            false
        }
    }
}
