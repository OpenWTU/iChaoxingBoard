# 课序 · 学习通学习面板

一个本地优先的学习通（超星）学习工作台：把**作业、考试、章节任务点、课程进度、课表、课堂活动、通知**收进同一个今日视图、任务收件箱和月历，自动排学习时段并动态重排，支持多通道截止提醒与章节任务自动化。

> English: A local-first Chaoxing study dashboard with assignment/exam/chapter tracking, scheduling, reminders, and opt-in AI-assisted drafting. All credentials and learning data stay on your machine.

仓库：[OpenWTU/iChaoxingBoard](https://github.com/OpenWTU/iChaoxingBoard)

项目参考并吸收了 [ICPC Workbench](https://github.com/ZF3373/icpc-workbench) 的今日/计划/日历/同步可观测性思路，以及 [chaoxing-fanya](https://github.com/ymylive/chaoxing-fanya) 的学习通会话、章节任务、视频/文档/阅读/章节测验处理；同时参考了 [chaoxing-todo-dashboard](https://github.com/liulvyuan/chaoxing-todo-dashboard)、[chaoxing-homework-hub](https://github.com/shiliu153/chaoxing-homework-hub) 与 [chaoxing-list](https://github.com/Cooanyh/chaoxing-list) 对学习通作业、考试、课表、通知和课堂活动接口的整理。

## 现在能做什么

| 区域 | 能力 |
| --- | --- |
| 今日 | 今天的主线任务、五格概览、今日时间线（学习块 + 课表 + 截止）、接下来截止、任务构成、最近完成 |
| 任务收件箱 | 作业 / 考试 / 章节任务 / 活动 / 通知统一列表；按已逾期 / 今天 / 明天 / 接下来 / 灵活安排分组；“已完成/成绩”视图展示已完成的作业与考试、分数、成绩汇总（数量/均分/最高分/100+），支持按分数排序；搜索、课程筛选、置顶、忽略、完成、添加手动待办 |
| 日程 | 月历显示任务截止、学习时段、有课标记；选中日期的课堂/截止/学习块议程；手动添加时间块；修改可用时间后自动重排 |
| 课程 | 每门课的章节完成度、待办数、最近截止、我的班级排名与详细进度指标；课程详情里的成绩任务列表、排名面板与上课时间 |
| 自动化 | 队列、进度、实时日志、待手动提交/需要人工状态、一键处理全部章节；章节内阅读/文档/音频视频/章节测验依次处理；AI 作答默认只保存草稿，不自动交卷 |
| 设置 | 学习通账号与同步频率、每周可用时间、AI 答题接口、Webhook/企业微信/Server酱/Qmsg/邮箱/桌面通知、浏览器通知、提醒时间点 |

### 数据同步来源

- 课程列表：`mooc1-api.chaoxing.com/mycourse/backclazzdata`
- 作业：新版作业中心 `mooc1-api.chaoxing.com/work/stu-work`，详情页补齐截止时间
- 考试：新版考试中心 `mooc1-api.chaoxing.com/exam-ans/exam/phone/examcode`，详情页解析开始/截止时间
- 已完成成绩：遍历作业/考试列表中的“已完成/已交卷”记录，读取详情页解析分数与考试提交时间（支持“作业报告 100 分”、`本次成绩/最终成绩`、`提交时间` 等格式）
- 课程排名：课程首页 → “统计” → `moocAnalysis/statistics-std` → `progressStatisticData`，读取“学生总人数”、我的排名、任务完成数、讨论数、章节学习次数、学习天数；暂无任务的课程会显示“学习通暂无排名数据”
- 章节任务点与课程进度：`mooc2-ans` 课程章节页 + `knowledge/cards`
- 课表：`kb.chaoxing.com/curriculum/getMyLessons` 逐周合并
- 课堂活动：`mobilelearn.chaoxing.com/v2/apis/active/student/activelist`
- 课程通知：课程通知列表接口（响应结构变化时不会阻塞其他同步）

同步会带限速（请求最小间隔 320ms）、失败退避、单次只跑一轮的并发锁、后台自愈。每次同步写入 `sync_runs`，保留统计和错误信息。

### 已完成成绩与课程排名

- 任务页右上角的“已完成成绩”按钮会切换到已完成视图并按分数从高到低排序；顶部汇总已完成考试/作业数、已出分数、平均分、最高分、100 分及以上数量。
- 已完成作业/考试的分数来自详情页（如“作业报告 100 分”“最终成绩 100 分”）；考试还记录提交时间。已完成记录仍保留在任务详情抽屉里，可查看成绩、完成时间和原页面入口。
- 课程页每张卡片展示：班级排名 / 总人数、百分比、任务完成数、讨论数、章节学习次数、学习天数；课程详情页有完整的“我的课程排名”面板，并保留所有已完成成绩任务。
- 排名数据来自学习通“进度统计”；没有任务或没有排名数据的课程会明确显示暂无数据，不会伪造名次。

### 自动排程

- 规则引擎先按截止时间紧迫度、类型权重、置顶、预计用时排序，再填进每天可用时间窗口。
- 避开学习通课表（按教学周和星期匹配）、已锁定的手动时间块与当前已过去的时间。
- 同一时段不会重复安排；作业/考试临近截止时优先占用最近的可用时间。
- 每次新增、完成、改期任务或同步新任务后，自动删除**未来未锁定的自动学习块**并重生成，保留已手动锁定/已完成的块。
- 每天最多学习分钟数、块长度、间隔、规划视野、每周可用时间、自动重排开关都可以在设置中调整。
- “规则 + 可选 AI”：当前规则引擎可独立工作；AI 接口用于章节测验作答（也可扩展为排程优化）。

### 自动化覆盖范围

**已实现的自动处理**

> **默认安全模式**：所有 AI 自动作答默认只保存草稿，不自动提交试卷或作业。只有你在“设置 → AI 答题”显式打开“允许 AI 自动提交”后，最后一步才会自动交卷。默认情况下任务会停在“待手动提交”，由你在学习通原页面核对并提交。

- 章节任务点：
  - 阅读任务：`readv2`
  - 文档任务：`job/document`
  - 视频/音频：获取视频状态、上报进度并按结果确认
  - 直播任务：直播时长上报
  - 章节测验：解析题目 → 调用配置的 OpenAI 兼容 AI 接口作答 → 默认用 `pyFlag=1` 保存草稿并停在“待手动提交”；开启自动提交后才用 `pyFlag=""` 正式提交并回查章节是否完成
- 章节测验会解码超星 `cxSecretStyle` 临时字体（内置纯 Node 的 TrueType `glyf` 解析与哈希映射表），否则题干会被替换成错字。
- 章节没有返回可处理任务点或页面为空时，会调用学习通 `studentstudyAjax` 并用课程进度接口回查确认（多次轮询）；空页面/仅挂任务点的章节会被真实完成，只有多次回查后仍不完成才转为“需要人工”。
- **图片题**：会保留题干与选项中的 `<img>`（含懒加载 `data-src`/`data-original`）和 `style="background-image:url(...)"` 图片地址；执行时用当前学习通会话下载为 base64 `data:image/...`，按题目附带 `image_url` 发给支持视觉的模型，提示词要求结合图片识别题干、选项和公式；识别失败返回空值时会停止提交并转人工。
- 独立逐题作业（手机端 `work/phone/doHomeWork`）：AI 逐题作答单选/多选 → 每题保存（`tempSave=true`）→ 用返回的作答记录继续下一题 → **默认最后一题也只保存草稿（`tempSave=true`）并停在“待手动提交”**；只有在设置中开启自动提交后，最后一题才用 `tempSave=false` 正式提交。任务行和详情抽屉里都有“AI 作答并保存”入口。
- 逐题作业支持判断题（`type=3`，答案值为 `true/false`）；重新运行时，每道题页面回显的草稿答案会直接复用，不重复调用 AI，只对空白题重新作答。
- 多选题（`type=1`）要求逐项核对 A/B/C/D 并返回全部正确选项（如 `ABD`）；若模型只返回单个字母，会自动以“多选复核”模式重试一次，不再直接以“答案无法匹配选项”中断；复核后仍只有一个字母时按草稿保存并提示用“检查答案”核对。
- 考试（`exam`）：自动化队列会打开考试说明页、逐题解析题面（支持密室字体解密与图片题）并调用统一 AI 作答，逐题保存；在设置中开启“允许 AI 自动提交”后，全部题目作答完成会自动交卷。考试入口需要滑块验证码、人脸核验、设备/切屏限制、手机客户端限制或题型不支持时，会明确标记为需要人工；未开启自动提交时停在“待手动提交”。
- 任务行和详情抽屉新增“检查草稿”按钮：每次检查都会重新读取学习通当前草稿，并重新调用 Pro 独立作答；不复用历史答案或历史检查结果。图片题先由 `deepseek-flash` 转写为 LaTeX 文本（仅这一层按任务/题目/图片指纹缓存到 `ai_transcriptions`，再次检查可不再读图），再由 `deepseek-v4-pro` 盲答（不传 flash 草稿答案）；程序比较 Pro 结果与当前草稿，仅对不一致或无效的题第二次调用 Pro 裁决修改 → 写回草稿，仍停在“待手动提交”，不会自动交卷。
- 自动化页的“待手动提交”作业条目上直接提供“提交”和“检查答案”按钮：“提交”点击后同步使用当前草稿直接交卷（等同学习通提交按钮，不排队、不重新调用 AI），成功后自动关闭该作业之前的待提交记录；“检查答案”把复查任务加入队列，完成后仍回到“待手动提交”。
- 同一任务一旦出现更新的成功结果（完成/提交/待手动提交），旧的“需要人工/失败/已取消”记录会自动归档为 `superseded`（已解决），不再挂在当前队列；任务同步为已完成时也会自动归档历史提示。学习通端仍真正未完成的章节（例如已提交但进度未更新的测验）会继续保留“需要人工”。
- AI 请求默认使用 OpenAI 兼容的 `response_format: {"type":"json_object"}` 强制输出 JSON 对象（内含 `answers` 数组）；第三方接口不支持该参数时会自动回退到普通 JSON 提示。
- 正常做题使用 `deepseek-flash`，做题/读图/Pro 检查均请求 `thinking: {"type":"enabled"}` 强制开启思考；每道题的输入、图片（保存到 `data/ai-traces/media`）、原始 content、完整 `reasoning_content`、usage、模型、最终答案和耗时写入 `ai_traces`，可在任务详情“AI 思考记录”展开查看或通过 `/api/ai-traces/:id` 获取完整 JSON。
- 已提交且只显示答案的测验、带滑块验证码/人脸/手机客户端限制的考试或作业、分组任务、主观/编程题、实时课堂签到，后台会明确标记为**需要人工**，不会随机填答案，也不会假装成功。

**当前不会代替你执行的动作**

- 考试入口带滑块验证码、人脸核验、设备/切屏限制或手机客户端限制时，自动考试会在入口处转人工；无这些限制的考试支持逐题 AI 作答，并在开启自动提交后交卷。
- 独立作业只覆盖逐题页面里的单选/多选；如果作业含填空题、简答题、编程题、附件题或分组任务，会停在需要人工。
- 课堂签到：当前会同步为任务并提醒，保留学习通入口；自动签到需要实时活动令牌与人脸/位置校验，交给人工更稳妥。
- 不提供“自动完成已提交/已批阅任务”的绕过；已提交记录只做展示与提醒。

> 建议先配置 AI 答题接口再跑“自动处理全部章节”，并在自动化页查看每次任务的日志和回查结果。任务页在“章节任务”标签下提供“批量完成本课程章节/批量完成全部章节”按钮；课程详情页也有“批量完成章节”按钮，把该课程未完成的章节任务加入队列真实处理，不是本地假标记。章节测验默认只保存草稿，交卷前该章节任务点不会被学习通标记完成。

### 图片题如何处理

- 图片来自题干、选项的 `<img>`（支持 `src`、`data-src`、`data-original`）以及元素内联的 `background-image:url(...)`；尺寸不超过 16px 的小图标会被跳过，单题最多收集 8 张。
- 下载沿用当前学习通 Cookie 和限速，单张超过 4MB、格式不支持、HTTP 失败或全部图片都下载失败时，不会胡乱作答，会停在“需要人工”。
- 只要一组题里出现图片题，该题会单独请求，避免多题多图时图片与题目错位；纯文本题仍然合批请求。图片会以 `image_url` 的 base64 data URL 发送，`detail: "high"` 保留公式细节。
- 设置页的 AI 模型必须是**支持图片输入的多模态模型**，例如 `deepseek-flash`、`gpt-4o`、`qwen-vl` 系列；只支持文本的模型遇到图片题会返回 HTTP 400 并被标记为“需要人工”，请勿把只支持文本的模型当视觉模型使用。
- 当前实现识别的是 HTML 中的真实图片节点；Canvas、WebGL、伪元素背景或跨域 iframe 内绘制的题目不在提取范围，这类页面仍需要人工处理或后续接入浏览器截图。

### 提醒

- 默认提前 72h / 24h / 3h / 1h 各一次；可在设置里勾选组合。
- 逾期后只提醒一次；起止型任务与学习块开始前 10 分钟提醒。
- 每日 08:00–08:20 之间发送一次今日摘要（有未完成任务时）。
- 通道：面板内通知、浏览器系统通知（需授权且页面打开）、Linux 桌面 `notify-send`、企业微信群机器人、Server酱（微信）、Qmsg（QQ）、SMTP 邮箱、通用 Webhook。
- 去重记录在 `reminder_deliveries`，同一任务同一提醒点不会重复轰炸。

## 快速开始

环境要求：Node.js ≥ 22.16（使用内置 `node:sqlite`，本项目实测 Node 26.13.1）；npm。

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

首次打开是连接页：用学习通 App 扫一扫登录，或输入学习通账号/密码，或粘贴已登录浏览器的 Cookie。登录成功后面板会立即同步一次，通常需要 20–40 秒（课表按周拉取、作业逐条补截止时间）。  
使用账号密码登录时，后续 Cookie 失效可由加密保存的账号密码自动续期；扫码或 Cookie 登录不会保存密码，Cookie 失效后需要重新扫码/登录。若遇到验证码或二次验证，会在界面提示重新登录。

### 数据与凭据位置

```
data/
  study.db         SQLite：课程、任务、课表、学习块、同步记录、通知、自动化任务
  vault.enc        AES-256-GCM 加密凭据库（学习通账号/密码、Cookie、AI Key、通知密钥）
  .master.key      本机主密钥（0600），仅用于解开 vault.enc
  study.db-wal/shm SQLite WAL
```

- 所有数据只存在本机，默认监听 `127.0.0.1:8787`，不暴露局域网。
- 学习通密码只用于登录与续期；保存时与 Cookie/密钥一起放在 `vault.enc`，不写日志，不从接口返回原文。
- 设置页只会显示“是否已配置”，不会回显密钥。
- 推荐用“扫码登录”：用学习通 App 扫一扫并在手机上点击确认即可，无需在本地输入密码。
- 账号密码登录可能遇到验证码/滑块；这时改用“扫码登录”或“Cookie 登录”即可，Cookie 导入后同样支持加密保存与会话校验。
- `.gitignore` 排除了 `data/` 与 `.env`，不要把 `vault.enc`/`.master.key` 提交进版本库。

### 开源与隐私

- 仓库不包含真实学习通账号、Cookie、AI Key、SQLite 数据库、AI 思考记录或带个人课程/成绩信息的截图。
- `docs/screenshots/` 默认被忽略；如需发布界面截图，请使用脱敏演示数据，并确认没有教师姓名、课程名、成绩或排名。
- 部署、环境变量与 systemd 示例见 [docs/CONFIGURATION.md](./docs/CONFIGURATION.md)；安全问题请先阅读 [SECURITY.md](./SECURITY.md)。

## 结构

```
docs/
  ARCHITECTURE.md        模块、数据流、自动化状态与 AI 追溯
  CONFIGURATION.md       环境变量、部署与备份
server/
  src/
    index.ts             Express 服务、静态资源、后台定时任务
    routes.ts            REST API
    db.ts                SQLite schema + 访问辅助
    vault.ts             本机加密凭据库
    time.ts              Asia/Shanghai 日期与截止时间工具
    chaoxing/
      client.ts          CookieJar、登录、课程/作业/考试/课表/活动/通知请求
      parsers.ts         课程、章节、任务点 mArg、作业/考试、课表、活动解析
      fontDecoder.ts     超星测验字体 TrueType glyf 哈希解密
      data/font_map_table.json
    services/
      session.ts         会话复用、密码续期、Cookie 管理
      sync.ts            全量同步与账号切换清理
      planner.ts         自动排程与动态重排
      reminders.ts       截止提醒扫描与去重
      notifier.ts        面板/桌面/企业微信/Server酱/Qmsg/邮箱/Webhook
      automation.ts      章节任务自动化队列、视频/文档/阅读/直播/测验
      ai/                 AI 提示词与思考记录持久化辅助
    tests/               解析、排程、测验回查单测
web/
  src/
    pages/               Today / Tasks / Calendar / Courses / Automation / Settings / Connect
    components/          Layout、TaskRow、TaskDrawer、NewTaskModal
    styles.css           课序的纸面工作台视觉系统（支持深色与移动端）
.github/workflows/ci.yml 类型检查、单测与构建 CI
```

技术栈：Node.js 26 + TypeScript + Express + `node:sqlite`；React 19 + Vite 7 + Day.js + Lucide Icons；无 ORM、无额外运行时服务。

### 自动排程的课程开关

- 每门课程都有独立的“自动排程”开关，**默认全部关闭**；只有你在“课程”页打开开关的课程，任务才会进入自动学习时段。关闭课程时，它的未来未锁定自动时段会立即移除。
- 手动添加的时间块、已完成/已锁定的块不受课程开关影响。
- 全局设置只控制“允许自动排程/每天可用时间”；具体哪门课参与，以课程页逐个打开的开关为准。

## API 速查

```
GET    /api/health
GET    /api/account
POST   /api/account/login           { username, password }
POST   /api/account/cookie          { cookie }
POST   /api/account/qrcode          创建扫码登录会话，返回二维码 data URL
GET    /api/account/qrcode/:id      轮询扫码状态（waiting / scanned / confirmed / expired / canceled / error）
DELETE /api/account/qrcode/:id      取消扫码会话
POST   /api/account/logout
POST   /api/sync?wait=1             等待完成 / 不带 wait 时后台执行
GET    /api/sync/status
GET    /api/dashboard
GET    /api/tasks?status=&kind=&courseId=&q=
POST   /api/tasks                   手动待办
PATCH  /api/tasks/:id               { completed, ignored, pinned, priority, estimated_minutes, deadline }
GET    /api/tasks/:id
GET    /api/courses                 /api/courses/:id
PATCH  /api/courses/:id             { autoPlanEnabled }  课程级自动排程开关（默认关闭）
GET    /api/timetable
GET    /api/calendar?month=YYYY-MM
GET    /api/blocks?from=&to=
POST   /api/blocks                  手动时间块
PATCH  /api/blocks/:id              { status, locked, start_at, end_at }
GET    /api/planner
PUT    /api/planner/settings
POST   /api/planner/run
GET    /api/automation/jobs
POST   /api/automation/enqueue      { taskId } 或 { allChapters: true, courseId? }；批量按钮支持按课程入队
POST   /api/automation/jobs/:id/cancel
GET    /api/notifications
POST   /api/notifications/read      { all: true } 或 { ids: [...] }
POST   /api/notifications/test
GET    /api/settings
PATCH  /api/settings/ai
PATCH  /api/settings/notifications
PATCH  /api/settings/general
```

## 测试

```bash
npm run check
```

`npm run check` 会依次运行服务端与前端类型检查、单元测试和前端构建。当前单测覆盖解析器、字体加密测验的题型识别/已提交保护、图片题图片收集（含小图标过滤）、独立逐题作业单选/多选/判断题解析、自动排程（截止优先、手动锁定块保留、重排去重）以及自动化旧记录归档。**AI 自动作答默认只保存草稿，不自动提交**，请在核对草稿后手动交卷。

## 后续上服务器

面板默认只监听 `127.0.0.1`。要远程访问时建议：

1. `HOST=127.0.0.1 PORT=8787`，前面加 Nginx/Caddy HTTPS 反向代理与登录认证（此项目当前没有内置对外用户体系）。
2. 用 systemd 管理 `npm run start -w server`，`Environment=STUDY_DATA_DIR=/var/lib/study-dashboard`。
3. 定期备份 `study.db`、`vault.enc`、`.master.key`；密钥与加密库分开存放。
4. 不要直接公开 `8787`，因为面板里包含学习通任务与已配置的推送通道。

## 许可与致谢

项目以 GPL-3.0-only 发布，许可证见 [LICENSE](./LICENSE)，第三方来源与字体映射表说明见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。界面与工作台结构受到 ICPC Workbench 启发；学习通登录/章节/自动学习相关接口与字体映射表来自 chaoxing-fanya（GPL-3.0）及其上游项目；作业、考试、课表、通知、课堂活动接口实现参考了上面列出的开源项目。使用前请遵守所在学校与学习通平台的使用规则，账号凭据与风险由使用者自行保管。

图片题与自动答题思路另外参考了：

- [Khihl-lucky/ChaoXing-AutoAnswer](https://github.com/Khihl-lucky/ChaoXing-AutoAnswer)：题目区域截图转 base64、`image_url` + `detail: high`、文本题与图片题分流到不同模型的思路，以及考试整卷预览流程。
- [3462974075-jpg/chaoxing-homework-assistant](https://github.com/3462974075-jpg/chaoxing-homework-assistant)：图片 OCR 提示词（保留题号/选项/公式）、单图请求与图片大小限制处理思路。
- [tzg-nz/ChaoxingAuto](https://github.com/tzg-nz/ChaoxingAuto)：纯协议抓题面、`api/work` 表单字段和考试多题提交流程参考；本面板已接入独立逐题作业和无滑块验证的考试逐题作答/交卷流程，需要验证码、人脸等限制时保留人工处理。
