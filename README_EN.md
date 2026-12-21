# Antigravity Web Cascade

[简体中文](README.md) · MIT License

An open-source extension for Antigravity, Magpie and agy-beautify that integrates Gemini Web, Google AI Studio and native Antigravity models into one conversation workflow.

## Preview

![Conversation overview](assets/ui-overview.png)

Native Markdown rendering with the bottom-left control dock.

<img src="assets/dock-expanded.png" alt="Expanded multi-pool dock" width="220">

The expanded dock shows Gemini Web quotas, AI Studio model rows and search toggle, and native passthrough.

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
- Unlimited tool rounds by default, with graceful wrap-up within a 600-second hook budget.
- Lightweight, anchor-verified Beautify repair after compatible updates.
- One-command installation and manifest-based rollback.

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
