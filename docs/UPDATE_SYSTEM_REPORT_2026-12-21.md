# 课序（iChaoxingBoard）Android 壳与业务运行时分离 + 自动更新系统（方案 A）交付报告

## 1. 基线与版本规则

- **源码基线**：`OpenWTU/iChaoxingBoard` `main` 提交 `0b03582`（原课序 `2.1.0 / versionCode 7`，原有 105 项后端单测全部通过）。
- **本次版本升级**：
  - **Android 壳（Shell）**：`versionName = "2.2.0"`、`versionCode = 8`（`android/app/build.gradle.kts`）。
  - **内置 Seed 业务运行时（Runtime）**：`version = "1.0.0"`、`versionCode = 1000000`、`build = "seed"`、`apiLevel = 1`。
- **后续版本规则**：
  - **运行时版本**：严格三段式稳定 SemVer `major.minor.patch`（禁止 prerelease 后缀），`runtimeVersionCode = major * 1_000_000 + minor * 1_000 + patch`（`minor < 1000`、`patch < 1000`）。仅允许递增，禁止降级。
  - **壳版本**：仅在 Kotlin、JNI、`libnode`、权限或 `apiLevel` 变更时递增 `versionName` 与 `versionCode`。
  - **兼容性门禁**：运行时 manifest 中的 `minShellVersionCode` 大于当前壳 `versionCode` 时拒绝安装并提示先升级壳；`apiLevel` 与壳 `UpdateConfig.SUPPORTED_API_LEVEL`（当前为 `1`）不一致时跳过。

## 2. 核心架构与改动清单

### 2.1 Android 壳与运行时管理（`android/app/src/main/java/cn/openwtu/ichaoxingboard/`）

