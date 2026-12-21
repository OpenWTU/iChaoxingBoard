# 壳与运行时分离及自动更新系统（2.2.1+）

Android 壳（Kotlin/WebView/Node 运行时）与业务运行时包（`main.js` + `web/` + 字体表）分离。日常功能、协议和界面修复通过 GitHub 稳定版签名运行时包自动更新；只有壳原生能力、权限或 `apiLevel` 变化时才需要安装新 APK。

## 1. 目录与启动

```
filesDir/
├─ runtime/
│  ├─ pointer.json                 # active / previous / seed / staged / trial / 黑名单
│  ├─ versions/<version>/          # main.js、data/font_map_table.json、web/、runtime-meta.json
│  └─ staging-<version>/           # 下载验签后的临时解压目录
├─ runtime-backups/<oldVersion>-<ts>/  # 升级前 study.db / -wal / -shm 快照（保留最近 2 份）
├─ node-data/                      # 所有版本共享：DB、vault.enc、登录态，升级不覆盖
└─ runtime-downloads/              # zip/APK 临时下载（成功后删除）
```

- APK 内置 **seed** 基线运行时（当前 `1.0.0` / versionCode `1000000` / apiLevel `1`），首次启动解压到 `runtime/versions/1.0.0/`，断网也能使用。
- `NodeService` 每个冷启动按 `active → previous → seed` 选择有效版本，并通过环境变量传入 `STUDY_WEB_DIST`、`STUDY_DATA_DIR`、`STUDY_RUNTIME_VERSION`、`STUDY_RUNTIME_BUILD`、`STUDY_RUNTIME_API_LEVEL`。不再每次启动覆盖 assets。
- 新运行时的 `main.js` 必须与 `data/font_map_table.json` 保持相对位置；运行时包根目录布局为 `main.js`、`data/font_map_table.json`、`web/index.html`、其余静态资源。

## 2. 版本规则与兼容门禁

- 运行时只接受稳定三段式 SemVer `major.minor.patch`（拒绝 `-rc` 等后缀）：
  `runtimeVersionCode = major * 1_000_000 + minor * 1_000 + patch`（`minor < 1000`、`patch < 1000`）。
- 运行时版本只允许递增；低于或等于当前（含待切换 staged）版本不下载。
- 运行时 manifest 声明：
  - `minShellVersionCode` / `minShellVersionName`：高于当前壳版本时客户端拒绝安装并提示先升级壳；
  - `apiLevel`：必须等于壳 `UpdateConfig.SUPPORTED_API_LEVEL`（当前 `1`）。
- 壳版本 `2.2.1` / versionCode `9`，`SUPPORTED_API_LEVEL = 1`；`2.2.1` 修复了 Android `org.json` 将 `pointer.json` 中 JSON null 读成字符串 `"null"` 导致误判 trial/回滚的问题，替代有缺陷的 `2.2.0`。

## 3. 签名与清单格式

更新清单使用 **Ed25519 detached 签名**：

- 签名对象为 manifest 文件的**原始 UTF-8 字节**；`.sig` 文件内容是 64 字节签名的标准 Base64 文本（末尾可有换行，校验前 `trim()`）。
- 壳内置公钥映射 `keyId:base64Raw32BytePubKey`（可在 Gradle 中通过 `UPDATE_PUBLIC_KEYS` 覆盖）。
- 壳先用 `keyId` 选择公钥并验签，通过后才解析字段；支持同时内置新旧两把公钥平滑轮换。
- 运行时 manifest（`runtime-manifest.json`）：

```json
{
  "schema": 1,
  "channel": "stable",
  "keyId": "prod-2026-12",
  "runtime": {
    "version": "1.0.1",
    "versionCode": 1000001,
    "build": "abc123",
    "minShellVersionCode": 8,
    "minShellVersionName": "2.2.0",
    "apiLevel": 1,
    "url": "https://github.com/OpenWTU/iChaoxingBoard/releases/download/runtime-v1.0.1/kexu-runtime-1.0.1.zip",
    "size": 2230818,
    "sha256": "<64位 hex>",
    "publishedAt": "2026-12-21T00:00:00Z",
    "notes": ["修复内容"],
    "dbSchema": 1
  }
}
```

- 壳 manifest（`app-manifest.json`）：

```json
{
  "schema": 1,
  "channel": "stable",
  "keyId": "prod-2026-12",
  "app": {
    "version": "2.2.1",
    "versionCode": 9,
    "build": "abc123",
    "url": "https://github.com/OpenWTU/iChaoxingBoard/releases/download/app-v2.2.1/kexu-shell-2.2.1.apk",
    "size": 41118685,
    "sha256": "<64位 hex>",
    "publishedAt": "2026-12-21T00:00:00Z",
    "notes": ["壳更新说明"]
  }
}
```

