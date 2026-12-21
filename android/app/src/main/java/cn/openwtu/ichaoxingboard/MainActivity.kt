package cn.openwtu.ichaoxingboard

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.ComponentName
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.text.TextUtils
import android.util.Log
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.CookieManager
import android.webkit.DownloadListener
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import cn.openwtu.ichaoxingboard.update.ShellApkInstaller
import cn.openwtu.ichaoxingboard.update.UpdateManager
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/**
 * Android 壳只做一件事：启动本机 Node 后端，并用 WebView 打开同一套 Web 前端。
 * 业务、数据库、AI、自动化和通知全部在嵌入的 Node server 中，不再复制到 Kotlin。
 */
class MainActivity : Activity() {
    private var webView: WebView? = null
    private var statusView: TextView? = null
    private var retryButton: Button? = null
    @Volatile
    private var destroyed = false
    @Volatile
    private var currentMainUrl: String = ""
    private var verifyDialog: AlertDialog? = null
    private var keepAlivePrompted = false
    private var waitingKeepAliveResult = false
    private val baseUrl = "http://127.0.0.1:${NodeService.PORT}"

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.statusBarColor = Color.parseColor("#F6F4EE")
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            window.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR
        }
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 100)
        }
        showLoading()
        startBackend()
        maybePromptKeepAlive()
    }

    override fun onResume() {
        super.onResume()
        if (waitingKeepAliveResult) {
            waitingKeepAliveResult = false
            if (isIgnoringBatteryOptimizations()) {
                Toast.makeText(this, "已允许课序后台运行", Toast.LENGTH_SHORT).show()
            }
        }
    }

    /** 是否已在系统电池优化白名单中（允许后台运行）。 */
    private fun isIgnoringBatteryOptimizations(): Boolean {
        return try {
            val power = getSystemService(POWER_SERVICE) as PowerManager
            power.isIgnoringBatteryOptimizations(packageName)
        } catch (_: Throwable) {
            false
        }
    }

    /** 启动时若尚未允许后台运行，主动引导用户授权（否则切走应用后系统可能限制挂课播放/联网）。 */
    private fun maybePromptKeepAlive() {
        if (keepAlivePrompted || destroyed) return
        if (isIgnoringBatteryOptimizations()) return
        keepAlivePrompted = true
        showKeepAliveDialog()
    }

    private fun showKeepAliveDialog() {
        if (destroyed || isFinishing) return
        if (isIgnoringBatteryOptimizations()) {
            Toast.makeText(this, "已允许课序后台运行", Toast.LENGTH_SHORT).show()
            return
        }
        AlertDialog.Builder(this)
            .setTitle("允许课序后台运行")
            .setMessage(
                "切到其他应用或锁屏后要继续挂课，需要让系统允许「课序」在后台运行（忽略电池优化）。\n\n" +
                    "点击「去授权」，在系统弹窗中选择「允许」；\n" +
                    "如果用的是小米/华为/OPPO/vivo 等手机，建议再点「自启动设置」，把课序设为允许自启动、允许后台活动。"
            )
            .setPositiveButton("去授权") { _, _ -> requestIgnoreBatteryOptimizations() }
            .setNeutralButton("自启动设置") { _, _ -> openAutoStartSettings() }
            .setNegativeButton("稍后") { _, _ -> }
            .show()
    }

    /** 拉起系统「忽略电池优化」授权弹窗；个别 ROM 无此页面时回退到电池优化列表或应用详情。 */
    private fun requestIgnoreBatteryOptimizations() {
        if (isIgnoringBatteryOptimizations()) {
            Toast.makeText(this, "已允许课序后台运行", Toast.LENGTH_SHORT).show()
            return
        }
        waitingKeepAliveResult = true
        val direct = try {
            startActivity(
                Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName"))
            )
            true
        } catch (_: Throwable) {
            false
        }
        if (direct) return
        val list = try {
            startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
            true
        } catch (_: Throwable) {
            false
        }
        if (!list) {
            Toast.makeText(this, "请到系统设置 → 电池 → 电池优化中将课序设为「不优化」", Toast.LENGTH_LONG).show()
            openAppDetails()
        }
    }

    /** 打开国产 ROM 的自启动/后台管理页；找不到时回退到系统应用详情页。 */
    private fun openAutoStartSettings() {
        val candidates = listOf(
            ComponentName("com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity"),
            ComponentName("com.huawei.systemmanager", "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity"),
            ComponentName("com.huawei.systemmanager", "com.huawei.systemmanager.optimize.process.ProtectActivity"),
            ComponentName("com.hihonor.systemmanager", "com.hihonor.systemmanager.startupmgr.ui.StartupNormalAppListActivity"),
            ComponentName("com.hihonor.systemmanager", "com.hihonor.systemmanager.optimize.process.ProtectActivity"),
            ComponentName("com.coloros.safecenter", "com.coloros.safecenter.permission.startup.StartupAppListActivity"),
            ComponentName("com.oplus.safecenter", "com.oplus.safecenter.permission.startup.StartupAppListActivity"),
            ComponentName("com.oplus.battery", "com.oplus.powermanager.fuelgaue.PowerUsageModelActivity"),
            ComponentName("com.iqoo.secure", "com.iqoo.secure.ui.phoneoptimize.AddWhiteListActivity"),
            ComponentName("com.vivo.permissionmanager", "com.vivo.permissionmanager.activity.BgStartUpManagerActivity"),
            ComponentName("com.meizu.safe", "com.meizu.safe.permission.SmartBGActivity"),
            ComponentName("com.samsung.android.lool", "com.samsung.android.sm.ui.battery.BatteryActivity"),
            ComponentName("com.oneplus.security", "com.oneplus.security.chainlaunch.view.ChainLaunchAppListActivity"),
        )
        for (component in candidates) {
            try {
                val intent = Intent().apply {
                    this.component = component
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                if (intent.resolveActivity(packageManager) != null) {
                    startActivity(intent)
                    Toast.makeText(this, "请把课序设为允许自启动/允许后台活动", Toast.LENGTH_LONG).show()
                    return
                }
            } catch (_: Throwable) {
                // 尝试下一个厂商入口。
            }
        }
        Toast.makeText(this, "未找到自启动设置页，请在系统设置中允许课序自启动和后台运行", Toast.LENGTH_LONG).show()
        openAppDetails()
    }

    private fun openAppDetails() {
        try {
            startActivity(
                Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName"))
            )
        } catch (_: Throwable) {
            // 忽略：无法打开应用详情页时保持当前页。
        }
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

    private fun showLoading() {
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(Color.parseColor("#F6F4EE"))
            setPadding(dp(28), dp(28), dp(28), dp(28))
        }
        root.addView(TextView(this).apply {
            text = "课序"
            textSize = 30f
            setTypeface(typeface, android.graphics.Typeface.BOLD)
            setTextColor(Color.parseColor("#4054D6"))
            gravity = Gravity.CENTER
        })
        root.addView(TextView(this).apply {
            text = "Android 壳 · 内嵌 Node 后端"
            textSize = 13f
            setTextColor(Color.parseColor("#697386"))
            gravity = Gravity.CENTER
            setPadding(0, dp(6), 0, dp(22))
        })
        statusView = TextView(this).apply {
            text = "正在启动本地 Node 后端…"
            textSize = 14f
            setTextColor(Color.parseColor("#1D2433"))
            gravity = Gravity.CENTER
        }
        root.addView(statusView)
        retryButton = Button(this).apply {
            text = "重试"
            visibility = View.GONE
            isAllCaps = false
            setOnClickListener { retryBackend() }
        }
        root.addView(retryButton)
        setContentView(root)
    }

    private fun startBackend() {
        val intent = Intent(this, NodeService::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) startForegroundService(intent) else startService(intent)
        pollBackend()
    }

    private fun retryBackend() {
        retryButton?.visibility = View.GONE
        statusView?.text = "正在重新启动本地 Node 后端…"
        val intent = Intent(this, NodeService::class.java).setAction(NodeService.ACTION_RETRY)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) startForegroundService(intent) else startService(intent)
        pollBackend()
    }

    private fun pollBackend() {
        Thread(Runnable {
            var ready = false
            var failure: String? = null
            for (i in 0 until 180) {
                if (destroyed || webView != null) return@Runnable
                if (NodeService.state == NodeService.STATE_FAILED || NodeService.state == NodeService.STATE_EXITED) {
                    failure = NodeService.lastError ?: "Node 后端未保持运行"
                    break
                }
                var connection: HttpURLConnection? = null
                try {
                    connection = URL("$baseUrl/api/health").openConnection() as HttpURLConnection
                    connection.connectTimeout = 800
                    connection.readTimeout = 800
                    connection.requestMethod = "GET"
                    val code = connection.responseCode
                    val body = if (code in 200..299) connection.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() } else ""
                    if (code in 200..299 && body.contains("\"ok\"")) {
                        ready = true
                        break
                    }
                } catch (_: Throwable) {
                    // 后端线程仍在启动，继续轮询。
                } finally {
                    connection?.disconnect()
                }
                try { Thread.sleep(250) } catch (_: InterruptedException) { return@Runnable }
            }
            runOnUiThread {
                if (destroyed) return@runOnUiThread
                if (ready) {
                    showWeb()
                } else {
                    statusView?.text = failure ?: "本地后端启动超时，请再试一次"
                    retryButton?.visibility = View.VISIBLE
                }
            }
        }, "node-healthcheck").start()
    }

    private fun showWeb() {
        if (destroyed || webView != null) return
        val view = WebView(this)
        webView = view
        view.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            loadWithOverviewMode = true
            useWideViewPort = true
            javaScriptCanOpenWindowsAutomatically = false
            allowFileAccess = false
            allowContentAccess = true
            mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
            builtInZoomControls = false
            displayZoomControls = false
            mediaPlaybackRequiresUserGesture = false
            setSupportZoom(false)
        }
        CookieManager.getInstance().apply {
            setAcceptCookie(true)
            setAcceptThirdPartyCookies(view, true)
        }
        view.webChromeClient = WebChromeClient()
        view.webViewClient = object : WebViewClient() {
            override fun onPageStarted(view: WebView?, url: String?, favicon: android.graphics.Bitmap?) {
                super.onPageStarted(view, url, favicon)
                currentMainUrl = url.orEmpty()
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                currentMainUrl = url.orEmpty()
            }

            override fun doUpdateVisitedHistory(view: WebView?, url: String?, isReload: Boolean) {
                super.doUpdateVisitedHistory(view, url, isReload)
                currentMainUrl = url.orEmpty()
            }

            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val uri = request?.url ?: return false
                val host = uri.host.orEmpty()
                val path = uri.path.orEmpty()
                val isChaoxing = host == "chaoxing.com" || host.endsWith(".chaoxing.com")
                val isVerification = isChaoxing && Regex("antispiderShowVerify|processVerify|verifyCode|captcha|/verify\\b|/slider\\b|faceVerify", RegexOption.IGNORE_CASE).containsMatchIn(path)
                if (isVerification) {
                    // 绝不让主 WebView 直接打开验证页（它没有 Node 的 Cookie，会 404）。
                    val id = uri.fragment?.substringAfter("study_verification_id=", "")?.substringBefore('&').orEmpty()
                    val cleanUrl = uri.buildUpon().fragment(null).build().toString()
                    openVerificationFromMain(cleanUrl, id)
                    return true
                }
                val inApp = host == "127.0.0.1" || host == "localhost" || isChaoxing
                if (inApp) return false
                return openExternal(uri)
            }

            override fun onReceivedError(view: WebView?, request: WebResourceRequest?, error: android.webkit.WebResourceError?) {
                if (request?.isForMainFrame == true) {
                    val html = """
                        <html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head>
                        <body style="font-family:sans-serif;background:#f6f4ee;color:#1d2433;padding:32px;line-height:1.7">
                        <h2>前端暂时没有响应</h2>
                        <p>本地 Node 后端可能仍在启动，稍等几秒后重试。</p>
                        <p style="color:#697386;font-size:13px">${TextUtils.htmlEncode(error?.description?.toString() ?: "")}</p>
                        <button onclick="location.href='$baseUrl/'" style="padding:12px 18px;border:0;border-radius:12px;background:#4054d6;color:white;font-size:15px">重新加载</button>
                        </body></html>
                    """.trimIndent()
                    view?.loadDataWithBaseURL(baseUrl, html, "text/html", "UTF-8", null)
                }
            }
        }
        view.setDownloadListener(DownloadListener { url, _, _, _, _ -> openExternal(Uri.parse(url)) })
        view.addJavascriptInterface(NativeBridge(), "StudyNative")
        view.addJavascriptInterface(UpdateBridge(), "StudyUpdate")
        view.isFocusable = true
        view.isFocusableInTouchMode = true
        setContentView(view)
        window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
        view.requestFocus()
        currentMainUrl = "$baseUrl/"
        view.loadUrl("$baseUrl/")
        // 首次启动不阻塞首页，前端可用后异步检查一次更新（24h 节流）。
        UpdateManager.getInstance(this).scheduleStartupCheck()
    }

    /** 严格解析 scheme/host/port，避免 `http://127.0.0.1:8787@evil`、端口前缀等绕过。 */
    private fun isTrustedMainUrl(url: String?): Boolean {
        if (url.isNullOrBlank()) return false
        return try {
            val uri = Uri.parse(url)
            uri.scheme == "http" &&
                (uri.host == "127.0.0.1" || uri.host == "localhost") &&
                uri.port == NodeService.PORT
        } catch (_: Throwable) {
            false
        }
    }

    private fun isTrustedMainOrigin(): Boolean {
        return isTrustedMainUrl(currentMainUrl)
    }

    /** 前端验证弹窗调用：在应用内新 WebView 中打开学习通验证页（滑块/人脸/二次验证等）。 */
    inner class NativeBridge {
        @JavascriptInterface
        fun openVerification(url: String, id: String) {
            runOnUiThread {
                val current = webView?.url.orEmpty()
                if (!isTrustedMainUrl(current)) return@runOnUiThread
                showVerificationDialog(url, id)
            }
        }
    }

    /**
     * 仅注入主 WebView 的更新桥接接口；每个方法都校验主 WebView 当前位于 `http://127.0.0.1:8787`。
     */
    inner class UpdateBridge {
        private fun unauthorized(): String =
            JSONObject().put("ok", false).put("error", "unauthorized origin").toString()

        @JavascriptInterface
        fun getState(): String {
            if (!isTrustedMainOrigin()) return unauthorized()
            return UpdateManager.getInstance(this@MainActivity).getStateJson()
        }

        @JavascriptInterface
        fun checkNow(): String {
            if (!isTrustedMainOrigin()) return unauthorized()
            UpdateManager.getInstance(this@MainActivity).checkForUpdates(manual = true)
            return JSONObject().put("ok", true).toString()
        }

        @JavascriptInterface
        fun downloadNow(): String {
            if (!isTrustedMainOrigin()) return unauthorized()
            val started = UpdateManager.getInstance(this@MainActivity).downloadRuntimeNow()
            return JSONObject().put("ok", started).toString()
        }

        @JavascriptInterface
        fun applyNow(): String {
            if (!isTrustedMainOrigin()) return unauthorized()
            return UpdateManager.getInstance(this@MainActivity).applyStagedNow().toString()
        }

        @JavascriptInterface
        fun downloadShellUpdate(): String {
            if (!isTrustedMainOrigin()) return unauthorized()
            val started = UpdateManager.getInstance(this@MainActivity).downloadShellUpdate()
            return JSONObject().put("ok", started).toString()
        }

        @JavascriptInterface
        fun installShellUpdate(): String {
            if (!isTrustedMainOrigin()) return unauthorized()
            return UpdateManager.getInstance(this@MainActivity).installShellUpdate().toString()
        }

        @JavascriptInterface
        fun openInstallPermissionSettings(): String {
            if (!isTrustedMainOrigin()) return unauthorized()
            runOnUiThread {
                val current = webView?.url.orEmpty()
                if (!isTrustedMainUrl(current)) return@runOnUiThread
                try {
                    startActivity(ShellApkInstaller.buildUnknownSourcesSettingsIntent(this@MainActivity))
                } catch (_: Throwable) {
                    openAppDetails()
                }
            }
            return JSONObject().put("ok", true).toString()
        }

        @JavascriptInterface
        fun setPreferences(autoCheck: Boolean, wifiOnly: Boolean): String {
            if (!isTrustedMainOrigin()) return unauthorized()
            val mgr = UpdateManager.getInstance(this@MainActivity)
            mgr.autoCheckEnabled = autoCheck
            mgr.wifiOnlyDownload = wifiOnly
            return mgr.getStateJson()
        }
    }

    /** 主 WebView 拦截到验证地址时，转交给带 Cookie 的应用内验证 WebView；没有 id 时从后端取当前待验证会话。 */
    private fun openVerificationFromMain(url: String, id: String) {
        if (id.isNotBlank()) {
            runOnUiThread { showVerificationDialog(url, id) }
            return
        }
        Thread({
            val pendingId = try {
                val body = LocalApi.get("/api/verification/pending", 3000)
                JSONObject(body ?: "").optJSONObject("verification")?.optString("id", "").orEmpty()
            } catch (_: Throwable) { "" }
            runOnUiThread {
                if (pendingId.isNotBlank()) showVerificationDialog(url, pendingId)
                else Toast.makeText(this, "当前没有待处理的验证会话，请回到课序重新处理任务", Toast.LENGTH_SHORT).show()
            }
        }, "verification-pending").start()
    }

    private fun showVerificationDialog(url: String, id: String) {
        if (destroyed || isFinishing) return
        val parsed = try { Uri.parse(url) } catch (_: Throwable) { null } ?: return
        val parsedHost = parsed.host?.lowercase().orEmpty()
        if (parsed.scheme != "https" || !(parsedHost == "chaoxing.com" || parsedHost.endsWith(".chaoxing.com"))) return
        Thread({
            val cookie = try {
                val body = LocalApi.get("/api/android/cookies?host=" + Uri.encode(parsedHost), 3000)
                JSONObject(body ?: "").optString("cookie", "")
            } catch (_: Throwable) { "" }
            runOnUiThread {
                if (destroyed || isFinishing) return@runOnUiThread
                val dialogWeb = WebView(this)
                dialogWeb.settings.apply {
                    javaScriptEnabled = true
                    domStorageEnabled = true
                    loadWithOverviewMode = true
                    useWideViewPort = true
                    javaScriptCanOpenWindowsAutomatically = false
                    allowFileAccess = false
                    allowContentAccess = true
                    mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
                    mediaPlaybackRequiresUserGesture = false
                    userAgentString = DESKTOP_UA
                }
                CookieManager.getInstance().apply {
                    setAcceptCookie(true)
                    setAcceptThirdPartyCookies(dialogWeb, true)
                }
                val targetHost = try { Uri.parse(url).host.orEmpty() } catch (_: Throwable) { "" }
                Log.d("ChaoxingVerify", "open verification url=$url cookieLen=${cookie.length} host=$targetHost")
                if (cookie.isBlank()) {
                    Toast.makeText(this, "未获取到学习通 Cookie，请重新登录后再试", Toast.LENGTH_LONG).show()
                    return@runOnUiThread
                }
                val cookieTargets = listOf(
                    "https://mooc1.chaoxing.com/",
                    "https://mooc1-api.chaoxing.com/",
                    "https://mooc2-ans.chaoxing.com/",
                    "https://mooc2.chaoxing.com/",
                    if (targetHost.isNotBlank()) "https://$targetHost/" else "",
                ).filter { it.isNotBlank() }.distinct()
                for (pair in cookie.split(';')) {
                    val idx = pair.indexOf('=')
                    if (idx <= 0) continue
                    val name = pair.substring(0, idx).trim().replace(Regex("[;\r\n]"), "")
                    val value = pair.substring(idx + 1).trim().replace(Regex("[;\r\n]"), "")
                    if (name.isBlank()) continue
                    for (target in cookieTargets) {
                        try {
                            CookieManager.getInstance().setCookie(target, "$name=$value; Domain=.chaoxing.com; Path=/; Secure")
                        } catch (_: Throwable) { /* ignore single cookie */ }
                    }
                }
                CookieManager.getInstance().flush()
                val fingerprintScript = try {
                    assets.open("study-browser-fingerprint.js").bufferedReader(Charsets.UTF_8).use { it.readText() }
                } catch (_: Throwable) { "" }
                dialogWeb.webChromeClient = WebChromeClient()
                dialogWeb.webViewClient = object : WebViewClient() {
                    override fun onPageStarted(view: WebView?, url: String?, favicon: android.graphics.Bitmap?) {
                        super.onPageStarted(view, url, favicon)
                        if (fingerprintScript.isNotBlank()) view?.evaluateJavascript(fingerprintScript, null)
                    }

                    override fun onPageFinished(view: WebView?, url: String?) {
                        super.onPageFinished(view, url)
                        if (fingerprintScript.isNotBlank()) view?.evaluateJavascript(fingerprintScript, null)
                    }

                    override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                        val host = request?.url?.host.orEmpty()
                        return !(host == "chaoxing.com" || host.endsWith(".chaoxing.com"))
                    }
                }
                dialogWeb.layoutParams = ViewGroup.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    (resources.displayMetrics.heightPixels * 0.65).toInt(),
                )
                val dialog = AlertDialog.Builder(this)
                    .setTitle("学习通安全验证")
                    .setView(dialogWeb)
                    .setPositiveButton("我已完成验证", null)
                    .setNegativeButton("取消", null)
                    .create()
                dialog.setOnShowListener {
                    dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
                        Thread({
                            val ok = try {
                                val res = LocalApi.postJson("/api/verification/$id/confirm", JSONObject(), 6000)
                                JSONObject(res ?: "").optBoolean("ok", false)
                            } catch (_: Throwable) { false }
                            runOnUiThread {
                                if (destroyed || isFinishing || !dialog.isShowing) return@runOnUiThread
                                if (ok) {
                                    dialog.dismiss()
                                    webView?.reload()
                                } else {
                                    Toast.makeText(this, "验证尚未完成，请继续完成验证后再试", Toast.LENGTH_SHORT).show()
                                }
                            }
                        }, "verification-confirm").start()
                    }
                }
                dialog.setOnDismissListener {
                    if (verifyDialog === dialog) verifyDialog = null
                    try { dialogWeb.stopLoading() } catch (_: Throwable) { /* ignore */ }
                    try { dialogWeb.loadUrl("about:blank") } catch (_: Throwable) { /* ignore */ }
                    try { dialogWeb.destroy() } catch (_: Throwable) { /* ignore */ }
                }
                try { verifyDialog?.dismiss() } catch (_: Throwable) { /* ignore */ }
                verifyDialog = dialog
                dialog.show()
                dialogWeb.loadUrl(url)
            }
        }, "verification-open").start()
    }

    companion object {
        private const val DESKTOP_UA =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    }

    private fun openExternal(uri: Uri): Boolean {
        val scheme = uri.scheme?.lowercase().orEmpty()
        if (scheme != "http" && scheme != "https") return true
        return try {
            startActivity(Intent(Intent.ACTION_VIEW, uri))
            true
        } catch (_: Throwable) {
            Toast.makeText(this, "没有可打开此链接的应用", Toast.LENGTH_SHORT).show()
            true
        }
    }

    private fun showRootMenu() {
        AlertDialog.Builder(this)
            .setTitle("课序")
            .setItems(arrayOf("刷新页面", "后台保活设置", "退出应用")) { _, which ->
                when (which) {
                    0 -> webView?.reload()
                    1 -> showKeepAliveDialog()
                    2 -> {
                        stopService(Intent(this, NodeService::class.java))
                        finish()
                    }
                }
            }
            .show()
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        val view = webView
        if (view != null && view.canGoBack()) {
            view.goBack()
            return
        }
        if (view != null) showRootMenu() else finish()
    }

    override fun onDestroy() {
        destroyed = true
        try { verifyDialog?.dismiss() } catch (_: Throwable) { /* ignore */ }
        verifyDialog = null
        val view = webView
        webView = null
        if (view != null) {
            try { view.removeJavascriptInterface("StudyNative") } catch (_: Throwable) { /* ignore */ }
            try { view.removeJavascriptInterface("StudyUpdate") } catch (_: Throwable) { /* ignore */ }
            try { view.stopLoading() } catch (_: Throwable) { /* ignore */ }
            try { view.loadUrl("about:blank") } catch (_: Throwable) { /* ignore */ }
            try { (view.parent as? ViewGroup)?.removeView(view) } catch (_: Throwable) { /* ignore */ }
            try { view.destroy() } catch (_: Throwable) { /* ignore */ }
        }
        super.onDestroy()
    }
}
