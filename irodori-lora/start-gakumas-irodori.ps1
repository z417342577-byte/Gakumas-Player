[CmdletBinding()]
param(
    [int]$GakumasPort = 4173,
    [int]$BridgePort = 7862,
    [int]$PreferredUpstreamPort = 8088,
    [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$logDir = Join-Path $scriptDir 'logs'
$irodoriRoot = 'D:\bot\Irodori-TTS'
$gakumasRoot = 'D:\gakumas'
$python = Join-Path $irodoriRoot '.venv\Scripts\python.exe'
$node = Join-Path $gakumasRoot '.runtime\node\node.exe'
$loraRoot = Join-Path $irodoriRoot 'lora'
$started = New-Object Collections.ArrayList

New-Item -ItemType Directory -Path $logDir -Force | Out-Null

function Get-HttpJson {
    param([string]$Url, [int]$TimeoutSec = 2)
    try {
        return Invoke-RestMethod -UseBasicParsing -Uri $Url -TimeoutSec $TimeoutSec -ErrorAction Stop
    }
    catch {
        return $null
    }
}

function Get-HttpStatus {
    param([string]$Url, [int]$TimeoutSec = 2)
    try {
        $response = Invoke-WebRequest -UseBasicParsing -Uri $Url -TimeoutSec $TimeoutSec -ErrorAction Stop
        return [int]$response.StatusCode
    }
    catch {
        return 0
    }
}

function Test-LocalPort {
    param([int]$Port)
    $client = New-Object Net.Sockets.TcpClient
    try {
        $async = $client.BeginConnect('127.0.0.1', $Port, $null, $null)
        if (-not $async.AsyncWaitHandle.WaitOne(500)) { return $false }
        $client.EndConnect($async)
        return $true
    }
    catch {
        return $false
    }
    finally {
        $client.Close()
    }
}

function Find-FreePort {
    param([int]$StartPort)
    for ($port = $StartPort; $port -lt ($StartPort + 40); $port++) {
        if (-not (Test-LocalPort $port)) { return $port }
    }
    throw "No free local port was found starting at $StartPort."
}

function Stop-LocalListener {
    param([int]$Port)
    $lines = @(netstat -ano | Select-String -Pattern ("^\s*TCP\s+127\.0\.0\.1:{0}\s+.*LISTENING\s+\d+\s*$" -f $Port))
    foreach ($line in $lines) {
        if ($line.Line -match 'LISTENING\s+(\d+)\s*$') {
            Stop-Process -Id ([int]$Matches[1]) -Force -ErrorAction SilentlyContinue
        }
    }
}

function Start-ManagedRunner {
    param([string]$Name, [string]$Runner, [string[]]$RunnerArgs, [string]$LogFile)
    $argLine = ($RunnerArgs | ForEach-Object {
        if ($_ -match '\s') { '"' + $_ + '"' } else { $_ }
    }) -join ' '
    $process = Start-Process -FilePath $Runner -ArgumentList $argLine -WindowStyle Hidden -PassThru
    $entry = [pscustomobject]@{ Name = $Name; Process = $process; Log = $LogFile }
    [void]$started.Add($entry)
    Write-Host ("Started {0} (PID {1}). Log: {2}" -f $Name, $process.Id, $LogFile)
    return $process
}

function Show-ProcessFailure {
    param([string]$Name, [string]$LogFile)
    Write-Host ""
    Write-Host ("{0} failed or exited. Last log lines from {1}:" -f $Name, $LogFile) -ForegroundColor Red
    if (Test-Path -LiteralPath $LogFile) {
        Get-Content -LiteralPath $LogFile -Tail 30 | ForEach-Object { Write-Host $_ }
    }
}

function Test-IrodoriHealth {
    param($Health)
    if ($null -eq $Health) { return $false }
    if ($Health.status -ne 'ok') { return $false }
    if ($Health.model.id -ne 'irodori-tts') { return $false }
    if ($Health.model.compile_model -eq $true) { return $false }
    $checkpoint = [string]$Health.runtime.checkpoint
    $hfCheckpoint = [string]$Health.model.hf_checkpoint
    return ($checkpoint -match 'Irodori-TTS-v4\.1-Small' -or $hfCheckpoint -match 'Irodori-TTS-v4\.1-Small')
}

try {
    foreach ($required in @($python, $node, $loraRoot, $gakumasRoot)) {
        if (-not (Test-Path -LiteralPath $required)) {
            throw "Required path was not found: $required"
        }
    }

    if (Test-LocalPort $GakumasPort) {
        $existingRoot = Get-HttpStatus ("http://127.0.0.1:{0}/" -f $GakumasPort)
        if ($existingRoot -ne 200) {
            throw "Port $GakumasPort is already used by another program. Close it or choose another -GakumasPort."
        }
    }

    $upstreamPort = $null
    $preferredHealth = Get-HttpJson ("http://127.0.0.1:{0}/health" -f $PreferredUpstreamPort)
    if (Test-IrodoriHealth $preferredHealth) {
        $upstreamPort = $PreferredUpstreamPort
        Write-Host ("Reusing Irodori-TTS v4.1-Small already running on port {0}." -f $upstreamPort)
    }
    else {
        if (Test-LocalPort $PreferredUpstreamPort) {
            $upstreamPort = Find-FreePort ($PreferredUpstreamPort + 1)
        }
        else {
            $upstreamPort = $PreferredUpstreamPort
        }
        $serverLog = Join-Path $logDir 'irodori-server.log'
        $serverProcess = Start-ManagedRunner -Name 'Irodori-TTS v4.1-Small' `
            -Runner (Join-Path $scriptDir 'run-irodori-server.cmd') -RunnerArgs @([string]$upstreamPort) -LogFile $serverLog
        Write-Host 'Loading Irodori-TTS v4.1-Small onto the GPU. First startup normally takes about 40 seconds...'
        $deadline = [DateTime]::UtcNow.AddSeconds(240)
        $upstreamHealth = $null
        while ([DateTime]::UtcNow -lt $deadline) {
            Start-Sleep -Seconds 1
            if ($serverProcess.HasExited) {
                Show-ProcessFailure 'Irodori-TTS server' $serverLog
                throw 'Irodori-TTS server exited before it became ready.'
            }
            $upstreamHealth = Get-HttpJson ("http://127.0.0.1:{0}/health" -f $upstreamPort)
            if ((Test-IrodoriHealth $upstreamHealth) -and $upstreamHealth.runtime.loaded -eq $true) {
                break
            }
        }
        if (-not ((Test-IrodoriHealth $upstreamHealth) -and $upstreamHealth.runtime.loaded -eq $true)) {
            Show-ProcessFailure 'Irodori-TTS server' $serverLog
            throw 'Timed out waiting for Irodori-TTS v4.1-Small to load.'
        }
        Write-Host ("Irodori-TTS v4.1-Small is ready on port {0}." -f $upstreamPort)
    }

$requiredBridgeVersion = 3
    $bridgeHealth = Get-HttpJson ("http://127.0.0.1:{0}/health" -f $BridgePort)
    if ($null -ne $bridgeHealth -and $bridgeHealth.bridge.name -eq 'gakumas-lora-bridge') {
        $expectedUpstream = "http://127.0.0.1:$upstreamPort"
        if ($bridgeHealth.bridge.upstream -ne $expectedUpstream) {
            throw "Port $BridgePort already has the bridge configured for $($bridgeHealth.bridge.upstream), expected $expectedUpstream. Close it and retry."
        }
        $installedBridgeVersion = 0
        if ($null -ne $bridgeHealth.bridge.version) {
            $installedBridgeVersion = [int]$bridgeHealth.bridge.version
        }
        if ($installedBridgeVersion -lt $requiredBridgeVersion) {
            Write-Host ("Replacing outdated Gakumas LoRA bridge v{0} with v{1}..." -f $installedBridgeVersion, $requiredBridgeVersion)
            Stop-LocalListener $BridgePort
            $deadline = [DateTime]::UtcNow.AddSeconds(10)
            while ((Test-LocalPort $BridgePort) -and [DateTime]::UtcNow -lt $deadline) {
                Start-Sleep -Milliseconds 250
            }
            if (Test-LocalPort $BridgePort) {
                throw "Could not stop the outdated bridge on port $BridgePort."
            }
            $bridgeHealth = $null
        }
        else {
            Write-Host ("Reusing Gakumas LoRA bridge v{0} already running on port {1}." -f $installedBridgeVersion, $BridgePort)
        }
    }
    if ($null -eq $bridgeHealth) {
        if (Test-LocalPort $BridgePort) {
            throw "Port $BridgePort is already used by another program. Close it or choose another -BridgePort."
        }
        $bridgeLog = Join-Path $logDir 'bridge.log'
        $bridgeProcess = Start-ManagedRunner -Name 'Gakumas LoRA bridge' `
            -Runner (Join-Path $scriptDir 'run-bridge.cmd') -RunnerArgs @([string]$upstreamPort, [string]$BridgePort) -LogFile $bridgeLog
        $deadline = [DateTime]::UtcNow.AddSeconds(20)
        $readyBridge = $null
        while ([DateTime]::UtcNow -lt $deadline) {
            Start-Sleep -Milliseconds 400
            if ($bridgeProcess.HasExited) {
                Show-ProcessFailure 'Gakumas LoRA bridge' $bridgeLog
                throw 'Gakumas LoRA bridge exited before it became ready.'
            }
            $readyBridge = Get-HttpJson ("http://127.0.0.1:{0}/health" -f $BridgePort)
            if ($null -ne $readyBridge -and $readyBridge.bridge.name -eq 'gakumas-lora-bridge' -and [int]$readyBridge.bridge.version -ge $requiredBridgeVersion) { break }
        }
        if ($null -eq $readyBridge -or $readyBridge.bridge.name -ne 'gakumas-lora-bridge' -or [int]$readyBridge.bridge.version -lt $requiredBridgeVersion) {
            Show-ProcessFailure 'Gakumas LoRA bridge' $bridgeLog
            throw 'Timed out waiting for the Gakumas LoRA bridge.'
        }
        Write-Host ("Gakumas LoRA bridge v{0} is ready on port {1}." -f $requiredBridgeVersion, $BridgePort)
    }

    $voiceInfo = Get-HttpJson ("http://127.0.0.1:{0}/v1/audio/lora-voices" -f $BridgePort)
    $voiceIds = @($voiceInfo.data | ForEach-Object { $_.id })
    if ($voiceIds.Count -eq 0) {
        throw "No small-profile LoRA adapters were found under $loraRoot."
    }

    $gakumasUrl = "http://127.0.0.1:$GakumasPort/"
    if ((Get-HttpStatus $gakumasUrl) -ne 200) {
        $gakumasLog = Join-Path $logDir 'gakumas-player.log'
        $gakumasProcess = Start-ManagedRunner -Name 'Gakumas Player' `
            -Runner (Join-Path $scriptDir 'run-gakumas.cmd') -RunnerArgs @([string]$GakumasPort, [string]$BridgePort) -LogFile $gakumasLog
        $deadline = [DateTime]::UtcNow.AddSeconds(20)
        $gakumasReady = $false
        while ([DateTime]::UtcNow -lt $deadline) {
            Start-Sleep -Milliseconds 400
            if ($gakumasProcess.HasExited) {
                Show-ProcessFailure 'Gakumas Player' $gakumasLog
                throw 'Gakumas Player exited before it became ready.'
            }
            if ((Get-HttpStatus $gakumasUrl) -eq 200) { $gakumasReady = $true; break }
        }
        if (-not $gakumasReady) {
            Show-ProcessFailure 'Gakumas Player' $gakumasLog
            throw 'Timed out waiting for Gakumas Player.'
        }
    }
    else {
        Write-Host ("Reusing Gakumas Player already running at {0}" -f $gakumasUrl)
    }

    $checkHeaders = @{ Origin = "http://127.0.0.1:$GakumasPort" }
    $checkBody = @{ port = $BridgePort; protocol = 'openai' } | ConvertTo-Json -Compress
    $check = Invoke-WebRequest -UseBasicParsing -Uri ("http://127.0.0.1:{0}/api/irodori-tts/check" -f $GakumasPort) `
        -Method Post -ContentType 'application/json' -Headers $checkHeaders -Body $checkBody -TimeoutSec 10
    if ($check.StatusCode -ne 200) { throw 'Gakumas Player could not reach the Irodori-TTS bridge.' }

    Write-Host ''
    Write-Host 'End-to-end connection check passed.' -ForegroundColor Green
    Write-Host ("Player URL: {0}" -f $gakumasUrl)
    Write-Host ("LoRA voices: {0} (aliases: hmsz, misuzu_lora)" -f ($voiceIds -join ', '))
    Write-Host 'In the player: Settings > enable character voice > Local Irodori-TTS.'
    Write-Host ("Use port {0}, interface OpenAI-compatible, Voice ID misuzu (or hmsz), then click Check Connection and Save." -f $BridgePort)
    Write-Host "Keep this window open. Press Ctrl+C to stop services started by this launcher."

    if (-not $NoBrowser -and -not $env:GAKUMAS_NO_BROWSER) {
        Start-Process $gakumasUrl | Out-Null
    }

    if ($started.Count -eq 0) {
        Write-Host 'All services were already running; this launcher can now close.'
        exit 0
    }

    while ($true) {
        Start-Sleep -Seconds 2
        foreach ($entry in $started) {
            if ($entry.Process.HasExited) {
                Show-ProcessFailure $entry.Name $entry.Log
                throw ("{0} exited unexpectedly." -f $entry.Name)
            }
        }
    }
}
finally {
    for ($index = $started.Count - 1; $index -ge 0; $index--) {
        $entry = $started[$index]
        if ($null -ne $entry.Process -and -not $entry.Process.HasExited) {
            try {
                & taskkill.exe /PID $entry.Process.Id /T /F 2>$null | Out-Null
            }
            catch { }
        }
    }
}
