<#
.SYNOPSIS
    Start WebCoding Harness with a tray icon when you sign in to Windows.

.DESCRIPTION
    Builds the tray program with the C# compiler that ships with Windows and
    registers a scheduled task that starts it when you sign in, as you, in your
    desktop session, without administrator rights. The tray program starts the
    server without a console window, starts it again if it stops unexpectedly,
    and shows whether it is running. Right-click the icon for the status page,
    the mode, and stopping or restarting the server.

    The server has to run in your own session: that is what lets commands act
    as you and lets the approval dialog appear on your desktop.

    Put the login password in oauth-password.txt in the data directory first
    when you use -PublicUrl. It is not passed on any command line.

.EXAMPLE
    .\install-autostart.ps1 -Workspace 'C:\src\project' -PublicUrl 'https://mcp.example.com'

.EXAMPLE
    .\install-autostart.ps1 -Workspace 'app=C:\src\app', 'docs=C:\src\docs'
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [string[]]$Workspace,

    [string[]]$PublicUrl = @(),

    # What the models are told this computer is called; empty means its host name.
    [string]$Name = '',

    [ValidateRange(1, 65535)]
    [int]$Port = 8790,

    # The status page; 0 means the MCP port plus one.
    [ValidateRange(0, 65535)]
    [int]$ConsolePort = 0,

    [ValidateSet('trusted', 'yolo')]
    [string]$Mode = 'trusted',

    [string]$DataDir = (Join-Path $env:USERPROFILE '.webcoding-harness'),

    [string]$TaskName = 'WebCoding Harness'
)

$ErrorActionPreference = 'Stop'

$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$main = Join-Path $repo 'src\main.ts'
$node = (Get-Command node -ErrorAction Stop).Source
$logs = Join-Path $DataDir 'logs'
$bin = Join-Path $DataDir 'bin'
$tray = Join-Path $bin 'WebCodingTray.exe'
$trayConfig = Join-Path $DataDir 'tray.json'
$serverLog = Join-Path $logs 'server.log'
if ($ConsolePort -eq 0) { $ConsolePort = $Port + 1 }
New-Item -ItemType Directory -Force $logs, $bin | Out-Null

if ($PublicUrl.Count -gt 0 -and -not (Test-Path (Join-Path $DataDir 'oauth-password.txt'))) {
    throw "A public URL needs a login password. Put one of at least 12 characters in $(Join-Path $DataDir 'oauth-password.txt') and run this again."
}

# The task comes first: when it cannot be registered, whatever is running now keeps running.
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction -Execute $tray -Argument "`"$trayConfig`"" -WorkingDirectory $repo
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
# Limited: the server and every command it runs have your ordinary rights, never administrator rights.
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$taskSettings = New-ScheduledTaskSettingsSet `
    -MultipleInstances IgnoreNew `
    -RestartCount 999 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable

try {
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $taskSettings `
        -Description 'WebCoding Harness: lets web chat assistants work on code on this machine. Starts its tray icon.' -Force -ErrorAction Stop | Out-Null
}
catch {
    # A task that an administrator PowerShell made can only be changed by an administrator. One that already starts this tray program will do.
    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    $same = $existing -and $existing.State -ne 'Disabled' -and @($existing.Actions).Count -eq 1 -and
        $existing.Actions[0].Execute -eq $tray -and $existing.Actions[0].Arguments -eq "`"$trayConfig`""
    if (-not $same) {
        throw "Could not register the task '$TaskName': $($_.Exception.Message) If an administrator made it earlier, remove it once in an administrator PowerShell: Unregister-ScheduledTask -TaskName '$TaskName'"
    }
}

# Stop what an earlier install started. Stopping the task ends only the program it launched, so
# the tray program (or, before it, the script launcher) and the server are ended here as well.
# A copy with --stdio belongs to the client that started it, such as a coding assistant, and is left alone.
Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
Get-Process -Name 'WebCodingTray' -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -eq $tray } |
    ForEach-Object { Stop-Process -Id $_.Id -Force; $_.WaitForExit(5000) | Out-Null }
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
    Where-Object { $_.CommandLine -and $_.CommandLine.Contains($main) -and $_.CommandLine -notmatch ' --stdio( |$)' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Remove-Item -Path (Join-Path $DataDir 'start-hidden.vbs') -ErrorAction SilentlyContinue

# Build the tray program. .NET Framework 4.x and its compiler are part of every supported Windows.
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) { $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe' }
$source = Join-Path $PSScriptRoot 'tray\WebCodingTray.cs'
$built = & $csc /nologo /target:winexe /optimize+ "/out:$tray" `
    /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.Web.Extensions.dll `
    /r:System.Management.dll /r:Microsoft.CSharp.dll /r:System.Core.dll $source 2>&1
if ($LASTEXITCODE -ne 0) {
    throw "Could not build the tray program:`n$($built -join "`n")"
}

# What the tray program starts. It quotes the arguments itself.
$serverArgs = @($main)
foreach ($entry in $Workspace) { $serverArgs += @('--workspace', $entry) }
foreach ($url in $PublicUrl) { $serverArgs += @('--public-url', $url) }
if ($Name) { $serverArgs += @('--name', $Name) }
$serverArgs += @('--port', "$Port", '--console-port', "$ConsolePort", '--mode', $Mode, '--data-dir', $DataDir)
$settings = [ordered]@{
    node        = $node
    main        = $main
    workdir     = $repo
    args        = $serverArgs
    consolePort = $ConsolePort
    dataDir     = $DataDir
    log         = $serverLog
    taskName    = $TaskName
}
ConvertTo-Json -InputObject $settings -Depth 3 | Set-Content -Path $trayConfig -Encoding utf8

$before = (Get-Date).ToUniversalTime().AddSeconds(-2)
Start-ScheduledTask -TaskName $TaskName

$health = "http://127.0.0.1:$Port/healthz"
for ($attempt = 0; $attempt -lt 75; $attempt++) {
    try {
        $status = Invoke-RestMethod $health -TimeoutSec 1
        # Only a server started just now counts: anything older is another program holding the port.
        if (([datetime]$status.started_at).ToUniversalTime() -ge $before) {
            Write-Host "WebCoding Harness is running (started $($status.started_at))."
            Write-Host "Status page: http://127.0.0.1:$ConsolePort/   Tray icon: $tray   Log: $serverLog"
            return
        }
    }
    catch {
    }
    Start-Sleep -Milliseconds 200
}
throw "The task was registered but the server did not start at $health. See $serverLog; another program may be using port $Port."
