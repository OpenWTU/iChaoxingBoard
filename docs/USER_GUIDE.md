# 课序使用手册

> 适用项目：`OpenWTU/iChaoxingBoard`（课序）
> 适用基线：`main`（截至 2026-12-19，提交 `21b6992`）
> 面向读者：首次部署、日常使用、自动化配置与问题排查的用户

## 1. 课序是什么

课序是一个**本地优先**的学习通（超星）学习工作台。它把学习通里的课程、作业、考试、章节任务点、课表、课堂活动和通知收拢到同一个界面，提供：

- 今日学习总览与任务收件箱；
- 课程进度、成绩与班级排名；
- 月历、学习时间块和自动排程；
- 章节任务、测验、逐题作业、考试的自动化队列；
- 视频/音频、文档、电子书、阅读、直播时长的任务点处理；
- 多通道截止提醒；
- 桌面端和 Android 端共用同一套后端、前端和业务逻辑。

课序默认只在本机运行，学习通账号、Cookie、AI Key 和通知密钥保存在本机加密保险库中。默认监听 `127.0.0.1:8787`，没有内置对外用户体系。

## 2. 功能总览

| 模块 | 当前能力 | 入口 |
| --- | --- | --- |
| 账号与同步 | 扫码登录、账号密码登录、粘贴 Cookie；手动同步、定时自动同步；同步课程、作业、考试、章节任务点、课表、课堂活动、通知、成绩与排名 | 首次打开连接页；设置 → 账号与同步 |
| 今日 | 今日主线任务、五格概览、今日时间线、接下来截止、任务构成、今日课程、最近完成 | 今日 |
| 任务收件箱 | 作业/考试/章节任务/活动/通知统一列表；按截止时间分组；搜索、课程筛选、置顶、忽略、完成、手动待办、按课程排序 | 任务 |
| 课程 | 每门课完成度、待办数、最近截止、班级排名；课程详情；按课程开关自动排程；批量处理章节 | 课程 |
| 日程 | 月历展示截止、学习时段、有课标记；选中日期议程；手动时间块；重新排程；每周可用时间 | 日程 |
| 自动化 | 队列、进度、日志、取消、重新处理、检查草稿、提交作业；处理全部章节；状态统计 | 自动化 |
| 章节任务 | 视频/音频、文档、电子书、阅读、直播任务点、章节测验；非任务点附件跳过；讨论/BBS 转人工 | 自动化（从任务或课程加入） |
| 视频 | direct 直接协议、桌面无头浏览器、Android 隐藏 WebView；视频弹题/批注识别；反爬/验证码/人脸拦截转人工；视频检查点 | 自动化；相关环境变量 |
| AI 答题 | 兼容 OpenAI 的接口；题型分类；图片题；多次采样一致性投票；草稿复查；默认只保存草稿 | 设置 → AI 答题 |
| 通知提醒 | 面板、浏览器、Linux 桌面、企业微信、Server酱、Qmsg、SMTP 邮箱、通用 Webhook；截止提醒、学习时段提醒、每日摘要 | 设置 → 通知与提醒 |
| Android | 内嵌 Node 24 运行时与同一套后端/前端；前台服务保活；隐藏 WebView 后台播放；电池优化引导 | APK；android/README.md |
| 本地服务模块 | 签到预览（强制人工确认）、本地题库导入/匹配/导出、整卷题目提取、账号租约、答案记忆 | 当前为服务层模块，尚未接入界面/API，详见第 13 节 |

### 2.1 当前明确的人工边界

以下场景会停在“需要人工”或“待手动提交”，不会自动完成：

- 课堂实时签到、位置/二维码/手势/人脸签到；
- 带滑块验证码、人脸核验、切屏限制、手机客户端限制的考试入口；
- 讨论/BBS 发帖或回复；
- 主观评分、附件题等暂不支持的题型；
- 视频中途弹题无法得到可靠答案、页面出现反爬/验证码/人脸核验；
- 默认安全模式下尚未手动提交的章节测验、独立作业、考试草稿；
- 已提交或已批阅的记录只做展示与提醒，不重新作答。

## 3. 运行方式与架构

| 运行方式 | 后端 | 前端 | 数据位置 |
| --- | --- | --- | --- |
| 桌面 / 服务器 | `server/`（Node + TypeScript） | `web/dist`（React + Vite） | 默认 `data/`，可由 `STUDY_DATA_DIR` 指定 |
| Android | 同一份 `server/` 打包为 `assets/nodejs-project/main.js`，由 APK 内嵌 Node 24 运行时在本机执行 | 同一份 `web/dist`，由 WebView 加载 | App 私有目录 `filesDir/node-data` |

Android 端不维护第二套业务实现。Kotlin 负责前台服务、JNI、WebView、通知和系统权限；学习通协议、AI、自动化、数据库、通知都复用 `server/`。

## 4. 环境要求与安装

### 4.1 桌面 / 服务器

要求：

- Node.js **≥ 22.16**（项目使用内置 `node:sqlite`）；
- npm；
- 如果要使用“桌面无头浏览器播放视频”，需要本机安装 Edge 或 Chrome；
- 首次安装依赖需要联网。

启动：

```bash
git clone https://github.com/OpenWTU/iChaoxingBoard.git
cd iChaoxingBoard
npm ci
./start.sh
```

打开：

```text
http://127.0.0.1:8787
```

`./start.sh` 会在缺少 `node_modules` 时执行 `npm ci`，缺少 `web/dist` 时执行前端构建，然后启动后端。

手动启动：

```bash
npm ci
npm run build
npm run start -w server
```

开发模式（后端 8787 + Vite 5173 热更新）：

```bash
npm run dev
```

开发模式访问 Vite 地址 `http://127.0.0.1:5173`；后端 API 仍由 8787 提供。

### 4.2 Android 构建

构建环境：

- JDK 17；
- Android SDK Platform 34、Build-Tools 34.0.0；
- Android NDK `27.3.13750724`；
- CMake `3.22.1`；
- Gradle 8.7；
- 首次构建需联网下载 Node 24 移动运行时（约 108 MB）。

一键构建：

```bash
npm ci
npm run android:apk
```

产物：

