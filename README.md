# 课序 · 学习通学习面板

一个本地优先的学习通（超星）学习工作台：把**作业、考试、章节任务点、课程进度、课表、课堂活动、通知**收进同一个今日视图、任务收件箱和月历，自动排学习时段并动态重排，支持多通道截止提醒与章节任务自动化。

> English: A local-first Chaoxing study dashboard with assignment/exam/chapter tracking, scheduling, reminders, and opt-in AI-assisted drafting. All credentials and learning data stay on your machine.

- 仓库：[OpenWTU/iChaoxingBoard](https://github.com/OpenWTU/iChaoxingBoard)
- 基线分支：`main`（唯一基线，桌面端与 Android 端共用同一提交）
- 许可证：GPL-3.0-only

## 一套代码，两种运行方式

| 运行方式 | 后端 | 前端 | 数据位置 |
| --- | --- | --- | --- |
| 桌面 / 服务器 | `server/`（Node + TypeScript） | `web/dist`（React + Vite 构建产物） | `data/`（默认项目内） |
| Android | 同一个 `server/` 打包成 `main.js`，由 APK 内嵌的 Node 24.22.1 LTS 运行时在本机跑 | 同一份 `web/dist`，由 WebView 打开 | App 私有目录 `filesDir/node-data` |

Android 端**不含第二套业务实现**。Kotlin 只负责前台服务、JNI 启动 Node、WebView 与系统集成；学习通协议、AI 作答、自动化、数据库、通知全部复用 `server/`。

## 现在能做什么

| 区域 | 能力 |
| --- | --- |
| 今日 | 今天的主线任务、五格概览、今日时间线（学习块 + 课表 + 截止）、接下来截止、任务构成、最近完成 |
| 任务收件箱 | 作业 / 考试 / 章节任务 / 活动 / 通知统一列表；按已逾期 / 今天 / 明天 / 接下来 / 灵活安排分组；“已完成成绩”视图展示分数与汇总；搜索、课程筛选、置顶、忽略、完成、添加手动待办 |
| 日程 | 月历显示任务截止、学习时段、有课标记；选中日期的议程；手动时间块；修改可用时间后自动重排 |
| 课程 | 每门课章节完成度、待办数、最近截止、班级排名与详细进度指标；课程详情含成绩任务、排名面板与上课时间 |
| 自动化 | 队列、进度、实时日志、待手动提交/需要人工状态、一键处理全部章节；章节内阅读/文档/音视频/章节测验依次处理；AI 作答默认只保存草稿 |
| 设置 | 学习通账号与同步频率、每周可用时间、AI 答题接口、多通道通知、提醒时间点 |

移动端底部导航固定 5 项：**今日 / 任务 / 课程 / 日历 / 我的**；自动化与设置收纳在“我的”面板内，避免 6 项以上挤压极窄屏。

### 数据同步来源

- 课程列表：`mooc1-api.chaoxing.com/mycourse/backclazzdata`
- 作业：新版作业中心 `mooc1-api.chaoxing.com/work/stu-work`，详情页补齐截止时间
- 考试：新版考试中心 `mooc1-api.chaoxing.com/exam-ans/exam/phone/examcode`，详情页解析开始/截止时间
- 已完成成绩：遍历作业/考试列表中的“已完成/已交卷”记录，读取详情页解析分数与提交时间
- 课程排名：课程首页 → 统计 → `progressStatisticData`，读取总人数、我的排名、任务完成数、讨论数、章节学习次数、学习天数
- 章节任务点与进度：`mooc2-ans` 课程章节页 + `knowledge/cards`
- 课表：`kb.chaoxing.com/curriculum/getMyLessons` 逐周合并
- 课堂活动：`mobilelearn.chaoxing.com/v2/apis/active/student/activelist`
- 课程通知：课程通知列表接口（结构变化时不阻塞其他同步）

同步带限速（最小间隔 320ms）、`Retry-After` 感知、指数退避、单次只跑一轮的并发锁与后台自愈；每次同步写入 `sync_runs`。

### 自动排程

- 规则引擎按截止紧迫度、类型权重、置顶、预计用时排序，再填进每天可用时间窗口。
- 避开学习通课表（按教学周与星期匹配）、已锁定手动块与已过去的时间。
- 同一年内不重复排；临近截止的作业/考试优先占用最近可用时间。
- 任务新增、完成、改期或同步后，自动删除**未来未锁定的自动块**并重生成，保留手动锁定/已完成块。
- 每门课程有独立“自动排程”开关，**默认关闭**；只有打开的课程会进入自动时段。

### 自动化覆盖范围

> **默认安全模式**：所有 AI 自动作答默认只保存草稿，不提交试卷或作业。只有在“设置 → AI 答题”显式打开“允许 AI 自动提交”后，最后一步才会自动交卷。

- **章节任务点**：阅读（`readv2`）、文档（`job/document`）、视频/音频真实播放、直播时长、章节测验。
- **验证码/风控自动续跑**：学习通返回 HTTP 202 `invalid_verify`，或 403 页面带验证特征（如【9010】操作异常、请输入图片中的验证码、`antispiderShowVerify`/`processVerify` 表单）时，自动化任务进入 `waiting_verification`，页面弹出验证码窗口；用户提交后后端验证并自动把任务重新入队继续执行。普通 403（如【9011】没有权限 code=6）按失败/兜底处理，不会误弹验证码。滑块/人脸/二维码/二次验证等走同一套验证会话：Android 在应用内 WebView 打开并注入 Cookie，桌面端启动真实 Chrome/Edge 窗口并通过 CDP 注入 Cookie；用户完成后确认即可续跑。不会标记登录失效，也不会把任务直接判失败。
- **视频直接协议上报修正**：`otherInfo` 去掉卡片附带的 `&courseId=...` 后缀后单独传 `courseId`；起点上报 `isdrag=3`，之后连续上报 `isdrag=0`；服务端进度为 0 时不从本地检查点起跳，避免学习通按越权拖动返回 403 code=6。
- **请求节拍与轻量同步（降低验证码频率）**：所有学习通客户端共享全局限速（默认 700ms + 0–250ms 抖动；遇到验证码后 3 分钟内放宽到 1.8s），视频上报 2s + 0–800ms 抖动；自动同步默认 60 分钟，自动化执行中/等待验证码时跳过；已完成的作业/考试不重复拉详情，排名自动同步 24 小时一次。对照旧项目 `chaoxing-fanya`（0.5s 全局限速 + 视频 2s + 随机 0–2s、只做按需请求）的请求策略。
- **按需获取 + 只读 GET 缓存**：按接口 TTL 缓存学习通只读 GET 响应（课表 6h、课程外壳 15m、排名 30m、章节任务点 3m、视频状态 15s、活动/通知 5m 等；时间戳参数自动归一化），章节完成确认强制绕过缓存；任务结束只失效课程进度相关缓存，保留课表/排名等低频数据。
- **正常桌面浏览器特征**：Node 请求使用桌面 Chrome UA、Sec-Fetch-*、sec-ch-ua、Referer/Origin；无头浏览器、Android 隐藏 WebView 和 Android 验证页 WebView 注入 navigator/screen/WebGL/时区等环境伪装，减少因请求/环境特征异常触发的风控。
- **视频中途弹题/反爬**：页面出现 `.ans-videoquiz`、`#videoquiz-submit`、`.ans-videoannotation .continueLearn` 时暂停自动推进并调用 AI 辅助作答；无答案时转人工，不盲选首项。反爬/验证码/滑块/人脸核验统一进入验证码弹窗，验证通过后自动续跑（`server/src/services/videoPageRuntime.ts`、`videoQuiz.ts`、`verification.ts`）。
- **视频/音频**：优先使用 fanya 风格直接协议（`STUDY_VIDEO_MODE=direct`，默认 `auto` 会先试 direct，再按环境回退浏览器/Android WebView）上报进度；页面自带播放器真实播放作为兜底。`STUDY_VIDEO_CONCURRENCY` 控制全局视频并发（桌面与 Android 默认均为 4），`STUDY_AUTOMATION_CONCURRENCY` 控制跨章节 automation worker（默认 4，最大 6）；遇到 429/503、验证码/风控会自动把自动化与视频并发减半并暂停新请求，冷却后逐步恢复到配置上限，`STUDY_VIDEO_REPORT_INTERVAL_MS` 控制全局上报间隔（默认 2000ms）；检测到互动题/时间轴元数据时自动跳过 direct 改用页面播放。单包 `isdrag=4` 只在平台/任务明确声明 `enableFastForward` 时尝试（可用 `STUDY_VIDEO_SINGLE_PACKET=1/0` 强制/禁用）；视频位置保存 SQLite 检查点，恢复时取服务端与本地较小值。
  - **桌面端**：通过本机 Edge/Chrome 无头浏览器打开章节页播放；需要本机装有 Edge 或 Chrome，可用 `STUDY_BROWSER_PATH` 指定浏览器路径、`STUDY_VIDEO_SPEED` 设置播放倍速（默认 1 倍速，真实播放约等于视频时长）。
  - **Android 端**：后端创建挂课播放请求，常驻的 `NodeService` 在后台轮询领取，并在服务内的隐藏 WebView（不显示悬浮窗）中注入已绑定账号的 Cookie 打开章节页，触发页面自带播放器真实播放，播放进度与结果通过本机接口回传（见 `server/src/services/androidVideo.ts`、`android/app/src/main/assets/study-video-player.js`）。
    - 隐藏 WebView 显式使用**桌面 Chrome UA**：学习通检测到 Android UA 会走移动端/App 内播放逻辑，不再发送网页端 `/multimedia/log` 上报（实测 0 次上报、`isPassed` 永远为 false）；桌面 UA 下页面会按 0s / 约 60s / 结束正常上报，结束那次响应即 `isPassed:true`。
    - 后台保活：重写 WebView 可见性、页面内伪造 `document.hidden/visibilityState` 并拦截 `visibilitychange`、原生侧每 1.2 秒驱动页面 tick；播放期间持有 `PARTIAL_WAKE_LOCK` 与 `WifiLock`；渲染进程被系统回收时自动重建隐藏 WebView 续播。
    - 播放停滞自动恢复：进度 30 秒无进展时区分「被暂停 / 缓冲卡住 / 播放无响应」，每 10 秒自动 `play()` 并轻微回退触发重新缓冲；持续 3 分钟仍无进展则自动重载章节页续播（最多 2 次），超过 100 秒无页面消息也会由原生看门狗重载。
    - 权限引导：首次启动若尚未加入电池优化白名单，会弹窗引导「允许课序后台运行」（忽略电池优化），并提供国产 ROM 的自启动设置入口；授权后即可切到其他应用继续挂课，通知栏显示进度并提供“停止挂课”按钮。
- **章节测验**：解析题目（兼容 `.TiMu.singleQuesId`、新版 `.aiArea > .TiMu.newTiMu`、`.questionLi`、`.mark_read` 复合题）→ AI 多次采样一致性投票（单选/多选/填空默认 3 次、判断默认 5 次，可用 `STUDY_AI_VOTE_N` / `STUDY_AI_VOTE_JUDGE` 覆盖）→ 默认保存草稿；开启自动提交后才正式提交并回查章节是否完成。答案记忆表 `answer_memory` 查询已接入，只接受平台/人工明确确认的答案；确认写入的界面/API 尚未接入，AI 低置信/冲突返回人工。
- **字体混淆**：解码超星 `cxSecretStyle` 临时字体（纯 Node 的 TrueType `glyf` 解析 + 哈希映射表），避免题干被替换成错字。
- **电子书/讨论**：`insertbook` 走 `/mooc-ans/job/book`；`discussion/BBS` 默认转人工，不自动发帖；`attachment.job=false` 标记为非任务点并跳过上报。
- **可选本地模块**：`checkin.ts`（签到仅预览并强制人工确认，不直接触发动作）、`questionBank.ts`（本地题库导入/导出/相似度匹配/选项正文重映射，已接入答题级联）、`examPaper.ts`（整卷预览/阅卷页题目提取，服务层模块）。
- **四级答题级联（2.1.0）**：已确认答案记忆 → 本地题库 → 外部题库（设置 → AI 答题可配 TikuAdapter / 言溪 / 自定义 JSON HTTP）→ AI 多轮投票；选项随机打乱时按正文重映射回当前页面字母。主 AI 遇到 429 / 5xx / 超时可自动切换备用接口（`fallbackEndpoint` / `fallbackModel` / `fallbackApiKey`）。
- **2026 协议适配（2.1.0）**：Host 隔离 CookieJar（`JSESSIONID`/`route` 等按子域隔离并持久化），文档/阅读/外链优先 `/mooc-ans/job/*` 并在 404/405 回退旧接口，章节卡片最多 8 标签页探测、无 `mArg` 提前结束，字体反混淆支持复合字形与 CJK 部首规范化，视频弹题自动识别 GBK/GB18030，课堂活动按 `activeSort` 1–9 分类（仍强制人工确认）。
- **空章节**：无任务点或空页面时调用 `studentstudyAjax` 并用课程进度接口多次回查确认；多次回查仍不完成才转人工。
- **图片题**：保留题干与选项中的 `<img>`（含 `data-src`/`data-original`）与内联 `background-image`；用当前会话下载为 base64，按题附带 `image_url` 发给多模态模型。
- **独立逐题作业**（手机端 `work/phone/doHomeWork`）：AI 逐题作答 → 每题保存 → 用返回的作答记录进入下一题 → 默认最后一题也只保存草稿。支持单选、多选、判断，以及填空、简答/编程等文本题型（不强制要求选项）。
- **考试**：打开考试说明页 → 逐题解析 → AI 作答 → 逐题保存；开启自动提交后交卷。滑块验证码、人脸核验、切屏限制、手机客户端限制或不支持的题型会转人工。
- **草稿复查**：每次“检查草稿”都重新读取学习通当前草稿并重新独立作答，不复用历史答案；图片题先用“图片转写模型”转写为文本（按题目/图片指纹缓存），再由“独立复核模型”盲答，仅对不一致的题交给“答案裁决模型”复核。三个模型均可在设置 → AI 答题中单独配置，留空回退主模型，不再硬编码供应商模型名。
- **状态归档**：同一任务出现更新的成功结果后，旧的“需要人工/失败/已取消”记录自动归档为 `superseded`，不再挂在当前队列。

**不会代替你执行的动作**：课堂实时签到、带人脸/滑块/设备限制的考试入口、分组任务、附件题、主观评分。已提交或已批阅的记录只做展示与提醒，不做绕过。

### 提醒

- 默认提前 72h / 24h / 3h / 1h；可在设置里勾选组合；逾期只提醒一次。
- 每日 08:00–08:20 发送一次今日摘要（有未完成任务时）。
- 通道：面板内通知、浏览器系统通知、Linux 桌面 `notify-send`、企业微信群机器人、Server酱、Qmsg、SMTP 邮箱、Bark（iOS）、Telegram Bot、通用 Webhook。
- 去重记录在 `reminder_deliveries`，同一任务同一提醒点不会重复发送。

## 快速开始

环境要求：Node.js ≥ 22.16（使用内置 `node:sqlite`）、npm。

```bash
git clone https://github.com/OpenWTU/iChaoxingBoard.git
cd iChaoxingBoard
./start.sh
# 浏览器打开 http://127.0.0.1:8787
```

或手动：

```bash
npm ci
npm run build
npm run start -w server
```

开发模式（后端 8787 + Vite 5173 热更新）：

```bash
npm run dev
```

首次打开是连接页：用学习通 App 扫码登录、输入账号密码，或粘贴已登录浏览器的 Cookie。登录后立即同步一次，通常 20–40 秒（课表按周拉取、作业逐条补截止时间）。

## Android 壳

```bash
npm ci
npm run android:apk
# 产物：android/app/build/outputs/apk/release/app-release.apk
```

构建需要 JDK 17、Android SDK 34、Build-Tools 34.0.0、NDK `27.3.13750724`、CMake `3.22.1`、Gradle 8.7；首次构建需联网下载 Node 24 移动运行时。详见 [android/README.md](./android/README.md)。

**自动更新（2.2.1+）**：Android 壳与业务运行时分离，APK 只内置 seed 基线；应用通过 Ed25519 签名的静态清单 / GitHub Releases 双通道检查稳定版运行时包，默认 Wi-Fi 自动下载并在下次冷启动切换，健康检查失败自动回滚到上一版或 seed，不覆盖 `node-data`。壳 APK 更新或壳版本不满足运行时的 `minShellVersionCode` 时，仍需用户确认安装新 APK。详见 [docs/UPDATE_SYSTEM.md](./docs/UPDATE_SYSTEM.md)。

**首次使用请允许后台运行**：打开后若系统尚未允许“忽略电池优化”，会弹窗提示点「去授权」并选择「允许」；小米/华为/OPPO/vivo 等机型建议再点「自启动设置」，把课序设为允许自启动和后台活动。否则切到其他应用或锁屏后，系统可能限制联网/播放导致挂课中断。返回键菜单里的「后台保活设置」可随时重新打开该引导。

## 命令

| 命令 | 作用 |
| --- | --- |
| `npm run dev` | 后端 + 前端开发模式 |
| `npm run build` | 构建 `web/dist` |
| `npm run start` | 启动后端（生产） |
| `npm run typecheck` | 服务端 + 前端类型检查 |
| `npm test` | 服务端单元测试 |
| `npm run check` | 类型检查 + 单测 + 前端构建（提交前必跑） |
| `npm run android:node` | 打包 Node 后端与前端资源到 Android assets |
| `npm run android:runtime` | 下载并准备 nodejs-mobile 运行时 |
| `npm run android:apk` | 一键构建 Android Release APK |
| `npm run update:keygen` | 生成 Ed25519 更新签名密钥对（输出私钥仅用于 CI Secret，勿提交） |
| `npm run update:sign` | 对更新 manifest 生成/校验 detached Ed25519 签名 |
| `npm run update:build-runtime` | 构建并打包 Android 业务运行时 zip 与 manifest |

## 结构

```
server/src/
  index.ts              进程入口（调用 bootstrap）
  bootstrap.ts          监听、后台循环、优雅关闭
  app.ts                Express 应用：JSON、/api、静态资源、SPA 回退、错误处理
  api/
    index.ts            领域路由装配
    shared.ts           route 包装、任务装饰、公共查询
    validate.ts         zod 请求校验
    routes/             health·account·sync·dashboard·agenda·tasks·courses·
                        timetable·calendar·blocks·planner·automation·
                        notifications·settings·android
  core/
    database.ts         node:sqlite 连接
    schema.ts           建表与迁移
    errors.ts           HttpError / ValidationError / NotFoundError / ConflictError
  chaoxing/
    client.ts           会话、登录、扫码、限速与安全重试
    retry.ts            退避、Retry-After、可重试方法判定
    parsers.ts          课程、章节、任务点、作业/考试、课表、题型分类
    fontDecoder.ts      超星字体 glyf 哈希解密
    images.ts           题目图片收集
  services/
    sync.ts             全量同步与账号切换清理
    planner.ts          自动排程与重排
    agenda.ts           待办日程聚合（逾期/今天/未来 N 天/无截止）
    automation.ts       章节自动化队列与逐题作业
    androidVideo.ts     Android 挂课播放请求队列（供隐藏 WebView 领取/回传进度）
    browserVideo.ts     桌面端无头 Edge/Chrome 真实播放视频
    exam.ts             考试入口、逐题作答与交卷
    reminders.ts        提醒扫描与去重
    notifier.ts         面板/桌面/IM/邮件/Webhook
    session.ts          会话复用、Cookie 与密码续期
    ai/                 AI 请求、答案规范化、提示词、复查、追踪
  vault.ts              AES-256-GCM 本地凭据库
  db.ts                 SQLite 访问辅助
  time.ts               Asia/Shanghai 时间工具
  tests/                解析、自动化、考试、排程、日程、重试、API 契约

web/src/
  main.tsx              入口（先加载 design/tokens.css 再加载 styles.css）
  design/tokens.css     设计令牌：颜色、字体、间距、圆角、断点
  components/           Layout、TaskRow、TaskDrawer、NewTaskModal、ui/PageHeader
  pages/                Connect·Today·Tasks·Courses·CourseDetail·Calendar·Automation·Settings
  lib/timetable.ts      课表合并辅助
  styles.css            页面样式与响应式规则

android/                Android 兼容壳（NodeService + JNI + WebView）
scripts/                Android 打包与运行时准备脚本
docs/                   架构、配置、项目意图、重构计划、学习通调研、响应式验收
```

技术栈：Node.js + TypeScript + Express + `node:sqlite`；React 19 + Vite 7 + Day.js + Lucide Icons；无 ORM、无额外运行时服务。

## API 速查

```
GET    /api/health
GET    /api/account
POST   /api/account/login           { username, password }
POST   /api/account/cookie          { cookie }
POST   /api/account/qrcode          创建扫码会话，返回二维码 data URL
GET    /api/account/qrcode/:id      轮询扫码状态
DELETE /api/account/qrcode/:id      取消扫码会话
POST   /api/account/logout
POST   /api/sync?wait=1             等待完成；不带 wait 后台执行
GET    /api/sync/status
GET    /api/dashboard
GET    /api/agenda?days=7&courseId=  逾期/今天/未来 N 天/无截止聚合
GET    /api/tasks?status=&kind=&courseId=&q=
POST   /api/tasks                   手动待办
PATCH  /api/tasks/:id               { completed, ignored, pinned, priority, estimated_minutes, deadline }
GET    /api/tasks/:id
GET    /api/courses                 /api/courses/:id
PATCH  /api/courses/:id             { autoPlanEnabled }
GET    /api/timetable
GET    /api/calendar?month=YYYY-MM
GET    /api/blocks?from=&to=
POST   /api/blocks                  手动时间块
PATCH  /api/blocks/:id              { status, locked, start_at, end_at }
GET    /api/planner
PUT    /api/planner/settings
POST   /api/planner/run
GET    /api/automation/jobs
POST   /api/automation/enqueue      { taskId } 或 { allChapters: true, courseId? }
POST   /api/automation/jobs/:id/cancel
GET    /api/notifications
POST   /api/notifications/read      { all: true } 或 { ids: [...] }
POST   /api/notifications/test
GET    /api/settings
PATCH  /api/settings/ai
PATCH  /api/settings/notifications
PATCH  /api/settings/general
GET    /api/android/video/pending            Android 壳领取挂课请求
GET    /api/android/video/requests/:id       获取挂课播放配置
POST   /api/android/video/requests/:id/progress   回传进度/日志
POST   /api/android/video/requests/:id/quiz       视频弹题请求 AI 答案
POST   /api/android/video/requests/:id/result     回传播放结果
GET    /api/verification/pending                  获取等待验证码的会话
GET    /api/verification/:id/captcha              获取验证码图片 data URL
POST   /api/verification/:id/verify               统一验证入口（验证码/页面确认）
POST   /api/verification/:id/submit               提交验证码并自动继续任务
POST   /api/verification/:id/confirm              通用验证完成后确认并继续任务
POST   /api/verification/:id/cancel               取消验证码验证
```

错误响应统一为 `{ "error": "说明", "code": "validation_error | not_found | conflict | internal_error" }`。

## 数据与凭据位置

```
data/                      桌面
  study.db                 SQLite：课程、任务、课表、学习块、同步记录、通知、自动化任务
  vault.enc                AES-256-GCM 凭据库（账号/密码、Cookie、AI Key、通知密钥）
  .master.key              本机主密钥（0600）
  ai-traces/media/         AI 思考记录图片
```

- Android 对应 `filesDir/node-data`，应用升级保留，清除应用数据会一并清除。
- 密码只用于登录与续期，加密存放，不写日志、不从接口返回明文；设置页只显示“是否已配置”。
- 推荐“扫码登录”：用学习通 App 扫一扫并确认，无需在本地输入密码。
- `.gitignore` 已排除 `data/`、`.env`、`android/local-signing/`、生成的 Android assets 与 `libnode.so`。

## 测试

```bash
npm run check
```

覆盖：解析器（课程/章节/作业/考试/课表/排名/截止时间）、字体混淆题型与已提交保护、图片题收集、逐题作业多题型解析、统一题型分类、考试入口与答案映射、自动排程、待办日程聚合、请求重试策略、自动化记录归档、API 契约。

## 部署上服务器

1. `HOST=127.0.0.1 PORT=8787`，前面加 Nginx/Caddy HTTPS 反向代理与登录认证（项目自身没有对外用户体系）。
2. 用 systemd 管理 `npm run start -w server`，`Environment=STUDY_DATA_DIR=/var/lib/study-dashboard`。
3. 定期备份 `study.db`、`vault.enc`、`.master.key`；密钥与密文库分开存放。
4. 不要直接公开 8787 端口。

详见 [docs/CONFIGURATION.md](./docs/CONFIGURATION.md)。

## 文档

| 文档 | 内容 |
| --- | --- |
| [docs/USER_GUIDE.md](./docs/USER_GUIDE.md) | **完整使用手册**：功能总览、安装登录、页面操作、自动化、AI、视频、Android、环境变量、API 与排错 |
| [docs/PROJECT_REQUIREMENTS.md](./docs/PROJECT_REQUIREMENTS.md) | **项目需求与验收**：范围、功能需求、非功能需求、数据模型、验收标准与调研落地追踪 |
| [docs/PROJECT_INTENT.md](./docs/PROJECT_INTENT.md) | 项目北极星与不可偏移的架构约束 |
| [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) | 分层、数据流、自动化状态机、AI 追溯 |
| [docs/REFACTOR_PLAN.md](./docs/REFACTOR_PLAN.md) | v2 重构阶段、完成情况与后续项 |
| [docs/CHAOXING_NOTES.md](./docs/CHAOXING_NOTES.md) | 学习通开源项目调研与已落地能力 |
| [docs/CONFIGURATION.md](./docs/CONFIGURATION.md) | 环境变量、部署与备份 |
| [docs/RESPONSIVE_AUDIT.md](./docs/RESPONSIVE_AUDIT.md) | 320/375/768/1280 响应式验收记录 |
| [android/README.md](./android/README.md) | Android 壳构建与运行说明 |
| [docs/UPDATE_SYSTEM.md](./docs/UPDATE_SYSTEM.md) | Android 壳/运行时分离、Ed25519 签名清单、自动更新与回滚、CI 发布 |

## 许可与致谢

以 GPL-3.0-only 发布，见 [LICENSE](./LICENSE)。第三方项目与字体映射表来源见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。

使用前请遵守所在学校与学习通平台的使用规则；账号凭据与使用风险由使用者自行保管和承担。
