# 配置与部署

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | 监听地址；不要直接暴露到公网 |
| `PORT` | `8787` | HTTP 端口 |
| `STUDY_DATA_DIR` | `<项目>/data` | SQLite、凭据库、AI 图片与日志目录 |

项目不会自动加载 `.env` 文件，请通过 shell、systemd 或容器环境变量注入。

## 本地运行

```bash
npm ci
npm run check
./start.sh
```

或：

```bash
npm run build
npm run start -w server
```

## systemd 示例

```ini
[Unit]
Description=Chaoxing Study Dashboard
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/chaoxing-study-dashboard
Environment=HOST=127.0.0.1
Environment=PORT=8787
Environment=STUDY_DATA_DIR=/var/lib/study-dashboard
ExecStart=/usr/bin/npm run start -w server
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

`/var/lib/study-dashboard` 需要只允许运行用户读写。远程访问应放在 HTTPS 反向代理和认证之后。

## 备份

至少备份 `study.db`（含 WAL 时一并备份）、`vault.enc` 与 `.master.key`。后两者分开存放，避免一份备份同时泄露密文和主密钥。
