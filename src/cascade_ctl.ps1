param(
  [ValidateSet("status", "on", "off", "smart", "strict", "log")]
  [string]$Action = "status"
)

$ConfigPath = (Join-Path (Split-Path -Parent $PSScriptRoot) "web_cascade_config.json")
$LogPath = (Join-Path $PSScriptRoot "web_cascade.log")

if ($Action -eq "log") {
  if (Test-Path $LogPath) {
    Get-Content $LogPath -Tail 25
  } else {
    Write-Output "No log file yet."
  }
  exit 0
}

$cfg = Get-Content $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json

switch ($Action) {
  "on"      { $cfg.enabled = $true }
  "off"     { $cfg.enabled = $false }
  "smart"   { $cfg.enabled = $true; $cfg.mode = "smart" }
  "strict"  { $cfg.enabled = $true; $cfg.mode = "strict" }
}

if ($Action -ne "status") {
  [IO.File]::WriteAllText($ConfigPath, ($cfg | ConvertTo-Json -Depth 10), [Text.UTF8Encoding]::new($false))
}

Write-Output ("Web Cascade Hook => enabled={0}, mode={1}, displayMode={2}, tools={3}, model={4}" -f $cfg.enabled, $cfg.mode, $cfg.displayMode, $cfg.enableLocalTools, $cfg.model)
