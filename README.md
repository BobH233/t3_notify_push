# t3_notify_push

自托管的 **T3 Code** 手机实时推送系统（免 Apple Developer 账号）。当 T3 Code 的任意会话**完成任务**、**请求审批**、**等待用户输入 / 密钥**或**报错中断**时，通过 iOS / Android 主屏幕 PWA（Web Push）推送通知到手机；点击通知直接通过 `t3code://threads/<environmentId>/<threadId>` 跳转到 App Store 正版 T3 Code 对应的具体对话。

## 架构概览

```text
Mac / Docker T3 Code Server(s)
        │  GET /api/orchestration/shell (OAuth Bearer, scope=orchestration:read)
        ▼
  watcher/ (Mac 本机守护进程 / LaunchAgent)
        │  POST /api/notify (X-Admin-Token)
        ▼
  push-server/ (NAS / 公网 Docker + HTTPS Nginx)
        │  Web Push (VAPID -> Apple / FCM Push Service)
        ▼
  手机主屏幕 PWA ("T3 Push")
        │  点击通知 -> t3code://threads/<environmentId>/<threadId>
        ▼
  T3 Code 手机 App（直达对应环境的具体对话）
```

## 目录结构

- `push-server/`：部署在公网服务器或 NAS Docker 的 Web Push + PWA 服务（Node.js 22，仅依赖 `web-push`，含 `Dockerfile`、`docker-compose.yml`、iOS 主屏幕安装引导与深链落地页）。
- `watcher/`：运行在 Mac 本机的零依赖 T3 Code 事件监听守护进程（Node.js 20+ ESM，支持同时监听 Mac 本机 T3 和 Docker 远程 T3，含 macOS LaunchAgent 一键安装脚本）。

---

## 快速部署

### 1. 部署 `push-server`（NAS / 公网 Docker）

```bash
cd push-server
cp .env.example .env
# 生成 ADMIN_TOKEN 填入 .env
openssl rand -hex 32
```

启动容器（默认映射宿主机 `18765` 端口，可在 `.env` 中通过 `HOST_PORT` 调整）：

```bash
docker compose up -d --build
```

配置 HTTPS Nginx 反代（iOS Web Push 必须走 HTTPS）：

```nginx
server {
    listen 443 ssl http2;
    server_name t3push.example.com;

    ssl_certificate /path/to/fullchain.pem;
    ssl_certificate_key /path/to/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:18765;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
    }
}
```

### 2. 手机订阅推送（iOS）

1. 用 iPhone **Safari** 打开 `https://t3push.example.com`。
2. 点击底部**分享按钮 → 添加到主屏幕**。
3. 从桌面打开 **T3 Push** 图标，点击 **开启通知** 并允许系统通知权限。

### 3. 配置并启动 Mac 监听守护进程 (`watcher`)

```bash
cd watcher

# 1) 配置公网推送服务地址与 ADMIN_TOKEN
node src/cli.mjs configure-push --url https://t3push.example.com --token "<你的 ADMIN_TOKEN>"

# 2) 配对本机 Mac T3 Code（动态读取 server-runtime.json，重启换端口自动感知）
# 先用 `t3 auth pairing create --ttl 5m` 或 `t3 pair` 生成一次性配对 token
node src/cli.mjs pair --name "Mac T3" --runtime-file ~/.t3/userdata/server-runtime.json --token-stdin

# 3) （可选）配对其他 T3 环境（例如本机转发的 Claude Docker）
node src/cli.mjs pair --name "Claude Docker" --url http://127.0.0.1:17831 --token-stdin

# 4) 检查状态 & 发送一条测试推送
node src/cli.mjs status
node src/cli.mjs test-push

# 5) 安装为 macOS 后台 LaunchAgent（开机自启 + 异常自动拉起）
./scripts/install-launchagent.sh
```

---

## 运行测试

```bash
(cd push-server && npm test)
(cd watcher && npm test)
```

## License

MIT
