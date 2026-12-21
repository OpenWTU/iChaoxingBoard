package cn.openwtu.ichaoxingboard

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.BatteryManager
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.net.wifi.WifiManager
import android.os.PowerManager
import android.webkit.CookieManager
import android.system.Os
import android.util.Log
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

/**
 * 前台服务：把同一份 Node 后端复制到应用私有目录并在本地 127.0.0.1:8787 运行，
 * 同时轮询后端的视频挂课请求，用应用内隐藏 WebView 在后台完成真实播放（无悬浮窗、免额外权限）。
 * 这样手机端和桌面端共享一套 server/ 与 web/ 代码，Android 只是兼容壳。
 */
class NodeService : Service() {
    private val started = AtomicBoolean(false)
    @Volatile
    private var destroyed = false
    private val mainHandler = Handler(Looper.getMainLooper())
    // 多槽位：Android 上同时后台播放多个视频（隐藏 WebView 内存较重，默认上限 4 个，低电量时降为 1）。
    private val videoPlayers = ConcurrentHashMap<String, VideoBackgroundPlayer>()
    private val activeVideoIds = ConcurrentHashMap.newKeySet<String>()
    private val videoProgress = ConcurrentHashMap<String, Int>()
    private var pollExecutor: ScheduledExecutorService? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private val cookieManager = CookieManager.getInstance()
    private var lastAccountKey: String? = null
    private var unboundPolls = 0
    private var pollTicks = 0