```text
android/app/build/outputs/apk/release/app-release.apk
```

分步构建：

```bash
npm run build
npm run android:node
npm run android:runtime
cd android && ./gradlew :app:assembleRelease
```

说明：

- 本地 Release keystore 位于 `android/local-signing/`，不会进入版本库；覆盖安装升级时必须保留同一套签名材料。
- 当前 APK 仅打包 `arm64-v8a`。
- 当前构建产物约 37 MB，v2 签名有效。
- 更完整的 Android 说明见 `android/README.md`。

## 5. 首次使用

### 5.1 登录

首次打开会进入连接页，支持三种方式：

1. **扫码登录（推荐）**：用学习通 App 扫一扫，并在手机上确认登录。
2. **账号密码登录**：输入学习通账号（手机号/学号）和密码。密码会加密保存在本机，用于 Cookie 失效后的续期。
3. **Cookie 登录**：先在浏览器登录学习通网页，再复制整段 Cookie 粘贴进来。适合账号登录触发验证码的情况。

登录成功后会自动同步一次。首次同步通常需要 20–40 秒，因为需要拉取课程、逐条补齐作业/考试截止时间、按周合并课表等。页面会显示同步进度或提示。

### 5.2 账号状态与重新登录

- 设置 → 账号与同步 可以查看绑定账号、Cookie 更新时间、最近登录时间。
- Cookie 失效时，前端会检测到账号未绑定并回到连接页；也可在设置页重新输入账号密码刷新 Cookie。
- “退出绑定”会删除本机保存的学习通账号与 Cookie。
- 后台同步发现登录失效时，会自动取消当前 Android 隐藏播放并清理 WebView Cookie，避免继续使用旧账号。

### 5.3 第一次同步后先检查什么

建议按以下顺序检查：

1. **任务页**：是否出现作业、考试、章节任务、课堂活动、通知；截止时间是否正确。
2. **课程页**：课程是否齐全，章节任务点完成度是否正确。
3. **日程页**：课表是否导入；如要自动排程，到课程页逐门打开“自动排程”。
4. **设置 → AI 答题**：如需自动答题，配置接口、模型和 Key；不确定时保持“允许 AI 自动提交”关闭。
5. **设置 → 通知与提醒**：按需配置通道并发送测试通知。
6. **自动化页**：先对一小章或一个测验试跑，确认状态和草稿行为符合预期。

## 6. 页面与日常操作

### 6.1 今日

今日页回答“今天先做什么”：

- 顶部主线：优先展示最紧迫或置顶的未完成任务，可直接“去学习通完成”；
- 五格概览：待办、今天截止、本周/近期、学习时段、今日完成等；
- 今天的时间线：学习块、课表、截止时间混合展示；
- 接下来截止：按时间排序的下一步；
- 任务构成：按任务类型统计；
- 今日课程与最近完成。

右下角“＋”可添加手动待办。

### 6.2 任务收件箱

任务页提供：

- 任务类型页签：全部、作业、考试、章节任务、活动、通知等；
- 状态筛选：待处理、含忽略、已完成/成绩、已忽略、全部；
- 搜索任务或课程、按课程筛选、按课程/时间排序；
- 置顶、忽略、恢复、标记完成；
- 打开任务详情抽屉查看课程、截止时间、学习时段、自动化记录和 AI 思考记录；
- 添加手动待办。

任务抽屉中的自动化按钮：

| 任务类型 | 按钮 | 说明 |
| --- | --- | --- |
| 章节任务 | 自动学习这一章 | 把该章加入自动化队列，按任务点处理 |
| 作业 | AI 作答并保存 | 逐题 AI 作答并保存；默认最后也只保存草稿 |
| 作业 | 检查草稿 | 重新读取当前草稿并独立复查，不直接覆盖为历史答案 |
| 考试 | AI 自动考试 | 进入考试、逐题保存；是否交卷由 AI 自动提交开关决定 |
| 作业/考试/章节 | 去学习通处理 | 打开原始学习通页面人工处理 |
| 任意未完成 | 标记完成 / 置顶 / 忽略 | 本地任务管理 |

> “标记完成”只是本地任务状态，不等于学习通任务点已完成。需要平台完成时，请使用自动化并查看章节回查结果，或去学习通完成。

### 6.3 课程

课程页展示每门课的：

- 章节任务完成度与进度；
- 待办数量、最近截止；
- 班级排名与任务完成/讨论/章节学习/学习天数等统计（取决于学习通是否返回）。

操作：

- 打开某门课的“自动排程”开关后，该课程未完成任务才进入自动排程；
- 进入课程详情可查看章节任务、成绩任务、排名面板和上课时间；
- 课程详情右上角可“批量完成本课程章节”，把未完成章节加入自动化队列；
- 任务页也可“批量完成全部章节”或按当前筛选课程批量加入。

### 6.4 日程与自动排程

日程页：

- 月历显示任务截止、学习时段、有课标记；
- 点击日期查看当日任务、课程、时间块；
- 可手动添加学习时段；
- 可“重新排程”；
- 可调整每周可用时间、每天最多学习时长、学习块长度、规划视野、块间休息。

排程规则：

- 作业、考试优先按截止紧迫度安排，其次安排章节任务；
- 避开课表、已锁定时间块、已完成任务和已过去的时间；
- 自动生成的未来未锁定时间块会在任务变化、完成、改期、同步后重排；
- 手动锁定块和已完成块保留；
- 每门课程的自动排程开关默认关闭，必须逐门打开；
- 设置里还有全局“允许自动排程”开关，默认开启；关闭后不会自动重排。

### 6.5 自动化中心

自动化页展示：

- 队列状态统计：排队中、执行中、已完成、待手动提交、需要人工、失败、已取消、已解决；
- 当前队列与最近完成；
- 每条任务的进度、日志、课程、任务类型；
- 操作：取消排队、重新处理、检查答案、提交（仅作业待提交状态）、去学习通。

状态含义：

