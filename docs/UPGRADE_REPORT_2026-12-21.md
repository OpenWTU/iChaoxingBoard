# OpenWTU/iChaoxingBoard 2026 开源学习通生态吸收与架构重构报告

## 一、调研范围（2025–2026 活跃维护开源项目）

本次排查并过滤了已归档/停更项目（如 `CxKitty`、`chaoxing-signin`、`ChaoXingAutoSign`、`studia`），重点吸收了截至 2026 年仍在活跃更新、适配最新版学习通协议的开源项目核心协议与工程实践（遵循许可证合规要求，全部以 TypeScript 净室重写，不照搬 GPL 代码）：

| 参考项目 | 许可证 | 近期活跃度 | 吸收的核心协议与架构能力 |
| :--- | :--- | :--- | :--- |
| **`ocsjs/ocsjs`** | MIT | `v5.10.7` (2026-12) | 会话级题目图片 LRU 缓存、新版多题型兼容 |
| **`Samueli924/chaoxing`** | GPL-3.0 | Commit `f4c9b39` / PR `#630` `#644` (2026-10~11) | 2026 `/mooc-ans/job/*` 接口迁移、拒绝 `"false"` 响应、关闭状态变更 GET 自动重试、超过 3 标签页的章节卡片动态探测与空 `mArg` 提前终止、CJK 部首转标准汉字、思考模型 `max_tokens` 余量、Markdown JSON 围栏剥离、Bark 与 Telegram Bot 推送 |
| **`flutter_chaoxing`** | Apache-2.0 | `v0.4.2` (2026-11) | Host-scoped Cookie 隔离（解决 `passport2-api` 与 Web 域 `JSESSIONID`/`route` 冲突导致的 403）、视频弹题 GBK/GB18030 自动解码、透传服务端 `rt` 观看比例、课程列表 `clazz[]` 兜底、`activeSort` 1–9 全类型签到识别 |
| **`DokiDoki1103/tikuAdapter`** | MIT | `v0.1.0-beta.41` (2026-09) | 标准外部题库 REST 适配协议（`POST /adapter-service/search`）、防超大请求体 504 保护、全角转半角与统一标点规范化 |
| **`shisjsji/chaoxing-ai`** | GPL-3.0 | `v3.9.2` (2026-12) | 抗选项随机打乱的“选项正文 → 当前页面字母”重映射匹配策略 |
| **`qaiu/netdisk-fast-download`** | — | 2026-08 | `pan-yz.chaoxing.com` 自动携带 `Referer` 防限流 |

---

## 二、核心重构与新增模块清单

### 1. 协议层重构与 2026 防风控适配
- **新增 `server/src/chaoxing/cookieJar.ts`**（并从 `client.ts` 重新导出保持 100% 向后兼容）：
  - 对 `JSESSIONID`、`route`、`SERVERID`、`acw_tc`、`alicloud_waf` 按请求主机隔离存储与发送（`headerFor(url)`），同时保持 `UID`/`_uid`/`uf`/`vc3`/`fid` 等身份 Cookie 在 `*.chaoxing.com` 间共享，消除跨子域会话 Cookie 污染引发的 403。
- **升级 `server/src/chaoxing/client.ts`**：
  - 桌面/移动 UA 与 `sec-ch-ua` 升级至 Chrome 136；为 `pan-yz.chaoxing.com` 自动补齐 `Referer`。
  - `fetchChapterJobs` 支持最多 8 个卡片标签页探测（修复原硬编码 `0..3` 漏掉多标签页任务点的问题），并在 `hasMArg === false` 时提前终止探测，减少约 60% 无效请求。
  - 将 `/mooc-ans/job/` 加入只读缓存黑名单，确保状态提交类请求永不命中缓存。
- **升级 `server/src/chaoxing/parsers.ts`**：
  - `parseChapterCards` 新增 `hyperlink` / `inserthyperlink` 任务点识别与 `hasMArg` 标记；`parseCourseList` 增加 `content.clazz[]` 兜底解析。

### 2. 章节任务点模块化拆分（`server/src/services/chapterHandlers.ts`）
- 从原 1,359 行的 `automation.ts` 中拆分出独立的 `chapterHandlers.ts`，统一承接 `document`、`book`、`read`、`hyperlink`、`discussion`、`live` 六类非视频任务点：
  - **`document` / `read` / `hyperlink`**：主路径迁移至 2026 新版 `/mooc-ans/job/document` 与 `/mooc-ans/job/readv2`，仅在 `404`/`405` 时回退 `/ananas/job/*`；关闭自动重试（`retry: false`）；通过 `isJobCompletionAccepted` 严格校验 JSON 与 `"false"` 响应。
  - **`discussion`**：当已配置 AI 时，自动结合课程名与讨论题干生成 60–150 字的自然中文讨论回复；AI 未开启或异常时自动平滑降级到模板回复。
  - **`live`**：移除过期的 `v=2022-1214-1139` Referer，支持 `isStart=0` 失败时自动执行 `isStart=1 → isStart=0` 握手，并兼容 `@success` 与 JSON 状态返回。

### 3. 四级答题级联与外部题库适配器
- **新增 `server/src/services/tikuAdapter.ts`**：
  - 原生对接 **TikuAdapter**（`POST /adapter-service/search`）、**言溪（Enncy）** 及 **自定义 JSON HTTP 题库**。
  - 内置超长题干字符上限保护（防 504）与选项正文重映射（`resolveExternalTikuAnswer`），选项被学习通随机打乱时仍准确映射回当前页面字母。