    override fun onCreate() {
        super.onCreate()
        if (bridgeToken.isEmpty()) bridgeToken = UUID.randomUUID().toString()
        createChannel()
        val notification = buildNotification()
        try {
            if (Build.VERSION.SDK_INT >= 34) {
                startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
        } catch (err: Throwable) {
            Log.e(TAG, "startForeground failed", err)
            state = STATE_FAILED
            lastError = err.message ?: "无法启动前台服务"
            stopSelf()
            return
        }
        startNodeThread()
        startVideoPolling()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_RETRY) startNodeThread()
        if (intent?.action == ACTION_STOP_VIDEO) {
            mainHandler.post { cancelActiveVideo() }
        }
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun startNodeThread() {
        if (!started.compareAndSet(false, true)) return
        state = STATE_STARTING
        lastError = null
        Thread({
            try {
                startNodeBackend()
                if (state == STATE_STARTING) state = STATE_EXITED
            } catch (error: Throwable) {
                state = STATE_FAILED
                lastError = error.message ?: "Node 后端启动失败"
                Log.e(TAG, "embedded Node failed", error)
            } finally {
                started.set(false)
            }
        }, "node-backend").start()
    }

    private fun createChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val manager = getSystemService(NotificationManager::class.java)
            val channel = NotificationChannel(CHANNEL_ID, "本地 Node 后端", NotificationManager.IMPORTANCE_LOW)
            channel.description = "课序本地后端与自动化服务"
            manager.createNotificationChannel(channel)
        }
    }

    private fun buildNotification(videoPercent: Int? = null): Notification {
        val intent = Intent(this, MainActivity::class.java)
        val pending = PendingIntent.getActivity(this, 0, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(this, CHANNEL_ID)
        } else {
            Notification.Builder(this)
        }
        val text = if (videoPercent != null) {
            "后台挂课：${videoPlayers.size} 个视频（${videoPercent.coerceIn(0, 100)}%）"
        } else {
            "本地 Node 后端运行中"
        }
        builder
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentTitle("课序")
            .setContentText(text)
            .setContentIntent(pending)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
        if (videoPercent != null) {
            val stopIntent = Intent(this, NodeService::class.java).setAction(ACTION_STOP_VIDEO)
            val stopPending = PendingIntent.getService(this, 2, stopIntent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
            @Suppress("DEPRECATION")
            builder.addAction(android.R.drawable.ic_menu_close_clear_cancel, "停止挂课", stopPending)
        }
        return builder.build()
    }

    private fun notifyForeground(videoPercent: Int?) {
        try {
            val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            manager.notify(NOTIFICATION_ID, buildNotification(videoPercent))
        } catch (_: Throwable) {
            // 通知更新失败不影响后台挂课。
        }
    }

    // ---------- 后台视频挂课：轮询本机后端请求并用隐藏 WebView 播放 ----------

    private fun startVideoPolling() {
        val executor = Executors.newSingleThreadScheduledExecutor { runnable ->
            Thread(runnable, "android-video-poll").apply { isDaemon = true }
        }
        pollExecutor = executor
        executor.scheduleWithFixedDelay({ pollVideoPending() }, 1500, 1200, TimeUnit.MILLISECONDS)
    }

    /** 在后台轮询线程中调用：发现挂课请求后交给主线程用隐藏 WebView 在后台播放。 */
    private fun effectiveMaxConcurrentVideos(): Int {
        return try {
            val manager = getSystemService(Context.BATTERY_SERVICE) as BatteryManager
            val level = manager.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)
            val charging = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) manager.isCharging else true
            if (!charging && level in 0..15) 1 else MAX_CONCURRENT_VIDEOS
        } catch (_: Throwable) {
            MAX_CONCURRENT_VIDEOS
        }
    }

    private fun pollVideoPending() {
        if (destroyed) return
        pollTicks++
        if (pollTicks % 5 == 1) pollAccountState()
        if (destroyed || activeVideoIds.size >= effectiveMaxConcurrentVideos()) return
        val body = LocalApi.get("/api/android/video/pending", 1200) ?: return
        val requestId: String
        var title = ""
        try {
            val req = JSONObject(body).optJSONObject("request") ?: return
            requestId = req.optString("id", "")
            title = req.optString("title", "")
        } catch (_: Throwable) {
            return
        }
        if (requestId.isEmpty()) return
        if (!activeVideoIds.add(requestId)) return
        val displayTitle = title.ifBlank { "视频挂课" }
        mainHandler.post {
            if (destroyed || !activeVideoIds.contains(requestId) || videoPlayers.containsKey(requestId)) return@post
            startVideoPlayer(requestId, displayTitle)
        }
    }

    /** 登出/登录失效/切账号时清理 WebView Cookie，并停止旧账号的后台播放。 */
    private fun pollAccountState() {
        val body = LocalApi.get("/api/account", 1200) ?: return
        try {
            val json = JSONObject(body)
            val bound = json.optBoolean("bound", false)
            val username = json.optString("username", "")
            val key = if (bound) "bound:$username" else ""
            val previous = lastAccountKey
            if (bound) {
                unboundPolls = 0
                lastAccountKey = key
                // 明确切换到另一个账号时立即停止旧播放并清理 Cookie。
                if (previous != null && previous != key && previous.isNotBlank()) {
                    mainHandler.post {
                        cancelActiveVideo()
                        clearWebViewCookies()
                    }
                }
                return
            }
            // 账号接口可能因后台同步/瞬时校验失败短暂返回未绑定，连续 3 次确认后再清理，
            // 避免隐藏 WebView 正在播放时被误判掉登录、清掉 Cookie 并弹回登录页。
            unboundPolls++
            if (previous == null) {
                lastAccountKey = key
            } else if (previous.isNotBlank() && unboundPolls >= 3) {
                lastAccountKey = key
                mainHandler.post {
                    cancelActiveVideo()
                    clearWebViewCookies()
                }
            }
        } catch (_: Throwable) {
            // 账号接口暂时不可用时保持现有 Cookie。
        }
    }

    private fun clearWebViewCookies() {
        try {
            cookieManager.removeAllCookies(null)
            cookieManager.flush()
        } catch (_: Throwable) {
            // 个别 ROM 的 CookieManager 调用失败时忽略，下一轮轮询还会重试。
        }
    }

    private fun startVideoPlayer(requestId: String, title: String) {
        acquireWakeLock()
        val player = VideoBackgroundPlayer(
            context = this,
            requestId = requestId,
            title = title,
            onProgress = { percent -> mainHandler.post { updateVideoNotification(requestId, percent) } },
            onFinished = { mainHandler.post { finishActiveVideo(requestId) } },
        )
        videoPlayers[requestId] = player
        videoProgress[requestId] = 0
        notifyForeground(aggregateVideoPercent())
        player.start()
        warnIfBatteryRestricted(requestId)
    }

    private fun aggregateVideoPercent(): Int? {
        val values = videoProgress.values.filter { it > 0 }
        return if (values.isEmpty()) 0 else values.maxOrNull()?.coerceIn(0, 100)
    }

    /** 未加入电池优化白名单时，把提示写进任务日志，方便用户知道为什么切后台会被停。 */
    private fun warnIfBatteryRestricted(requestId: String) {
        val restricted = try {
            val power = getSystemService(Context.POWER_SERVICE) as PowerManager
            power.isIgnoringBatteryOptimizations(packageName) == false
        } catch (_: Throwable) {
            false
        }
        if (!restricted) return
        Thread({
            try {
                val body = JSONObject().apply {
                    put("log", "提示：课序尚未被允许后台运行（忽略电池优化），切到其他应用可能被系统限制联网/播放；请回到课序点「去授权」允许后台运行")
                }
                LocalApi.postJson("/api/android/video/requests/$requestId/progress", body)
            } catch (_: Throwable) {
                // 提示失败不影响播放。
            }
        }, "video-battery-hint").start()
    }

    private fun updateVideoNotification(requestId: String, percent: Int) {
        videoProgress[requestId] = percent.coerceIn(0, 100)
        notifyForeground(aggregateVideoPercent())
    }

    private fun finishActiveVideo(requestId: String) {
        val player = videoPlayers.remove(requestId)
        videoProgress.remove(requestId)
        activeVideoIds.remove(requestId)
        try {
            player?.release()
        } catch (_: Throwable) {
            // ignore
        }
        if (videoPlayers.isEmpty()) {
            releaseWakeLock()
            notifyForeground(null)
        } else {
            notifyForeground(aggregateVideoPercent())
        }
    }

    private fun cancelActiveVideo() {
        val currentPlayers = videoPlayers.values.toList()
        activeVideoIds.retainAll(videoPlayers.keys)
        currentPlayers.forEach { it.cancel() }
    }

    private fun acquireWakeLock() {
        if (wakeLock?.isHeld == true) return
        try {
            val power = getSystemService(Context.POWER_SERVICE) as PowerManager
            wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "iChaoxingBoard:video").apply {
                setReferenceCounted(false)
                acquire(4 * 60 * 60 * 1000L)
            }
        } catch (_: Throwable) {
            // 获取 WakeLock 失败时仍尝试播放。
        }
        // 同时持有 WifiLock，避免锁屏/后台时 Wi-Fi 休眠导致视频缓冲卡住。
        try {
            val wifi = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
            val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                WifiManager.WIFI_MODE_FULL_LOW_LATENCY
            } else {
                @Suppress("DEPRECATION")
                WifiManager.WIFI_MODE_FULL_HIGH_PERF
            }
            val lock = wifiLock ?: wifi.createWifiLock(mode, "iChaoxingBoard:video-wifi").apply {
                setReferenceCounted(false)
                wifiLock = this
            }
            if (!lock.isHeld) lock.acquire()
        } catch (_: Throwable) {
            // 个别 ROM 不允许 WifiLock 时忽略。
        }
    }

    private fun releaseWakeLock() {
        try {
            if (wakeLock?.isHeld == true) wakeLock?.release()
        } catch (_: Throwable) {
            // ignore
        }
        wakeLock = null
        try {
            if (wifiLock?.isHeld == true) wifiLock?.release()
        } catch (_: Throwable) {
            // ignore
        }
        wifiLock = null
    }

    private fun startNodeBackend() {
        val projectDir = File(filesDir, "nodejs-project")
        val dataDir = File(filesDir, "node-data").apply { mkdirs() }
        try {
            Log.i(TAG, "copying node project assets to ${projectDir.absolutePath}")
            projectDir.deleteRecursively()
            copyAssetFolder("nodejs-project", projectDir)
            val mainJs = File(projectDir, "main.js")
            if (!mainJs.exists()) throw IllegalStateException("main.js 未打包进 APK")

            Os.setenv("STUDY_DATA_DIR", dataDir.absolutePath, true)
            Os.setenv("STUDY_WEB_DIST", File(projectDir, "web").absolutePath, true)
            Os.setenv("HOME", dataDir.absolutePath, true)
            Os.setenv("TMPDIR", cacheDir.absolutePath, true)
            Os.setenv("HOST", "127.0.0.1", true)
            Os.setenv("PORT", PORT.toString(), true)
            Os.setenv("NODE_PATH", projectDir.absolutePath, true)
            Os.setenv("DESKTOP_NOTIFY", "0", true)
            Os.setenv("STUDY_ANDROID_SHELL", "1", true)
            Os.setenv("STUDY_ANDROID_BRIDGE_TOKEN", bridgeToken, true)

            Log.i(TAG, "starting embedded Node backend on 127.0.0.1:$PORT")
            val code = NodeRunner.startNodeWithArguments(arrayOf("node", mainJs.absolutePath))
            Log.i(TAG, "embedded Node exited with code $code")
            if (code != 0) throw IllegalStateException("Node 后端异常退出（退出码 $code）")
        } catch (error: Throwable) {
            state = STATE_FAILED
            lastError = error.message ?: "Node 后端启动失败"
            throw error
        }
    }

    private fun copyAssetFolder(assetPath: String, target: File) {
        val children = assets.list(assetPath).orEmpty()
        if (children.isEmpty()) {
            target.parentFile?.mkdirs()
            assets.open(assetPath).use { input ->
                FileOutputStream(target).use { output -> input.copyTo(output) }
            }
            return
        }
        target.mkdirs()
        for (child in children) {
            copyAssetFolder("$assetPath/$child", File(target, child))
        }
    }

    override fun onDestroy() {
        destroyed = true
        pollExecutor?.shutdownNow()
        pollExecutor = null
        videoPlayers.values.toList().forEach { try { it.release() } catch (_: Throwable) { /* ignore */ } }
        videoPlayers.clear()
        videoProgress.clear()
        activeVideoIds.clear()
        releaseWakeLock()
        mainHandler.removeCallbacksAndMessages(null)
        super.onDestroy()
        // 内嵌 Node 是 JNI 启动的本进程线程，stopService 只会销毁 Service，不会结束 Node 事件循环。
        // 若进程继续存活，下次打开 App 会再次启动 Node（重复实例/端口被占）；Service 与后端同生命周期，
        // 因此 Service 被明确销毁时直接结束本进程（START_STICKY 进程被杀后的重启不受影响）。
        try {
            android.os.Process.killProcess(android.os.Process.myPid())
        } catch (_: Throwable) {
            // ignore
        }
    }

    companion object {
        const val PORT = 8787
        const val ACTION_RETRY = "cn.openwtu.ichaoxingboard.action.RETRY_NODE"
        const val ACTION_STOP_VIDEO = "cn.openwtu.ichaoxingboard.action.STOP_VIDEO"
        private const val MAX_CONCURRENT_VIDEOS = 4

        /** 每个 NodeService 实例一个随机值，由 JNI 传给 Node，仅供 LocalApi 使用。 */
        @Volatile
        var bridgeToken: String = ""
        const val STATE_STOPPED = "stopped"
        const val STATE_STARTING = "starting"
        const val STATE_EXITED = "exited"
        const val STATE_FAILED = "failed"

        @Volatile var state: String = STATE_STOPPED
            private set

        @Volatile var lastError: String? = null
            private set

        private const val TAG = "ChaoxingNode"
        private const val CHANNEL_ID = "node_backend"
        private const val NOTIFICATION_ID = 1
    }
}
