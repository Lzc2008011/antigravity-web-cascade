# Antigravity Web Cascade

[English](README_EN.md) · MIT License

基于 Antigravity、Magpie 与 agy-beautify 的开源扩展，将 Gemini Web、Google AI Studio 和 Antigravity 原生模型接入同一个对话工作流。通过本地 Hook 接力路由和 Beautify 左下角控制台，实现模型选择、额度查看、连接探测与原生对话渲染。

## 界面预览

![主对话界面总览](assets/ui-overview.png)

原生 Markdown 渲染与左下角控制台联动。

<img src="assets/dock-expanded.png" alt="展开后的多池控制台" width="220">

从 v0.2.3 起，AI Studio 默认收成一行，显示可用数量、锁定模型与联网状态，或「无可用」。点击 ▸ 展开 Neon、Hydrogen、Helium 和联网开关，再点 ▾ 收起。轮询刷新会保留当前选择，Gemini Web 额度和原生剩余区始终可见。

Gemini Web 代理熔断时，Web 区显示倒计时和恢复时刻。有残留失败分时显示提示。面板仅查询代理状态。

安装器可就地升级具有已知锚点的旧版控制台。遇到 `incompatible` 时，可使用对应 Beautify 版本的干净基线。

## 架构

```mermaid
flowchart TD
    A[Antigravity 对话] --> H[PreInvocation Hook]
    D[Beautify 多池控制台] --> R[本地路由状态]
    R --> H
    H --> M[Magpie 本地网关]
    M --> W[Gemini Web]
    M --> S[AI Studio]
    H --> N[Antigravity 原生模型]
    H --> B[MCP 按需桥接]
    B --> L[白名单内的本地 stdio MCP]
    N --> O[宿主管理的 OAuth MCP]
    W --> H
    S --> H
    H --> V[原生 Markdown 渲染]
    M --> D
    H --> P[Beautify 增量补丁与自动修复]
```

## 核心功能

- **可点击多池控制台**：在 Beautify 左下角选择 Web、Studio 或原生模型，展开查看各池状态，收起时显示当前目标。选择默认只绑定当前会话；「设为默认」写入全局默认，供新会话继承。
- **逐模型状态与测连**：Web 展示 Magpie 提供的实际额度百分比；Studio 按模型展示可用、冷却、测连及异常状态，仅显示已有数据。
- **联网开关**：默认开启，控制 AI Studio 是否选择带有 `-search` 后缀的模型。
- **路由与冷却**：严格锁定只调用选定模型，自动模式使用当轮主路由。两种模式和手动测连共享冷却与请求限制。上游失败会中止当轮。
- **按通道并发与有限续接**：Gemini Web 并发 1、AI Studio 并发 2，原生直通不占外部锁；槽位满时本地短时轮询等待。每轮在发车时锁定路由快照，在途任务不会因切换路由而中断，路由变更对下一条消息生效。单步 HTTP 502/503、网络超时或偶发空帧最多自动续接 2 次（默认 8s、20s），只重发失败推理并保留已完成工具结果；鉴权、安全挑战和配额耗尽立即硬停。
- **有限自动回退**：尚未执行工具的自动轮次中，Web 空帧或 Web 专属的冷却、熔断、配额与速率失败最多切换到一个可用的 AI Studio 候选；候选失败即中止，不遍历其他 Studio 模型。认证失败和安全挑战阻断全部通道；Web 空帧冷却不影响手动锁定的 Studio。
- **原生 Markdown 接力渲染**：外部回复直接呈现在 Antigravity 对话中。
- **图片透传**：支持本轮 JPEG、PNG、WebP 附件与明确指定的本地图片，通过 `view_image` 工具获取图像。
- **多轮本地工具**：每轮最多 32 个工具，整轮最多 36 次推理，预留无工具收尾。历史最多 24 条、36,000 字符，单工具输出最多 8,000 字符，工具结果使用滚动 32,000 字符窗口，旧结果按需压缩并保留摘要。请求体软限 96 KiB。纯文本单次 120 秒，复杂任务单次 180 秒，整轮 1,080 秒含 60 秒收尾。Codex 委派异步启动，在同轮内分段等待实际完成。
- **轻量自动修复**：Hook 检查 Beautify 补丁标记，兼容的更新经锚点检查、语法校验和备份后重新应用。
- **一键安装与回滚**：可预览变更，保留已有配置及路由选择，并按本地备份清单恢复。

## P0-B 可靠性改进

