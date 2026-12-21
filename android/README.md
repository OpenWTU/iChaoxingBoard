# 课序 Android 兼容壳（内嵌 Node 后端）

Android 端不是第二套业务实现，而是桌面代码的兼容壳：

- **一套后端**：`server/` 的 Node/TypeScript 后端；
- **一套前端**：`web/` 的 React + Vite 前端；
- **Android 壳**：用 nodejs-mobile 的 Node 24.22.1 LTS 完整运行时装在手机本机 `127.0.0.1:8787`，WebView 加载同一套前端；
- **桌面部署**：直接运行仓库根目录的 `./start.sh`，与 Android 共用代码与 API，各自使用本机数据；
- **一条基线**：`main`。

## 架构

| 组件 | 职责 |
| --- | --- |
| `scripts/build-android-node.mjs` | esbuild 把 `server/src/index.ts` 打包为 `assets/nodejs-project/main.js`，并复制 `web/dist` 与字体映射表 |
| `scripts/prepare-android-node-runtime.sh` | 下载 `fogtape/nodejs-mobile` v24.22.1-0 **full** 运行时（lite 不含 `node:sqlite`），提取 arm64 `libnode.so` 与头文件 |
| `NodeService.kt` | Android 14+ `specialUse` 前台服务；按 `RuntimeStore` 指针（active → previous → seed）启动运行在 `filesDir/runtime/versions/` 的 Node 后端，不再每次覆盖 assets；试运行健康检查失败自动回滚；后台轮询挂课请求并用隐藏 WebView 播放 |
| `update/` | 运行时/壳自动更新：Ed25519 验签（Tink）、HTTPS 清单与 GitHub Release 双通道、安全解压、原子切换、DB 备份回滚、PackageInstaller 壳安装、`StudyUpdate` JS 桥 |
| `NodeRunner.kt` + `cpp/native-lib.cpp` | JNI 调用 `node::Start` |
| `MainActivity.kt` | 等待 `/api/health` 就绪后加载全屏 WebView |
| `VideoBackgroundPlayer.kt` + `assets/study-video-player.js` | 后台隐藏 WebView 挂课：不挂载窗口、无悬浮窗，注入 Cookie 打开学习通章节页，触发页面播放器真实播放并回传进度/结果 |
| `LocalApi.kt` | 访问本机 `127.0.0.1:8787` 的轻量 HTTP 工具 |

### 启动状态机

`NodeService` 对外暴露状态：`stopped` / `starting` / `exited` / `failed`，以及 `lastError`。

- Node 退出码非 0 → 状态 `failed`，记录“Node 后端异常退出（退出码 N）”。
- `MainActivity` 的健康检查轮询在检测到 `failed`/`exited` 时立即结束，展示具体原因并提供“重试”。
- 重试通过 `ACTION_RETRY` 真正重启 Node 线程，不是只重发健康检查。

### 为什么用 `specialUse`

`dataSync` 类型的在前台服务在 Android 15 上有累计时长限制，长时间跑本机后端会被系统中断。因此改用 `foregroundServiceType="specialUse"` 并声明 `PROPERTY_SPECIAL_USE_FGS_SUBTYPE`，同时开启 `largeHeap` 给 Node + WebView 更多内存。

## 构建

> 运行时包与壳自动更新（2.2.1+）见 [docs/UPDATE_SYSTEM.md](../docs/UPDATE_SYSTEM.md)。

环境要求：

- JDK 17
- Android SDK Platform 34、Build-Tools 34.0.0
- Android NDK `27.3.13750724`、CMake `3.22.1`（Node 24 头文件需要 C++20）
- Gradle 8.7
- 首次构建需联网下载 Node 24 移动运行时（约 108 MB）与 npm 依赖

```bash
npm ci
npm run android:apk
```

分步：

```bash
npm run build          # 构建 React 前端
npm run android:node   # 打包 Node 后端与前端资源
npm run android:runtime# 下载 nodejs-mobile libnode.so 与头文件
cd android && ./gradlew :app:assembleRelease
```

环境变量示例：

```bash
export JAVA_HOME=/path/to/jdk17
export ANDROID_HOME=/path/to/android-sdk
export PATH="$JAVA_HOME/bin:$ANDROID_HOME/platform-tools:$PATH"
```

产物：

