# Antigravity Web Cascade

[简体中文](README.md) · MIT License

An open-source extension for Antigravity, Magpie and agy-beautify that integrates Gemini Web, Google AI Studio and native Antigravity models into one conversation workflow.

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

Reopen Antigravity and select a model in the Beautify dock. Choose Auto for cascading, Native for passthrough, and use the search toggle for Studio. The installed `cascade_ctl.ps1` supports status, on, off, smart, strict and log.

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
