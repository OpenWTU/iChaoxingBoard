package cn.openwtu.ichaoxingboard.update

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.SystemClock
import cn.openwtu.ichaoxingboard.MainActivity
import cn.openwtu.ichaoxingboard.NodeService

/**
 * 冷重启拉起接收器：
 * 由于 nodejs-mobile 通过 JNI `node::Start` 在进程内启动事件循环，同一进程无法安全重启 Node，
 * 因此在用户点击「立即重启生效」或自动回滚后，先预约本接收器再结束当前进程，随后由系统拉起全新进程。
 */
class AppRestartReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != ACTION_RESTART_APP) return
        val launch = Intent(context, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
        }
        try {
            context.startActivity(launch)
        } catch (_: Throwable) {
            // 个别后台限制场景退回拉起前台服务。
            val svc = Intent(context, NodeService::class.java)
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    context.startForegroundService(svc)
                } else {
                    context.startService(svc)
                }
            } catch (_: Throwable) {
                // ignore
            }
        }
    }

    companion object {
        const val ACTION_RESTART_APP = "cn.openwtu.ichaoxingboard.action.RESTART_APP"

        fun scheduleCleanRestart(context: Context, delayMs: Long = 600L) {
            val appCtx = context.applicationContext
            val restartIntent = Intent(appCtx, AppRestartReceiver::class.java).setAction(ACTION_RESTART_APP)
            val pending = PendingIntent.getBroadcast(
                appCtx,
                9001,
                restartIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val alarm = appCtx.getSystemService(Context.ALARM_SERVICE) as? AlarmManager
            val triggerAt = SystemClock.elapsedRealtime() + delayMs.coerceAtLeast(300L)
            try {
                alarm?.set(AlarmManager.ELAPSED_REALTIME, triggerAt, pending)
            } catch (_: Throwable) {
                // ignore
            }
            try {
                appCtx.stopService(Intent(appCtx, NodeService::class.java))
            } catch (_: Throwable) {
                // ignore
            }
            android.os.Process.killProcess(android.os.Process.myPid())
        }
    }
}
