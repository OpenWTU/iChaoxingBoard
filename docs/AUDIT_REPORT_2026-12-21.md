# OpenWTU/iChaoxingBoard 全量逐文件代码审计与修复报告

- **仓库地址**：`https://github.com/OpenWTU/iChaoxingBoard`
- **基准提交**：`637a619`
- **审计范围**：全仓库逐文件审查，覆盖 `server/src/`、`web/`、`android/`、`scripts/`、`start.sh` 及配置文件
- **修改统计**：共修复优化 **52 个文件**（服务端 25 个、Web 前端 15 个、Android 壳与原生层 9 个、构建脚本 3 个）

---

## 一、验证结果总览

| 验证项 | 命令 / 方式 | 结果 |
| --- | --- | --- |
| 服务端 TypeScript 类型检查 | `npm run typecheck -w server` (`tsc --noEmit`) | **通过（0 错误）** |
| Web 前端 TypeScript 类型检查 | `npm run typecheck -w web` (`tsc --noEmit`) | **通过（0 错误）** |
| Web 前端生产构建 | `npm run build` (`vite build`) | **通过（2.36s，415.56 kB）** |
| 服务端单元测试 | `npm test` (`tsx --test src/tests/*.test.ts`) | **92 / 92 全部通过** |
| Android 注入脚本与构建脚本语法检查 | `node --check` & `bash -n` | **全部通过** |
| Android Gradle / NDK 编译 | 当前 Linux 沙箱未预装 Android SDK/NDK | **静态审查通过，未执行 APK 实编** |

---

## 二、服务端修复明细（`server/src/`，25 个文件）

### P0 安全与数据一致性修复
1. **`server/src/chaoxing/images.ts`（SSRF 防护）**：在 `normalizeImageUrl` 中拦截指向回环地址（`127.0.0.0/8`、`::1`、`localhost`）、私有内网段（`10/8`、`172.16/12`、`192.168/16`、`fc00::/7`）及链路本地地址（`169.254/16`、`fe80::/10`）的图片请求，防止题目 HTML 诱导服务端探测本机或内网服务。
2. **`server/src/chaoxing/client.ts`（Cookie 泄漏、重定向语义与内存保护）**：
   - 修复 `CookieJar` 未处理 `Max-Age<=0`、过期 `Expires` 或空值删除语义的问题。
   - 新增 `isTrustedCookieHost` 校验，仅向学习通可信域名附加 Cookie 及转发重定向，防止跨域重定向导致会话 Cookie 泄漏。
   - 严格遵循 HTTP `301`/`302`/`303` 重定向将 `POST` 改写为 `GET` 并剥离请求体；在错误与重定向分支主动 `body.cancel()` 释放底层连接。
   - 移除重复的 `/knowledge/cards` TTL 规则，修正只读 GET 缓存为 LRU 访问提升策略，`fetchCourses` 重试时显式传入 `{ cache: 'bypass' }`。
   - `fetchBinary` 改为流式读取并施加 8 MB 字节上限，避免超大响应导致 OOM。
3. **`server/src/services/verification.ts`（验证提交域校验与错误透传）**：校验验证码提交地址属于学习通可信域（`isAllowedVerifyActionUrl`），动态设置 `Origin`，并将底层提交失败原因（`submitError`）透传给前端而不是静默吞掉。
4. **`server/src/services/session.ts`（跨账号串号防护）**：在 `importCookie` 与扫码登录 `pollQrLogin` 成功后执行 `vault.delete('chaoxingAccount')`，防止新账号 Cookie 失效后自动使用旧账号密码重新登录导致串号。
5. **`server/src/vault.ts`（加密保险库损坏保护）**：`.master.key` 或 `vault.enc` 损坏/无法解密时先重命名/复制备份为 `.corrupt-<timestamp>` 再初始化，避免静默覆写导致凭据彻底丢失。
6. **`server/src/api/routes/dashboard.ts`（北京时间课表错位 Bug）**：将 `now.getUTCDay()` 修复为 `weekdayOfDateKey(today)`，彻底解决北京时间 00:00–08:00 期间首页“今日课程”错误显示昨天课表的问题。
7. **`server/src/services/directVideo.ts`（403 重试协议参数丢失）**：403 重试调用 `report(seconds, isdrag)` 时透传原始 `isdrag` 参数，避免中途续报（`isdrag=0`）重试时被重置为起点标记（`isdrag=3`）引发持续 403。
8. **`server/src/services/sync.ts`（手动完成状态与课表误清空防护）**：
   - 修复 `upsertTask` 中 `active = completed ? 0 : 1`，确保用户手动标记完成的任务不会在下次同步后重新回到活跃列表。
   - 当 `fetchTimetable()` 返回空列表时不再执行 `DELETE FROM timetable`，避免学习通接口临时抖动清空本地课表；同时清理死循环代码。

