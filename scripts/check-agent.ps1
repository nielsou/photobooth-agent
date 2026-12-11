# Checks when the agent reports to the dashboard (Test-ReportDue), without
# running it: the functions are read out of agent.ps1.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File scripts\check-agent.ps1
$ErrorActionPreference = "Stop"

$ParseErrors = $null
$Ast = [System.Management.Automation.Language.Parser]::ParseFile("$PSScriptRoot\..\agent\agent.ps1", [ref]$null, [ref]$ParseErrors)
if ($ParseErrors) { throw "agent.ps1 does not parse: $($ParseErrors[0].Message)" }

foreach ($Name in "Get-StatusSignature", "Test-ReportDue") {
    $Function = $Ast.Find({ param($Node) $Node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $Node.Name -eq $Name }, $true)
    . ([scriptblock]::Create($Function.Extent.Text))
}

$ReportInterval = 300
$script:Clock = [datetime]"2026-12-11T12:00:00"
function Get-Date { $script:Clock }

$Json = @'
{ "boothId": "B1", "agentVersion": "1.67.0", "internet": true, "spooler": "Running", "popupHelper": "Running",
  "printerAlert": null, "network": { "type": "ethernet", "latencyMs": 20 }, "camera": { "ok": true },
  "lights": { "ok": true, "com": "COM3", "smartFlash": true, "min": 9, "max": 80 },
  "arduino": [{ "com": "COM3", "present": true, "driverMissing": false }],
  "software": [{ "app": "LumaBooth", "version": "8.5", "running": true }],
  "printers": [{ "name": "DS620", "connected": true, "workOffline": false, "status": "Normal", "oldestJobSeconds": null, "queueJobs": 0 }],
  "dnpDevices": [{ "statusCode": 0, "mediaRemaining": 200 }] }
'@

function Reset-Agent {
    $script:LastReportAt = $null; $script:LastReportSignature = $null; $script:FailedHeartbeats = 0
    $script:ReportedProblem = ""; $script:ProblemChangedAt = $null
}

# One loop turn a minute; returns the minutes at which a report was sent.
function Invoke-Turns {
    param([int]$Minutes, [scriptblock]$Change, [scriptblock]$Fails = { $false })
    Reset-Agent
    $Start = $script:Clock
    $Sent = @()
    for ($Minute = 0; $Minute -lt $Minutes; $Minute++) {
        $script:Clock = $Start.AddMinutes($Minute)
        $Status = $Json | ConvertFrom-Json
        & $Change $Minute $Status
        if (Test-ReportDue -Status $Status) {
            $Sent += $Minute
            if (& $Fails $Minute) { $script:FailedHeartbeats++ }
            else {
                $script:FailedHeartbeats = 0
                $script:LastReportAt = Get-Date
                $script:LastReportSignature = Get-StatusSignature -Status $Status
            }
        }
    }
    return "$Sent"
}

function Assert-Same {
    param([string]$Got, [string]$Expected, [string]$What)
    if ($Got -ne $Expected) { throw "$What`: $Got, expected $Expected" }
}

Assert-Same (Invoke-Turns 21 { }) "0 5 10 15 20" "all is well"

Assert-Same (Invoke-Turns 11 {
    param($Minute, $Status)
    $Status.dnpDevices[0].mediaRemaining = 200 - $Minute
    $Status.dnpDevices[0].statusCode = $Minute % 2
    $Status.printers[0].status = @("Normal", "Printing")[$Minute % 2]
    $Status.printers[0].oldestJobSeconds = $Minute
    $Status.network.latencyMs = 20 + $Minute
}) "0 5 10" "photos printed all along"

# Seen at once, again when the popup opens, then every minute for 20 min.
Assert-Same (Invoke-Turns 40 {
    param($Minute, $Status)
    if ($Minute -ge 7 -and $Minute -lt 33) { $Status.dnpDevices[0].statusCode = 1300 }
    if ($Minute -ge 8 -and $Minute -lt 34) { $Status.printerAlert = "jam" }
}) "0 5 7 $(8..27) 32 33 34 35 36 37" "paper jam"

Assert-Same (Invoke-Turns 11 { param($Minute, $Status) if ($Minute -ge 2) { $Status.printerAlert = "paperLow" } }) "0 2 7" "low paper is no problem"
Assert-Same (Invoke-Turns 11 { param($Minute, $Status) if ($Minute -ge 3) { $Status.lights.max = 60 } }) "0 3 8" "brightness changed"
Assert-Same (Invoke-Turns 11 { } { param($Minute) $Minute -in 5, 6, 7 }) "0 5 6 7 8" "dashboard unreachable"
Assert-Same (Invoke-Turns 3 { param($Minute, $Status) if ($Minute -eq 2) { $script:Clock = $script:Clock.AddHours(-1) } }) "0 2" "clock set back"
Assert-Same (Invoke-Turns 4 { param($Minute, $Status) if ($Minute -ge 2) { $Status.network = $null; $Status.lights = $null; $Status.arduino = $null } }) "0 2" "information missing"

Write-Output "agent OK"
