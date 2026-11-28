# 准备 Tauri 随包资源。
# - go2rtc.yaml: 复制仓库里的无凭据模板(可入库)
# - go2rtc.exe : 本地开发可复制仓库根目录的引擎；正式打包必须由 CI 用
#                打了 xiaomi-login / xiaomi-control 补丁的版本覆盖(见设计文档)
$ErrorActionPreference = 'Stop'
$res = Join-Path $PSScriptRoot 'src-tauri\resources'
New-Item -ItemType Directory -Force -Path $res | Out-Null

$template = Join-Path $PSScriptRoot '..\desktop\go2rtc.win.yaml'
Copy-Item $template (Join-Path $res 'go2rtc.yaml') -Force

$engine = Join-Path $PSScriptRoot '..\go2rtc.exe'
if (Test-Path $engine) {
    Copy-Item $engine (Join-Path $res 'go2rtc.exe') -Force
    Write-Host 'Resources prepared from local engine.'
} else {
    Set-Content -Path (Join-Path $res 'go2rtc.exe') -Value 'PLACEHOLDER - CI replaces this with patched go2rtc'
    Write-Warning 'Local go2rtc.exe not found; wrote placeholder. Development mode uses repo-root engine.'
}
