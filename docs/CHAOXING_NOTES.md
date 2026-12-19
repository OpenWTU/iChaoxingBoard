# 学习通开源项目调研与已落地能力

> 目的：跟踪近期学习通（超星）相关开源项目，吸取可验证的协议与解析经验；所有能力先在 `server/src/tests/` 用脱敏 fixture 验证，再改实现。不直接复制不兼容授权的代码。

最后更新：2026-12-18

## 一、调研对象

### 1. `CN-MRZZJ/bistu-chaoxing-skill`
学期/课程上下文、课程列表、作业状态、批量互评、agenda（待办汇总）、课堂活动、考试、资料、章节。
**可借鉴**：把“当前学期”作为显式上下文，避免跨学期课程混排；agenda 的分组口径（逾期/今日/近期/无期限）。

### 2. `Han-maker-wp/chaoxing-mcp`
HTTP 直连、AES 登录逆向、课程/作业查询、Cookie 持久化、自动重登。
**可借鉴**：Cookie 失效后的静默续期路径；会话校验探针。

### 3. `unraous/uxuescript`（Rust/Tauri/Vue）
章节任务推进、视频/音频/PDF、章节测验、AI 答题、失败批次重试、限流退避、作业只暂存不自动提交。
**可借鉴**：失败批次单独重试而不是全章重跑；退避与限速；默认不自动提交的产品口径（与本项目一致）。

### 4. `qintaiyang/PassChaoxing`
手机端逆向协议索引，声称覆盖 570+ API 与 20+ 加密算法。
**用法**：仅作交叉验证线索，不盲抄；接口以实际抓包/页面为准。

### 5. `suyu-ops/chaoxing-question-exporter`
约 20k 行油猴脚本 + 1k+ 测试，覆盖最新题型、页面结构、字体解密、iframe/手机端整卷解析与导出。
**已吸收**：
- 新版章节测验题目在 `.aiArea > .TiMu.newTiMu`，可能无 `.singleQuesId`；题型标题在 `.newTestType`。
- 题型识别必须“具体优先于宽泛”：`多项选择`/`不定项选择` 不能因为含“选择”被判成单选。
- 共用题干题型（阅读理解）外层 `.questionLi` 只放共用题干，真正小题在 `.mark_read > .mark_item`，必须展开，否则多小题被压成一条。
- 手机端 `/work/phone/work` 使用 `.Py-mian1` 结构，桌面选择器在该页完全不存在。
- 已批阅页答案结构：`.newAnswerBx .myAnswerBx` / `.correctAnswerBx`，旧页在 `.mark_answer`。

### 6. `huxuezha/chaoxing-toolkit`
章节测验 + 视频进度上报流水线、服务端 `isPassed` 复核、断点续跑、限流降速。
**可借鉴**：以服务端状态为准，不信任本地“已完成”；断点续跑记录到任务点级。

### 7. `szdjf/xxt_auto`
Android 壳 + TS 注入脚本、AI 视觉题、提交确认闸门。
**可借鉴**：提交前的确认闸门设计（本项目用 `awaiting_submit` 状态实现）。

### 8. `YZH0831/xuexitong-auto-study`
Playwright 真实浏览器兜底、字体混淆解码、四级答题链路、掉线自愈。
**可借鉴**：字体解密的兜底顺序；掉线后重连而非直接失败。

### 9. 早期参考
`chaoxing-fanya`（字体映射表，GPL-3.0，已随仓库附带）、SocialSisterYi、Samueli924 等。

## 二、已落地（v2）

| 能力 | 位置 | 验证 |
| --- | --- | --- |
| 统一题型分类（含不定项、选词/完形填空、计算/程序/材料分析） | `chaoxing/parsers.ts#classifyQuestionType` | `tests/automation.test.ts` |
| 逐题作业填空/简答文本题型 | `services/automation.ts#parseHomeworkPage` | 同上 |
| 待办日程聚合 | `services/agenda.ts` + `GET /api/agenda` | `tests/agenda.test.ts` |
| 安全重试与限流退避（`Retry-After`、POST 不重试） | `chaoxing/retry.ts`、`chaoxing/client.ts` | `tests/retry.test.ts` |
| 新版 `.aiArea` 章节测验结构兼容 | `services/automation.ts#parseQuizQuestions` | `tests/automation.test.ts` |
| 复合题展开（阅读理解共用题干 + 多小题） | `services/automation.ts#parseQuizQuestions` | `tests/automation.test.ts` |

