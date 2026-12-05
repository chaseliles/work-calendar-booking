# If port 3002 is already listening, do nothing. Otherwise start the API.
param([int]$Port = 3002)

$ErrorActionPreference = "Stop"
$root = Split-Path $PSScriptRoot -Parent
$start = Join-Path $PSScriptRoot "start-app.ps1"
$cfgPath = Join-Path $root "config.json"
if (Test-Path $cfgPath) {
  $cfg = Get-Content $cfgPath -Raw | ConvertFrom-Json
  if ($cfg.port) { $Port = [int]$cfg.port }
}

$env:Path = [System.Environment]::GetEnvironmentVariable("Path", "Machine") + ";" +
  [System.Environment]::GetEnvironmentVariable("Path", "User")

$up = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
if ($up) { exit 0 }

& $start -Port $Port -NoWait
