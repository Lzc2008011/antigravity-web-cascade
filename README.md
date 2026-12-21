# Antigravity Web Cascade

[English](README_EN.md) · MIT License

基于 Antigravity、Magpie 与 agy-beautify 的开源扩展，将 Gemini Web、Google AI Studio 和 Antigravity 原生模型接入同一个对话工作流。通过本地 Hook 接力路由和 Beautify 左下角控制台，实现模型选择、额度查看、连接探测与原生对话渲染。

## 界面预览

![主对话界面总览](assets/ui-overview.png)

原生 Markdown 渲染与左下角控制台联动。

<img src="assets/dock-expanded.png" alt="展开后的多池控制台" width="220">

展开后的控制台展示 Gemini Web 额度、AI Studio 模型横框与联网开关，以及原生剩余直通。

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
    W --> H
    S --> H
    H --> V[原生 Markdown 渲染]
    M --> D
    H --> P[Beautify 增量补丁与自动修复]
```

## 核心功能

- **可点击多池控制台**：在 Beautify 左下角选择 Web、Studio 或原生模型，展开查看各池状态，收起时显示当前目标。
- **逐模型状态与测连**：Web 展示 Magpie 提供的实际额度百分比；Studio 按模型展示可用、冷却、测连及异常状态，仅显示已有数据。
- **联网开关**：默认开启，控制 AI Studio 是否选择带有 `-search` 后缀的模型。
- **严格模型锁定**：锁定后仅调用所选渠道和模型，遇到限流或连接失败时提示原因。自动模式按 Web → Studio Neon → Studio Helium → Studio Hydrogen → 原生模型的顺序接力，并跳过冷却节点。
- **原生 Markdown 接力渲染**：外部回复直接呈现在 Antigravity 对话中。
- **图片透传**：支持本轮 JPEG、PNG、WebP 附件与明确指定的本地图片，通过 `view_image` 工具获取图像。
- **多轮本地工具**：默认 `maxToolRounds: 0`，取消固定轮次上限；单轮请求仍受 600 秒 Hook 超时约束，内部约 560 秒开始收尾。
- **轻量自动修复**：Hook 检查 Beautify 补丁标记，兼容的更新经锚点检查、语法校验和备份后重新应用。
- **一键安装与回滚**：可预览变更，保留已有配置及路由选择，并按本地备份清单恢复。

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

在用户配置目录中编辑 `web_cascade_config.json` 可调整网关、历史长度、工具调用与自动修复。将 `enableLocalTools` 设为 `false` 可关闭本地工具；将 `autoRepairBeautify` 设为 `false` 可关闭自动修复。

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