```text
android/app/build/outputs/apk/release/app-release.apk
```

## 运行时行为

- 首次启动请求通知权限（Android 13+），`NodeService` 以前台服务保持后端存活。
- 后台保持：应用启动时若尚未加入电池优化白名单，会弹窗引导「允许课序后台运行」（`REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` → 系统“忽略电池优化”授权），并提供「自启动设置」跳转国产 ROM 的自启动/后台管理页（小米、华为/荣耀、OPPO/一加、vivo、魅族、三星）；授权后 `MainActivity.onResume` 会提示“已允许课序后台运行”。返回键菜单里的「后台保活设置」可随时重新打开该引导。
- 挂课播放期间 `NodeService` 同时持有 `PARTIAL_WAKE_LOCK` 与 `WifiLock`（避免锁屏/后台时 Wi-Fi 休眠导致缓冲卡住）；若未加入电池优化白名单，任务日志会提示“课序尚未被允许后台运行”。
- 本地 API 固定 `http://127.0.0.1:8787`；WebView 不访问外部桌面地址。
- 学习通登录/扫码页面在 WebView 内打开；站外链接交给系统浏览器。
- 返回键：WebView 有历史时后退，否则弹出“刷新页面 / 退出应用”。「退出应用」会停止 Foreground Service 并结束本进程，避免内嵌 Node 线程残留导致下次启动双实例/端口占用。
- 后端加载失败时显示错误页与“重新连接”。
- 数据目录 `filesDir/node-data` 应用升级保留；清除应用数据会删除 `study.db`、`vault.enc` 与主密钥。

## 手机端与桌面端：一致点与注意点

- **同一套功能代码**：学习通协议、AI 作答、章节测验（随机选项映射、真实交卷、自动重做）、讨论题回复、作业逐题/单题模板、考试、同步、缓存、队列都来自同一个 `server/`，前端也是同一份 `web/dist`；Android 壳只负责启动 Node、Foreground Service 与 WebView。
- **数据各自独立**：桌面端用电脑的数据目录，APK 用 `filesDir/node-data`（含 `vault.enc` 登录态与 AI 配置、`study.db`）。装到手机后需要在手机端重新绑定学习通、在「设置 → AI 答题」重新填 DeepSeek Key 并打开自动提交（默认是只保存草稿），电脑端配置不会自动同步。
- **登录**：手机上用「扫码登录」需另一台设备扫手机屏幕；也可以直接用「账号密码」或粘贴 Cookie。
- **并发/兜底**：桌面与 Android 默认并发一致：自动化 4、视频 4（隐藏 WebView 正常上限 4，低电量 ≤15% 且未充电时降为 1）；没有桌面 Chrome/Edge，视频在直连协议不适用/失败时走应用内后台隐藏 WebView，需要允许「后台运行（忽略电池优化）」和国产 ROM 的自启动/后台权限，并建议保持充电。遇到学习通 429/503、验证码/风控时，Node 后端自动将自动化与视频并发减半并暂停新请求，冷却后逐步恢复；自动化任务遇到限流会自动重新排队重试（最多 3 次）。
- **通知**：Android 关闭 `notify-send`，站内通知、企业微信/Server酱/Qmsg/SMTP/Webhook 等通道照常可用；WebView 内浏览器系统通知不可靠。
- **无法自动化的动作两端一致**：拍照/录音类作业（如段落翻译的拍照、朗读录音）与需要面部/设备限制的考试只能人工；Android 壳未申请相机/麦克风权限，也未实现 WebView 文件选择器。

## 已验证 / 未验证

已在构建环境验证：

- Release APK 构建成功，约 37 MB，v2 签名有效。
- 清单包含 `FOREGROUND_SERVICE_SPECIAL_USE`、`foregroundServiceType="specialUse"`、`largeHeap=true`。
- APK 内含 `lib/arm64-v8a/libnode.so`、`libnative-lib.so`、`libc++_shared.so`、`assets/nodejs-project/main.js` 与前端资源。

仍需真机验证：

- 首次安装启动、Node 24 运行时实际起服务、`node:sqlite` 读写。
- WebView 渲染、学习通扫码登录、自动化完整链路。
- 后台被杀/系统回收后的自动恢复。

## 已知限制

