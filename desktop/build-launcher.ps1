#Requires -Version 5.1
<#
.SYNOPSIS
    编译轻量化原生启动器 QQBotLauncher.exe（输出到项目根目录，替代 start.bat）。
    使用 Windows 自带 .NET Framework 4.x csc.exe，零 SDK 依赖。
#>
$ErrorActionPreference = 'Stop'
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ProjectRoot = Split-Path -Parent $ScriptDir

$Csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $Csc)) {
    throw "找不到 csc.exe：$Csc`n需要 Windows 10/11 自带的 .NET Framework 4.x。"
}

$OutExe = Join-Path $ProjectRoot 'QQBotLauncher.exe'
$Icon = Join-Path $ScriptDir 'QQBotConsole.ico'
$Source = Join-Path $ScriptDir 'QQBotLauncher.cs'

& $Csc /nologo /target:winexe /platform:anycpu /optimize+ /utf8output /codepage:65001 `
    "/out:$OutExe" "/win32icon:$Icon" `
    /r:System.dll /r:System.Windows.Forms.dll `
    $Source

if ($LASTEXITCODE -ne 0) {
    throw "编译失败（退出码 $LASTEXITCODE）"
}
Write-Host "已生成启动器：$OutExe" -ForegroundColor Green
