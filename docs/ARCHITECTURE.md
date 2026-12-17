# 架构说明

## 总览

课序是一个本地优先的单用户学习工作台：

```
web (React + Vite)
        │  /api
        ▼
server (Express)
  ├─ chaoxing/       学习通 HTTP 会话与页面解析
  ├─ services/sync   课程、作业、考试、章节、课表、通知同步
  ├─ services/planner 自动排程与动态重排
  ├─ services/automation 章节/作业/考试自动化队列
  ├─ services/ai     统一 AI 请求、答案规范化、图片转录/复查与追踪
  ├─ services/exam   考试入口、题面解析、逐题保存与交卷
  ├─ services/reminders + notifier 提醒与推送
  ├─ vault.ts        AES-256-GCM 本地凭据库
  └─ db.ts           SQLite schema 与访问辅助
        │
        ▼
data/study.db + data/vault.enc + data/.master.key
```

## 数据同步

`sync.ts` 负责把学习通数据写入 SQLite：

- 课程列表、课程进度与排名
- 作业、考试与已完成成绩
- 章节任务点
- 课表、课堂活动与通知

同步请求统一走 `ChaoxingClient`，带限速、Cookie 会话复用和失败处理。同步结果写入 `sync_runs`，失败不会覆盖已有数据。

## 自动排程

`planner.ts` 先按截止时间、类型权重、置顶和预计用时排序，再填入每日可用时间窗口，避开课表和已锁定的手动时间块。同步、任务变更或完成触发重排时，只删除未来未锁定的自动块。

## 自动化队列

自动化任务记录在 `automation_jobs`，状态包括：

- `queued` / `running`：排队与执行中
- `awaiting_submit`：答案已保存为草稿，等待用户手动提交
- `manual_required`：需要人工处理
- `failed`：执行失败
- `completed`：成功完成
- `superseded`：已被后续成功结果或任务完成状态归档

同一任务出现更新、更成功的结果后，旧的人工/失败/取消记录会归档为 `superseded`；当前活动任务通过 `/api/automation/jobs` 始终返回，不会被最近历史记录挤出。

## AI 作答与追溯

- 作业、章节测验与考试共用 `services/ai/ask.ts` 的 OpenAI 兼容请求、多模态图片分组和 `ai_traces` 记录；答案规范化统一在 `services/ai/answer.ts`。
- 正常做题使用配置的模型（默认 `deepseek-flash`），请求强制开启 DeepSeek 思考模式。
- 检查答案时，图片题先由 `deepseek-flash` 转录为 LaTeX 文本并缓存到 `ai_transcriptions`，再由 `deepseek-v4-pro` 独立盲答；仅当结果与当前草稿不一致时才进行第二轮裁决。
- `ai_traces` 保存每道题的题目、选项、图片索引、模型、请求、原始输出、`reasoning_content`、usage、耗时和最终答案。
- 图片文件保存在 `data/ai-traces/media/`，数据库只保存相对路径。
- 答案不复用历史结果；缓存只用于图片转题目文字。

## 凭据与隐私

`vault.ts` 使用本机 `data/.master.key` 派生密钥，对账号、Cookie、AI Key 和通知密钥做 AES-256-GCM 加密。接口只返回“是否已配置”，不返回明文。`data/` 与截图目录默认被 `.gitignore` 排除。

## 测试

单元测试位于 `server/src/tests/`，覆盖解析器、考试入口与题面解析、章节任务点、作业题型、答案规范化、自动排程、自动化状态归档等纯逻辑。`npm run check` 会运行类型检查、测试和前端构建。
