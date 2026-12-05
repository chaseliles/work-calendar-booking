$ErrorActionPreference = "Stop"
$root = Split-Path $PSScriptRoot -Parent
$start = Join-Path $root "deploy\start-app.ps1"
Write-Host "Restarting booking API from $root"
& $start -NoWait
Write-Host "http://127.0.0.1:3002/health"
Write-Host "Admin: http://127.0.0.1:3002/admin"
