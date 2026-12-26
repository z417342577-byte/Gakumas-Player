# Gakumas 私有云部署说明

这套部署把 Gakumas、Irodori-TTS、OBS 和同步数据都留在运行服务的 PC 上，手机通过同一个 tailnet 内的 HTTPS 地址访问。不要把 Tailscale Funnel 打开。

## 1. 启动参数

在启动 `server.mjs` 前设置：

```powershell
$env:GAKUMAS_PUBLIC_ORIGIN = 'https://gakumas.<tailnet>.ts.net'
$env:GAKUMAS_ALLOWED_TAILSCALE_USER = 'your-account@example.com'
$env:GAKUMAS_SYNC_DATA_DIR = 'D:\gakumas\data\sync'
node server.mjs
```

`GAKUMAS_ALLOWED_TAILSCALE_USER` 可以填写多个账号，用逗号分隔。它对应 Tailscale Serve 转发的 `Tailscale-User-Login`。不设置该变量时，只依赖 tailnet 网络隔离；建议始终设置。

`server.mjs` 继续只监听 `127.0.0.1:4173`。手机不能直接访问 `127.0.0.1`，需要通过 Tailscale Serve 的 HTTPS 地址访问。

## 2. Tailscale Serve

在当前 Tailscale 客户端中把 HTTPS 入口转发到本机播放器：

```powershell
tailscale serve --bg 4173
```

查看状态：

```powershell
tailscale serve status
```

关闭入口：

```powershell
tailscale serve reset
```

不同旧版本 Tailscale 的 Serve 命令可能不同，请以本机 `tailscale serve --help` 和官方文档为准。

## 3. 从旧地址迁入数据

浏览器按 Origin 隔离本地存储，`http://127.0.0.1:4173` 和 Tailscale 的 `https://...ts.net` 是两个不同 Origin。升级后第一次迁移时：

1. 在 PC 上启动新版服务。
2. 打开一次 `http://127.0.0.1:4173`，并打开一次 `sandbox-home.html`，让设置、Irodori 音色、制作人档案、聊天记忆、自由沙盒和当前育成首次上传到私有云。
3. 重新加载 `https://gakumas.<tailnet>.ts.net/gakumas-player.html`，同步客户端会从 PC 同步服务拉取数据。
4. 手机安装 Tailscale，登录同一个 tailnet，打开相同 HTTPS 地址，再通过浏览器菜单“添加到主屏幕”安装 PWA。

`http://127.0.0.1:4173` 继续保留给本机应急和 OBS Browser Source 使用。

## 4. 育成多存档

从播放器首页点击“日常沙盒”时，会始终进入初始选择页。选择“育成模式”后可以使用：

- **开始育成**：创建一个新的云端育成记录，不覆盖历史记录。
- **载入育成**：读取云端列表并载入所选历史育成。
- **删除育成**：打开多选列表删除云端历史育成；删除当前育成会先额外确认，并清理本机当前进度。
- **导入育成存档 (.json)**：导入本地完整 JSON，并将其作为新的云端育成保存。

当前正在游玩的育成会在行动、对话和页面切到后台时自动同步。另一台设备修改了同一条育成时，会弹出冲突选择，不会静默覆盖。

## 5. 云端文件位置

默认数据目录为 `D:\gakumas\data\sync`，也可以通过 `GAKUMAS_SYNC_DATA_DIR` 改到其他位置：

```text
D:\gakumas\data\sync\
├─ default.json                    # 设置、Irodori 配置、制作人档案、冲突记录
├─ default.backup.json             # 上一版本
├─ chat-memory.json                # 普通聊天记忆和删除墓碑
├─ free-sandbox.json               # 自由沙盒状态
├─ produce-saves\
│  ├─ index.json                   # 育成存档摘要列表
│  ├─ saves\<saveId>.json          # 完整育成存档
│  └─ deleted\<saveId>.json        # 删除墓碑
└─ backups\                        # 最近若干版本的自动备份
```

`data` 目录已加入 `.gitignore`，服务端也会拒绝通过静态文件 URL 读取 `/data/...`。

## 6. 安全与限制

- API Key、Fish TTS Key 等密钥默认只保留在各设备浏览器中，不会随设置快照上传。
- R2 中的模型、背景和 Live 资源不会重复同步，仍由各设备按需加载。
- `/api/sync`、Irodori 和 OBS 接口只允许本机地址或配置的私有云 Origin。
- 不要通过局域网 HTTP 或公网 Funnel 暴露需要密钥的接口。
- 自定义背景图片等大文件对象同步暂未纳入本版本。
