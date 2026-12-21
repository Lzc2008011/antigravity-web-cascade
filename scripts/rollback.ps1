param(
  [string]$BackupDir = "",
  [string]$BackupRoot = (Join-Path $env:USERPROFILE ".gemini\config\backups"),
  [switch]$DryRun
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

function Find-LatestBackup([string]$Root) {
  if (-not (Test-Path -LiteralPath $Root)) { return $null }
  $dirs = Get-ChildItem -LiteralPath $Root -Directory | Sort-Object LastWriteTime -Descending
  foreach ($d in $dirs) {
    if ((Test-Path -LiteralPath (Join-Path $d.FullName "restore-manifest.json")) -or
        (Test-Path -LiteralPath (Join-Path $d.FullName "beautify-manifest.json"))) {
      return $d.FullName
    }
  }
  return $null
}

if (-not $BackupDir) {
  $BackupDir = Find-LatestBackup $BackupRoot
  if (-not $BackupDir) {
    throw "在 $BackupRoot 中未找到可回滚的备份目录。"
  }
}

$BackupDir = (Resolve-Path -LiteralPath $BackupDir).Path
$restoreManifestPath = Join-Path $BackupDir "restore-manifest.json"
$beautifyManifestPath = Join-Path $BackupDir "beautify-manifest.json"

Write-Host "=== Web Cascade + Beautify 一键回滚 ==="
Write-Host ("使用备份目录: {0}" -f $BackupDir)
if ($DryRun) { Write-Host "运行模式: DryRun（仅预览，不修改文件）" }

$restoredCount = 0
$removedCount = 0

function Restore-BeautifyManifest([string]$ManifestFile) {
  $bmDir = Split-Path -Parent $ManifestFile
  $bm = Get-Content -LiteralPath $ManifestFile -Raw -Encoding UTF8 | ConvertFrom-Json
  foreach ($item in @($bm.files)) {
    $src = Join-Path $bmDir $item.backup
    $dst = [string]$item.target
    if (-not (Test-Path -LiteralPath $src)) {
      throw "缺少 Beautify 备份文件: $src"
    }
    if ($DryRun) {
      Write-Host ("[演练] 将恢复 Beautify 文件: {0}" -f $dst)
    } else {
      $parent = Split-Path -Parent $dst
      if (-not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
      }
      Copy-Item -LiteralPath $src -Destination $dst -Force
      Write-Host ("[回滚] 已恢复 Beautify 文件: {0}" -f $dst)
    }
    $script:restoredCount++
  }
}

if (Test-Path -LiteralPath $restoreManifestPath) {
  $rm = Get-Content -LiteralPath $restoreManifestPath -Raw -Encoding UTF8 | ConvertFrom-Json

  foreach ($item in @($rm.files)) {
    $dst = [string]$item.target
    if ($item.existedBefore) {
      $src = Join-Path $BackupDir $item.backup
      if (-not (Test-Path -LiteralPath $src)) {
        throw "缺少备份文件: $src"
      }
      if ($DryRun) {
        Write-Host ("[演练] 将恢复: {0}" -f $dst)
      } else {
        $parent = Split-Path -Parent $dst
        if (-not (Test-Path -LiteralPath $parent)) {
          New-Item -ItemType Directory -Path $parent -Force | Out-Null
        }
        Copy-Item -LiteralPath $src -Destination $dst -Force
        Write-Host ("[回滚] 已恢复: {0}" -f $dst)
      }
      $restoredCount++
    } else {
      if (Test-Path -LiteralPath $dst) {
        if ($DryRun) {
          Write-Host ("[演练] 将删除恢复时新建的文件: {0}" -f $dst)
        } else {
          Remove-Item -LiteralPath $dst -Force
          Write-Host ("[回滚] 已删除新建文件: {0}" -f $dst)
        }
        $removedCount++
      }
    }
  }

  if ($rm.beautifyBackupSub) {
    $subManifest = Join-Path (Join-Path $BackupDir $rm.beautifyBackupSub) "beautify-manifest.json"
    if (Test-Path -LiteralPath $subManifest) {
      Restore-BeautifyManifest $subManifest
    }
  }
} elseif (Test-Path -LiteralPath $beautifyManifestPath) {
  Restore-BeautifyManifest $beautifyManifestPath
} else {
  throw "目录中未找到 restore-manifest.json 或 beautify-manifest.json: $BackupDir"
}

Write-Host ("=== 回滚完成: 恢复={0}, 删除新建={1} ===" -f $restoredCount, $removedCount)
exit 0
