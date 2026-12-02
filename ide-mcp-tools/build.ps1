# 一键构建：直接用本机缓存的 Gradle 8.13 + JDK 21，产物在 build/distributions/
param(
    [string]$Gradle = "C:\Users\Administrator\.gradle\wrapper\dists\gradle-8.13-bin\5xuhj0ry160q40clulazy9h7d\gradle-8.13\bin\gradle.bat",
    [string]$JavaHome = "C:\Program Files\Java\jdk-21"
)

$env:JAVA_HOME = $JavaHome
& $Gradle -p $PSScriptRoot --console=plain buildPlugin
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Get-ChildItem (Join-Path $PSScriptRoot "build\distributions") -Filter *.zip |
    ForEach-Object { "OK: {0}  {1:N1} KB" -f $_.FullName, ($_.Length / 1KB) }
