package cn.openwtu.ichaoxingboard.update

import org.json.JSONArray
import org.json.JSONObject

data class RuntimeArtifact(
    val version: String,
    val versionCode: Long,
    val build: String,
    val minShellVersionCode: Long,
    val minShellVersionName: String,
    val apiLevel: Int,
    val url: String,
    val size: Long,
    val sha256: String,
    val publishedAt: String,
    val notes: List<String>,
    val dbSchema: Int,
)

data class RuntimeManifest(
    val schema: Int,
    val channel: String,
    val keyId: String,
    val runtime: RuntimeArtifact,
)

data class AppArtifact(
    val version: String,
    val versionCode: Long,
    val build: String,
    val url: String,
    val size: Long,
    val sha256: String,
    val publishedAt: String,
    val notes: List<String>,
)

data class AppManifest(
    val schema: Int,
    val channel: String,
    val keyId: String,
    val app: AppArtifact,
)

data class GitHubReleaseCandidate(
    val tagName: String,
    val version: String,
    val versionCode: Long,
    val manifestUrl: String,
    val signatureUrl: String,
)

enum class RuntimeEligibility {
    ELIGIBLE,
    UP_TO_DATE,
    REQUIRES_SHELL_UPDATE,
    INCOMPATIBLE_API_LEVEL,
    BLACKLISTED,
}

/**
 * 运行时与壳 manifest 解析器、版本比较器、兼容性判定与 GitHub Releases 兜底筛选器。
 */
object ManifestParser {
    private val SEMVER_REGEX = Regex("^(\\d+)\\.(\\d+)\\.(\\d+)$")
    private val SHA256_REGEX = Regex("^[0-9a-fA-F]{64}$")

    /**
     * 仅允许正式稳定版三段式 SemVer（major.minor.patch），拒绝 prerelease/build 后缀。
     * versionCode = major * 1_000_000 + minor * 1_000 + patch。
     */
    fun computeSemverVersionCode(version: String): Long? {
        val match = SEMVER_REGEX.matchEntire(version.trim()) ?: return null
        val major = match.groupValues[1].toLongOrNull() ?: return null
        val minor = match.groupValues[2].toLongOrNull() ?: return null
        val patch = match.groupValues[3].toLongOrNull() ?: return null
        if (minor >= 1000L || patch >= 1000L) return null
        return major * 1_000_000L + minor * 1_000L + patch
    }

    /** 仅提取 keyId 用于查找公钥；验签通过前绝不信任 manifest 内其它字段。 */
    fun extractKeyId(rawJson: String): String? {
        return try {
            val id = JSONObject(rawJson).optString("keyId", "").trim()
            if (id.isEmpty()) null else id
        } catch (_: Throwable) {
            null
        }
    }

    fun parseRuntimeManifest(rawJson: String, maxArtifactBytes: Long = UpdateConfig.MAX_RUNTIME_ZIP_BYTES): RuntimeManifest {
        val root = JSONObject(rawJson)
        val schema = root.optInt("schema", -1)
        require(schema >= 1) { "runtime manifest schema 无效" }
        val channel = root.optString("channel", "").trim()
        require(channel == "stable") { "仅接受 stable 通道的运行时更新（实际：$channel）" }
        val keyId = root.optString("keyId", "").trim()
        require(keyId.isNotEmpty()) { "runtime manifest 缺少 keyId" }

        val rt = root.optJSONObject("runtime") ?: throw IllegalArgumentException("manifest 缺少 runtime 字段")
        val version = rt.optString("version", "").trim()
        val expectedVersionCode = computeSemverVersionCode(version)
            ?: throw IllegalArgumentException("runtime version 格式非法：$version")
        val versionCode = rt.optLong("versionCode", -1L)
        require(versionCode == expectedVersionCode) {
            "runtime versionCode($versionCode) 与 version($version -> $expectedVersionCode) 不一致"
        }
        val build = rt.optString("build", "").trim().ifEmpty { version }
        val minShellVersionCode = rt.optLong("minShellVersionCode", 1L)
        require(minShellVersionCode >= 1L) { "minShellVersionCode 无效" }
        val minShellVersionName = rt.optString("minShellVersionName", "").trim()
        val apiLevel = rt.optInt("apiLevel", -1)
        require(apiLevel >= 1) { "apiLevel 无效" }
        val url = rt.optString("url", "").trim()
        require(UpdateConfig.isHttpsUrl(url)) { "runtime 下载地址必须为 HTTPS" }
        val size = rt.optLong("size", -1L)
        require(size in 1L..maxArtifactBytes) { "runtime 包大小超出允许范围：$size" }
        val sha256 = rt.optString("sha256", "").trim().lowercase()
        require(SHA256_REGEX.matches(sha256)) { "runtime sha256 格式非法" }
        val publishedAt = rt.optString("publishedAt", "").trim()
        val notes = parseStringList(rt.optJSONArray("notes"))
        val dbSchema = rt.optInt("dbSchema", 1)

        return RuntimeManifest(
            schema = schema,
            channel = channel,
            keyId = keyId,
            runtime = RuntimeArtifact(
                version = version,
                versionCode = versionCode,
                build = build,
                minShellVersionCode = minShellVersionCode,
                minShellVersionName = minShellVersionName,
                apiLevel = apiLevel,
                url = url,
                size = size,
                sha256 = sha256,
                publishedAt = publishedAt,
                notes = notes,
                dbSchema = dbSchema,
            ),
        )
    }