## 4. 双更新通道

1. **固定静态清单（优先）**
   - `https://openwtu.github.io/iChaoxingBoard/updates/runtime-manifest.json` + `.sig`
   - `https://openwtu.github.io/iChaoxingBoard/updates/app-manifest.json` + `.sig`
   - CI 发布时把清单推送到 `gh-pages` 分支；仓库需在 **Settings → Pages** 选择 `gh-pages` 分支根目录。
2. **GitHub Releases API 兜底**
   - 请求 `https://api.github.com/repos/OpenWTU/iChaoxingBoard/releases?per_page=30`（ETag 条件请求）。
   - 运行时只选 `tag` 匹配 `runtime-v<semver>`、`draft=false`、`prerelease=false` 的最高版本，并读取该 Release 的 `runtime-manifest.json` / `.sig` 附件后同样验签；
   - 壳只选 `tag` 匹配 `app-v<semver>` 的稳定 Release，读取 `app-manifest.json` / `.sig`。
   - 静态清单存在但结构无效时也会继续尝试 API 兜底。

两个通道都只接受 HTTPS；重定向手动跟随最多 5 跳，每一跳都必须仍是 HTTPS。GitHub Pages 未启用或网络不通不影响离线使用，检查失败静默记录。

## 5. 自动更新策略

- 首页可用后异步触发首次检查（不阻塞启动，24 小时节流）；手动“检查更新”不受节流限制。
- 默认仅在 **非计费网络（Wi-Fi）** 自动下载；移动网络下只提示“等待 Wi-Fi 自动下载”，用户可手动立即下载。设置页可分别关闭“自动检查”和“仅 Wi-Fi 自动下载”。
- 24 小时节流期内重新启动，如果缓存清单显示有待更新运行时且当前已是 Wi-Fi，会自动下载，不会因 ETag 304 漏掉。
- 下载后先校验 `size` 与 `sha256`，再安全解压并登记为 `staged`；默认 **下一次冷启动** 自动切换生效。
- 不中断正在运行的任务：`/api/runtime/status` 的 `busy` 统计排队/运行/待验证的自动化任务、Android 视频挂课和待处理验证会话；“立即重启切换”在忙或无法确认后端状态时拒绝。
- `awaiting_submit`（草稿待人工提交）不占用后台执行，不阻止“立即重启”。

## 6. 切换、健康检查与回滚

1. 冷启动 `prepareBootRuntime`：若有 `staged`，先将 `node-data/study.db`（含 `-wal`/`-shm`）备份到 `runtime-backups/`，再把 `active` 设为新版本并标记 `trial`。
2. 试运行期间 `NodeService` 轮询 `/api/runtime/status`：**30 秒内需连续 10 秒**返回的 `runtimeVersion` 与新版本一致才标记健康，清除 `trial` 并清理旧版本。
3. 进程崩溃/退出/重启前未通过健康确认 → 自动回滚到 `trialPreviousVersion` / `previous` / `seed`，恢复数据库备份，把失败版本加入黑名单并不再自动重试；通知用户“已自动回滚”。
4. 健康确认后若运行时自身异常退出，按普通 Node 崩溃处理（不再自动回滚，避免正常使用后的偶发崩溃误伤）。
5. 同一进程不能安全地二次调用 JNI `node::Start`，因此切换或回滚通过 `AlarmManager` 触发 `AppRestartReceiver` 拉起全新进程；若系统限制后台启动 Activity，更新会在用户下次打开 App 时生效/回滚，状态已提前持久化。

## 7. 壳 APK 自升级

- 检查 `app-manifest.json` 的 `versionCode >` 当前壳版本；下载 APK 到应用私有目录。
- 依次校验：大小、`sha256`、APK 签名证书与当前安装 App 一致；再用 Android `PackageInstaller` 会话调起系统安装确认页。
- Manifest 声明 `REQUEST_INSTALL_PACKAGES`；Android 10–14 若未授予“安装未知应用”，引导到系统设置页；**不能静默安装**，必须用户确认。
- 安装成功后进程被系统替换；新壳启动会清理旧 APK/旧 app manifest 缓存，不会重复安装旧包；`filesDir/runtime` 与 `node-data` 保留。
- 壳启动时若缓存 app manifest 版本已不大于当前壳，或下载文件丢失，自动清理陈旧状态。

## 8. 密钥与 CI 配置

1. 在本地安全环境生成生产密钥对（**不要提交私钥**）：

```bash
npm run update:keygen -- --key-id prod-2026-12 --out ./tmp-update-keys
# 输出目录含 .private.pkcs8.b64（仅用于 CI Secret）与 .public.raw.b64
```