| 状态 | 含义 |
| --- | --- |
| `queued` | 排队中 |
| `running` | 执行中 |
| `completed` | 自动化流程完成；章节任务必须经过学习通回查确认 |
| `awaiting_submit` | 答案已保存为草稿，等待你手动提交 |
| `waiting_verification` | 学习通要求验证码/安全验证，等待弹窗提交；验证通过后自动继续 |
| `manual_required` | 需要人工处理（验证码、反爬、弹题无答案、讨论、空章节未确认等） |
| `failed` | 执行失败，可重新处理 |
| `cancelled` | 已取消 |
| `superseded` | 已被更新的成功结果归档，不再挂在当前队列 |

章节内任务点还有 `done / awaiting / manual / failed` 结果；只有学习通回查确认章节完成后，章节任务才算真正完成。

### 6.6 设置

设置分为四个页签：

1. 账号与同步；
2. 自动排程；
3. AI 答题；
4. 通知与提醒。

下面分别说明。

## 7. 配置详解

### 7.1 账号与同步

- **打开页面 / 定时自动同步**：默认开启。后台每分钟检查一次，按设置的间隔触发同步。
- **同步间隔**：15 / 30 / 60 / 120 分钟，默认 30 分钟。
- **同时抓取课程通知**：默认开启。
- **立即同步**：手动触发一轮同步。
- 同步范围：课程、作业、考试、章节任务点、课表、课堂活动、通知、成绩与排名。
- 同一时间只运行一轮同步；同步请求带限速、`Retry-After` 感知和指数退避；结果写入 `sync_runs`。

### 7.2 自动排程

- **允许自动排程**：全局开关，默认开启。
- **每门课程开关**：课程页单独打开，默认关闭。
- **每天最多学习**：60 / 120 / 180 / 240 / 300 分钟。
- **每个学习块**：30 / 45 / 60 / 90 分钟。
- **规划视野**：7 / 14 / 21 / 30 天。
- **学习块间隔**：0 / 5 / 10 / 15 分钟。
- **每周可用时间**：按星期配置可用的开始/结束时间段；跨天请拆成两段。

### 7.3 AI 答题

基本配置：

| 字段 | 说明 |
| --- | --- |
| 启用 AI 自动答题 | 关闭时，阅读/文档/视频等仍可自动处理；章节测验、作业、考试等需要 AI 的任务会转人工 |
| 允许 AI 自动提交 | **默认关闭**。关闭时测验/作业/考试只保存草稿；开启后才会自动提交或交卷 |
| 接口地址 | 兼容 OpenAI 的 `/v1` 地址，例如 `https://api.deepseek.com/v1`；后端会拼接 `/chat/completions` |
| 主模型 | 章节测验、独立作业、考试、视频弹题使用；留空时后端默认 `deepseek-chat`。请填写服务商实际可用的模型名 |
| 图片转写模型（草稿检查） | 可选；把草稿检查中的题目图片转写为 LaTeX/文本；留空时使用主模型 |
| 独立复核模型（草稿检查） | 可选；不看草稿独立作答并与草稿比较；留空时使用主模型 |
| 答案裁决模型（草稿检查） | 可选；仅当独立复核与草稿不一致时使用；留空时使用独立复核模型 |
| 思考模式 | 默认开启；接口不支持 `thinking` 参数时关闭 |
| 温度 | 0–2，默认 0.1；越低输出越稳定 |
| 单次请求超时 | 5000–600000 毫秒，默认 120000；不是整个自动化任务超时 |
| API Key | 加密保存在本机保险库，接口不会返回明文；留空表示保持已保存的 Key |

注意：

- 图片题需要支持图片输入的多模态模型；如果主模型或图片转写模型只支持文本，图片题会停在需要人工。
- “检查答案/检查草稿”不再硬编码供应商模型名：转写、复核、裁决分别读取上面的可配置字段，留空时按“转写/复核 → 主模型、裁决 → 复核模型”回退。
- 当前作答使用多次独立采样一致性投票：
  - 单选、多选、填空默认 3 次；
  - 判断默认 5 次；
  - 简答、阅读理解、匹配、排序、cloze 默认单次；
  - 可用环境变量 `STUDY_AI_VOTE_N`、`STUDY_AI_VOTE_JUDGE` 调整，范围 1–9；
  - 有效样本不足或出现并列第一时返回空，转人工，不盲选。
- 答案记忆表 `answer_memory` 已建表，查询逻辑已接入；但当前没有“确认答案后写入”的界面/API，因此不会自动积累答案记忆。只有代码显式调用确认写入函数且来源为 `platform/manual/verified` 时才会保存。
- 章节测验、独立作业、考试默认保存草稿；只有显式打开“允许 AI 自动提交”才会提交。考试若遇到滑块验证码、人脸核验、切屏限制、手机客户端限制或不支持题型会转人工。

### 7.4 通知与提醒

通道：

- 面板内通知；
- 浏览器系统通知（页面需打开并授权）；
- Linux 桌面 `notify-send`（桌面环境可用；Android 壳关闭）；
- 企业微信群机器人 Webhook；
- Server酱（微信）；
- Qmsg（QQ）；
- SMTP 邮箱；
- 通用 Webhook。

提醒规则：

- 默认提前 72 小时、24 小时、3 小时、1 小时；
- 设置中可勾选 72h / 24h / 3h / 1h / 15 分钟；
- 逾期提醒一次；
- 学习时段开始前约 10 分钟提醒；
- 每天 08:00–08:20 发送一次今日摘要（有未完成任务时）；
- 同一任务同一提醒点通过 `reminder_deliveries` 去重；
- 支持免打扰开始/结束时间；
- 设置页可发送测试通知，检查各通道是否成功。

## 8. 自动化工作流

### 8.1 推荐使用顺序

1. 登录并完成一次同步；
2. 检查任务、课程和课表；
3. 按需配置 AI（不配置也能处理视频/文档/阅读）；
4. 到课程页逐门打开自动排程（如需要）；
5. 在任务页打开某个任务，点击对应的自动化按钮；或到自动化页“自动处理全部章节”；
6. 在自动化页查看队列、日志和状态；
7. 遇到 `awaiting_submit`：到学习通核对后手动提交；作业可先“检查答案”再提交；
8. 遇到 `waiting_verification`：在页面弹窗输入学习通验证码并提交，任务会自动重新入队继续执行；
8. 遇到 `manual_required`：按提示去学习通处理验证码、弹题、讨论、签到等；
9. 章节任务完成后，以学习通章节回查为准，不以本地日志或 HTTP 200 为准。

