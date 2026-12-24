param([int]$Port = 8765, [switch]$NoBrowser, [string]$SeedMp3, [string]$SeedResults)
$ErrorActionPreference = 'Stop'
$Runtime = if ($env:XIANPU_RUNTIME) { $env:XIANPU_RUNTIME } else { Join-Path $env:LOCALAPPDATA 'XianPuStudio' }
$Python = Join-Path $Runtime 'analysis-env/Scripts/python.exe'
if (-not (Test-Path -LiteralPath $Python)) { throw '请先运行 setup.ps1 安装转谱引擎。' }
$Url = "http://127.0.0.1:$Port"
$Running = $false
try {
    $null = Invoke-RestMethod -Uri "$Url/api/songs" -TimeoutSec 2
    $Running = $true
} catch {}
if (-not $Running) {
    $Arguments = @('-u', 'server.py', '--port', $Port)
    if ($SeedMp3 -and $SeedResults) {
        $Arguments += @('--seed-mp3', ('"' + (Resolve-Path -LiteralPath $SeedMp3).Path + '"'), '--seed-results', ('"' + (Resolve-Path -LiteralPath $SeedResults).Path + '"'))
    }
    $Process = Start-Process -FilePath $Python -ArgumentList $Arguments -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $Runtime 'server.log') -RedirectStandardError (Join-Path $Runtime 'server-error.log')
    for ($Index = 0; $Index -lt 40; $Index++) {
        Start-Sleep -Milliseconds 500
        try {
            $null = Invoke-RestMethod -Uri "$Url/api/songs" -TimeoutSec 2
            $Running = $true
            break
        } catch {}
        if ($Process.HasExited) { break }
    }
    if (-not $Running) { throw "弦谱工作室启动失败，请查看 $Runtime/server-error.log" }
}
Write-Host "弦谱工作室已启动：$Url"
if (-not $NoBrowser) { Start-Process $Url }
