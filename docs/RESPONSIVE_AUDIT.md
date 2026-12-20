# 响应式验收记录

- 日期：2026-12-18
- 环境：Linux + Chromium 无头浏览器 + 本地演示数据服务（临时 `STUDY_DATA_DIR`，脱敏假数据）
- 视口：320×900、375×900、768×900、1280×900
- 路由：`/`、`/tasks`、`/courses`、`/calendar`、`/automation`、`/settings`
- 判定：`document.documentElement.scrollWidth` 与 `document.body.scrollWidth` 不得大于视口宽度 + 1px

## 结果

| 视口 | `/` | `/tasks` | `/courses` | `/calendar` | `/automation` | `/settings` |
| --- | --- | --- | --- | --- | --- | --- |
| 320 | 通过 | 通过 | 通过 | 通过 | 通过 | 通过 |
| 375 | 通过 | 通过 | 通过 | 通过 | 通过 | 通过 |
| 768 | 通过 | 通过 | 通过 | 通过 | 通过 | 通过 |
| 1280 | 通过 | 通过 | 通过 | 通过 | 通过 | 通过 |

共 24 个组合，横向溢出 **0** 项。

## 关键断点

| 断点 | 行为 |
| --- | --- |
| ≤ 1180px | 自动化状态卡改为 3 列 |
| ≤ 960px | 隐藏桌面侧边栏，启用悬浮 5 项底栏，主区留出底部安全区 |
| ≤ 720px | 页面单列、筛选条横向滚动、设置分区导航变胶囊、状态卡 2 列 |
| ≤ 380px | 页边距收紧至 12px、标题降级到 24px、底栏间距压缩、统计卡保持 2 列不溢出 |

## 说明

- 本记录覆盖布局溢出与静态可见状态；交互点击、真机 WebView、Node 24 运行时仍需真机验证（见 [REFACTOR_PLAN.md](./REFACTOR_PLAN.md) Phase 3）。
- 复测方式：以临时数据目录启动 `npm run start -w server`，用无头浏览器按上表视口与路由测量 `scrollWidth`。

## Android 真机 WebView 兼容（2026-12-20）

- 真机 OPPO PCHM10（Android 11）的系统 WebView 为 **Chromium 83.0.4103.106**，低于以下特性的支持版本：flex `gap`（84+）、`inset`（87+）、`color-mix()`（111+）、`aspect-ratio`（88+）。真机表现为课程卡片统计数字/标签粘连、排名明细挤成一团、按钮图标贴字、「我的」蒙层只盖住局部、弹层贴在左上角而不是底部。
- 修复：
  - `web/vite.config.ts` 设置 `build.target` / `build.cssTarget` 为 `chrome83`，esbuild 将 `inset` 等降级为 `top/right/bottom/left`。
  - `web/src/flexGapFallback.ts`：运行时检测 flex gap 支持；旧内核下按 `getComputedStyle` 的 row/column gap 给直接子项补 margin，支持 row/column、wrap 分行、图标+文本节点、DOM 变化后重算；现代浏览器自动跳过。
  - `web/src/styles.css` 为所有 `color-mix()` 声明补静态色值回退，为 `.qr-frame` 的 `aspect-ratio` 补 `@supports` 高度回退。
  - `web/src/App.tsx` 轮询 `/sync/status`，首次登录/后台同步结束后自动 `bump()` 刷新页面，首页不再停留在“待办 0 / 任务清空”的旧快照。
- 真机验证（2.0.2 / versionCode 4）：课程卡片与排名明细间距正常，「我的」全屏遮罩+底部弹层正常，自动化页状态卡/按钮间距正常；批量完成章节确认框、AI 设置保存通过真实点击验证；升级重启后 C语言队列自动续跑。
