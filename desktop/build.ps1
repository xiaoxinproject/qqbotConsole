#Requires -Version 5.1
<#
.SYNOPSIS
    编译 QQ 机器人控制台的原生 Windows 窗口宿主（QQBotConsole.exe）。

.DESCRIPTION
    使用 Windows 自带的 .NET Framework csc.exe 编译，不依赖任何 SDK：
      - QQBotConsole.cs 宿主逻辑（WebView2 + 自动拉起 Node 后端）
      - WebView2 SDK 托管库与 WebView2Loader.dll（desktop/lib，已随仓库提供）

    产物：desktop\output\QQBotConsole.exe 及运行所需的 dll。

.EXAMPLE
    .\desktop\build.ps1
#>
[CmdletBinding()]
param(
    [string]$OutputDir = ''
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ProjectRoot = Split-Path -Parent $ScriptDir

if ([string]::IsNullOrWhiteSpace($OutputDir)) {
    $OutputDir = Join-Path $ScriptDir 'output'
}

$Csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $Csc)) {
    throw "找不到 csc.exe：$Csc`n需要 .NET Framework 4.x（Windows 10/11 自带）。"
}

$LibDir = Join-Path $ScriptDir 'lib'
$CoreDll = Join-Path $LibDir 'Microsoft.Web.WebView2.Core.dll'
$WinFormsDll = Join-Path $LibDir 'Microsoft.Web.WebView2.WinForms.dll'
$LoaderDll = Join-Path $LibDir 'WebView2Loader.dll'
foreach ($f in @($CoreDll, $WinFormsDll, $LoaderDll)) {
    if (-not (Test-Path $f)) { throw "缺少 WebView2 运行库：$f" }
}

$Icon = Join-Path $ScriptDir 'QQBotConsole.ico'
$Manifest = Join-Path $ScriptDir 'app.manifest'
$Source = Join-Path $ScriptDir 'QQBotConsole.cs'
foreach ($f in @($Icon, $Manifest, $Source)) {
    if (-not (Test-Path $f)) { throw "缺少文件：$f" }
}

New-Item -ItemType Directory -Path $OutputDir -Force | Out-Null
$exePath = Join-Path $OutputDir 'QQBotConsole.exe'

$arguments = @(
    '/nologo'
    '/target:winexe'
    '/platform:x64'
    '/optimize+'
    '/utf8output'
    '/codepage:65001'
    "/out:$exePath"
    "/win32icon:$Icon"
    "/win32manifest:$Manifest"
    "/resource:$Icon,QQBotConsole.app.ico"
    '/r:System.dll'
    '/r:System.Drawing.dll'
    '/r:System.Windows.Forms.dll'
    '/r:System.Web.Extensions.dll'
    "/r:$CoreDll"
    "/r:$WinFormsDll"
    $Source
)

& $Csc @arguments 2>&1 | ForEach-Object { Write-Host "   $_" -ForegroundColor DarkGray }
if ($LASTEXITCODE -ne 0) {
    throw "编译失败（csc 退出码 $LASTEXITCODE）"
}
if (-not (Test-Path $exePath)) {
    throw "编译似乎成功但没有生成 $exePath"
}

Copy-Item $CoreDll $OutputDir -Force
Copy-Item $WinFormsDll $OutputDir -Force
Copy-Item $LoaderDll $OutputDir -Force

$sizeKb = [math]::Round((Get-Item $exePath).Length / 1KB, 1)
Write-Host "已生成：$exePath（$sizeKb KB）" -ForegroundColor Green