- 模型选择和联网开关默认保存到当前会话绑定，新会话继承 `default`；首次发车会固化会话绑定，后续修改 `default` 不会影响已开始的旧会话。手动测连使用共享的限流、配额和冷却准入，30 秒超时显示结果未知。
- 路由文件采用 `default` + `sessions` 结构并兼容旧版扁平文件；顶层继续镜像全局 `mode` / `provider` / `model` / `search`，旧版 `doctor.ps1` 等读取逻辑保持兼容。更新采用原子替换并检查修订号，会话记录超过 200 条时按最近活跃时间裁剪。路由文件损坏时停止接力，原文件留供恢复。
- 请求和网关报告的模型身份分开记录。缺少证据时标为未知，严格锁定要求身份验证通过。用 `modelAliases` 或 `thinkingTwins` 登记已知映射，键为请求模型 ID，值为对应的报告模型 ID。副作用工具尝试执行后发生异常时，本轮终止并列出需要核对的操作。

## 环境要求

- Windows，PowerShell 5.1 或更新版本，Node.js 22+（在 PATH 中）。
- 已安装、可用的 Antigravity 和支持当前补丁锚点的 agy-beautify。
- 已配置 Magpie 本地网关，默认监听 `127.0.0.1:3425`，并具有可用的 Gemini Web / AI Studio 渠道。

模型 ID、额度字段及 Beautify 内部结构可能随上游版本变化。安装前先预览兼容性。

## 安装

下载或克隆本仓库，在仓库根目录打开 PowerShell。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1 -DryRun
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1
```

默认安装到当前用户的 `.gemini\config`，安装器动态生成 Hook 路径，并保留其他 Hook 注册项。已有 `web_cascade_config.json` 与路由状态默认保留。所有被替换的文件先备份至配置目录下的 `backups`，Beautify 补丁直接作用于本机已安装的插件。

| 参数 | 用途 |
| --- | --- |
| `-DryRun` | 预览文件变更和补丁锚点匹配情况 |
| `-ForceConfig` | 使用示例配置替换已有 Cascade 配置 |
| `-OnlyBeautify` | 仅应用 Beautify 补丁 |
| `-SkipBeautify` | 仅安装 Hook、配置和自动修复素材 |
| `-NoAutoRepair` | 新建或强制替换配置时关闭自动修复 |
| `-ConfigRoot`、`-HubDir`、`-BackupRoot` | 指定安装、插件及备份目录 |

安装后重新打开 Antigravity 窗口，展开左下角 Beautify 控制台。

## 环境自检

安装后可检查运行环境、Hook 注册、配置、自动修复素材、Magpie 网关及 Beautify 补丁兼容性：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\doctor.ps1
```

自检仅执行读取和补丁 dry-run。有 FAIL 时退出码为 1，其余情况为 0。

## 使用

点击模型即可锁定，点击「测连」探测连接，选择「自动」恢复接力，选择「原生剩余」恢复原生直通。输入 `/native` 可请求原生处理。搜索开关作用于 Studio 模型。

```powershell
$ctl = Join-Path $env:USERPROFILE '.gemini\config\scripts\cascade_ctl.ps1'
& $ctl status
& $ctl off
& $ctl on
& $ctl smart
& $ctl strict
& $ctl log
```

在用户配置目录中编辑 `web_cascade_config.json` 可调整网关和历史等设置。将 `enableLocalTools` 设为 `false` 可关闭本地工具，将 `autoRepairBeautify` 设为 `false` 可关闭自动修复。`timeoutRetries` 保持 0；瞬时故障续接由 `transientRetryDelaysMs` 控制（默认 `[8000, 20000]`），并发排队由 `waitForSharedAdmission`、`admissionWaitMs` 和 `admissionPollMs` 控制。示例配置保持 `webMultiTurn: false`。

## 本地 MCP 桥接（v0.2.0）

Hook 向外部模型提供两个工具。用 `mcp_list_tools` 列出可用服务，指定 `server` 后查看工具名与参数，可用 `query` 筛选。用 `mcp_call_tool` 传入服务名、工具名和参数。Hook 按需启动本地子进程，在本轮结束时关闭。HTTP 和宿主管理的 OAuth 服务交给原生模型处理。

[示例配置](config/web_cascade_config.example.json) 启用了 `mcpBridge.enabled`，但 `allowedServers` 默认为空，此时不会提供 MCP 工具。升级时安装器保留已有配置。要启用桥接，请将示例中的 `mcpBridge` 和所需的 `nativeToolKeywords` 合并到用户目录下的 `.gemini\config\web_cascade_config.json`，保持 `enableLocalTools` 开启。

