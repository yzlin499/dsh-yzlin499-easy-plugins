# 编译原生 OLE 拖放探针（OleDropProbe.exe）
#
# 用 Windows 自带的 csc（.NET Framework 4.x）编译，不需要 .NET SDK、不需要联网。
# 产物落在 tools/bin/（已 gitignore），不污染仓库。
#
#   pwsh -File build.ps1
#   pwsh -File build.ps1 -Run     # 编译完直接启动

[CmdletBinding()]
param(
  [switch]$Run
)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$source = Join-Path $here 'OleDropProbe.cs'
$outDir = Join-Path $here 'bin'
$exe = Join-Path $outDir 'OleDropProbe.exe'

if (-not (Test-Path $source)) { throw "找不到源文件：$source" }

$csc = @(
  'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe',
  'C:\Windows\Microsoft.NET\Framework\v4.0.30319\csc.exe'
) | Where-Object { Test-Path $_ } | Select-Object -First 1

if (-not $csc) { throw '找不到 csc.exe（需要 .NET Framework 4.x，Windows 自带）' }

New-Item -ItemType Directory -Force -Path $outDir | Out-Null

Write-Host "编译：$source"
Write-Host "编译器：$csc"

& $csc /nologo /target:winexe /optimize+ /out:$exe `
  /r:System.dll /r:System.Core.dll /r:System.Drawing.dll /r:System.Windows.Forms.dll `
  $source

if ($LASTEXITCODE -ne 0) { throw "编译失败（exit $LASTEXITCODE）" }

Write-Host "完成：$exe" -ForegroundColor Green

if ($Run) {
  Write-Host '启动探针…'
  Start-Process -FilePath $exe
}
