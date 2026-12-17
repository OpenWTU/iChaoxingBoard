# 参与贡献

感谢你愿意改进课序。提交代码前请先确认以下事项。

## 开发环境

- Node.js `>= 22.16.0`（使用内置 `node:sqlite`）
- npm

```bash
npm ci
npm run check
```

`npm run check` 会依次运行服务端与前端类型检查、单元测试和前端构建。

## 提交前检查

1. 不提交 `data/`、`vault.enc`、`.master.key`、`study.db`、真实 Cookie、账号密码或 AI Key。
2. 不提交包含真实课程名、教师名、成绩、排名或个人信息的截图；仓库默认忽略 `docs/screenshots/`。
3. 新增解析器、自动化分支或状态流转时，尽量在 `server/src/tests/` 补充测试。
4. 保持现有 TypeScript 风格：2 空格缩进、单引号、语句末尾分号、文件末尾换行。
5. 涉及数据库结构时，在 `server/src/db.ts` 中同时提供旧库升级逻辑。
6. 提交信息使用简洁的 `feat:` / `fix:` / `docs:` / `refactor:` 前缀。

## 安全与隐私

本项目是本地优先工具，不包含对外多用户认证。不要在 Issue、PR 或截图中附带真实学习通账号、Cookie、AI Key、课程成绩或学校个人信息。发现敏感信息泄露时，请先参考 [SECURITY.md](./SECURITY.md)。

## 代码结构

服务端入口在 `server/src/index.ts`，REST API 在 `server/src/routes.ts`，学习通请求与解析在 `server/src/chaoxing/`，业务服务在 `server/src/services/`。前端是 `web/` 下的 React + Vite 应用。更完整的模块说明见 [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)。
