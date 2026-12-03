<#
.SYNOPSIS
    Stop WebCoding Harness and its tray icon, and remove the task that starts them when you sign in.

.DESCRIPTION
    The data directory (logins, remembered directories, activity, logs) is left in place.
#>
[CmdletBinding()]
param(
    [string]$TaskName = 'WebCoding Harness',

    [string]$DataDir = (Join-Path $env:USERPROFILE '.webcoding-harness')
)

$ErrorActionPreference = 'Stop'

$main = Join-Path (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path 'src\main.ts'
$tray = Join-Path $DataDir 'bin\WebCodingTray.exe'

$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($task) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "Removed the task '$TaskName'."
}
else {
    Write-Host "No task named '$TaskName' is registered."
}

# Stopping the task ends only the program it launched, so the tray program and the server are ended here.
$trays = @(Get-Process -Name 'WebCodingTray' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $tray })
foreach ($process in $trays) {
    Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
}
$servers = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
        Where-Object { $_.CommandLine -and $_.CommandLine.Contains($main) })
foreach ($server in $servers) {
    Stop-Process -Id $server.ProcessId -Force -ErrorAction SilentlyContinue
}
if ($trays.Count + $servers.Count -gt 0) {
    Write-Host "Stopped the tray icon and the server."
}