- **升级 `server/src/services/questionBank.ts`**：
  - `normalizeBankText` 集成全角转半角 + CJK 部首规范化；支持题库直接存储选项正文时的自动字母重映射。
- **升级 `server/src/services/ai/answer.ts`**：
  - 正式打通此前未接线的本地题库与外部题库，建立完整 **4 级答题级联**：
    1. `answerMemory`（平台回看/人工已确认答案）
    2. `questionBank`（本地 SQLite 题库）
    3. `tikuAdapter`（外部 HTTP 题库适配器）
    4. `askAi`（AI 多轮投票）
- **升级 `server/src/services/ai/ask.ts` & `server/src/services/ai/images.ts`**：
  - 支持 **备用 AI 接口故障转移**（主接口遇 `429`/`5xx`/网络超时时自动切换至 `fallbackEndpoint`）。
  - 开启思考模式（`thinking`）时自动附带 `max_tokens: 4096` 余量并增强 Markdown JSON 代码块剥离。
  - `images.ts` 新增 64 条容量的会话级 **LRU 图片缓存**，避免多轮投票重复下载同一题目图片。

### 4. 字体反混淆、视频弹题、试卷与签到增强
- **升级 `server/src/chaoxing/fontDecoder.ts`**：
  - 字形哈希碰撞时优先保留常用 CJK 统一表意文字（`0x4E00–0x9FFF`）；新增复合字形（`numberOfContours < 0`）递归哈希；兼容无 `id="cxSecretStyle"` 的 `@font-face font-cxsecret` Base64 提取；扩充 CJK 部首转标准汉字映射（如 `胸⻣ → 胸骨`、`⻝堂 → 食堂`）。
  - 同步接入 `automation.ts` 的 `parseHomeworkPage` 与 `examPaper.ts` 的 `extractExamPaper`（并支持将已批阅试卷的正确答案自动回写到 `answerMemory`）。
- **升级 `server/src/services/videoProgress.ts` & `server/src/services/videoQuiz.ts`**：
  - `buildVideoLogUrl` 支持透传服务端 `rt` 观看比例与 `clipTime`；`videoQuiz.ts` 新增 `decodeChaoxingQuizBytes` / `parseVideoQuizJsonBytes` 自动解码 GBK/GB18030 视频弹题 JSON。
- **升级 `server/src/services/checkin.ts`**：
  - 优先按学习通 2026 官方 `activeSort`（1–9）精确识别普通、防作弊、拍照、定位、位置+人脸、二维码、签到码等全部类型，并继续强制保留人工确认护栏。

### 5. 推送渠道与设置面板扩展
- **升级 `server/src/services/notifier.ts`**：新增 **Bark（iOS 推送）** 与 **Telegram Bot** 出站通知通道。
- **升级 `server/src/api/routes/settings.ts`、`web/src/types.ts`、`web/src/pages/SettingsPage.tsx`**：
  - 新增 `PATCH /settings/tiku` 接口与前端设置卡片；在 AI 设置页暴露备用 AI 故障转移配置；在通知设置页暴露 Bark 与 Telegram Bot 配置。

---

## 三、验证结果

- **服务端 TypeScript 检查** (`npm run typecheck -w server`)：通过（0 错误）
- **前端 TypeScript 检查** (`npm run typecheck -w web`)：通过（0 错误）
- **前端 Vite 生产构建** (`npm run build`)：通过（`dist/assets/index-*.js` 421.20 kB，耗时 2.47s）
- **全量单元测试** (`npm test`)：**100 / 100 全部通过**（保留原 92 个测试全部通过 + 新增 `openSource2026Upgrades.test.ts` 8 组 2026 升级专项测试）
- **脚本与 Android 资产校验**：`node --check android/app/src/main/assets/study-browser-fingerprint.js` 与 `bash -n scripts/*.sh` 全部通过

---

## 合并验证补充（2026-12-21，本仓库）

- 已合并本轮新增模块（`cookieJar.ts`、`chapterHandlers.ts`、`tikuAdapter.ts`、`openSource2026Upgrades.test.ts`）与 18 个功能/协议更新文件；压缩包内的 `data/.master.key` 与 `data/study.db` 未合并。
- 保留上一轮本地加固：`server/src/chaoxing/images.ts` 继续使用 IPv6 方括号 / IPv4-mapped / NAT64 / 6to4 私网地址拦截（v2 包仍是旧版校验，未覆盖）；保留 WebView 83 兼容层、并发 4/4 与限流自适应降档。
- 额外修复 v2 `CookieJar` 的持久化缺口：新增 `hostSnapshot` / `setHostSnapshot` / `toJSONForHost` / `hostCookieEntries`；会话保存与验证流程把主机隔离 Cookie 同步写入 `chaoxingHostCookies`，启动/续期恢复、退出登录清理；浏览器验证窗口按域名注入，浏览器/Android 视频导出 `mooc1.chaoxing.com` 对应会话，Android 验证 WebView 通过 `/api/android/cookies?host=` 按目标主机取 Cookie；主请求的 `Set-Cookie` 继续只接收可信学习通域名。
- 版本升至 **2.1.0 / versionCode 7**。验证：`npm run check` 通过（服务端/前端类型检查、**105/105** 单元测试、Web 构建）；Android `gradle :app:assembleRelease --no-daemon` 实编通过；APK v2 签名校验通过；打包后的 `main.js` 在 Android 环境变量下冒烟启动通过（健康检查、静态首页、`/api/settings` 含 `tiku`/备用 AI/新通知字段、桥接口无 token 403 / 有 token 200）。
