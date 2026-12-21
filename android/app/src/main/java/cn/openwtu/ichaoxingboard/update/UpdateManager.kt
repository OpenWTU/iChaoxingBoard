package cn.openwtu.ichaoxingboard.update

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.os.Build
import android.os.StatFs
import android.util.Log
import cn.openwtu.ichaoxingboard.LocalApi
import cn.openwtu.ichaoxingboard.MainActivity
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

enum class UpdateState {
    IDLE,
    CHECKING,
    UPDATE_AVAILABLE,
    DOWNLOADING,
    VERIFYING,
    STAGING,
    STAGED,
    APPLYING,
    HEALTHY,
    ROLLED_BACK,
}

/**
 * 运行时与壳自动更新编排器：
 * - 单飞互斥（禁止并发检查/下载）；
 * - 双通道拉取（固定静态 manifest 优先，GitHub Releases API 兜底），支持 ETag 缓存与指数退避重试；
 * - 强制先 Ed25519 验签再解析 manifest；
 * - 默认仅在非计费网络（Wi-Fi）自动下载，不中断正在运行的自动化/视频/验证任务；
 * - 状态持久化，进程重启后可恢复。
 */
class UpdateManager private constructor(private val appContext: Context) {
    private val prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    private val store = RuntimeStore(appContext.filesDir)
    private val downloadsDir = File(appContext.filesDir, "runtime-downloads").apply { mkdirs() }
    private val executor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "kexu-updater").apply { isDaemon = true }
    }

    private val checkInFlight = AtomicBoolean(false)
    private val downloadInFlight = AtomicBoolean(false)
    private val shellDownloadInFlight = AtomicBoolean(false)

    @Volatile private var state: UpdateState = loadPersistedState()
    @Volatile private var statusMessage: String = prefs.getString(KEY_STATUS_MESSAGE, "").orEmpty()
    @Volatile private var lastCheckTimeMs: Long = prefs.getLong(KEY_LAST_CHECK_MS, 0L)
    @Volatile private var lastCheckChannel: String = prefs.getString(KEY_LAST_CHANNEL, "").orEmpty()
    @Volatile private var lastError: String? = prefs.getString(KEY_LAST_ERROR, null)
    @Volatile private var downloadProgress: Int = 0
    @Volatile private var availableRuntimeManifest: RuntimeManifest? = loadCachedRuntimeManifest()
    @Volatile private var availableAppManifest: AppManifest? = loadCachedAppManifest()
    @Volatile private var requiresShellUpgradeForRuntime: Boolean = prefs.getBoolean(KEY_REQUIRES_SHELL, false)

    @Volatile private var shellState: String = prefs.getString(KEY_SHELL_STATE, SHELL_STATE_IDLE).orEmpty().ifBlank { SHELL_STATE_IDLE }
    @Volatile private var shellProgress: Int = 0
    @Volatile private var shellError: String? = null
    @Volatile private var downloadedApkPath: String? = prefs.getString(KEY_DOWNLOADED_APK_PATH, null)

    var autoCheckEnabled: Boolean
        get() = prefs.getBoolean(KEY_AUTO_CHECK, true)
        set(value) { prefs.edit().putBoolean(KEY_AUTO_CHECK, value).apply() }

    var wifiOnlyDownload: Boolean
        get() = prefs.getBoolean(KEY_WIFI_ONLY, true)
        set(value) { prefs.edit().putBoolean(KEY_WIFI_ONLY, value).apply() }

    init {
        ensureUpdateNotificationChannel()
        sanitizeShellUpdateState()
        reconcilePersistedState()
    }

    /**
     * 清理旧壳安装完成后遗留的 APK/清单状态：
     * - 缓存的 app manifest 版本号不大于当前壳时，旧 APK 与 READY/INSTALLING 状态一律作废；
     * - 下载文件丢失时回退为可重新下载状态，避免再次安装旧包。
     */
    private fun sanitizeShellUpdateState() {
        val manifest = availableAppManifest
        val staleManifest = manifest == null || manifest.app.versionCode <= UpdateConfig.shellVersionCode
        val path = downloadedApkPath
        val safePathInsideDownloads = path != null && try {
            File(path).canonicalFile.startsWith(downloadsDir.canonicalFile)
        } catch (_: Throwable) {
            false
        }
        if (staleManifest) {
            if (safePathInsideDownloads) {
                try { File(path!!).delete() } catch (_: Throwable) { /* ignore */ }
            }
            availableAppManifest = null
            downloadedApkPath = null
            shellState = SHELL_STATE_IDLE
            shellError = null
            prefs.edit()
                .remove(KEY_CACHED_APP_MANIFEST)
                .remove(KEY_DOWNLOADED_APK_PATH)
                .putString(KEY_SHELL_STATE, shellState)
                .apply()
            return
        }
        // 有更新的 manifest，但上次下载状态在进程重启后已失效（临时文件/APK 丢失）。
        val fileMissing = path.isNullOrBlank() || !File(path).isFile
        if (fileMissing && shellState != SHELL_STATE_AVAILABLE) {
            if (safePathInsideDownloads && path != null) {
                try { File(path).delete() } catch (_: Throwable) { /* ignore */ }
            }
            downloadedApkPath = null
            shellState = SHELL_STATE_AVAILABLE
            shellError = null
            prefs.edit()
                .remove(KEY_DOWNLOADED_APK_PATH)
                .putString(KEY_SHELL_STATE, shellState)
                .apply()
        } else if (!fileMissing && (shellState == SHELL_STATE_DOWNLOADING ||
                shellState == SHELL_STATE_VERIFYING || shellState == SHELL_STATE_INSTALLING)) {
            // 进程在下载/校验/等待系统确认期间被杀：APK 已完整落盘时允许重新校验并调起安装。
            shellState = SHELL_STATE_READY
            shellError = null
            prefs.edit().putString(KEY_SHELL_STATE, shellState).apply()
        }
    }

    private fun loadPersistedState(): UpdateState {
        val raw = prefs.getString(KEY_STATE, UpdateState.IDLE.name).orEmpty()
        return try {
            UpdateState.valueOf(raw)
        } catch (_: Throwable) {
            UpdateState.IDLE
        }
    }

    /** 进程被杀后恢复状态：进行中的临时态回退为 IDLE 或 STAGED，避免卡死在 CHECKING/DOWNLOADING。 */
    private fun reconcilePersistedState() {
        val pointer = store.loadPointer()
        if (pointer.stagedVersion != null && store.getStagedDescriptor() != null) {
            setState(UpdateState.STAGED, "新版本 v${pointer.stagedVersion} 已就绪，下次启动生效")
            return
        }
        if (pointer.lastRollbackReason != null && state != UpdateState.HEALTHY) {
            setState(UpdateState.ROLLED_BACK, pointer.lastRollbackReason)
            return
        }
        if (state == UpdateState.CHECKING || state == UpdateState.DOWNLOADING ||
            state == UpdateState.VERIFYING || state == UpdateState.STAGING || state == UpdateState.APPLYING
        ) {
            setState(if (availableRuntimeManifest != null) UpdateState.UPDATE_AVAILABLE else UpdateState.IDLE, "")
        }
    }

    private fun setState(newState: UpdateState, message: String, error: String? = null) {
        state = newState
        statusMessage = message
        lastError = error
        prefs.edit()
            .putString(KEY_STATE, newState.name)
            .putString(KEY_STATUS_MESSAGE, message)
            .putString(KEY_LAST_ERROR, error)
            .apply()
    }

    fun onBootSelection(selection: BootSelection) {
        if (selection.autoRolledBackVersion != null) {
            val reason = selection.autoRollbackReason ?: "新版本启动异常，已回滚到 v${selection.runtime.version}"
            setState(UpdateState.ROLLED_BACK, reason, reason)
            postUpdateNotification(
                UpdateConfig.NOTIFICATION_ID_RUNTIME,
                "课序已自动回滚",
                reason,
            )
        } else if (!selection.isTrial) {
            val pointer = store.loadPointer()
            if (pointer.stagedVersion != null && store.getStagedDescriptor() != null) {
                setState(UpdateState.STAGED, "新版本 v${pointer.stagedVersion} 已就绪，下次启动生效")
            } else if (state == UpdateState.APPLYING) {
                setState(UpdateState.HEALTHY, "当前运行时 v${selection.runtime.version} 运行正常")
            }
        }
    }

    fun onTrialHealthConfirmed(version: String) {
        setState(UpdateState.HEALTHY, "已成功升级到运行时 v$version")
        availableRuntimeManifest = null
        prefs.edit().remove(KEY_CACHED_RUNTIME_MANIFEST).putBoolean(KEY_REQUIRES_SHELL, false).apply()
    }

    fun onTrialRolledBack(failedVersion: String, reason: String) {
        setState(UpdateState.ROLLED_BACK, reason, reason)
        postUpdateNotification(
            UpdateConfig.NOTIFICATION_ID_RUNTIME,
            "课序运行时已自动回滚",
            "版本 v$failedVersion 启动未通过健康检查，已恢复到上一稳定版本",
        )
    }

    fun onShellInstallFinished(success: Boolean, errorMessage: String?) {
        if (success) {
            // 新壳已安装完成：旧的 app manifest/缓存必须清掉，避免同一进程内再次提示或重装旧包。
            availableAppManifest = null
            shellState = SHELL_STATE_IDLE
            shellError = null
            downloadedApkPath = null
            prefs.edit()
                .putString(KEY_SHELL_STATE, shellState)
                .remove(KEY_DOWNLOADED_APK_PATH)
                .remove(KEY_CACHED_APP_MANIFEST)
                .apply()
        } else {
            shellState = SHELL_STATE_FAILED
            shellError = errorMessage ?: "壳更新安装未完成"
            downloadedApkPath = null
            prefs.edit().putString(KEY_SHELL_STATE, shellState).remove(KEY_DOWNLOADED_APK_PATH).apply()
        }
    }

    /** 首页加载完成后异步触发一次自动检查（受 24h 节流与 autoCheckEnabled 控制）。 */
    fun scheduleStartupCheck() {
        if (!autoCheckEnabled) return
        val now = System.currentTimeMillis()
        if (lastCheckTimeMs > 0L && now - lastCheckTimeMs < UpdateConfig.AUTO_CHECK_INTERVAL_MS) {
            // 24h 节流期内不重复请求 GitHub，但若上次已在移动网络发现更新，
            // 本次启动处于 Wi-Fi 时仍应使用已验签缓存清单自动下载。
            maybeAutoDownloadCachedRuntime()
            return
        }
        checkForUpdates(manual = false)
    }

    /** 不发起新网络检查，仅基于已验签的缓存 manifest 在策略允许时自动下载运行时。 */
    private fun maybeAutoDownloadCachedRuntime() {
        if (checkInFlight.get() || downloadInFlight.get()) return
        val manifest = availableRuntimeManifest ?: loadCachedRuntimeManifest() ?: return
        if (requiresShellUpgradeForRuntime) return
        val activeCode = store.getActiveDescriptor()?.versionCode ?: UpdateConfig.SEED_RUNTIME_VERSION_CODE
        val stagedCode = store.getStagedDescriptor()?.versionCode ?: 0L
        val effectiveCode = maxOf(activeCode, stagedCode)
        if (manifest.runtime.versionCode <= effectiveCode) return
        val eligibility = ManifestParser.evaluateRuntimeEligibility(
            manifest = manifest,
            currentRuntimeVersionCode = effectiveCode,
            currentShellVersionCode = UpdateConfig.shellVersionCode,
            supportedApiLevel = UpdateConfig.SUPPORTED_API_LEVEL,
            blacklistedVersions = store.loadPointer().blacklistedVersions,
        )
        if (eligibility != RuntimeEligibility.ELIGIBLE) return
        availableRuntimeManifest = manifest
        if (wifiOnlyDownload && isActiveNetworkMetered()) {
            if (state != UpdateState.STAGED) {
                setState(UpdateState.UPDATE_AVAILABLE, "有新版 v${manifest.runtime.version}，等待 Wi-Fi 自动下载")
            }
            return
        }
        if (!downloadInFlight.compareAndSet(false, true)) return
        setState(UpdateState.UPDATE_AVAILABLE, "发现新运行时 v${manifest.runtime.version}，准备下载…")
        executor.execute {
            try {
                downloadAndStageRuntimeInternal(manifest)
            } finally {
                downloadInFlight.set(false)
            }
        }
    }

    /** 检查运行时与壳更新。manual=true 不受 24h 节流限制。 */
    fun checkForUpdates(manual: Boolean) {
        if (!checkInFlight.compareAndSet(false, true)) return
        executor.execute {
            try {
                performCheckLocked(manual)
            } catch (err: Throwable) {
                Log.w(TAG, "update check failed", err)
                // 失败静默：仅更新状态，不弹窗轰炸用户。
                val fallbackState = if (store.getStagedDescriptor() != null) UpdateState.STAGED else UpdateState.IDLE
                setState(fallbackState, "检查更新失败（网络不可达或服务暂时不可用）", err.message)
            } finally {
                checkInFlight.set(false)
            }
        }
    }

    private fun performCheckLocked(manual: Boolean) {
        val prevState = state
        setState(UpdateState.CHECKING, "正在检查更新…")

        val active = store.getActiveDescriptor()
        val currentRuntimeCode = active?.versionCode ?: UpdateConfig.SEED_RUNTIME_VERSION_CODE
        val pointer = store.loadPointer()
        val stagedCode = store.getStagedDescriptor()?.versionCode ?: 0L
        val effectiveRuntimeCode = maxOf(currentRuntimeCode, stagedCode)

        var runtimeFetch = fetchAndVerifyRuntimeManifest()
        // 静态/API 返回 304 时仍使用已验签缓存清单做兼容性与 Wi-Fi 自动下载判定，
        // 避免移动网络下首次发现更新后切到 Wi-Fi 仍因 304 永远不触发自动下载。
        if (runtimeFetch.notModified) {
            val cached = availableRuntimeManifest ?: loadCachedRuntimeManifest()
            if (cached != null) {
                runtimeFetch = runtimeFetch.copy(manifest = cached, rawJson = null, notModified = false)
            }
        }
        val appFetch = fetchAndVerifyAppManifest()

        val now = System.currentTimeMillis()
        lastCheckTimeMs = now
        prefs.edit().putLong(KEY_LAST_CHECK_MS, now).apply()

        // 1. 处理壳 APK 更新状态
        if (appFetch.manifest != null) {
            val appArt = appFetch.manifest.app
            if (appArt.versionCode > UpdateConfig.shellVersionCode) {
                val previousVersion = availableAppManifest?.app?.version
                availableAppManifest = appFetch.manifest
                prefs.edit().putString(KEY_CACHED_APP_MANIFEST, appFetch.rawJson).apply()
                val sameVersionReady = previousVersion == appArt.version &&
                    shellState == SHELL_STATE_READY &&
                    !downloadedApkPath.isNullOrBlank() &&
                    File(downloadedApkPath!!).isFile
                if (!sameVersionReady) {
                    if (previousVersion != appArt.version && !downloadedApkPath.isNullOrBlank()) {
                        try { File(downloadedApkPath!!).delete() } catch (_: Throwable) { /* ignore */ }
                        downloadedApkPath = null
                        prefs.edit().remove(KEY_DOWNLOADED_APK_PATH).apply()
                    } else if (!downloadedApkPath.isNullOrBlank() && !File(downloadedApkPath!!).isFile) {
                        downloadedApkPath = null
                        prefs.edit().remove(KEY_DOWNLOADED_APK_PATH).apply()
                    }
                    shellState = SHELL_STATE_AVAILABLE
                    prefs.edit().putString(KEY_SHELL_STATE, shellState).apply()
                }
                postUpdateNotification(
                    UpdateConfig.NOTIFICATION_ID_SHELL,
                    "发现课序新版安装包 v${appArt.version}",
                    "可在设置 → 应用与更新中下载并安装",
                )
            } else {
                availableAppManifest = null
                if (!downloadedApkPath.isNullOrBlank()) {
                    try { File(downloadedApkPath!!).delete() } catch (_: Throwable) { /* ignore */ }
                }
                downloadedApkPath = null
                shellState = SHELL_STATE_IDLE
                prefs.edit()
                    .remove(KEY_CACHED_APP_MANIFEST)
                    .remove(KEY_DOWNLOADED_APK_PATH)
                    .putString(KEY_SHELL_STATE, shellState)
                    .apply()
            }
        }

        // 2. 处理运行时更新状态
        val manifest = runtimeFetch.manifest
        val rawRuntimeJson = runtimeFetch.rawJson
        if (manifest == null) {
            if (runtimeFetch.notModified) {
                val restored = if (store.getStagedDescriptor() != null) UpdateState.STAGED
                else if (availableRuntimeManifest != null) UpdateState.UPDATE_AVAILABLE
                else if (prevState == UpdateState.HEALTHY) UpdateState.HEALTHY
                else UpdateState.IDLE
                setState(restored, if (restored == UpdateState.STAGED) "新版本已就绪，下次启动生效" else "已是最新版本")
                return
            }
            val fallback = if (store.getStagedDescriptor() != null) UpdateState.STAGED else UpdateState.IDLE
            setState(fallback, "暂时无法连接更新服务器", runtimeFetch.error)
            return
        }

        lastCheckChannel = runtimeFetch.channel
        prefs.edit().putString(KEY_LAST_CHANNEL, lastCheckChannel).apply()

        val eligibility = ManifestParser.evaluateRuntimeEligibility(
            manifest = manifest,
            currentRuntimeVersionCode = effectiveRuntimeCode,
            currentShellVersionCode = UpdateConfig.shellVersionCode,
            supportedApiLevel = UpdateConfig.SUPPORTED_API_LEVEL,
            blacklistedVersions = pointer.blacklistedVersions,
        )

        when (eligibility) {
            RuntimeEligibility.UP_TO_DATE -> {
                availableRuntimeManifest = null
                requiresShellUpgradeForRuntime = false
                prefs.edit().remove(KEY_CACHED_RUNTIME_MANIFEST).putBoolean(KEY_REQUIRES_SHELL, false).apply()
                if (store.getStagedDescriptor() != null) {
                    setState(UpdateState.STAGED, "新版本 v${store.getStagedDescriptor()?.version} 已就绪，下次启动生效")
                } else {
                    setState(UpdateState.IDLE, "当前已是最新运行时")
                }
            }
            RuntimeEligibility.BLACKLISTED -> {
                availableRuntimeManifest = null
                requiresShellUpgradeForRuntime = false
                setState(UpdateState.IDLE, "已跳过曾启动失败的版本 v${manifest.runtime.version}")
            }
            RuntimeEligibility.INCOMPATIBLE_API_LEVEL -> {
                availableRuntimeManifest = null
                requiresShellUpgradeForRuntime = false
                setState(UpdateState.IDLE, "远端运行时 API 级别不兼容（需要 ${manifest.runtime.apiLevel}），已跳过")
            }
            RuntimeEligibility.REQUIRES_SHELL_UPDATE -> {
                availableRuntimeManifest = manifest
                requiresShellUpgradeForRuntime = true
                val editor = prefs.edit().putBoolean(KEY_REQUIRES_SHELL, true)
                if (rawRuntimeJson != null) editor.putString(KEY_CACHED_RUNTIME_MANIFEST, rawRuntimeJson)
                editor.apply()
                val reqShell = manifest.runtime.minShellVersionName.ifBlank { "v${manifest.runtime.minShellVersionCode}" }
                setState(UpdateState.UPDATE_AVAILABLE, "新运行时 v${manifest.runtime.version} 需要先升级应用壳至 $reqShell")
            }
            RuntimeEligibility.ELIGIBLE -> {
                availableRuntimeManifest = manifest
                requiresShellUpgradeForRuntime = false
                val editor = prefs.edit().putBoolean(KEY_REQUIRES_SHELL, false)
                if (rawRuntimeJson != null) editor.putString(KEY_CACHED_RUNTIME_MANIFEST, rawRuntimeJson)
                editor.apply()
                val metered = isActiveNetworkMetered()
                if (wifiOnlyDownload && metered) {
                    setState(UpdateState.UPDATE_AVAILABLE, "有新版 v${manifest.runtime.version}，等待 Wi-Fi 自动下载")
                } else if (!manual || !metered) {
                    // 自动下载（Wi-Fi 下或用户关闭仅 Wi-Fi 限制）
                    setState(UpdateState.UPDATE_AVAILABLE, "发现新运行时 v${manifest.runtime.version}，准备下载…")
                    downloadAndStageRuntimeInternal(manifest)
                } else {
                    setState(UpdateState.UPDATE_AVAILABLE, "发现新运行时 v${manifest.runtime.version}，可点击立即下载")
                }
            }
        }
    }

    /** 手动触发下载已发现的运行时更新（移动网络下也允许用户主动点击）。 */
    fun downloadRuntimeNow(): Boolean {
        val manifest = availableRuntimeManifest ?: return false
        if (requiresShellUpgradeForRuntime) return false
        val currentCode = store.getActiveDescriptor()?.versionCode ?: UpdateConfig.SEED_RUNTIME_VERSION_CODE
        val stagedCode = store.getStagedDescriptor()?.versionCode ?: 0L
        if (manifest.runtime.versionCode <= maxOf(currentCode, stagedCode)) return false
        if (!downloadInFlight.compareAndSet(false, true)) return false
        executor.execute {
            try {
                downloadAndStageRuntimeInternal(manifest)
            } finally {
                downloadInFlight.set(false)
            }
        }
        return true
    }

    private fun downloadAndStageRuntimeInternal(manifest: RuntimeManifest) {
        val rt = manifest.runtime
        val currentCode = store.getActiveDescriptor()?.versionCode ?: UpdateConfig.SEED_RUNTIME_VERSION_CODE
        val stagedCode = store.getStagedDescriptor()?.versionCode ?: 0L
        if (rt.versionCode <= maxOf(currentCode, stagedCode)) {
            if (store.getStagedDescriptor() != null) {
                setState(UpdateState.STAGED, "新版本 v${store.getStagedDescriptor()?.version} 已就绪，下次冷启动生效")
            } else {
                setState(UpdateState.IDLE, "当前已是最新运行时")
            }
            return
        }
        if (store.loadPointer().blacklistedVersions.contains(rt.version)) {
            setState(UpdateState.IDLE, "已跳过曾启动失败的版本 v${rt.version}")
            return
        }
        if (!UpdateConfig.isHttpsUrl(rt.url)) {
            setState(UpdateState.UPDATE_AVAILABLE, "下载地址非 HTTPS，已拒绝", "非 HTTPS URL")
            return
        }
        val requiredSpace = rt.size * 2L + 16L * 1024L * 1024L
        if (!hasEnoughDiskSpace(requiredSpace)) {
            setState(UpdateState.UPDATE_AVAILABLE, "设备可用存储空间不足，无法下载更新", "磁盘空间不足")
            return
        }

        downloadProgress = 0
        setState(UpdateState.DOWNLOADING, "正在下载运行时 v${rt.version}…")
        val targetZip = File(downloadsDir, "runtime-${rt.version}.zip")
        val tmpZip = File(downloadsDir, "runtime-${rt.version}.zip.tmp")

        try {
            downloadFileWithRetries(rt.url, tmpZip, rt.size, UpdateConfig.MAX_RUNTIME_ZIP_BYTES) { pct ->
                downloadProgress = pct
            }
            if (targetZip.exists()) targetZip.delete()
            if (!tmpZip.renameTo(targetZip)) {
                throw IllegalStateException("下载临时文件重命名失败")
            }

            setState(UpdateState.VERIFYING, "正在校验运行时 v${rt.version} 完整性…")
            if (targetZip.length() != rt.size) {
                throw SecurityException("运行时包大小不一致（期望 ${rt.size}，实际 ${targetZip.length()}）")
            }
            val actualSha = SignatureVerifier.sha256Hex(targetZip)
            if (!actualSha.equals(rt.sha256, ignoreCase = true)) {
                throw SecurityException("运行时包 SHA-256 校验失败")
            }

            setState(UpdateState.STAGING, "正在解压并准备运行时 v${rt.version}…")
            store.stageRuntimeZip(targetZip, manifest)
            targetZip.delete()

            downloadProgress = 100
            setState(UpdateState.STAGED, "新版本 v${rt.version} 已就绪，下次冷启动生效")
            postUpdateNotification(
                UpdateConfig.NOTIFICATION_ID_RUNTIME,
                "课序新版本 v${rt.version} 已就绪",
                "下次打开课序自动生效，或在设置中立即重启",
            )
        } catch (err: Throwable) {
            tmpZip.delete()
            targetZip.delete()
            Log.w(TAG, "runtime download/stage failed", err)
            setState(UpdateState.UPDATE_AVAILABLE, "更新准备失败：${err.message ?: "未知错误"}", err.message)
        }
    }

    /**
     * 检查后端是否空闲；空闲则触发冷重启使 staged 运行时立即生效，忙碌则拒绝中断。
     */
    fun applyStagedNow(): JSONObject {
    val staged = store.getStagedDescriptor()
            ?: return JSONObject().put("ok", false).put("message", "当前没有已就绪的待切换版本")

        if (state == UpdateState.APPLYING) {
            return JSONObject().put("ok", false).put("busy", true).put("message", "正在安排重启，请稍候")
        }
        val busyInfo = queryRuntimeBusyStatus()
            ?: return JSONObject()
                .put("ok", false)
                .put("busy", true)
                .put("message", "暂时无法确认后台任务是否忙碌，请稍后再试，或等下次冷启动自动生效")
        if (busyInfo.busy) {
            return JSONObject()
                .put("ok", false)
                .put("busy", true)
                .put("message", "当前有任务/视频播放/安全验证进行中，请等待完成后再重启生效")
        }

        setState(UpdateState.APPLYING, "正在重启切换到 v${staged.version}…")
        executor.execute {
            try { Thread.sleep(250L) } catch (_: InterruptedException) { /* ignore */ }
            AppRestartReceiver.scheduleCleanRestart(appContext, 600L)
        }
        return JSONObject().put("ok", true).put("message", "正在重启切换到 v${staged.version}…")
    }

    /** 下载壳 APK 更新包并校验 SHA-256 与签名证书一致性。 */
    fun downloadShellUpdate(): Boolean {
        val manifest = availableAppManifest ?: return false
        if (manifest.app.versionCode <= UpdateConfig.shellVersionCode) return false
        if (!shellDownloadInFlight.compareAndSet(false, true)) return false
        executor.execute {
            val app = manifest.app
            val targetApk = File(downloadsDir, "kexu-shell-${app.version}.apk")
            val tmpApk = File(downloadsDir, "kexu-shell-${app.version}.apk.tmp")
            try {
                if (!UpdateConfig.isHttpsUrl(app.url)) {
                    throw SecurityException("APK 下载地址非 HTTPS")
                }
                if (!hasEnoughDiskSpace(app.size + 32L * 1024L * 1024L)) {
                    throw IllegalStateException("存储空间不足，无法下载安装包")
                }
                shellState = SHELL_STATE_DOWNLOADING
                shellProgress = 0
                shellError = null
                downloadFileWithRetries(app.url, tmpApk, app.size, UpdateConfig.MAX_SHELL_APK_BYTES) { pct ->
                    shellProgress = pct
                }
                if (targetApk.exists()) targetApk.delete()
                if (!tmpApk.renameTo(targetApk)) {
                    throw IllegalStateException("APK 临时文件重命名失败")
                }

                shellState = SHELL_STATE_VERIFYING
                val verify = ShellApkInstaller.verifyApkIntegrityAndSignature(appContext, targetApk, app.sha256, app.size)
                if (!verify.valid) {
                    targetApk.delete()
                    throw SecurityException(verify.reason ?: "APK 校验失败")
                }

                downloadedApkPath = targetApk.absolutePath
                shellProgress = 100
                shellState = SHELL_STATE_READY
                prefs.edit()
                    .putString(KEY_SHELL_STATE, shellState)
                    .putString(KEY_DOWNLOADED_APK_PATH, downloadedApkPath)
                    .apply()
            } catch (err: Throwable) {
                tmpApk.delete()
                targetApk.delete()
                downloadedApkPath = null
                shellState = SHELL_STATE_FAILED
                shellError = err.message ?: "下载安装包失败"
                prefs.edit()
                    .putString(KEY_SHELL_STATE, shellState)
                    .remove(KEY_DOWNLOADED_APK_PATH)
                    .apply()
            } finally {
                shellDownloadInFlight.set(false)
            }
        }
        return true
    }

    /** 启动 PackageInstaller 会话（需用户确认）。 */
    fun installShellUpdate(): JSONObject {
        val path = downloadedApkPath
        val manifest = availableAppManifest
        if (path.isNullOrBlank() || manifest == null) {
            return JSONObject().put("ok", false).put("message", "请先下载新版安装包")
        }
        if (manifest.app.versionCode <= UpdateConfig.shellVersionCode) {
            return JSONObject().put("ok", false).put("message", "当前壳已是新版，无需重复安装")
        }
        val apkFile = File(path)
        val recheck = ShellApkInstaller.verifyApkIntegrityAndSignature(
            appContext,
            apkFile,
            manifest.app.sha256,
            manifest.app.size,
        )
        if (!recheck.valid) {
            try { apkFile.delete() } catch (_: Throwable) { /* ignore */ }
            downloadedApkPath = null
            shellState = SHELL_STATE_FAILED
            shellError = recheck.reason
            prefs.edit().remove(KEY_DOWNLOADED_APK_PATH).putString(KEY_SHELL_STATE, shellState).apply()
            return JSONObject().put("ok", false).put("message", recheck.reason ?: "安装包校验失败")
        }

        return when (val result = ShellApkInstaller.startInstallSession(appContext, apkFile)) {
            is ShellApkInstaller.StartResult.Started -> {
                shellState = SHELL_STATE_INSTALLING
                JSONObject().put("ok", true).put("message", "已调起系统安装确认页，请按提示确认安装")
            }
            is ShellApkInstaller.StartResult.NeedsUnknownSourcesPermission -> {
                JSONObject()
                    .put("ok", false)
                    .put("needsPermission", true)
                    .put("message", "请先授予「安装未知应用」权限后再继续安装")
            }
            is ShellApkInstaller.StartResult.Error -> {
                shellState = SHELL_STATE_FAILED
                shellError = result.message
                JSONObject().put("ok", false).put("message", result.message)
            }
        }
    }

    fun getStateJson(): String {
        val pointer = store.loadPointer()
        val active = store.getActiveDescriptor()
        val staged = store.getStagedDescriptor()
        val busyInfo = queryRuntimeBusyStatus()

        return JSONObject().apply {
            put("state", state.name)
            put("statusMessage", statusMessage)
            put("lastError", lastError ?: JSONObject.NULL)
            put("lastCheckTime", lastCheckTimeMs)
            put("lastCheckChannel", lastCheckChannel)
            put("downloadProgress", downloadProgress)
            put("autoCheckEnabled", autoCheckEnabled)
            put("wifiOnlyDownload", wifiOnlyDownload)
            put("isMeteredNetwork", isActiveNetworkMetered())
            put("requiresShellUpgradeForRuntime", requiresShellUpgradeForRuntime)
            put("busy", busyInfo?.busy ?: false)
            put("shell", JSONObject().apply {
                put("version", UpdateConfig.shellVersionName)
                put("versionCode", UpdateConfig.shellVersionCode)
                put("supportedApiLevel", UpdateConfig.SUPPORTED_API_LEVEL)
                put("canRequestPackageInstalls", ShellApkInstaller.canRequestPackageInstalls(appContext))
                put("updateState", shellState)
                put("downloadProgress", shellProgress)
                put("error", shellError ?: JSONObject.NULL)
                availableAppManifest?.app?.let { app ->
                    put("availableUpdate", JSONObject().apply {
                        put("version", app.version)
                        put("versionCode", app.versionCode)
                        put("size", app.size)
                        put("publishedAt", app.publishedAt)
                        put("notes", JSONArray(app.notes))
                    })
                }
            })
            put("runtime", JSONObject().apply {
                put("activeVersion", active?.version ?: pointer.activeVersion)
                put("activeVersionCode", active?.versionCode ?: UpdateConfig.SEED_RUNTIME_VERSION_CODE)
                put("activeBuild", active?.build ?: UpdateConfig.SEED_RUNTIME_BUILD)
                put("apiLevel", active?.apiLevel ?: UpdateConfig.SUPPORTED_API_LEVEL)
                put("previousVersion", pointer.previousVersion ?: JSONObject.NULL)
                put("seedVersion", pointer.seedVersion)
                put("stagedVersion", staged?.version ?: JSONObject.NULL)
                put("lastRollbackReason", pointer.lastRollbackReason ?: JSONObject.NULL)
                availableRuntimeManifest?.runtime?.let { rt ->
                    put("availableUpdate", JSONObject().apply {
                        put("version", rt.version)
                        put("versionCode", rt.versionCode)
                        put("minShellVersionCode", rt.minShellVersionCode)
                        put("minShellVersionName", rt.minShellVersionName)
                        put("size", rt.size)
                        put("publishedAt", rt.publishedAt)
                        put("notes", JSONArray(rt.notes))
                    })
                }
            })
        }.toString()
    }

    // ---------- 双通道拉取与验签 ----------

    private data class RuntimeFetchResult(
        val manifest: RuntimeManifest? = null,
        val rawJson: String? = null,
        val channel: String = "",
        val notModified: Boolean = false,
        val error: String? = null,
    )

    private data class AppFetchResult(
        val manifest: AppManifest? = null,
        val rawJson: String? = null,
        val channel: String = "",
        val notModified: Boolean = false,
        val error: String? = null,
    )

    private fun fetchAndVerifyRuntimeManifest(): RuntimeFetchResult {
        // 通道 1：固定静态 manifest 优先
        var staticError: String? = null
        val staticAttempt = fetchVerifiedManifestBytes(
            manifestUrl = UpdateConfig.runtimeManifestUrl,
            signatureUrl = UpdateConfig.runtimeSignatureUrl,
            etagPrefKey = KEY_ETAG_RUNTIME_STATIC,
        )
        if (staticAttempt.notModified) {
            return RuntimeFetchResult(notModified = true, channel = "static")
        }
        if (staticAttempt.rawJson != null) {
            try {
                val parsed = ManifestParser.parseRuntimeManifest(staticAttempt.rawJson)
                return RuntimeFetchResult(manifest = parsed, rawJson = staticAttempt.rawJson, channel = "static")
            } catch (err: Throwable) {
                // 校验通过但结构/字段不合法时，仍允许尝试 GitHub Releases 兜底通道。
                staticError = "静态运行时清单校验失败：${err.message}"
            }
        } else {
            staticError = staticAttempt.error
        }

        // 通道 2：GitHub Releases API 兜底
        val apiResp = httpGetBytes(
            url = UpdateConfig.githubReleasesApiUrl,
            maxBytes = UpdateConfig.MAX_MANIFEST_BYTES * 2,
            etagPrefKey = KEY_ETAG_GITHUB_RELEASES,
            extraHeaders = mapOf("Accept" to "application/vnd.github+json"),
        )
        if (apiResp.notModified) {
            return RuntimeFetchResult(notModified = true, channel = "github-api")
        }
        if (apiResp.bytes == null) {
            val apiError = apiResp.error ?: "双通道均不可达"
            return RuntimeFetchResult(error = if (staticError != null) "$staticError；GitHub API：$apiError" else apiError)
        }

        val candidate = try {
            ManifestParser.selectLatestGitHubRelease(
                releasesJson = String(apiResp.bytes, Charsets.UTF_8),
                tagPrefix = "runtime-v",
                manifestFileName = "runtime-manifest.json",
            )
        } catch (err: Throwable) {
            return RuntimeFetchResult(error = "解析 GitHub Releases 失败：${err.message}")
        } ?: return RuntimeFetchResult(error = staticError ?: "未找到可用的稳定版运行时 Release")

        val releaseAttempt = fetchVerifiedManifestBytes(
            manifestUrl = candidate.manifestUrl,
            signatureUrl = candidate.signatureUrl,
            etagPrefKey = null,
        )
        if (releaseAttempt.rawJson == null) {
            return RuntimeFetchResult(error = releaseAttempt.error ?: "GitHub Release 运行时清单拉取或验签失败")
        }
        return try {
            val parsed = ManifestParser.parseRuntimeManifest(releaseAttempt.rawJson)
            RuntimeFetchResult(manifest = parsed, rawJson = releaseAttempt.rawJson, channel = "github-api")
        } catch (err: Throwable) {
            RuntimeFetchResult(error = "GitHub Release 运行时清单格式错误：${err.message}")
        }
    }

    private fun fetchAndVerifyAppManifest(): AppFetchResult {
        var staticError: String? = null
        val staticAttempt = fetchVerifiedManifestBytes(
            manifestUrl = UpdateConfig.appManifestUrl,
            signatureUrl = UpdateConfig.appSignatureUrl,
            etagPrefKey = KEY_ETAG_APP_STATIC,
        )
        if (staticAttempt.notModified) {
            return AppFetchResult(notModified = true, channel = "static")
        }
        if (staticAttempt.rawJson != null) {
            try {
                val parsed = ManifestParser.parseAppManifest(staticAttempt.rawJson)
                return AppFetchResult(manifest = parsed, rawJson = staticAttempt.rawJson, channel = "static")
            } catch (err: Throwable) {
                staticError = "静态壳清单校验失败：${err.message}"
            }
        } else {
            staticError = staticAttempt.error
        }

        val apiResp = httpGetBytes(
            url = UpdateConfig.githubReleasesApiUrl,
            maxBytes = UpdateConfig.MAX_MANIFEST_BYTES * 2,
            etagPrefKey = KEY_ETAG_GITHUB_RELEASES_APP,
            extraHeaders = mapOf("Accept" to "application/vnd.github+json"),
        )
        if (apiResp.notModified) {
            return AppFetchResult(notModified = true, channel = "github-api")
        }
        if (apiResp.bytes == null) {
            val apiError = apiResp.error ?: "双通道均不可达"
            return AppFetchResult(error = if (staticError != null) "$staticError；GitHub API：$apiError" else apiError)
        }

        val candidate = try {
            ManifestParser.selectLatestGitHubRelease(
                releasesJson = String(apiResp.bytes, Charsets.UTF_8),
                tagPrefix = "app-v",
                manifestFileName = "app-manifest.json",
            )
        } catch (_: Throwable) {
            null
        } ?: return AppFetchResult(error = staticError ?: "未找到稳定的壳 Release")

        val releaseAttempt = fetchVerifiedManifestBytes(
            manifestUrl = candidate.manifestUrl,
            signatureUrl = candidate.signatureUrl,
            etagPrefKey = null,
        )
        if (releaseAttempt.rawJson == null) {
            return AppFetchResult(error = releaseAttempt.error)
        }
        return try {
            val parsed = ManifestParser.parseAppManifest(releaseAttempt.rawJson)
            AppFetchResult(manifest = parsed, rawJson = releaseAttempt.rawJson, channel = "github-api")
        } catch (err: Throwable) {
            AppFetchResult(error = "GitHub Release 壳清单格式错误：${err.message}")
        }
    }

    private data class VerifiedBytesResult(
        val rawJson: String? = null,
        val notModified: Boolean = false,
        val error: String? = null,
    )

    private fun fetchVerifiedManifestBytes(
        manifestUrl: String,
        signatureUrl: String,
        etagPrefKey: String?,
    ): VerifiedBytesResult {
        if (!UpdateConfig.isHttpsUrl(manifestUrl) || !UpdateConfig.isHttpsUrl(signatureUrl)) {
            return VerifiedBytesResult(error = "更新地址必须使用 HTTPS")
        }
        val manifestResp = httpGetBytes(manifestUrl, UpdateConfig.MAX_MANIFEST_BYTES, etagPrefKey)
        if (manifestResp.notModified) return VerifiedBytesResult(notModified = true)
        val rawBytes = manifestResp.bytes ?: return VerifiedBytesResult(error = manifestResp.error ?: "拉取清单失败")

        val sigResp = httpGetBytes(signatureUrl, UpdateConfig.MAX_SIGNATURE_BYTES, null)
        val sigBytes = sigResp.bytes ?: return VerifiedBytesResult(error = sigResp.error ?: "拉取签名文件失败")

        val rawJson = String(rawBytes, Charsets.UTF_8)
        val keyId = ManifestParser.extractKeyId(rawJson)
            ?: return VerifiedBytesResult(error = "清单缺少 keyId，已拒绝")
        val sigText = String(sigBytes, Charsets.UTF_8).trim()
        val verify = SignatureVerifier.verifyDetached(rawBytes, sigText, keyId, UpdateConfig.publicKeys())
        if (!verify.valid) {
            return VerifiedBytesResult(error = verify.reason ?: "清单签名校验失败")
        }
        return VerifiedBytesResult(rawJson = rawJson)
    }

    private data class HttpBytesResult(
        val bytes: ByteArray? = null,
        val notModified: Boolean = false,
        val error: String? = null,
    )

    /**
     * 手动跟随最多 5 次重定向，且每一跳都必须仍是 HTTPS，防止初始 HTTPS 被 302 降到明文。
     * 不使用 HttpURLConnection 自带的自动重定向，因为其跨协议行为依平台实现而异。
     */
    private fun openHttpsGet(
        rawUrl: String,
        readTimeoutMs: Int,
        ifNoneMatch: String? = null,
        extraHeaders: Map<String, String> = emptyMap(),
    ): HttpURLConnection {
        var currentUrl = rawUrl
        for (hop in 0..5) {
            if (!UpdateConfig.isHttpsUrl(currentUrl)) throw SecurityException("拒绝非 HTTPS 地址")
            val conn = (URL(currentUrl).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                instanceFollowRedirects = false
                connectTimeout = UpdateConfig.HTTP_CONNECT_TIMEOUT_MS
                readTimeout = readTimeoutMs
                setRequestProperty("User-Agent", UpdateConfig.userAgent)
                if (!ifNoneMatch.isNullOrBlank()) {
                    setRequestProperty("If-None-Match", ifNoneMatch)
                }
                extraHeaders.forEach { (k, v) -> setRequestProperty(k, v) }
            }
            try {
                val code = conn.responseCode
                if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                    val location = conn.getHeaderField("Location")
                    conn.disconnect()
                    if (location.isNullOrBlank()) throw IllegalStateException("HTTP $code 缺少 Location")
                    currentUrl = URL(URL(currentUrl), location).toString()
                    continue
                }
                return conn
            } catch (err: Throwable) {
                conn.disconnect()
                throw err
            }
        }
        throw IllegalStateException("HTTPS 重定向次数过多")
    }

    private fun httpGetBytes(
        url: String,
        maxBytes: Long,
        etagPrefKey: String?,
        extraHeaders: Map<String, String> = emptyMap(),
    ): HttpBytesResult {
        if (!UpdateConfig.isHttpsUrl(url)) return HttpBytesResult(error = "拒绝非 HTTPS 请求")
        var lastErr: String? = null
        val savedEtag = etagPrefKey?.let { prefs.getString(it, null) }

        for (attempt in 0 until UpdateConfig.MAX_HTTP_RETRIES) {
            var conn: HttpURLConnection? = null
            try {
                conn = openHttpsGet(
                    rawUrl = url,
                    readTimeoutMs = UpdateConfig.HTTP_READ_TIMEOUT_MS,
                    ifNoneMatch = savedEtag,
                    extraHeaders = extraHeaders,
                )
                val code = conn.responseCode
                if (code == HttpURLConnection.HTTP_NOT_MODIFIED) {
                    return HttpBytesResult(notModified = true)
                }
                if (code in 200..299) {
                    val contentLen = conn.contentLengthLong
                    if (contentLen > maxBytes) {
                        return HttpBytesResult(error = "响应体积超过上限")
                    }
                    val baos = ByteArrayOutputStream()
                    val buf = ByteArray(16 * 1024)
                    var total = 0L
                    conn.inputStream.use { input ->
                        while (true) {
                            val read = input.read(buf)
                            if (read <= 0) break
                            total += read
                            if (total > maxBytes) {
                                return HttpBytesResult(error = "响应体积超过上限")
                            }
                            baos.write(buf, 0, read)
                        }
                    }
                    if (etagPrefKey != null) {
                        val etag = conn.getHeaderField("ETag")
                        if (!etag.isNullOrBlank()) {
                            prefs.edit().putString(etagPrefKey, etag).apply()
                        }
                    }
                    return HttpBytesResult(bytes = baos.toByteArray())
                }
                lastErr = "HTTP $code"
                if (code == 403 || code == 404 || code == 429) {
                    // 限流或资源不存在不盲目重试
                    return HttpBytesResult(error = lastErr)
                }
            } catch (err: Throwable) {
                lastErr = err.message ?: err.javaClass.simpleName
            } finally {
                conn?.disconnect()
            }
            if (attempt + 1 < UpdateConfig.MAX_HTTP_RETRIES) {
                try { Thread.sleep(600L * (1 shl attempt)) } catch (_: InterruptedException) { break }
            }
        }
        return HttpBytesResult(error = lastErr ?: "网络请求失败")
    }

    private fun downloadFileWithRetries(
        url: String,
        targetTmpFile: File,
        expectedSize: Long,
        maxSize: Long,
        onProgress: (Int) -> Unit,
    ) {
        if (!UpdateConfig.isHttpsUrl(url)) throw SecurityException("拒绝非 HTTPS 下载")
        var lastError: Throwable? = null
        for (attempt in 0 until UpdateConfig.MAX_HTTP_RETRIES) {
            var conn: HttpURLConnection? = null
            try {
                if (targetTmpFile.exists()) targetTmpFile.delete()
                conn = openHttpsGet(
                    rawUrl = url,
                    readTimeoutMs = UpdateConfig.DOWNLOAD_READ_TIMEOUT_MS,
                )
                val code = conn.responseCode
                if (code !in 200..299) {
                    throw IllegalStateException("下载失败（HTTP $code）")
                }
                val declaredLen = conn.contentLengthLong
                if (declaredLen > maxSize) {
                    throw SecurityException("文件大小超过允许上限")
                }
                val totalTarget = if (expectedSize > 0L) expectedSize else declaredLen
                var downloaded = 0L
                val buf = ByteArray(64 * 1024)
                targetTmpFile.parentFile?.mkdirs()
                conn.inputStream.use { input ->
                    FileOutputStream(targetTmpFile).use { output ->
                        while (true) {
                            val read = input.read(buf)
                            if (read <= 0) break
                            downloaded += read
                            if (downloaded > maxSize) {
                                throw SecurityException("下载数据超过允许上限")
                            }
                            output.write(buf, 0, read)
                            if (totalTarget > 0L) {
                                val pct = ((downloaded * 100L) / totalTarget).toInt().coerceIn(0, 99)
                                onProgress(pct)
                            }
                        }
                        output.fd.sync()
                    }
                }
                return
            } catch (err: Throwable) {
                lastError = err
                targetTmpFile.delete()
                if (attempt + 1 < UpdateConfig.MAX_HTTP_RETRIES) {
                    try { Thread.sleep(1000L * (1 shl attempt)) } catch (_: InterruptedException) { break }
                }
            } finally {
                conn?.disconnect()
            }
        }
        throw lastError ?: IllegalStateException("下载失败")
    }

    private fun isActiveNetworkMetered(): Boolean {
        return try {
            val cm = appContext.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
            cm.isActiveNetworkMetered
        } catch (_: Throwable) {
            true
        }
    }

    private fun hasEnoughDiskSpace(requiredBytes: Long): Boolean {
        return try {
            val stat = StatFs(appContext.filesDir.absolutePath)
            stat.availableBytes >= requiredBytes
        } catch (_: Throwable) {
            true
        }
    }

    private data class BusyStatus(val busy: Boolean)

    /** 查询后端忙碌状态；请求失败返回 null（不能把未知状态当成空闲）。 */
    private fun queryRuntimeBusyStatus(): BusyStatus? {
        val body = LocalApi.get("/api/runtime/status", 1500) ?: return null
        return try {
            val json = JSONObject(body)
            BusyStatus(json.optBoolean("busy", false))
        } catch (_: Throwable) {
            null
        }
    }

    private fun loadCachedRuntimeManifest(): RuntimeManifest? {
        val raw = prefs.getString(KEY_CACHED_RUNTIME_MANIFEST, null) ?: return null
        return try {
            ManifestParser.parseRuntimeManifest(raw)
        } catch (_: Throwable) {
            null
        }
    }

    private fun loadCachedAppManifest(): AppManifest? {
        val raw = prefs.getString(KEY_CACHED_APP_MANIFEST, null) ?: return null
        return try {
            ManifestParser.parseAppManifest(raw)
        } catch (_: Throwable) {
            null
        }
    }

    private fun ensureUpdateNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            try {
                val manager = appContext.getSystemService(NotificationManager::class.java)
                val channel = NotificationChannel(
                    UpdateConfig.NOTIFICATION_CHANNEL_ID,
                    "应用更新通知",
                    NotificationManager.IMPORTANCE_DEFAULT,
                ).apply {
                    description = "课序运行时与壳安装包更新提醒"
                }
                manager.createNotificationChannel(channel)
            } catch (_: Throwable) {
                // ignore
            }
        }
    }

    private fun postUpdateNotification(id: Int, title: String, text: String) {
        try {
            val intent = Intent(appContext, MainActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            }
            val pending = PendingIntent.getActivity(
                appContext,
                id,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                Notification.Builder(appContext, UpdateConfig.NOTIFICATION_CHANNEL_ID)
            } else {
                @Suppress("DEPRECATION")
                Notification.Builder(appContext)
            }
            val notification = builder
                .setSmallIcon(android.R.drawable.stat_sys_download_done)
                .setContentTitle(title)
                .setContentText(text)
                .setContentIntent(pending)
                .setAutoCancel(true)
                .build()
            val manager = appContext.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            manager.notify(id, notification)
        } catch (_: Throwable) {
            // 通知权限未授予时静默忽略。
        }
    }

    companion object {
        private const val TAG = "KexuUpdate"
        private const val PREFS_NAME = "kexu_update_state"
        private const val KEY_STATE = "state"
        private const val KEY_STATUS_MESSAGE = "status_message"
        private const val KEY_LAST_CHECK_MS = "last_check_ms"
        private const val KEY_LAST_CHANNEL = "last_channel"
        private const val KEY_LAST_ERROR = "last_error"
        private const val KEY_AUTO_CHECK = "auto_check"
        private const val KEY_WIFI_ONLY = "wifi_only"
        private const val KEY_CACHED_RUNTIME_MANIFEST = "cached_runtime_manifest"
        private const val KEY_CACHED_APP_MANIFEST = "cached_app_manifest"
        private const val KEY_REQUIRES_SHELL = "requires_shell"
        private const val KEY_SHELL_STATE = "shell_state"
        private const val KEY_DOWNLOADED_APK_PATH = "downloaded_apk_path"
        private const val KEY_ETAG_RUNTIME_STATIC = "etag_runtime_static"
        private const val KEY_ETAG_APP_STATIC = "etag_app_static"
        private const val KEY_ETAG_GITHUB_RELEASES = "etag_github_releases"
        private const val KEY_ETAG_GITHUB_RELEASES_APP = "etag_github_releases_app"

        const val SHELL_STATE_IDLE = "IDLE"
        const val SHELL_STATE_AVAILABLE = "AVAILABLE"
        const val SHELL_STATE_DOWNLOADING = "DOWNLOADING"
        const val SHELL_STATE_VERIFYING = "VERIFYING"
        const val SHELL_STATE_READY = "READY_TO_INSTALL"
        const val SHELL_STATE_INSTALLING = "INSTALLING"
        const val SHELL_STATE_FAILED = "FAILED"

        @Volatile
        private var instance: UpdateManager? = null

        fun getInstance(context: Context): UpdateManager {
            return instance ?: synchronized(this) {
                instance ?: UpdateManager(context.applicationContext).also { instance = it }
            }
        }
    }
}