- 社区维护的 `fogtape/nodejs-mobile` Node 24 LTS 完整运行时属预发布构建，需真机确认完整兼容性。
- `libnode.so` 体积大，APK 约 37 MB；后续可评估剥离调试信息或按 ABI 拆分。
- 仅打包 `arm64-v8a`；32 位设备需自行补 `armeabi-v7a` 的 `libnode.so` 并在 `build.gradle.kts` 放开 ABI。
- 桌面 `notify-send` 在手机上关闭（`DESKTOP_NOTIFY=0`），改用页面通知与 IM/Webhook/邮件通道。
- 视频挂课在 Android 上使用**后台隐藏 WebView**真实播放：后端 `processVideo` 检测到 `STUDY_ANDROID_SHELL=1` 后创建播放请求，常驻的 `NodeService` 在后台轮询 `/api/android/video/pending`；发现请求后直接用服务内的隐藏 WebView（`VideoBackgroundPlayer`，不挂载窗口、不需要 `SYSTEM_ALERT_WINDOW`）加载章节页，注入 Cookie 后由页面自带播放器原生上报进度。为应对后台限制做了三层兜底：重写 WebView 可见性判断、页面内伪造 `document.hidden/visibilityState` 并拦截 `visibilitychange`、原生侧每 1.2 秒通过 `evaluateJavascript` 驱动页面 tick 恢复播放并上报进度；播放期间持有 `PARTIAL_WAKE_LOCK`。默认 1 倍速真实播放，可在通知栏查看进度或点“停止挂课”。
- 播放停滞自动恢复：`currentTime` 超过 30 秒无进展时区分「被暂停 / 缓冲卡住 / 播放无响应」，每 10 秒自动 `play()`、轻微回退 `currentTime` 触发重新缓冲/解码恢复，并在任务日志里记录“正在自动尝试恢复”；持续 3 分钟仍无进展则上报 `stalled`，原生侧自动重新加载章节页（利用学习通已保存进度续播）最多 2 次；若超过 100 秒收不到任何页面消息（JS 被冻结），原生看门狗也会重载章节页，重载次数用尽才标为可重试失败。
- **桌面 UA 必需**：学习通检测到 Android UA 时会走移动端/App 内播放逻辑，页面不再发送网页端 `/multimedia/log` 上报（实测安卓 UA 下 0 次上报、`isPassed` 永远为 false，视频播完也无法通过）；隐藏 WebView 显式设置桌面 Chrome UA（`VideoBackgroundPlayer.DESKTOP_UA`）后，页面按桌面网页播放器行为在 0s / 约 60s / 结束各上报一次，结束那次响应即 `isPassed:true`。
- 后台隐藏 WebView 仍依赖厂商系统策略：部分 ROM 在锁屏或极端省电模式下可能暂停 WebView/网络或强制限制后台媒体，**必须**在首次启动时允许“课序后台运行（忽略电池优化）”，国产 ROM 还需在自启动/后台管理里允许课序自启动与后台活动；未授权时任务日志与失败文案会给出提示。WebView 渲染进程若被系统回收，`VideoBackgroundPlayer` 会在收到 `onRenderProcessGone` 时重建隐藏 WebView 并续播。如个别机型播放仍停滞，需真机日志再针对性调整。

## 签名

本地 Release keystore 位于 `android/local-signing/release.jks` 与 `keystore.properties`，**不进入版本库**；覆盖安装升级时必须保留。

- applicationId：`cn.openwtu.ichaoxingboard`
- 最低系统：Android 10（API 29）
- 目标系统：Android 14（API 34）
- versionName `2.2.1` / versionCode `9`（2026-12-21 修复 Android `org.json` 将 pointer.json 中的 JSON null 读成字符串 "null" 导致误判 trial 回滚/误写黑名单；壳与运行时分离 + 自动更新系统：内置 seed 运行时 1.0.0、Ed25519（Tink）签名清单、静态 Pages + GitHub Releases API 双通道、Wi-Fi 自动下载/下次冷启动切换、30 秒内连续 10 秒健康检查失败自动回滚并恢复 DB 备份、冻结数据库迁移前快照；壳 APK 需用户确认的系统安装；此前合并开源生态升级 v2：Host 隔离 CookieJar 并持久化主机会话、2026 `/mooc-ans/job/*` 协议与多标签页章节探测、外部题库 TikuAdapter/言溪/自定义适配与四级答题级联、备用 AI 故障转移、字体反混淆/复合字形、GBK 视频弹题、activeSort 1–9 签到分类、Bark/Telegram 通知与新设置项；保留 2.0.4 的全量审计安全修复、WebView 83 兼容、并发 4/4 与限流自适应降档，并补强 IPv6 SSRF 拦截与 Host Cookie 导出）