| 文件 | 职责说明 |
| --- | --- |
| `update/UpdateConfig.kt` | 集中管理静态 manifest URL、GitHub Releases API 兜底地址、体积上限（manifest 256KB / zip 100MB / APK 180MB）、HTTPS 强制校验与 `keyId:base64PubKey` 多公钥轮换解析。 |
| `update/SignatureVerifier.kt` | 使用 **`com.google.crypto.tink:tink-android:1.15.0`** 中的 **`com.google.crypto.tink.subtle.Ed25519Verify`** 对 manifest 原始 UTF-8 字节做 detached 签名校验；提供文件/字节 SHA-256 计算。 |
| `update/RuntimeManifest.kt` | 强校验 `runtime-manifest.json` 与 `app-manifest.json`（仅接受 `channel == "stable"`、HTTPS、合法 SemVer 与 SHA-256），提供 `evaluateRuntimeEligibility` 兼容判定与 `selectLatestGitHubRelease`（按 `runtime-v*` / `app-v*` 过滤非 draft/prerelease 的最高版本）。 |
| `update/SafeZipExtractor.kt` | 安全 ZIP 解压器：拒绝绝对路径、`..`、反斜杠、NUL、ZIP Central Directory 中的 Unix 符号链接（`0xA000`），限制条目数（4096）与总解压字节数（250MB），并校验 `main.js`、`data/font_map_table.json`、`web/index.html` 完整布局。 |
| `update/RuntimeStore.kt` | 管理 `filesDir/runtime/versions/<version>/`、`staging-<version>/`、原子 `pointer.json` 与 `filesDir/runtime-backups/<oldVersion>-<ts>/`（切换前自动备份 `study.db` / `-wal` / `-shm`，保留最近 2 份）；支持按 `active → previous → seed` 启动、试运行标记与崩溃/超时自动回滚和黑名单。 |
| `update/UpdateManager.kt` | 单飞互斥的状态机编排器（`IDLE → CHECKING → UPDATE_AVAILABLE → DOWNLOADING → VERIFYING → STAGING → STAGED → APPLYING → HEALTHY / ROLLED_BACK`），持久化状态；双通道拉取（静态优先、GitHub API 兜底、ETag 缓存、指数退避重试）；默认仅在 Wi-Fi 下自动下载；独立通知通道 `app_updates`。 |
| `update/ShellApkInstaller.kt` & `update/ShellInstallReceiver.kt` | 壳 APK 自更新校验与安装器：校验大小、SHA-256 及签名证书（通过 `PackageManager.GET_SIGNING_CERTIFICATES` 比对已安装应用证书，不一致即拒绝）；处理 Android 10–14 未知来源安装权限（`Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES`）；通过 `PackageInstaller` 会话拉起系统确认安装界面（需用户手动确认，非静默安装）。 |
| `update/AppRestartReceiver.kt` | 因 `nodejs-mobile` 的 JNI `node::Start` 无法在同一进程内可靠重启，切换运行时或自动回滚时通过 `AlarmManager` 预约干净冷重启再结束当前进程。 |
| `NodeService.kt` | 移除“每次启动覆盖 assets”逻辑；改为调用 `RuntimeStore.ensureSeedInstalled`（仅 seed 缺失/损坏或壳升级时刷新）与 `prepareBootRuntime`，传入 `STUDY_WEB_DIST`、`STUDY_DATA_DIR`（共享 `filesDir/node-data`）、`STUDY_RUNTIME_VERSION`、`STUDY_RUNTIME_BUILD`、`STUDY_RUNTIME_API_LEVEL`；试运行期间启动 15 秒健康检查监控线程轮询 `/api/runtime/status`，超时或异常退出自动回滚并重启。原有 JNI、前台服务、多槽位视频隐藏 WebView、bridgeToken 与退出清理保持不变。 |
| `MainActivity.kt` | 仅在主 WebView 注入 `StudyUpdate` 桥接（验证弹窗 WebView 绝不注入），每个 `@JavascriptInterface` 方法均校验当前来源以 `http://127.0.0.1:8787` 开头；首页加载完成后异步触发一次受 24h 节流的更新检查，不阻塞首屏。 |
| `build.gradle.kts` & `AndroidManifest.xml` | 壳升至 `2.2.0 / 8`，仅新增 1 个运行时依赖 `com.google.crypto.tink:tink-android:1.15.0`；开启 `buildConfig = true` 注入更新地址与公钥配置；声明 `REQUEST_INSTALL_PACKAGES` 并以 `exported="false"` 注册 `ShellInstallReceiver` 与 `AppRestartReceiver`。 |

### 2.2 服务端与前端改动

- **服务端（`server/src/`）**：
  - `config.ts`：新增 `getRuntimeInfo()` 读取 `STUDY_RUNTIME_VERSION` / `STUDY_RUNTIME_BUILD` / `STUDY_RUNTIME_API_LEVEL`。
  - `services/androidVideo.ts`、`services/verification.ts`：导出 `getPendingAndroidVideoCount()` 与 `getPendingVerificationCount()`。
  - `api/routes/health.ts`：`GET /api/health` 保留全部原有字段并新增 `runtimeVersion`、`runtimeBuild`、`apiLevel`；新增 `GET /api/runtime/status` 返回 `{ runtimeVersion, runtimeBuild, apiLevel, busy, activeAutomationJobs, pendingVideos, pendingVerification }`，不含任何用户隐私或凭证。
- **前端（`web/src/`）**：
  - `types.ts`：新增 `RuntimeStatusData`、`StudyUpdateState` 与 `window.StudyUpdate` 类型声明。
  - `pages/SettingsPage.tsx`：新增「应用与更新」标签页，展示壳/运行时版本、待切换状态、检查与下载进度、更新日志、策略开关（自动检查 / 仅 Wi-Fi 自动下载）、空闲时“立即重启切换”按钮以及壳 APK 下载/授权/安装入口；在桌面/浏览器环境无 `window.StudyUpdate` 时优雅降级展示运行时版本信息，完全兼容 Android WebView 83。

### 2.3 打包、签名工具链与 CI 工作流

