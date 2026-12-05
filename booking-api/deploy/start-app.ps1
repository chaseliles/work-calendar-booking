param(
  [string]$HostAddr = "127.0.0.1",
  [int]$Port = 3002,
  [switch]$NoWait
)

$ErrorActionPreference = "Stop"
$root = Split-Path $PSScriptRoot -Parent
if (-not (Test-Path (Join-Path $root "server.mjs"))) { throw "server.mjs not found at $root" }

$LogDir = Join-Path $root "logs"
New-Item -ItemType Directory -Force -Path $LogDir, (Join-Path $root "data") | Out-Null

$env:Path = [System.Environment]::GetEnvironmentVariable("Path", "Machine") + ";" +
  [System.Environment]::GetEnvironmentVariable("Path", "User")

$cfgPath = Join-Path $root "config.json"
if (Test-Path $cfgPath) {
  $cfg = Get-Content $cfgPath -Raw | ConvertFrom-Json
  if ($cfg.port) { $Port = [int]$cfg.port }
  if ($cfg.host) { $HostAddr = [string]$cfg.host }
}

$node = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $node) { throw "Node.js not on PATH." }

Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
  ForEach-Object {
    Write-Host "  killing PID $($_.OwningProcess) on port $Port"
    Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue
  }
Start-Sleep -Seconds 1

$outLog = Join-Path $LogDir "work-stdout.log"
$errLog = Join-Path $LogDir "work-stderr.log"
Add-Content -Path (Join-Path $LogDir "work-start.log") -Value ("{0} starting port {1}" -f (Get-Date -Format o), $Port) -Encoding utf8

$p = Start-Process -FilePath $node.Source `
  -ArgumentList @("server.mjs") `
  -WorkingDirectory $root `
  -RedirectStandardOutput $outLog `
  -RedirectStandardError $errLog `
  -PassThru `
  -WindowStyle Hidden

$p.Id | Out-File -FilePath (Join-Path $root "work.pid") -Encoding ascii -Force
Write-Host "Started node PID $($p.Id) on ${HostAddr}:$Port"

$ok = $false
for ($i = 0; $i -lt 20; $i++) {
  Start-Sleep -Seconds 1
  if ($p.HasExited) {
    if (Test-Path $errLog) { Get-Content $errLog -Tail 40 }
    throw "work-api failed to stay running."
  }
  if (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) {
    $ok = $true
    break
  }
}
if (-not $ok) { throw "Timed out waiting for port $Port" }
Write-Host "Listening on ${HostAddr}:$Port"
if (-not $NoWait) { Wait-Process -Id $p.Id }