## PR #2 视频桥安全与并发补充

- `/api/android/video/*` 仅在 Android 壳（`STUDY_ANDROID_SHELL=1`）且请求头 `X-Study-Bridge-Token` 等于 `NodeService` 每实例随机生成的 `STUDY_ANDROID_BRIDGE_TOKEN` 时可用；普通本机应用无法读取播放配置/Cookie。
- `StudyBridge.post(payload, nonce)` 只接受注入脚本的每实例 nonce，且仅接受 `mooc1.chaoxing.com` / `mooc2-ans.chaoxing.com` / `mooc1-api.chaoxing.com` / `mooc2.chaoxing.com` 页面；`passed` 还要求进度接近完整，章节最终仍需服务端回查。
- `NodeService` 最多同时管理 2 个隐藏 WebView 播放槽位；播放请求有 2 小时超时（`STUDY_VIDEO_MAX_WAIT_MS`），automation 取消会联动停止对应 Android 请求。
- 默认 `auto` 模式优先走 Node 的 fanya 风格直接协议（`STUDY_VIDEO_MODE=auto`），仅 direct 失败时回退到 Android WebView；`STUDY_VIDEO_CONCURRENCY` 控制 direct 并发。

- 账号退出/登录失效/用户名变化时，NodeService 会取消当前隐藏播放并清理 WebView `CookieManager`。账号状态轮询采用连续 3 次未绑定确认，避免瞬时校验失败误清 Cookie。
- 隐藏 WebView 成功加载学习通页面后会把有效会话 Cookie 回传 Node 保险库；Android 壳在视频播放期间跳过自动同步，避免 Node 侧旧 Cookie 校验失败误标登录失效导致播放中断/弹回登录页。

- 视频中途弹题：注入脚本识别 `.ans-videoquiz`/`#videoquiz-submit`/`#videoquiz-continue`，原生通过 `/api/android/video/requests/:id/quiz` 请求 Node AI 答案后回填；无答案时以 `manual` 结果转人工，不盲选。反爬/验证码/滑块/人脸核验不再转人工，而是回传验证地址给 Node，走统一验证弹窗并自动续跑。
- 发现阶段原生驱动：挂课脚本的 `window.__studyVideoTick` 在注入时即挂载，原生每 1.2 秒调用一次，负责找 iframe / 等 video / 切分页（`notfound`）/ 开始播放；不再依赖后台会被冻结的 `setTimeout`，解决了章节页“教材(0 个 iframe)”卡住不切到 `num=1` 视频页的问题。
- 验证页识别：隐藏 WebView 的页面 URL 命中 `antispiderShowVerify`/`processVerify`/`verifyCode`/`captcha` 时，原生侧直接回传验证结果；页面内的验证提示由注入脚本以 `verification` 事件上报。加载失败/HTTP 错误/播放器未启动会在任务日志里记录诊断信息。
- 后台保护：捕获真实可见性并在真实后台且无弹题时拦截 `pause()`；低电量（<=15% 且非充电）时隐藏 WebView 并发自动降为 1（正常上限 4，与后端视频并发默认一致）。
- 环境伪装：隐藏播放 WebView 与安全验证 WebView 使用桌面 Chrome UA，并注入 `study-browser-fingerprint.js`，统一 navigator/screen/WebGL/时区等页面指纹；验证页由应用内新 WebView 打开并注入当前 Cookie。
- 验证页跳转保护：主 WebView 拦截所有 Chaoxing 验证地址，不让它直接打开验证页（主 WebView 没有 Node Cookie，会 404），而是转交带 Cookie 的原生验证 WebView；前端 `window.open` 也会带上 `study_verification_id` 供原生侧识别。
- 输入法：主 WebView 设置为可聚焦并 `requestFocus()`，Activity 使用 `windowSoftInputMode="adjustResize"`；验证码输入框不使用 `autoFocus`，点击输入框会正常弹出软键盘。