- `scripts/generate-update-keypair.mjs`：使用 Node `crypto` 生成 Ed25519 PKCS#8 Base64 私钥与 Tink 兼容的 32 字节原始 Base64 公钥。
- `scripts/sign-update.mjs`：对指定 manifest 文件原始 UTF-8 字节生成 detached `.sig`（64 字节签名标准 Base64），并支持独立验签与 SemVer/路径安全校验。
- `scripts/build-runtime-release.mjs`：纯 Node 确定性 DEFLATE ZIP 打包脚本（拒绝符号链接与路径穿越），输出 `runtime-<version>.zip`、`runtime-manifest.json` 及可选签名 `.sig`。
- `scripts/build-android-node.mjs`：为 APK 内置 seed 运行时额外写入 `runtime-meta.json`（`1.0.0 / 1000000 / seed / apiLevel 1`）。
- `.github/workflows/release-runtime.yml`（触发标签 `runtime-v*`）：执行 `npm ci && npm run check`、构建签名运行时包、创建稳定 GitHub Release 并同步发布 `updates/runtime-manifest.json` + `.sig` 到 `gh-pages`（保留既有 `app-manifest.json`）。
- `.github/workflows/release-shell.yml`（触发标签 `app-v*`）：构建内置 seed、解码 Android Keystore Secrets、运行 Android JVM 单元测试并构建签名 APK、生成并签名 `app-manifest.json`、创建稳定 Release 并同步发布到 `gh-pages`。

## 3. 安全与发布运维指南

### 3.1 密钥管理与轮换

- 仓库 `android/app/build.gradle.kts` 的默认验签公钥为 `prod-2026-12:9rl1Uqd3hg9+c4JqoBxLY2jTJnZExyp78XvIjUgrmkg=`（仅公钥）；对应生产私钥保存在本机配置目录与 GitHub Actions Secret，仓库与 APK 中**不包含任何生产私钥**。
- 生产环境部署前，在本地安全环境运行：
  ```bash
  npm run update:keygen -- --key-id prod-2026-12
  ```
- 将生成的密钥配置到 GitHub Repository Secrets：
  - `UPDATE_SIGNING_PRIVATE_KEY`：Ed25519 PKCS#8 Base64 私钥（仅 CI 签名使用）
  - `UPDATE_SIGNING_KEY_ID`：当前签名密钥 ID（如 `prod-2026-12`）
  - `UPDATE_PUBLIC_KEYS`：供 Android 壳打包注入的公钥列表，支持逗号分隔多把公钥实现平滑轮换（如 `prod-2026-12:<base64>,prod-2027-01:<base64>`）
  - `ANDROID_KEYSTORE_BASE64`、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD`：Android Release 签名证书

### 3.2 启用 GitHub Pages 静态清单通道

1. 首次推送 `runtime-v1.0.1` 或 `app-v2.2.0` 标签后，CI 会自动创建/更新 `gh-pages` 分支并在其下生成 `updates/runtime-manifest.json(.sig)` 与 `updates/app-manifest.json(.sig)`。
2. 在 GitHub 仓库进入 **Settings → Pages → Build and deployment**：
   - Source 选择 **Deploy from a branch**
   - Branch 选择 **`gh-pages`** / **`/(root)`** 并保存。
3. 验证可访问：
   - `https://openwtu.github.io/iChaoxingBoard/updates/runtime-manifest.json`
   - `https://openwtu.github.io/iChaoxingBoard/updates/app-manifest.json`
   若静态通道不可达，客户端自动回退到 GitHub Releases API 通道并执行同样的 Ed25519 验签。

## 4. 验证与构建状态说明

