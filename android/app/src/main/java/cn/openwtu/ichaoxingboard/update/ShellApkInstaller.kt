package cn.openwtu.ichaoxingboard.update

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.content.pm.SigningInfo
import android.net.Uri
import android.os.Build
import android.provider.Settings
import java.io.File
import java.io.FileInputStream
import java.security.MessageDigest

/**
 * Android 壳 APK 自更新校验与安装器：
 * - 校验 APK 文件大小、SHA-256 与签名证书（必须与当前已安装应用签名一致，拒绝证书不一致的 APK）；
 * - 检查 `canRequestPackageInstalls()`（Android 10-14 未知来源安装权限）；
 * - 使用平台 `PackageInstaller` 会话拉起系统安装确认页（非静默安装，需用户确认）。
 */
object ShellApkInstaller {
    const val ACTION_INSTALL_RESULT = "cn.openwtu.ichaoxingboard.action.SHELL_INSTALL_RESULT"
    const val EXTRA_APK_PATH = "extra_apk_path"

    sealed class StartResult {
        object Started : StartResult()
        object NeedsUnknownSourcesPermission : StartResult()
        data class Error(val message: String) : StartResult()
    }

    fun canRequestPackageInstalls(context: Context): Boolean {
        return try {
            context.packageManager.canRequestPackageInstalls()
        } catch (_: Throwable) {
            false
        }
    }

    fun buildUnknownSourcesSettingsIntent(context: Context): Intent {
        return Intent(
            Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
            Uri.parse("package:${context.packageName}"),
        ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    }

    /** 校验 APK 完整性与签名证书一致性。 */
    fun verifyApkIntegrityAndSignature(
        context: Context,
        apkFile: File,
        expectedSha256: String,
        expectedSize: Long,
    ): SignatureVerifier.VerifyResult {
        if (!apkFile.isFile) {
            return SignatureVerifier.VerifyResult(false, "APK 文件不存在")
        }
        val actualSize = apkFile.length()
        if (actualSize <= 0L || actualSize > UpdateConfig.MAX_SHELL_APK_BYTES) {
            return SignatureVerifier.VerifyResult(false, "APK 文件大小超出允许上限")
        }
        if (expectedSize > 0L && actualSize != expectedSize) {
            return SignatureVerifier.VerifyResult(false, "APK 文件大小与清单不一致（期望 $expectedSize，实际 $actualSize）")
        }
        val actualSha = SignatureVerifier.sha256Hex(apkFile)
        if (!actualSha.equals(expectedSha256.trim(), ignoreCase = true)) {
            return SignatureVerifier.VerifyResult(false, "APK SHA-256 校验失败")
        }

        val currentDigests = getInstalledSignerDigests(context)
        if (currentDigests.isEmpty()) {
            return SignatureVerifier.VerifyResult(false, "无法读取当前应用签名证书")
        }
        val archiveDigests = getArchiveSignerDigests(context, apkFile)
        if (archiveDigests.isEmpty()) {
            return SignatureVerifier.VerifyResult(false, "无法读取待安装 APK 的签名证书")
        }
        if (currentDigests != archiveDigests) {
            return SignatureVerifier.VerifyResult(false, "APK 签名证书与当前已安装应用不一致，已拒绝安装")
        }
        return SignatureVerifier.VerifyResult(true, null)
    }

    /** 启动 PackageInstaller 会话（需用户点击系统确认弹窗）。 */
    fun startInstallSession(context: Context, apkFile: File): StartResult {
        if (!canRequestPackageInstalls(context)) {
            return StartResult.NeedsUnknownSourcesPermission
        }
        if (!apkFile.isFile) {
            return StartResult.Error("安装包文件已丢失，请重新下载")
        }

        val installer = context.packageManager.packageInstaller
        var sessionId = -1
        var session: PackageInstaller.Session? = null
        return try {
            val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
                setAppPackageName(context.packageName)
                setSize(apkFile.length())
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_REQUIRED)
                }
            }
            sessionId = installer.createSession(params)
            session = installer.openSession(sessionId)

            FileInputStream(apkFile).use { input ->
                session.openWrite("kexu-shell.apk", 0, apkFile.length()).use { output ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        val read = input.read(buf)
                        if (read <= 0) break
                        output.write(buf, 0, read)
                    }
                    session.fsync(output)
                }
            }

            val callbackIntent = Intent(context, ShellInstallReceiver::class.java).apply {
                action = ACTION_INSTALL_RESULT
                putExtra(EXTRA_APK_PATH, apkFile.absolutePath)
            }
            val flags = PendingIntent.FLAG_UPDATE_CURRENT or
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0
            val pendingIntent = PendingIntent.getBroadcast(context, sessionId, callbackIntent, flags)
            session.commit(pendingIntent.intentSender)
            session.close()
            StartResult.Started
        } catch (err: Throwable) {
            try { session?.abandon() } catch (_: Throwable) { /* ignore */ }
            if (sessionId >= 0) {
                try { installer.abandonSession(sessionId) } catch (_: Throwable) { /* ignore */ }
            }
            StartResult.Error(err.message ?: "启动系统安装器失败")
        }
    }

    private fun getInstalledSignerDigests(context: Context): Set<String> {
        val pm = context.packageManager
        val info = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            pm.getPackageInfo(
                context.packageName,
                PackageManager.PackageInfoFlags.of(PackageManager.GET_SIGNING_CERTIFICATES.toLong()),
            )
        } else {
            @Suppress("DEPRECATION")
            pm.getPackageInfo(context.packageName, PackageManager.GET_SIGNING_CERTIFICATES)
        }
        return extractSigningInfoDigests(info.signingInfo)
    }

    private fun getArchiveSignerDigests(context: Context, apkFile: File): Set<String> {
        val pm = context.packageManager
        val info = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            pm.getPackageArchiveInfo(
                apkFile.absolutePath,
                PackageManager.PackageInfoFlags.of(PackageManager.GET_SIGNING_CERTIFICATES.toLong()),
            )
        } else {
            @Suppress("DEPRECATION")
            pm.getPackageArchiveInfo(apkFile.absolutePath, PackageManager.GET_SIGNING_CERTIFICATES)
        } ?: return emptySet()
        return extractSigningInfoDigests(info.signingInfo)
    }

    private fun extractSigningInfoDigests(signingInfo: SigningInfo?): Set<String> {
        if (signingInfo == null) return emptySet()
        val signatures = if (signingInfo.hasMultipleSigners()) {
            signingInfo.apkContentsSigners
        } else {
            signingInfo.signingCertificateHistory
        } ?: return emptySet()

        val result = LinkedHashSet<String>()
        for (sig in signatures) {
            val md = MessageDigest.getInstance("SHA-256")
            val digest = md.digest(sig.toByteArray())
            val sb = StringBuilder(digest.size * 2)
            for (b in digest) {
                val v = b.toInt() and 0xFF
                if (v < 16) sb.append('0')
                sb.append(v.toString(16))
            }
            result.add(sb.toString())
        }
        return result
    }
}
