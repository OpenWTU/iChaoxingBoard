package cn.openwtu.ichaoxingboard.update

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.os.Build
import android.util.Log
import java.io.File

/**
 * 接收 Android `PackageInstaller` 安装会话回调：
 * - `STATUS_PENDING_USER_ACTION`：拉起系统安装确认页（需要用户点击确认，不声称静默安装）；
 * - `STATUS_SUCCESS`：清理临时 APK；
 * - 取消或失败：记录状态并清理临时 APK。
 */
class ShellInstallReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != ShellApkInstaller.ACTION_INSTALL_RESULT) return
        val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
        val statusMessage = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE).orEmpty()
        val apkPath = intent.getStringExtra(ShellApkInstaller.EXTRA_APK_PATH)

        when (status) {
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                val confirmIntent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
                } else {
                    @Suppress("DEPRECATION")
                    intent.getParcelableExtra(Intent.EXTRA_INTENT)
                }
                if (confirmIntent != null) {
                    try {
                        confirmIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                        context.startActivity(confirmIntent)
                    } catch (err: Throwable) {
                        Log.e(TAG, "failed to launch PackageInstaller confirmation UI", err)
                        UpdateManager.getInstance(context).onShellInstallFinished(false, "无法打开系统安装确认界面")
                    }
                }
            }
            PackageInstaller.STATUS_SUCCESS -> {
                cleanupApk(apkPath)
                UpdateManager.getInstance(context).onShellInstallFinished(true, null)
            }
            PackageInstaller.STATUS_FAILURE_ABORTED -> {
                cleanupApk(apkPath)
                UpdateManager.getInstance(context).onShellInstallFinished(false, "已取消安装壳更新")
            }
            else -> {
                cleanupApk(apkPath)
                val reason = statusMessage.ifBlank { "安装失败（状态码 $status）" }
                UpdateManager.getInstance(context).onShellInstallFinished(false, reason)
            }
        }
    }

    private fun cleanupApk(apkPath: String?) {
        if (apkPath.isNullOrBlank()) return
        try {
            File(apkPath).delete()
        } catch (_: Throwable) {
            // ignore
        }
    }

    companion object {
        private const val TAG = "ShellInstallReceiver"
    }
}