### 已在本机实测通过
- `npm run typecheck`（`server` 与 `web` TypeScript 严格检查）：**0 错误通过**。
- `npm test`（原有 105 项 + 新增 `server/src/tests/runtimeUpdate.test.ts` 3 项，共 **108 项单元测试**）：**108/108 全部通过**，覆盖 `/api/health`、`/api/runtime/status` 空闲/忙碌切换、Ed25519 detached 签验测试向量、SemVer `versionCode`、路径穿越防护与确定性 ZIP 打包。
- `npm run build`（Vite 前端生产构建）：**通过**（`dist/assets/index-*.js` 429.33 kB）。
- `node --check scripts/*.mjs`：全部更新工具链脚本语法校验 **通过**。

### Android 端未实编说明
- 当前运行沙箱仅安装 OpenJDK 17 与 Node.js 22，**未安装 Android SDK / NDK / Gradle**，因此 **Android 端 Kotlin 代码与 `android/app/src/test/java/cn/openwtu/ichaoxingboard/update/UpdateSystemTest.kt` 未在本机实编及执行**。
- 请在配置了 Android SDK 34 + NDK `27.3.13750724` 的开发机或 GitHub Actions 中运行以下命令完成实编与 JVM 单元测试验证：
  ```bash
  node scripts/build-android-node.mjs
  cd android && ./gradlew :app:testDebugUnitTest :app:assembleRelease
  ```

---

## 合并验证与本地加固补充（2026-12-21，本仓库）

- 已合并完整源码（`android/`、`scripts/`、`.github/workflows/`、`server/`、`web/`）并实际构建：Tink `tink-android:1.15.0` 依赖解析成功，Kotlin 编译通过；新增 **6 项 Android JVM 单元测试全部通过**（含 Node Ed25519 签名 → Tink `Ed25519Verify` 跨语言验证向量）；Gradle `:app:testDebugUnitTest :app:assembleRelease` 成功。
- 审查中修复/补强：
  1. `release-runtime.yml` 上传/清单 URL 曾使用 `runtime-<ver>.zip`，而 `scripts/build-runtime-release.mjs` 实际输出 `kexu-runtime-<ver>.zip`；已统一为后者，避免 Release 发布步骤找不到附件。
  2. `UpdateManager` 在 HTTP 304（ETag 命中）时改为使用已验签缓存 manifest 继续做兼容性与 Wi-Fi 自动下载判定；24 小时节流期内重启且已在 Wi-Fi 时，也会基于缓存 manifest 自动下载待更新运行时。
  3. 静态 manifest 验签通过但字段非法时，继续尝试 GitHub Releases API 兜底，不再直接返回失败。
  4. `applyStagedNow()` 在 `/api/runtime/status` 无法访问时不再把未知状态当空闲，改为拒绝立即重启并提示等下次冷启动；`awaiting_submit` 草稿不再计入 `busy`（已有测试断言），避免长期阻塞手动重启。
  5. 手动 HTTPS 重定向（最多 5 跳，每跳必须 HTTPS），防止初始 HTTPS 被重定向降级；运行时/壳下载重复触发保护；补全下载失败与壳升级完成后旧 APK/app manifest 缓存清理，`installShellUpdate` 必须存在仍高于当前壳的已验签 app manifest；`shellState` 异常时回退可重装状态。
  6. `RuntimeStore` 跨实例共享锁（`NodeService` 与 `UpdateManager` 各自实例），避免并发写 `pointer.json` 丢失 staged/healthy 状态；seed 刷新失败时仍尝试已有可用运行时；试运行健康检查改为 **30 秒内连续稳定 10 秒**才确认健康（避免刚返回一次 health 就标记成功），失败自动回滚到 previous/seed、恢复 DB 快照并拉黑该版本。
  7. `MainActivity` 的 `StudyUpdate`/验证桥来源校验改为严格解析 scheme/host/port（`http://127.0.0.1:8787` 或 localhost 同端口），避免端口前缀或 userinfo 前缀绕过。
  8. `scripts/build-runtime-release.mjs` 的 `--notes` 同时支持 `||` 与换行分隔，与工作流输入一致。
