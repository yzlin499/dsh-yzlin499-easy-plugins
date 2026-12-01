# ═══════════════════════════════════════════════════════════════════════════
# cdp.ps1 — 极简 Chrome DevTools Protocol 客户端
#
# 为什么需要它：
#   「WPS 协作」是 Electron 应用（Chrome/108 + Electron 22.3.27），启动时带了
#   `--remote-debugging-port=9333`，于是整个页面 DOM / 运行时状态都能通过 CDP
#   直接读到 —— 比拖放（只给 Chromium 内部格式）和剪贴板（只有原应用能解）
#   都强得多。
#
#   本脚本用 .NET 自带的 System.Net.WebSockets.ClientWebSocket 连 CDP，
#   不需要任何三方依赖。
#
# 用法：
#   # 1. 列出所有可调试的 target
#   pwsh -File cdp.ps1 -List
#
#   # 2. 在指定 target 上求值（-Target 是 url 片段，默认取第一个 page）
#   pwsh -File cdp.ps1 -Expression "document.title"
#   pwsh -File cdp.ps1 -Target messages -Expression "document.body.innerText.slice(0,200)"
#
#   # 3. 求值并只输出 value（不加 -Raw 时输出完整 CDP 响应）
#   pwsh -File cdp.ps1 -Expression "1+1" -Value
#
#   # 4. 换端口
#   pwsh -File cdp.ps1 -Port 9222 -List
#
# 选项：
#   -Port        CDP 端口，默认 9333
#   -Target      target 的 url 片段（如 messages / viewer / mini-app）
#   -Expression  要执行的 JS 表达式
#   -Value       只打印 result.value（自动尝试 JSON 解析）
#   -TimeoutSec  连接与求值超时，默认 20 秒
#   -List        列出 targets 后退出
# ═══════════════════════════════════════════════════════════════════════════

[CmdletBinding()]
param(
  [int]$Port = 9333,
  [string]$Target,
  [string]$Expression,
  [switch]$List,
  [switch]$Value,
  [int]$TimeoutSec = 20
)

$ErrorActionPreference = 'Stop'

function Get-Targets {
  param([int]$P)
  $uri = "http://127.0.0.1:$P/json"
  try {
    return Invoke-RestMethod -Uri $uri -TimeoutSec $TimeoutSec
  }
  catch {
    throw "连不上 CDP（$uri）：$($_.Exception.Message)`n目标应用可能没开 --remote-debugging-port，或者已经退出。"
  }
}

if ($List -or [string]::IsNullOrWhiteSpace($Expression)) {
  $targets = Get-Targets -P $Port
  Write-Host "CDP 端口 $Port —— 共 $($targets.Count) 个 target" -ForegroundColor Cyan
  $index = 0
  foreach ($t in $targets) {
    Write-Host ''
    Write-Host ("  [{0}] {1}" -f $index, $t.type) -ForegroundColor Green
    Write-Host ("      title : {0}" -f $t.title)
    Write-Host ("      url   : {0}" -f $t.url)
    Write-Host ("      ws    : {0}" -f $t.webSocketDebuggerUrl)
    $index++
  }
  if ([string]::IsNullOrWhiteSpace($Expression)) { return }
}

# ── 选 target ────────────────────────────────────────────────────────────
$targets = Get-Targets -P $Port
$candidates = @($targets | Where-Object { $_.type -eq 'page' })
if ($candidates.Count -eq 0) { $candidates = @($targets) }

if ([string]::IsNullOrWhiteSpace($Target)) {
  $chosen = $candidates[0]
}
else {
  $chosen = $candidates | Where-Object { $_.url -like "*$Target*" } | Select-Object -First 1
  if (-not $chosen) {
    $chosen = $candidates | Where-Object { $_.title -like "*$Target*" } | Select-Object -First 1
  }
}

if (-not $chosen) {
  throw "找不到匹配 '$Target' 的 target。用 -List 看看有哪些。"
}

Write-Verbose ("target: {0} | {1}" -f $chosen.title, $chosen.url)

# ── 连 WebSocket 并求值 ──────────────────────────────────────────────────
$ws = [System.Net.WebSockets.ClientWebSocket]::new()
$ct = [System.Threading.CancellationToken]::None

try {
  $null = $ws.ConnectAsync([Uri]$chosen.webSocketDebuggerUrl, $ct).GetAwaiter().GetResult()
}
catch {
  throw "WebSocket 连接失败：$($_.Exception.Message)"
}

function Receive-CdpMessage {
  param([System.Net.WebSockets.ClientWebSocket]$Socket)
  $buffer = [byte[]]::new(65536)
  $sb = [System.Text.StringBuilder]::new()
  do {
    $segment = [ArraySegment[byte]]::new($buffer)
    $result = $Socket.ReceiveAsync($segment, [System.Threading.CancellationToken]::None).GetAwaiter().GetResult()
    if ($result.MessageType -eq [System.Net.WebSockets.WebSocketMessageType]::Close) {
      throw 'CDP 连接被对端关闭'
    }
    [void]$sb.Append([System.Text.Encoding]::UTF8.GetString($buffer, 0, $result.Count))
  } while (-not $result.EndOfMessage)
  return $sb.ToString()
}

function Invoke-Cdp {
  param(
    [System.Net.WebSockets.ClientWebSocket]$Socket,
    [int]$Id,
    [string]$Method,
    [hashtable]$Params
  )

  $payload = @{ id = $Id; method = $Method; params = $Params } | ConvertTo-Json -Depth 30 -Compress
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($payload)
  $segment = [ArraySegment[byte]]::new($bytes)
  $null = $Socket.SendAsync($segment, [System.Net.WebSockets.WebSocketMessageType]::Text, $true, [System.Threading.CancellationToken]::None).GetAwaiter().GetResult()

  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  while ((Get-Date) -lt $deadline) {
    $raw = Receive-CdpMessage -Socket $Socket
    $message = $raw | ConvertFrom-Json -Depth 40
    if ($null -ne $message.id -and [int]$message.id -eq $Id) { return $message }
  }
  throw "CDP 求值超时（${TimeoutSec}s）"
}

try {
  $response = Invoke-Cdp -Socket $ws -Id 1 -Method 'Runtime.evaluate' -Params @{
    expression            = $Expression
    returnByValue         = $true
    awaitPromise          = $true
    userGesture           = $false
    includeCommandLineAPI = $true
  }

  if ($Value) {
    if ($response.result -and $response.result.result -and $null -ne $response.result.result.value) {
      $raw = $response.result.result.value
      if ($raw -is [string]) {
        $trimmed = $raw.Trim()
        if (($trimmed.StartsWith('{') -and $trimmed.EndsWith('}')) -or ($trimmed.StartsWith('[') -and $trimmed.EndsWith(']'))) {
          try { $raw | ConvertFrom-Json -Depth 40 | ConvertTo-Json -Depth 40; return } catch { }
        }
      }
      $raw
    }
    elseif ($response.result -and $response.result.exceptionDetails) {
      Write-Error ("JS 异常：" + $response.result.exceptionDetails.text + " — " + $response.result.exceptionDetails.exception.description)
    }
  }
  else {
    $response | ConvertTo-Json -Depth 40
  }
}
finally {
  if ($ws.State -eq [System.Net.WebSockets.WebSocketState]::Open) {
    try { $null = $ws.CloseAsync([System.Net.WebSockets.WebSocketCloseStatus]::NormalClosure, 'done', [System.Threading.CancellationToken]::None).GetAwaiter().GetResult() } catch { }
  }
  $ws.Dispose()
}