### P1 健壮性、并发与资源管理优化
9. **`server/src/time.ts`**：修复 `floorToMinutes` 误用 `Math.ceil` 的逻辑错误；将 `isoForLocal` 改为基于当日零点时间戳累加，正确支持跨日或超过 1440 分钟的偏移。
10. **`server/src/api/routes/{tasks,blocks,calendar,automation}.ts`**：
    - `PATCH /tasks/:id` 先完成 `deadline` 与 `title` 校验再执行数据库更新，避免校验失败却已将 `time_blocks` 标记完成。
    - `GET/PATCH /blocks` 严格校验 `from`/`to` 日期合法性与 `status` 枚举（`planned`/`done`/`cancelled`）。
    - `GET /calendar` 校验 `month` 月份必须在 `01–12` 之间。
    - `POST /automation/jobs/:id/cancel` 支持取消 `waiting_verification` 状态任务，并联动取消对应的 `verification_sessions`。
11. **`server/src/db.ts`**：引入容量上限为 256 的预编译语句缓存（`prepareCached`），并为 `getSetting`/`setSetting` 统一补齐 `withBusyRetry` 锁竞争重试。
12. **`server/src/services/automation.ts`**：`appendLog` 改为 SQL 原子拼接，消除并发写入日志时的读-改-写丢失更新竞态。
13. **`server/src/services/chapterResume.ts`**：`attempts` 计数改为 SQL 原子递增 `chapter_points.attempts + 1`。
14. **`server/src/services/videoScheduler.ts`**：信号量 `release()` 改为单等待者 FIFO 唤醒，避免惊群效应。
15. **`server/src/services/androidVideo.ts`**：在 `await state.onVideoQuiz` 返回后重新检查 `requests.has(id)`，防止已取消/超时的视频请求继续回填。
16. **`server/src/services/ai/ask.ts`**：捕获响应 `res.json()` 解析异常（`SyntaxError`）并包装为 `ManualRequired`，防止非 JSON 报错页导致任务崩溃。
17. **`server/src/services/notifier.ts`**：在 `finally` 中调用 `transport.close()` 释放 SMTP 连接池。
18. **`server/src/bootstrap.ts` & `server/src/services/reminders.ts`**：为 `shutdown()` 增加幂等保护，并对启动延迟定时器执行清理与 `unref()`，确保进程优雅退出。
19. **`server/src/services/exam.ts`**：校检验卷入口 URL 与 `jumpUrl` 必须为学习通 `https:` 域名。
20. **`server/src/services/browserVerification.ts` & `server/src/services/browserVideo.ts`**：去重并发验证浏览器启动、校验调试端口数值、为 CDP 请求与拉取增加超时控制，并在浏览器退出时清理临时 `userDataDir`。

---

## 三、Web 前端修复明细（`web/`，15 个文件）

