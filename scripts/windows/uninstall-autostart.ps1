<#
.SYNOPSIS
    Stop WebCoding Harness and its tray icon, and remove the task that starts them when you sign in.

.DESCRIPTION
    The data directory (logins, remembered directories, activity, logs) is left in place.
#>
[CmdletBinding()]
param(
    [string]$TaskName = 'WebCoding Harness',

    [string]$DataDir = (Join-Path $env:USERPROFILE '.webcoding-harness'),

    # The folder of the program to stop: this one, unless setup.ps1 is replacing another.
    [string]$Program = '',

    # Only stop what is running.
    [switch]$KeepTask
)

$ErrorActionPreference = 'Stop'

if (-not $Program) { $Program = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path }
$main = Join-Path $Program 'src\main.ts'
$tray = Join-Path $DataDir 'bin\WebCodingTray.exe'

$problem = $null
$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($task) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if (-not $KeepTask) {
        try {
            Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction Stop
            Write-Host "Removed the task '$TaskName'."
        }
        catch { $problem = "The task '$TaskName' is still there: $($_.Exception.Message) If an administrator made it, run this in an administrator PowerShell." }
    }
}
elseif (-not $KeepTask) {
    Write-Host "No task named '$TaskName' is registered."
}

# Stopping the task ends only the program it launched, so the tray program and the server are ended here.
# A copy with --stdio belongs to the client that started it, and is left alone.
$trays = @(Get-Process -Name 'WebCodingTray' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $tray })
foreach ($process in $trays) {
    Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
}
$servers = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
        Where-Object { $_.CommandLine -and $_.CommandLine.Contains($main) -and $_.CommandLine -notmatch ' --stdio( |$)' })
foreach ($server in $servers) {
    Stop-Process -Id $server.ProcessId -Force -ErrorAction SilentlyContinue
}
if ($trays.Count + $servers.Count -gt 0) {
    Write-Host "Stopped the tray icon and the server."
}
if ($problem) { throw $problem }