- 验证结果：
  - `npm run check`：服务端+前端类型检查通过，**108/108** 单元测试通过，Vite Web 构建通过；
  - 脚本 `node --check` 全部通过；运行时包 dry-run（`--skip-build --sign`）生成 `kexu-runtime-<ver>.zip`、manifest、`.sig`，Node 验签通过且 ZIP 校验正常；
  - Android Gradle：`:app:testDebugUnitTest` **6/6**，`:app:assembleRelease` 成功；
  - APK：`versionName 2.2.0 / versionCode 8`，`apksigner` v2 校验通过，大小 `41,118,517` 字节，SHA-256 `c1845b0a1721414fd78540533549b9c25c66f9e01795659d1830904e8ae22dbe`；
  - 打包后的 Android `main.js` 冒烟启动通过：`/api/health` 返回 `runtimeVersion=1.0.0 / runtimeBuild=seed / apiLevel=1`，`/api/runtime/status` 字段正常，`/api/settings` 正常，首页可加载；当前无 ADB 真机连接，未做真机安装与真实 GitHub Release/Pages 发布验证。
- 运维文档补充见 `docs/UPDATE_SYSTEM.md`，Android README 与主 README 已同步 2.2.0 版本和更新入口。


## 实际发布与 GitHub Pages 部署记录（2026-12-21）

- 已在仓库 Actions Secrets 配置：`UPDATE_SIGNING_PRIVATE_KEY`、`UPDATE_SIGNING_KEY_ID`、`UPDATE_PUBLIC_KEYS`、`ANDROID_KEYSTORE_BASE64`、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD`（私钥材料未写入仓库）。
- 已创建并启用 `gh-pages` 分支作为 GitHub Pages 发布源（Deploy from a branch，`/(root)`）；静态更新清单可通过 `https://openwtu.github.io/iChaoxingBoard/updates/runtime-manifest.json` 与 `app-manifest.json`（及 `.sig`）访问。
- **运行时 v1.0.1**：`runtime-v1.0.1` 标签触发的 `Release Runtime Bundle` 成功；Release 附件 `kexu-runtime-1.0.1.zip`、`runtime-manifest.json`、`runtime-manifest.json.sig` 已发布；已用生产公钥 `prod-2026-12` 本地验签通过，下载附件 SHA-256 与清单一致 (`6668eef93370eb9aaf8b98f8154c92616485eac1d91b7962b0f1562caaa627e9`，2,231,015 字节)。
- **Android 壳 v2.2.0**：首次发布因 CI runner 未先准备 nodejs-mobile `libnode.so` 在 CMake 阶段失败；已在 `release-shell.yml` 增加 `npm run android:runtime` 步骤（提交 `2d3d405`）并重跑成功。Release 附件 `kexu-shell-2.2.0.apk`、`app-manifest.json`、`app-manifest.json.sig` 已发布；静态清单验签通过，APK SHA-256 与清单一致 (`c1845b0a1721414fd78540533549b9c25c66f9e01795659d1830904e8ae22dbe`，41,118,517 字节)。
- 官方 CI APK 与本地重建 APK 使用同一 Android 签名证书（证书 SHA-256 `3b31bcfa209ac4c75298a3f2e8c9b6948b710a9f3f1f801179379eb2388f24b4`），版本均为 `2.2.0 / versionCode 8`，APK 内已内置生产验签公钥 `prod-2026-12`。
- 生产 Ed25519 私钥仅保存在本机 `~/.config/kexu-update-keys/prod-2026-12.private.pkcs8.b64` 与 GitHub Actions Secret；仓库中只有公钥。`/tmp/kexu-secrets` 临时目录仅在配置 Secret 期间使用，完成后清理。


## KVM x86_64 模拟器实测与 2.2.1 修复（2026-12-21）

