package cn.openwtu.ichaoxingboard

import android.annotation.SuppressLint
import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.view.View
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.webkit.WebResourceResponse
import org.json.JSONArray
import org.json.JSONObject
import java.net.URLEncoder
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException

/**
 * 后台无窗口挂课播放器：由常驻的 [NodeService] 驱动。
 *
 * 不使用悬浮窗、不需要任何弹窗权限：直接在服务内创建一个不挂载到窗口的隐藏 WebView，
 * 注入已绑定账号的 Cookie 打开学习通章节页，让页面自带播放器真实播放并原生上报进度。
 * 由于隐藏 WebView 在后台会被系统当作不可见页面（visibilityState=hidden、JS 定时器节流、
 * 甚至可能被暂停播放），这里做三层兜底：
 * 1. 页面加载时注入脚本伪造 `document.hidden/visibilityState` 为可见并拦截 visibilitychange；
 * 2. 重写 WebView 的可见性判断，让它始终认为自己可见；
 * 3. 原生侧每 1.2 秒通过 evaluateJavascript 主动驱动页面的 tick：检查并恢复播放、上报进度，
 *    不依赖被后台节流的 setTimeout。
 */
class VideoBackgroundPlayer(
    private val context: Context,
    private val requestId: String,
    private val title: String,
    private val onProgress: (Int) -> Unit,
    private val onFinished: () -> Unit,
) {
    private val handler = Handler(Looper.getMainLooper())
    private val network = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "video-bg-net").apply { isDaemon = true }
    }
    private val cookieManager = CookieManager.getInstance()
    private val bridgeNonce = UUID.randomUUID().toString()
    private val scriptSource: String = try {
        context.assets.open("study-video-player.js").bufferedReader(Charsets.UTF_8).use { it.readText() }
    } catch (_: Throwable) {
        ""
    }
    private val fingerprintScript: String = try {
        context.assets.open("study-browser-fingerprint.js").bufferedReader(Charsets.UTF_8).use { it.readText() }
    } catch (_: Throwable) {
        ""
    }

    private var webView: WebView? = null

    @Volatile private var released = false
    @Volatile private var finished = false
    @Volatile private var resultPosted = false
    private var handlingQuiz = false
    private var quizAttempts = 0

    private var objectId = ""
    private var knowledgeId = ""
    private var courseId = ""
    private var classId = ""
    private var cpi = ""
    private var speed = 1.0
    private var pageIndex = 0
    private var directMode = false
    @Volatile private var playedTo = 0.0
    @Volatile private var duration = 0.0
    private var reloadAttempts = 0
    private var renderCrashCount = 0
    private var lastMessageAt = 0L

    private fun runNetwork(task: () -> Unit) {
        if (released) return
        try {
            network.execute(task)
        } catch (_: RejectedExecutionException) {
            // 释放阶段线程池已关闭，静默忽略。
        }
    }

    /**
     * 不挂载到窗口的 WebView 默认会被判断为不可见，重写可见性判断让 Chromium 继续调度媒体播放，
     * 避免页面被当成后台标签页暂停。
     */
    private class BackgroundWebView(context: Context) : WebView(context) {
        override fun getWindowVisibility(): Int = View.VISIBLE
        override fun isShown(): Boolean = true
    }

    fun start() {
        if (released || finished) return
        handler.post { startPlayback() }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun startPlayback() {
        if (finished || released) return
        if (scriptSource.isBlank()) {
            failResult("缺少挂课播放脚本")
            return
        }
        val view = BackgroundWebView(context)
        webView = view
        view.setBackgroundColor(0)
        // 学习通检测到 Android UA 时会走移动端/App 内播放逻辑，不再发网页端 /multimedia/log 上报
        // （实测安卓 UA 下上报 0 次、isPassed 永远为 false；桌面 UA 下会按 0s/60s/结束正常上报并通过）。
        // 这里伪装成桌面 Chrome，让页面走桌面网页播放器的原生上报路径。
        view.settings.userAgentString = DESKTOP_UA
        view.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            loadWithOverviewMode = true
            useWideViewPort = true
            javaScriptCanOpenWindowsAutomatically = false
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            builtInZoomControls = false
            displayZoomControls = false
            mediaPlaybackRequiresUserGesture = false
            setSupportZoom(false)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            try {
                view.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)
            } catch (_: Throwable) {
                // 个别 ROM 不支持时忽略。
            }
        }
        cookieManager.apply {
            setAcceptCookie(true)
            setAcceptThirdPartyCookies(view, true)
        }
        view.addJavascriptInterface(Bridge(), "StudyBridge")
        view.webChromeClient = WebChromeClient()
        view.webViewClient = object : WebViewClient() {
            override fun onPageStarted(v: WebView?, url: String?, favicon: android.graphics.Bitmap?) {
                super.onPageStarted(v, url, favicon)
                if (finished || released) return
                v?.evaluateJavascript(fingerprintScript + "\n" + VISIBILITY_GUARD_JS, null)
            }

            override fun onPageFinished(v: WebView?, url: String?) {
                super.onPageFinished(v, url)
                if (finished || released || url == null || !url.startsWith("http")) return
                if (VERIFY_URL_RE.containsMatchIn(url)) {
                    reportVerification(url, "学习通要求完成安全验证，请在弹窗中完成验证")
                    return
                }
                syncCookiesToNode(url)
                postLog("章节页已加载，正在定位视频任务点")
                v?.evaluateJavascript(fingerprintScript + "\n" + VISIBILITY_GUARD_JS, null)
                handler.postDelayed({ injectPlayer() }, 250)
            }

            override fun onReceivedError(v: WebView?, request: WebResourceRequest?, error: WebResourceError?) {
                super.onReceivedError(v, request, error)
                if (request?.isForMainFrame == true) {
                    postLog("章节页加载失败：${error?.description ?: "未知错误"}")
                }
            }

            override fun onReceivedHttpError(v: WebView?, request: WebResourceRequest?, errorResponse: WebResourceResponse?) {
                super.onReceivedHttpError(v, request, errorResponse)
                if (request?.isForMainFrame == true) {
                    postLog("章节页请求返回 HTTP ${errorResponse?.statusCode ?: 0}")
                }
            }

            /**
             * 后台的 WebView 渲染进程可能被系统回收（内存紧张/省电策略）。此时 WebView 已不可用，
             * 直接重建一个新的隐藏 WebView 并按当前任务参数续播，避免干等到超时。
             */
            override fun onRenderProcessGone(v: WebView?, detail: RenderProcessGoneDetail?): Boolean {
                if (finished || released) return true
                handler.post {
                    if (finished || released) return@post
                    if (webView === v) {
                        webView = null
                        handler.removeCallbacks(keepAlive)
                        try {
                            v?.destroy()
                        } catch (_: Throwable) {
                            // ignore
                        }
                        renderCrashCount++
                        if (renderCrashCount > MAX_RENDER_CRASHES) {
                            failResult("WebView 渲染进程连续崩溃 $renderCrashCount 次，已停止播放", playedTo, duration)
                            return@post
                        }
                        postLog("WebView 渲染进程被系统回收（第 $renderCrashCount 次），正在重建播放页面恢复播放")
                        startPlayback()
                    }
                }
                return true
            }
        }
        view.resumeTimers()
        try {
            view.dispatchWindowVisibilityChanged(View.VISIBLE)
        } catch (_: Throwable) {
            // ignore
        }
        handler.postDelayed(keepAlive, 1200)
        lastMessageAt = System.currentTimeMillis()
        requestConfig()
    }

    /** 原生侧保活：隐藏 WebView 的定时器会被节流，这里直接从原生驱动页面逻辑。 */
    private val keepAlive = object : Runnable {
        override fun run() {
            if (finished || released) return
            val view = webView ?: return
            try {
                view.dispatchWindowVisibilityChanged(View.VISIBLE)
                view.resumeTimers()
                view.evaluateJavascript(KEEP_ALIVE_JS, null)
            } catch (_: Throwable) {
                // ignore
            }
            // 长时间收不到任何桥接消息（页面 JS 被冻结/渲染进程挂起）时，重载章节页尝试恢复。
            val now = System.currentTimeMillis()
            if (now - lastMessageAt > SILENCE_RELOAD_MS) {
                lastMessageAt = now
                val currentUrl = try { webView?.url.orEmpty().take(110) } catch (_: Throwable) { "" }
                if (!attemptReload("超过 ${SILENCE_RELOAD_MS / 1000} 秒未收到播放进度（当前页面 $currentUrl）")) {
                    failResult("视频播放长时间无响应（已自动重载 $reloadAttempts 次仍未恢复）", playedTo, duration)
                    return
                }
            }
            handler.postDelayed(this, 1200)
        }
    }

    private fun requestConfig() {
        runNetwork {
            val body = LocalApi.get("/api/android/video/requests/$requestId", 6000)
            handler.post {
                if (finished || released) return@post
                if (body == null) {
                    failResult("未找到播放任务（请求已过期或后端未运行）")
                    return@post
                }
                try {
                    val req = JSONObject(body).optJSONObject("request")
                    if (req == null) {
                        failResult("播放任务数据异常")
                        return@post
                    }
                    applyConfig(req)
                } catch (e: Throwable) {
                    failResult("解析播放任务失败：${e.message}")
                }
            }
        }
    }

    private fun applyConfig(req: JSONObject) {
        objectId = req.optString("objectId", "")
        knowledgeId = req.optString("knowledgeId", "")
        speed = req.optDouble("speed", 1.0).let { if (it.isNaN() || it <= 0.0) 1.0 else it.coerceIn(0.5, 4.0) }
        val course = req.optJSONObject("course")
        courseId = course?.optString("sourceId", "").orEmpty()
        classId = course?.optString("classId", "").orEmpty()
        cpi = course?.optString("cpi", "").orEmpty()
        if (objectId.isEmpty() || knowledgeId.isEmpty() || courseId.isEmpty() || classId.isEmpty()) {
            failResult("播放任务缺少章节参数")
            return
        }
        val cookies = req.optJSONObject("cookies")
        if (cookies != null) {
            val names = cookies.keys()
            while (names.hasNext()) {
                val rawName = names.next()
                val name = rawName.trim().replace(Regex("[;\r\n]"), "")
                if (name.isBlank()) continue
                val value = cookies.optString(rawName, "").trim().replace(Regex("[;\r\n]"), "")
                try {
                    cookieManager.setCookie(
                        "https://mooc1.chaoxing.com/",
                        "$name=$value; Domain=.chaoxing.com; Path=/; Secure",
                    )
                } catch (_: Throwable) {
                    // 忽略单个异常 Cookie，继续注入其余 Cookie。
                }
            }
        }
        cookieManager.flush()
        pageIndex = 0
        directMode = false
        reloadAttempts = 0
        lastMessageAt = System.currentTimeMillis()
        loadCardsPage(0)
    }

    /** 把隐藏 WebView 中有效的学习通会话 Cookie 回传 Node，避免后台自动同步使用旧 Cookie 误判登录失效。 */
    private fun syncCookiesToNode(url: String) {
        try {
            val uri = Uri.parse(url)
            val host = uri.host?.lowercase().orEmpty()
            val allowed = host == "mooc1.chaoxing.com" || host == "mooc2-ans.chaoxing.com" ||
                host == "mooc1-api.chaoxing.com" || host == "mooc2.chaoxing.com"
            if (!allowed || host.startsWith("passport")) return
            val cookie = cookieManager.getCookie("https://mooc1.chaoxing.com/") ?: return
            if (!cookie.contains("_uid=") && !cookie.contains("UID=")) return
            runNetwork {
                try {
                    val body = JSONObject().apply { put("cookie", cookie) }
                    LocalApi.postJson("/api/android/video/cookies", body, 4000)
                } catch (_: Throwable) {
                    // Cookie 回传失败不影响播放，下一轮页面加载还会重试。
                }
            }
        } catch (_: Throwable) {
            // 读取 Cookie 失败时忽略。
        }
    }

    private fun cardsUrl(num: Int): String {
        fun enc(value: String): String = URLEncoder.encode(value, "UTF-8")
        return "https://mooc1.chaoxing.com/mooc-ans/knowledge/cards" +
            "?clazzid=${enc(classId)}" +
            "&courseid=${enc(courseId)}" +
            "&knowledgeid=${enc(knowledgeId)}" +
            "&ut=s&cpi=${enc(cpi)}" +
            "&v=2025-0424-1038-3&mooc2=1&num=$num"
    }

    private fun loadCardsPage(index: Int) {
        if (finished || released) return
        pageIndex = index
        webView?.loadUrl(cardsUrl(index))
    }

    private fun injectPlayer() {
        val view = webView ?: return
        if (finished || released || scriptSource.isBlank()) return
        val current = view.url.orEmpty()
        if (!current.startsWith("http")) return
        val cfg = JSONObject().apply {
            put("requestId", requestId)
            put("objectId", objectId)
            put("speed", speed)
            put("mode", if (directMode) "direct" else "frame")
        }
        val js = "(function(){var __STUDY_BRIDGE_NONCE__=" + JSONObject.quote(bridgeNonce) + ";" +
            "window.__STUDY_VIDEO_CFG__=" + cfg.toString() + ";" + scriptSource + "})();"
        view.evaluateJavascript(js, null)
        // 诊断：注入后 6 秒仍没有 hook/播放器启动时，把页面状态回报给任务日志，便于定位加载失败原因。
        handler.postDelayed({
            if (finished || released || webView !== view || resultPosted) return@postDelayed
            val probe = "(function(){try{return 'started='+(!!window.__STUDY_VIDEO_STARTED__)+';tick='+(typeof window.__studyVideoTick)+';frames='+document.querySelectorAll('iframe').length+';title='+String(document.title||'').slice(0,40)+';url='+String(location.href||'').slice(0,120);}catch(e){return 'probe-error';}})()"
            view.evaluateJavascript(probe) { raw ->
                if (finished || released || resultPosted) return@evaluateJavascript
                val text = raw.orEmpty()
                if (!text.contains("tick=function")) {
                    postLog("播放器未启动：$text".take(180))
                }
            }
        }, 6000)
    }

    private fun isAllowedBridgePage(): Boolean {
        val host = try { Uri.parse(webView?.url.orEmpty()).host?.lowercase() } catch (_: Throwable) { null } ?: return false
        return host == "mooc1.chaoxing.com" || host == "mooc2-ans.chaoxing.com" ||
            host == "mooc1-api.chaoxing.com" || host == "mooc2.chaoxing.com"
    }

    inner class Bridge {
        @JavascriptInterface
        fun post(payload: String?, nonce: String?) {
            if (payload.isNullOrEmpty() || nonce != bridgeNonce || !isAllowedBridgePage()) return
            handler.post {
                if (!finished && !released) handleMessage(payload)
            }
        }
    }

    private fun handleMessage(payload: String) {
        lastMessageAt = System.currentTimeMillis()
        val msg = try {
            JSONObject(payload)
        } catch (_: Throwable) {
            return
        }
        when (msg.optString("event")) {
            "started" -> {
                val dur = msg.optDouble("duration", 0.0)
                if (dur.isFinite() && dur > 0) duration = dur
            }
            "progress" -> {
                val pct = msg.optDouble("percent", 0.0)
                val cur = msg.optDouble("currentTime", 0.0)
                val dur = msg.optDouble("duration", 0.0)
                if (cur.isFinite() && cur > playedTo) playedTo = cur
                if (dur.isFinite() && dur > 0) duration = dur
                if (pct.isFinite()) {
                    val clamped = pct.coerceIn(0.0, 100.0)
                    onProgress(clamped.toInt())
                }
                postProgress(pct, cur, dur)
            }
            "recovering" -> {
                postLog(msg.optString("message", "视频播放停顿，正在自动尝试恢复"))
            }
            "stalled" -> {
                val cur = msg.optDouble("currentTime", playedTo).let { if (it.isFinite()) it else playedTo }
                val dur = msg.optDouble("duration", duration).let { if (it.isFinite() && it > 0) it else duration }
                if (dur > 0) duration = dur
                val message = msg.optString("message", "视频播放停滞")
                if (!attemptReload(message)) {
                    failResult("$message；已自动重载 $reloadAttempts 次仍未恢复", cur, dur)
                }
            }
            "notfound" -> {
                if (pageIndex < 3) {
                    loadCardsPage(pageIndex + 1)
                } else {
                    failResult("章节页中未找到该视频任务点（objectid=$objectId）")
                }
            }
            "direct" -> {
                val url = msg.optString("url", "")
                if (url.startsWith("http")) {
                    directMode = true
                    webView?.loadUrl(url)
                } else {
                    failResult("视频播放器地址无效")
                }
            }
            "passed" -> {
                val claimedPlayed = msg.optDouble("playedTo", playedTo).let { if (it.isFinite()) it else playedTo }
                val claimedDuration = msg.optDouble("duration", duration).let { if (it.isFinite() && it > 0) it else duration }
                // 不把远程页面的一句 "passed" 当成唯一真相：至少进度要接近完整，最终仍由章节回查确认。
                if (claimedDuration <= 0 || claimedPlayed < claimedDuration * 0.8) {
                    postLog("忽略异常的通过结果（进度 ${Math.round(claimedPlayed)}/${Math.round(claimedDuration)} 秒），继续播放")
                } else {
                    succeedResult(
                        claimedPlayed,
                        claimedDuration,
                        msg.optString("message", "后台真实播放已通过"),
                    )
                }
            }
            "quiz" -> handleVideoQuiz(msg)
            "verification" -> reportVerification(
                msg.optString("url", ""),
                msg.optString("message", "学习通要求完成安全验证"),
                msg.optString("pageUrl", ""),
            )
            "failed" -> {
                failResult(
                    msg.optString("message", "后台播放失败"),
                    msg.optDouble("playedTo", playedTo),
                    msg.optDouble("duration", duration),
                    msg.optBoolean("manual", false),
                )
            }
        }
    }


    /** 隐藏 WebView 落到验证/风控页：结果里带回验证地址，由 Node 统一创建验证弹窗并自动续跑。 */
    private fun reportVerification(url: String, message: String, pageUrl: String = "") {
        if (finished || released || resultPosted) return
        val candidate = when {
            url.startsWith("https://") -> url
            pageUrl.startsWith("https://") -> pageUrl
            webView?.url?.startsWith("https://") == true -> webView?.url.orEmpty()
            else -> "https://mooc1.chaoxing.com/antispiderShowVerify.ac?app=1"
        }
        finishWith(
            passed = false,
            message = message.ifBlank { "学习通要求完成安全验证" },
            cancelled = false,
            played = playedTo,
            dur = duration,
            manual = false,
            verification = JSONObject().apply {
                put("verifyUrl", candidate)
                put("message", message.ifBlank { "学习通要求完成安全验证" }.take(200))
            },
        )
    }

    /** 视频中途弹题：交给 Node 的 AI 回调；没有答案或验证失败就转人工，绝不盲选首项。 */
    private fun handleVideoQuiz(msg: JSONObject) {
        if (finished || released || handlingQuiz) return
        handlingQuiz = true
        quizAttempts++
        if (quizAttempts > 2) {
            handlingQuiz = false
            failResult("视频中途弹题重试 2 次仍未通过，需要人工处理", playedTo, duration, true)
            return
        }
        val options = msg.optJSONArray("options") ?: JSONArray()
        val optList = (0 until options.length()).map { options.optString(it, "") }.filter { it.isNotBlank() }.take(12)
        if (optList.isEmpty()) {
            handlingQuiz = false
            failResult("视频中途弹题未读取到选项，需要人工处理", playedTo, duration, true)
            return
        }
        val body = JSONObject().apply {
            put("stem", msg.optString("stem", "").take(1000))
            put("multiple", msg.optBoolean("multiple", false))
            put("options", JSONArray(optList))
        }
        postLog("视频中途弹题出现（${optList.size} 个选项），正在请求 AI 辅助作答")
        // 弹题请求最长 130s，单独起守护线程，避免阻塞 network 单线程队列里的进度与结果上报。
        Thread({
            val answer = try {
                val raw = LocalApi.postJson("/api/android/video/requests/$requestId/quiz", body, 130000)
                JSONObject(raw ?: "").optString("answer", "").takeIf { it.isNotBlank() }
            } catch (_: Throwable) { null }
            handler.post {
                if (finished || released) return@post
                if (answer.isNullOrBlank()) {
                    handlingQuiz = false
                    failResult("视频中途弹题未能自动作答，需要人工处理", playedTo, duration, true)
                    return@post
                }
                val js = "(function(){if(window.__studyApplyQuizAnswer){return window.__studyApplyQuizAnswer(" +
                    JSONObject.quote(answer) + ");}return false;})()"
                webView?.evaluateJavascript(js, null)
                postLog("视频弹题已回填（答案 $answer），等待页面验证")
                handler.postDelayed({ handlingQuiz = false }, 3500)
            }
        }, "video-bg-quiz").apply { isDaemon = true }.start()
    }

    /**
     * 播放停滞或长时间无响应时重新加载章节页：学习通会按服务端已保存的进度续播，
     * 页面加载完成后 onPageFinished 会自动重新注入播放脚本。最多重载 [MAX_RELOAD_ATTEMPTS] 次。
     */
    private fun attemptReload(reason: String): Boolean {
        if (finished || released) return false
        if (reloadAttempts >= MAX_RELOAD_ATTEMPTS) return false
        reloadAttempts++
        postLog("$reason，第 $reloadAttempts 次自动重新加载章节页恢复播放")
        handlingQuiz = false
        directMode = false
        pageIndex = 0
        lastMessageAt = System.currentTimeMillis()
        loadCardsPage(0)
        return true
    }

    private fun postLog(line: String) {
        val text = line.trim()
        if (text.isEmpty() || released) return
        runNetwork {
            try {
                val body = JSONObject().apply { put("log", text.take(180)) }
                LocalApi.postJson("/api/android/video/requests/$requestId/progress", body)
            } catch (_: Throwable) {
                // 日志回报失败不影响播放流程。
            }
        }
    }

    private fun postProgress(pct: Double, cur: Double, dur: Double) {
        if (resultPosted || released) return
        runNetwork {
            try {
                val body = JSONObject().apply {
                    put("percent", if (pct.isFinite()) pct else 0.0)
                    put("currentTime", if (cur.isFinite()) cur else 0.0)
                    put("duration", if (dur.isFinite()) dur else 0.0)
                }
                LocalApi.postJson("/api/android/video/requests/$requestId/progress", body)
            } catch (_: Throwable) {
                // 本机网络异常时忽略，下一轮进度继续上报。
            }
        }
    }

    private fun succeedResult(played: Double, dur: Double, message: String) {
        val finalPlayed = if (played.isFinite()) played else playedTo
        val finalDur = if (dur.isFinite() && dur > 0) dur else duration
        playedTo = finalPlayed
        duration = finalDur
        finishWith(true, message, false, finalPlayed, finalDur, false)
    }

    private fun failResult(message: String, played: Double = playedTo, dur: Double = duration, manual: Boolean = false) {
        val finalPlayed = if (played.isFinite()) played else playedTo
        val finalDur = if (dur.isFinite()) dur else duration
        finishWith(false, message, false, finalPlayed, finalDur, manual)
    }

    /** 用户主动停止（通知栏停止按钮）。 */
    fun cancel(message: String = "用户已停止后台挂课") {
        if (resultPosted || finished || released) return
        handler.post {
            if (resultPosted || released) return@post
            finishWith(false, message, true, playedTo, duration, false)
        }
    }

    private fun finishWith(
        passed: Boolean,
        message: String,
        cancelled: Boolean,
        played: Double,
        dur: Double,
        manual: Boolean = false,
        verification: JSONObject? = null,
    ) {
        if (resultPosted) return
        resultPosted = true
        finished = true
        handler.removeCallbacks(keepAlive)
        val body = JSONObject().apply {
            put("passed", passed)
            if (cancelled) put("cancelled", true)
            if (manual) put("manual", true)
            if (verification != null) put("verification", verification)
            put("message", message)
            put("playedTo", Math.round(played))
            put("duration", Math.round(dur))
        }
        runNetwork {
            try {
                LocalApi.postJson("/api/android/video/requests/$requestId/result", body, 4000)
            } catch (_: Throwable) {
                // 后端不可达时仍继续收尾。
            }
            handler.post { onFinished() }
        }
    }

    /** 释放 WebView；若结果未回传则回报取消，避免后端一直等待。 */
    fun release() {
        if (released) return
        released = true
        handler.removeCallbacks(keepAlive)
        if (!resultPosted && requestId.isNotEmpty()) {
            resultPosted = true
            finished = true
            val body = JSONObject().apply {
                put("passed", false)
                put("cancelled", true)
                put("message", "后台挂课已中止（应用关闭或服务停止）")
                put("playedTo", Math.round(playedTo))
                put("duration", Math.round(duration))
            }
            Thread({
                try {
                    LocalApi.postJson("/api/android/video/requests/$requestId/result", body, 3000)
                } catch (_: Throwable) {
                    // 忽略关闭时的回报失败。
                }
            }, "video-bg-abort").start()
        }
        finished = true
        handler.removeCallbacksAndMessages(null)
        try {
            network.shutdownNow()
        } catch (_: Throwable) {
            // ignore
        }
        val view = webView
        webView = null
        if (view != null) {
            try {
                view.removeJavascriptInterface("StudyBridge")
            } catch (_: Throwable) {
                // ignore
            }
            try {
                view.stopLoading()
            } catch (_: Throwable) {
                // ignore
            }
            try {
                view.loadUrl("about:blank")
            } catch (_: Throwable) {
                // ignore
            }
            try {
                view.destroy()
            } catch (_: Throwable) {
                // ignore
            }
        }
        try {
            cookieManager.flush()
        } catch (_: Throwable) {
            // ignore
        }
    }

    companion object {
        private const val MAX_RELOAD_ATTEMPTS = 2
        private const val MAX_RENDER_CRASHES = 3
        private const val SILENCE_RELOAD_MS = 100_000L
        private val VERIFY_URL_RE = Regex(
            "antispiderShowVerify|processVerify|verifyCode|captcha|/verify\\b",
            RegexOption.IGNORE_CASE,
        )

        /** 桌面 Chrome UA：避免学习通按 Android UA 走移动端不发送网页上报的播放逻辑。 */
        private const val DESKTOP_UA =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

        /** 在页面最早期把可见性伪造成可见，并屏蔽 visibilitychange 事件，防止播放器以为切到了后台。 */
        private const val VISIBILITY_GUARD_JS =
            "(function(){try{" +
                "function patch(doc,win){try{if(!doc||doc.__studyVisiblePatched)return;doc.__studyVisiblePatched=true;" +
                "function def(prop,val){try{Object.defineProperty(doc,prop,{get:function(){return val;},configurable:true});}catch(e){}}" +
                "def('hidden',false);def('visibilityState','visible');def('webkitHidden',false);def('webkitVisibilityState','visible');" +
                "try{doc.hasFocus=function(){return true;};}catch(e){}" +
                "try{var ET=win&&win.EventTarget;var proto=ET&&ET.prototype;if(proto&&proto.addEventListener){" +
                "if(!proto.__studyAddWrapped){var orig=proto.addEventListener;proto.addEventListener=function(type){" +
                "if(type==='visibilitychange'||type==='webkitvisibilitychange')return;return orig.apply(this,arguments);};proto.__studyAddWrapped=true;}" +
                "}}catch(e){}" +
                "}catch(e){}}" +
                "window.__studyPatchVisibility=patch;" +
                "patch(document,window);" +
                "}catch(e){}})();"

        /** 原生侧每 1.2 秒驱动一次页面 tick，绕开隐藏页面的定时器节流。 */
        private const val KEEP_ALIVE_JS =
            "(function(){try{if(typeof window.__studyVideoTick==='function')window.__studyVideoTick();}catch(e){}})();"
    }
}
