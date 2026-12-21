# Antigravity Web Cascade

[简体中文](README.md) · MIT License

An open-source extension for Antigravity, Magpie and agy-beautify that integrates Gemini Web, Google AI Studio and native Antigravity models into one conversation workflow.

## Preview

![Conversation overview](assets/ui-overview.png)

Native Markdown rendering with the bottom-left control dock.

<img src="assets/dock-expanded.png" alt="Expanded multi-pool dock" width="220">

In v0.2.3, AI Studio starts collapsed. Its single line shows the available count, the locked model and search status, or that no models are available. Click ▸ to reveal Neon, Hydrogen, Helium and the search toggle. Click ▾ to collapse. Polling preserves your choice while Web and native quotas stay visible.

Since v0.2.4, a Gemini Web circuit-breaker cooldown shows a live countdown and recovery time in the Web section, with a compact **Reset proxy** button beside it. Residual failure counts appear as a compact hint. Healthy state adds no dock height. Resetting calls only the local Gemini Web backend, leaves the current route mode and locked model unchanged, and never returns admin credentials to the frontend.

If you already have an older dock, restore the clean files for your Beautify version before installing. The patcher will not overlay an older dock.

## Architecture

```mermaid
flowchart TD
    A[Antigravity conversation] --> H[PreInvocation Hook]
    D[Beautify multi-pool dock] --> R[Local route state]
    R --> H
    H --> M[Magpie local gateway]
    M --> W[Gemini Web]
    M --> S[AI Studio]
    H --> N[Antigravity native models]
    H --> B[On-demand MCP bridge]
    B --> L[Allowlisted local stdio MCP servers]
    N --> O[Host-managed OAuth MCP servers]
    W --> H
    S --> H
    H --> V[Native Markdown rendering]
    M --> D
    H --> P[Beautify incremental patches and auto-repair]
```

## Features

- Clickable Beautify multi-pool dock with model selection, quota visibility, per-model status and connection probes.
- Automatic cascade or strict model lock, with AI Studio search enabled by default.
- Native Markdown rendering of relayed responses and image attachment passthrough.
- Unlimited tool rounds by default, Gemini Web tool output sanitization with a 6,000-character default limit controlled by `webMaxToolOutputChars`, a 180-second single request timeout, one in-place retry for a pure timeout or transient disconnect, and graceful wrap-up within a 600-second hook budget.
- Lightweight, anchor-verified Beautify repair after compatible updates.
- One-command installation and manifest-based rollback.

## Reliability improvements in v0.2.2

- Separates Gemini Web proxy-circuit cooldowns from upstream empty-frame or EOF refusals. Neither is retried in place, so the hook does not keep increasing proxy failure counts.
- Removes ANSI sequences and control characters from Gemini Web tool output and limits each result to 6,000 characters by default. AI Studio and other providers remain unchanged.

## Reliability improvements in v0.2.1

- Distinguishes local RPH, RPM, account or model quota limits and real `Retry-After` values. Missing recovery times no longer produce a countdown.
- Read-only commands and MCP queries do not participate in write-repeat detection. The first two duplicate writes receive a skip message; three consecutive repeats stop the turn.
- Beautify probes merge in-flight requests and reuse results for 10 seconds. Cooldowns without a timestamp show their reason directly.
- Strict lock mode returns promptly during a valid cooldown without sending a request. The manual Probe button still forces a new check.

## Requirements and installation

Windows, PowerShell 5.1+, Node.js 22+, Antigravity, a compatible installation of agy-beautify, and a configured Magpie gateway (default `127.0.0.1:3425`).

From the repository root:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1 -DryRun
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1
```

The installer resolves the current user profile, merges the hook registration, preserves existing Cascade configuration and route state, and backs up replaced files. Use `-ForceConfig` to reset the Cascade configuration. Use `-OnlyBeautify` or `-SkipBeautify` for partial installation.

| Parameter | Purpose |
| --- | --- |
| `-DryRun` | Preview file changes and patch anchor compatibility |
| `-ForceConfig` | Replace existing Cascade configuration with the example |
| `-OnlyBeautify` | Apply only the Beautify patch |
| `-SkipBeautify` | Install only the hook, configuration and auto-repair files |
| `-NoAutoRepair` | Disable auto-repair when creating or replacing configuration |
| `-ConfigRoot`, `-HubDir`, `-BackupRoot` | Specify installation, plugin and backup directories |

Reopen Antigravity and select a model in the Beautify dock. Choose Auto for cascading, Native for passthrough, and use the search toggle for Studio. The installed `cascade_ctl.ps1` supports status, on, off, smart, strict and log.

## Diagnostics

Check the runtime, hook registration, configuration, repair files, Magpie gateway and Beautify patch compatibility:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\doctor.ps1
```

Diagnostics use read-only checks and a patch dry-run. The exit code is 1 if any check fails, otherwise 0.

## Local MCP bridge (v0.2.0)

The hook exposes two tools to external models. Use `mcp_list_tools` to list available servers, then supply a `server` and optional `query` to inspect tools and their input schemas. Use `mcp_call_tool` to run a tool with the selected arguments. The hook starts local processes on demand and closes them at the end of the turn. Host-managed OAuth and HTTP servers stay on the native side.