### 8.2 章节任务点处理

章节任务点按以下类型处理：

| 任务点 | 处理方式 |
| --- | --- |
| 视频 / 音频 | 按 `STUDY_VIDEO_MODE` 走 direct、桌面无头浏览器或 Android 隐藏 WebView；检测弹题/反爬；播放结果以平台 `isPassed` 和章节回查为准 |
| 文档 | 调用学习通文档任务点接口；非任务点附件跳过 |
| 电子书 | 调用 `/mooc-ans/job/book` |
| 阅读 | 调用 `readv2` 任务点接口 |
| 直播任务点 | 调用直播时长保存接口；课堂活动/直播签到仍转人工 |
| 章节测验 | 解析题目 → AI 投票作答 → 默认保存草稿；开启自动提交后正式提交并回查章节 |
| 讨论 / BBS | 默认转人工，不自动发帖或回复 |
| `job=false` 附件 | 标记为非任务点并跳过上报 |
| 空章节/无附件章节 | 调用 `studentstudyAjax` 并多次回查课程进度；仍未完成则转人工 |

执行细节：

- 章节内多个视频/音频任务点可并行执行，但受全局视频并发信号量限制；
- 其他类型任务点按顺序执行；
- 单个任务点失败不会立即中断整章，会记录后继续处理其他任务点；
- 所有任务点执行后重新读取章节完成状态；只有平台确认章节完成才清理断点记录；
- 上次成功的任务点会断点跳过；如果记录显示全部成功但章节仍未完成，会全部重跑，避免“假完成”；
- 章节任务成功后会把对应本地任务标记完成并重排日程（如果开启自动排程）。

### 8.2.1 验证码/风控弹窗与自动续跑

学习通返回 HTTP 202 且包含 `invalid_verify`，或返回带验证特征的 403 页面（例如 `【9010】操作异常`、`请输入图片中的验证码`、`antispiderShowVerify`/`processVerify` 表单）时，不会把账号标记为登录失效，也不会让任务直接失败：

1. 当前自动化任务进入 `waiting_verification` 状态；
2. 页面全局弹出“学习通需要验证码”窗口，显示学习通返回的验证码图片；
3. 输入图片中的 4 位字母/数字并提交；
4. 后端使用当前账号 Cookie 把验证码提交给学习通，并重新探测会话；
5. 验证通过后，任务自动回到 `queued` 并继续执行；无需重新加入队列；
6. 验证码错误会留在弹窗中并刷新图片；10 分钟未完成会超时转为 `manual_required`；
7. 手动同步遇到验证码时也会弹窗，验证通过后自动重新触发同步。

其他验证类型（滑块、人脸、二维码、二次验证等）走同一套验证会话：弹窗显示“打开验证页面”，Android 端在应用内新 WebView 中打开并注入当前 Cookie；桌面端由本地 Node 启动真实 Chrome/Edge 窗口，通过 CDP 注入当前 Cookie 后打开验证页。用户在验证页完成后点击“我已完成验证，继续”，后端重新探测会话，通过后任务自动续跑。

为减少验证码频率，所有学习通请求共享全局限速（默认 700ms + 0–250ms 抖动，遇到验证码后 3 分钟冷却放宽到 1.8s），视频上报 2s + 抖动；后台自动同步默认 60 分钟一次，在自动化任务执行中或等待验证码时自动跳过；已完成的作业/考试不再重复拉取详情，课程排名自动同步每 24 小时刷新一次。学习通的只读 GET 响应会按接口 TTL 缓存（课表 6 小时、课程外壳 15 分钟、排名 30 分钟、章节任务点 3 分钟、视频状态 15 秒、活动/通知 5 分钟等，URL 里的时间戳参数自动归一化），`/multimedia/log` 等有副作用的请求不缓存；章节完成确认会绕过缓存读取实时状态，任务结束后只失效课程进度相关缓存。触发验证码时仍会按上面的流程弹窗处理。

为减少请求特征异常触发的风控，客户端会使用正常桌面 Chrome 的请求头（UA、Sec-Fetch-*、sec-ch-ua、Referer/Origin），页面环境脚本会伪装 navigator/screen/WebGL/时区等常见指纹。该伪装只影响客户端请求与页面 JS 可见信息，不修改账号、Cookie 或平台数据。

验证码图片由本地 Node 后端代取，弹窗只接收图片 data URL，不接触 Cookie。

视频任务补充：

- 直接协议上报 `/multimedia/log` 时，只有带验证特征的 403 才进入验证会话；普通 403（例如 `【9011】很抱歉，您没有权限访问这个页面！code=6`）会在 2 次重试后立刻切换到页面兜底，不再等下一轮上报空转；
- 直接协议参数：`otherInfo` 去掉卡片附带的 `&courseId=...` 后缀（`courseId` 单独传），起点上报用 `isdrag=3`，之后的连续上报用 `isdrag=0`；服务端进度为 0 时不从本地检查点起跳。以上 params 已与真实页面播放器的 `/multimedia/log` 请求逐项核对；
- Android 隐藏 WebView 或桌面无头浏览器在章节页/播放页遇到 `antispiderShowVerify`、`processVerify`、滑块/人脸/扫码等验证时，会回传验证地址并进入同一套验证弹窗，不再直接判为“转人工”或长时间无响应；
- 验证通过后任务重新入队，从已保存进度继续播放。

### 8.3 章节测验、独立作业与考试

- **章节测验**：解析题目 → AI 作答 → 保存草稿/提交 → 回查章节；默认只保存草稿，状态为 `awaiting_submit`，不会把章节标记完成。
- **独立逐题作业**：逐题作答并保存，通过返回的作答记录进入下一题；默认最后一题也只保存草稿；可在自动化页对 `awaiting_submit` 的作业点击“提交”，或先“检查答案”。
- **考试**：进入考试说明页 → 逐题解析 → AI 作答 → 逐题保存；默认全部保存为草稿并停在 `awaiting_submit`；开启“允许 AI 自动提交”后才会交卷。滑块验证码、人脸核验、切屏/客户端限制、不支持题型会转人工。
- **草稿复查**：每次“检查草稿”都会重新读取学习通当前草稿并独立作答，不复用历史答案；图片转写文本按任务/题目/图片指纹缓存，答案不缓存。
- **AI 记录**：任务详情抽屉可查看 AI 思考记录；完整 JSON 可在新窗口打开。

