param(
  [string]$ConfigRoot = (Join-Path $env:USERPROFILE ".gemini\config"),
  [string]$HubDir = "",
  [string]$BackupRoot = "",
  [switch]$DryRun,
  [switch]$OnlyBeautify,
  [switch]$SkipBeautify,
  [switch]$NoAutoRepair,
  [switch]$ForceConfig
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

$PkgRoot = Split-Path -Parent $PSScriptRoot
$SourceDir = Join-Path $PkgRoot "src"
$ExampleDir = Join-Path $PkgRoot "config"
$ConfigRoot = [IO.Path]::GetFullPath($ConfigRoot)
$PatchDir = Join-Path $PkgRoot "patches"
$PatcherScript = Join-Path $PSScriptRoot "beautify_patch.mjs"

if (-not $HubDir) {
  $HubDir = Join-Path $ConfigRoot "plugins\agy-beautify\sidecars\beautify_hub"
}
if (-not $BackupRoot) {
  $BackupRoot = Join-Path $ConfigRoot "backups"
}

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  throw "未找到 node 命令，请先确保 Node.js 已安装并在 PATH 中。"
}

function Get-Sha256([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) { return $null }
  return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Write-Utf8NoBom([string]$Path, [string]$Text) {
  $parent = Split-Path -Parent $Path
  if ($parent -and -not (Test-Path -LiteralPath $parent)) {
    New-Item -ItemType Directory -Path $parent -Force | Out-Null
  }
  [IO.File]::WriteAllText($Path, $Text, [Text.UTF8Encoding]::new($false))
}

$ts = Get-Date -Format "yyyyMMdd-HHmmss"
$BackupDir = Join-Path $BackupRoot ("restore-" + $ts)
$suffix = 1
while (Test-Path -LiteralPath $BackupDir) {
  $suffix++
  $BackupDir = Join-Path $BackupRoot ("restore-" + $ts + "-" + $suffix)
}
$backupDirCreated = $false

function Ensure-BackupDir {
  if (-not $script:backupDirCreated) {
    New-Item -ItemType Directory -Path $script:BackupDir -Force | Out-Null
    $script:backupDirCreated = $true
  }
}

$manifestFiles = New-Object System.Collections.Generic.List[object]
$changedCount = 0
$skippedCount = 0

function Sync-FileItem([string]$SourcePath, [string]$TargetPath, [string]$RelKey, [object]$TransformContent = $null, [switch]$KeepExisting) {
  if (-not (Test-Path -LiteralPath $SourcePath)) {
    throw "缺少安装源文件: $SourcePath"
  }

  $useTransform = ($null -ne $TransformContent)
  $srcHash = $null
  if ($useTransform) {
    $bytes = [Text.UTF8Encoding]::new($false).GetBytes([string]$TransformContent)
    $sha = [System.Security.Cryptography.SHA256]::Create()
    $srcHash = ([BitConverter]::ToString($sha.ComputeHash($bytes)) -replace '-', '').ToLowerInvariant()
  } else {
    $srcHash = Get-Sha256 $SourcePath
  }

  $existed = Test-Path -LiteralPath $TargetPath
  $dstHash = if ($existed) { Get-Sha256 $TargetPath } else { $null }

  if ($KeepExisting -and $existed) {
    Write-Host ("[跳过] 保留现有配置: {0}" -f $TargetPath)
    $script:skippedCount++
    return
  }

  if ($existed -and $srcHash -eq $dstHash) {
    Write-Host ("[跳过] 已是最新: {0}" -f $TargetPath)
    $script:skippedCount++
    return
  }

  if ($DryRun) {
    $action = if ($existed) { "更新" } else { "新建" }
    Write-Host ("[演练] 将{0}: {1}" -f $action, $TargetPath)
    $script:changedCount++
    return
  }

  Ensure-BackupDir
  $backupRel = $null
  if ($existed) {
    $backupRel = Join-Path "files" $RelKey
    $backupAbs = Join-Path $BackupDir $backupRel
    $backupParent = Split-Path -Parent $backupAbs
    if (-not (Test-Path -LiteralPath $backupParent)) {
      New-Item -ItemType Directory -Path $backupParent -Force | Out-Null
    }
    Copy-Item -LiteralPath $TargetPath -Destination $backupAbs -Force
  }

  $targetParent = Split-Path -Parent $TargetPath
  if (-not (Test-Path -LiteralPath $targetParent)) {
    New-Item -ItemType Directory -Path $targetParent -Force | Out-Null
  }

  if ($useTransform) {
    Write-Utf8NoBom -Path $TargetPath -Text ([string]$TransformContent)
  } else {
    Copy-Item -LiteralPath $SourcePath -Destination $TargetPath -Force
  }

  $afterHash = Get-Sha256 $TargetPath
  $manifestFiles.Add([PSCustomObject]@{
    key           = $RelKey
    target        = $TargetPath
    existedBefore = $existed
    backup        = $backupRel
    beforeSha256  = $dstHash
    afterSha256   = $afterHash
  }) | Out-Null

  $verb = if ($existed) { "更新" } else { "写入" }
  Write-Host ("[完成] 已{0}: {1}" -f $verb, $TargetPath)
  $script:changedCount++
}

Write-Host "=== Web Cascade + Beautify 一键安装/恢复 ==="
Write-Host ("配置目录: {0}" -f $ConfigRoot)
Write-Host ("Beautify目录: {0}" -f $HubDir)
if ($DryRun) { Write-Host "运行模式: DryRun（仅检查，不修改文件）" }

$beautifyStatus = "skipped"
$beautifyBackupSub = $null
$beautifyReason = $null
$exitCode = 0

try {
  if (-not $OnlyBeautify) {
    $hookExample = Join-Path $ExampleDir "hooks.example.json"
    $hookTarget = Join-Path $ConfigRoot "hooks.json"
    $hookConfig = Get-Content -LiteralPath $hookExample -Raw -Encoding UTF8 | ConvertFrom-Json
    $hookEntry = $hookConfig.'web-cascade-router'
    $hookPath = (Join-Path $ConfigRoot "scripts\web_cascade_hook.mjs").Replace('\', '/')
    $hookEntry.PreInvocation[0].command = 'node "' + $hookPath + '"'
    if (Test-Path -LiteralPath $hookTarget) {
      $hookConfig = Get-Content -LiteralPath $hookTarget -Raw -Encoding UTF8 | ConvertFrom-Json
      $hookConfig | Add-Member -NotePropertyName "web-cascade-router" -NotePropertyValue $hookEntry -Force
    }
    $hookContent = ($hookConfig | ConvertTo-Json -Depth 100) + "`n"

    $configExample = Join-Path $ExampleDir "web_cascade_config.example.json"
    $configContent = $null
    if ($NoAutoRepair) {
      $rawCfg = Get-Content -LiteralPath $configExample -Raw -Encoding UTF8 | ConvertFrom-Json
      $rawCfg.autoRepairBeautify = $false
      $configContent = ($rawCfg | ConvertTo-Json -Depth 10) + "`n"
    }

    Sync-FileItem $hookExample $hookTarget "hooks.json" $hookContent
    Sync-FileItem $configExample (Join-Path $ConfigRoot "web_cascade_config.json") "web_cascade_config.json" $configContent -KeepExisting:(-not $ForceConfig)
    Sync-FileItem (Join-Path $SourceDir "mcp_bridge.mjs") (Join-Path $ConfigRoot "scripts\mcp_bridge.mjs") "scripts\mcp_bridge.mjs"
    # Sync-FileItem records cascade_state.mjs in the rollback/uninstall manifest.
    Sync-FileItem (Join-Path $SourceDir "cascade_state.mjs") (Join-Path $ConfigRoot "scripts\cascade_state.mjs") "scripts\cascade_state.mjs"
    Sync-FileItem (Join-Path $SourceDir "web_cascade_hook.mjs") (Join-Path $ConfigRoot "scripts\web_cascade_hook.mjs") "scripts\web_cascade_hook.mjs"
    Sync-FileItem (Join-Path $SourceDir "cascade_ctl.ps1") (Join-Path $ConfigRoot "scripts\cascade_ctl.ps1") "scripts\cascade_ctl.ps1"
    Sync-FileItem (Join-Path $ExampleDir "cascade-route.example.json") (Join-Path $ConfigRoot "scripts\cascade-route.json") "scripts\cascade-route.json" $null -KeepExisting

    Sync-FileItem $PatcherScript (Join-Path $ConfigRoot "scripts\beautify_guard\beautify_patch.mjs") "scripts\beautify_guard\beautify_patch.mjs"
    foreach ($pf in @("native-ui.js", "dock-source.js", "dock-ui.js", "dock-style.css", "dock-markup.js")) {
      Sync-FileItem (Join-Path $PatchDir $pf) (Join-Path $ConfigRoot ("scripts\beautify_guard\patches\" + $pf)) ("scripts\beautify_guard\patches\" + $pf)
    }
  }

  if (-not $SkipBeautify) {
    if ($OnlyBeautify) {
      foreach ($dependency in @("cascade_state.mjs", "web_cascade_hook.mjs")) {
        if (-not (Test-Path -LiteralPath (Join-Path $ConfigRoot "scripts\$dependency") -PathType Leaf)) {
          throw "Beautify P0-B 缺少 $dependency，请先执行完整安装。"
        }
      }
    }
    $beautifyBackupTarget = Join-Path $BackupDir "beautify"
    $nodeArgs = @(
      $PatcherScript,
      "--apply",
      "--hub-dir", $HubDir,
      "--patch-dir", $PatchDir,
      "--backup-root", $BackupRoot,
      "--backup-dir", $beautifyBackupTarget
    )
    if ($DryRun) { $nodeArgs += "--dry-run" }

    $rawOut = & node @nodeArgs 2>&1
    $nodeExit = $LASTEXITCODE
    $jsonText = ($rawOut | Out-String).Trim()

    $parsed = $null
    try {
      $parsed = $jsonText | ConvertFrom-Json
    } catch {
      throw "Beautify 补丁脚本返回异常 (exit=$nodeExit): $jsonText"
    }

    $beautifyStatus = [string]$parsed.status
    $beautifyReason = $parsed.reason

    switch ($beautifyStatus) {
      "already_patched" {
        Write-Host "[跳过] Beautify 已包含原生接力渲染与三池额度面板定制（幂等）。"
      }
      "would_patch" {
        Write-Host ("[演练] Beautify 将增量修补: {0}" -f ($parsed.files -join ", "))
      }
      "patched" {
        $backupDirCreated = $true
        $beautifyBackupSub = "beautify"
        Write-Host ("[完成] Beautify 增量补丁已生效: {0}" -f ($parsed.files -join ", "))
      }
      "missing_files" {
        Write-Host "[提示] 未检测到 Beautify 插件目录或目标文件，已跳过 Beautify 修补。"
      }
      "incompatible" {
        Write-Warning ("Beautify 新版结构与当前锚点不兼容，已安全中止且未覆盖原文件。原因: {0}" -f $beautifyReason)
        $exitCode = 2
      }
      default {
        Write-Warning ("Beautify 补丁返回状态: {0} ({1})" -f $beautifyStatus, $beautifyReason)
        if ($nodeExit -ne 0) { $exitCode = $nodeExit }
      }
    }
  }

} finally {
  if (-not $DryRun -and ($manifestFiles.Count -gt 0 -or $beautifyBackupSub)) {
    Ensure-BackupDir
    $manifest = [PSCustomObject]@{
      createdAt         = (Get-Date).ToString("o")
      configRoot        = $ConfigRoot
      hubDir            = $HubDir
      beautifyStatus    = $beautifyStatus
      beautifyBackupSub = $beautifyBackupSub
      files             = $manifestFiles
    }
    Write-Utf8NoBom -Path (Join-Path $BackupDir "restore-manifest.json") -Text (($manifest | ConvertTo-Json -Depth 10) + "`n")
    Write-Host ("备份清单已保存: {0}" -f $BackupDir)
  } else {
    if (-not $DryRun) {
      Write-Host "本次无需修改任何文件，未生成多余备份。"
    }
  }

}

Write-Host ("=== 总结: 变更={0}, 跳过={1}, Beautify={2} ===" -f $changedCount, $skippedCount, $beautifyStatus)
if ($beautifyStatus -eq "patched") {
  Write-Host "提示: Beautify 支持热重载；如左下角面板未立即刷新，重开 Antigravity 窗口或稍候几秒即可生效。"
}
exit $exitCode