- 环境：本机 `/dev/kvm` 可读写，Android Emulator 37.3.10，AVD `cp35`（Android 15 / API 35 / x86_64 / default 镜像）。使用 `STUDY_ANDROID_ABIS=x86_64 npm run android:runtime` 与 `gradle -PSTUDY_ANDROID_ABIS=x86_64 :app:testDebugUnitTest :app:assembleRelease` 构建 x86_64 测试 APK；脚本现支持 `STUDY_ANDROID_ABIS` 多 ABI，默认正式构建仍只有 `arm64-v8a`。
- **发现并修复严重缺陷**：在 Android 运行时首次实测发现 `org.json` 的 `JSONObject.optString()` 会把 `JSONObject.NULL` 读成字面量字符串 `"null"`，`RuntimeStore.loadPointer()` 因此把 `trialVersion=null` 误判为版本 `"null"`，每次启动误触发回滚、写入黑色 `"null"` 与虚假的 `lastRollbackReason`。已在 `RuntimeStore.loadPointer()` 用 `has()/isNull()` 正确区分空值并自愈旧指针里的字面量 `"null"` / 黑名单 `"null"` /伪回滚原因；新增 JVM 回归测试 `runtimePointerNullFieldsAndLegacyNullStringsSelfHeal`。
- 模拟器实测（最终修复版 x86_64 测试 APK 2.2.1/9，`/home/test19124/桌面/课序-2.2.1-x86_64-test.apk`）：
  1. 清数据首启：seed `1.0.0`（`runtimeBuild=seed`）启动，`/api/health` 200；自动检查 GitHub Pages 并下载验签 `runtime-v1.0.1`，`pointer.json` 为 `activeVersion=1.0.0, stagedVersion=1.0.1`，无虚假回滚原因/黑名单；下载目录为空（临时 zip 清理）。
  2. `am force-stop` 后冷启动：自动切到 `activeVersion=1.0.1`，`build=64ef3551`；切换前生成 `runtime-backups/1.0.0-*`（`study.db`/`-wal`/`-shm`）；`trialVersion=1.0.1` 期间 `/api/health` 已返回 `runtimeVersion=1.0.1, runtimeBuild=64ef3551`，约 10 秒后 `trialVersion/trialPreviousVersion/trialBackupDir` 清空，版本列表包含 `1.0.0` 与 `1.0.1`，WebView 页面可加载。
  3. 自动回滚注入：复制 `1.0.1` 为 `1.0.3`，`main.js` 改为 `process.exit(1)`，指针 staged=`1.0.3`，冷启动后自动回滚：`activeVersion=1.0.1`，`blacklistedVersions=["1.0.3"]`，`lastRollbackReason` 正确记录，`runtime-backups/1.0.1-*` 生成，`/api/health` 恢复返回 `runtimeVersion=1.0.1, runtimeBuild=64ef3551`。
- **版本调整**：`app-v2.2.0` 已发布包因该 JSON null 缺陷标记为历史版本，发布 **v2.2.1 / versionCode 9**（`app-v2.2.1`）；GitHub Actions **Release Android Shell APK #2 成功**，静态 `app-manifest.json` 已更新为 2.2.1/9 并通过 Ed25519 验签。
- 官方 CI APK（`app-v2.2.1`）：`kexu-shell-2.2.1.apk`，大小 `41,118,685` 字节，SHA-256 `a96b86b0ced155d1952c0093781ac34b178adf27c81f7ff74a2811dfe17f601b`，`arm64-v8a`，v2 签名校验通过，证书 SHA-256 `3b31bcfa209ac4c75298a3f2e8c9b6948b710a9f3f1f801179379eb2388f24b4`（与本地签名一致），内置生产公钥 `prod-2026-12`。
- 验证统计：`npm run check` 108/108；Android JVM 测试 **7/7**（含 JSON null 自愈与 Node→Tink 跨语言向量）；Gradle Release 实编通过；x86_64 正式测试 APK、arm64 正式 CI APK 均构建成功。当前无真机连接，未进行 arm64 真机安装/视频挂课测试；x86_64 测试 APK 仅用于模拟器回归，不用于正式分发。