### 8.4 断点、取消与归档

- 章节任务点有持久化的断点记录；取消任务会中止当前自动化并联动取消对应 Android 播放请求。
- 同一任务出现更新的成功结果后，旧的“需要人工/失败/已取消/待提交”记录会自动归档为 `superseded`。
- 本地任务在自动化成功后才标记完成；人工处理过的任务可在任务抽屉手动标记完成。

## 9. 视频与音频

### 9.1 播放模式

`STUDY_VIDEO_MODE` 控制视频处理路径：

| 值 | 行为 |
| --- | --- |
| `auto`（默认） | 先尝试 direct 直接协议；失败或遇到互动题时按环境回退到桌面浏览器或 Android 隐藏 WebView |
| `direct` | 只使用直接协议；失败直接报错，不切换页面播放 |
| `browser` | 使用桌面无头 Edge/Chrome 打开章节页，由页面播放器真实播放 |
| `android-webview` | 使用 Android 壳内的隐藏 WebView 播放（由 Android 端领取请求） |

补充：

- 检测到任务原始数据含互动题/时间轴元数据（`initdatawithviewerV2`、`validationUrl2`、`quizDatas`、`annotationDatas` 等）时，`auto` 会跳过 direct，优先页面路径；
- `STUDY_VIDEO_FORCE_DIRECT=1` 可强制即使有互动题也走 direct；
- 桌面浏览器模式需要本机安装 Edge 或 Chrome，可用 `STUDY_BROWSER_PATH`、`BROWSER_PATH` 或 `CHROME_PATH` 指定；
- Android 隐藏 WebView 使用桌面 Chrome UA，以便学习通页面按网页端播放器发送 `/multimedia/log` 上报。

### 9.2 视频弹题与反爬

视频页面注入脚本会识别：

- 弹题容器：`.ans-videoquiz`、`.videoquiz`、`[class*="videoquiz"]` 等；
- 弹题选项：`.ans-videoquiz-opt` 等；
- 提交/继续按钮：`#videoquiz-submit`、`#videoquiz-continue`、`.ans-videoannotation .continueLearn`；
- 反爬/验证：`antispiderShowVerify`、`processVerify`、“操作异常”+“验证码”、人脸核验/扫码页。

行为：

- 弹题出现后暂停自动推进，调用 Node 的 AI 作答；
- 无答案、AI 未配置、AI 失败或回填后弹题仍未消失时转 `manual_required`，不盲选首项；
- 出现反爬/验证码/人脸核验时立即停止自动播放并转人工；
- 只有平台 `/multimedia/log` 返回 `isPassed:true` 才认为视频通过；
- 播放结束但未确认通过时继续等待并最终报告失败/人工，不把 `ended` 当成通过。

### 9.3 视频检查点与单包

- 直接协议模式会把播放进度保存到 SQLite `video_checkpoints`；
- 恢复时同时参考学习通服务端 `playTime` 与本地检查点，二者都存在时取较小值，避免跳过未完成进度；
- 默认使用连续进度上报（`isdrag=3`）；
- 只有任务/状态明确声明允许快进（如 `enableFastForward`）时才尝试单包完整时长上报（`isdrag=4`）；
- `STUDY_VIDEO_SINGLE_PACKET=1` 强制尝试，`=0` 禁用；默认自动探测。

### 9.4 并发与限速

- `STUDY_VIDEO_CONCURRENCY`：视频并发上限；桌面默认 3、Android 默认 1、最大 12；
- `STUDY_AUTOMATION_CONCURRENCY`：自动化 worker 数；默认 2、最大 6；
- `STUDY_VIDEO_REPORT_INTERVAL_MS`：全局视频上报最小间隔；默认 2000ms、最小 250ms；
- `STUDY_VIDEO_REPORT_MIN_SECONDS` / `STUDY_VIDEO_REPORT_MAX_SECONDS`：连续上报间隔随机范围，默认 30–90 秒；
- Android `NodeService` 最多同时管理 2 个隐藏 WebView 播放槽位；低电量（≤15% 且未充电）时降为 1；
- Android 播放请求默认租约 90 秒、最长等待 2 小时；可用 `STUDY_VIDEO_LEASE_MS`、`STUDY_VIDEO_MAX_WAIT_MS` 调整。

## 10. Android 端使用

### 10.1 安装与启动

1. 安装构建出的 `app-release.apk`；
2. 首次启动按提示授予通知权限；
3. 按引导允许“忽略电池优化”，国产 ROM 还需在自启动/后台管理里允许课序自启动和后台活动；
4. 应用会启动内嵌 Node 后端，等待 `/api/health` 就绪后打开界面；
5. 使用与桌面相同的登录、同步、AI、通知设置。

### 10.2 后台挂课

- 自动化加入视频任务后，Node 后端创建 Android 播放请求；
- `NodeService` 在后台轮询 `/api/android/video/pending`，领取后在隐藏 WebView 中打开章节页播放；
- 播放期间持有 `PARTIAL_WAKE_LOCK` 与 `WifiLock`；
- 通知栏显示进度和“停止挂课”；
- 播放停滞时自动恢复：重试 `play()`、轻微回退触发重新缓冲、必要时重载章节页；
- 渲染进程被系统回收时自动重建隐藏 WebView 续播；
- 账号退出/失效/切换时取消播放并清理 WebView Cookie；
- 通知栏停止按钮会取消当前播放并把结果回报后端。

### 10.3 Android 端限制

- 仅支持 `arm64-v8a`；
- 后台隐藏 WebView 仍受厂商省电策略影响，必须允许后台运行；
- 当前 APK 已通过本地构建、签名和 Kotlin 编译；真机安装、扫码、后台播放、弹题回填和系统回收恢复仍需真机验收；
- Android 壳专用接口 `/api/android/video/*` 需要每实例随机 token `X-Study-Bridge-Token`，仅 Android 壳可访问。

