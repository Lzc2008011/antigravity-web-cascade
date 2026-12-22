param(
  [string]$ConfigRoot = (Join-Path $env:USERPROFILE ".gemini\config"),
  [string]$HubDir = "",
  [string]$GatewayUrl = ""
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

$passCount = 0
$warnCount = 0
$failCount = 0

function Write-Result([string]$Level, [string]$Message) {
  switch ($Level) {
    "PASS" { $script:passCount++ }
    "WARN" { $script:warnCount++ }
    "FAIL" { $script:failCount++ }
  }
  Write-Host "[$Level] $Message"
}

function Read-Json([string]$Path) {
  $value = Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($null -eq $value -or $value -isnot [PSCustomObject]) {
    throw "Expected JSON object"
  }
  return $value
}

function Format-Setting($Value) {
  if ($null -eq $Value) { return "(未设置)" }
  if ($Value -is [bool] -or $Value -is [ValueType]) { return [string]$Value }
  # Display conventional identifiers only; never echo arbitrary config content.
  if ([string]$Value -match '^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,79}$' -and
      [string]$Value -notmatch '(?i)sk-|ghp_|gho_|AIza|token|key|secret') {
    return [string]$Value
  }
  return "(已隐藏)"
}

function Get-GatewayUri([string]$Value) {
  $uri = $null
  if ([Uri]::TryCreate($Value, [UriKind]::Absolute, [ref]$uri) -and
      $uri.Scheme -in @("http", "https")) {
    return $uri
  }
  return $null
}

if (-not $HubDir) {
  $HubDir = Join-Path $ConfigRoot "plugins\agy-beautify\sidecars\beautify_hub"
}

if ($PSVersionTable.PSVersion -ge [version]"5.1") {
  Write-Result PASS "PowerShell $($PSVersionTable.PSVersion)"
} else {
  Write-Result FAIL "PowerShell 需要 5.1 或更新版本"
}

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Write-Result FAIL "未找到 Node.js"
} else {
  try {
    $nodeVersion = (& node --version 2>$null | Out-String).Trim()
    if ($LASTEXITCODE -ne 0 -or $nodeVersion -notmatch '^v(\d+)\.\d+\.\d+$') {
      throw "Invalid Node version"
    }
    if ([int]$Matches[1] -ge 22) {
      Write-Result PASS "Node.js $nodeVersion"
    } else {
      Write-Result WARN "Node.js $nodeVersion，建议升级至 22+"
    }
  } catch {
    Write-Result FAIL "无法读取 Node.js 版本"
  }
}

try {
  $hooks = Read-Json (Join-Path $ConfigRoot "hooks.json")
  $command = $hooks.'web-cascade-router'.PreInvocation[0].command
  if (-not $command) { throw "Missing command" }
  $match = [regex]::Match($command, '(?i)(?:"([^"]+\.mjs)"|''([^'']+\.mjs)''|(?:^|\s)([^\s"'';]+\.mjs)(?=\s|$))')
  if (-not $match.Success) { throw "Missing script path" }
  $hookPath = ($match.Groups[1..3] | Where-Object Success | Select-Object -First 1).Value
  if (-not (Test-Path -LiteralPath $hookPath -PathType Leaf)) { throw "Missing script" }
  Write-Result PASS "Hook 注册及脚本路径有效"
} catch {
  Write-Result FAIL "hooks.json 中的 Cascade Hook 注册或脚本路径无效"
}

$config = $null
try {
  $config = Read-Json (Join-Path $ConfigRoot "web_cascade_config.json")
  $configUri = Get-GatewayUri $config.gatewayUrl
  $displayUrl = "(未设置或无效)"
  if ($configUri) {
    # Exclude user info, query, fragment, and arbitrary path segments.
    $displayUrl = "$($configUri.Scheme)://$($configUri.Host):$($configUri.Port)"
    if ($configUri.AbsolutePath -eq "/v1/chat/completions") {
      $displayUrl += "/v1/chat/completions"
    }
  }
  Write-Result PASS "web_cascade_config.json 有效"
  Write-Host "  enabled=$(Format-Setting $config.enabled), gatewayUrl=$displayUrl"
  Write-Host "  autoRepairBeautify=$(Format-Setting $config.autoRepairBeautify), maxToolRounds=$(Format-Setting $config.maxToolRounds), enableLocalTools=$(Format-Setting $config.enableLocalTools)"
} catch {
  Write-Result FAIL "web_cascade_config.json 缺失或 JSON 无效"
}

$stateModulePath = Join-Path $ConfigRoot "scripts\cascade_state.mjs"
foreach ($file in @("mcp_bridge.mjs", "cascade_state.mjs")) {
  if (Test-Path -LiteralPath (Join-Path $ConfigRoot "scripts\$file") -PathType Leaf) {
    Write-Result PASS "scripts\$file 已安装"
  } else {
    Write-Result FAIL "缺少 scripts\$file，请重跑 install.ps1"
  }
}

