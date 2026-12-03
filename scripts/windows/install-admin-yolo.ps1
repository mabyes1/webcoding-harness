<#
.SYNOPSIS
  Installs Admin YOLO: lets an assistant run commands as administrator for up to 30 minutes at a time,
  after you give it the 6-digit code from your authenticator app (or approve a UAC prompt from the tray).

.DESCRIPTION
  Run once from an administrator PowerShell (it asks for elevation itself otherwise). It:
    - creates C:\ProgramData\WebCodingHarness\Admin with folders only administrators can change;
    - builds the helper (WebCodingAdmin.exe) with the C# compiler that ships with Windows;
    - creates the secret for the codes and prints the setup key to add to an authenticator app
      (Google Authenticator, Microsoft Authenticator, 1Password, ...: "enter a setup key", time based);
    - registers the scheduled task "WebCoding Harness Admin" that runs the helper as SYSTEM, which your
      account may start but not change.
  Nothing runs elevated until a code (or a UAC prompt) opens it, and each opening ends after at most
  30 minutes or when the server restarts. Every request is logged in ...\Admin\public\audit.log.

.PARAMETER ShowQr
  Show the existing secret's QR code again (for a new phone).

.PARAMETER NewSecret
  Make a new secret (the old codes stop working) and print its setup key again.

.PARAMETER Uninstall
  Remove the task and the folder.