## 三、待落地（按价值排序）

1. **学期上下文**：显式学期列表与当前学期，课程/任务按学期隔离。
2. **已批阅详情**：统一“我的答案 / 正确答案 / 解析 / 得分”模型，供成绩页与错题回顾。
3. **手机端 `/work/phone/work`**：`.Py-mian1` 结构解析。
4. **共用选项与选词填空多空**：阅读理解共用题干已支持，剩余共用选项组与多空填空。
5. **iframe 承载页面**：服务端直连 iframe 的 src，不依赖浏览器端 postMessage。
6. **任务点级重试与断点续跑**：失败批次单独重跑，避免整章重来。
7. **服务端状态复核通用化**：`isPassed` / 进度页回查作为统一出口。

## 四、调研纪律

- 只借鉴协议路径、DOM 结构、状态机与产品口径，不复制不兼容授权代码。
- 每个新增解析能力先写脱敏 fixture 测试，再改实现。
- 学习通页面结构会变：解析器保留多路回退，并在多处结构同时失效时明确转人工，不猜测作答。
- 遇到验证码、人脸、设备限制、分组任务、附件题，一律转人工。


## PR #2 视频播放集成（2026-12-19，进行中）

- 参考 `chaoxing-fanya` 的直接协议：`api/base.py` 的 `study_video` / `video_progress_log` / `get_enc`、报告参数中的 `rt/videoFaceCaptureEnc/attDuration/attDurationEnc` 与 403 恢复。
- 本分支已新增 `server/src/services/directVideo.ts`：`STUDY_VIDEO_MODE=auto` 时 direct 优先，失败回退桌面无头浏览器或 Android WebView；支持全局 2 秒上报限速、403 刷新 status/dtoken/切换 rt 重试。
- 并发：`server/src/services/videoScheduler.ts` 的 `mapLimit` 已在章节内并行视频任务，`STUDY_VIDEO_CONCURRENCY` 默认桌面 3 / Android 1；跨章节 automation job 仍串行。
- Android 安全/生命周期：`/api/android/video/*` 需 Android 壳 + `STUDY_ANDROID_BRIDGE_TOKEN`；JS Bridge 需每实例 nonce 与学习通域名；播放请求有 2 小时超时/取消并联动 automation cancel；`NodeService` 最多 2 个隐藏 WebView 槽位。
- 详细施工图与验收清单见 [PR2_FANYA_PLAYBACK_PLAN.md](./PR2_FANYA_PLAYBACK_PLAN.md)。


### PR #2 收尾补充（2026-12-19）

- Android `NodeService` 轮询 `/api/account`：登录失效、退出或用户名变化时取消活动播放并清理 `CookieManager`（including flush）。
- `automation.drainQueue` 支持 `STUDY_AUTOMATION_CONCURRENCY` 多 worker（默认 2，最大 6）；`videoScheduler` 提供跨章节共享的 `Semaphore` 与 `mapVideoLimit`，总视频并发由 `STUDY_VIDEO_CONCURRENCY` 控制。
- 取消联动：`/api/automation/jobs/:id/cancel` 触发 `abortAutomationJob`，directVideo / browserVideo / androidVideo 都支持 AbortSignal；browserVideo finally 会关闭 Chrome 并清理临时 profile。
- 测试更新至 52/52；真机并发与后台行为因当前无设备保留手工验收。


### 2026-12-20 真站章节测验与讨论修复记录

