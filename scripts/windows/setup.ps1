<#
.SYNOPSIS
    Install or update WebCoding Harness on this computer, from nothing to an address a chat app can use.

.DESCRIPTION
    Asks what this computer is called and which folder the models may work in, then does the rest:
    gets Node.js and the program, makes a login password, opens a Tailscale Funnel, starts the server
    with its tray icon at every sign-in, and checks that it answers from the internet.

    Run it again to update. The name, folders, address, mode and password of an earlier install are kept.

    In a clone of the repository it installs that clone. Anywhere else it downloads the program:

        irm https://raw.githubusercontent.com/mabyes1/webcoding-harness/main/scripts/windows/setup.ps1 | iex

    Only installing Tailscale needs administrator rights, and Windows asks for them then.
    This file is ASCII and works in Windows PowerShell 5.1, which is what a new Windows has. Its messages in
    other languages are in the lang folder next to it.

.EXAMPLE
    .\setup.ps1 -Name laptop -Workspace 'C:\src'

.EXAMPLE
    .\setup.ps1 -PublicUrl 'https://mcp.example.com'

    With a tunnel of your own. Tailscale is left alone.
#>
[CmdletBinding()]
param(
    # What the models are told this computer is called.
    [string]$Name = '',

    # Folders the models may work in: a path, or name=path.
    [string[]]$Workspace = @(),

    # The address of a tunnel you run yourself. Without it, Tailscale Funnel is set up.
    [string[]]$PublicUrl = @(),

    [int]$Port = 0,

    [string]$DataDir = (Join-Path $env:USERPROFILE '.webcoding-harness'),

    # Where a downloaded program and its Node.js go.
    [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'WebCodingHarness'),

    # The program to download: an address or a local .zip.
    [string]$Archive = '',

    [string]$TaskName = 'WebCoding Harness',

    # The language of the messages, such as en or zh-TW. Without it, the first language of this Windows user.
    [string]$Language = '',

    # Ask nothing: use the values given, those of an earlier install, or the defaults.
    [switch]$Quiet
)