    fun parseAppManifest(rawJson: String, maxArtifactBytes: Long = UpdateConfig.MAX_SHELL_APK_BYTES): AppManifest {
        val root = JSONObject(rawJson)
        val schema = root.optInt("schema", -1)
        require(schema >= 1) { "app manifest schema 无效" }
        val channel = root.optString("channel", "").trim()
        require(channel == "stable") { "仅接受 stable 通道的壳更新（实际：$channel）" }
        val keyId = root.optString("keyId", "").trim()
        require(keyId.isNotEmpty()) { "app manifest 缺少 keyId" }

        val app = root.optJSONObject("app") ?: throw IllegalArgumentException("manifest 缺少 app 字段")
        val version = app.optString("version", "").trim()
        require(computeSemverVersionCode(version) != null) { "app version 格式非法：$version" }
        val versionCode = app.optLong("versionCode", -1L)
        require(versionCode >= 1L) { "app versionCode 无效" }
        val build = app.optString("build", "").trim().ifEmpty { version }
        val url = app.optString("url", "").trim()
        require(UpdateConfig.isHttpsUrl(url)) { "APK 下载地址必须为 HTTPS" }
        val size = app.optLong("size", -1L)
        require(size in 1L..maxArtifactBytes) { "APK 大小超出允许范围：$size" }
        val sha256 = app.optString("sha256", "").trim().lowercase()
        require(SHA256_REGEX.matches(sha256)) { "APK sha256 格式非法" }
        val publishedAt = app.optString("publishedAt", "").trim()
        val notes = parseStringList(app.optJSONArray("notes"))

        return AppManifest(
            schema = schema,
            channel = channel,
            keyId = keyId,
            app = AppArtifact(
                version = version,
                versionCode = versionCode,
                build = build,
                url = url,
                size = size,
                sha256 = sha256,
                publishedAt = publishedAt,
                notes = notes,
            ),
        )
    }

    fun evaluateRuntimeEligibility(
        manifest: RuntimeManifest,
        currentRuntimeVersionCode: Long,
        currentShellVersionCode: Long,
        supportedApiLevel: Int = UpdateConfig.SUPPORTED_API_LEVEL,
        blacklistedVersions: Set<String> = emptySet(),
    ): RuntimeEligibility {
        val rt = manifest.runtime
        if (rt.versionCode <= currentRuntimeVersionCode) {
            return RuntimeEligibility.UP_TO_DATE
        }
        if (blacklistedVersions.contains(rt.version)) {
            return RuntimeEligibility.BLACKLISTED
        }
        if (rt.apiLevel != supportedApiLevel) {
            return RuntimeEligibility.INCOMPATIBLE_API_LEVEL
        }
        if (rt.minShellVersionCode > currentShellVersionCode) {
            return RuntimeEligibility.REQUIRES_SHELL_UPDATE
        }
        return RuntimeEligibility.ELIGIBLE
    }

    /**
     * 从 GitHub Releases API 列表中筛选最高稳定版本：
     * - 仅选择 draft == false 且 prerelease == false
     * - tag_name 严格匹配 `<tagPrefix><semver>`（例如 `runtime-v1.0.1` 或 `app-v2.2.1`）
     * - 附件中必须同时存在 `<manifestFileName>` 与 `<manifestFileName>.sig` 且均为 HTTPS
     */
    fun selectLatestGitHubRelease(
        releasesJson: String,
        tagPrefix: String,
        manifestFileName: String,
    ): GitHubReleaseCandidate? {
        val arr = JSONArray(releasesJson)
        val sigFileName = "$manifestFileName.sig"
        var best: GitHubReleaseCandidate? = null
        for (i in 0 until arr.length()) {
            val item = arr.optJSONObject(i) ?: continue
            if (item.optBoolean("draft", true)) continue
            if (item.optBoolean("prerelease", true)) continue
            val tag = item.optString("tag_name", "").trim()
            if (!tag.startsWith(tagPrefix)) continue
            val semver = tag.removePrefix(tagPrefix)
            val versionCode = computeSemverVersionCode(semver) ?: continue
            val assets = item.optJSONArray("assets") ?: continue
            var manifestUrl: String? = null
            var sigUrl: String? = null
            for (j in 0 until assets.length()) {
                val asset = assets.optJSONObject(j) ?: continue
                val name = asset.optString("name", "").trim()
                val downloadUrl = asset.optString("browser_download_url", "").trim()
                if (!UpdateConfig.isHttpsUrl(downloadUrl)) continue
                if (name == manifestFileName) manifestUrl = downloadUrl
                if (name == sigFileName) sigUrl = downloadUrl
            }
            if (manifestUrl == null || sigUrl == null) continue
            if (best == null || versionCode > best.versionCode) {
                best = GitHubReleaseCandidate(
                    tagName = tag,
                    version = semver,
                    versionCode = versionCode,
                    manifestUrl = manifestUrl,
                    signatureUrl = sigUrl,
                )
            }
        }
        return best
    }

    private fun parseStringList(arr: JSONArray?): List<String> {
        if (arr == null) return emptyList()
        val list = ArrayList<String>(arr.length())
        for (i in 0 until arr.length()) {
            val text = arr.optString(i, "").trim()
            if (text.isNotEmpty()) list.add(text)
        }
        return list
    }
}
