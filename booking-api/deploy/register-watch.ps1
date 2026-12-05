# Run once on the host PC (as Administrator). Starts the API at boot and
# checks every 2 minutes; if it is down, it is started again.
param(
  [string]$TaskName = "Booking-API"
)

$ErrorActionPreference = "Stop"
$root = Split-Path $PSScriptRoot -Parent
$watch = Join-Path $root "deploy\ensure-running.ps1"
if (-not (Test-Path $watch)) { throw "ensure-running.ps1 not found at $watch" }

$action = New-ScheduledTaskAction -Execute "powershell.exe" `
  -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$watch`""

$boot = New-ScheduledTaskTrigger -AtStartup
$repeat = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) `
  -RepetitionInterval (New-TimeSpan -Minutes 2) `
  -RepetitionDuration (New-TimeSpan -Days 3650)

$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -MultipleInstances IgnoreNew `
  -ExecutionTimeLimit (New-TimeSpan -Minutes 5) `
  -RestartCount 3 `
  -RestartInterval (New-TimeSpan -Minutes 1)

$principal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest

Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger @($boot, $repeat) `
  -Settings $settings -Principal $principal -Force | Out-Null

Start-ScheduledTask -TaskName $TaskName
Write-Host "Task '$TaskName' installed. It starts at boot and every 2 minutes if the API is down."
Write-Host "Health: http://127.0.0.1:3002/health"
Write-Host "Admin:  http://127.0.0.1:3002/admin"