## 11. 数据、凭据与备份

### 11.1 数据位置

桌面默认：

```text
data/
  study.db          SQLite 数据库
  vault.enc         AES-256-GCM 加密凭据库
  .master.key       本机主密钥（0600）
  ai-traces/media/  AI 思考记录图片
```

Android：

```text
filesDir/node-data/
```

应用升级保留数据；系统“清除应用数据”会删除数据库、凭据库和主密钥。

### 11.2 数据表

当前 SQLite 表包括：

- 基础：`settings`、`courses`、`tasks`、`timetable`、`time_blocks`、`sync_runs`；
- 自动化：`automation_jobs`、`chapter_points`；
- 通知：`notifications`、`reminder_deliveries`、`activity_log`；
- AI：`ai_traces`、`ai_transcriptions`、`answer_memory`；
- 视频与调度：`video_checkpoints`、`account_leases`；
- 题库：`question_bank`。

### 11.3 凭据安全

- 学习通账号、密码、Cookie、AI Key、通知密钥保存在 `vault.enc`，使用本机 `.master.key` 做 AES-256-GCM 加密；
- 密码和 Key 不写日志、不从接口返回明文；设置页只显示“是否已配置”；
- `.gitignore` 已排除 `data/`、`.env`、`android/local-signing/`、`node_modules/`、`web/dist/`、生成 Android assets 和 `libnode.so`；
- 不要把 `data/`、`vault.enc`、`.master.key` 提交到仓库或发给他人。

### 11.4 备份与恢复

至少备份：

- `study.db`（如果存在 WAL，请一并备份 `study.db-wal` / `study.db-shm`，或先停止服务后复制）；
- `vault.enc`；
- `.master.key`。

建议将 `vault.enc` 与 `.master.key` 分开存放，避免一份备份同时泄露密文和密钥。恢复时把三者放回同一数据目录并启动服务。

## 12. 环境变量完整清单

项目不会自动加载 `.env`，请通过 shell、systemd 或容器环境注入。

### 12.1 基础

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | 监听地址；不要直接暴露到公网 |
| `PORT` | `8787` | HTTP 端口 |
| `STUDY_DATA_DIR` | `<项目>/data` | SQLite、凭据库、AI 图片等目录 |
| `STUDY_WEB_DIST` | `<项目>/web/dist` | 前端构建产物目录 |
| `DESKTOP_NOTIFY` | 未设置 | 设为 `0` 关闭 Linux `notify-send`（Android 壳使用） |

### 12.2 视频与并发

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `STUDY_VIDEO_MODE` | `auto` | `auto` / `direct` / `browser` / `android-webview` |
| `STUDY_VIDEO_FORCE_DIRECT` | 未设置 | 设为 `1` 时即使有互动题元数据也走 direct |
| `STUDY_VIDEO_SPEED` | `1` | 播放倍速，代码限制在 0.5–4 |
| `STUDY_VIDEO_CONCURRENCY` | 桌面 `3` / Android `1` | 视频并发上限，最大 12 |
| `STUDY_AUTOMATION_CONCURRENCY` | `2` | 自动化 worker 数，最大 6 |
| `STUDY_VIDEO_REPORT_INTERVAL_MS` | `2000` | 全局视频上报最小间隔，最小 250ms |
| `STUDY_VIDEO_REPORT_MIN_SECONDS` | `30` | 连续播放上报间隔下限（秒） |
| `STUDY_VIDEO_REPORT_MAX_SECONDS` | `90` | 连续播放上报间隔上限（秒） |
| `STUDY_VIDEO_SINGLE_PACKET` | 自动探测 | `1` 强制尝试 `isdrag=4`，`0` 禁用 |
| `STUDY_VIDEO_MAX_WAIT_MS` | `7200000`（2 小时） | Android 播放请求最长等待，最小 30 秒 |
| `STUDY_VIDEO_LEASE_MS` | `90000` | Android 播放请求租约，最小 30 秒 |
| `STUDY_BROWSER_PATH` / `BROWSER_PATH` / `CHROME_PATH` | 自动查找 | 指定桌面无头浏览器可执行文件 |
| `STUDY_ANDROID_SHELL` | 未设置 | Android 壳内部设置为 `1`，一般无需手动配置 |
| `STUDY_ANDROID_BRIDGE_TOKEN` | 未设置 | Android 壳每实例随机生成，用于 `/api/android/video/*` 鉴权，不要手动泄露 |

### 12.3 AI

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `STUDY_AI_VOTE_N` | `3` | 单选/多选/填空独立采样次数，1–9 |
| `STUDY_AI_VOTE_JUDGE` | `5` | 判断题独立采样次数，1–9 |

## 13. 当前未接入界面的本地模块

以下能力已经存在于 `server/src/services/` 并通过单测，但**尚未接入前端页面或 HTTP API**，当前只能作为服务层函数或后续开发基础使用：

| 模块 | 文件 | 已实现能力 | 当前限制 |
| --- | --- | --- | --- |
| 签到预览 | `server/src/services/checkin.ts` | 解析活动列表，把位置/二维码/手势/人脸/口令签到标记为必须人工确认；提供确认断言 | 不会自动提交签到；无 UI/API 入口 |
| 本地题库 | `server/src/services/questionBank.ts` | JSON 导入、保存 SQLite、导出、题干相似度匹配、按选项正文重映射字母 | 无 UI/API；未接入自动答题流程 |
| 整卷提取 | `server/src/services/examPaper.ts` | 从预览/阅卷页 HTML 提取题面、选项、答案、解析，标记未知题型 | 只做结构提取；无 UI/API；不参与自动交卷 |
| 账号租约 | `server/src/services/accountLeases.ts` | SQLite 同账号互斥、续期、释放、过期回收 | 当前自动化仍按单账号/全局信号量运行，尚未接入多账号调度 |
| 答案记忆 | `server/src/services/answerMemory.ts` | `answer_memory` 表、题干归一化、按题型查询、仅允许 `platform/manual/verified` 来源写入 | 查询已接入 AI 答题；没有确认写入的 UI/API，当前不会自动积累 |

