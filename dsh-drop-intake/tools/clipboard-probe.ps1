# ═══════════════════════════════════════════════════════════════════════════
# clipboard-probe.ps1 — 剪贴板格式探针
#
# 为什么需要它：
#   「协作」这类 Electron 应用在拖放时不给内容（只留 Chromium 内部的
#   DragContext / DragImageBits，见 OleDropProbe 的报告），但**复制**往往是
#   另一条路径 —— 应用在 Ctrl+C 时通常会把内容以多种格式塞进剪贴板
#   （CF_UNICODETEXT / CF_HTML / CF_RTF / 私有格式…）。
#
#   这个脚本枚举剪贴板上的全部格式，把每个格式的字节 dump 出来，
#   用来判断「协作 → DSH」到底能不能靠粘贴走通、以及能拿到什么。
#
# 用法：
#   1. 在协作里选中一段消息，Ctrl+C
#   2. pwsh -File clipboard-probe.ps1
#   3. 把输出贴回来
#
#   -Json 只输出 JSON（方便机器读）
# ═══════════════════════════════════════════════════════════════════════════

[CmdletBinding()]
param(
  [switch]$Json,
  [int]$PreviewChars = 1200,
  [int]$HexBytes = 48
)

$ErrorActionPreference = 'Stop'

Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class ClipProbe
{
    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool OpenClipboard(IntPtr hWndNewOwner);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool CloseClipboard();

    [DllImport("user32.dll", SetLastError = true)]
    public static extern uint EnumClipboardFormats(uint format);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr GetClipboardData(uint uFormat);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern int GetClipboardFormatName(uint format, StringBuilder lpszFormatName, int cchFormatName);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr GlobalLock(IntPtr hMem);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool GlobalUnlock(IntPtr hMem);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern UIntPtr GlobalSize(IntPtr hMem);

    public static string FormatName(uint cf)
    {
        switch (cf)
        {
            case 1: return "CF_TEXT";
            case 2: return "CF_BITMAP";
            case 3: return "CF_METAFILEPICT";
            case 8: return "CF_DIB";
            case 13: return "CF_UNICODETEXT";
            case 15: return "CF_HDROP";
            case 16: return "CF_LOCALE";
            case 17: return "CF_DIBV5";
            case 0x0080: return "CF_HTML";
            case 0x0081: return "CF_RTF";
            case 0x0082: return "CF_CSV";
            case 0x0083: return "CF_TEXT?";
        }
        var sb = new StringBuilder(256);
        int n = GetClipboardFormatName(cf, sb, sb.Capacity);
        return n > 0 ? sb.ToString(0, n) : "(未注册的私有格式)";
    }
}
"@

function Get-HexPreview {
  param([byte[]]$Bytes, [int]$Count)
  if ($null -eq $Bytes -or $Bytes.Length -eq 0) { return '（空）' }
  $n = [Math]::Min($Bytes.Length, $Count)
  $sb = [System.Text.StringBuilder]::new()
  for ($i = 0; $i -lt $n; $i++) {
    if ($i -gt 0) { [void]$sb.Append(' ') }
    [void]$sb.Append($Bytes[$i].ToString('X2'))
  }
  if ($Bytes.Length -gt $n) { [void]$sb.Append(" …（共 $($Bytes.Length) 字节）") }
  $sb.ToString()
}

function Get-TextPreview {
  param([byte[]]$Bytes)
  if ($null -eq $Bytes -or $Bytes.Length -eq 0) { return $null }

  # 纯 ASCII 可打印 → 当 UTF-8 看
  $sample = [Math]::Min($Bytes.Length, 4096)
  $printable = 0
  for ($i = 0; $i -lt $sample; $i++) {
    $b = $Bytes[$i]
    if (($b -ge 0x20 -and $b -lt 0x7F) -or $b -eq 0x09 -or $b -eq 0x0A -or $b -eq 0x0D) { $printable++ }
  }
  if ($sample -gt 0 -and ($printable * 10) -ge ($sample * 9)) {
    $text = [System.Text.Encoding]::UTF8.GetString($Bytes, 0, [Math]::Min($Bytes.Length, $PreviewChars))
    return ($text -replace "`r`n", '\n' -replace "`r", '\n' -replace "`n", '\n' -replace "`t", '\t')
  }

  # UTF-16LE 探测
  if ($Bytes.Length -ge 4 -and ($Bytes.Length % 2) -eq 0) {
    $pairs = [Math]::Min([int]($Bytes.Length / 2), 2048)
    $zeroHigh = 0
    for ($i = 0; $i -lt $pairs; $i++) {
      if ($Bytes[$i * 2 + 1] -eq 0) { $zeroHigh++ }
    }
    if ($pairs -gt 0 -and ($zeroHigh * 10) -ge ($pairs * 6)) {
      $text = [System.Text.Encoding]::Unicode.GetString($Bytes, 0, [Math]::Min($Bytes.Length, $PreviewChars * 2))
      return ($text -replace "`r`n", '\n' -replace "`r", '\n' -replace "`n", '\n' -replace "`t", '\t')
    }
  }

  return $null
}