- 随机选项：学习通答题页每个选项的显示字母与提交值不同。单选/判断的 span 为 `.num_option`，多选为 `.num_option_dx`，`data` 才是应写入 `answer<qid>` 的值；不能使用 `li[aria-label]`（其前缀是原始字母）。解析时保留显示顺序、剥离显示标签（如 `A `），AI 返回的字母按选项数组下标解释，再映射为 `data`。
- 填空题：UEditor 字段名为 `answerEditor<qid><空序号>`（值为 `<p>...</p>` 富文本），并需保留 `tiankongsize<qid>`、`answertype<qid>`；简答题字段 `answer<qid>` 同样为富文本 HTML。
- 交卷：真实页面 `btnBlueSubmit` → `toadd` → `form1submit()` 最终 POST 到 `<form action="addStudentWorkNewWeb?...">`，追加 `formType=post&saveStatus=1&version=N`，`pyFlag=''`；交卷前 `work/validate` 返回 status=1 表示账号异常，status=3 正常。
- 重做：未达到及格线时页面状态 `未达到及格线，请重做`，可继续通过同一 `api/work` 页面再作答；提交后返回 `stuStatus=5`。达到待批阅时 `stuStatus=3`，页面为“待批阅”，有简答题需教师批阅；页面脚本 `reediter()` 指向 `work/doHomeWorkNew?...&oldWorkId=...&enc=...`，会生成新的可作答页面。
- 正确答案参考：1.5 第一章基础测验 Q8 填空为 `main()`；Q9 为 `#include`；Q3 合法注释为 `// 注释 //`、`/* 多行注释 */`、`// 单行注释`。Q10 简答需包含 C 代码、思路与流程图，提交后在“待批阅”等待教师评分。
- 讨论题：`bbscircle/chapter?...mtopicid=<mid>&jobid=<jobid>&isJob=true` 取 `#topicMainDiv` 的 `data` 主题页、`urlToken`，POST `groupweb.chaoxing.com/pc/invitation/<uuid>/addReplys`；回查 `isFinished`。
- SQLite：`database.ts` 初始化后启用 `journal_mode=WAL`、`synchronous=NORMAL`、`busy_timeout=15000`，`db.ts` 的 `withBusyRetry` 对 `SQLITE_BUSY` 短重试，解决并发上报时 `database is locked`。
- 队列：`drainQueue` 改用 `activeWorkers` 计数，每完成一个任务立即领取下一个排队任务，修复多 worker 下新任务只能等全部空闲才启动的问题。
- AI：选择题投票无多数时继续追加采样（最多 11 次），仍无多数取出现次数最多者；判断题提示改为按教材通常表述判断，避免“绝对化措辞即判错”误伤 C 语言常识题。


### 2026-12-20 作业自动化补测（段落翻译作业）

- 手机端逐题作业页（`work/phone/doHomeWork`）存在两类模板：常规题有 `.spancard b` 的 `n/N`；段落翻译/单题模板没有该节点，只有 `.titType`（`1. 简答题`），但 `#questionId`、`#index`、`#questionDataType=4`、`#courseId/#classId/#workRelationId/#workRelationAnswerId`、`enc` 与隐藏字段 `.answerInput`（`name=answer<qid>`）齐全。
- 修复：`parseHomeworkPage(html, { totalFallback })` 在缺少 `n/N` 时用作业详情页“共包含N道题目”兜底；`processHomework`/`openHomeworkStart`/草稿检查/提交路径统一传入，普通模板行为不变。
- 真站验证：`大学英语Ⅰ · Unit 4 段落翻译-家庭观念`（`cx:work:59666532`）通过自动化作答并 `tempSave=false` 提交成功，job 210 completed，任务 DB `completed=1`；学习通详情页显示“等待教师批阅（主观题1道）”。
- 其他未完成作业（笔译模拟测试、网络空间安全导论 作业4/5）与朗读作业均有时间窗限制：过期页面返回“已过时效，不能操作!”，不应判为解析 bug；唯一待办考试 `形势与政策Ⅰ 新建试卷20261214103438` 开始时间为 2026-12-22 14:00，当前“未开始”，尚不能作答。