| 配置 | 作用 |
| --- | --- |
| `configPath`、`servers` | 留空路径时读取配置目录下 `mcp_config.json` 的 `mcpServers`。相对路径从 Hook 所在目录解析。内联 `servers` 整项覆盖同名定义。 |
| `allowedServers`、`toolFilters` | 只允许列出的本地服务。例如 `{"local":{"allow":["lookup"],"deny":["delete"]}}`。发现和调用都执行过滤，拒绝规则优先。 |
| `env`、`requiredEnv` | 每个服务的 `env` 支持 `${ENV_VAR}`。必需变量缺失或为空时，该服务不参与工具发现、调用和触发词匹配。 |
| `triggers` | 按服务名配置短语数组。在 smart 模式下，可用服务的触发词优先于 `nativeToolKeywords`，忽略空白和大小写。原生锁定、`/native` 等显式前缀和斜杠命令优先。 |
| `timeoutMs`、`maxOutputChars`、`cacheTtlMs` | 默认每次请求 30 秒、单次调用结果 20,000 字符、工具目录缓存 10 分钟。缓存保存在 `scripts/.mcp-tools-cache.json`。 |

### 可选示例 · Notion

1. 按 [Notion MCP Server 说明](https://github.com/makenotion/notion-mcp-server#installation) 创建集成，只授权所需内容。将凭据设为启动 Antigravity 的进程可见的环境变量 `NOTION_TOKEN`，重新启动应用。配置中保留字面占位符 `"${NOTION_TOKEN}"`。
2. 使用示例里的 `servers.notion`，将 `notion` 加入 `allowedServers`。Windows 示例由 `cmd.exe` 运行 `npx -y @notionhq/notion-mcp-server`，首次调用可能需要联网下载包。
3. 在 smart 模式下输入“查 Notion”。服务可用时走桥接。未放行或缺少变量时，示例关键词让请求回到原生，能否调用 `notion_notion` 取决于宿主的 OAuth 授权。触发词只决定路由，不会自动执行工具。

运行离线测试只需 Node.js。测试使用临时目录和模拟 stdio 服务，无需真实令牌。自检脚本只报告桥接开关和配置数量，无法验证真实服务的授权。

```powershell
node .\tests\test_mcp_bridge.mjs
node .\tests\test_reliability.mjs
```

## 故障排查

### Gemini Web 返回 `ip_slot_full: rph limit reached`

本机 Gemini Web 后端的单 IP 小时配额已经用完。请等待滚动窗口释放，再重新发起请求。当前后端参数为 `per_ip_rpm=6`、`per_ip_rph=180`、`per_ip_concurrent=1`、`retry_attempts=1`、`retry_on_timeout=false`、`proxy_cooldown_min=5`。Hook 的共享小时请求上限同为 180。由后端管理运行时配置，安装脚本管理仓库自己的 Hook 和面板文件。

### Gemini Web 返回 `upstream returned no content frame` 或 `代理都在熔断冷却中`

空帧和 EOF 表示上游未返回完整回复，具体原因未知。共享冷却依次为首次 60 秒、连续第二次 5 分钟、半开时再失败 15 分钟。面板显示后端报告的熔断状态和可计算的恢复时间。等待正常路由恢复可用后，再重新发起请求。

## 更新与回滚

```powershell
node .\scripts\beautify_patch.mjs --check
node .\scripts\beautify_patch.mjs --apply --dry-run
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\rollback.ps1 -DryRun
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\rollback.ps1
```

默认回滚最近一次可识别的备份，也可通过 `-BackupDir` 指定安装或自动修复备份。若返回 `incompatible`，查看补丁器输出的 `reason`，等待适配对应 Beautify 版本。

## 路线图

- 支持更多上游版本，维护补丁兼容性矩阵。
- 完善模型探测、路由诊断与配置界面。
- 增加离线集成测试和可复用的安装测试夹具。
- 探索跨平台支持及更多可配置模型池。

## 致谢与许可

感谢 Antigravity 提供对话工作环境、Magpie 提供本地模型网关与额度信息，以及 agy-beautify 提供界面扩展基础。本仓库提供独立 Hook 和增量补丁，完整的 Beautify 实现由用户自行安装。遵循 [MIT License](LICENSE)，上游版权声明保留在许可证中。

本项目用于个人技术研究与工作流自动化，属于独立社区扩展。使用者应遵守各服务的使用条款和授权范围。外部模型调用可能传输对话内容、图片及工具结果；启用本地工具时模型可能执行文件和命令操作，请仅在受信任的工作环境中使用。服务可用性及额度取决于上游。