2. 在 GitHub 仓库配置 Secrets：
   - `UPDATE_SIGNING_PRIVATE_KEY`：Ed25519 PKCS#8 DER 的 Base64 私钥；
   - `UPDATE_SIGNING_KEY_ID`：与公钥映射一致的 keyId；
   - `UPDATE_PUBLIC_KEYS`：`keyId:base64Raw32BytePubKey`，多把用逗号分隔（编译壳时通过 Gradle `-PUPDATE_PUBLIC_KEYS=...` 注入）；
   - Android 签名：`ANDROID_KEYSTORE_BASE64`、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD`。
3. 仓库默认内置公钥为 `prod-2026-12:9rl1Uqd3hg9+c4JqoBxLY2jTJnZExyp78XvIjUgrmkg=`（仅公钥，已写入 `android/app/build.gradle.kts`）；对应私钥不在仓库中，需由维护者离线保存并只配置到 GitHub Actions Secret `UPDATE_SIGNING_PRIVATE_KEY`。更换密钥时通过 `-PUPDATE_PUBLIC_KEYS=...` 或仓库 Secret `UPDATE_PUBLIC_KEYS` 覆盖。
4. 轮换密钥：把新公钥同时加入 `UPDATE_PUBLIC_KEYS` 后先发一个壳版本；再用新 `keyId`/私钥发布运行时清单。旧公钥保留到足够多用户完成壳升级。
5. 发布：
   - `runtime-v1.0.1` 标签 → `.github/workflows/release-runtime.yml`：`npm ci && npm run check`，`scripts/build-runtime-release.mjs` 生成 `kexu-runtime-<ver>.zip`、`runtime-manifest.json`、`.sig`，创建 stable Release 并推送 `updates/runtime-manifest.json(.sig)` 到 `gh-pages`。
   - `app-v2.2.1` 标签 → `.github/workflows/release-shell.yml`：JVM 单元测试 + Release APK，生成 `app-manifest.json`、`.sig`，上传 APK/manifest/sig 并推送 `updates/app-manifest.json(.sig)` 到 `gh-pages`。
   - 仅 SemVer 标签触发稳定版；草稿或 prerelease 不会被客户端采用。

## 9. 本地构建与测试

```bash
npm run check                         # 类型检查 + 108 项服务端测试 + Web 构建
npm run android:node                  # 生成含 runtime-meta.json 的 seed
node --check scripts/*.mjs
cd android && gradle :app:testDebugUnitTest :app:assembleRelease --no-daemon
```

### x86_64 KVM 模拟器测试构建（不改变正式 arm64 发布）

```bash
STUDY_ANDROID_ABIS=x86_64 npm run android:runtime
cd android && gradle -PSTUDY_ANDROID_ABIS=x86_64 :app:testDebugUnitTest :app:assembleRelease --no-daemon
```

- 默认 `STUDY_ANDROID_ABIS=arm64-v8a` 仍为唯一正式发布 ABI；`x86_64` 仅用于 KVM Android 模拟器回归。
- `scripts/prepare-android-node-runtime.sh` 会从 nodejs-mobile 发布包复制对应 ABI 的 `libnode.so`，并保留同一份 Node 头文件。
- 模拟器测试包仅用于本地验证，不能与官方 arm64 发布 APK 混淆；壳 APK 自升级在 x86_64 模拟器上需额外提供 x86_64 测试 APK。

- 当前 Android JVM 测试 6 项：Ed25519 Tink 验签、Node 签名→Tink 验签跨语言测试向量、manifest/SemVer/HTTPS 校验、GitHub Release 筛选、ZIP 路径穿越/解压、RuntimeStore 切换备份回滚。
- APK 需要设置 `ANDROID_HOME`、JDK 17；签名使用 `android/local-signing/` 或 CI Secrets。

## 10. 已知限制与排错

- **没有生产公钥配置**：检查更新总是失败或无可用更新；确认构建壳时 `BuildConfig.UPDATE_PUBLIC_KEYS` 含当前签名密钥的 `keyId`。
- **静态通道 404**：确认仓库已启用 Pages 并使用 `gh-pages` 分支；静态通道失败时会走 GitHub Releases API。
- **GitHub API 限流**：未认证 60 次/小时；客户端带 ETag 且有 24h 节流，静态清单优先。
- **壳“立即重启”没有生效**：Android 后台启动 Activity 可能被 OEM 限制；直接重新打开 App 即可触发已 staged 的运行时切换或已完成回滚。
- **手机网络切换**：在 App 运行期间从移动网络切到 Wi-Fi 不会立刻自动下载；重新打开 App（24h 节流期内会检查缓存清单）或点“立即下载运行时”即可。
- **首次启动/升级失败**：若新运行时未通过 10 秒稳定健康检查，会自动回滚并显示上次回滚原因；可在设置 → 应用与更新查看当前 active/staged/rollback 状态。