这些模块的用途是给后续版本提供稳定边界，不代表当前界面已经提供对应操作。例如：

- 不要期待在任务页看到“签到”按钮；
- 不要期待题库自动参与章节测验；
- 不要期待“检查草稿”自动把确认答案写入答案记忆。

## 14. API 速查

所有接口前缀为 `/api`。错误响应通常为：

```json
{ "error": "说明", "code": "validation_error | not_found | conflict | internal_error" }
```

### 14.1 账号与同步

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 健康检查 |
| GET | `/api/account` | 账号绑定状态 |
| POST | `/api/account/login` | 账号密码登录，body：`{ username, password }` |
| POST | `/api/account/cookie` | Cookie 登录，body：`{ cookie }` |
| POST | `/api/account/qrcode` | 创建扫码会话，返回二维码 data URL |
| GET | `/api/account/qrcode/:id` | 轮询扫码状态 |
| DELETE | `/api/account/qrcode/:id` | 取消扫码会话 |
| POST | `/api/account/logout` | 退出绑定并删除本机账号/Cookie |
| POST | `/api/sync?wait=1` | 触发同步；`wait=1` 等待完成，否则后台执行并返回 202 |
| GET | `/api/sync/status` | 当前同步状态与最近 12 条同步记录 |

### 14.2 今日、任务与课程

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/dashboard` | 今日总览数据 |
| GET | `/api/agenda?days=7&courseId=` | 逾期/今天/未来 N 天/无截止聚合 |
| GET | `/api/tasks?status=&kind=&courseId=&q=` | 任务列表 |
| GET | `/api/tasks/:id` | 任务详情（含时间块、自动化记录、AI 记录） |
| GET | `/api/ai-traces/:id` | 单条 AI 记录完整 JSON |
| POST | `/api/tasks` | 添加手动待办 |
| PATCH | `/api/tasks/:id` | 更新完成、忽略、置顶、优先级、预计用时、截止时间 |
| GET | `/api/courses` | 课程列表 |
| GET | `/api/courses/:id` | 课程详情 |
| PATCH | `/api/courses/:id` | 更新课程设置（如 `autoPlanEnabled`） |

### 14.3 课表、日历与排程

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/timetable` | 课表 |
| GET | `/api/calendar?month=YYYY-MM` | 月历数据 |
| GET | `/api/blocks?from=&to=` | 时间块列表 |
| POST | `/api/blocks` | 手动时间块 |
| PATCH | `/api/blocks/:id` | 更新时间块状态、锁定状态、起止时间 |
| DELETE | `/api/blocks/:id` | 删除时间块 |
| GET | `/api/planner` | 排程设置、时间块、未排任务、课程开关统计 |
| PUT | `/api/planner/settings` | 更新可用时间、每日上限、学习块、视野、间隔等 |
| POST | `/api/planner/run` | 手动重新排程 |

### 14.4 自动化

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/automation/jobs` | 自动化队列 |
| POST | `/api/automation/enqueue` | `{ taskId }` 加入单任务；`{ allChapters: true, courseId? }` 批量加入章节；`{ taskId, action: "check" }` 检查作业草稿 |
| POST | `/api/automation/homework/:taskId/submit` | 直接提交已保存的作业草稿 |
| POST | `/api/automation/jobs/:id/cancel` | 取消排队或执行中的任务 |
| GET | `/api/verification/pending` | 获取当前等待验证码的会话（含任务标题） |
| GET | `/api/verification/:id/captcha` | 获取验证码图片 data URL |
| POST | `/api/verification/:id/verify` | **统一验证入口**：body 带 `code` 时提交验证码，不带 `code` 时确认验证页已完成；成功后任务自动继续 |
| POST | `/api/verification/:id/submit` | 提交验证码（兼容旧接口），body：`{ code }` |
| POST | `/api/verification/:id/confirm` | 通用验证完成后确认；后端探测会话，通过后自动继续任务 |
| POST | `/api/verification/:id/open` | 桌面端打开带 Cookie 的真实浏览器验证窗口 |
| POST | `/api/verification/:id/cancel` | 取消验证码验证 |

### 14.5 通知与设置

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/notifications?limit=50` | 通知列表 |
| POST | `/api/notifications/read` | `{ all: true }` 或 `{ ids: [...] }` 或 `{ id }` |
| DELETE | `/api/notifications/:id` | 删除通知 |
| POST | `/api/notifications/test` | 发送测试提醒 |
| GET | `/api/activity` | 最近 30 条活动记录 |
| GET | `/api/settings` | 读取设置（凭据只返回是否已配置） |
| PATCH | `/api/settings/ai` | 更新 AI 设置 |
| PATCH | `/api/settings/notifications` | 更新通知设置 |
| PATCH | `/api/settings/general` | 更新同步/提醒设置 |

### 14.6 Android 壳专用