if (-not [ClipProbe]::OpenClipboard([IntPtr]::Zero)) {
  throw "打开剪贴板失败（可能被别的程序占用），稍等再试"
}

$entries = [System.Collections.Generic.List[object]]::new()

try {
  $format = [uint32]0
  while (($format = [ClipProbe]::EnumClipboardFormats($format)) -ne 0) {
    $name = [ClipProbe]::FormatName($format)
    $handle = [ClipProbe]::GetClipboardData($format)

    $entry = [pscustomobject]@{
      cfFormat = $format
      name     = $name
      size     = $null
      hex      = $null
      text     = $null
      note     = $null
    }

    if ($handle -eq [IntPtr]::Zero) {
      $entry.note = 'GetClipboardData 返回 null'
      $entries.Add($entry)
      continue
    }

    $size = [ClipProbe]::GlobalSize($handle)
    $entry.size = [int64]$size.ToUInt64()

    $pointer = [ClipProbe]::GlobalLock($handle)
    if ($pointer -eq [IntPtr]::Zero) {
      $entry.note = 'GlobalLock 失败（可能是 GDI / 非 HGLOBAL 格式）'
      $entries.Add($entry)
      continue
    }

    try {
      $length = [int][Math]::Min([int64]$size.ToUInt64(), 1MB)
      if ($length -gt 0) {
        $bytes = [byte[]]::new($length)
        [System.Runtime.InteropServices.Marshal]::Copy($pointer, $bytes, 0, $length)
        $entry.hex = Get-HexPreview -Bytes $bytes -Count $HexBytes
        $entry.text = Get-TextPreview -Bytes $bytes
      }
    }
    finally {
      [void][ClipProbe]::GlobalUnlock($handle)
    }

    $entries.Add($entry)
  }
}
finally {
  [void][ClipProbe]::CloseClipboard()
}

if ($Json) {
  $entries | ConvertTo-Json -Depth 6
  return
}

Write-Host ''
Write-Host '══════════════════════════════════════════════════════════════' -ForegroundColor Cyan
Write-Host "  剪贴板格式探针 — $($entries.Count) 个格式" -ForegroundColor Cyan
Write-Host "  时间：$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss.fff')" -ForegroundColor Cyan
Write-Host '══════════════════════════════════════════════════════════════' -ForegroundColor Cyan

if ($entries.Count -eq 0) {
  Write-Host '  （剪贴板是空的）' -ForegroundColor Yellow
  return
}

foreach ($entry in $entries) {
  Write-Host ''
  Write-Host ("  ▸ cfFormat={0}  {1}" -f $entry.cfFormat, $entry.name) -ForegroundColor Green
  if ($null -ne $entry.size) { Write-Host ("      大小：{0} 字节" -f $entry.size) }
  if ($entry.note) { Write-Host ("      备注：{0}" -f $entry.note) -ForegroundColor Yellow }
  if ($entry.hex) { Write-Host ("      十六进制：{0}" -f $entry.hex) }
  if ($entry.text) { Write-Host ("      文本预览：{0}" -f $entry.text) -ForegroundColor Gray }
}

Write-Host ''
Write-Host '── 结论提示 ─────────────────────────────────────────────────' -ForegroundColor Cyan
$names = $entries | ForEach-Object { $_.name }
if ($names -contains 'CF_UNICODETEXT' -or $names -contains 'CF_TEXT') {
  Write-Host '  ✓ 有纯文本 —— 直接 Ctrl+V 到 DSH 输入框就能拿到内容' -ForegroundColor Green
}
if ($names -contains 'CF_HTML') {
  Write-Host '  ✓ 有 HTML —— 可以还原富文本（表格 / 格式 / 链接）' -ForegroundColor Green
}
if ($names -contains 'CF_HDROP') {
  Write-Host '  ✓ 有文件列表 —— 复制的是文件' -ForegroundColor Green
}
$private = $names | Where-Object { $_ -like '(未注册*' }
if ($private) {
  Write-Host ("  ⚠ 只有私有格式：{0}" -f ($private -join ', ')) -ForegroundColor Yellow
  Write-Host '    这些格式只有原应用自己能解，DSH 拿不到内容' -ForegroundColor Yellow
}
Write-Host ''