### P0 交互缺陷与安全修复
1. **`web/src/pages/SettingsPage.tsx`（后台轮询清空未保存表单）**：移除表单加载 `useEffect` 对 `refreshKey` 的依赖，修复每 4 秒同步状态轮询覆盖用户正在输入的 AI/通知/排程设置的问题；同时对 `temperature`（0–2）、`requestTimeoutMs`（5000–600000）、`email.port`（1–65535）进行提交前范围裁剪，并克隆 `URLSearchParams`。
2. **`web/src/components/TaskRow.tsx`（绕过统一 API 层与静默吞错）**：移除两处裸 `fetch('/api/automation/enqueue')`，改用 `api.ts` 的 `post('/automation/enqueue', ...)`，确保 HTTP 错误状态被正确捕获并展示真实错误信息。
3. **`web/src/utils.ts` + 6 处外链/弹窗调用点（URL 协议白名单防护）**：新增 `safeHttpUrl(raw)` 仅放行 `http:`/`https:` 协议，应用于 `TaskRow.tsx`、`TaskDrawer.tsx`、`TodayPage.tsx`（2 处）、`AutomationPage.tsx` 及 `VerificationModal.tsx`，阻断 `javascript:` / `data:` 协议注入。
4. **`web/src/pages/CalendarPage.tsx`（月历单元格隐藏计数错算）**：修复最多仅渲染 2 个标签却按 `> 3` 计算隐藏数量导致第 3 项静默消失的问题；新增时间块创建时校验起止时间格式与 `end > start`。
5. **`web/src/components/Layout.tsx`（未捕获异步异常）**：为 `markAllRead` 与 `enableBrowserNotifications` 补齐 `try/catch` 及失败提示，移除未使用的导入与变量。

### P1 兼容性、并发与体验优化
6. **`web/src/utils.ts`（Chromium 83 / Android 11 时间兼容）**：`localTime` 改用 `en-GB` + `hourCycle: 'h23'` 并兜底无效日期，避免老版本 WebView 在午夜输出 `24:xx`；`countdownLabel` 增加 `Number.isFinite` 校验防止 `NaN`。
7. **`web/src/App.tsx`**：`syncNow` 改用 `syncingRef` 与 `mountedRef` 防止并发重复触发和卸载后状态更新；账号与同步轮询增加 `document.visibilityState === 'hidden'` 与 `inFlight` 节流；`localStorage` 读写包裹 `try/catch`；对 `AUTH_REQUIRED_EVENT` 弹窗做 5 秒去重。
8. **`web/src/pages/TasksPage.tsx`**：当 URL 缺少 `?kind` 时正确重置回 `'all'`；当 `status === 'active'` 时复用单次请求避免重复拉取 2000 条任务；克隆 `URLSearchParams` 后再修改。
9. **`web/src/pages/CoursesPage.tsx`**：将 `busyId` 升级为 `Set<string>` 支持多门课程并发切换自动排程开关；移除未使用的 `percent` 导入。
10. **`web/src/components/TaskDrawer.tsx`、`NewTaskModal.tsx`、`VerificationModal.tsx`、`AutomationPage.tsx`**：补齐请求序号竞态防护、`inFlight` + 页面可见性轮询节流、`Escape` 键关闭与 `role="dialog"` 语义；`AutomationPage` 同步放开 `waiting_verification` 状态的取消按钮。
11. **`web/index.html` & `web/src/styles.css`**：补齐 `viewport-fit=cover`、`overflow-x: hidden` 回退、小屏 `.qr-frame` 的 `@supports not (aspect-ratio: 1 / 1)` 高度回退及 `100vh` → `100dvh` 渐进回退。

---

## 四、Android 壳与构建脚本修复明细（`android/` & `scripts/`，12 个文件）

### P0 原生崩溃与安全边界修复
1. **`android/app/src/main/cpp/native-lib.cpp`（JNI 内存安全与 POSIX `argv` 规范）**：
   - `argv` 改为 `calloc(argc + 1, sizeof(char *))` 并显式置 `argv[argc] = nullptr`，符合 POSIX / libuv 规范。
   - 检查 `arguments != nullptr` 与 `jarg != nullptr`，在循环中调用 `env->DeleteLocalRef(jarg)` 防止局部引用表溢出，使用 `size_t` 计算缓冲区字节数。
   - 使用 `std::atomic_bool` 防止 `start_log_redirect()` 重复执行，并在 `dup2` 后立即关闭 `pipe_*[1]` 写端消除 FD 泄漏。
2. **`android/app/src/main/java/cn/openwtu/ichaoxingboard/MainActivity.kt`（XSS、JS 桥权限与生命周期安全）**：
   - 对 `onReceivedError` 页面的 `error?.description` 使用 `TextUtils.htmlEncode(...)` 转义。
   - `NativeBridge.openVerification` 校验调用来源必须为本机 `http://127.0.0.1:${NodeService.PORT}`；`showVerificationDialog` 校验目标 URL 必须为 `https://` 且域名为 `chaoxing.com` 或 `*.chaoxing.com`。
   - 清洗注入 Cookie 的 `;`/`\r`/`\n`；收紧验证页路径正则避免误拦普通路径；`openExternal` 限制仅放行 `http`/`https`。
   - `@Volatile destroyed` 保护生命周期；跟踪 `verifyDialog` 并在 `onDestroy()` 中关闭弹窗与规范销毁 WebView（`removeJavascriptInterface` → `stopLoading` → `about:blank` → 移出父容器 → `destroy`）。