以下接口仅在 Android 壳（`STUDY_ANDROID_SHELL=1`）且请求头 `X-Study-Bridge-Token` 匹配 `STUDY_ANDROID_BRIDGE_TOKEN` 时可访问：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/android/video/pending` | 领取待播放请求 |
| GET | `/api/android/video/requests/:id` | 获取播放配置（含 Cookie） |
| POST | `/api/android/video/cookies` | 隐藏 WebView 把有效会话 Cookie 回传 Node 保险库 |
| GET | `/api/android/cookies` | Android 验证页 WebView 获取当前会话 Cookie（桥 token 保护） |
| POST | `/api/android/video/requests/:id/progress` | 回传进度和日志 |
| POST | `/api/android/video/requests/:id/quiz` | 提交页面弹题，返回 AI 答案或 `manual` |
| POST | `/api/android/video/requests/:id/result` | 回传播放结果 |

## 15. 构建、测试与提交

```bash
npm run check        # 类型检查 + 单测 + 前端构建（提交前必跑）
npm run build        # 构建 web/dist
npm run typecheck    # server + web 类型检查
npm test             # server 单测
npm run android:node # 打包 Node 后端和前端到 Android assets
npm run android:runtime # 准备 nodejs-mobile 运行时
npm run android:apk  # 构建 Release APK
```

当前本地验证结果（2026-12-19）：

- `npm run check`：63/63 单测通过，类型检查和前端构建通过；
- Kotlin 编译通过；
- Release APK 构建成功，约 37 MB，v2 签名有效；
- 已提交并推送到 `origin/main`（提交 `7ae25a8`、`21b6992`）。

Android 构建环境示例：

```bash
export JAVA_HOME=/path/to/jdk17
export ANDROID_HOME=/path/to/android-sdk
export PATH="$JAVA_HOME/bin:$ANDROID_HOME/platform-tools:$PATH"
```

## 16. 已知限制与手工验收项

### 16.1 已知限制

- 当前没有多账号界面；账号租约服务已提供，但自动化尚未接入多账号调度。
- 本地题库、签到预览、整卷提取、答案记忆写入尚未接入 UI/API。
- 课堂实时签到、讨论发帖、验证码/人脸/滑块绕过不在自动处理范围。
- Android 真机安装、扫码登录、后台保活、隐藏 WebView 播放、弹题回填、系统回收恢复仍需真机验收；当前构建环境没有 Android 设备/模拟器。
- 真站视频弹题、反爬页、403 重试、章节回查等行为需用真实学习通账号验证；本地测试主要覆盖选择器、脚本语法、状态逻辑、接口参数和数据库行为。
- “检查草稿”使用可配置的转写/复核/裁决模型；未配置时回退主模型，不再依赖固定供应商模型名。
- Android 仅支持 `arm64-v8a`；APK 体积约 37 MB。

### 16.2 建议的真机/真账号验收清单

- [ ] 扫码、账号密码、Cookie 三种登录方式；
- [ ] 首次同步完整性与耗时；
- [ ] 章节任务点逐个完成并回查章节状态；
- [ ] 视频 direct、桌面浏览器、Android WebView 三种模式；
- [ ] 视频中途弹题自动作答与失败转人工；
- [ ] 反爬/验证码/人脸页停止自动播放；
- [ ] 章节测验草稿、手动提交、自动提交开关；
- [ ] 独立作业逐题保存、检查草稿、提交；
- [ ] 考试草稿与自动交卷开关；
- [ ] 取消任务与 Android 停止挂课；
- [ ] 锁屏/后台保活与系统回收恢复；
- [ ] 各通知通道与去重；
- [ ] 数据备份与恢复。

## 17. 常见问题

| 现象 | 可能原因 | 处理 |
| --- | --- | --- |
| 打不开页面 | 后端未启动、端口被占用、前端未构建 | 运行 `./start.sh`；检查 8787 端口；执行 `npm run build` |
| Node 版本报错 | 版本低于 22.16 | 升级 Node；Android 使用 APK 内嵌运行时 |
| 登录后没有任务 | 同步未完成或 Cookie 失效 | 看设置 → 账号与同步；点击“立即同步”；重新登录 |
| 自动答题全部转人工 | AI 未启用、Key/接口错误、模型不支持图片、题型不支持 | 检查设置 → AI 答题；查看自动化日志和 AI 记录 |
| 自动化提示“等待验证码”、HTTP 202，或 403 带验证特征（【9010】操作异常/验证码表单） | 学习通风控/验证码拦截，不是登录失效 | 在页面弹窗输入验证码并提交，任务会自动继续；账号绑定不会被清除 |
| 日志出现 `403 【9011】很抱歉，您没有权限访问这个页面！code=6` | 直接协议参数校验失败（不是验证码） | 已修正 `otherInfo`（去掉 `&courseId=...`）与 `isdrag`（连续上报用 0）；若仍出现会切页面兜底 |
| 测验/作业显示“待手动提交” | 默认安全模式只保存草稿 | 到学习通核对后手动提交；作业可在自动化页点击“提交” |
| 视频一直失败 | 浏览器缺失、页面反爬、互动题无答案、平台未确认通过 | 查看日志；安装 Edge/Chrome；按提示人工处理；检查 `STUDY_VIDEO_MODE` |
| 视频结束后未通过 | 只播完但平台未返回 `isPassed` | 不要强制单包；检查网络/登录/任务点；查看日志 |
| Android 后台中断 | 未允许忽略电池优化/自启动，或厂商省电策略 | 按引导授权；锁屏测试；查看通知栏和日志 |
| Android 播放请求一直等待 | Android 壳未运行、未领取请求、桥 token 不匹配 | 保持课序应用/服务运行；查看日志；必要时重启应用 |
| 通知发送失败 | Webhook/Key/邮箱配置错误，或处于免打扰 | 在设置页发送测试通知；检查各通道返回 |
| 检查草稿报模型错误 | 接口不支持配置的转写/复核/裁决模型，或模型名留空回退到了主模型 | 在设置 → AI 答题检查三个草稿检查模型，或确认主模型可用 |

## 18. 相关文档

- [README.md](../README.md)：项目概览、快速开始、命令与 API 速查
- [PROJECT_REQUIREMENTS.md](./PROJECT_REQUIREMENTS.md)：项目需求、范围、验收标准与追踪矩阵
- [ARCHITECTURE.md](./ARCHITECTURE.md)：分层、数据流、自动化状态机
- [CONFIGURATION.md](./CONFIGURATION.md)：环境变量、部署、systemd、备份
- [PROJECT_INTENT.md](./PROJECT_INTENT.md)：项目北极星与不可偏移约束
- [OPEN_SOURCE_IMPLEMENTATION_PLAN.md](./OPEN_SOURCE_IMPLEMENTATION_PLAN.md)：开源调研落地施工清单
- [OPEN_SOURCE_CHAOXING_RESEARCH_2026-12-19.md](./OPEN_SOURCE_CHAOXING_RESEARCH_2026-12-19.md)：开源项目调研与整合建议
- [android/README.md](../android/README.md)：Android 构建与运行说明

## 19. 许可与使用说明

项目以 GPL-3.0-only 发布，见仓库 `LICENSE`。第三方项目与字体映射表来源见 `THIRD_PARTY_NOTICES.md`。

账号凭据与使用风险由使用者自行保管。自动化默认采取保守策略：只保存草稿、不自动发讨论、不自动签到、遇到验证码/人脸/反爬/不支持题型转人工。使用前请核对所在课程和平台的具体要求。
