# Antigravity Web Cascade

[简体中文](README.md) · MIT License

An open-source extension for Antigravity, Magpie and agy-beautify that integrates Gemini Web, Google AI Studio and native Antigravity models into one conversation workflow.

## Preview

![Conversation overview](assets/ui-overview.png)

Native Markdown rendering with the bottom-left control dock.

<img src="assets/dock-expanded.png" alt="Expanded multi-pool dock" width="220">

In v0.2.3, AI Studio starts collapsed. Its single line shows the available count, the locked model and search status, or that no models are available. Click ▸ to reveal Neon, Hydrogen, Helium and the search toggle. Click ▾ to collapse. Polling preserves your choice while Web and native quotas stay visible.

The Gemini Web section displays the proxy circuit-breaker status and a countdown when a recovery time is available. The dock reads proxy status.

The installer can upgrade older docks with known anchors in place. If it reports `incompatible`, use a clean baseline for your Beautify version.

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

- Clickable Beautify multi-pool dock with model selection, quota visibility, per-model status and connection probes. Selection changes bind the current conversation only; **Set as default** writes the global default for new conversations.
- Automatic routing or strict model lock, with AI Studio search enabled by default. Both modes share admission with manual probes. Upstream failures stop the turn.
- **Per-channel concurrency and bounded continuation**: Gemini Web allows one external request and AI Studio allows two; native passthrough takes no external lease. A full channel queues locally for a short bounded poll. Each turn locks its route snapshot at dispatch, so switching routes never interrupts an in-flight turn and applies to the next message instead. Transient HTTP 502/503, network timeout, or empty-frame failures get at most two automatic continuations (default 8s, 20s) of the same inference with completed tool results preserved. Authentication failures, security challenges, and quota exhaustion still hard-stop immediately.
- **Bounded automatic fallback**: When automatic routing has executed no tools, a Web empty frame or Web-scoped cooldown, circuit, quota, or rate-limit failure can switch to at most one available AI Studio candidate. If that candidate fails, the turn stops without trying another Studio model. Authentication failures and security challenges block every channel, while a Web empty-frame cooldown does not block a manually locked Studio model.
- Native Markdown rendering of relayed responses and image attachment passthrough.
- Up to 32 tool calls and 36 inference calls per turn, with a reserved tool-free summary. History is limited to 24 messages and 36,000 characters. Tool output is limited to 8,000 characters per result, using a rolling 32,000-character window that compresses older results. The request body has a 96 KiB soft limit. Plain-text calls have a 120-second timeout, complex calls have 180 seconds, and the 1,080-second turn deadline includes 60 seconds for wrap-up. Codex tasks launch asynchronously and are awaited in bounded slices within the same turn.
- Lightweight, anchor-verified Beautify repair after compatible updates.
- One-command installation and manifest-based rollback.

## P0-B reliability improvements

- Model selection and search toggles bind the current conversation; new conversations inherit `default`. The first dispatch pins each conversation so later default changes do not affect conversations already in use. Manual probes share quota, rate-limit, and cooldown admission. A 30-second timeout gives an unknown result.
- The route file uses `default` + `sessions` with legacy flat-file compatibility. Top-level `mode` / `provider` / `model` / `search` continue to mirror the global default so older readers such as `doctor.ps1` remain compatible. Updates use atomic replacement and revision checks, and sessions are capped at 200 entries with oldest-activity pruning. An invalid route file stops routing and stays available for recovery.
- Requested and reported identities are recorded separately. Missing evidence is reported as unknown. Strict model locks require verified identity. Register known mappings in `modelAliases` or `thinkingTwins`, using the requested model ID as the key and the reported model ID as the value. If a tool might have had side effects before the turn fails, the hook stops the turn and lists the attempted operations.
- `timeoutRetries` stays 0; bounded transient continuation uses `transientRetryDelaysMs` (default `[8000, 20000]`), and local admission queueing uses `waitForSharedAdmission`, `admissionWaitMs`, and `admissionPollMs`. The example configuration keeps `webMultiTurn: false`.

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

The local Gemini Web backend reached its per-IP hourly cap. Wait for the rolling window to release capacity before submitting a new request. Current backend settings are `per_ip_rpm=6`, `per_ip_rph=180`, `per_ip_concurrent=1`, `retry_attempts=1`, `retry_on_timeout=false`, and `proxy_cooldown_min=5`. The hook shares the same hourly limit of 180 requests. The backend manages its runtime settings. The repository installer manages the hook and dock.

### Gemini Web returns `upstream returned no content frame` or `代理都在熔断冷却中`

An empty frame or EOF means the upstream response was incomplete and its cause is unknown. The shared cooldown is 60 seconds after the first failure, five minutes after the second consecutive failure, and 15 minutes after a failed half-open request. The dock shows backend cooldown status and any available recovery time. Submit a new request once the authorized route is available.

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