#>
param(
  [switch]$ShowQr,
  [switch]$NewSecret,
  [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$Root = 'C:\ProgramData\WebCodingHarness\Admin'
$TaskName = 'WebCoding Harness Admin'
$Sources = @((Join-Path $PSScriptRoot 'admin\WebCodingAdmin.cs'), (Join-Path $PSScriptRoot 'admin\QrCode.cs'))

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$elevated = ([Security.Principal.WindowsPrincipal]$identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $elevated) {
  Write-Host 'Asking for administrator rights (UAC)...'
  $arguments = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-NoExit', '-File', "`"$PSCommandPath`"")
  if ($NewSecret) { $arguments += '-NewSecret' }
  if ($ShowQr) { $arguments += '-ShowQr' }
  if ($Uninstall) { $arguments += '-Uninstall' }
  Start-Process -FilePath 'powershell.exe' -ArgumentList $arguments -Verb RunAs
  return
}

if ($ShowQr) {
  & "$Root\bin\WebCodingAdmin.exe" --show-setup
  return
}

if ($Uninstall) {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
  if (Test-Path $Root) { Remove-Item -Recurse -Force $Root }
  Write-Host 'Admin YOLO is removed.'
  return
}

# The account the assistants run as: the one that started this, before elevation (same SID).
$userSid = $identity.User.Value
$system = '*S-1-5-18'
$admins = '*S-1-5-32-544'
$user = "*$userSid"

function Set-Acl-Exact([string]$path, [string[]]$grants) {
  & icacls $path /inheritance:r /grant:r @grants | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "icacls failed on $path" }
}

$Parent = Split-Path $Root -Parent
foreach ($folder in @($Parent, $Root, "$Root\bin", "$Root\secret", "$Root\requests", "$Root\public", "$Root\public\responses")) {
  New-Item -ItemType Directory -Force -Path $folder | Out-Null
}
# Anyone may create folders in ProgramData, so the parent may have been made (and owned) by the user's account,
# which could then swap the helper the SYSTEM task runs. Administrators own every level, and only they change it.
& icacls $Parent /setowner '*S-1-5-32-544' /T /C | Out-Null
if ($LASTEXITCODE -ne 0) { throw "Could not take ownership of $Parent" }
Set-Acl-Exact $Parent @("${system}:F", "${admins}:F", "${user}:(RX)")
# Only SYSTEM and administrators may change anything here. The user may look in (to reach the folders below)...
Set-Acl-Exact $Root @("${system}:(OI)(CI)F", "${admins}:(OI)(CI)F", "${user}:(RX)")
# ...run the helper (the tray starts it through UAC)...
Set-Acl-Exact "$Root\bin" @("${system}:(OI)(CI)F", "${admins}:(OI)(CI)F", "${user}:(OI)(CI)RX")
# ...never read the secret...
Set-Acl-Exact "$Root\secret" @("${system}:(OI)(CI)F", "${admins}:(OI)(CI)F")
# ...leave requests (create files; not delete, rename or replace the folder itself)...
Set-Acl-Exact "$Root\requests" @("${system}:(OI)(CI)F", "${admins}:(OI)(CI)F", "${user}:(RX,WD,AD)", "${user}:(OI)(CI)(IO)M")
# ...and read the answers, the state and the audit log.
Set-Acl-Exact "$Root\public" @("${system}:(OI)(CI)F", "${admins}:(OI)(CI)F", "${user}:(OI)(CI)RX")

$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) { $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe' }
$exe = "$Root\bin\WebCodingAdmin.exe"
$built = & $csc /nologo /target:exe /optimize+ "/out:$exe" /r:System.Web.Extensions.dll /r:System.Core.dll /r:System.Drawing.dll /r:System.Windows.Forms.dll @Sources 2>&1
if ($LASTEXITCODE -ne 0) { throw "Building the helper failed:`n$built" }

$keyFile = "$Root\secret\totp.key"
if ($NewSecret -or -not (Test-Path $keyFile)) {
  $key = (& $exe --new-secret).Trim()
  if ($LASTEXITCODE -ne 0 -or -not $key) { throw 'Could not create the secret.' }
  $grouped = ($key -split '(.{4})' | Where-Object { $_ }) -join ' '
  $uri = "otpauth://totp/WebCoding%20Harness:Admin%20YOLO?secret=$key&issuer=WebCoding%20Harness&digits=6&period=30"
  Write-Host ''
  Write-Host 'Add this setup key to your authenticator app (time based, 6 digits, 30 seconds):' -ForegroundColor Yellow
  Write-Host ''
  Write-Host "    $grouped" -ForegroundColor Cyan
  Write-Host ''
  Write-Host "Or as a link: $uri"
  Write-Host 'Keep it to yourself: whoever has it can open Admin YOLO.'
  Write-Host ''
  # The same, as a QR code to scan, in a window of this elevated process (never saved as an image).
  & $exe --show-setup
} else {
  Write-Host 'The existing secret is kept (use -NewSecret to replace it).'
}

$action = New-ScheduledTaskAction -Execute $exe
$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -MultipleInstances Queue -ExecutionTimeLimit (New-TimeSpan -Minutes 15) `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $TaskName -Action $action -Principal $principal -Settings $settings -Force | Out-Null

# Your account may start the task (schtasks /run) but not read its definition into a change or alter it.
$service = New-Object -ComObject Schedule.Service
$service.Connect()
$task = $service.GetFolder('\').GetTask($TaskName)
$task.SetSecurityDescriptor("D:(A;;FA;;;SY)(A;;FA;;;BA)(A;;GRGX;;;$userSid)", 0)

# A first run as SYSTEM: answers a status request and publishes the state.
$id = 'install' + [Guid]::NewGuid().ToString('N').Substring(0, 12)
Set-Content -Path "$Root\requests\$id.json" -Value ('{"id":"' + $id + '","kind":"status"}') -Encoding ASCII
& schtasks.exe /run /tn $TaskName | Out-Null
$answer = "$Root\public\responses\$id.json"
for ($i = 0; $i -lt 100 -and -not (Test-Path $answer); $i++) { Start-Sleep -Milliseconds 200 }
if (Test-Path $answer) {
  Write-Host 'Admin YOLO is installed and closed. An assistant opens it with admin_mode after you give it a code.' -ForegroundColor Green
} else {
  Write-Warning 'The helper did not answer its first request; see the task "WebCoding Harness Admin" in Task Scheduler.'
}
