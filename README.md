# Glassmorphism for CF-Server-Monitor

把 [komari-theme-Glassmorphism](https://github.com/sanrokamlan-prog/komari-theme-Glassmorphism)（v3.5.0）移植到 [CF-Server-Monitor](https://github.com/huilang-me/CF-Server-Monitor)（CF 探针）上的毛玻璃主题。界面、卡片、地球、图表和首页工具沿用原主题，数据层改成调用 CF 探针公开的主题 API。

![preview](docs/preview.png)

## 安装

CF 探针只读取主题仓库某个提交下的 `index.html` 和 `assets/`，所以需要先构建：

1. 在 GitHub 新建一个仓库，把本目录全部推到 `main` 分支。
2. 打开仓库的 **Actions** 页面，等待 `Build CFSM theme` 跑完。它会把构建产物（只有 `index.html` 和 `assets/`）强制推送到 `theme-dist` 分支，并在运行摘要里给出主题地址。
3. 登录 CF 探针后台 → 外观 / 主题商店 → **自定义主题 URL**，填入：

   ```text
   https://github.com/<你的用户名>/<仓库名>/tree/<theme-dist 分支最新提交的 40 位 SHA>
   ```

   用完整 SHA 不会被 Worker 长时间缓存。用分支地址（`/tree/theme-dist`）也可以，但更新后最长约 1 小时内可能还是旧文件。
4. 应用后访问首页即可。点页头的「主题设置」图标或打开 `/#/settings` 调整主题。

> 不能用 `main` 分支的地址。`main` 只有源码，没有构建产物，页面会是黑屏。

## 主题设置

- 设置页是 `/#/settings`，保留了原主题的 56 项设置（去掉了 Komari 专用的项，新增「REST 回落刷新间隔」）。改动会立刻预览。
- **仅保存到此浏览器**：只对当前浏览器生效，访客也能用。
- **保存到 CF 探针后端**：写入 `POST /api/theme_options`，所有访客都会生效。需要先在同一浏览器登录 CF 探针后台（`/admin#/admin`）。
- 未设置「默认主题模式」和「状态页语言」时，会跟随 CF 探针后台的默认外观和默认语言。

## 移植对照

| 原主题（Komari） | 现在（CF 探针） |
| --- | --- |
| RPC2 `getNodes` / `getNodesLatestStatus` | `GET /api/servers`（首页）、`GET /api/server?id=`（详情页） |
| RPC WebSocket + 轮询 | `WS /api/ws`：首页 `subscribe=all` 后发送 ids，详情页 `subscribe=<id>`；WebSocket 不可用时才回落到 REST 轮询（默认 30 秒） |
| Metric Store / `getRecords` | `GET /api/history/all`（负载 + 延迟/丢包同一次请求，按 id 和时长缓存 60 秒） |
| Ping 任务 | CF 探针的 8 个探测目标：1 电信、2 联通、3 移动、4 BGP、5–8 自定义节点 1–4（名称取自后台） |
| 节点卡片延迟条 | 使用 `/api/servers` 自带的 2 小时延迟窗口，不会每张卡片单独请求历史 |
| 后台主题配置表单 | 主题内置设置页 `/#/settings` + `theme_options` |
| `/admin` 后台入口 | `/admin#/admin`（由 CF 探针内置主题接管） |
| 页脚 Powered by Komari | Powered by CF-Server-Monitor（悬停显示 Workers 版本） |
| 国旗 `/images/flags/` | CF 探针自带 `/flags/<code>.svg` |
| 路由 `/`、`/instance/:id` | `/#/`、`/#/server/:id`（旧的 `/#/instance/:id` 会自动跳转） |

另外还做了这些适配：

- **Turnstile**：站点开启人机验证时会弹出验证，通过后缓存 `X-Turnstile-Verified` 凭证（1 小时）。
- **私有站点**：未登录时显示提示和登录按钮，不会静默跳转。
- **页面隐藏时断开 WebSocket**，回到前台先补一次 REST 再恢复实时推送。
- **`frontend_ws_timeout_minutes`**：到时自动断开，提示访客手动「继续实时更新」。
- **单位换算**：内存/硬盘 MB → 字节，流量上限 GB → 字节，计费周期（month/quarter/year…）→ 天数，价格 `0`/`-1` → 免费，标签逗号分隔 → 原主题的分号格式。

## 已知差异

- 历史最多 7 天，未登录访客最多 24 小时（CF 探针接口限制）。原主题的 15 天、30 天视图会自动隐藏。
- CF 探针公开接口不返回节点 IP 和温度，所以「IP 定位」按地区代码显示，温度不显示。
- 流量相关数字用的是 CF 探针的**月流量**（按重置日统计），不是开机累计流量。
- 首页工具里的「审计日志」和访客审计已移除，CF 探针没有对应的公开接口。其他工具（对比、拓扑、性价比、健康、导出）保留，拓扑/性价比/健康/导出需要登录。
- 多个 `apiBase`（多站聚合）只使用第一个地址。
- 「健康摘要」「磁盘预测」需要逐台拉取历史，节点很多时会消耗较多 Workers 请求，默认都需要登录才能用。

## 本地开发

```bash
bun install
VITE_API_TARGET=https://你的-worker-域名 bun run dev
```

开发服务器会把 `/api`（含 WebSocket）和 `/flags` 代理到你的 CF 探针 Worker。私有站点需要先在 Worker 上登录，或把本地地址加入 `CORS_ALLOWED_ORIGINS`。

```bash
bun run build        # 类型检查 + 构建，产物在 dist/
bun run build-only   # 只构建
```

## 代码结构（与原主题的差异）

```
src/utils/cfsm.ts            CF 探针 API 客户端、Turnstile、数据转换（核心）
src/utils/cfsmRealtime.ts    /api/ws 实时推送
src/utils/init.ts            启动、页面焦点、轮询回落
src/utils/rpc.ts             保留原 Komari 类型和方法名，内部全部改走 cfsm.ts
src/utils/api.ts             同上（登录状态、站点配置、主题配置保存）
src/services/theme-overrides.service.ts  后端配置 / 浏览器覆盖的合并
src/constants/themeSettingsSchema.ts     设置项定义（移植自原主题的 komari-theme.json）
src/views/ThemeSettings.vue  设置页
public/assets/images/        主题自带图片（系统图标、地球贴图、默认背景）
```

## 许可

MIT。原主题版权归原作者所有，见 [LICENSE](LICENSE) 与 [THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt)。