# Everything runs in a scope of its own, so that `irm | iex` leaves nothing behind in the session it was typed into.
& {
    param([string]$ScriptRoot)

    $ErrorActionPreference = 'Stop'
    # The progress bar makes downloads many times slower in Windows PowerShell.
    $ProgressPreference = 'SilentlyContinue'
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    $minimumNode = [version]'22.18.0'

    # The name of the translation for a language, or nothing for English and languages without one.
    function Get-TranslationName([string]$Tag) {
        if ($Tag -match '^zh') { return 'zh-TW' }
    }

    # The messages in the user's language, as a table of English text -> translation. Without one, setup speaks English.
    function Read-Translation([string]$ScriptRoot) {
        $words = @{}
        $tag = $Language
        if (-not $tag) {
            # The first language in Windows' settings. PowerShell's own culture can be another one.
            $tag = @((Get-ItemProperty 'HKCU:\Control Panel\International\User Profile' -ErrorAction SilentlyContinue).Languages)[0]
            if (-not $tag) { $tag = (Get-Culture).Name }
        }
        $name = Get-TranslationName $tag
        if (-not $name) { return $words }
        try {
            $file = if ($ScriptRoot) { Join-Path $ScriptRoot "lang\$name.json" }
            if ($file -and (Test-Path $file)) { $text = [IO.File]::ReadAllText($file) }
            else {
                $client = New-Object Net.WebClient
                $client.Encoding = [Text.Encoding]::UTF8
                $text = $client.DownloadString("https://raw.githubusercontent.com/mabyes1/webcoding-harness/main/scripts/windows/lang/$name.json")
            }
            foreach ($entry in ($text | ConvertFrom-Json).PSObject.Properties) { $words[$entry.Name] = $entry.Value }
        }
        catch { Write-Verbose "No translation: $_" }
        return $words
    }

    # A message in the user's language, with {0}, {1} filled in from the arguments after it.
    function T([string]$Text) {
        if ($words -and $words[$Text]) { $Text = $words[$Text] }
        if ($args.Count) { return $Text -f $args }
        return $Text
    }

    # Write over the line written before. Chinese characters are two columns wide, so what is left of a longer line is counted in columns.
    function Write-Over([string]$Text, [hashtable]$Line) {
        $width = 0
        foreach ($char in $Text.ToCharArray()) { $width += $(if ([int]$char -ge 0x2E80) { 2 } else { 1 }) }
        Write-Host ("`r" + $Text + ' ' * [Math]::Max(0, [int]$Line.Width - $width)) -NoNewline
        $Line.Width = $width
    }

    function Write-Step([string]$Text) { Write-Host "`n> $Text" -ForegroundColor Cyan }

    function Read-Answer([string]$Question, [string]$Default) {
        if ($Quiet) { return $Default }
        $answer = Read-Host "$Question [$Default]"
        if ([string]::IsNullOrWhiteSpace($answer)) { return $Default }
        return $answer.Trim().Trim('"')
    }

    # Why the server would not take this folder (a path, or name=path), or nothing. The rule itself is in src/core/workspace.ts.
    function Get-FolderProblem([string]$Entry) {
        $folder = $Entry -replace '^[^=\\/:]+=', '' -replace '^([A-Za-z]:)$', '$1\'
        if (-not [IO.Path]::IsPathRooted($folder)) { return T 'Give the folder as a full path, like C:\src. Got: {0}' $folder }
        $full = [IO.Path]::GetFullPath($folder).TrimEnd('\')
        if ($full -eq [IO.Path]::GetPathRoot("$full\").TrimEnd('\') -or $full -eq $env:USERPROFILE.TrimEnd('\')) {
            return T 'Not a whole drive or your whole user folder: models could change everything in it. Give a folder inside, like {0}' (Join-Path "$full\" 'WebCoding')
        }
    }

    function Get-Architecture {
        # An emulated PowerShell reports its own architecture; the registry has the computer's.
        $machine = (Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Environment').PROCESSOR_ARCHITECTURE
        if ($machine -eq 'ARM64') { return 'arm64' }
        if ($machine -eq 'AMD64') { return 'x64' }
        throw (T 'This kind of processor is not supported: {0}.' $machine)
    }

    function Save-Url([string]$Url, [string]$File) {
        Invoke-WebRequest -Uri $Url -OutFile $File -UseBasicParsing -TimeoutSec 300
    }

    function Expand-Zip([string]$File, [string]$Folder) {
        New-Item -ItemType Directory -Force $Folder | Out-Null
        # Windows' own tar: much faster than Expand-Archive. By full path, since Git brings a tar that cannot read zip files.
        & (Join-Path $env:WINDIR 'System32\tar.exe') -xf $File -C $Folder
        if ($LASTEXITCODE -ne 0) { throw (T 'Could not unpack {0}.' $File) }
    }

    # What an earlier install starts the server with: its main.ts, and a table of option -> values.
    function Read-EarlierInstall {
        $found = @{}
        $file = Join-Path $DataDir 'tray.json'
        if (-not (Test-Path $file)) { return $found }
        $list = @((Get-Content -Raw -Encoding UTF8 $file | ConvertFrom-Json).args)
        $found['main'] = $list[0]
        for ($i = 1; $i -lt $list.Count - 1; $i += 2) {
            $found[$list[$i]] = @($found[$list[$i]] | Where-Object { $_ }) + $list[$i + 1]
        }
        return $found
    }

    # A node.exe that is new enough and has npm: one downloaded before, the one on PATH, or a new download.
    # With -Own, not the one on PATH. It goes first on PATH, where npm and install-autostart.ps1 look for it.
    function Get-Node([switch]$Own) {
        $found = Find-Node -Own:$Own
        $env:PATH = "$(Split-Path $found);$env:PATH"
        return $found
    }

    function Find-Node([switch]$Own) {
        $candidates = @(Get-ChildItem $InstallDir -Directory -Filter 'node-v*' | ForEach-Object { Join-Path $_.FullName 'node.exe' })
        if (-not $Own) { $candidates += @(Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | ForEach-Object { $_.Source }) }
        foreach ($candidate in $candidates) {
            if (-not (Test-Path (Join-Path (Split-Path $candidate) 'npm.cmd'))) { continue }
            $text = [string](& $candidate --version)
            if ($text -match '^v(\d+\.\d+\.\d+)$' -and [version]$Matches[1] -ge $minimumNode) {
                Write-Host "Node.js $text ($candidate)"
                return $candidate
            }
        }
        $base = 'https://nodejs.org/dist/latest-v24.x'
        $sums = [string](Invoke-RestMethod "$base/SHASUMS256.txt" -TimeoutSec 60)
        if ($sums -notmatch "(?m)^([0-9a-f]{64})\s+(node-v[\d.]+-win-$(Get-Architecture))\.zip\s*$") {
            throw (T 'Could not find a Node.js download at {0}.' $base)
        }
        $sum = $Matches[1]
        $release = $Matches[2]
        Write-Host (T 'Downloading {0} (used only by WebCoding Harness)' $release)
        $zip = Join-Path $staging 'node.zip'
        Save-Url "$base/$release.zip" $zip
        if ((Get-FileHash $zip -Algorithm SHA256).Hash -ne $sum) { throw (T 'The Node.js download is damaged. Run this again.') }
        Expand-Zip $zip $staging
        Move-Item (Join-Path $staging $release) $InstallDir
        return Join-Path $InstallDir "$release\node.exe"
    }

    function Install-Packages([string]$Folder) {
        Push-Location $Folder
        try {
            # npm.cmd by name: plain `npm` can be npm.ps1, which a new Windows refuses to run.
            $install = { param($with) & (Join-Path (Split-Path $with) 'npm.cmd') ci --omit=dev --no-audit --no-fund --loglevel=error | Out-Null }
            & $install $node
            if ($LASTEXITCODE -ne 0 -and -not $node.StartsWith($InstallDir, 'OrdinalIgnoreCase')) {
                # The npm someone else installed can be broken: winget has left files out of it.
                Write-Host (T 'The npm of this computer did not work. Trying again with a Node.js of our own.') -ForegroundColor Yellow
                & $install (Get-Node -Own)
            }
            if ($LASTEXITCODE -ne 0) { throw (T 'npm could not install the packages. The messages above say why.') }
        }
        finally { Pop-Location }
    }

    # Download the program and its packages, ready to be put in place.
    function Get-Program {
        $source = if ($Archive) { $Archive } else { 'https://github.com/mabyes1/webcoding-harness/archive/refs/heads/main.zip' }
        Write-Host (T 'Getting {0}' $source)
        $zip = Join-Path $staging 'program.zip'
        if (Test-Path $source -PathType Leaf) { Copy-Item $source $zip } else { Save-Url $source $zip }
        $unpacked = Join-Path $staging 'program'
        Expand-Zip $zip $unpacked
        # GitHub puts everything in one folder named after the branch.
        $folder = @($unpacked) + @(Get-ChildItem $unpacked -Directory | ForEach-Object { $_.FullName }) |
            Where-Object { Test-Path (Join-Path $_ 'src\main.ts') } | Select-Object -First 1
        if (-not $folder) { throw (T '{0} does not contain WebCoding Harness.' $source) }
        Install-Packages $folder
        return $folder
    }

    # Replace the installed program. If the new one cannot be put there, the old one comes back.
    function Switch-Program([string]$New, [string]$App) {
        $old = Join-Path $staging 'app.old'
        if (Test-Path $App) { Move-Item $App $old }
        try { Move-Item $New $App }
        catch {
            if (Test-Path $old) { Move-Item $old $App }
            throw
        }
    }

    # Run one of the other scripts. In a process of its own, because the execution policy may refuse script files here.
    function Invoke-Script([string]$File, [hashtable]$Arguments) {
        $quote = { param($value) "'" + ([string]$value).Replace("'", "''") + "'" }
        $call = "& $(& $quote $File)"
        foreach ($key in $Arguments.Keys) {
            if ($Arguments[$key] -is [bool]) { $call += " -${key}:`$$($Arguments[$key])" }
            else { $call += " -$key " + ((@($Arguments[$key]) | ForEach-Object { & $quote $_ }) -join ',') }
        }
        $command = "try { $call } catch { Write-Host `$_ -ForegroundColor Red; exit 1 }"
        $runner = Join-Path $staging 'run.ps1'
        # With a byte order mark, so Windows PowerShell reads paths in any language correctly.
        [IO.File]::WriteAllText($runner, $command, (New-Object Text.UTF8Encoding $true))
        & (Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe') -NoProfile -ExecutionPolicy Bypass -File $runner | Tee-Object -Variable output | Out-Null
        if ($LASTEXITCODE -ne 0) {
            $output | Out-Host
            throw (T '{0} did not finish. The message above says why.' (Split-Path -Leaf $File))
        }
    }

    function New-Password {
        # No characters that are easily mistaken for each other. 20 of 31 is about 99 bits.
        $alphabet = 'abcdefghjkmnpqrstuvwxyz23456789'
        $random = [Security.Cryptography.RandomNumberGenerator]::Create()
        $byte = New-Object byte[] 1
        $text = ''
        while ($text.Length -lt 20) {
            $random.GetBytes($byte)
            # 248 is the largest multiple of 31 in a byte; dropping the rest keeps every letter equally likely.
            if ($byte[0] -lt 248) { $text += $alphabet[$byte[0] % 31] }
        }
        return $text -replace '(.{5})(?=.)', '$1-'
    }

    function Install-Tailscale {
        $exe = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'
        if (Test-Path $exe) { return $exe }
        $architecture = if ((Get-Architecture) -eq 'arm64') { 'arm64' } else { 'amd64' }
        $msi = Join-Path $staging 'tailscale.msi'
        Write-Host (T 'Downloading Tailscale')
        Save-Url "https://pkgs.tailscale.com/stable/tailscale-setup-latest-$architecture.msi" $msi
        $signature = Get-AuthenticodeSignature $msi
        if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'O="?Tailscale Inc') {
            throw (T 'The Tailscale download is not signed by Tailscale. It was not installed.')
        }
        Write-Host (T 'Windows now asks for permission to install Tailscale.')
        $process = Start-Process msiexec.exe -ArgumentList "/i `"$msi`" /passive /norestart" -Verb RunAs -Wait -PassThru
        if (-not (Test-Path $exe)) { throw (T 'Tailscale was not installed (code {0}).' $process.ExitCode) }
        return $exe
    }

    function Get-TailscaleStatus([string]$Exe) {
        $text = & $Exe status --json | Out-String
        if ($text.Trim()) { return $text | ConvertFrom-Json }
    }

    # Why the Funnel address cannot be used for this port, or nothing when it can. Somebody's existing setup is never replaced.
    function Get-FunnelConflict($Funnel, [string]$HostName, [int]$Port) {
        $site = if ($Funnel.Web) { $Funnel.Web.PSObject.Properties | Where-Object { $_.Name -eq "${HostName}:443" } }
        if (-not $site) {
            if ($Funnel.TCP.'443') { return T 'Tailscale already uses port 443 of {0} for something else.' $HostName }
            return
        }
        foreach ($handler in $site.Value.Handlers.PSObject.Properties) {
            if ($handler.Name -ne '/' -or $handler.Value.Proxy -notmatch "^http://(127\.0\.0\.1|localhost):$Port/?$") {
                $target = if ($handler.Value.Proxy) { $handler.Value.Proxy } else { T 'something else' }
                return T '{0} already leads to {1}.' "https://$HostName$($handler.Name)" $target
            }
        }
    }

    # Sign in to Tailscale if needed, open the Funnel, and return this computer's public address.
    function Open-Funnel([int]$Port) {
        $exe = Install-Tailscale
        $status = Get-TailscaleStatus $exe
        if (-not $status -or $status.BackendState -ne 'Running') {
            Write-Host (T 'Sign in to Tailscale: open the address below. A free account is enough.')
            & $exe up | Out-Host
            $status = Get-TailscaleStatus $exe
            if (-not $status -or $status.BackendState -ne 'Running') { throw (T 'Tailscale is not connected. Sign in from its tray icon and run this again.') }
        }
        $hostName = ([string]$status.Self.DNSName).TrimEnd('.')
        if (-not $hostName) { throw (T 'Tailscale has no name for this computer. Turn on MagicDNS at {0} and run this again.' 'https://login.tailscale.com/admin/dns') }

        $funnel = & $exe funnel status --json | Out-String | ConvertFrom-Json
        $conflict = Get-FunnelConflict $funnel $hostName $Port
        if ($conflict) {
            throw ("$conflict " + (T "It was left as it is. Remove it with 'tailscale funnel reset', or use a tunnel of your own with -PublicUrl."))
        }
        if (-not $funnel.AllowFunnel."${hostName}:443") {
            Write-Host (T 'The first time, Tailscale shows an address where you allow Funnel. Setup goes on by itself afterwards.')
            & $exe funnel --bg $Port | Out-Host
            if ($LASTEXITCODE -ne 0) { throw (T 'Tailscale could not open the Funnel. The message above says why.') }
        }
        return "https://$hostName"
    }

    # Ask for the server the way the internet does. This computer would reach its own Funnel address inside the
    # tailnet, which works even when the Funnel does not, so the address is looked up in public DNS.
    function Test-PublicAddress([string]$Url, [int]$Port, [int]$Seconds) {
        $hostName = ([uri]$Url).Host
        $started = ConvertFrom-Health (Get-Health "http://127.0.0.1:$Port")
        $began = Get-Date
        $line = @{}
        $reached = $false
        while (-not $reached) {
            $state = T 'the new address is not known on the internet yet'
            try {
                $answer = Invoke-RestMethod "https://dns.google/resolve?name=$hostName&type=A" -TimeoutSec 10
                $address = @($answer.Answer | Where-Object { $_.type -eq 1 } | ForEach-Object { $_.data })[0]
                if ($address) {
                    $state = T 'the address is known, the server does not answer through it yet'
                    # The same start time: the answer came from this server and not from another one at that address.
                    $reached = (ConvertFrom-Health (Get-Health $Url "${hostName}:443:$address")) -eq $started
                }
            }
            catch { Write-Verbose "Not yet: $_" }
            $waited = [int]((Get-Date) - $began).TotalSeconds
            if ($reached -or $waited -ge $Seconds) { break }
            # On one line that keeps changing, so that waiting does not look like hanging.
            Write-Over (T '  Waited {0} s of at most {1} s: {2}' $waited $Seconds $state) $line
            Start-Sleep -Seconds 3
        }
        Write-Host ''
        return $reached
    }

    function Get-Health([string]$Url, [string]$Resolve) {
        $options = @('-s', '-m', '10')
        if ($Resolve) { $options += @('--resolve', $Resolve) }
        return & (Join-Path $env:WINDIR 'System32\curl.exe') @options "$Url/healthz" | Out-String
    }

    # The start time as text. Not through ConvertFrom-Json, which turns it into a date in some versions of PowerShell.
    function ConvertFrom-Health([string]$Text) {
        if ($Text -match '"started_at"\s*:\s*"([^"]+)"') { return $Matches[1] }
        throw (T 'The server did not answer.')
    }

    # The browsers the server knows: connected, paired, and pending (asking to be paired).
    function Get-Browsers([int]$ConsolePort) {
        return (Invoke-RestMethod "http://127.0.0.1:$ConsolePort/api/status" -TimeoutSec 5).browsers
    }

    # The letter pressed since the last look, or nothing. A window without a keyboard to read, such as ISE, has none.
    function Read-Key {
        try { if ([Console]::KeyAvailable) { return [string][Console]::ReadKey($true).Key } } catch { Write-Verbose "No keys here: $_" }
    }

    # Wait for the browser to get to the next stage. Nothing when it did not in time, or the user skipped it.
    function Wait-Browser([int]$ConsolePort, [string]$For, [int]$Seconds, [string]$Folder) {
        $began = Get-Date
        $line = @{}
        while ($true) {
            $browsers = try { Get-Browsers $ConsolePort } catch { $null }
            $found = @($browsers.paired) + $(if ($For -eq 'pending') { @($browsers.pending) }) | Where-Object { $_ } | Select-Object -Last 1
            $waited = [int]((Get-Date) - $began).TotalSeconds
            if ($found -or $waited -ge $Seconds) { break }
            $key = Read-Key
            if ($key -eq 'S') { break }
            if ($key -eq 'C') { Set-Clipboard $Folder }
            $text = if ($For -eq 'pending') { T '     Waiting for you to load it: {0} s of at most {1} s' $waited $Seconds }
            else { T '     Waiting for you to press "Allow": {0} s of at most {1} s' $waited $Seconds }
            Write-Over $text $line
            Start-Sleep -Seconds 1
        }
        Write-Host ''
        return $found
    }

    # Browsers let nobody but their user load an extension from a folder, so this goes through it with them.
    function Install-Extension([string]$Folder, [int]$ConsolePort) {
        $browser = foreach ($name in 'chrome', 'msedge') {
            foreach ($root in 'HKCU:', 'HKLM:') {
                $key = Get-Item "$root\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\$name.exe" -ErrorAction SilentlyContinue
                if ($key -and (Test-Path ([string]$key.GetValue('')).Trim('"'))) { @{ Name = $name; Exe = ([string]$key.GetValue('')).Trim('"') } }
            }
        }
        $browser = @($browser)[0]
        if (-not $browser) { Write-Host (T 'Neither Chrome nor Edge is installed, so there is nothing to add it to.'); return }
        $page = if ($browser.Name -eq 'chrome') { 'chrome://extensions' } else { 'edge://extensions' }
        # A browser does not open this page when another program asks for it.
        Set-Clipboard $page
        Start-Process $browser.Exe '--new-window about:blank'
        Write-Host ("`n" + (T '  1. In the browser window that opened, paste the address (it is copied: {0}) and press Enter.' $page))
        Write-Host (T '     Turn on "Developer mode" there.')
        Read-Host (T '     Then press Enter here') | Out-Null
        Set-Clipboard $Folder
        Write-Host ("`n" + (T '  2. Press "Load unpacked", paste the folder (it is copied) and choose it:'))
        Write-Host "     $Folder"
        Write-Host (T '     Setup goes on by itself after that. Here you can press C to copy the folder again, or S to skip this.')
        $found = Wait-Browser $ConsolePort 'pending' 600 $Folder
        if ($found -and $found.code) {
            Write-Host ("`n" + (T '  3. Press "Allow" on the page that opens now. The code there is {0}.' $found.code))
            Start-Process "http://127.0.0.1:$ConsolePort/"
            $found = Wait-Browser $ConsolePort 'paired' 240 $Folder
        }
        if ($found) { Write-Host (T '  The browser is connected.') -ForegroundColor Green; return }
        Write-Host (T '  The browser did not connect. Nothing else depends on it: run setup again to try once more.') -ForegroundColor Yellow
    }

    # --- What to install -------------------------------------------------------------------------------

    $words = Read-Translation $ScriptRoot
    Write-Host (T 'WebCoding Harness setup') -ForegroundColor Cyan
    $earlier = Read-EarlierInstall
    $clone = if ($ScriptRoot) { Split-Path (Split-Path $ScriptRoot) }
    if ($clone -and -not (Test-Path (Join-Path $clone '.git'))) { $clone = $null }
    if ($earlier['main'] -and -not $clone -and -not $Archive) {
        # Somebody who works on the code should not find it replaced by a downloaded copy.
        $used = Split-Path (Split-Path $earlier['main'])
        if (Test-Path (Join-Path $used '.git')) { throw (T 'This computer runs WebCoding Harness from the clone in {0}. Update it with git pull, then run {1}' $used "$used\scripts\windows\setup.ps1") }
    }
    if ($earlier.Count) { Write-Host (T 'Found an earlier install: its settings and password are kept.') }
    if (-not $Name) {
        $Name = if ($earlier['--name']) { $earlier['--name'][0] }
        else { Read-Answer (T 'What do you call this computer? For example laptop or office') $env:COMPUTERNAME.ToLowerInvariant() }
    }
    if (-not $Workspace.Count) {
        # An earlier setup may have stopped at a folder the server does not take. Then ask again.
        $Workspace = @($earlier['--workspace'] | Where-Object { $_ -and -not (Get-FolderProblem $_) })
        while (-not $Workspace.Count) {
            $answer = Read-Answer (T 'Which folder may the models work in?') (Join-Path $env:USERPROFILE 'WebCoding')
            $problem = Get-FolderProblem $answer
            if ($problem) { Write-Host $problem -ForegroundColor Yellow } else { $Workspace = @($answer) }
        }
    }
    if (-not $PublicUrl.Count -and $earlier['--public-url']) { $PublicUrl = $earlier['--public-url'] }
    $consolePort = if ($Port) { $Port + 1 } elseif ($earlier['--console-port']) { [int]$earlier['--console-port'][0] } else { 0 }
    if (-not $Port) { $Port = if ($earlier['--port']) { [int]$earlier['--port'][0] } else { 8790 } }
    if (-not $consolePort) { $consolePort = $Port + 1 }
    $mode = if ($earlier['--mode']) { $earlier['--mode'][0] } else { 'trusted' }
    foreach ($entry in $Workspace) {
        $problem = Get-FolderProblem $entry
        if ($problem) { throw $problem }
        $folder = $entry -replace '^[^=\\/:]+=', ''
        if (-not (Test-Path $folder)) {
            New-Item -ItemType Directory -Force $folder | Out-Null
            Write-Host (T 'Created {0}' $folder)
        }
    }

    New-Item -ItemType Directory -Force $InstallDir, $DataDir | Out-Null
    $staging = Join-Path $InstallDir "setup-$PID"
    New-Item -ItemType Directory -Force $staging | Out-Null
    try {
        # Everything that can fail for a reason outside this computer comes first, while an earlier version keeps running.
        Write-Step (T 'Getting the program')
        $node = Get-Node
        $new = $null
        if ($clone -and -not $Archive) {
            $app = $clone
            Write-Host (T 'Using the clone in {0}' $clone)
            if (-not (Test-Path (Join-Path $clone 'node_modules'))) { Install-Packages $clone }
        }
        else {
            $app = Join-Path $InstallDir 'app'
            $new = Get-Program
        }

        $passwordFile = Join-Path $DataDir 'oauth-password.txt'
        if (-not (Test-Path $passwordFile) -or -not ([string](Get-Content -Raw $passwordFile)).Trim()) {
            [IO.File]::WriteAllText($passwordFile, (New-Password))
            Write-Host (T 'Made a login password: {0}' $passwordFile)
        }

        Write-Step (T 'Opening the way in from the internet')
        if (-not $PublicUrl.Count) { $PublicUrl = @(Open-Funnel $Port) }
        Write-Host (T 'Address: {0}' ($PublicUrl -join ', '))

        Write-Step (T 'Starting the server')
        $main = Join-Path $app 'src\main.ts'
        if ($earlier['main'] -and ($new -or $earlier['main'] -ne $main)) {
            # In the same clone, install-autostart.ps1 does this.
            $stop = Join-Path $(if ($new) { $new } else { $app }) 'scripts\windows\uninstall-autostart.ps1'
            Invoke-Script $stop @{ TaskName = $TaskName; DataDir = $DataDir; Program = (Split-Path (Split-Path $earlier['main'])); KeepTask = $true }
        }
        if ($new) { Switch-Program $new $app }
        Invoke-Script (Join-Path $app 'scripts\windows\install-autostart.ps1') @{
            Name = $Name; Workspace = $Workspace; PublicUrl = $PublicUrl; Port = $Port; ConsolePort = $consolePort
            Mode = $mode; DataDir = $DataDir; TaskName = $TaskName
        }
        Write-Host (T 'The server is running.')

        Write-Step (T 'Checking it from the internet. The first time can take a few minutes.')
        $reached = Test-PublicAddress $PublicUrl[0] $Port $(if ($earlier.Count) { 30 } else { 240 })
    }
    finally {
        Remove-Item -Recurse -Force $staging -ErrorAction SilentlyContinue
    }

    $extension = Join-Path $app 'extension'
    if (-not @((Get-Browsers $consolePort).paired | Where-Object { $_ }).Count) {
        Write-Step (T 'Browser extension: a side panel that shows what the models do, and lets them work in web pages')
        if ($Quiet) { Write-Host (T 'Not added yet. Its folder is shown below.') }
        elseif ((Read-Answer (T 'Add it to your browser now? (y/n)') 'y') -notmatch '^(n|\u4e0d|\u5426)') { Install-Extension $extension $consolePort }
        else { Write-Host (T 'Run setup again when you want it, or load the folder shown below yourself.') }
    }

    # --- What to do in the chat app --------------------------------------------------------------------

    $address = "$($PublicUrl[0])/mcp"
    if ($reached) { Write-Host ("`n" + (T 'Ready: {0} answers from the internet.' $Name)) -ForegroundColor Green }
    else {
        Write-Host ("`n" + (T 'The server runs, but it did not answer from the internet yet.')) -ForegroundColor Yellow
        Write-Host (T 'A new address can take ten minutes to work. Try it from your phone: {0}' "$($PublicUrl[0])/healthz")
    }
    Write-Host ("`n" + (T 'Add it to your chat app as a custom connector:') + "`n")
    Write-Host (T '  Name         {0}' $Name)
    Write-Host (T "               In Gemini: {0}  (the extension's auto-approve looks for the first part)" "Webcoding Harness! $Name")
    Write-Host (T '  Description  {0}' (T 'Files, commands and apps on my computer {0}' $Name))
    Write-Host (T '  Address      {0}' $address)
    Write-Host (T '  Password     in {0}' $passwordFile)
    Write-Host (T '               Later: right-click the tray icon, Copy login password')
    Write-Host ("`n" + (T 'Browser extension, to load on {0}:' 'chrome://extensions') + "`n")
    Write-Host (T '  Folder       {0}' $extension)
    Write-Host (T '               Later: right-click the tray icon, Open browser extension folder')
    Write-Host ("`n" + (T 'The app asks for the password once. Status page: {0}' "http://127.0.0.1:$consolePort/"))
    if (-not (Get-Command git.exe -ErrorAction SilentlyContinue)) {
        Write-Host (T 'Git is not installed. Everything but the git tools works without it: {0}' 'https://git-scm.com/download/win')
    }
    while (-not $Quiet) {
        $choice = (Read-Host ("`n" + (T 'A = copy the address, P = copy the password, E = copy the extension folder, Enter = done'))).Trim()
        if ($choice -eq 'a') { Set-Clipboard $address; Write-Host (T 'Copied the address.') }
        elseif ($choice -eq 'p') { Set-Clipboard ([string](Get-Content -Raw $passwordFile)).Trim(); Write-Host (T 'Copied the password.') }
        elseif ($choice -eq 'e') { Set-Clipboard $extension; Write-Host (T 'Copied the extension folder.') }
        else { break }
    }
} $PSScriptRoot