3. **`android/app/proguard-rules.pro`**：新增 `-keepattributes JavascriptInterface` 及 `@android.webkit.JavascriptInterface` 方法保留规则，防止开启混淆后 `StudyNative` / `StudyBridge` 失效。
4. **`android/app/src/main/res/xml/network_security_config.xml` & `AndroidManifest.xml`**：全局默认禁用明文 HTTP（`cleartextTrafficPermitted="false"`），仅对本机 `127.0.0.1` 与 `localhost` 放行明文通信。

### P1 后台播放稳定性与构建脚本优化
5. **`android/app/src/main/java/cn/openwtu/ichaoxingboard/NodeService.kt`**：为 `startForeground()` 补齐异常捕获（兼容 Android 12+ `ForegroundServiceStartNotAllowedException`）；引入 `@Volatile destroyed` 阻断销毁后的延迟任务；`cancelActiveVideo()` 同步清理待启动队列中的 `activeVideoIds`。
6. **`android/app/src/main/java/cn/openwtu/ichaoxingboard/VideoBackgroundPlayer.kt`**：
   - 核心状态字段标记 `@Volatile`，新增 `runNetwork` 捕获 `RejectedExecutionException`。
   - 将最长 130 秒的 `/quiz` AI 请求迁至独立守护线程，避免阻塞单线程 `network` 队列中的进度与结果上报。
   - 为 `onRenderProcessGone` 增加最大 3 次重建上限防止死循环；`attemptReload()` 重置 `handlingQuiz = false`；清洗 Cookie 特殊字符。
7. **`android/app/src/main/assets/study-video-player.js`**：
   - `pageDocs` 增加 `seen` 去重防止循环引用；通过 `querySelector('#chapterVideoFaceQrMaskDiv')` 检测人脸遮罩；严格校验 `__studyApplyQuizAnswer` 仅接受 `TRUE`/`FALSE` 或纯选项字母避免误点；放开 0 秒起播停滞恢复；去重 XHR `load` 监听；移除不可达死代码 `scanFrame`/`onFrameFound`/`waitForVideo`。
8. **`android/app/build.gradle.kts`**：仅当 4 项签名属性全部存在时绑定 `release` 签名配置，无签名配置时也可正常构建未签名 Release 包。
9. **`scripts/prepare-android-node-runtime.sh`、`build-android-shell.sh`、`build-android-node.mjs`**：运行时压缩包改为原子下载（`.tmp` → `mv`）并兼容 `ANDROID_NDK_HOME`/`ANDROID_SDK_ROOT`；优先使用 `./gradlew`；Android Node 打包脚本改为从 `import.meta.url` 动态推导 `__dirname`/`__filename`。

---

## 合并验证补充（2026-12-21，本仓库）

- 已合并报告中 52 个源码文件；压缩包内的 `data/.master.key` 与 `data/study.db` 属于本机凭据/测试数据，**未合并入库**。
- 额外加固：图片 SSRF 校验改为先去掉 `URL.hostname` 的 IPv6 方括号，并拦截 IPv4-mapped（`::ffff:127.0.0.1`/`::ffff:7f00:1`）、NAT64（`64:ff9b::7f00:1`）、6to4（`2002:7f00:1::`）里夹带的私网地址；主请求只接收可信学习通域名的 `Set-Cookie`，避免跨域重定向污染 Cookie 罐。
- 实际验证：`npm run check` 通过（服务端/前端类型检查、**95/95** 单元测试、Web 构建）；Android 端 `gradle :app:assembleRelease --no-daemon` 实编通过（含 native-lib C++ 与 Kotlin 修改），APK 2.0.4 / versionCode 6 采用 v2 签名；打包后的 `main.js` 在 Android 环境变量下冒烟启动正常（健康检查、静态页、桥接口 token 鉴权、未绑定账号状态均正常）。