The [example](config/web_cascade_config.example.json) sets `mcpBridge.enabled` to true and leaves `allowedServers` empty. No MCP tools are exposed until a local server is allowed and available. Upgrades preserve existing settings. Merge the example's `mcpBridge` and desired `nativeToolKeywords` into your profile's `.gemini\config\web_cascade_config.json` and keep `enableLocalTools` enabled.

| Setting | Behavior |
| --- | --- |
| `configPath`, `servers` | An empty path reads `mcpServers` from the config directory's `mcp_config.json`. Relative paths resolve from the hook directory. Inline entries replace entire definitions with the same name. |
| `allowedServers`, `toolFilters` | Allow local servers by name. Per-server filters such as `{"local":{"allow":["lookup"],"deny":["delete"]}}` apply to both listing and calling. Deny takes precedence. |
| `env`, `requiredEnv` | Server environment values support `${ENV_VAR}` expansion. A missing or blank required value excludes that server from discovery, calls and trigger matching. |
| `triggers` | Map server names to phrases. In smart mode, available servers' triggers take precedence over `nativeToolKeywords`, ignoring case and whitespace. Native lock, explicit prefixes such as `/native` and slash commands have priority. |
| `timeoutMs`, `maxOutputChars`, `cacheTtlMs` | Defaults are 30 seconds per request, 20,000 characters per call result and 10 minutes for the tool catalog in `scripts/.mcp-tools-cache.json`. |

### Optional Notion example

1. Follow the [Notion MCP Server instructions](https://github.com/makenotion/notion-mcp-server#installation) to create an integration and share the required content. Set `NOTION_TOKEN` in the environment inherited by Antigravity and restart the app. Keep the literal `"${NOTION_TOKEN}"` placeholder in the configuration.
2. Use the example's `servers.notion` and add `notion` to `allowedServers`. The Windows example runs `npx -y @notionhq/notion-mcp-server` via `cmd.exe`. First use may download the package.
3. Try `查 Notion` in smart mode. With an available local server the trigger selects the bridge. Without allowlisting or the required token the example keyword selects native handling, where `notion_notion` depends on the host's OAuth authorization. Triggers select a route and never execute a tool by themselves.

Run the offline test from the repository root. It uses a temporary directory and a mock stdio server, with no credentials required. Doctor reports bridge settings and counts without starting or authenticating servers.

```powershell
node .\tests\test_mcp_bridge.mjs
node .\tests\test_reliability.mjs
```

## Troubleshooting

### Gemini Web returns `ip_slot_full: rph limit reached`

This means the local Gemini Web backend reached its per-IP hourly request cap. The account can still have quota. The defaults are 5 concurrent requests, 30 RPM and 80 RPH. In `@dorokuma/magpie-gemini-web` 0.23.0 or newer, adjust them in Magpie's options or use the official CLI:

```powershell
magpie plugin options @dorokuma/magpie-gemini-web '{"per_ip_concurrent":5,"per_ip_rpm":30,"per_ip_rph":180}'
```

The managed backend persists `per_ip_*` settings and hot-syncs them through its official admin API without a restart. The legacy unscoped `magpie-gemini-web` package does not recognize these options. Remove it in the Magpie plugin market and install the scoped package; existing backend data, accounts and credentials are preserved. With the legacy package, editing the config file usually requires a backend restart and can be overridden by the runtime settings stored in the database.

### Gemini Web returns `upstream returned no content frame` or `代理都在熔断冷却中`

`upstream returned no content frame` and `StreamGenerate ... EOF` mean that the upstream web client returned an empty frame or disconnected. A long context combined with large tool logs makes a web refusal more likely; this does not mean the account quota is exhausted. The hook stops immediately without retrying in place, preventing additional proxy `fail_count` increments from triggering a circuit breaker. Run `/compact` to reduce the context, shorten tool logs, or switch models before retrying.

`代理都在熔断冷却中`, `all proxies ... cooldown`, or `proxy ... circuit` means the local Gemini Web proxy is in circuit-breaker cooldown. Repeated upstream empty frames or network interruptions usually cause this state, which is also separate from account quota. The hook reads the local admin API and calculates the real recovery time as `last_used + proxy_cooldown_min`. The **Reset proxy** button in the bottom-left dock immediately clears the failure score and restores the proxy without changing the route mode or locked model.

For a single-proxy deployment, use `retry_attempts=1` and `proxy_cooldown_min=1`. One client request can then record at most one proxy failure instead of letting internal retries push the only proxy across the breaker threshold. The shorter cooldown provides a faster recovery check. Hot-update these values through the Gemini Web backend's official admin API. The admin URL defaults to `http://127.0.0.1:8083`; an optional loopback-only `geminiWebAdminUrl` setting is supported. The hook and Beautify read the runtime user profile's local admin credential at call time and quietly fall back when the API is unavailable.

## Rollback

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\rollback.ps1 -DryRun
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\rollback.ps1
```

Use `-BackupDir` to select a particular backup. To check patch compatibility, run `node .\scripts\beautify_patch.mjs --apply --dry-run`.

## Roadmap and credits

Future work includes upstream compatibility coverage, improved configuration and routing diagnostics, offline integration tests and cross-platform support.

Thanks to Antigravity, Magpie and agy-beautify. This repository contains the Cascade hook and incremental patches; upstream plugin files are supplied by the user's own installation.

For personal technical research and workflow automation. Follow provider terms and authorization requirements. External requests may transmit conversation content, images and tool results, and enabled local tools can perform file and command operations. See [MIT License](LICENSE).