if ($config) {
  $bridge = $config.mcpBridge
  if ($null -eq $bridge) {
    Write-Result PASS "mcpBridge 未配置，默认关闭"
  } elseif ($bridge -isnot [PSCustomObject] -or $bridge.enabled -isnot [bool] -or
            ($null -ne $bridge.allowedServers -and $bridge.allowedServers -isnot [array])) {
    Write-Result WARN "mcpBridge 配置格式无效，请检查 enabled 和 allowedServers"
  } else {
    $allowedCount = @($bridge.allowedServers | Where-Object {
      $_ -is [string] -and $_.Trim()
    } | Sort-Object -Unique -CaseSensitive).Count
    $inlineCount = 0
    if ($bridge.servers -is [PSCustomObject]) {
      $inlineCount = @($bridge.servers.PSObject.Properties | ForEach-Object { $_.Name }).Count
    }
    Write-Result PASS "mcpBridge enabled=$($bridge.enabled), 白名单数量=$allowedCount, 内联服务数量=$inlineCount（未启动服务）"
  }
}

$routePath = Join-Path $ConfigRoot "scripts\cascade-route.json"
if (-not (Test-Path -LiteralPath $routePath -PathType Leaf)) {
  Write-Result FAIL "cascade-route.json 缺失，接力无法启用"
} else {
  try {
    if (-not $nodeCmd) { throw "Missing Node" }
    $routeCheck = "import { pathToFileURL } from 'node:url'; const { readCascadeRoute } = await import(pathToFileURL(process.argv[1])); console.log(JSON.stringify(readCascadeRoute(process.argv[2])));"
    $routeJson = & node --input-type=module -e $routeCheck -- $stateModulePath $routePath 2>$null
    if ($LASTEXITCODE -ne 0) { throw "Invalid route" }
    $route = ($routeJson | Out-String) | ConvertFrom-Json
    Write-Result PASS "cascade-route.json 有效"
    Write-Host "  mode=$(Format-Setting $route.mode), provider=$(Format-Setting $route.provider), model=$(Format-Setting $route.model), search=$(Format-Setting $route.search), revision=$(Format-Setting $route.revision)"
  } catch {
    Write-Result FAIL "共享路由模块无法读取并验证 cascade-route.json"
  }
}

$guardDir = Join-Path $ConfigRoot "scripts\beautify_guard"
$guardFiles = @("beautify_patch.mjs", "patches\native-ui.js", "patches\dock-source.js",
  "patches\dock-ui.js", "patches\dock-style.css", "patches\dock-markup.js")
$missing = @($guardFiles | Where-Object {
  -not (Test-Path -LiteralPath (Join-Path $guardDir $_) -PathType Leaf)
})
if ($missing.Count -eq 0) {
  Write-Result PASS "Beautify 自动修复素材完整"
} else {
  Write-Result WARN "Beautify 自动修复素材缺失：$($missing -join ', ')；可重跑 install.ps1"
}

if (-not $GatewayUrl -and $config) { $GatewayUrl = $config.gatewayUrl }
$gatewayUri = Get-GatewayUri $GatewayUrl
if (-not $gatewayUri) { $gatewayUri = [Uri]"http://127.0.0.1:3425" }
$gatewayBase = "$($gatewayUri.Scheme)://$($gatewayUri.Host):$($gatewayUri.Port)"

try {
  $models = Invoke-RestMethod -Uri "$gatewayBase/v1/models" -TimeoutSec 3
  $webCount = @($models.data | Where-Object { $_.id -like "gemini-web/*" }).Count
  $studioCount = @($models.data | Where-Object { $_.id -like "ai-studio/*" }).Count
  Write-Result PASS "Magpie 模型接口可达，gemini-web/=$webCount，ai-studio/=$studioCount"
} catch {
  Write-Result WARN "Magpie 模型接口不可达或不可读"
}
try {
  $null = Invoke-RestMethod -Uri "$gatewayBase/v1/magpie/quotas" -TimeoutSec 3
  Write-Result PASS "Magpie quotas 接口可读"
} catch {
  Write-Result WARN "Magpie quotas 接口不可达或不可读"
}

try {
  if (-not $nodeCmd) { throw "Missing Node" }
  $patcher = @(
    (Join-Path $PSScriptRoot "beautify_patch.mjs"),
    (Join-Path $PSScriptRoot "beautify_guard\beautify_patch.mjs")
  ) | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
  $patchDir = @(
    (Join-Path (Split-Path -Parent $PSScriptRoot) "patches"),
    (Join-Path $PSScriptRoot "patches"),
    (Join-Path $PSScriptRoot "beautify_guard\patches")
  ) | Where-Object { Test-Path -LiteralPath (Join-Path $_ "dock-source.js") -PathType Leaf } | Select-Object -First 1
  if (-not $patcher -or -not $patchDir) { throw "Missing Beautify patcher or patches" }
  $raw = & node $patcher --apply --dry-run --hub-dir $HubDir --patch-dir $patchDir 2>$null
  $nodeExit = $LASTEXITCODE
  $result = ($raw | Out-String) | ConvertFrom-Json
  switch ($result.status) {
    "already_patched" { Write-Result PASS "Beautify: already_patched" }
    "would_patch" { Write-Result PASS "Beautify: would_patch" }
    "missing_files" { Write-Result WARN "Beautify: missing_files" }
    "incompatible" { Write-Result FAIL "Beautify: incompatible" }
    "missing_patches" { Write-Result FAIL "Beautify: missing_patches" }
    default { Write-Result FAIL "Beautify 补丁返回未知状态 (exit=$nodeExit)" }
  }
} catch {
  Write-Result FAIL "Beautify 补丁兼容性检查异常"
}

Write-Host "=== 自检结果: PASS=$passCount, WARN=$warnCount, FAIL=$failCount ==="
if ($failCount -gt 0) { exit 1 }
exit 0
