$ErrorActionPreference = "Continue"

$AgentDir = "C:\ProgramData\PhotoboothAgent"
$LogDir = "$AgentDir\logs"
$LogFile = "$LogDir\agent.log"
$StatusFile = "$AgentDir\status.json"
$ConfigFile = "$AgentDir\config.json"

$BoothId = $env:COMPUTERNAME
$HeartbeatInterval = 60

# The booth checks itself every $HeartbeatInterval, but reports to the dashboard
# only when something changed, and at least this often (see Test-ReportDue): the
# hosting is paid by what it computes, and a fleet saying "all is well" every
# minute was most of it (2026-12-11). Above 5 min, the dashboard's offline and
# history delays must follow (api/booths.js, lib/history.js).
$ReportInterval = 300

$Repo = "nielsou/photobooth-agent"
# Self-update check (seconds); 15 while testing a change on the booths.
$UpdateCheckInterval = 300

# On power-on, print jobs older than this are leftovers from a previous event.
$PurgeJobsOlderThanHours = 2
$BootFile = "$AgentDir\last-boot.txt"

# Windows PowerShell 5.1 may default to TLS 1.0, which Vercel rejects.
[Net.ServicePointManager]::SecurityProtocol = `
    [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

# --------------------------------------------------
# VERSION
# --------------------------------------------------

$VersionFile = "$AgentDir\VERSION"

if (Test-Path $VersionFile) {
    $AgentVersion = (Get-Content $VersionFile -Raw).Trim()
}
else {
    $AgentVersion = "UNKNOWN"
}

# --------------------------------------------------
# LOGGING
# --------------------------------------------------

function Write-Log {
    param([string]$Message)

    $Line = "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $Message"

    Add-Content -Path $LogFile -Value $Line
}

# --------------------------------------------------
# DNP MEDIA COUNTER
# --------------------------------------------------

# DNP dye-sub printers (DS620, QW410, DS-RX1...) answer read-only "INFO"
# queries over USB with the DNP "ESC P" protocol (documented by Gutenprint's
# dnpds40 backend): INFO MQTY gives the number of prints left on the media.
# Queried at most every $DnpQueryInterval seconds and never while the printer
# has jobs, so we do not talk to it in the middle of a print.
$DnpQueryInterval = 60
$DnpReady = $false
$DnpCache = @()
$DnpNextQuery = Get-Date

# INFO SENSOR: head and media temperatures, humidity and more, with every
# heartbeat and only from a printer at rest. A printer that does not answer it is not
# asked again before the agent restarts, and what it may say too late is thrown
# away before the next question: read as the answer to MQTY, it would give a
# false number of prints left.
$DnpSensors = @{}
$DnpSensorRefused = @{}
$DnpVerdictRefused = @{}
$DnpToDrain = @{}

# "HDT-0312;MDT-0265;HMD-0041;..." -> its figures, as the printer gives them.
function ConvertFrom-DnpSensor {
    param([string]$Answer)

    $Values = @{}
    foreach ($Match in [regex]::Matches($Answer, '([A-Z][A-Z0-9]{2})[-:= ]+(\d+)')) {
        $Values[$Match.Groups[1].Value] = [int]$Match.Groups[2].Value
    }
    if (-not ($Values.ContainsKey("HDT") -or $Values.ContainsKey("MDT") -or $Values.ContainsKey("HMD"))) { return $null }
    return [PSCustomObject]@{ head = $Values["HDT"]; media = $Values["MDT"]; humidity = $Values["HMD"]; raw = $Answer; at = (Get-Date).ToUniversalTime().ToString("o") }
}

# INFO PANORAMA_PRINT: whether the printer would take a panorama, the only
# judgement it gives on heat and humidity. "00000": yes. Else, from the right:
# head too hot, media too cold, humidity too high (Gutenprint dnpds40).
function ConvertFrom-DnpVerdict {
    param([string]$Answer)

    if ($Answer -notmatch '^\d{5}$') { return $null }
    return [PSCustomObject]@{
        raw       = $Answer
        headHot   = $Answer[4] -ne "0"
        mediaCold = $Answer[3] -ne "0"
        humid     = $Answer[2] -ne "0"
    }
}

# DS620 from firmware 1.20 on; "DS620 04.31". Not the Citizen CZ-01.
function Test-DnpVerdict {
    param([string]$Firmware)

    return $Firmware -match 'DS620\D*(\d+)\.(\d+)' -and ([int]$Matches[1] * 100 + [int]$Matches[2]) -ge 120
}

try {
    Add-Type -ErrorAction Stop -TypeDefinition @"
using System;
using System.IO;
using System.Text;
using System.Threading.Tasks;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

public static class DnpUsb {
    static Guid UsbPrintGuid = new Guid("28d78fad-5a12-11d1-ae5b-0000f803a8c2");

    [StructLayout(LayoutKind.Sequential)]
    struct SP_DEVICE_INTERFACE_DATA { public int cbSize; public Guid InterfaceClassGuid; public int Flags; public IntPtr Reserved; }

    [DllImport("setupapi.dll", SetLastError = true)]
    static extern IntPtr SetupDiGetClassDevs(ref Guid g, IntPtr enumerator, IntPtr hwnd, int flags);
    [DllImport("setupapi.dll", SetLastError = true)]
    static extern bool SetupDiEnumDeviceInterfaces(IntPtr set, IntPtr info, ref Guid g, int index, ref SP_DEVICE_INTERFACE_DATA data);
    [DllImport("setupapi.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool SetupDiGetDeviceInterfaceDetail(IntPtr set, ref SP_DEVICE_INTERFACE_DATA data, IntPtr detail, int size, out int required, IntPtr info);
    [DllImport("setupapi.dll")]
    static extern bool SetupDiDestroyDeviceInfoList(IntPtr set);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern SafeFileHandle CreateFile(string name, uint access, uint share, IntPtr sec, uint disposition, uint flags, IntPtr template);

    // Present USB printer interfaces, e.g. \\?\usb#vid_1452&pid_9201#serial#{guid}
    public static List<string> DevicePaths() {
        var paths = new List<string>();
        IntPtr set = SetupDiGetClassDevs(ref UsbPrintGuid, IntPtr.Zero, IntPtr.Zero, 0x12);
        try {
            var data = new SP_DEVICE_INTERFACE_DATA();
            data.cbSize = Marshal.SizeOf(data);
            for (int i = 0; SetupDiEnumDeviceInterfaces(set, IntPtr.Zero, ref UsbPrintGuid, i, ref data); i++) {
                int required;
                SetupDiGetDeviceInterfaceDetail(set, ref data, IntPtr.Zero, 0, out required, IntPtr.Zero);
                IntPtr detail = Marshal.AllocHGlobal(required);
                try {
                    Marshal.WriteInt32(detail, IntPtr.Size == 8 ? 8 : 6);
                    if (SetupDiGetDeviceInterfaceDetail(set, ref data, detail, required, out required, IntPtr.Zero))
                        paths.Add(Marshal.PtrToStringUni(new IntPtr(detail.ToInt64() + 4)));
                } finally { Marshal.FreeHGlobal(detail); }
            }
        } finally { SetupDiDestroyDeviceInfoList(set); }
        return paths;
    }

    // Throws away whatever the printer still had to say.
    public static int Drain(string path) {
        SafeFileHandle h = CreateFile(path, 0xC0000000, 3, IntPtr.Zero, 3, 0x40000000, IntPtr.Zero);
        if (h.IsInvalid) return 0;
        int total = 0;
        using (var fs = new FileStream(h, FileAccess.ReadWrite, 4096, true)) {
            var buf = new byte[4096];
            for (int i = 0; i < 10; i++) {
                Task<int> t = fs.ReadAsync(buf, 0, buf.Length);
                if (!t.Wait(300) || t.Result == 0) break;
                total += t.Result;
            }
        }
        return total;
    }

    // Sends "ESC P" + arg1 (6) + arg2 (16) + arg3 (8), space padded, and returns
    // the answer payload (answer = 8 ASCII digits of length + payload).
    public static string Query(string path, string arg1, string arg2, int timeoutMs) {
        byte[] cmd = new byte[32];
        for (int i = 0; i < cmd.Length; i++) cmd[i] = 0x20;
        cmd[0] = 0x1b; cmd[1] = 0x50;
        Encoding.ASCII.GetBytes(arg1, 0, Math.Min(arg1.Length, 6), cmd, 2);
        Encoding.ASCII.GetBytes(arg2, 0, Math.Min(arg2.Length, 16), cmd, 8);

        SafeFileHandle h = CreateFile(path, 0xC0000000, 3, IntPtr.Zero, 3, 0x40000000, IntPtr.Zero);
        if (h.IsInvalid) throw new IOException("cannot open printer (error " + Marshal.GetLastWin32Error() + ")");

        using (var fs = new FileStream(h, FileAccess.ReadWrite, 4096, true)) {
            fs.Write(cmd, 0, cmd.Length);
            fs.Flush();

            var buf = new byte[4096];
            int got = 0;
            DateTime deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
            while (DateTime.UtcNow < deadline) {
                Task<int> t = fs.ReadAsync(buf, got, buf.Length - got);
                int left = (int)(deadline - DateTime.UtcNow).TotalMilliseconds;
                if (left <= 0 || !t.Wait(left)) break;
                got += t.Result;
                if (got >= 8) {
                    int len;
                    if (int.TryParse(Encoding.ASCII.GetString(buf, 0, 8), out len) && got >= 8 + len)
                        return Encoding.ASCII.GetString(buf, 8, len);
                }
                if (t.Result == 0) System.Threading.Thread.Sleep(50);
            }
            throw new TimeoutException("no answer (" + got + " bytes: " + Encoding.ASCII.GetString(buf, 0, got) + ")");
        }
    }
}
"@
    $DnpReady = $true
}
catch {
    Write-Log "DNP support unavailable: $($_.Exception.Message)"
}

function Get-DnpInfo {
    # Sensors: the heartbeat asks, whatever its interval, for a fresh reading
    # with its sensors (a printer at work still answers from the cache).
    param([bool]$Busy, [bool]$Sensors = $false)

    if (-not $script:DnpReady) { return @() }
    if ($Busy -or (-not $Sensors -and (Get-Date) -lt $script:DnpNextQuery)) { return $script:DnpCache }

    $script:DnpNextQuery = (Get-Date).AddSeconds($DnpQueryInterval)
    $AskSensors = $Sensors
    $Result = @()

    # DNP (1452) and Citizen (1343): Citizen photo printers are DNP-built and
    # speak the same protocol (Gutenprint dnpds40 backend).
    foreach ($Path in @([DnpUsb]::DevicePaths() | Where-Object { $_ -match 'vid_(1452|1343)' })) {

        $Raw = [ordered]@{}
        $Errors = @()

        if ($script:DnpToDrain[$Path]) {
            try { $null = [DnpUsb]::Drain($Path) } catch { }
            $script:DnpToDrain.Remove($Path)
        }

        # name, arg1, arg2 ("STATUS" is a command of its own, not an INFO query)
        $Queries = @(
            @("MQTY", "INFO", "MQTY"),
            @("STATUS", "STATUS", ""),
            @("MEDIA", "INFO", "MEDIA"),
            @("SERIAL_NUMBER", "INFO", "SERIAL_NUMBER"),
            @("FVER", "INFO", "FVER")
        )

        foreach ($Query in $Queries) {
            try {
                # Answers are padded with CR, NUL and spaces.
                $Raw[$Query[0]] = ([DnpUsb]::Query($Path, $Query[1], $Query[2], 3000) -replace '[\x00\r\n]', '').Trim()
            }
            catch {
                $Inner = $_.Exception.InnerException
                $Errors += "$($Query[0]) : $(if ($Inner) { $Inner.Message } else { $_.Exception.Message })"

                # No answer to the first query: do not wait on the others.
                if ($Query[0] -eq "MQTY") { break }
            }
        }

        # MQTY answers e.g. "MQTY0017" = 17 prints left.
        $Remaining = $null
        if ("$($Raw['MQTY'])" -match '(\d+)$') {
            $Remaining = [int]$Matches[1]
        }

        # STATUS answers a code: 0 idle, 1 printing, 1000 cover open, 1100 paper end...
        $StatusCode = $null
        if ("$($Raw['STATUS'])" -match '^\d+$') {
            $StatusCode = [int]$Raw["STATUS"]
        }

        # Last, so that a missing answer delays nothing else. 0: idle, 900: asleep,
        # 500 / 510: cooling down.
        if ($AskSensors -and $StatusCode -in 0, 500, 510, 900 -and $null -ne $Remaining -and -not $script:DnpSensorRefused[$Path]) {
            try {
                $Answer = ([DnpUsb]::Query($Path, "INFO", "SENSOR", 3000) -replace '[\x00\r\n]', '').Trim()
                $script:DnpSensors[$Path] = ConvertFrom-DnpSensor $Answer
                if (-not $script:DnpSensors[$Path]) { throw "not understood: '$Answer'" }
            }
            catch {
                $script:DnpSensorRefused[$Path] = $true
                $script:DnpToDrain[$Path] = $true
                Write-Log "Printer sensors not read, not asked again: $($_.Exception.Message)"
            }

            if (-not $script:DnpSensorRefused[$Path] -and -not $script:DnpVerdictRefused[$Path] -and (Test-DnpVerdict "$($Raw['FVER'])")) {
                try {
                    $Answer = ([DnpUsb]::Query($Path, "INFO", "PANORAMA_PRINT", 3000) -replace '[\x00\r\n]', '').Trim()
                    $Verdict = ConvertFrom-DnpVerdict $Answer
                    if (-not $Verdict) { throw "not understood: '$Answer'" }
                    $script:DnpSensors[$Path] | Add-Member -NotePropertyName verdict -NotePropertyValue $Verdict
                }
                catch {
                    $script:DnpVerdictRefused[$Path] = $true
                    $script:DnpToDrain[$Path] = $true
                    Write-Log "Printer verdict on heat and humidity not read, not asked again: $($_.Exception.Message)"
                }
            }
        }

        $Result += [PSCustomObject]@{
            device         = ($Path -replace '^.*?#(vid_[0-9a-f]{4}&pid_[0-9a-f]{4}).*$', '$1')
            vendor         = $(if ($Path -match 'vid_1343') { "Citizen" } else { "DNP" })
            mediaRemaining = $Remaining
            statusCode     = $StatusCode
            media          = $Raw["MEDIA"]
            serial         = $Raw["SERIAL_NUMBER"]
            firmware       = $Raw["FVER"]
            sensors        = $script:DnpSensors[$Path]
            raw            = [PSCustomObject]$Raw
            errors         = $Errors
        }
    }

    $script:DnpCache = $Result
    return $Result
}

# --------------------------------------------------
# COLLECT STATUS
# --------------------------------------------------

# Arduino boards (USB serial): genuine Arduino (2341, 2A03), CH340 clones
# (1A86), FTDI (0403), CP210x (10C4), SparkFun (1B4F), Adafruit (239A).
# The COM port number matters to the booth software. A board plugged in
# without its driver has no COM port ("driverMissing").
function Get-ArduinoBoards {
    Get-PnpDevice -ErrorAction Stop |
        Where-Object {
            $_.InstanceId -match '^USB\\VID_(1A86|2341|2A03|0403|10C4|1B4F|239A)&' -and
            ($_.Class -eq "Ports" -or ($_.Present -and "$($_.Status)" -eq "Error"))
        } |
        ForEach-Object {
            $Com = $null
            if ("$($_.FriendlyName)" -match '\((COM\d+)\)') { $Com = $Matches[1] }

            [PSCustomObject]@{
                name          = $_.FriendlyName
                com           = $Com
                usbId         = ($_.InstanceId -replace '^USB\\(VID_[0-9A-F]{4}&PID_[0-9A-F]{4}).*$', '$1')
                present       = [bool]$_.Present
                driverMissing = ($_.Class -ne "Ports")
            }
        }
}

function Get-AgentStatus {

    # Internet
    $Internet = $false

    try {
        $Internet = Test-NetConnection `
            "www.google.com" `
            -Port 443 `
            -InformationLevel Quiet `
            -WarningAction SilentlyContinue
    }
    catch {
        $Internet = $false
    }

    # Network actually used to reach the internet (cable to the 4G router, Wi-Fi...)
    $Network = $null

    try {
        $Route = Find-NetRoute -RemoteIPAddress "8.8.8.8" -ErrorAction Stop | Select-Object -First 1
        $Adapter = Get-NetAdapter -InterfaceIndex $Route.InterfaceIndex -ErrorAction Stop
        $ConnectionProfile = Get-NetConnectionProfile -InterfaceIndex $Route.InterfaceIndex -ErrorAction SilentlyContinue |
            Select-Object -First 1

        $Media = "$($Adapter.PhysicalMediaType) $($Adapter.MediaType) $($Adapter.InterfaceDescription)"

        $Type = if ($Media -match '802\.11|Wireless LAN|Wi-?Fi') { "wifi" }
            elseif ($Media -match 'Wireless WAN|Mobile Broadband|WWAN') { "cellular" }
            elseif ($Media -match '802\.3|Ethernet') { "ethernet" }
            else { "other" }

        $Ssid = $null
        $Signal = $null

        if ($Type -eq "wifi") {
            # May be empty on recent Windows without location permission.
            $Wlan = netsh.exe wlan show interfaces 2>$null
            $SsidLine = $Wlan | Where-Object { $_ -match '^\s*SSID\s*:\s*(.+)$' } | Select-Object -First 1
            if ($SsidLine -match '^\s*SSID\s*:\s*(.+)$') { $Ssid = $Matches[1].Trim() }
            $SignalLine = $Wlan | Where-Object { $_ -match '^\s*Signal\s*:\s*(\d+)\s*%' } | Select-Object -First 1
            if ($SignalLine -match '(\d+)\s*%') { $Signal = [int]$Matches[1] }
        }

        # Quality of the internet link (for a 4G router, Windows only sees the
        # cable): 3 pings of 32 bytes give latency and packet loss.
        $Pings = @(Test-Connection -ComputerName "1.1.1.1" -Count 3 -ErrorAction SilentlyContinue)
        $LatencyMs = $null

        if ($Pings.Count -gt 0) {
            $LatencyMs = [int](($Pings | Measure-Object -Property ResponseTime -Average).Average)
        }

        $Network = [PSCustomObject]@{
            type             = $Type
            adapter          = $Adapter.Name
            description      = $Adapter.InterfaceDescription
            linkSpeed        = $Adapter.LinkSpeed
            name             = if ($Ssid) { $Ssid } else { $ConnectionProfile.Name }
            ssid             = $Ssid
            signal           = $Signal
            latencyMs        = $LatencyMs
            packetLoss       = [int](100 * (3 - $Pings.Count) / 3)
            heartbeatMs      = $LastHeartbeatMs
            failedHeartbeats = $FailedHeartbeats
        }
    }
    catch {
        Write-Log "Network detection error: $($_.Exception.Message)"
    }

    $Arduino = @()
    try { $Arduino = @(Get-ArduinoBoards) }
    catch { Write-Log "Arduino detection error: $($_.Exception.Message)" }

    # Spooler
    $SpoolerStatus = "Unknown"

    try {
        $Spooler = Get-Service -Name "Spooler"
        $SpoolerStatus = $Spooler.Status.ToString()
    }
    catch {
        $SpoolerStatus = "Unknown"
    }

    # Printers
    $PrinterList = @()

    try {

        # Skip virtual printers (PDF, XPS, OneNote, Fax): they have no physical port.
        $Printers = Get-CimInstance Win32_Printer |
            Where-Object {
                $_.PortName -notmatch '^(nul|PORTPROMPT|SHRFAX|FILE):$' -and
                $_.DriverName -notmatch 'OneNote|Print To PDF|XPS Document Writer|Fax'
            }

        # Physical presence: the spooler keeps saying "Normal" for an unplugged
        # USB printer, but its PnP device (USBPRINT\...&USB001 for USB,
        # SWD\PRINTENUM\WSD-... for WSD network printers) is no longer present.
        $PnpPrinters = @()

        try {
            $PnpPrinters = @(Get-PnpDevice -Class Printer -ErrorAction Stop)
        }
        catch {
            Write-Log "PnP detection error: $($_.Exception.Message)"
        }

        foreach ($Printer in $Printers) {

            $Port = "$($Printer.PortName)"

            if ($Port -match '^USB\d+$') {
                $Connection = "usb"
                $Device = $PnpPrinters | Where-Object { $_.InstanceId -like "USBPRINT\*&$Port" }
            }
            elseif ($Port -like "WSD-*") {
                $Connection = "network"
                $Device = $PnpPrinters | Where-Object { $_.InstanceId -eq "SWD\PRINTENUM\$Port" }
            }
            else {
                $Connection = if ($Printer.Network -or $Port -match '^(IP_|TCP|http)') { "network" } else { "other" }
                $Device = $null
            }

            # $null when presence cannot be determined (e.g. TCP/IP port)
            $Connected = $null
            if ($Device) {
                $Connected = [bool](@($Device) | Where-Object { $_.Present })
            }
            elseif ($Connection -eq "usb" -or $Port -like "WSD-*") {
                $Connected = $false
            }

            # Spooler status (Normal, Printing, Offline, PaperOut, PaperJam, Error...)
            $SpoolerState = "Unknown"
            $Jobs = @()

            try {
                $SpoolerState = (Get-Printer -Name $Printer.Name -ErrorAction Stop).PrinterStatus.ToString()
                $Jobs = @(Get-PrintJob -PrinterName $Printer.Name -ErrorAction Stop | Sort-Object SubmittedTime)
            }
            catch {
                Write-Log "Print queue error ($($Printer.Name)): $($_.Exception.Message)"
            }

            $OldestJobSeconds = $null
            if ($Jobs.Count -gt 0) {
                $OldestJobSeconds = [int]((Get-Date) - $Jobs[0].SubmittedTime).TotalSeconds
            }

            $JobList = @(
                $Jobs | Select-Object -First 10 | ForEach-Object {
                    [PSCustomObject]@{
                        document     = $_.DocumentName
                        status       = $_.JobStatus.ToString()
                        pagesPrinted = $_.PagesPrinted
                        totalPages   = $_.TotalPages
                        submittedAt  = $_.SubmittedTime.ToUniversalTime().ToString("o")
                    }
                }
            )

            $Manufacturer = $null
            try {
                $Manufacturer = (Get-PrinterDriver -Name $Printer.DriverName -ErrorAction Stop).Manufacturer
            }
            catch { }

            $PrinterList += [PSCustomObject]@{
                name             = $Printer.Name
                default          = [bool]$Printer.Default
                driver           = $Printer.DriverName
                manufacturer     = $Manufacturer
                port             = $Port
                connection       = $Connection
                connected        = $Connected
                workOffline      = [bool]$Printer.WorkOffline
                status           = $SpoolerState
                errorState       = [int]$Printer.DetectedErrorState
                queueJobs        = $Jobs.Count
                oldestJobSeconds = $OldestJobSeconds
                jobs             = $JobList
            }
        }

    }
    catch {
        Write-Log "Printer detection error: $($_.Exception.Message)"
    }

    # USB printers as Windows sees them, and for each printer driver of the
    # booth type: is its printer plugged in, and does it have a queue?
    $PrinterDevices = @()
    $PrinterSetup = @()

    try {
        $PrinterDevices = @(Get-PrinterDevices)

        foreach ($Driver in @($script:DriversConfig | Where-Object { $_ -and $_.hardwareId -and $_.printerDriverName -and $_.kind -ne "device" })) {
            $Device = @($PrinterDevices | Where-Object { @($_.hardwareIds) -contains $Driver.hardwareId }) | Select-Object -First 1
            $Queue = @($PrinterList | Where-Object { $_.driver -eq $Driver.printerDriverName }) | Select-Object -First 1
            $Others = @($PrinterDevices | Where-Object { -not (@($_.hardwareIds) -contains $Driver.hardwareId) })

            $DeviceName = $null; $DevicePort = $null; $DeviceProblem = $null; $QueueName = $null
            if ($Device) { $DeviceName = $Device.name; $DevicePort = $Device.port; $DeviceProblem = $Device.problemCode }
            if ($Queue) { $QueueName = $Queue.name }

            $UsbNode = $null
            if (-not $Device -and $Driver.usbId) {
                try { $UsbNode = Get-PrinterUsbNode -UsbId $Driver.usbId } catch { }
            }

            $PrinterSetup += [PSCustomObject]@{
                driver      = $Driver.printerDriverName
                hardwareId  = $Driver.hardwareId
                device      = $DeviceName
                port        = $DevicePort
                problemCode = $DeviceProblem
                queue       = $QueueName
                others      = @($Others | ForEach-Object { [PSCustomObject]@{ name = $_.name; hardwareIds = $_.hardwareIds } })
                usb         = $UsbNode
            }
        }
    }
    catch {
        Write-Log "Printer devices error: $($_.Exception.Message)"
    }

    # DNP media counter, attached to the connected DNP queue(s)
    $DnpDevices = @()

    try {
        $DnpQueues = @($PrinterList | Where-Object { $_.manufacturer -match 'Dai Nippon|CITIZEN' -and $_.connected -ne $false })

        # Do not talk to the printer while a job is being sent to it. A job
        # stuck for > 2 min (paper end, cover open...) means nothing is being
        # sent, and that is exactly when we need the printer's error code.
        $Busy = [bool]($DnpQueues | Where-Object {
            ($_.queueJobs -gt 0 -and [int]$_.oldestJobSeconds -lt 120) -or
            ($_.queueJobs -eq 0 -and $_.status -match 'Printing|Busy|Processing|IoActive')
        })

        $DnpDevices = @(Get-DnpInfo -Busy $Busy -Sensors $true)

        # One DNP plugged in (the usual case): it is the one behind the DNP queue(s).
        if ($DnpDevices.Count -eq 1) {
            foreach ($Queue in $DnpQueues) {
                $Queue | Add-Member -NotePropertyName dnp -NotePropertyValue $DnpDevices[0]
            }
        }
    }
    catch {
        Write-Log "DNP query error: $($_.Exception.Message)"
    }

    # USB printers seen by Windows (vid/pid), to identify new printer models.
    $UsbPrintDevices = @()
    if ($DnpReady) {
        try { $UsbPrintDevices = @([DnpUsb]::DevicePaths() | ForEach-Object { $_ -replace '^.*?#(vid_[0-9a-f]{4}&pid_[0-9a-f]{4}).*$', '$1' }) } catch { }
    }

    # Printer alert popup currently requested, and whether its helper runs
    $AlertShown = Test-Path "$AgentDir\alert.json"
    $AlertId = $null
    $HelperState = $null

    try {
        if ($AlertShown) { $AlertId = (Get-Content "$AgentDir\alert.json" -Raw | ConvertFrom-Json).id }

        $HelperState = if (Test-PopupHelperRunning) { "Running" }
            else { "$((Get-ScheduledTask -TaskName 'Photobooth Agent Popup' -ErrorAction SilentlyContinue).State)" }
    }
    catch { }

    # Status object
    return [PSCustomObject]@{
        boothId           = $BoothId
        agentVersion      = $AgentVersion
        computerName      = $env:COMPUTERNAME
        powershellVersion = $PSVersionTable.PSVersion.ToString()
        internet          = $Internet
        network           = $Network
        arduino           = $Arduino
        fonts             = $FontsStatus
        templateFonts     = $TemplateFontsStatus
        firewall          = $FirewallStatus
        stripPrinter      = $StripPrinterStatus
        drivers           = $DriversStatus
        startScreenVideo  = $StartScreenStatus
        eventSettings     = $BoothSettingsStatus
        stickerPacks      = $StickerPacksStatus
        lights            = $(Get-LightsState -Arduino $Arduino)
        lightsDiag        = $(try { Get-LightsDiagnostics -Arduino $Arduino } catch { $null })
        kiosk             = $KioskStatus
        installs          = $InstallStatus
        chromeUpdate      = $(try { Get-ChromeStatus } catch { $ChromeUpdate })
        cleanup           = $CleanupStatus
        previousBoothId   = $PreviousBoothId
        computerNameNext  = $(try { $Next = Get-PendingComputerName; if ($Next -and $Next -ne $env:COMPUTERNAME) { $Next } else { $null } } catch { $null })
        camera            = $(try { Get-CameraStatus } catch { $null })
        autoLogon         = $(try { Get-AutoLogonStatus } catch { $null })
        accounts          = @(try { Get-LocalAccounts } catch { @() })
        hardware          = $(try { Get-HardwareInfo } catch { $null })
        displays          = $(try { Get-DisplayInfo } catch { $null })
        health            = $(try { Get-PcHealth } catch { Write-Log "PC health error: $($_.Exception.Message)"; $null })
        software          = $(try { Get-BoothSoftware } catch { Write-Log "Software check error: $($_.Exception.Message)"; $null })
        spooler           = $SpoolerStatus
        printers          = $PrinterList
        dnpDevices        = $DnpDevices
        usbPrintDevices   = $UsbPrintDevices
        printerDevices    = $PrinterDevices
        printerSetup      = $PrinterSetup
        printerRepair     = $script:PrinterRepair
        paperOutPopup     = $AlertShown
        printerAlert      = $AlertId
        popupHelper       = $HelperState
        heartbeat         = $true
        timestamp         = (Get-Date).ToUniversalTime().ToString("o")
    }
}

# --------------------------------------------------
# PRINT QUEUE PURGE ON POWER-ON
# --------------------------------------------------

# Removes jobs older than $PurgeJobsOlderThanHours from every print queue, so
# photos stuck from a previous event are not printed at the next one. Recent
# jobs are kept (e.g. a booth rebooted in the middle of an event).
function Clear-OldPrintJobs {
    param([string]$Reason)

    $Cutoff = (Get-Date).AddHours(-$PurgeJobsOlderThanHours)
    $Removed = 0

    foreach ($Printer in @(Get-Printer -ErrorAction Stop)) {

        $OldJobs = @(Get-PrintJob -PrinterName $Printer.Name -ErrorAction SilentlyContinue |
            Where-Object { $_.SubmittedTime -lt $Cutoff })

        foreach ($Job in $OldJobs) {
            try {
                $Job | Remove-PrintJob -ErrorAction Stop
                $Removed++
                Write-Log "Purged job '$($Job.DocumentName)' on '$($Printer.Name)' (submitted $($Job.SubmittedTime))"
            }
            catch {
                Write-Log "Could not purge job '$($Job.DocumentName)' on '$($Printer.Name)': $($_.Exception.Message)"
            }
        }
    }

    Write-Log "Print queue purge ($Reason): $Removed job(s) older than $PurgeJobsOlderThanHours h removed"
}

# True when Windows booted since the last time the agent ran. A restart of
# the agent alone (self-update, reinstall) keeps the same boot time.
function Test-NewBoot {

    $BootTime = (Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().ToString("o")
    $Previous = $null

    if (Test-Path $BootFile) {
        $Previous = (Get-Content $BootFile -Raw).Trim()
    }

    Set-Content -Path $BootFile -Value $BootTime

    return $BootTime -ne $Previous
}

# --------------------------------------------------
# SIGN-IN AT POWER-ON
# --------------------------------------------------

# Did Windows open the booth user's session by itself at power-on? A desktop
# (explorer.exe) within 3 minutes means nobody typed a password (automatic
# sign-in, or a user without a password); none after 10 minutes means Windows
# waits at its sign-in screen, and the booth would stay there after a power
# cut. Watched from each power-on (boot, or resume after > 10 min off), kept
# in a file across agent restarts. The boot time alone can only confirm it:
# after a Fast Startup resume it is old.
$LogonCheckFile = "$AgentDir\logon-check.json"
$UnattendedLogonDelay = 180
$LogonWatchSince = $null
$UnattendedLogon = $null
if (Test-Path $LogonCheckFile) {
    try { $UnattendedLogon = Get-Content $LogonCheckFile -Raw | ConvertFrom-Json } catch { }
}

function Get-FirstDesktopTime {
    $First = @(Get-Process -Name explorer -ErrorAction SilentlyContinue | Where-Object { $_.StartTime } | Sort-Object StartTime) | Select-Object -First 1
    if ($First) { return $First.StartTime }
    return $null
}

function Save-UnattendedLogon {
    param([bool]$Unattended, $DelaySeconds, [string]$Source)

    $script:UnattendedLogon = [PSCustomObject]@{
        unattended   = $Unattended
        delaySeconds = $DelaySeconds
        source       = $Source
        checkedAt    = (Get-Date).ToUniversalTime().ToString("o")
    }
    try { $script:UnattendedLogon | ConvertTo-Json | Set-Content -Path $LogonCheckFile -Encoding UTF8 } catch { }

    $Text = "no desktop after 10 min: Windows waits for a password"
    if ($Unattended) { $Text = "desktop $DelaySeconds s after power-on, no password typed" }
    Write-Log "Sign-in at power-on ($Source): $Text"
}

# Confirms an unattended sign-in from the boot time, never denies it.
function Test-BootDesktop {
    $Boot = (Get-CimInstance Win32_OperatingSystem -ErrorAction Stop).LastBootUpTime
    $Desktop = Get-FirstDesktopTime
    if (-not $Desktop) { return }

    $Delay = [int]($Desktop - $Boot).TotalSeconds
    if ($Delay -ge 0 -and $Delay -le $script:UnattendedLogonDelay) {
        Save-UnattendedLogon -Unattended $true -DelaySeconds $Delay -Source "boot"
    }
}

function Update-UnattendedLogon {
    if (-not $script:LogonWatchSince) { return }

    $Desktop = Get-FirstDesktopTime

    if ($Desktop -and $Desktop -ge $script:LogonWatchSince) {
        $Delay = [int]($Desktop - $script:LogonWatchSince).TotalSeconds
        $script:LogonWatchSince = $null
        Save-UnattendedLogon -Unattended ($Delay -le $script:UnattendedLogonDelay) -DelaySeconds $Delay -Source "power-on"
    }
    elseif ($Desktop) {
        # Desktop already there when the watch began (agent started late).
        $script:LogonWatchSince = $null
        Test-BootDesktop
    }
    elseif (((Get-Date) - $script:LogonWatchSince).TotalMinutes -gt 10) {
        $script:LogonWatchSince = $null
        Save-UnattendedLogon -Unattended $false -DelaySeconds $null -Source "power-on"
    }
}

# --------------------------------------------------
# REMOTE HEARTBEAT
# --------------------------------------------------

# config.json is written by the installer and never committed:
# { "apiUrl": "https://<project>.vercel.app", "agentToken": "<AGENT_TOKEN>" }
function Get-AgentConfig {

    if (-not (Test-Path $ConfigFile)) {
        return $null
    }

    $Config = Get-Content -Path $ConfigFile -Raw -ErrorAction Stop |
        ConvertFrom-Json -ErrorAction Stop

    if (-not $Config.apiUrl -or -not $Config.agentToken) {
        return $null
    }

    return $Config
}

# Last report that reached the dashboard: when, what it said, and the answer.
# "sha": the commit to run; "config": changes when the booth config may have.
$LastReportAt = $null
$LastReportSignature = $null
$HeartbeatReply = $null
$ReportedProblem = ""
$ProblemChangedAt = $null

# What the dashboard must know at once. Left out, because it moves all the time
# without anything being wrong: prints left, print jobs, network quality, idle /
# printing. These follow with the next report.
function Get-StatusSignature {
    param($Status)

    $Parts = @(
        $Status.boothId, $Status.agentVersion, $Status.previousBoothId, $Status.computerNameNext,
        $Status.internet, $Status.network.type, $Status.spooler, $Status.popupHelper, $Status.printerAlert,
        $Status.camera.ok, $Status.lights.ok, $Status.lights.com, $Status.lights.smartFlash, $Status.lights.min, $Status.lights.max
    )

    foreach ($Board in @($Status.arduino | Where-Object { $_ })) {
        $Parts += "arduino $($Board.com) $($Board.present) $($Board.driverMissing)"
    }

    foreach ($App in @($Status.software | Where-Object { $_ })) {
        $Parts += "app $($App.app) $($App.version) $($App.running)"
    }

    foreach ($Printer in @($Status.printers | Where-Object { $_ })) {
        $State = @("$($Printer.status)" -split ',\s*' | Where-Object { $_ -notmatch '^(Normal|Printing|Busy|Processing|IoActive|Waiting|WarmingUp|Initializing|PowerSave)?$' } | Sort-Object) -join "+"
        $Parts += "printer $($Printer.name) $($Printer.connected) $($Printer.workOffline) $State stuck:$([int]$Printer.oldestJobSeconds -gt 120)"
    }

    foreach ($Device in @($Status.dnpDevices | Where-Object { $_ })) {
        $Code = if ($null -ne $Device.statusCode -and $Device.statusCode -ge 1000) { $Device.statusCode } else { "ok" }
        $Parts += "dnp $Code empty:$($Device.mediaRemaining -eq 0)"
    }

    return ($Parts | ForEach-Object { "$_" }) -join "|"
}

# Is it time to report? When something changed, when the last attempt failed,
# every $ReportInterval, and every minute around a problem: the team is told
# once it has lasted a while, then once it is over (lib/booth-alerts.js, where
# the longest wait is 10 min, after the 5 min of a power-on).
function Test-ReportDue {
    param($Status)

    $Now = Get-Date
    $Problem = "$($Status.printerAlert)"
    if ($Problem -eq "paperLow") { $Problem = "" }

    if ($Problem -ne $script:ReportedProblem) {
        $script:ReportedProblem = $Problem
        $script:ProblemChangedAt = $Now
    }

    if (-not $script:LastReportAt -or $script:FailedHeartbeats -gt 0) { return $true }

    # "Less than 0": the clock was set back.
    $Elapsed = ($Now - $script:LastReportAt).TotalSeconds
    if ($Elapsed -lt 0 -or $Elapsed -ge ($ReportInterval - 5)) { return $true }

    if ((Get-StatusSignature -Status $Status) -ne $script:LastReportSignature) { return $true }

    if ($script:ProblemChangedAt) {
        $Watched = if ($Problem) { 20 } else { 4 }
        if (($Now - $script:ProblemChangedAt).TotalMinutes -lt $Watched) { return $true }
    }

    return $false
}

function Send-Heartbeat {
    param([string]$Json)

    $Config = Get-AgentConfig

    if (-not $Config) {
        return "skipped (no config.json)"
    }

    $Uri = "$($Config.apiUrl.TrimEnd('/'))/api/heartbeat"

    $script:HeartbeatReply = Invoke-RestMethod `
        -Uri $Uri `
        -Method Post `
        -Headers @{ Authorization = "Bearer $($Config.agentToken)" } `
        -ContentType "application/json; charset=utf-8" `
        -Body ([Text.Encoding]::UTF8.GetBytes($Json)) `
        -TimeoutSec 15 `
        -UseBasicParsing `
        -ErrorAction Stop

    return "sent"
}

# --------------------------------------------------
# PRINTER ALERT POPUPS
# --------------------------------------------------

# The dashboard tells each booth which popups to show when its DNP printer
# reports a problem (paper end, jam, open cover...; only Signature booths get
# them). Fetched when the answer to a heartbeat says it may have changed. The
# popup itself is shown by popup.ps1 in the user's session, which watches
# alert.json.
$AlertFile = "$AgentDir\alert.json"
$PopupConfigFile = "$AgentDir\popup-config.json"
$BoothConfigInterval = 3600
$BoothConfigSeen = $null
$NextBoothConfigFetch = Get-Date
$BoothConfigEtag = $null
$PrinterAlerts = @()
$DnpCodeLabels = $null

# 1.9.x stored a single paper-out popup: read it as the "paper" alert.
function ConvertTo-PrinterAlerts {
    param($Config)

    if (-not $Config) { return @() }

    if ($Config.PSObject.Properties["printerAlerts"]) { return @($Config.printerAlerts) }

    if ($Config.PSObject.Properties["title"] -and -not $Config.PSObject.Properties["id"]) {
        $Config | Add-Member -NotePropertyName id -NotePropertyValue "paper" -Force
        $Config | Add-Member -NotePropertyName codes -NotePropertyValue @(1100, 1200) -Force
        $Config | Add-Member -NotePropertyName whenEmpty -NotePropertyValue $true -Force
        $Config | Add-Member -NotePropertyName qrFile -NotePropertyValue "paper-qr.png" -Force
        return @($Config)
    }

    return @()
}

if (Test-Path $PopupConfigFile) {
    try {
        $SavedConfig = Get-Content $PopupConfigFile -Raw | ConvertFrom-Json
        $PrinterAlerts = ConvertTo-PrinterAlerts $SavedConfig
        $DnpCodeLabels = $SavedConfig.dnpCodes
    }
    catch { }
}

function Update-BoothConfig {

    $Config = Get-AgentConfig
    if (-not $Config) { return }

    $Headers = @{ Authorization = "Bearer $($Config.agentToken)" }
    if ($script:BoothConfigEtag) { $Headers["If-None-Match"] = $script:BoothConfigEtag }

    try {
        $Response = Invoke-WebRequest `
            -Uri "$($Config.apiUrl.TrimEnd('/'))/api/booth-config?id=$BoothId" `
            -Headers $Headers `
            -TimeoutSec 15 `
            -UseBasicParsing `
            -ErrorAction Stop
    }
    catch {
        # Windows PowerShell reports "304 Not Modified" as an error.
        if ($_.Exception.Response -and [int]$_.Exception.Response.StatusCode -eq 304) { return }
        throw
    }

    $Body = $Response.Content | ConvertFrom-Json
    $Alerts = @($Body.printerAlerts | Where-Object { $_ })

    # Camera off popup (booths only): QR code saved like the printer ones.
    $CameraAlert = $Body.cameraAlert
    if ($CameraAlert) {
        $CameraAlert | Add-Member -NotePropertyName qrFile -NotePropertyValue $null -Force
        if ($CameraAlert.qrPng) {
            [IO.File]::WriteAllBytes("$AgentDir\alert-qr-camera.png", [Convert]::FromBase64String($CameraAlert.qrPng))
            $CameraAlert.qrFile = "alert-qr-camera.png"
        }
        $CameraAlert.PSObject.Properties.Remove("qrPng")
    }
    $script:CameraAlert = $CameraAlert

    # Kept on disk: the panel must also show at a power-on without internet.
    $script:StartupConfig = $Body.startupCheck
    if ($StartupConfig) { $StartupConfig | ConvertTo-Json -Depth 6 | Set-Content -Path $StartupConfigFile -Encoding UTF8 }
    else { Remove-Item $StartupConfigFile -Force -ErrorAction SilentlyContinue }

    # One QR code image per alert, next to the config (readable by the helper).
    foreach ($Alert in $Alerts) {
        $QrFile = $null

        if ($Alert.qrPng) {
            $QrFile = "alert-qr-$($Alert.id).png"
            [IO.File]::WriteAllBytes("$AgentDir\$QrFile", [Convert]::FromBase64String($Alert.qrPng))
        }

        $Alert.PSObject.Properties.Remove("qrPng")
        $Alert | Add-Member -NotePropertyName qrFile -NotePropertyValue $QrFile -Force
    }

    # Slideshow images of the popups (e.g. how to load the paper), next to the
    # config so the popup helper can read them. Plain names only.
    if ($Body.popupImages) {
        foreach ($Image in $Body.popupImages.PSObject.Properties) {
            if ($Image.Name -notmatch '^[a-z0-9-]+\.jpg$') { continue }
            $ImagePath = "$AgentDir\popup-$($Image.Name)"
            $Bytes = [Convert]::FromBase64String("$($Image.Value)")
            if (-not (Test-Path $ImagePath) -or (Get-Item $ImagePath).Length -ne $Bytes.Length) {
                [IO.File]::WriteAllBytes($ImagePath, $Bytes)
            }
        }
    }

    # Video loops of the popups (e.g. loading the paper), served by the
    # dashboard: downloaded once, refused unless the SHA-256 matches. Without
    # it the popup shows the slides.
    foreach ($Clip in @(@($Alerts) + @($CameraAlert) | Where-Object { $_ } | ForEach-Object { $_.clip } | Where-Object { $_ -and $_.name } | Sort-Object name -Unique)) {
        if ($Clip.name -notmatch '^[a-z0-9-]+\.mp4$' -or $Clip.path -notmatch '^/popup-clips/[a-z0-9-]+\.mp4$') { continue }
        $ClipPath = "$AgentDir\popup-$($Clip.name)"
        if ((Test-Path $ClipPath) -and (Get-FileHash -Path $ClipPath -Algorithm SHA256).Hash -eq $Clip.sha256) { continue }

        try {
            Invoke-WebRequest -Uri "$($Config.apiUrl.TrimEnd('/'))$($Clip.path)" -OutFile "$ClipPath.new" -TimeoutSec 120 -UseBasicParsing -ErrorAction Stop
            $Hash = (Get-FileHash -Path "$ClipPath.new" -Algorithm SHA256).Hash
            if ($Hash -ne $Clip.sha256) { throw "fingerprint mismatch ($Hash), refused" }
            Move-Item -Path "$ClipPath.new" -Destination $ClipPath -Force
            Write-Log "Popup clip downloaded: $($Clip.name)"
        }
        catch {
            Remove-Item "$ClipPath.new" -Force -ErrorAction SilentlyContinue
            Write-Log "Popup clip error ($($Clip.name)): $($_.Exception.Message)"
        }
    }

    if ($Alerts.Count -gt 0) {
        [PSCustomObject]@{ printerAlerts = $Alerts; dnpCodes = $Body.dnpCodes } | ConvertTo-Json -Depth 5 | Set-Content -Path $PopupConfigFile -Encoding UTF8
    }
    else {
        Remove-Item $PopupConfigFile -Force -ErrorAction SilentlyContinue
    }

    $script:PrinterAlerts = $Alerts
    $script:BoothType = $Body.type
    $script:StartScreenVideo = $Body.startScreenVideo
    $script:BoothSettings = @($Body.boothSettings | Where-Object { $_ })
    $script:StickerPacks = @($Body.stickerPacks | Where-Object { $_ })
    $script:LightsScript = $Body.lightsScript
    $script:Kiosk = [bool]$Body.kiosk
    $script:RenameTo = $Body.rename
    $script:InstallPrograms = @($Body.installPrograms | Where-Object { $_ })
    $script:RemoveApps = @($Body.removeApps | Where-Object { $_ })
    $script:RemovePrograms = @($Body.removePrograms | Where-Object { $_ })
    $script:StripPrinterFix = [bool]$Body.stripPrinterFix

    $Drivers = @($Body.drivers | Where-Object { $_ })
    if ($Drivers.Count -gt 0) {
        ConvertTo-Json -InputObject $Drivers -Depth 5 | Set-Content -Path $DriversConfigFile -Encoding UTF8
    }
    else {
        Remove-Item $DriversConfigFile -Force -ErrorAction SilentlyContinue
    }
    $script:DriversConfig = $Drivers
    $script:DnpCodeLabels = $Body.dnpCodes
    $script:BoothConfigEtag = $Response.Headers["ETag"]
    Write-Log "Booth config updated (type: $($Body.type), alerts: $(($Alerts | ForEach-Object { $_.id }) -join ', '))"
}

# The popup helper must run in the user's session (this agent runs in the
# invisible session 0). Running as SYSTEM, the agent sets it up itself, so
# booths installed before the popup existed need no reinstall.
$PopupTaskName = "Photobooth Agent Popup"

# The helper restarts itself after an update (outside the task), so look at
# the processes rather than at the task state.
function Test-PopupHelperRunning {
    return [bool](Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -like "*$AgentDir\popup.ps1*" })
}

# At every heartbeat: the helper was only started with the agent or with a new
# problem, so one that had stopped left the current popup unseen.
$PopupHelperNextTry = Get-Date

function Restore-PopupHelper {
    param($Status)

    if ("$($Status.popupHelper)" -in "", "Running" -or (Get-Date) -lt $script:PopupHelperNextTry) { return }
    $script:PopupHelperNextTry = (Get-Date).AddMinutes(2)
    try { Start-PopupHelper } catch { Write-Log "Popup helper start error: $($_.Exception.Message)" }
}

function Start-PopupHelper {
    if (Test-PopupHelperRunning) { return }

    if (Get-ScheduledTask -TaskName $PopupTaskName -ErrorAction SilentlyContinue) {
        Start-ScheduledTask -TaskName $PopupTaskName -ErrorAction Stop
        Write-Log "Popup helper started"
    }
}

function Install-PopupHelper {

    $Script = "$AgentDir\popup.ps1"

    if (-not (Test-Path $Script)) {
        $New = "$Script.new"

        Invoke-WebRequest `
            -Uri "https://raw.githubusercontent.com/$Repo/main/agent/popup.ps1" `
            -OutFile $New `
            -TimeoutSec 30 `
            -UseBasicParsing `
            -ErrorAction Stop

        $ParseErrors = $null
        [System.Management.Automation.Language.Parser]::ParseFile($New, [ref]$null, [ref]$ParseErrors) | Out-Null

        if ($ParseErrors) {
            Remove-Item $New -Force -ErrorAction SilentlyContinue
            throw "Downloaded popup.ps1 is invalid"
        }

        Move-Item -Path $New -Destination $Script -Force -ErrorAction Stop
        Write-Log "Popup helper downloaded"
    }

    if (-not (Get-ScheduledTask -TaskName $PopupTaskName -ErrorAction SilentlyContinue)) {

        # Same task as the installer creates: any member of Users, at logon.
        $Action = New-ScheduledTaskAction `
            -Execute "powershell.exe" `
            -Argument "-NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$Script`""
        $Trigger = New-ScheduledTaskTrigger -AtLogOn
        $Principal = New-ScheduledTaskPrincipal -GroupId "S-1-5-32-545" -RunLevel Limited
        $Settings = New-ScheduledTaskSettingsSet `
            -ExecutionTimeLimit ([TimeSpan]::Zero) `
            -AllowStartIfOnBatteries `
            -DontStopIfGoingOnBatteries `
            -MultipleInstances IgnoreNew

        Register-ScheduledTask `
            -TaskName $PopupTaskName `
            -Action $Action `
            -Trigger $Trigger `
            -Principal $Principal `
            -Settings $Settings `
            -ErrorAction Stop | Out-Null

        Write-Log "Popup task created"
    }

    Start-PopupHelper
}

# The alert matching a DNP state: first alert listing its status code, or
# flagged whenEmpty (no prints left) or otherErrors (any code >= 1000).
function Find-PrinterAlert {
    param($DnpDevices)

    foreach ($Device in @($DnpDevices | Where-Object { $_ })) {

        $Code = $Device.statusCode
        $Empty = $Device.mediaRemaining -eq 0

        foreach ($Alert in $script:PrinterAlerts) {
            if ($null -ne $Code -and @($Alert.codes) -contains $Code) {
                # withPrintsLeft: only while the printer still counts prints
                # (a "ribbon end" with paper left is a broken ribbon; at 0 the
                # kit is finished and the next alert listing the code shows).
                if ($Alert.withPrintsLeft -and -not ($Device.mediaRemaining -gt 0)) { continue }
                # maxLeft: the end of the kit, not a ribbon broken well before it.
                if ($null -ne $Alert.maxLeft -and $Device.mediaRemaining -gt $Alert.maxLeft) { continue }
                return @{ Alert = $Alert; Device = $Device }
            }
        }

        foreach ($Alert in $script:PrinterAlerts) {
            if ($Empty -and $Alert.whenEmpty) { return @{ Alert = $Alert; Device = $Device } }
            if ($null -ne $Code -and $Code -ge 1000 -and $Alert.otherErrors) { return @{ Alert = $Alert; Device = $Device } }
        }
    }

    # No problem, but few prints left: countdown badge (whenLow).
    foreach ($Device in @($DnpDevices | Where-Object { $_ })) {

        $Left = $Device.mediaRemaining
        if ($null -eq $Left -or $Left -le 0) { continue }
        if ($null -ne $Device.statusCode -and $Device.statusCode -ge 1000) { continue }

        foreach ($Alert in $script:PrinterAlerts) {
            if ($Alert.whenLow -and $Left -le $Alert.whenLow) { return @{ Alert = $Alert; Device = $Device } }
        }
    }

    return $null
}

# Line shown on the popup so that when the client calls, support knows which
# booth, printer and error it is about.
function Get-AlertInfo {
    param($Status, $Device)

    $Queue = @($Status.printers | Where-Object { $_.dnp }) | Select-Object -First 1
    $Code = $Device.statusCode
    $Parts = @("Booth $BoothId")

    $Printer = if ($Device.firmware) { "$($Device.firmware)" } elseif ($Queue) { "$($Queue.name)" } else { $null }
    if ($Printer) { $Parts += $Printer }

    if ($null -ne $Code) {
        $Label = $null
        if ($script:DnpCodeLabels) { $Label = $script:DnpCodeLabels."$Code" }
        $Parts += if ($Label) { "code $Code ($Label)" } else { "code $Code" }
    }

    if ($null -ne $Device.mediaRemaining) { $Parts += "$($Device.mediaRemaining) tirages restants" }
    $Parts += (Get-Date -Format "dd/MM HH:mm")

    return "Pour l'assistance : " + ($Parts -join " - ")
}

# Writes alert.json while the printer has a problem (rewritten when the
# problem changes, e.g. jam -> open cover, or another error code), removes it
# once the printer is fine again.
function Update-PrinterAlert {
    param($Status)

    $Match = Find-PrinterAlert -DnpDevices $Status.dnpDevices

    # Camera off (booths only, from booth-config): after two checks in a row
    # (~1 min, the camera may still be starting), it takes over the printer
    # alerts: no photo at all is worse than no print.
    $Camera = $Status.camera
    if ($script:CameraAlert -and $Camera -and $Camera.ok -eq $false) { $script:CameraMissingChecks++ } else { $script:CameraMissingChecks = 0 }
    if ($script:CameraMissingChecks -ge 2) {
        $Match = [PSCustomObject]@{
            Alert  = $script:CameraAlert
            Device = $null
            Info   = "Pour l'assistance : Booth $BoothId - appareil $($Camera.expected) non detecte - $(Get-Date -Format 'dd/MM HH:mm')"
        }
    }

    # No popup at all while the booth software is not running (booth being set
    # up or put away): nobody is taking photos.
    if (-not (Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -match '^(dslrBooth|LumaBooth)' })) {
        $Match = $null
    }

    $Current = $null

    if (Test-Path $AlertFile) {
        try { $Current = Get-Content $AlertFile -Raw | ConvertFrom-Json } catch { }
    }

    if ($Match) {
        $Alert = $Match.Alert
        $Code = $Match.Device.statusCode

        # Countdown alert: the prints left, shown on the badge.
        $Count = if ($Alert.whenLow) { $Match.Device.mediaRemaining } else { $null }
        # Its normal states (idle, printing, cooling...) do not make it a new one.
        $SameProblem = $Current -and $Current.id -eq $Alert.id -and ($Alert.whenLow -or "$($Current.errorCode)" -eq "$Code")

        if (-not $SameProblem -or "$($Current.count)" -ne "$Count") {
            # Only the count changed: same "since", so the popup is not
            # opened again, only updated.
            $Since = if ($SameProblem) { $Current.since } else { (Get-Date).ToUniversalTime().ToString("o") }
            $Data = [ordered]@{ since = $Since; errorCode = $Code }
            $Alert.PSObject.Properties | ForEach-Object { $Data[$_.Name] = $_.Value }
            if ($null -ne $Count) {
                $Data["count"] = $Count
                $Data["title"] = if ($Count -eq 1 -and $Alert.titleOne) { $Alert.titleOne } else { "$($Alert.title)" -replace '\{n\}', "$Count" }
            }
            $Data["info"] = if ($Match.Info) { $Match.Info } else { Get-AlertInfo -Status $Status -Device $Match.Device }
            [PSCustomObject]$Data | ConvertTo-Json -Depth 5 | Set-Content -Path $AlertFile -Encoding UTF8
            Write-Log "Printer alert popup: $($Alert.id) (code $Code$(if ($null -ne $Count) { ", $Count left" }))"

            # Make sure someone is there to display it.
            try { Start-PopupHelper } catch { Write-Log "Popup helper start error: $($_.Exception.Message)" }
        }
    }
    elseif ($Current -or (Test-Path $AlertFile)) {
        Remove-Item $AlertFile -Force -ErrorAction SilentlyContinue
        Write-Log "Printer alert popup removed"
    }
}

# While a popup is up, its cause is checked again every few seconds, so that it
# goes away as soon as the problem is fixed (camera switched on, cover closed,
# paper loaded): left to the heartbeat and the printer's 60 s cache, it stayed
# up to two minutes (2026-12-12). This only removes a popup: a new or changed
# problem still waits for the heartbeat, which checks everything. Once removed,
# the heartbeat runs at once, so the dashboard learns it too.
$AlertCheckInterval = 5
$NextAlertCheck = Get-Date

function Test-PrinterBusy {
    param($Printers)

    foreach ($Queue in @($Printers | Where-Object { $_.manufacturer -match 'Dai Nippon|CITIZEN' -and $_.connected -ne $false })) {
        $Jobs = @(Get-PrintJob -PrinterName $Queue.name -ErrorAction SilentlyContinue | Sort-Object SubmittedTime)
        if ($Jobs.Count -eq 0) { continue }
        if (((Get-Date) - $Jobs[0].SubmittedTime).TotalSeconds -lt 120) { return $true }
        $State = "$((Get-Printer -Name $Queue.name -ErrorAction SilentlyContinue).PrinterStatus)"
        if ($State -match 'Printing|Busy|Processing|IoActive') { return $true }
    }
    return $false
}

function Clear-FixedAlert {
    param($Status)

    if ((Get-Date) -lt $script:NextAlertCheck) { return }
    $script:NextAlertCheck = (Get-Date).AddSeconds($AlertCheckInterval)

    if (-not (Test-Path $AlertFile)) { return }
    $Current = $null
    try { $Current = Get-Content $AlertFile -Raw | ConvertFrom-Json } catch { return }
    # Countdown badge (prints left): the printer is printing, leave it alone.
    if (-not $Current -or $Current.whenLow) { return }

    $Fixed = $false

    if ($script:CameraAlert -and $Current.id -eq $script:CameraAlert.id) {
        $script:CameraStatus = $null
        $Camera = Get-CameraStatus
        $Fixed = $Camera -and $Camera.ok -ne $false
        if ($Fixed) { $script:CameraMissingChecks = 0 }
    }
    else {
        # Same rule as the heartbeat: never talk to the printer while a job
        # is being sent to it (it resumes the stuck one once fixed).
        if (Test-PrinterBusy -Printers $Status.printers) { return }

        $script:DnpNextQuery = Get-Date
        $Devices = @(Get-DnpInfo -Busy $false)

        # The printer must answer: no answer is not "fixed".
        if (@($Devices | Where-Object { $null -ne $_.statusCode }).Count -gt 0) {
            $Match = Find-PrinterAlert -DnpDevices $Devices
            $Fixed = -not $Match -or $Match.Alert.whenLow
        }
    }

    if ($Fixed) {
        Remove-Item $AlertFile -Force -ErrorAction SilentlyContinue
        Write-Log "Printer alert popup removed (fixed: $($Current.id))"
        return $true
    }
    return $false
}

# --------------------------------------------------
# FONTS
# --------------------------------------------------

# Fonts every booth needs (templates), kept in a shared Google Drive folder.
# The dashboard lists it (/api/fonts); the agent downloads what is missing
# straight from Google and installs it for all users. Checked at startup
# (before dslrBooth starts, so it sees them) and every hour. Programs that are
# already running only see new fonts once restarted.
$FontsDir = "$env:WINDIR\Fonts"
$FontsRegPath = "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts"
$FontsStatus = $null

Add-Type -AssemblyName System.Drawing -ErrorAction SilentlyContinue

# TrueType 00010000 / "true", OpenType "OTTO", collection "ttcf"; zip "PK".
function Test-FontHeader {
    param([string]$Path, [switch]$Zip)

    $Bytes = New-Object byte[] 4
    $Stream = [IO.File]::OpenRead($Path)
    try { [void]$Stream.Read($Bytes, 0, 4) } finally { $Stream.Dispose() }
    $Hex = ($Bytes | ForEach-Object { $_.ToString("x2") }) -join ""

    if ($Zip) { return $Hex.StartsWith("504b") }
    return $Hex -in @("00010000", "74727565", "4f54544f", "74746366")
}

function Install-FontFile {
    param([string]$Path, $Registered)

    $Name = [IO.Path]::GetFileName($Path)
    $Target = Join-Path $FontsDir $Name

    # A file already in C:\Windows\Fonts is loaded (locked) by Windows: copying
    # over it fails. The same file (same size) only needs registering; a
    # different one is replaced when possible (Drive update), else kept.
    if (-not (Test-Path $Target)) {
        Copy-Item -Path $Path -Destination $Target -Force -ErrorAction Stop
    }
    elseif ((Get-Item $Target).Length -ne (Get-Item $Path).Length) {
        try { Copy-Item -Path $Path -Destination $Target -Force -ErrorAction Stop }
        catch { Write-Log "Font $($Name): existing $Target kept (in use): $($_.Exception.Message)" }
    }

    # Registry value name: the font's family name, as Windows does.
    $Family = $null
    try {
        # Read from the downloaded file: the one in C:\Windows\Fonts may be locked.
        $Collection = New-Object System.Drawing.Text.PrivateFontCollection
        $Collection.AddFontFile($Path)
        $Family = $Collection.Families[0].Name
        $Collection.Dispose()
    }
    catch { }

    if (-not $Family) { $Family = [IO.Path]::GetFileNameWithoutExtension($Name) }
    $Kind = if ($Name -match '\.otf$') { "OpenType" } else { "TrueType" }

    # Never take over another file's entry (e.g. "Palatino Linotype (TrueType)"
    # = pala.ttf, a system font): Windows loads every file listed whatever the
    # value name, so a name of our own is enough.
    # (Read without -Name, which takes wildcards; registry value names ignore
    # case, so the file name is added to stay distinct.)
    $ValueName = "$Family ($Kind)"
    $Current = $null
    $Props = Get-ItemProperty -Path $FontsRegPath -ErrorAction SilentlyContinue
    if ($Props -and $Props.PSObject.Properties[$ValueName]) { $Current = $Props.PSObject.Properties[$ValueName].Value }
    if ($Current -and [IO.Path]::GetFileName("$Current") -ne $Name) {
        $ValueName = "$Family - $Name ($Kind)"
    }

    New-ItemProperty -Path $FontsRegPath -Name $ValueName -Value $Name -PropertyType String -Force -ErrorAction Stop | Out-Null
    [void]$Registered.Add($Name.ToLowerInvariant())
    Write-Log "Font installed: $Name ($Family)"
}

function Install-Fonts {

    $Config = Get-AgentConfig
    if (-not $Config) { return }

    $List = Invoke-RestMethod `
        -Uri "$($Config.apiUrl.TrimEnd('/'))/api/fonts" `
        -Headers @{ Authorization = "Bearer $($Config.agentToken)" } `
        -TimeoutSec 30 `
        -UseBasicParsing `
        -ErrorAction Stop

    if (-not (Test-Path $FontsRegPath)) { New-Item -Path $FontsRegPath -Force | Out-Null }

    # Font files already registered for all users (lower-case file names).
    $Registered = New-Object 'System.Collections.Generic.HashSet[string]'
    (Get-ItemProperty -Path $FontsRegPath -ErrorAction SilentlyContinue).PSObject.Properties |
        Where-Object { $_.Name -notlike "PS*" } |
        ForEach-Object { [void]$Registered.Add([IO.Path]::GetFileName("$($_.Value)").ToLowerInvariant()) }

    $Temp = "$AgentDir\fonts-download"
    New-Item -ItemType Directory -Path $Temp -Force | Out-Null

    $Missing = @()
    $FontErrors = @()
    $Count = 0

    foreach ($Font in @($List.fonts)) {
        try {
            $IsZip = $Font.name -match '\.zip$'

            if (-not $IsZip) {
                $Count++
                $Name = $Font.name

                # Already installed (by us or by hand): nothing to do.
                if ((Test-Path (Join-Path $FontsDir $Name)) -and $Registered.Contains($Name.ToLowerInvariant())) { continue }
            }

            # Zips are only fetched once (remembered by their Drive id).
            if ($IsZip -and (Test-Path "$Temp\$($Font.id).done")) { continue }

            $File = Join-Path $Temp $Font.name
            Invoke-WebRequest -Uri $Font.url -OutFile $File -TimeoutSec 120 -UseBasicParsing -ErrorAction Stop

            if (-not (Test-FontHeader -Path $File -Zip:$IsZip)) {
                throw "not a font file (Google may have returned an error page)"
            }

            if ($IsZip) {
                $Unzipped = Join-Path $Temp $Font.id
                Expand-Archive -Path $File -DestinationPath $Unzipped -Force

                foreach ($Inner in Get-ChildItem -Path $Unzipped -Recurse -File | Where-Object { $_.Name -match '\.(ttf|otf|ttc)$' }) {
                    $Count++
                    if ((Test-Path (Join-Path $FontsDir $Inner.Name)) -and $Registered.Contains($Inner.Name.ToLowerInvariant())) { continue }
                    if (Test-FontHeader -Path $Inner.FullName) { Install-FontFile -Path $Inner.FullName -Registered $Registered }
                }

                Set-Content -Path "$Temp\$($Font.id).done" -Value $Font.name
                Remove-Item $Unzipped -Recurse -Force -ErrorAction SilentlyContinue
            }
            else {
                Install-FontFile -Path $File -Registered $Registered
            }

            Remove-Item $File -Force -ErrorAction SilentlyContinue
        }
        catch {
            $Missing += $Font.name
            $FontErrors += [PSCustomObject]@{ name = $Font.name; error = $_.Exception.Message }
            Write-Log "Font error ($($Font.name)): $($_.Exception.Message)"
        }
    }

    $script:FontsStatus = [PSCustomObject]@{
        expected  = $Count
        missing   = $Missing
        errors    = $FontErrors
        checkedAt = (Get-Date).ToUniversalTime().ToString("o")
    }
}

# --------------------------------------------------
# TEMPLATE FONTS
# --------------------------------------------------

# Fonts the dslrBooth / LumaBooth templates of this PC ask for
# (FontName="..." in each Templates\<id>\template.xml) that no installed font
# provides, so that a missing font shows on the dashboard before the event
# instead of as a warning on the booth screen.
# Same rule as dslrBooth (TemplateManager, dslrBooth.Core.dll 7.49): its list
# is the WPF family names of Fonts.SystemFontFamilies, in a Dictionary with
# the default comparer, so the name must match exactly, case included: a
# template asking for "HelveticaNeue" is not satisfied by a font whose family
# is "Helvetica Neue". Installed fonts are read from the font files themselves
# (C:\Windows\Fonts and each profile's own fonts), not from this process's
# font list, which only changes when it restarts: a font the agent has just
# installed counts at once.
$TemplateFontsStatus = $null
$FontFileFamilies = @{}   # "path|size|date" -> family names, kept between checks

Add-Type -AssemblyName PresentationCore -ErrorAction SilentlyContinue

function Get-FontFileFamilies {
    param([IO.FileInfo]$File)

    $Key = "$($File.FullName)|$($File.Length)|$($File.LastWriteTimeUtc.Ticks)"
    if ($script:FontFileFamilies.ContainsKey($Key)) { return $script:FontFileFamilies[$Key] }

    $Names = New-Object System.Collections.Generic.List[string]

    # WPF family names (what dslrBooth lists), every language. Not the GDI
    # names (e.g. "Helvetica Neue UltraLight"): dslrBooth never sees them.
    try {
        foreach ($Family in [Windows.Media.Fonts]::GetFontFamilies($File.FullName)) {
            foreach ($Name in $Family.FamilyNames.Values) { $Names.Add("$Name".Trim()) }
        }
    }
    catch { }

    $script:FontFileFamilies[$Key] = $Names.ToArray()
    return $script:FontFileFamilies[$Key]
}

function Test-TemplateFonts {

    $Installed = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::Ordinal)
    $Dirs = @($FontsDir) + @(Get-ChildItem -Path "$UsersRoot\*\AppData\Local\Microsoft\Windows\Fonts" -Directory -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName })

    foreach ($Dir in $Dirs) {
        foreach ($File in Get-ChildItem -Path $Dir -File -ErrorAction SilentlyContinue | Where-Object { $_.Extension -match '^\.(ttf|otf|ttc)$' }) {
            foreach ($Name in Get-FontFileFamilies -File $File) { [void]$Installed.Add($Name) }
        }
    }

    # Every Windows has Arial: without it, the font files could not be read
    # (WPF unavailable to this account?), and every template font would show
    # as missing. Nothing reported rather than a false alarm on every booth.
    if (-not $Installed.Contains("Arial")) {
        $script:TemplateFontsStatus = $null
        throw "installed fonts unreadable ($($Installed.Count) families read)"
    }

    # Most recent templates first: the event being prepared comes first.
    # "*Booth": dslrBooth's folder, and LumaBooth's should it have its own.
    $Templates = @(Get-ChildItem -Path "$UsersRoot\*\AppData\Roaming\*Booth\Templates\*\template.xml" -File -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTimeUtc -Descending)

    $Missing = [ordered]@{}

    foreach ($File in $Templates) {
        try { $Xml = [IO.File]::ReadAllText($File.FullName) }
        catch { continue }

        $Name = [Net.WebUtility]::HtmlDecode([regex]::Match($Xml, '<Template\b[^>]*?\sName="([^"]*)"').Groups[1].Value)
        if (-not $Name) { $Name = $File.Directory.Name }

        $Fonts = @([regex]::Matches($Xml, '\sFontName="([^"]+)"') |
            ForEach-Object { [Net.WebUtility]::HtmlDecode($_.Groups[1].Value).Trim() } |
            Where-Object { $_ } |
            Sort-Object -Unique)

        foreach ($Font in $Fonts) {
            if ($Installed.Contains($Font)) { continue }
            if (-not $Missing.Contains($Font)) { $Missing[$Font] = New-Object System.Collections.Generic.List[object] }
            $Missing[$Font].Add([PSCustomObject]@{ name = $Name; savedAt = $File.LastWriteTimeUtc.ToString("o") })
        }
    }

    # Capped (the heartbeat is limited to 64 KB): 20 fonts, 5 templates each,
    # the fonts of the most recent templates first.
    $script:TemplateFontsStatus = [PSCustomObject]@{
        templates = $Templates.Count
        missing   = @(foreach ($Font in @($Missing.Keys) | Select-Object -First 20) {
            [PSCustomObject]@{
                font      = $Font
                count     = $Missing[$Font].Count
                templates = @($Missing[$Font] | Select-Object -First 5)
            }
        })
        checkedAt = (Get-Date).ToUniversalTime().ToString("o")
    }

    if ($script:TemplateFontsStatus.missing.Count) {
        Write-Log "Template fonts missing: $(($script:TemplateFontsStatus.missing | ForEach-Object { "$($_.font) ($($_.count) templates)" }) -join ', ')"
    }
}

# --------------------------------------------------
# STRIP PRINTER (DS620 SECONDARY PRINTER)
# --------------------------------------------------

# Any booth with a DNP DS620 can print strips: two 2x6 strips on a 4x6, cut
# in the middle. The booth software prints strip templates
# (PrintToSecondaryPrinter="True") to its secondary printer, with its own
# copy of that printer's driver settings. Both live in the booth account's
# AppData\Roaming\dslrBooth (dslrBooth 7.49 code, PrinterHelper and
# SettingsWnd.ConfigurePrinter; LumaBooth 8 is the same program):
# - app_settings_2021.json: PrinterName (main printer), PrinterName2
#   (secondary printer);
# - printer_settings.xml / printer_settings_2.xml: the print ticket saved by
#   "Configurer l'imprimante" for each of them.
# The fix found on SIGNATURE-4 (2026-12-08): secondary printer = the same
# DS620 queue, configured like the main one but with the DS620 driver's
# "2-inch cut" (DPDS620.gpd: CUTTERCONTROL, in a ticket
# "ns0000:DocumentCUTTERCONTROL" = CUT_2INCH, CUT_STANDARD otherwise). The
# agent does the same on every DS620 booth, every 10 minutes: PrinterName2
# set to the main DS620 when empty or pointing to a printer that does not
# exist, and printer_settings_2.xml written from the main printer's settings
# with the 2-inch cut, whenever its settings differ. Nothing else changes:
# no driver, no Windows queue, the main printer's settings are only read.
# The software reads PrinterName2 at start (a running one gets it at its
# next start), the print ticket when it prints. Check only until the server
# switch STRIP_PRINTER_FIX (lib/printer-alerts.js) is turned on.
$StripPrinterStatus = $null
$StripDriverName = "DP-DS620"
$PsfNamespace = "http://schemas.microsoft.com/windows/2003/08/printing/printschemaframework"

# Feature -> option(s) of a print ticket, prefixes dropped
# ("ns0000:DocumentCUTTERCONTROL" -> "DocumentCUTTERCONTROL"), sub-features as
# "Parent/Child". The DEVMODE snapshot (ParameterInit) is not compared.
function Get-TicketOptions {
    param([xml]$Doc)
    $Ns = New-Object Xml.XmlNamespaceManager $Doc.NameTable
    $Ns.AddNamespace("psf", $PsfNamespace)
    $Map = [ordered]@{}
    foreach ($Feature in $Doc.SelectNodes("//psf:Feature", $Ns)) {
        $Key = ("$($Feature.name)" -split ":")[-1]
        if ($Feature.ParentNode.LocalName -eq "Feature") { $Key = (("$($Feature.ParentNode.name)" -split ":")[-1]) + "/" + $Key }
        $Map[$Key] = (@($Feature.SelectNodes("psf:Option", $Ns) | ForEach-Object { ("$($_.name)" -split ":")[-1] }) -join ",")
    }
    return $Map
}

# The DS620 cutter option of a print ticket, $null when it has none.
function Get-TicketCutter {
    param([xml]$Doc)
    $Options = Get-TicketOptions $Doc
    $Key = @($Options.Keys | Where-Object { $_ -like "*CUTTERCONTROL" }) | Select-Object -First 1
    if ($Key) { return $Options[$Key] }
    return $null
}

# A copy of the ticket with the DS620 cutter set to $Option.
function Set-TicketCutter {
    param([xml]$Doc, [string]$Option)
    $Copy = New-Object Xml.XmlDocument
    $Copy.PreserveWhitespace = $true
    $Copy.LoadXml($Doc.OuterXml)
    $Ns = New-Object Xml.XmlNamespaceManager $Copy.NameTable
    $Ns.AddNamespace("psf", $PsfNamespace)
    $Feature = @($Copy.SelectNodes("//psf:Feature", $Ns) | Where-Object { ("$($_.name)" -split ":")[-1] -like "*CUTTERCONTROL" }) | Select-Object -First 1
    if (-not $Feature) { throw "no CUTTERCONTROL option in the main printer's settings (not a DS620?)" }
    $Choice = $Feature.SelectSingleNode("psf:Option", $Ns)
    if (-not $Choice) { throw "CUTTERCONTROL without an option in the main printer's settings" }
    $Prefix = ("$($Feature.name)" -split ":")[0]
    $Choice.SetAttribute("name", "$($Prefix):$Option")
    return $Copy
}

function Read-TicketFile {
    param([string]$Path)
    if (-not (Test-Path $Path)) { return $null }
    $Doc = New-Object Xml.XmlDocument
    $Doc.PreserveWhitespace = $true
    $Doc.Load($Path)
    return $Doc
}

$StripPrinterFix = $false

# Checks the strip printing set-up and reports it; with $StripPrinterFix
# (booth-config "stripPrinterFix", server switch) also sets it up.
# OK = a secondary printer chosen in the booth software that exists, with
# settings saved and the 2-inch cut. Other settings that differ from the main
# printer's are listed, not counted as a problem (shown on the dashboard).
function Update-StripPrinter {
    $Queues = @(Get-Printer -ErrorAction Stop)
    $Ds620 = @($Queues | Where-Object { $_.DriverName -eq $StripDriverName })
    if (-not $Ds620.Count) { $script:StripPrinterStatus = $null; return }

    $Fix = [bool]$script:StripPrinterFix
    $Now = (Get-Date).ToUniversalTime().ToString("o")

    # The booth account's settings: the most recently written profile.
    $AppFile = Get-ChildItem -Path "$UsersRoot\*\AppData\Roaming\dslrBooth\app_settings_2021.json" -File -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if (-not $AppFile) {
        $script:StripPrinterStatus = [PSCustomObject]@{ ok = $false; fix = $Fix; problems = @("booth software settings not found (app_settings_2021.json)"); errors = @(); checkedAt = $Now }
        return
    }
    $Dir = $AppFile.DirectoryName
    $App = Get-Content -Path $AppFile.FullName -Raw | ConvertFrom-Json
    $Main = "$($App.PrinterName)".Trim()
    $Second = "$($App.PrinterName2)".Trim()

    $Problems = @()
    $Differences = @()
    $Actions = @()
    $Errors = @()
    $MainCut = $null
    $SecondCut = $null

    $MainQueue = @($Queues | Where-Object { $_.Name -eq $Main }) | Select-Object -First 1
    if (-not $Main) { $Problems += "no main printer chosen in the booth software" }
    elseif (-not $MainQueue) { $Problems += "main printer '$Main' not found in Windows" }
    elseif ($MainQueue.DriverName -ne $StripDriverName) {
        # Not printing on the DS620: nothing to do for strips.
        $script:StripPrinterStatus = $null
        return
    }

    if (-not $Problems.Count) {
        # 1. Secondary printer chosen in the booth software, and existing.
        $SecondQueue = @($Queues | Where-Object { $_.Name -eq $Second }) | Select-Object -First 1
        if (-not $Second -or -not $SecondQueue) {
            $Why = if ($Second) { "secondary printer '$Second' not found in Windows" } else { "no secondary printer chosen in the booth software" }
            if ($Fix) {
                $Raw = [IO.File]::ReadAllText($AppFile.FullName)
                $Value = $Main | ConvertTo-Json
                $Pattern = '("PrinterName2"\s*:\s*)(null|"(?:[^"\\]|\\.)*")'
                if ($Raw -match $Pattern) {
                    $New = [regex]::Replace($Raw, $Pattern, { param($M) $M.Groups[1].Value + $Value })
                    $Bom = [IO.File]::ReadAllBytes($AppFile.FullName)[0] -eq 0xEF
                    [IO.File]::WriteAllText($AppFile.FullName, $New, (New-Object Text.UTF8Encoding $Bom))
                    $Actions += "$($Why): secondary printer set to '$Main', the booth software uses it from its next start"
                    $Second = $Main
                }
                else { $Errors += "no PrinterName2 entry in app_settings_2021.json: choose the secondary printer once in the booth software" }
            }
            else { $Problems += $Why }
        }

        # 2. Its settings: the main printer's, with the 2-inch cut.
        try {
            $MainTicket = Read-TicketFile (Join-Path $Dir "printer_settings.xml")
            if (-not $MainTicket) {
                $MainTicket = New-Object Xml.XmlDocument
                $MainTicket.PreserveWhitespace = $true
                $MainTicket.LoadXml((Get-PrintConfiguration -PrinterName $Main -ErrorAction Stop).PrintTicketXML)
            }
            $MainCut = Get-TicketCutter $MainTicket
            $Target = Set-TicketCutter -Doc $MainTicket -Option "CUT_2INCH"
            $Want = Get-TicketOptions $Target

            $SecondFile = Join-Path $Dir "printer_settings_2.xml"
            $Current = $null
            try { $Current = Read-TicketFile $SecondFile } catch { $Current = $null }
            $Have = if ($Current) { Get-TicketOptions $Current } else { @{} }
            if ($Current) { $SecondCut = Get-TicketCutter $Current }

            $CutProblem = if (-not $Current) { "secondary printer settings never saved (printer_settings_2.xml missing)" }
                elseif ($SecondCut -ne "CUT_2INCH") { "2-inch cut off on the secondary printer ($(if ($SecondCut) { $SecondCut } else { 'no cutter option' }))" }
                else { $null }
            $Differences = @(@($Want.Keys) + @($Have.Keys) | Sort-Object -Unique |
                Where-Object { $_ -notlike "*CUTTERCONTROL" -and $Want[$_] -ne $Have[$_] } |
                ForEach-Object { "$($_): $(if ($Have[$_]) { $Have[$_] } else { '-' }) (main: $(if ($Want[$_]) { $Want[$_] } else { '-' }))" })
            if (-not $Current) { $Differences = @() }

            if ($Fix -and ($CutProblem -or $Differences.Count)) {
                $Writer = New-Object IO.StreamWriter($SecondFile, $false, (New-Object Text.UTF8Encoding $true))
                try { $Target.Save($Writer) } finally { $Writer.Dispose() }
                $Actions += "secondary printer settings written from the main printer's with the 2-inch cut ($(@(@($CutProblem) + $Differences | Where-Object { $_ }) -join '; '))"
                $SecondCut = "CUT_2INCH"
                $Differences = @()
            }
            elseif ($CutProblem) { $Problems += $CutProblem }
        }
        catch { $Errors += "settings: $($_.Exception.Message)" }
    }

    foreach ($Action in $Actions) { Write-Log "Strip printer: $Action" }
    foreach ($Err in $Errors) { Write-Log "Strip printer error: $Err" }

    # Logged when the state changes only (checked every 10 minutes).
    $Previous = $script:StripPrinterStatus
    $Ok = [bool](-not $Errors.Count -and -not $Problems.Count)
    if (-not $Previous -or $Previous.ok -ne $Ok) {
        Write-Log "Strip printer: $(if ($Ok) { 'OK' } else { 'not ready: ' + (@($Problems) + @($Errors) -join '; ') })$(if (-not $Fix) { ' (check only)' })"
    }

    $script:StripPrinterStatus = [PSCustomObject]@{
        main        = $Main
        secondary   = $Second
        mainCut     = $MainCut
        secondCut   = $SecondCut
        fix         = $Fix
        ok          = $Ok
        problems    = $Problems
        differences = $Differences
        lastFix     = $(if ($Actions.Count) { $Actions } elseif ($Previous) { $Previous.lastFix } else { @() })
        fixedAt     = $(if ($Actions.Count) { $Now } elseif ($Previous) { $Previous.fixedAt } else { $null })
        errors      = $Errors
        checkedAt   = $Now
    }
}

# --------------------------------------------------
# LIVE VIEW IN TEMPLATES
# --------------------------------------------------

# --------------------------------------------------
# FIREWALL
# --------------------------------------------------

# LumaBooth / dslrBooth serve the fotoShare app (guests' phones) over the
# local network. At start they check the Windows firewall (WebServer in
# dslrBooth.exe 7.49): unless a profile is disabled, an inbound, enabled,
# allow rule named "<App>.exe" or "<App>" must cover the active profile,
# otherwise they ask on the booth screen to configure it, and "Oui" runs
# netsh as administrator, which a booth account cannot do. That is what a
# booth on a client's Wi-Fi shows: Windows files an unknown network as
# Public, and the rule Windows made at the first launch covers Private only
# (photobooth fleet, 2026-12-03). The agent (SYSTEM) does what the software
# would: those rules allow every profile, "<App>.exe" is created when there
# is none. An enabled inbound rule blocking the exe (Windows makes one when
# its own prompt is cancelled) wins over any allow rule: it is disabled.
$FirewallStatus = $null
$NET_FW_RULE_DIR_IN = 1
$NET_FW_ACTION_BLOCK = 0
$NET_FW_ACTION_ALLOW = 1
$NET_FW_PROFILE2_ALL = 0x7FFFFFFF

function Update-BoothFirewall {

    $Policy = New-Object -ComObject HNetCfg.FwPolicy2
    $Apps = @()

    foreach ($App in @("LumaBooth", "dslrBooth")) {
        $Exe = @(Get-BoothExePaths -App $App | Where-Object { Test-Path -Path $_ -PathType Leaf }) | Select-Object -First 1
        if (-not $Exe) { continue }
        $Exe = (Get-Item $Exe).FullName

        $Actions = @()
        $Errors = @()
        $Rules = @($Policy.Rules)
        $Named = @($Rules | Where-Object { $_.Direction -eq $NET_FW_RULE_DIR_IN -and ($_.Name -eq "$App.exe" -or $_.Name -eq $App) })

        foreach ($Rule in $Named) {
            # A rule for another path (software reinstalled elsewhere) passes
            # the software's own check but lets nothing through.
            $OtherExe = $Rule.ApplicationName -and [Environment]::ExpandEnvironmentVariables("$($Rule.ApplicationName)") -ne $Exe
            if ($Rule.Enabled -and $Rule.Action -eq $NET_FW_ACTION_ALLOW -and ($Rule.Profiles -band 7) -eq 7 -and -not $OtherExe) { continue }
            try {
                if ($OtherExe) { $Rule.ApplicationName = $Exe }
                $Rule.Profiles = $NET_FW_PROFILE2_ALL
                $Rule.Action = $NET_FW_ACTION_ALLOW
                $Rule.Enabled = $true
                $Actions += "rule '$($Rule.Name)' set to allow $(Split-Path $Exe -Leaf) on every profile"
            }
            catch { $Errors += "rule '$($Rule.Name)': $($_.Exception.Message)" }
        }

        if (-not $Named.Count) {
            try {
                $Rule = New-Object -ComObject HNetCfg.FWRule
                $Rule.Name = "$App.exe"
                $Rule.Description = "Photobooth agent: fotoShare access to $App"
                $Rule.ApplicationName = $Exe
                $Rule.Direction = $NET_FW_RULE_DIR_IN
                $Rule.Action = $NET_FW_ACTION_ALLOW
                $Rule.Profiles = $NET_FW_PROFILE2_ALL
                $Rule.Enabled = $true
                $Policy.Rules.Add($Rule)
                $Actions += "rule '$App.exe' created"
            }
            catch { $Errors += "create '$App.exe': $($_.Exception.Message)" }
        }

        foreach ($Rule in $Rules | Where-Object { $_.Enabled -and $_.Direction -eq $NET_FW_RULE_DIR_IN -and $_.Action -eq $NET_FW_ACTION_BLOCK -and $_.ApplicationName }) {
            if ([Environment]::ExpandEnvironmentVariables("$($Rule.ApplicationName)") -ne $Exe) { continue }
            try {
                $Rule.Enabled = $false
                $Actions += "block rule '$($Rule.Name)' disabled"
            }
            catch { $Errors += "block rule '$($Rule.Name)': $($_.Exception.Message)" }
        }

        foreach ($Action in $Actions) { Write-Log "Firewall ($App): $Action" }
        foreach ($Err in $Errors) { Write-Log "Firewall error ($App): $Err" }

        $Apps += [PSCustomObject]@{
            app     = $App
            exe     = $Exe
            ok      = ($Errors.Count -eq 0)
            actions = $Actions
            errors  = $Errors
        }
    }

    # Kept from one check to the next: the dashboard shows the last repair.
    $Previous = @{}
    foreach ($Old in @($script:FirewallStatus.apps)) { if ($Old.app) { $Previous[$Old.app] = $Old } }

    $script:FirewallStatus = [PSCustomObject]@{
        apps      = @($Apps | ForEach-Object {
            $Last = $Previous[$_.app]
            $_ | Add-Member -NotePropertyName fixedAt -NotePropertyValue $(if ($_.actions.Count) { (Get-Date).ToUniversalTime().ToString("o") } elseif ($Last) { $Last.fixedAt } else { $null }) -PassThru |
                Add-Member -NotePropertyName lastFix -NotePropertyValue $(if ($_.actions.Count) { $_.actions } elseif ($Last) { $Last.lastFix } else { @() }) -PassThru
        })
        checkedAt = (Get-Date).ToUniversalTime().ToString("o")
    }
}

# --------------------------------------------------
# PRINTER DRIVERS
# --------------------------------------------------

# Printer drivers this booth type needs (from booth-config). A missing one is
# installed from its zip, only if the zip's SHA-256 is the expected one and
# the driver catalog signature is valid. Checked at startup and every hour.
$DriversConfigFile = "$AgentDir\drivers-config.json"
$DriversConfig = @()
$DriversStatus = @()

if (Test-Path $DriversConfigFile) {
    # Windows PowerShell 5.1 returns a top-level JSON array as one object:
    # enumerate it explicitly.
    try { $DriversConfig = @((Get-Content $DriversConfigFile -Raw | ConvertFrom-Json) | ForEach-Object { $_ }) } catch { }
}

# Original .inf names of the driver packages in the Windows driver store.
function Get-StoreInfNames {
    $Names = New-Object 'System.Collections.Generic.HashSet[string]'

    foreach ($Line in @(& pnputil.exe /enum-drivers 2>$null)) {
        if ("$Line" -match '([\w.-]+\.inf)\s*$') { [void]$Names.Add($Matches[1].ToLowerInvariant()) }
    }

    return $Names
}

# Two kinds of drivers: "printer" (zip, e.g. DNP DS620: also registered with
# the spooler) and "device" (separate files, e.g. CH341 for the Arduino).
function Install-PrinterDrivers {

    $Results = @()
    $StoreInfs = $null

    foreach ($Driver in @($script:DriversConfig | Where-Object { $_ -and $_.id })) {

        $IsPrinter = $Driver.kind -ne "device" -and $Driver.printerDriverName
        $Name = if ($Driver.printerDriverName) { $Driver.printerDriverName } else { $Driver.name }
        $Result = [ordered]@{ name = $Name; installed = $false; error = $null }

        try {
            if ($IsPrinter) {
                $Installed = [bool](Get-PrinterDriver -Name $Driver.printerDriverName -ErrorAction SilentlyContinue)
            }
            else {
                if (-not $StoreInfs) { $StoreInfs = Get-StoreInfNames }
                $Installed = $StoreInfs.Contains("$($Driver.infName)".ToLowerInvariant())
            }

            if ($Installed) {
                $Result.installed = $true
                $Results += [PSCustomObject]$Result
                continue
            }

            # Driver the agent cannot install: only reported, to be installed
            # by hand (no such driver in booth-config any more).
            if ($Driver.kind -eq "check") {
                $Result.manual = $true
                $Results += [PSCustomObject]$Result
                continue
            }

            $Work = "$AgentDir\drivers\$($Driver.id)"
            Remove-Item $Work -Recurse -Force -ErrorAction SilentlyContinue
            New-Item -ItemType Directory -Path $Work -Force | Out-Null

            Write-Log "Driver $Name missing: downloading"

            if ($Driver.files) {
                foreach ($File in @($Driver.files)) {
                    $Path = Join-Path $Work $File.name
                    Invoke-WebRequest -Uri $File.url -OutFile $Path -TimeoutSec 300 -UseBasicParsing -ErrorAction Stop

                    $Hash = (Get-FileHash -Path $Path -Algorithm SHA256).Hash
                    if ($Hash -ne $File.sha256) { throw "$($File.name) fingerprint mismatch ($Hash), refused" }
                }
            }
            else {
                $Zip = "$Work.zip"
                Invoke-WebRequest -Uri $Driver.url -OutFile $Zip -TimeoutSec 600 -UseBasicParsing -ErrorAction Stop

                $Hash = (Get-FileHash -Path $Zip -Algorithm SHA256).Hash
                if ($Hash -ne $Driver.sha256) { throw "zip fingerprint mismatch ($Hash), refused" }

                Expand-Archive -Path $Zip -DestinationPath $Work -Force
                Remove-Item $Zip -Force -ErrorAction SilentlyContinue
            }

            $Inf = Join-Path $Work $Driver.inf
            if (-not (Test-Path $Inf)) { throw "driver file not found: $($Driver.inf)" }

            # Every catalog of the package must be validly signed by the expected signer.
            $Signers = @()
            foreach ($Cat in Get-ChildItem -Path (Split-Path $Inf) -Filter *.cat -File) {
                $Signature = Get-AuthenticodeSignature -FilePath $Cat.FullName
                if ($Signature.Status -ne "Valid" -or $Signature.SignerCertificate.Subject -notmatch [regex]::Escape($Driver.signer)) {
                    throw "invalid signature on $($Cat.Name): $($Signature.Status) $($Signature.SignerCertificate.Subject)"
                }
                $Signers += $Signature.SignerCertificate
            }

            # Non-WHQL vendor drivers make Windows ask "install this device
            # software?", which nobody can answer from session 0 (pnputil then
            # fails with 0xE0000242). Trusting the vendor's verified signing
            # certificate, as "always trust" in that dialog would, avoids it.
            if ($Driver.trustPublisher) {
                $Store = New-Object Security.Cryptography.X509Certificates.X509Store("TrustedPublisher", "LocalMachine")
                $Store.Open("ReadWrite")
                try {
                    foreach ($Cert in $Signers) {
                        if (-not ($Store.Certificates | Where-Object { $_.Thumbprint -eq $Cert.Thumbprint })) {
                            $Store.Add($Cert)
                            Write-Log "Trusted publisher added: $($Cert.Subject.Split(',')[0]) ($($Cert.Thumbprint))"
                        }
                    }
                }
                finally {
                    $Store.Close()
                }
            }

            $Output = & pnputil.exe /add-driver "$Inf" /install 2>&1
            if ($LASTEXITCODE -ne 0 -and $LASTEXITCODE -ne 3010) {
                throw "pnputil failed ($LASTEXITCODE): $(($Output | Select-Object -Last 3) -join ' ')"
            }

            # Printer drivers must also be known to the spooler (the queue is
            # then created by Windows when the printer is plugged in).
            if ($IsPrinter) { Add-PrinterDriver -Name $Driver.printerDriverName -ErrorAction Stop }

            $Result.installed = $true
            Write-Log "Driver $Name installed"

            Remove-Item $Work -Recurse -Force -ErrorAction SilentlyContinue
        }
        catch {
            $Result.error = $_.Exception.Message
            Write-Log "Driver $Name error: $($_.Exception.Message)"
        }

        $Results += [PSCustomObject]$Result
    }

    $script:DriversStatus = $Results
}

# USB printers as Windows enumerates them (USBPRINT\...): hardware IDs, USB
# port and PnP problem code. A printer whose ID is not in a driver's INF never
# gets a queue, whatever is installed (e.g. DP-DS620 only knows
# USBPRINT\Dai_Nippon_Printing_C84D).
function Get-PrinterDevices {
    $Devices = @()

    foreach ($Device in @(Get-CimInstance Win32_PnPEntity -Filter "DeviceID LIKE 'USBPRINT%'" -ErrorAction Stop)) {
        $Port = $null
        if ("$($Device.DeviceID)" -match '&(USB\d{3})$') { $Port = $Matches[1] }

        $Devices += [PSCustomObject]@{
            name        = "$($Device.Name)"
            instanceId  = "$($Device.DeviceID)"
            hardwareIds = @($Device.HardwareID | Where-Object { $_ })
            port        = $Port
            problemCode = [int]$Device.ConfigManagerErrorCode
        }
    }

    return $Devices
}

# The printer's USB device (USB\<usbId>\<serial>) and every USBPRINT node
# Windows ever created, present or not: when the USB device is there but has
# no USBPRINT child, the printer was never enumerated (no port, no queue).
function Get-PrinterUsbNode {
    param([string]$UsbId)

    $Usb = @(Get-PnpDevice -PresentOnly -InstanceId "USB\$UsbId\*" -ErrorAction SilentlyContinue) | Select-Object -First 1
    if (-not $Usb) { return $null }

    $Children = @()
    try { $Children = @((Get-PnpDeviceProperty -InstanceId $Usb.InstanceId -KeyName DEVPKEY_Device_Children -ErrorAction Stop).Data | Where-Object { $_ }) } catch { }

    $Known = @(Get-PnpDevice -InstanceId "USBPRINT\*" -ErrorAction SilentlyContinue | ForEach-Object {
        [PSCustomObject]@{ instanceId = $_.InstanceId; present = [bool]$_.Present; hardwareIds = @($_.HardwareID | Where-Object { $_ }) }
    })

    return [PSCustomObject]@{
        instanceId  = $Usb.InstanceId
        status      = "$($Usb.Status)"
        problemCode = [int]$Usb.ConfigManagerErrorCode
        service     = "$($Usb.Service)"
        children    = $Children
        usbPrint    = $Known
    }
}

# Last queue repair attempt, reported in the heartbeat; USB devices already
# restarted by this agent run (once each: it is a soft unplug/replug).
$PrinterRepair = $null
$UsbRestarted = @{}

# A printer plugged in before its driver was installed has no queue: Windows
# already gave up on it and does not retry by itself. When a plugged-in printer
# matches a driver of the booth type (hardwareId) and no queue uses that driver:
# re-scan the devices, then if still nothing create the queue on its USB port.
function Repair-PrinterQueues {
    param($Devices)

    foreach ($Driver in @($script:DriversConfig | Where-Object { $_ -and $_.hardwareId -and $_.printerDriverName -and $_.kind -ne "device" })) {

        $DriverName = $Driver.printerDriverName
        if (-not (Get-PrinterDriver -Name $DriverName -ErrorAction SilentlyContinue)) { continue }
        if (@(Get-Printer -ErrorAction Stop | Where-Object { $_.DriverName -eq $DriverName }).Count -gt 0) { continue }

        $Device = @($Devices | Where-Object { @($_.hardwareIds) -contains $Driver.hardwareId }) | Select-Object -First 1

        # Printer seen on USB but never enumerated as a printer (no USBPRINT
        # child, so no port): restart its USB device once, as unplugging and
        # plugging it back would, now that the driver is there.
        if (-not $Device -and $Driver.usbId -and -not $script:UsbRestarted.ContainsKey($Driver.usbId)) {

            $Usb = Get-PrinterUsbNode -UsbId $Driver.usbId
            if (-not $Usb) { continue }

            $script:UsbRestarted[$Driver.usbId] = $true
            $Attempt = [ordered]@{
                driver = $DriverName
                device = $Usb.instanceId
                at     = (Get-Date).ToUniversalTime().ToString("o")
                action = "restart"
                ok     = $false
                error  = $null
            }

            try {
                Write-Log "Printer $DriverName on USB without a USBPRINT node: restarting $($Usb.instanceId)"
                $Output = & pnputil.exe /restart-device "$($Usb.instanceId)" 2>&1
                if ($LASTEXITCODE -ne 0 -and $LASTEXITCODE -ne 3010) { throw "pnputil /restart-device failed ($LASTEXITCODE): $(($Output | Select-Object -Last 2) -join ' ')" }
                Start-Sleep -Seconds 15

                $Device = @(Get-PrinterDevices | Where-Object { @($_.hardwareIds) -contains $Driver.hardwareId }) | Select-Object -First 1
                if (-not $Device) { throw "no matching USBPRINT node after the restart" }
                $Attempt.ok = $true
            }
            catch {
                $Attempt.error = $_.Exception.Message
                Write-Log "Printer USB restart ($DriverName): $($_.Exception.Message)"
            }

            $script:PrinterRepair = [PSCustomObject]$Attempt
            if (-not $Device) { continue }

            # The restart may already have given the printer its queue.
            if (@(Get-Printer -ErrorAction Stop | Where-Object { $_.DriverName -eq $DriverName }).Count -gt 0) {
                Write-Log "Printer $DriverName got its queue after the USB restart"
                continue
            }
        }

        if (-not $Device) { continue }

        $Attempt = [ordered]@{
            driver = $DriverName
            device = $Device.instanceId
            at     = (Get-Date).ToUniversalTime().ToString("o")
            action = $null
            ok     = $false
            error  = $null
        }

        try {
            Write-Log "Printer $DriverName plugged in without a queue: re-scanning devices"
            & pnputil.exe /scan-devices 2>&1 | Out-Null
            Start-Sleep -Seconds 10

            if (@(Get-Printer -ErrorAction Stop | Where-Object { $_.DriverName -eq $DriverName }).Count -gt 0) {
                $Attempt.action = "scan"
            }
            else {
                if (-not $Device.port -or -not (Get-PrinterPort -Name $Device.port -ErrorAction SilentlyContinue)) {
                    throw "USB port '$($Device.port)' not found"
                }

                $QueueName = $DriverName
                if (Get-Printer -Name $QueueName -ErrorAction SilentlyContinue) { $QueueName = "$DriverName ($($Device.port))" }

                Add-Printer -Name $QueueName -DriverName $DriverName -PortName $Device.port -ErrorAction Stop
                $Attempt.action = "queue"
                Write-Log "Printer queue '$QueueName' created on $($Device.port)"
            }

            $Attempt.ok = $true
        }
        catch {
            $Attempt.error = $_.Exception.Message
            Write-Log "Printer queue repair error ($DriverName): $($_.Exception.Message)"
        }

        $script:PrinterRepair = [PSCustomObject]$Attempt
    }
}

# --------------------------------------------------
# WELCOME VIDEO
# --------------------------------------------------

# Welcome ("touch to start") video from booth-config, put where the booth
# software looks for it: LumaBooth if installed, dslrBooth otherwise. Kept in
# a local cache so a software update wiping the file is fixed at the next
# power-on without downloading it again. Refused unless the SHA-256 matches.
$StartScreenVideo = $null
$StartScreenStatus = $null
$StartScreenFolder = $null
$StartScreenVoices = @()
$UsersRoot = Split-Path $env:PUBLIC
# LumaBooth plays the video from the voice pack the event selects; this one is
# the default and the only one seen in use so far (CINEBOOTH-32).
$StartScreenVoice = "Audio - American Female"

function Get-StartScreenTargets {

    # LumaBooth: <install folder>\content\VirtualAttendant\<voice pack>. The
    # install folder cannot be guessed from the application's name: LumaBooth 8
    # is installed by the dslrBooth installer into "Program Files\dslrBooth"
    # (CINEBOOTH-26 and -27). Looking for a folder named "Luma" therefore found
    # nothing, the agent fell back to the dslrBooth profile, where LumaBooth
    # never reads, and those booths had no welcome video at all (2026-11-13).
    # Find-BoothExe looks for the exe where it really is.
    $Booth = Find-BoothExe
    if ($Booth -and $Booth.app -eq "LumaBooth") {
        $Root = Join-Path (Split-Path $Booth.path) "content\VirtualAttendant"
        $script:StartScreenFolder = $Root

        $Voices = @(Get-ChildItem -Path $Root -Directory -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName })
        $script:StartScreenVoices = @($Voices | ForEach-Object { Split-Path $_ -Leaf })

        # The default voice pack when it is there, every pack when it is not
        # (the event may select another one), and the default one created when
        # there is no pack at all.
        $Default = Join-Path $Root $StartScreenVoice
        $Picked = @(
            if (Test-Path $Default) { $Default }
            elseif ($Voices.Count) { $Voices }
            else { $Default }
        )

        return @($Picked | ForEach-Object { [PSCustomObject]@{ app = "LumaBooth"; path = (Join-Path $_ "photoboothparisvideo.mp4") } })
    }

    # dslrBooth: each user profile that has dslrBooth assets. The asset id is
    # the part of the file name before the first "-": keep an existing
    # photoboothparis-*.mp4 name, otherwise use the usual one.
    return @(
        foreach ($UserDir in Get-ChildItem -Path $UsersRoot -Directory -ErrorAction SilentlyContinue) {
            $Assets = Join-Path $UserDir.FullName "AppData\Roaming\dslrBooth\Assets"
            if (-not (Test-Path $Assets)) { continue }

            $Folder = Join-Path $Assets "VirtualAttendant"
            $Existing = Get-ChildItem -Path $Folder -Filter "photoboothparis-*.mp4" -File -ErrorAction SilentlyContinue | Select-Object -First 1
            $Name = if ($Existing) { $Existing.Name } else { "photoboothparis-ONETOUCH 3.0.mp4" }

            [PSCustomObject]@{ app = "dslrBooth"; path = (Join-Path $Folder $Name) }
        }
    )
}

function Install-StartScreenVideo {

    $Video = $script:StartScreenVideo
    if (-not $Video -or -not $Video.url) { return }

    $Targets = @(Get-StartScreenTargets)
    $Results = @()

    if ($Targets.Count -gt 0) {

        $Cache = "$AgentDir\media\startscreen.mp4"
        New-Item -ItemType Directory -Path (Split-Path $Cache) -Force | Out-Null

        $CacheOk = (Test-Path $Cache) -and (Get-FileHash -Path $Cache -Algorithm SHA256).Hash -eq $Video.sha256

        if (-not $CacheOk) {
            Write-Log "Welcome video: downloading"
            Invoke-WebRequest -Uri $Video.url -OutFile "$Cache.new" -TimeoutSec 600 -UseBasicParsing -ErrorAction Stop

            $Hash = (Get-FileHash -Path "$Cache.new" -Algorithm SHA256).Hash
            if ($Hash -ne $Video.sha256) {
                Remove-Item "$Cache.new" -Force -ErrorAction SilentlyContinue
                throw "welcome video fingerprint mismatch ($Hash), refused"
            }

            Move-Item -Path "$Cache.new" -Destination $Cache -Force
        }

        foreach ($Target in $Targets) {
            $Result = [ordered]@{ app = $Target.app; path = $Target.path; ok = $false; error = $null }

            try {
                $Current = Get-Item -Path $Target.path -ErrorAction SilentlyContinue
                $UpToDate = $Current -and $Current.Length -eq $Video.size -and
                    (Get-FileHash -Path $Target.path -Algorithm SHA256).Hash -eq $Video.sha256

                if (-not $UpToDate) {
                    New-Item -ItemType Directory -Path (Split-Path $Target.path) -Force | Out-Null
                    Copy-Item -Path $Cache -Destination $Target.path -Force -ErrorAction Stop
                    Write-Log "Welcome video installed: $($Target.path)"
                }

                $Result.ok = $true
            }
            catch {
                # e.g. file in use because the booth software is playing it
                $Result.error = $_.Exception.Message
                Write-Log "Welcome video error ($($Target.path)): $($_.Exception.Message)"
            }

            $Results += [PSCustomObject]$Result
        }
    }

    $script:StartScreenStatus = [PSCustomObject]@{
        app     = if ($Targets.Count) { $Targets[0].app } else { $null }
        targets = $Results
        # Where LumaBooth keeps its voice packs, and which ones are installed:
        # the dashboard could not say why a booth had no welcome video.
        folder  = $script:StartScreenFolder
        voices  = @($script:StartScreenVoices)
    }
}

# --------------------------------------------------
# EVENT SETTINGS
# --------------------------------------------------

# Settings the booth software must have but does not get from the event it
# downloads (booth-config "boothSettings"), the live view on the welcome screen
# being the first one: the agent writes them into the event files on the booth
# itself. dslrBooth and LumaBooth both keep one .lcfg per event (a JSON object,
# one entry per setting) in <profile>\AppData\Roaming\dslrBooth\Settings;
# LumaBooth 8 is installed by the dslrBooth installer and reads that folder too.
#
# Only the value is rewritten, in place: a setting the file does not already
# have is never added, and the file keeps its own key order, indentation, line
# endings and BOM, so the booth software finds the file it wrote. The
# synchronisation brings the event back from the cloud with the old value, so
# each file is checked again as soon as its size or date changes.
$BoothSettings = @()
$BoothSettingsStatus = $null
# Files whose values are right, by path, as "<size>/<ticks>": skipped until
# something rewrites them.
$BoothSettingsSeen = @{}
$BoothSettingsFixed = 0

function Get-EventSettingsFiles {
    return @(
        foreach ($UserDir in Get-ChildItem -Path $UsersRoot -Directory -ErrorAction SilentlyContinue) {

            # "EventSettings" (one <id>.lcfg) is where LumaBooth 8 keeps the
            # events it downloads. The folder it sits in is still called
            # dslrBooth: upgrading in place keeps the old name. The dslrBooth 7
            # folder next to it ("Settings", <id>-<event name>.lcfg, 494 events
            # left on A7) is not read: the fleet runs LumaBooth only, and those
            # events are no longer opened (2026-12-09).
            foreach ($Name in @("EventSettings")) {

                $Folder = Join-Path $UserDir.FullName "AppData\Roaming\dslrBooth\$Name"
                if (-not (Test-Path $Folder)) { continue }

                # -Filter matches longer extensions as well (the .lcfg.backup
                # the booth software keeps next to each event), through the
                # short file names: the extension is checked again.
                Get-ChildItem -Path $Folder -Filter "*.lcfg" -File -ErrorAction SilentlyContinue |
                    Where-Object { $_.Extension -eq ".lcfg" }
            }
        }
    )
}

function Set-EventSettings {

    $Wanted = @($script:BoothSettings | Where-Object { $_.key })
    if ($Wanted.Count -eq 0) {
        $script:BoothSettingsStatus = $null
        return
    }

    $Files = @(Get-EventSettingsFiles)
    $Ok = 0
    $Errors = @()

    foreach ($File in $Files) {

        # Right already, and untouched since the last pass.
        if ($script:BoothSettingsSeen[$File.FullName] -eq "$($File.Length)/$($File.LastWriteTimeUtc.Ticks)") {
            $Ok++
            continue
        }

        try {
            $Bytes = [IO.File]::ReadAllBytes($File.FullName)
            $Bom = $Bytes.Length -ge 3 -and $Bytes[0] -eq 0xEF -and $Bytes[1] -eq 0xBB -and $Bytes[2] -eq 0xBF
            $Skip = if ($Bom) { 3 } else { 0 }
            $Text = [Text.Encoding]::UTF8.GetString($Bytes, $Skip, $Bytes.Length - $Skip)

            $New = $Text
            $Done = @()

            foreach ($Setting in $Wanted) {

                $Value = if ($Setting.value -is [bool]) { "$([bool]$Setting.value)".ToLower() }
                    else { ConvertTo-Json -InputObject $Setting.value -Compress }

                # The entry as the file has it: "<key>": <value>, the value
                # being a JSON string when it is quoted (a comma inside it must
                # not cut the match short) and otherwise everything up to the
                # end of the line or of the object. The first occurrence only:
                # these settings are at the top level of the file, not in one
                # of its nested objects.
                $Match = [regex]::Match($New, '("' + [regex]::Escape($Setting.key) + '"\s*:\s*)("(?:[^"\\]|\\.)*"|[^,}\r\n]+)')
                if (-not $Match.Success) { continue }

                $Current = $Match.Groups[2].Value.Trim()
                if ($Current -eq $Value) { continue }

                $New = $New.Remove($Match.Groups[2].Index, $Match.Groups[2].Length).Insert($Match.Groups[2].Index, $Value)
                $Done += "$($Setting.key) $Current -> $Value"
            }

            if ($Done.Count -gt 0) {
                [IO.File]::WriteAllBytes($File.FullName, (New-Object Text.UTF8Encoding($Bom)).GetBytes($New))
                $script:BoothSettingsFixed++
                Write-Log "Event settings ($($File.Name)): $($Done -join ', ')"
            }

            # The size and date as they are now, written file included.
            $Written = Get-Item -Path $File.FullName -ErrorAction Stop
            $script:BoothSettingsSeen[$File.FullName] = "$($Written.Length)/$($Written.LastWriteTimeUtc.Ticks)"
            $script:StickersDue = $true
            $Ok++
        }
        catch {
            # e.g. the booth software has this event open
            $Errors += [PSCustomObject]@{ file = $File.Name; error = $_.Exception.Message }
            Write-Log "Event settings error ($($File.Name)): $($_.Exception.Message)"
        }
    }

    $script:BoothSettingsStatus = [PSCustomObject]@{
        # The booleans as JSON writes them (true, not True), text as it is.
        settings = @($Wanted | ForEach-Object { "$($_.key)=$(if ($_.value -is [bool]) { "$($_.value)".ToLower() } else { $_.value })" })
        events   = $Files.Count
        ok       = $Ok
        fixed    = $script:BoothSettingsFixed
        failed   = @($Errors)
    }
}

# --------------------------------------------------
# STICKER PACKS
# --------------------------------------------------

# The stickers ("digital props") an event offers are listed in its .lcfg as
# bare file names, and the booth software downloads them one file at a time
# into "EventAssets\<event id>", next to the event settings. It never reuses
# what it already has: the same Christmas pack of 80 files came down once per
# event for eight events in a row on A7 (measured 2026-12-10, about a minute
# each), and it is uploaded again every time an event is created.
#
# So the packs used all year are kept here instead, downloaded once per booth
# with the rest of the setup, and the agent puts the files an event asks for
# into that event's own folder, once, when the event arrives. Only
# the stickers made for one client still travel with it. The event's own list
# is the instruction: a name a local pack holds is served from here, a name no
# pack holds is left alone for the booth software to download as before. The
# files have to be in the event's folder, not in a shared one: the booth
# software drops from the list every sticker it does not find there, without
# saying so, and falls back to its own gallery.
$StickerPacks = @()
$StickerPacksStatus = $null
# Name -> file on this machine, from the packs that are unpacked. First pack
# in the list wins, so the server decides which one a shared name comes from.
$StickerFiles = @{}
$StickerPacksHeld = @()
$StickerPacksErrors = @()
# Events already filled, by folder, as "<lcfg ticks>/<files in the folder>".
$StickersSeen = @{}
# Stickers found nowhere, by the same folders, and whose event it is.
$StickersMissing = @{}
$StickersEvent = @{}
$StickersFilled = 0
# Set when an event file appears or changes (Set-EventSettings): the event is
# filled there and then, once, without looking at the folders in between.
$StickersDue = $false

function Install-StickerPacks {

    $Wanted = @($script:StickerPacks | Where-Object { $_.name -and $_.url -and $_.sha256 })
    $Root = "$AgentDir\stickers"
    $Files = @{}
    $Held = @()
    $Errors = @()
    $Unreachable = $false

    foreach ($Pack in $Wanted) {

        $Folder = Join-Path $Root $Pack.name
        $Zip = "$Folder.zip"

        try {
            $ZipOk = (Test-Path $Zip) -and (Get-FileHash -Path $Zip -Algorithm SHA256).Hash -eq $Pack.sha256

            if (-not $ZipOk) {
                New-Item -ItemType Directory -Path $Root -Force | Out-Null
                Write-Log "Sticker pack $($Pack.name): downloading"
                try { Invoke-WebRequest -Uri $Pack.url -OutFile "$Zip.new" -TimeoutSec 600 -UseBasicParsing -ErrorAction Stop }
                catch { $Unreachable = $true; throw }

                # A pack replaced on the Drive is refused, like the drivers and
                # the welcome video: these files end up on the booths.
                $Hash = (Get-FileHash -Path "$Zip.new" -Algorithm SHA256).Hash
                if ($Hash -ne $Pack.sha256) {
                    Remove-Item "$Zip.new" -Force -ErrorAction SilentlyContinue
                    throw "fingerprint mismatch ($Hash), refused"
                }

                Move-Item -Path "$Zip.new" -Destination $Zip -Force
                Remove-Item -Path $Folder -Recurse -Force -ErrorAction SilentlyContinue
            }

            if (-not (Test-Path $Folder)) {
                # Unpacked aside, then renamed: a booth switched off halfway
                # would otherwise keep an incomplete pack for good.
                Remove-Item -Path "$Folder.new" -Recurse -Force -ErrorAction SilentlyContinue
                Expand-Archive -Path $Zip -DestinationPath "$Folder.new" -Force -ErrorAction Stop
                Move-Item -Path "$Folder.new" -Destination $Folder -ErrorAction Stop
                Write-Log "Sticker pack $($Pack.name): unpacked"
            }

            # Flat list of names, whatever folders the zip has inside: the
            # event asks for "bonnet.png", not for a path.
            $Png = @(Get-ChildItem -Path $Folder -File -Recurse -ErrorAction Stop |
                Where-Object { $_.Extension -match '^\.(png|jpg|jpeg)$' })

            if ($Png.Count -eq 0) { throw "no image in the pack" }

            foreach ($Image in $Png) {
                if (-not $Files.ContainsKey($Image.Name)) { $Files[$Image.Name] = $Image.FullName }
            }

            $Held += "$($Pack.name) $($Png.Count)"
        }
        catch {
            $Errors += [PSCustomObject]@{ pack = $Pack.name; error = $_.Exception.Message }
            Write-Log "Sticker pack error ($($Pack.name)): $($_.Exception.Message)"
        }
    }

    # A pack the dashboard no longer lists is taken off the booth: these are
    # tens of megabytes each, and a stale pack would keep serving its files.
    if (Test-Path $Root) {
        $Keep = @($Wanted | ForEach-Object { $_.name })
        # The folder and its zip are one pack: grouped, so it is said once.
        foreach ($Group in Get-ChildItem -Path $Root -ErrorAction SilentlyContinue | Group-Object BaseName) {
            if ($Keep -contains $Group.Name) { continue }
            $Group.Group | ForEach-Object { Remove-Item -Path $_.FullName -Recurse -Force -ErrorAction SilentlyContinue }
            Write-Log "Sticker pack $($Group.Name): removed, no longer listed"
        }
    }

    $script:StickerFiles = $Files
    $script:StickerPacksHeld = $Held
    $script:StickerPacksErrors = @($Errors)

    # Events are filled again: a pack that has just arrived has files to place
    # in events the agent had already looked at.
    $script:StickersSeen = @{}

    # Like the drivers: an unreachable Drive is tried again with the setup, a
    # pack that was refused is not (it would be downloaded every five minutes).
    if ($Unreachable) { throw "some packs could not be downloaded" }
}

function Set-EventStickers {

    if ($script:StickerPacks.Count -eq 0) {
        $script:StickerPacksStatus = $null
        return
    }

    $Events = 0
    $Current = @{}
    # A pack that failed to arrive is reported with the events, so one card
    # tells the whole story.
    $Errors = @($script:StickerPacksErrors)

    foreach ($File in Get-EventSettingsFiles) {

        # "EventSettings" and "EventAssets" sit side by side.
        $Folder = Join-Path (Join-Path $File.Directory.Parent.FullName "EventAssets") ([IO.Path]::GetFileNameWithoutExtension($File.Name))
        $Stamp = "$($File.LastWriteTimeUtc.Ticks)/$(@(Get-ChildItem -Path $Folder -File -ErrorAction SilentlyContinue).Count)"

        if ($script:StickersSeen[$Folder] -eq $Stamp) {
            $Events++
            $Current[$Folder] = @($script:StickersMissing[$Folder] | Where-Object { $_ })
            continue
        }

        try {
            # Read only: the file keeps the formatting the booth software gave
            # it (see Set-EventSettings), nothing is written back to it.
            $Event = [IO.File]::ReadAllText($File.FullName) | ConvertFrom-Json
            $Names = @($Event.DigitalPropsAssetIds | Where-Object { $_ -and $_ -notmatch '[\\/]' })
            $Events++

            if ($Names.Count -eq 0) {
                $script:StickersSeen[$Folder] = $Stamp
                continue
            }

            $Placed = @()
            $Missing = @()

            foreach ($Name in $Names) {
                if (Test-Path -LiteralPath (Join-Path $Folder $Name)) { continue }

                if (-not $script:StickerFiles.ContainsKey($Name)) {
                    # Made for this client and not downloaded.
                    $Missing += $Name
                    continue
                }

                New-Item -ItemType Directory -Path $Folder -Force | Out-Null
                Copy-Item -Path $script:StickerFiles[$Name] -Destination (Join-Path $Folder $Name) -Force -ErrorAction Stop
                $Placed += $Name
            }

            if ($Placed.Count -gt 0) {
                $script:StickersFilled += $Placed.Count
                Write-Log "Stickers ($($Event.Name)): $($Placed.Count) file(s) served from the packs"
            }

            $Current[$Folder] = $Missing
            $script:StickersEvent[$Folder] = [PSCustomObject]@{ name = "$($Event.Name)"; file = $File.FullName }
            $script:StickersSeen[$Folder] = "$($File.LastWriteTimeUtc.Ticks)/$(@(Get-ChildItem -Path $Folder -File -ErrorAction SilentlyContinue).Count)"
        }
        catch {
            $Errors += [PSCustomObject]@{ file = $File.Name; error = $_.Exception.Message }
            Write-Log "Stickers error ($($File.Name)): $($_.Exception.Message)"
        }
    }

    $script:StickersMissing = $Current

    # The events with a hole in their gallery; those that are over are taken
    # off the booth when its software is closed (Remove-OldEvents).
    $Holes = @($Current.Keys | Where-Object { @($Current[$_]).Count -gt 0 } | ForEach-Object { $script:StickersEvent[$_] } | Where-Object { $_ })
    $Old = @($Holes | Where-Object { Test-OldEvent $_.name } | ForEach-Object { $_.file } | Sort-Object)
    if ($Old.Count -gt 0) { Set-Content -Path $OldEventsFile -Value $Old -Encoding UTF8 }
    elseif (Test-Path $OldEventsFile) { Remove-Item -Path $OldEventsFile -Force -ErrorAction SilentlyContinue }

    $script:StickerPacksStatus = [PSCustomObject]@{
        packs   = @($script:StickerPacksHeld)
        events  = $Events
        filled  = $script:StickersFilled
        # Listed by an event, found neither in its folder nor in a pack: an
        # empty cell in the gallery the guests see.
        missing = @($Current.Values | ForEach-Object { $_ } | Where-Object { $_ } | Sort-Object -Unique)
        missingIn = @($Holes | ForEach-Object { $_.name } | Sort-Object)
        failed  = @($Errors)
    }
}

# --------------------------------------------------
# PAST EVENTS WITH MISSING STICKERS
# --------------------------------------------------

# A sticker an old event lost will never come back (its files left the account
# with it) and the booth reported it for ever. Once the event is over, it is
# taken off the booth: its settings and assets go to "removed-events", the
# photos stay where they are. Only files are moved, and only while the booth
# software is closed, so it is found at one power-on and done at the next:
# what there is to remove is written down (one settings file per line).
$OldEventsFile = "$AgentDir\old-events.txt"
# The name carries the first day of the event; some last several.
$OldEventDays = 7

function Test-OldEvent {
    param([string]$Name)

    if ($Name -notmatch '^(\d{4})_(\d{2})_(\d{2})_') { return $false }
    try { $Date = Get-Date -Year $Matches[1] -Month $Matches[2] -Day $Matches[3] } catch { return $false }
    return $Date.Date -lt (Get-Date).Date.AddDays(-$OldEventDays)
}

# The event the booth software last opened (its id), or null.
function Get-CurrentEventId {
    param([string]$DataDir)

    foreach ($Log in Get-ChildItem -Path "$DataDir\Logs\dslrbooth*.log*" -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending) {
        try {
            $Stream = [IO.File]::Open($Log.FullName, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
            try { $Text = (New-Object IO.StreamReader($Stream)).ReadToEnd() } finally { $Stream.Dispose() }
            $Found = [regex]::Matches($Text, 'Current event will be set to (\S+)')
            if ($Found.Count -gt 0) { return $Found[$Found.Count - 1].Groups[1].Value }
        }
        catch { }
    }
    return $null
}

function Remove-OldEvents {

    if (-not (Test-Path $OldEventsFile)) { return }
    if (Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -match '^(dslrBooth|LumaBooth)' }) { return }

    $Listed = @(Get-Content -Path $OldEventsFile -Encoding UTF8)

    # Only a file that is one of the booth's events today can be moved.
    foreach ($File in @(Get-EventSettingsFiles | Where-Object { $Listed -contains $_.FullName })) {
        try {
            $Id = [IO.Path]::GetFileNameWithoutExtension($File.Name)
            $DataDir = $File.Directory.Parent.FullName
            $Name = "$(([IO.File]::ReadAllText($File.FullName) | ConvertFrom-Json).Name)"
            if (-not (Test-OldEvent $Name)) { continue }

            if ((Get-CurrentEventId $DataDir) -eq $Id) {
                Write-Log "Past event $Name kept: it is the one the booth software last opened"
                continue
            }

            $Backup = "$AgentDir\removed-events\$($Name -replace '[^\w-]', '_') $Id"
            New-Item -ItemType Directory -Path $Backup -Force | Out-Null
            # With the copy the booth software keeps of it (.lcfg.backup).
            foreach ($Part in @($File.FullName, "$($File.FullName).backup") | Where-Object { Test-Path -LiteralPath $_ }) {
                Move-Item -LiteralPath $Part -Destination "$Backup\$([IO.Path]::GetFileName($Part))" -Force -ErrorAction Stop
            }

            $Assets = "$DataDir\EventAssets\$Id"
            if (Test-Path -LiteralPath $Assets) { Move-Item -LiteralPath $Assets -Destination "$Backup\EventAssets" -Force -ErrorAction Stop }
            Write-Log "Past event $Name removed (stickers missing), kept in $Backup"
        }
        catch {
            Write-Log "Past event error ($($File.Name)): $($_.Exception.Message)"
        }
    }

    Remove-Item -Path $OldEventsFile -Force -ErrorAction SilentlyContinue
}

# --------------------------------------------------
# LIGHTS SCRIPT
# --------------------------------------------------

# dslrBooth "trigger application" (from booth-config) that drives the lights
# through the Arduino. Written to the path event_generator configures, with
# the booth's actual Arduino COM port instead of the template's, and rewritten
# as soon as the Arduino shows up on another COM port.
$LightsScript = $null
$LightsTemplate = $null
$LightsStatus = $null

# COM port of the Arduino: a plugged-in board first, otherwise the last one
# Windows remembers (unplugged right now).
function Get-ArduinoCom {
    param($Arduino)

    $Boards = @($Arduino | Where-Object { $_ -and $_.com -and -not $_.driverMissing })
    $Plugged = $Boards | Where-Object { $_.present } | Select-Object -First 1
    if ($Plugged) { return $Plugged.com }

    $Known = $Boards | Select-Object -First 1
    if ($Known) { return $Known.com }

    return $null
}

function Install-LightsScript {
    param($Arduino)

    $Config = $script:LightsScript
    if (-not $Config) { return }

    if ($Config.content) {
        # Script sent by booth-config (agent >= 1.28.0, lib/lights-script.js).
        $script:LightsTemplate = "$($Config.content)"
        $script:LightsTemplateSource = "content"
    }
    elseif ($Config.url -and ($script:LightsTemplateSource -ne $Config.url -or -not $script:LightsTemplate)) {
        # Older config: template downloaded from Google Drive.
        $Cache = "$AgentDir\media\DSLR_Tiggers.bat"
        New-Item -ItemType Directory -Path (Split-Path $Cache) -Force | Out-Null

        if (-not (Test-Path $Cache) -or (Get-FileHash -Path $Cache -Algorithm SHA256).Hash -ne $Config.sha256) {
            Invoke-WebRequest -Uri $Config.url -OutFile "$Cache.new" -TimeoutSec 60 -UseBasicParsing -ErrorAction Stop

            $Hash = (Get-FileHash -Path "$Cache.new" -Algorithm SHA256).Hash
            if ($Hash -ne $Config.sha256) {
                Remove-Item "$Cache.new" -Force -ErrorAction SilentlyContinue
                throw "lights script fingerprint mismatch ($Hash), refused"
            }

            Move-Item -Path "$Cache.new" -Destination $Cache -Force
        }

        $script:LightsTemplate = [IO.File]::ReadAllText($Cache, (New-Object Text.UTF8Encoding $false))
        $script:LightsTemplateSource = $Config.url
    }

    if (-not $script:LightsTemplate) { return }

    $Content = Get-LightsContent -Arduino $Arduino

    $Current = $null
    if (Test-Path $Config.path) { $Current = [IO.File]::ReadAllText($Config.path, (New-Object Text.UTF8Encoding $false)) }

    if ($Current -ne $Content) {
        New-Item -ItemType Directory -Path (Split-Path $Config.path) -Force | Out-Null
        [IO.File]::WriteAllText($Config.path, $Content, (New-Object Text.UTF8Encoding $false))
        $Com = Get-ArduinoCom -Arduino $Arduino
        Write-Log "Lights script written: $($Config.path) (port $(if ($Com) { $Com } else { 'from template' }), Smart Flash $(Get-SmartFlashSetting))"
    }

    $script:LightsStatus = Get-LightsState -Arduino $Arduino
}

# TRUE / FALSE as set in the dashboard (TRUE when the config does not say).
function Get-SmartFlashSetting {
    if ($script:LightsScript -and $script:LightsScript.smartFlashActivated -eq $false) { return "FALSE" }
    return "TRUE"
}

# The script this booth must have: the template with the Arduino's COM port
# (the template's own when no Arduino was ever seen on this PC) and the
# dashboard's SMART_FLASH_ACTIVATED.
function Get-LightsContent {
    param($Arduino)

    $Content = $script:LightsTemplate
    $Com = Get-ArduinoCom -Arduino $Arduino

    if ($Com) {
        $Content = [regex]::Replace($Content, '(?im)^(\s*set\s+PORTNUMBER=)COM\d+', "`${1}$Com")
    }
    $Content = [regex]::Replace($Content, '(?im)^(\s*set\s+SMART_FLASH_ACTIVATED=)[^\r\n]*', "`${1}$(Get-SmartFlashSetting)")

    # MIN / MAX brightness, when set in the dashboard's Configuration tab.
    $Config = $script:LightsScript
    if ($Config -and $null -ne $Config.minBrightness) {
        $Content = [regex]::Replace($Content, '(?im)^(\s*set\s+MIN_BRIGHTNESS=)[^\r\n]*', "`${1}$([int]$Config.minBrightness)")
    }
    if ($Config -and $null -ne $Config.maxBrightness) {
        $Content = [regex]::Replace($Content, '(?im)^(\s*set\s+MAX_BRIGHTNESS=)[^\r\n]*', "`${1}$([int]$Config.maxBrightness)")
    }

    return $Content
}

# What the lights script on disk really says, read again at every heartbeat
# (someone may have edited or deleted it, or the dashboard changed the Smart
# Flash setting): com is the port in the file, expected the Arduino's,
# smartFlash the file's SMART_FLASH_ACTIVATED, ok when the file is exactly the
# script this booth must have.
function Get-LightsState {
    param($Arduino)

    $Config = $script:LightsScript
    if (-not $Config -or -not $Config.path -or -not $script:LightsTemplate) { return $null }

    $Text = $null
    $Port = $null
    $SmartFlash = $null
    $Min = $null
    $Max = $null
    $Missing = -not (Test-Path $Config.path)
    if (-not $Missing) {
        try {
            $Text = [IO.File]::ReadAllText($Config.path, (New-Object Text.UTF8Encoding $false))
            $Port = [regex]::Match($Text, '(?im)^\s*set\s+PORTNUMBER=(COM\d+)').Groups[1].Value
            $Flag = [regex]::Match($Text, '(?im)^\s*set\s+SMART_FLASH_ACTIVATED=([^\r\n]*)')
            if ($Flag.Success) { $SmartFlash = $Flag.Groups[1].Value.Trim() -ne "FALSE" }
            $Value = [regex]::Match($Text, '(?im)^\s*set\s+MIN_BRIGHTNESS=(\d+)')
            if ($Value.Success) { $Min = [int]$Value.Groups[1].Value }
            $Value = [regex]::Match($Text, '(?im)^\s*set\s+MAX_BRIGHTNESS=(\d+)')
            if ($Value.Success) { $Max = [int]$Value.Groups[1].Value }
        }
        catch { }
    }

    $Expected = Get-ArduinoCom -Arduino $Arduino
    if (-not $Expected) {
        $Expected = [regex]::Match($script:LightsTemplate, '(?im)^\s*set\s+PORTNUMBER=(COM\d+)').Groups[1].Value
    }

    return [PSCustomObject]@{
        path        = $Config.path
        com         = $(if ($Port) { $Port } else { $null })
        expected    = $Expected
        smartFlash  = $SmartFlash
        min         = $Min
        max         = $Max
        missing     = $Missing
        # Also not ok when booth-config switched to another template (repo
        # script / Drive file, or a new repo script): rewrite from it.
        ok          = (-not $Missing) -and ($Text -eq (Get-LightsContent -Arduino $Arduino)) -and
                      $(if ($Config.content) { "$($Config.content)" -eq $script:LightsTemplate } else { $script:LightsTemplateSource -eq $Config.url })
        arduinoSeen = [bool](Get-ArduinoCom -Arduino $Arduino)
    }
}

# Lights troubleshooting, read only, at most once a minute: what dslrBooth's
# log says about the trigger application, the Arduino COM port settings
# ("mode COMx" without arguments only prints them) and who may read/run the
# lights script.
$LightsDiag = $null
$LightsDiagTime = [datetime]::MinValue

function Get-LightsDiagnostics {
    param($Arduino)

    if ($script:LightsDiag -and ((Get-Date) - $script:LightsDiagTime).TotalSeconds -lt 60) { return $script:LightsDiag }

    $TriggerLog = @()
    foreach ($Log in Get-ChildItem -Path "$UsersRoot\*\AppData\Roaming\dslrBooth\Logs\dslrbooth.log" -ErrorAction SilentlyContinue) {
        try {
            $Stream = [IO.File]::Open($Log.FullName, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
            try {
                $Stream.Seek([Math]::Max(0, $Stream.Length - 262144), [IO.SeekOrigin]::Begin) | Out-Null
                $Tail = (New-Object IO.StreamReader($Stream)).ReadToEnd()
            }
            finally { $Stream.Dispose() }

            $TriggerLog += @($Tail -split "`r?`n" |
                Where-Object { $_ -match 'UserTrigger|Trigger Application|DSLR_Tiggers|PROJET_LUMIERES' } |
                Select-Object -Last 8)
        }
        catch { $TriggerLog += "cannot read $($Log.FullName): $($_.Exception.Message)" }
    }

    $Port = $null
    $Com = Get-ArduinoCom -Arduino $Arduino
    if ($Com) {
        $Port = @(& "$env:WINDIR\System32\mode.com" $Com 2>&1 | ForEach-Object { "$_".Trim() } | Where-Object { $_ -and $_ -notmatch '^-+$' })

        # The rewritten lights script (1.28) set DTR=OFF and the driver keeps
        # it: the original script does not set DTR, and the card stopped
        # reacting. Put the port back to its normal DTR=ON.
        if ($Port | Where-Object { $_ -match 'DTR' -and $_ -match 'OFF\s*$' }) {
            & "$env:WINDIR\System32\mode.com" $Com DTR=ON 2>&1 | Out-Null
            Write-Log "$Com was left with DTR=OFF: set back to DTR=ON"
            $Port = @(& "$env:WINDIR\System32\mode.com" $Com 2>&1 | ForEach-Object { "$_".Trim() } | Where-Object { $_ -and $_ -notmatch '^-+$' })
        }
    }

    $Acl = $null
    if ($script:LightsScript -and (Test-Path $script:LightsScript.path)) {
        $Acl = @(& "$env:WINDIR\System32\icacls.exe" $script:LightsScript.path 2>&1 | ForEach-Object { "$_".Trim() } | Where-Object { $_ -and $_ -notmatch 'Successfully processed' })
    }

    $script:LightsDiag = [PSCustomObject]@{
        at         = (Get-Date).ToUniversalTime().ToString("o")
        triggerLog = $TriggerLog
        port       = $Port
        acl        = $Acl
    }
    $script:LightsDiagTime = Get-Date
    return $script:LightsDiag
}

# --------------------------------------------------
# CAMERA
# --------------------------------------------------

# The booth camera must be switched on (and the booth opened) before dslrBooth
# starts, or it says no camera is detected. The camera the booth uses is the
# last one dslrBooth connected ("Camera Connected: <name>" in its log,
# remembered in camera.json); it is present when Windows sees a device with
# that name right now (a powered-off camera stays listed as not present).
# Checked at most every 30 s.
$CameraFile = "$AgentDir\camera.json"
$CameraStatus = $null
$CameraAlert = $null
$CameraMissingChecks = 0
$CameraTime = [datetime]::MinValue

function Get-CameraStatus {
    if ($script:CameraStatus -and ((Get-Date) - $script:CameraTime).TotalSeconds -lt 30) { return $script:CameraStatus }

    # Camera dslrBooth last connected, from the end of its log.
    $Expected = $null
    foreach ($Log in Get-ChildItem -Path "$UsersRoot\*\AppData\Roaming\dslrBooth\Logs\dslrbooth.log" -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending) {
        try {
            $Stream = [IO.File]::Open($Log.FullName, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
            try {
                $Stream.Seek([Math]::Max(0, $Stream.Length - 1048576), [IO.SeekOrigin]::Begin) | Out-Null
                $Tail = (New-Object IO.StreamReader($Stream)).ReadToEnd()
            }
            finally { $Stream.Dispose() }

            $Found = [regex]::Matches($Tail, 'Camera Connected: ([^\r\n]+)')
            if ($Found.Count -gt 0) { $Expected = $Found[$Found.Count - 1].Groups[1].Value.Trim(); break }
        }
        catch { }
    }

    if ($Expected) {
        try { [PSCustomObject]@{ name = $Expected } | ConvertTo-Json | Set-Content -Path $CameraFile -Encoding UTF8 } catch { }
    }
    elseif (Test-Path $CameraFile) {
        try { $Expected = (Get-Content -Path $CameraFile -Raw | ConvertFrom-Json).name } catch { }
    }

    # Cameras Windows sees right now (webcams, DSLRs over USB).
    $Present = @(Get-PnpDevice -PresentOnly -Class Camera, Image, WPD -ErrorAction SilentlyContinue |
        Where-Object { $_.Status -eq 'OK' } | ForEach-Object { "$($_.FriendlyName)".Trim() } | Sort-Object -Unique)

    $script:CameraStatus = [PSCustomObject]@{
        expected = $Expected
        present  = $Present
        # null: dslrBooth never connected a camera on this PC (nothing to compare)
        ok       = $(if ($Expected) { [bool]($Present -contains $Expected) } else { $null })
    }
    $script:CameraTime = Get-Date
    return $script:CameraStatus
}

# --------------------------------------------------
# PANEL AT POWER-ON
# --------------------------------------------------

# Once per power-on, the person installing the booth sees what is ready and
# what is not (printer, camera, lights, internet, LumaBooth). The agent keeps
# startup.json up to date while the panel is up, so that a cable plugged in
# turns its line green; popup.ps1 shows it and writes the panel's id in
# startup-closed.json once closed: never shown again until the next power-on.
# Texts from booth-config (STARTUP_CHECKS, booths only).
$StartupFile = "$AgentDir\startup.json"
$StartupConfigFile = "$AgentDir\startup-config.json"
$StartupClosedFile = "$env:PUBLIC\PhotoboothAgent\startup-closed.json"
$StartupConfig = $null
$StartupCheck = $null
# Devices and Wi-Fi take a while after power-on, LumaBooth a little longer:
# not called missing before that (seconds).
$StartupSettling = 90
$StartupSoftwareSettling = 180
# Nobody signed in, or the popup helper is gone: the agent gives up (seconds).
$StartupMaxSeconds = 1200

if (Test-Path $StartupConfigFile) {
    try { $StartupConfig = Get-Content $StartupConfigFile -Raw | ConvertFrom-Json } catch { }
}

function Test-InternetNow {
    $Client = New-Object Net.Sockets.TcpClient
    try { return $Client.ConnectAsync("www.google.com", 443).Wait(3000) -and $Client.Connected }
    catch { return $false }
    finally { $Client.Dispose() }
}

# State of an item (ok / warn / bad), which of its texts says it, and whether
# it may only be starting ("settling").
function New-StartupState {
    param([string]$State, [string]$Text, $Count = $null, $Label = $null, [switch]$Settling)
    return [PSCustomObject]@{ state = $State; text = $Text; count = $Count; label = $Label; settling = [bool]$Settling }
}

function Get-StartupPrinter {
    param($Devices, [bool]$Busy)

    $Devices = @($Devices | Where-Object { $_ })
    if ($Devices.Count -eq 0) {
        if ($Busy) { return New-StartupState "ok" "printing" }
        return New-StartupState "bad" "missing" -Settling
    }

    $Device = $Devices[0]
    $Code = $Device.statusCode
    $Left = $Device.mediaRemaining

    if ($null -ne $Code -and $Code -ge 1000) {
        $Label = $null
        if ($script:DnpCodeLabels) { $Label = $script:DnpCodeLabels."$Code" }
        if (-not $Label) { $Label = "Code $Code" }
        return New-StartupState "bad" "error" -Label $Label
    }
    if ($null -eq $Code -and $null -eq $Left) { return New-StartupState "bad" "silent" -Settling }
    if ($null -eq $Left) { return New-StartupState "ok" "okNoCount" }
    if ($Left -le 0) { return New-StartupState "bad" "empty" }
    $Paper = $script:StartupConfig.paper
    if ($Left -lt [int]$Paper.changeBelow) { return New-StartupState "bad" "change" -Count $Left }
    if ($Left -le [int]$Paper.guestsUpTo) { return New-StartupState "warn" "guests" -Count $Left }
    return New-StartupState "ok" "ok" -Count $Left
}

# What is wrong with the PC, worst first: @{ bad; texts = @(@(text id, number)) }.
# Same limits as the dashboard (HEALTH_LIMITS). A processor too weak for
# LumaBooth is left to the dashboard: nothing to do about it on the spot.
function Get-HealthProblems {
    param($Health, $Limits)

    $Bad = @()
    $Warn = @()
    $Recent = { param($Events) $Events.last -and ((Get-Date).ToUniversalTime() - [datetime]::Parse($Events.last, $null, "RoundtripKind").ToUniversalTime()).TotalDays -lt $Limits.crashDays }

    if ($null -ne $Health.diskFreeGB) {
        if ($Health.diskFreeGB -lt $Limits.diskFreeBad) { $Bad += , @("diskFull", [math]::Round($Health.diskFreeGB)) }
        elseif ($Health.diskFreeGB -lt $Limits.diskFreeWarn) { $Warn += , @("diskLow", [math]::Round($Health.diskFreeGB)) }
    }
    foreach ($Disk in @($Health.disks | Where-Object { $_ })) {
        if ($Disk.health -and $Disk.health -ne "Healthy") { $Bad += , @("diskSick", $null) }
        if ($Disk.wear -ge $Limits.wearBad) { $Bad += , @("diskWorn", $Disk.wear) }
        elseif ($Disk.wear -ge $Limits.wearWarn) { $Warn += , @("diskWorn", $Disk.wear) }
        if ($Disk.temperature -ge $Limits.diskHot) { $Warn += , @("diskHot", $Disk.temperature) }
    }
    if (& $Recent $Health.blueScreens) { $Bad += , @("blueScreen", $null) }
    if (& $Recent $Health.diskErrors) { $Bad += , @("diskSick", $null) }
    if (& $Recent $Health.appCrashes) { $Warn += , @("appCrash", $null) }
    if ($Health.memoryUsed -ge $Limits.memoryFull) { $Warn += , @("memory", $Health.memoryUsed) }
    return @{ bad = $Bad.Count -gt 0; texts = @($Bad) + @($Warn) }
}

# The graphs of the panel: what is known now, and where it falls.
function Get-StartupGauges {
    $Health = $script:PcHealth
    $Printer = @($script:DnpCache | Where-Object { $null -ne $_.mediaRemaining }) | Select-Object -First 1
    $Values = @{
        prints          = $Printer.mediaRemaining
        disk            = $(if ($null -ne $Health.diskFreeGB) { [math]::Round($Health.diskFreeGB) } else { $null })
        memory          = $Health.memoryUsed
        diskTemperature = (@($Health.disks | Where-Object { $_.temperature }) | Sort-Object temperature -Descending | Select-Object -First 1).temperature
    }
    foreach ($Gauge in @($script:StartupConfig.gauges | Where-Object { $_ })) {
        $Value = $Values["$($Gauge.id)"]
        if ($null -eq $Value) { continue }
        $Zone = @($Gauge.zones | Where-Object { $Value -lt $_.to }) | Select-Object -First 1
        if (-not $Zone) { $Zone = @($Gauge.zones)[-1] }
        [PSCustomObject]@{
            label = $Gauge.label; value = "$($Gauge.value)".Replace("{n}", "$Value"); state = $Zone.state
            number = $Value; min = $Gauge.min; max = $Gauge.max; zones = @($Gauge.zones)
        }
    }
}

function Get-StartupState {
    param([string]$Id)

    switch ($Id) {
        "printer" {
            # Same rule as everywhere: never talk to the printer while a job
            # is being sent to it.
            if (-not $script:DnpReady) { throw "DNP support unavailable" }
            $Printers = @()
            if ($script:Status) { $Printers = $script:Status.printers }
            $Busy = Test-PrinterBusy -Printers $Printers
            if (-not $Busy) { $script:DnpNextQuery = Get-Date }
            return Get-StartupPrinter -Devices (Get-DnpInfo -Busy $Busy) -Busy $Busy
        }
        "camera" {
            $script:CameraStatus = $null
            $Camera = Get-CameraStatus
            if ($null -eq $Camera.ok) { return New-StartupState "warn" "unknown" }
            if ($Camera.ok) { return New-StartupState "ok" "ok" }
            return New-StartupState "bad" "missing" -Settling
        }
        "lights" {
            $Boards = @(Get-ArduinoBoards | Where-Object { $_.present })
            if (@($Boards | Where-Object { $_.com -and -not $_.driverMissing }).Count -gt 0) { return New-StartupState "ok" "ok" }
            if ($Boards.Count -gt 0) { return New-StartupState "bad" "driver" -Settling }
            return New-StartupState "bad" "missing" -Settling
        }
        "internet" {
            if (Test-InternetNow) { return New-StartupState "ok" "ok" }
            # The booth still takes and prints photos without it.
            return New-StartupState "warn" "missing" -Settling
        }
        "software" {
            if (Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -match '^(dslrBooth|LumaBooth)' }) { return New-StartupState "ok" "ok" }
            return New-StartupState "bad" "missing" -Settling
        }
        "pc" {
            $Health = Get-PcHealth
            if (-not $Health) { return $null }
            $Found = Get-HealthProblems -Health $Health -Limits $script:StartupConfig.health
            if ($Found.texts.Count -eq 0) { return New-StartupState "ok" "ok" }
            $Texts = @($script:StartupConfig.items | Where-Object { $_.id -eq "pc" })[0]
            $Said = @($Found.texts | ForEach-Object { "$($Texts."$($_[0])")".Replace("{n}", "$($_[1])") } | Select-Object -Unique)
            # A sentence: only the first one keeps its capital.
            $Label = $Said[0]
            foreach ($More in @($Said | Select-Object -Skip 1)) { $Label += ", $(if ($More -match '^LumaBooth') { $More } else { $More.Substring(0, 1).ToLower() + $More.Substring(1) })" }
            return New-StartupState $(if ($Found.bad) { "bad" } else { "warn" }) "problem" -Label $Label
        }
    }
    return $null
}

# What startup.json says: the lines of the panel and its headline.
function ConvertTo-StartupPanel {
    param([string]$Id, [double]$Elapsed, $States)

    $Config = $script:StartupConfig
    $Items = @(foreach ($Item in @($Config.items | Where-Object { $_ })) {
        $Found = $States[$Item.id]
        if ($Found.state -eq "skip") { continue }
        $Delay = if ($Item.id -eq "software") { $script:StartupSoftwareSettling } else { $script:StartupSettling }

        if (-not $Found -or ($Found.settling -and $Elapsed -lt $Delay)) {
            $State = "wait"
            $Text = "$($Config.waiting)"
        }
        else {
            $State = $Found.state
            $Text = "$($Item."$($Found.text)")".Replace("{n}", "$($Found.count)").Replace("{label}", "$($Found.label)")
        }
        [PSCustomObject]@{ id = $Item.id; label = $Item.label; state = $State; text = $Text }
    })

    $Problems = @($Items | Where-Object { $_.state -in "bad", "warn" }).Count
    $Waiting = @($Items | Where-Object { $_.state -eq "wait" }).Count
    $State = if (@($Items | Where-Object { $_.state -eq "bad" }).Count -gt 0) { "bad" } elseif ($Problems -gt 0) { "warn" } elseif ($Waiting -gt 0) { "wait" } else { "ok" }
    $Headline = switch ($Problems) {
        0 { if ($Waiting -gt 0) { $Config.headline.wait } else { $Config.headline.ok } }
        1 { $Config.headline.one }
        default { "$($Config.headline.many)".Replace("{n}", "$Problems") }
    }

    return [PSCustomObject]@{
        id         = $Id
        booth      = $BoothId
        state      = $State
        headline   = $Headline
        items      = $Items
        gauges     = @(Get-StartupGauges)
        checked    = "$($Config.checked)".Replace("{time}", (Get-Date -Format "HH:mm:ss"))
        closing    = $Config.closing
        button     = $Config.button
        closeAfter = $Config.closeAfter
        elapsed    = [int]$Elapsed
    }
}

# New power-on: the panel opens on "checking" as soon as someone is signed in.
function Start-StartupCheck {
    Remove-Item $StartupFile -Force -ErrorAction SilentlyContinue
    $script:StartupCheck = $null
    if (-not $script:StartupConfig) { return }

    $Id = (Get-Date).ToUniversalTime().ToString("o")
    $script:StartupCheck = @{ id = $Id; offset = 0; watch = [Diagnostics.Stopwatch]::StartNew(); next = Get-Date; headline = "" }
    ConvertTo-StartupPanel -Id $Id -Elapsed 0 -States @{} | ConvertTo-Json -Depth 6 | Set-Content -Path $StartupFile -Encoding UTF8
    Write-Log "Power-on panel: started"
}

# Agent restarted (self-update) while the panel is up: same panel, continued.
function Resume-StartupCheck {
    if (-not (Test-Path $StartupFile)) { return }
    $Saved = Get-Content $StartupFile -Raw | ConvertFrom-Json
    if (-not $Saved.id -or -not $script:StartupConfig) { Remove-Item $StartupFile -Force; return }
    $script:StartupCheck = @{ id = "$($Saved.id)"; offset = [int]$Saved.elapsed; watch = [Diagnostics.Stopwatch]::StartNew(); next = Get-Date; headline = "" }
}

# Called all along the power-on work and between two heartbeats: every 5 s
# while something is missing, else every 15 s.
function Step-StartupCheck {
    $Check = $script:StartupCheck
    if (-not $Check -or (Get-Date) -lt $Check.next) { return }

    try {
        # Seconds counted, not read from the clock, which Windows may set right
        # in the middle of a start.
        $Elapsed = $Check.offset + $Check.watch.Elapsed.TotalSeconds

        $Closed = $null
        if (Test-Path $StartupClosedFile) { try { $Closed = (Get-Content $StartupClosedFile -Raw | ConvertFrom-Json).id } catch { } }

        if ("$Closed" -eq $Check.id -or $Elapsed -gt $StartupMaxSeconds -or -not $script:StartupConfig) {
            Remove-Item $StartupFile -Force -ErrorAction SilentlyContinue
            $script:StartupCheck = $null
            Write-Log "Power-on panel: $(if ("$Closed" -eq $Check.id) { "closed" } else { "given up" }) after $([int]$Elapsed) s ($($Check.headline))"
            return
        }

        $States = @{}
        foreach ($Item in @($script:StartupConfig.items | Where-Object { $_ })) {
            try { $States[$Item.id] = Get-StartupState -Id $Item.id }
            catch {
                Write-Log "Power-on panel, $($Item.id): $($_.Exception.Message)"
                # Told nowhere else on site: a PC that cannot be checked must not
                # keep the panel waiting.
                if ($Item.id -eq "pc") { $States[$Item.id] = New-StartupState "skip" "" }
            }
        }

        $Panel = ConvertTo-StartupPanel -Id $Check.id -Elapsed $Elapsed -States $States
        $Panel | ConvertTo-Json -Depth 6 | Set-Content -Path $StartupFile -Encoding UTF8 -ErrorAction Stop

        $Summary = ($Panel.items | ForEach-Object { "$($_.id) $($_.state)" }) -join ", "
        if ($Summary -ne $Check.headline) {
            $Check.headline = $Summary
            Write-Log "Power-on panel: $Summary"
        }
        $Check.next = (Get-Date).AddSeconds($(if ($Panel.state -eq "ok") { 15 } else { 5 }))
    }
    catch {
        # File being read by the popup helper: next turn.
        $Check.next = (Get-Date).AddSeconds(2)
    }
}

# --------------------------------------------------
# COMPUTER NAME
# --------------------------------------------------

# Rename requested in the dashboard (booth-config "rename"). Windows applies a
# new computer name at the next restart, which the agent never forces (an
# event may be running). rename.json remembers the old name: once the PC runs
# under the new one, the heartbeat carries previousBoothId and the dashboard
# moves the booth's settings (type, Smart Flash...) to the new name.
$RenameFile = "$AgentDir\rename.json"
$RenameTo = $null
$PreviousBoothId = $null

# Name Windows will use after the next restart (= current name if none).
function Get-PendingComputerName {
    (Get-ItemProperty -Path "HKLM:\SYSTEM\CurrentControlSet\Control\ComputerName\ComputerName" -Name ComputerName -ErrorAction SilentlyContinue).ComputerName
}

function Update-ComputerName {
    $Target = "$($script:RenameTo)".Trim().ToUpperInvariant()
    $Pending = Get-PendingComputerName

    if (-not $Target) {
        # Cancelled in the dashboard before the restart: keep the current name.
        if ($Pending -and $Pending -ne $env:COMPUTERNAME -and (Test-Path $RenameFile)) {
            Rename-Computer -NewName $env:COMPUTERNAME -Force -ErrorAction Stop -WarningAction SilentlyContinue
            Remove-Item $RenameFile -Force -ErrorAction SilentlyContinue
            Write-Log "Computer rename cancelled: stays $env:COMPUTERNAME"
            Repair-AutoLogon
        }
        return
    }

    if ($Target -eq $env:COMPUTERNAME -or $Target -eq $Pending) { return }

    Rename-Computer -NewName $Target -Force -ErrorAction Stop -WarningAction SilentlyContinue
    [PSCustomObject]@{ from = $env:COMPUTERNAME; to = $Target; at = (Get-Date).ToUniversalTime().ToString("o") } |
        ConvertTo-Json | Set-Content -Path $RenameFile -Encoding UTF8
    Write-Log "Computer renamed $env:COMPUTERNAME -> $Target (applied at the next restart)"

    # The automatic sign-in must name the new computer from the next restart.
    Repair-AutoLogon
}

# Automatic sign-in of a local account stores the computer name with the user
# (Winlogon DefaultDomainName): after a rename it still names the old computer,
# the sign-in fails and Windows asks for the password. Keep it on the name the
# PC has (or will have after the restart, when a rename is pending). Not for
# domain-joined PCs. Run at start and after each rename request.
$WinlogonKey = "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon"

function Repair-AutoLogon {
    $Winlogon = Get-ItemProperty -Path $WinlogonKey -ErrorAction SilentlyContinue
    if (-not $Winlogon -or "$($Winlogon.AutoAdminLogon)" -ne "1") { return }
    if ((Get-CimInstance Win32_ComputerSystem -ErrorAction SilentlyContinue).PartOfDomain) { return }

    $Target = Get-PendingComputerName
    if (-not $Target) { $Target = $env:COMPUTERNAME }

    foreach ($Name in @("DefaultDomainName", "AltDefaultDomainName")) {
        $Current = "$($Winlogon.$Name)"
        if ($Current -and $Current -ne $Target) {
            Set-ItemProperty -Path $WinlogonKey -Name $Name -Value $Target
            Write-Log "Automatic sign-in: $Name $Current -> $Target"
        }
    }
}

# A booth must never stop on a password. The automatic sign-in's password is
# kept in an LSA secret, which goes stale as soon as the account's password
# changes (or a PIN is added): Windows then shows the sign-in screen again with
# AutoAdminLogon still at 1, and nothing says why (CINEBOOTH-26, 2026-11-09).
# Giving the booth account no password at all removes the secret that can go
# stale. A blank password is still refused over the network by Windows
# (LimitBlankPasswordUse, on by default): it only opens the console.
# Local accounts only, never on a domain-joined PC. Returns "done", or the
# reason it left the account alone: 1.45.0 abstained silently on CINEBOOTH-26
# and the dashboard could not say which check had stopped it.
# Renaming the booth account leaves DefaultUserName on the old name: Windows
# tries to sign in as an account that no longer exists and shows the sign-in
# screen, with AutoAdminLogon still at 1 (CINEBOOTH-26, 2026-11-10: converting
# its Microsoft account to a local one renamed djdam to admin in passing). The
# profile folder keeps its old name, so the account to take over is the one
# holding the booth settings. Only ever one candidate: on anything ambiguous
# the agent changes nothing and says so.
function Find-BoothAccount {
    $Accounts = @(Get-LocalAccounts | Where-Object { $_.source -eq "Local" -and $_.profile })
    $Booth = @($Accounts | Where-Object { $_.booth })
    if ($Booth.Count -eq 1) { return $Booth[0] }
    $Admins = @($Accounts | Where-Object { $_.admin })
    if ($Admins.Count -eq 1) { return $Admins[0] }
    return $null
}

function Clear-AutoLogonPassword {
    if ((Get-CimInstance Win32_ComputerSystem -ErrorAction SilentlyContinue).PartOfDomain) { return "PC joined to a domain" }

    $Winlogon = Get-ItemProperty -Path $WinlogonKey -ErrorAction SilentlyContinue
    if (-not $Winlogon) { return "no Winlogon key" }

    # DefaultUserName may be "COMPUTER\user" or ".\user".
    $User = "$($Winlogon.DefaultUserName)".Trim().Split("\")[-1]

    # Get-LocalUser is missing on some builds: Win32_UserAccount as a fallback.
    $Source = $null
    $Account = Get-LocalUser -Name $User -ErrorAction SilentlyContinue
    # Some Windows 10 builds leave PrincipalSource empty on local accounts.
    if ($Account) { $Source = "$($Account.PrincipalSource)"; if (-not $Source) { $Source = "Local" } }
    else {
        $Filter = "LocalAccount=True AND Name='$($User -replace "'", "''")'"
        if (Get-CimInstance Win32_UserAccount -Filter $Filter -ErrorAction SilentlyContinue) { $Source = "Local" }
    }
    if (-not $Source) {
        $Account = Find-BoothAccount
        if (-not $Account) {
            if ($User) { return "no local account named $User" }
            return "no automatic sign-in user set"
        }
        Set-ItemProperty -Path $WinlogonKey -Name "DefaultUserName" -Value "$($Account.name)"
        Set-ItemProperty -Path $WinlogonKey -Name "DefaultDomainName" -Value "$env:COMPUTERNAME"
        Write-Log "Automatic sign-in: user $(if ($User) { $User } else { '(none)' }) -> $($Account.name)"
        $User = "$($Account.name)"
        $Source = "Local"
    }
    if ($Source -ne "Local") { return "$User is a $Source account" }

    # Set-LocalUser first, ADSI where the module is missing.
    $Empty = New-Object System.Security.SecureString
    try { Set-LocalUser -Name $User -Password $Empty -PasswordNeverExpires $true -ErrorAction Stop }
    catch {
        $Adsi = [ADSI]"WinNT://$env:COMPUTERNAME/$User,user"
        $Adsi.SetPassword("")
        $Adsi.SetInfo()
    }

    # Winlogon reads DefaultPassword before the LSA secret, so an empty one
    # replaces the stale secret. Nothing is disclosed: the account has no
    # password. AutoLogonCount would make the sign-in one-shot.
    Set-ItemProperty -Path $WinlogonKey -Name "AutoAdminLogon" -Value "1"
    Set-ItemProperty -Path $WinlogonKey -Name "DefaultPassword" -Value ""
    Remove-ItemProperty -Path $WinlogonKey -Name "AutoLogonCount" -ErrorAction SilentlyContinue

    return "done"
}

# The machine's accounts, to decide what to do when the booth account cannot be
# left without a password (CINEBOOTH-26 signs in on a Microsoft account, and its
# sign-in screen shows two users): a local account already there can take over
# the automatic sign-in, with no conversion. Reported read only, nothing is
# changed here. `booth` marks the profile that holds the booth software's
# settings, which must not be lost.
function Get-LocalAccounts {
    $Profiles = @{}
    foreach ($P in Get-CimInstance Win32_UserProfile -Filter "Special=False" -ErrorAction SilentlyContinue) {
        $Profiles[$P.SID] = $P
    }

    # S-1-5-32-544 = Administrators, whatever the Windows language.
    $Admins = @()
    try { $Admins = @(Get-LocalGroupMember -SID "S-1-5-32-544" -ErrorAction Stop | ForEach-Object { "$($_.SID)" }) } catch { }

    $Accounts = @()
    foreach ($U in Get-CimInstance Win32_UserAccount -Filter "LocalAccount=True" -ErrorAction SilentlyContinue) {
        if ($U.Disabled) { continue }
        $Profile = $Profiles[$U.SID]
        $Path = $(if ($Profile) { "$($Profile.LocalPath)" } else { $null })
        $Source = $null
        try { $Source = "$((Get-LocalUser -SID $U.SID -ErrorAction Stop).PrincipalSource)" } catch { }

        $Accounts += [PSCustomObject]@{
            name    = "$($U.Name)"
            full    = $(if ($U.FullName) { "$($U.FullName)" } else { $null })
            source  = $(if ($Source) { $Source } else { "Local" })
            admin   = [bool]($Admins -contains "$($U.SID)")
            profile = $Path
            lastUse = $(if ($Profile -and $Profile.LastUseTime) { ([datetime]$Profile.LastUseTime).ToUniversalTime().ToString("o") } else { $null })
            # Holds the booth software's settings: never lose this profile.
            booth   = [bool]($Path -and (Test-Path (Join-Path $Path "AppData\Roaming\dslrBooth")))
        }
    }
    return @($Accounts)
}

# Reported in the status: why a booth may ask for a password at power-on.
function Get-AutoLogonStatus {
    $Winlogon = Get-ItemProperty -Path $WinlogonKey -ErrorAction SilentlyContinue
    if (-not $Winlogon) { return $null }
    $Target = Get-PendingComputerName
    if (-not $Target) { $Target = $env:COMPUTERNAME }
    [PSCustomObject]@{
        enabled     = "$($Winlogon.AutoAdminLogon)" -eq "1"
        user        = $(if ($Winlogon.DefaultUserName) { "$($Winlogon.DefaultUserName)" } else { $null })
        domain      = $(if ($Winlogon.DefaultDomainName) { "$($Winlogon.DefaultDomainName)" } else { $null })
        # Password in the registry (else maybe an LSA secret, not readable)
        registryPwd = [bool]($Winlogon.PSObject.Properties.Name -contains "DefaultPassword")
        domainOk    = -not $Winlogon.DefaultDomainName -or "$($Winlogon.DefaultDomainName)" -eq $Target
        # Booth account left without a password (see Clear-AutoLogonPassword):
        # $null on the mother station, which is not a kiosk type. When $false,
        # noPasswordWhy says which check stopped the agent.
        noPassword    = $script:AutoLogonNoPassword
        noPasswordWhy = $script:AutoLogonNoPasswordWhy
        # What actually happened at the last power-on (see Update-UnattendedLogon)
        unattended  = $script:UnattendedLogon
    }
}

# At start: running under the new name since this boot? Report the old one.
function Read-RenameFile {
    if (-not (Test-Path $RenameFile)) { return }
    try {
        $Rename = Get-Content -Path $RenameFile -Raw | ConvertFrom-Json
        if ($Rename.to -eq $env:COMPUTERNAME -and $Rename.from -ne $env:COMPUTERNAME) {
            $script:PreviousBoothId = "$($Rename.from)"
            Write-Log "Renamed from $($Rename.from): the dashboard moves its settings"
        }
    }
    catch { }
}

# --------------------------------------------------
# HARDWARE / BIOS
# --------------------------------------------------

# PC make and model, and whether the BIOS powers the PC on when the power
# comes back ("After power loss" / "AC power recovery"). Only Dell, HP and
# Lenovo expose their BIOS settings to Windows (WMI); on other makes the
# setting cannot be read and is reported as null. Read once per agent start.
$HardwareInfo = $null

# Screens Windows has connected (EDID: maker, model, serial) and how (HDMI,
# DisplayPort/USB-C, virtual...), plus the display adapters: tells a second
# real screen from the same screen seen twice (HDMI + USB-C cables) or from a
# virtual display driver installed by remote-control software. Re-read every
# 5 minutes (a screen can be plugged in or out at any time).
$DisplayInfo = $null
$NextDisplayCheck = Get-Date

function Get-DisplayInfo {
    if ($script:DisplayInfo -and (Get-Date) -lt $script:NextDisplayCheck) { return $script:DisplayInfo }
    $script:NextDisplayCheck = (Get-Date).AddMinutes(5)

    # WmiMonitorConnectionParams.VideoOutputTechnology (string keys: a uint32
    # read as Int64 would not match Int32 keys)
    $Technologies = @{ "0" = "VGA"; "4" = "DVI"; "5" = "HDMI"; "6" = "LVDS"; "10" = "DisplayPort"; "11" = "DisplayPort (embedded)"; "15" = "Miracast"; "16" = "Indirect (virtual)"; "2147483648" = "Internal" }

    $Connections = @{}
    foreach ($C in @(Get-CimInstance -Namespace root\wmi -ClassName WmiMonitorConnectionParams -ErrorAction SilentlyContinue)) {
        $Connections["$($C.InstanceName)"] = "$([int64]$C.VideoOutputTechnology)"
    }

    $Monitors = @()
    foreach ($M in @(Get-CimInstance -Namespace root\wmi -ClassName WmiMonitorID -ErrorAction SilentlyContinue)) {
        $Code = $Connections["$($M.InstanceName)"]
        $Connection = $Code
        if ($Code -and $Technologies.ContainsKey($Code)) { $Connection = $Technologies[$Code] }

        $Monitors += [PSCustomObject]@{
            maker      = (-join [char[]]@($M.ManufacturerName | Where-Object { $_ -ne 0 })).Trim()
            model      = (-join [char[]]@($M.UserFriendlyName | Where-Object { $_ -ne 0 })).Trim()
            serial     = (-join [char[]]@($M.SerialNumberID | Where-Object { $_ -ne 0 })).Trim()
            connection = $Connection
            active     = [bool]$M.Active
            instance   = "$($M.InstanceName)"
        }
    }

    $Adapters = @(Get-PnpDevice -Class Display -PresentOnly -ErrorAction SilentlyContinue | ForEach-Object {
        [PSCustomObject]@{ name = "$($_.FriendlyName)"; status = "$($_.Status)" }
    })

    # The resolution actually in use. LumaBooth compares the welcome screen design
    # to it and nags on every launch when they differ, so we have to know it from
    # here: nobody is going to read it off a booth in a van. Win32_VideoController
    # reports the active mode even with no interactive session.
    $Modes = @(Get-CimInstance Win32_VideoController -ErrorAction SilentlyContinue |
        Where-Object { $_.CurrentHorizontalResolution } | ForEach-Object {
            [PSCustomObject]@{
                name   = "$($_.Name)"
                width  = [int]$_.CurrentHorizontalResolution
                height = [int]$_.CurrentVerticalResolution
            }
        })

    $script:DisplayInfo = [PSCustomObject]@{ monitors = $Monitors; adapters = $Adapters; modes = $Modes }
    return $script:DisplayInfo
}

function Get-HardwareInfo {
    if ($script:HardwareInfo) { return $script:HardwareInfo }

    $System = Get-CimInstance Win32_ComputerSystem -ErrorAction SilentlyContinue
    $Bios = Get-CimInstance Win32_BIOS -ErrorAction SilentlyContinue
    $Board = Get-CimInstance Win32_BaseBoard -ErrorAction SilentlyContinue

    $Setting = $null
    $Source = $null

    # Lenovo: "AfterPowerLoss,Power On" (name varies with the model).
    try {
        $Item = Get-CimInstance -Namespace root\wmi -ClassName Lenovo_BiosSetting -ErrorAction Stop |
            Where-Object { $_.CurrentSetting -match 'power\s*loss|ac\s*power|power\s*recovery' } | Select-Object -First 1
        if ($Item) { $Setting = ($Item.CurrentSetting -split ',', 2)[1] -replace ';.*$', ''; $Source = "Lenovo: $(($Item.CurrentSetting -split ',')[0])" }
    }
    catch { }

    # HP: "After Power Loss" = Power On / Power Off / Previous State.
    if (-not $Source) {
        try {
            $Item = Get-CimInstance -Namespace root\HP\InstrumentedBIOS -ClassName HP_BIOSEnumeration -ErrorAction Stop |
                Where-Object { $_.Name -match 'power\s*loss|ac\s*power|power\s*recovery' } | Select-Object -First 1
            if ($Item) { $Setting = "$($Item.CurrentValue)"; $Source = "HP: $($Item.Name)" }
        }
        catch { }
    }

    # Dell (Dell Command | Configure or recent BIOS): "AC Power Recovery Mode".
    if (-not $Source) {
        try {
            $Item = Get-CimInstance -Namespace root\dcim\sysman\biosattributes -ClassName EnumerationAttribute -ErrorAction Stop |
                Where-Object { $_.AttributeName -match 'AcPwrRcvry|PowerRecovery|ACPower' } | Select-Object -First 1
            if ($Item) { $Setting = "$($Item.CurrentValue)"; $Source = "Dell: $($Item.AttributeName)" }
        }
        catch { }
    }

    $script:HardwareInfo = [PSCustomObject]@{
        manufacturer    = "$($System.Manufacturer)".Trim()
        model           = "$($System.Model)".Trim()
        board           = "$($Board.Manufacturer) $($Board.Product)".Trim()
        biosVersion     = "$($Bios.SMBIOSBIOSVersion)".Trim()
        # e.g. "Power On" / "Power Off" / "Last State"; null when not readable
        acPowerRecovery = $(if ($Setting) { "$Setting".Trim() } else { $null })
        source          = $Source
    }
    return $script:HardwareInfo
}

# --------------------------------------------------
# PC HEALTH
# --------------------------------------------------

# Disk (room left, wear, temperature), memory, processor, and what went wrong
# in the last 30 days: blue screens, sudden power losses, disk errors, crashes
# of the booth software. Read only, every 10 minutes (a few seconds of work);
# the first time 45 seconds after the agent starts, so as not to slow down a
# booth being switched on. No processor temperature: Windows only has the
# motherboard's ACPI zone, stuck at 20 degrees C on the mini PCs.
$PcHealth = $null
$NextHealthCheck = (Get-Date).AddSeconds(45)

# How many events, and the last one. null: could not be read (not "none").
function Get-EventSummary {
    param([hashtable]$Filter, [scriptblock]$Where = { $true })

    $Filter.StartTime = (Get-Date).AddDays(-30)
    try { $Events = @(Get-WinEvent -FilterHashtable $Filter -MaxEvents 500 -ErrorAction Stop | Where-Object $Where) }
    catch {
        if ("$($_.FullyQualifiedErrorId)" -notmatch '^NoMatchingEventsFound') { return $null }
        $Events = @()
    }
    $Last = $(if ($Events.Count) { $Events[0].TimeCreated.ToUniversalTime().ToString("o") } else { $null })
    return [PSCustomObject]@{ count = $Events.Count; last = $Last }
}

# LumaBooth asks for the "Best performance" power mode: the one of the Windows
# settings (an overlay on the balanced plan), or a high performance plan.
# null: a plan we do not know.
function Test-BestPerformance {
    $Power = Get-ItemProperty "HKLM:\SYSTEM\CurrentControlSet\Control\Power\User\PowerSchemes" -ErrorAction SilentlyContinue
    if ("$($Power.ActivePowerScheme)" -match "^(8c5e7fda|e9a42b02)-") { return $true }
    if ("$($Power.ActivePowerScheme)" -notmatch "^(381b4222|a1841308)-") { return $null }
    return "$($Power.ActivePowerScheme)" -match "^381b4222-" -and "$($Power.ActiveOverlayAcPowerScheme)" -eq "ded574b5-45a0-4f42-8737-46345c09c238"
}

# Booths only (Set-KioskSettings). The overlay first, as the Windows settings
# do; the high performance plan on a PC that has no such mode.
function Set-BestPerformance {
    if ((Test-BestPerformance) -eq $true) { return "already" }

    & powercfg.exe /setactive 381b4222-f694-41f0-9685-ff5bb260df2e 2>$null | Out-Null
    & powercfg.exe /overlaysetactive ded574b5-45a0-4f42-8737-46345c09c238 2>$null | Out-Null
    if ((Test-BestPerformance) -eq $true) { return "mode" }

    $Plan = "8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c"
    & powercfg.exe /setactive $Plan 2>$null | Out-Null
    if ($LASTEXITCODE -ne 0) {
        # Hidden on PCs with modern standby: put back, under its own id.
        & powercfg.exe /duplicatescheme $Plan $Plan 2>$null | Out-Null
        & powercfg.exe /setactive $Plan 2>$null | Out-Null
    }
    if ((Test-BestPerformance) -eq $true) { return "plan" }
    throw "Windows kept its own power mode"
}

function Get-PcHealth {
    if ((Get-Date) -lt $script:NextHealthCheck) { return $script:PcHealth }
    $script:NextHealthCheck = (Get-Date).AddMinutes(10)

    $Volume = Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='$env:SystemDrive'" -ErrorAction SilentlyContinue
    $Os = Get-CimInstance Win32_OperatingSystem -ErrorAction SilentlyContinue
    $Processor = Get-CimInstance Win32_Processor -ErrorAction SilentlyContinue | Select-Object -First 1

    $Disks = @()
    try {
        foreach ($Disk in @(Get-PhysicalDisk -ErrorAction Stop | Where-Object { $_.BusType -ne "USB" })) {
            $Counter = $Disk | Get-StorageReliabilityCounter -ErrorAction SilentlyContinue
            $Disks += [PSCustomObject]@{
                name         = "$($Disk.FriendlyName)".Trim()
                health       = "$($Disk.HealthStatus)"
                # 0 = not given by the disk
                temperature  = $(if ($Counter.Temperature) { [int]$Counter.Temperature } else { $null })
                # Share of its life already used, in percent
                wear         = $(if ($null -ne $Counter.Wear) { [int]$Counter.Wear } else { $null })
                powerOnHours = $(if ($Counter.PowerOnHours) { [int64]$Counter.PowerOnHours } else { $null })
            }
        }
    }
    catch { Write-Log "Disk health error: $($_.Exception.Message)" }

    $script:PcHealth = [PSCustomObject]@{
        checkedAt     = (Get-Date).ToUniversalTime().ToString("o")
        bootedAt      = $(if ($Os) { $Os.LastBootUpTime.ToUniversalTime().ToString("o") } else { $null })
        processor     = "$($Processor.Name)".Trim()
        processorCores = $Processor.NumberOfCores
        processorLoad = $Processor.LoadPercentage
        bestPerformance = Test-BestPerformance
        memoryGB      = $(if ($Os) { [math]::Round($Os.TotalVisibleMemorySize / 1MB, 1) } else { $null })
        memoryUsed    = $(if ($Os.TotalVisibleMemorySize) { [int](100 * (1 - $Os.FreePhysicalMemory / $Os.TotalVisibleMemorySize)) } else { $null })
        diskGB        = $(if ($Volume.Size) { [int]($Volume.Size / 1GB) } else { $null })
        diskFreeGB    = $(if ($Volume.Size) { [math]::Round($Volume.FreeSpace / 1GB, 1) } else { $null })
        disks         = $Disks
        # Kernel-Power 41: Windows did not shut down properly. With a stop code
        # it is a blue screen, without one the power was cut or the PC froze.
        blueScreens   = Get-EventSummary @{ LogName = "System"; ProviderName = "Microsoft-Windows-Kernel-Power"; Id = 41 } { $_.Properties[0].Value -ne 0 }
        powerLosses   = Get-EventSummary @{ LogName = "System"; ProviderName = "Microsoft-Windows-Kernel-Power"; Id = 41 } { $_.Properties[0].Value -eq 0 }
        diskErrors    = Get-EventSummary @{ LogName = "System"; ProviderName = "disk", "Microsoft-Windows-Ntfs"; Id = 7, 55 }
        # 1000: crashed, 1002: stopped responding
        appCrashes    = Get-EventSummary @{ LogName = "Application"; ProviderName = "Application Error", "Application Hang"; Id = 1000, 1002 } { "$($_.Properties[0].Value)" -match '^(LumaBooth|dslrBooth)' }
    }
    return $script:PcHealth
}

# --------------------------------------------------
# BOOTH SOFTWARE
# --------------------------------------------------

# dslrBooth / LumaBooth: installed version, how it starts with Windows (Run
# keys, Startup folders, scheduled tasks; "maximized" for a shortcut set to
# open maximized) and its window right now. This agent runs in session 0 and
# cannot see windows: the popup helper, in the user's session, writes the
# window state to $BoothWindowFile every 15 s. Versions and startup entries
# are read at most hourly (cheap enough, but no need every 30 s).
$BoothApps = @("dslrBooth", "LumaBooth")
$BoothWindowFile = "$env:PUBLIC\PhotoboothAgent\booth-window.json"
$SoftwareCache = $null
$SoftwareCacheTime = [datetime]::MinValue

# Explorer's "Startup apps" switch: first byte odd = disabled.
function Test-StartupApproved {
    param([string]$Key, [string]$Name)

    $Value = (Get-ItemProperty -Path $Key -Name $Name -ErrorAction SilentlyContinue).$Name
    if (-not $Value) { return $true }
    return -not ($Value[0] -band 1)
}

function Get-AutostartEntries {
    $Entries = @()
    $Shell = New-Object -ComObject WScript.Shell
    $Approved = "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved"

    # Real users' profiles and, when loaded (logged on), their registry hive.
    $Profiles = @(Get-CimInstance Win32_UserProfile -Filter "Special=False" -ErrorAction SilentlyContinue | ForEach-Object {
        $Hive = "Registry::HKEY_USERS\$($_.SID)"
        [PSCustomObject]@{ user = (Split-Path $_.LocalPath -Leaf); path = $_.LocalPath; hive = $(if (Test-Path $Hive) { $Hive } else { $null }) }
    })

    $RunKeys = @(
        @{ key = "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Run"; approved = "HKLM:\$Approved\Run"; scope = "all" },
        @{ key = "HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Run"; approved = "HKLM:\$Approved\Run32"; scope = "all" }
    )
    foreach ($P in $Profiles | Where-Object { $_.hive }) {
        $RunKeys += @{ key = "$($P.hive)\Software\Microsoft\Windows\CurrentVersion\Run"; approved = "$($P.hive)\$Approved\Run"; scope = $P.user }
    }

    foreach ($Run in $RunKeys) {
        $Values = Get-ItemProperty -Path $Run.key -ErrorAction SilentlyContinue
        if (-not $Values) { continue }
        foreach ($V in $Values.PSObject.Properties | Where-Object { $_.Name -notlike 'PS*' }) {
            $Entries += [PSCustomObject]@{
                source = "run"; scope = $Run.scope; name = $V.Name; command = "$($V.Value)"
                maximized = $false; enabled = (Test-StartupApproved -Key $Run.approved -Name $V.Name)
            }
        }
    }

    $Folders = @(@{ path = "$env:ProgramData\Microsoft\Windows\Start Menu\Programs\StartUp"; approved = "HKLM:\$Approved\StartupFolder"; scope = "all" })
    foreach ($P in $Profiles) {
        $Folders += @{ path = "$($P.path)\AppData\Roaming\Microsoft\Windows\Start Menu\Programs\Startup"; approved = $(if ($P.hive) { "$($P.hive)\$Approved\StartupFolder" }); scope = $P.user }
    }

    foreach ($Folder in $Folders) {
        foreach ($File in Get-ChildItem -Path $Folder.path -File -ErrorAction SilentlyContinue | Where-Object { $_.Name -ne 'desktop.ini' }) {
            $Command = $File.FullName
            $Maximized = $false

            if ($File.Extension -eq '.lnk') {
                try {
                    $Link = $Shell.CreateShortcut($File.FullName)
                    $Command = "$($Link.TargetPath) $($Link.Arguments)".Trim()
                    $Maximized = $Link.WindowStyle -eq 3
                }
                catch { }
            }
            elseif ($File.Extension -in @('.bat', '.cmd') -and $File.Length -lt 65536) {
                $Command = "$($File.FullName) : $((Get-Content $File.FullName -Raw -ErrorAction SilentlyContinue) -replace '\s+', ' ')"
            }

            $Entries += [PSCustomObject]@{
                source = "startup"; scope = $Folder.scope; name = $File.Name; command = $Command
                maximized = $Maximized; enabled = $(if ($Folder.approved) { Test-StartupApproved -Key $Folder.approved -Name $File.Name } else { $true })
            }
        }
    }

    foreach ($Task in Get-ScheduledTask -ErrorAction SilentlyContinue) {
        $Command = ($Task.Actions | ForEach-Object { "$($_.Execute) $($_.Arguments)".Trim() }) -join " ; "
        if ($Command -notmatch ($BoothApps -join '|')) { continue }
        $Entries += [PSCustomObject]@{
            source = "task"; scope = $null; name = "$($Task.TaskPath)$($Task.TaskName)"; command = $Command
            maximized = $false; enabled = ($Task.State -ne 'Disabled')
        }
    }

    return $Entries
}

function Get-BoothSoftware {
    if (-not $script:SoftwareCache -or ((Get-Date) - $script:SoftwareCacheTime).TotalMinutes -ge 60) {
        $Uninstall = @(Get-ItemProperty -Path @(
            "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*",
            "HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*",
            "Registry::HKEY_USERS\*\Software\Microsoft\Windows\CurrentVersion\Uninstall\*"
        ) -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName })

        $Autostart = @()
        try { $Autostart = @(Get-AutostartEntries) } catch { Write-Log "Autostart check error: $($_.Exception.Message)" }

        $script:SoftwareCache = @{ uninstall = $Uninstall; autostart = $Autostart }
        $script:SoftwareCacheTime = Get-Date
    }

    $Windows = $null
    try {
        $W = Get-Content $BoothWindowFile -Raw -ErrorAction Stop | ConvertFrom-Json
        if (((Get-Date).ToUniversalTime() - ([datetime]$W.at).ToUniversalTime()).TotalSeconds -lt 120) { $Windows = @($W.windows) }
    }
    catch { }

    $Result = @()
    foreach ($App in $BoothApps) {
        $Entry = $script:SoftwareCache.uninstall | Where-Object { $_.DisplayName -match "^$App" } | Select-Object -First 1
        $Proc = Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -match "^$App" } | Select-Object -First 1
        if (-not $Entry -and -not $Proc) { continue }

        $Version = if ($Entry) { "$($Entry.DisplayVersion)" } elseif ($Proc.Path) { (Get-Item $Proc.Path).VersionInfo.FileVersion }
        $Window = $Windows | Where-Object { $_.app -eq $App } | Select-Object -First 1

        $Result += [PSCustomObject]@{
            app         = $App
            version     = $Version
            running     = [bool]$Proc
            startedAt   = $(if ($Proc) { try { $Proc.StartTime.ToUniversalTime().ToString("o") } catch { $null } } else { $null })
            autostart   = @($script:SoftwareCache.autostart | Where-Object { "$($_.name) $($_.command)" -match $App })
            # fullscreen / maximized / normal / minimized; null when the popup helper cannot tell
            window      = $(if ($Window) { $Window.state } else { $null })
        }
    }

    return ,$Result
}

# --------------------------------------------------
# PROGRAMS TO INSTALL
# --------------------------------------------------

# Programs booth-config asks for (kiosk booths only, e.g. Notepad++): when no
# uninstall entry matches "detect", the official installer is downloaded,
# checked against its SHA-256 and run silently. Once per power-on.
$InstallPrograms = @()
$InstallStatus = $null

function Install-Programs {
    $Installed = @(Get-ItemProperty -Path @(
            "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*",
            "HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*"
        ) -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName } | ForEach-Object { "$($_.DisplayName)" })

    $Results = @()
    foreach ($Program in @($script:InstallPrograms | Where-Object { $_ -and $_.id })) {
        $Result = [ordered]@{ name = $Program.name; installed = $false; error = $null }

        try {
            if ($Installed | Where-Object { $_ -match $Program.detect }) {
                $Result.installed = $true
                $Results += [PSCustomObject]$Result
                continue
            }

            $Dir = "$AgentDir\software"
            New-Item -ItemType Directory -Path $Dir -Force | Out-Null
            $Setup = Join-Path $Dir "$($Program.id).exe"

            Write-Log "$($Program.name) missing: downloading"
            Invoke-WebRequest -Uri $Program.url -OutFile $Setup -TimeoutSec 600 -UseBasicParsing -ErrorAction Stop

            $Hash = (Get-FileHash -Path $Setup -Algorithm SHA256).Hash
            if ($Hash -ne $Program.sha256) {
                Remove-Item $Setup -Force -ErrorAction SilentlyContinue
                throw "installer fingerprint mismatch ($Hash), refused"
            }

            # WaitForExit, not Start-Process -Wait (which also waits for any
            # program the installer leaves running).
            $Process = Start-Process -FilePath $Setup -ArgumentList $Program.args -PassThru -WindowStyle Hidden
            if (-not $Process.WaitForExit(300000)) { throw "installer still running after 5 min" }
            Remove-Item $Setup -Force -ErrorAction SilentlyContinue

            $Now = @(Get-ItemProperty -Path @(
                    "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*",
                    "HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*"
                ) -ErrorAction SilentlyContinue | Where-Object { "$($_.DisplayName)" -match $Program.detect })
            if (-not $Now) { throw "installer exited with code $($Process.ExitCode) but $($Program.name) is not installed" }

            $Result.installed = $true
            Write-Log "$($Program.name) installed"
        }
        catch {
            $Result.error = $_.Exception.Message
            Write-Log "$($Program.name) install error: $($_.Exception.Message)"
        }

        $Results += [PSCustomObject]$Result
    }

    $script:InstallStatus = $Results
}

# --------------------------------------------------
# APPS REMOVAL
# --------------------------------------------------

# Windows apps and programs booth-config lists for removal (kiosk booths only:
# Xbox, Office hub, Teams, OneDrive, Copilot, news...). Run at every power-on,
# since a Windows update may bring some back; nothing to do the next times.
# Apps are removed for every user and from the provisioned packages. Per-user
# programs (OneDrive) are disabled rather than uninstalled: their uninstaller
# would have to run in the user's session and may ask for admin rights on the
# booth screen.
$RemoveApps = @()
$RemovePrograms = @()
$CleanupStatus = $null

# Splits an uninstall command line into the program and its arguments.
function Split-CommandLine {
    param([string]$Command)

    $Command = $Command.Trim()
    if ($Command -match '^"([^"]+)"\s*(.*)$') { return @($Matches[1], $Matches[2]) }
    if ($Command -match '^(.+?\.exe)\s*(.*)$') { return @($Matches[1], $Matches[2]) }
    return @($Command, "")
}

function Get-UninstallEntries {
    param($Program)

    @(Get-ItemProperty -Path @(
            "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*",
            "HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*",
            "Registry::HKEY_USERS\*\Software\Microsoft\Windows\CurrentVersion\Uninstall\*"
        ) -ErrorAction SilentlyContinue |
        Where-Object { "$($_.DisplayName)" -match $Program.detect -and "$($_.Publisher)" -match "$($Program.publisher)" })
}

# Runs a command in the session of the logged-on user. Per-user programs
# (OneDrive) install and uninstall inside a profile: their uninstaller only
# ever uninstalls for the account that runs it, so running it as SYSTEM would
# clean nothing. The obstacle is the profile, not the rights. Same trick as the
# popup helper: a task owned by the Users group, started on demand, removed
# once it has run. No elevation involved, a per-user install needs none.
function Invoke-InUserSession {
    param([string]$Exe, [string]$ArgList, [string]$TaskName, [int]$TimeoutSeconds = 300)

    if (-not (Get-Process -Name explorer -ErrorAction SilentlyContinue)) { throw "nobody is logged on" }

    $Action = if ($ArgList) { New-ScheduledTaskAction -Execute $Exe -Argument $ArgList }
        else { New-ScheduledTaskAction -Execute $Exe }
    $Principal = New-ScheduledTaskPrincipal -GroupId "S-1-5-32-545" -RunLevel Limited
    $Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew

    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    try {
        Register-ScheduledTask -TaskName $TaskName -Action $Action -Principal $Principal -Settings $Settings -ErrorAction Stop | Out-Null
        Start-ScheduledTask -TaskName $TaskName -ErrorAction Stop

        $Deadline = (Get-Date).AddSeconds($TimeoutSeconds)
        do {
            Start-Sleep -Seconds 5
            $State = "$((Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue).State)"
        } while ($State -eq "Running" -and (Get-Date) -lt $Deadline)

        if ($State -eq "Running") { throw "uninstaller still running after $TimeoutSeconds s" }

        # Exit code of what ran, for the error shown when it did not work.
        return "$((Get-ScheduledTaskInfo -TaskName $TaskName -ErrorAction SilentlyContinue).LastTaskResult)"
    }
    finally {
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    }
}

function Remove-Bloatware {
    $Removed = @()
    $Errors = @()
    $Names = @($script:RemoveApps | Where-Object { $_ })

    if ($Names.Count -gt 0) {
        foreach ($Package in @(Get-AppxPackage -AllUsers -ErrorAction Stop | Where-Object { $_.Name -in $Names })) {
            try {
                Remove-AppxPackage -Package $Package.PackageFullName -AllUsers -ErrorAction Stop
                $Removed += $Package.Name
            }
            catch { $Errors += "$($Package.Name): $($_.Exception.Message)" }
        }

        foreach ($Package in @(Get-AppxProvisionedPackage -Online -ErrorAction Stop | Where-Object { $_.DisplayName -in $Names })) {
            try {
                Remove-AppxProvisionedPackage -Online -PackageName $Package.PackageName -ErrorAction Stop | Out-Null
                $Removed += $Package.DisplayName
            }
            catch { $Errors += "$($Package.DisplayName) (provisioned): $($_.Exception.Message)" }
        }
    }

    foreach ($Program in @($script:RemovePrograms | Where-Object { $_ -and $_.detect })) {
        foreach ($Entry in Get-UninstallEntries -Program $Program) {
            try {
                $Command = if ($Entry.QuietUninstallString) { "$($Entry.QuietUninstallString)" } else { "$($Entry.UninstallString) $($Program.extraArgs)" }
                if (-not $Command.Trim()) { throw "no uninstall command" }

                # Per-user programs (OneDrive): their uninstaller must run in the
                # user's session and may ask for admin rights on screen. Disable
                # them instead: machine policy, no autostart, process stopped.
                if ($Entry.PSPath -match 'HKEY_USERS\\([^\\]+)\\') {
                    $RunKey = "Registry::HKEY_USERS\$($Matches[1])\Software\Microsoft\Windows\CurrentVersion\Run"
                    $Changed = $false

                    if ($Program.policy -and (Get-ItemProperty -Path $Program.policy.path -Name $Program.policy.name -ErrorAction SilentlyContinue)."$($Program.policy.name)" -ne $Program.policy.value) {
                        Set-RegistryValue -Path $Program.policy.path -Name $Program.policy.name -Value $Program.policy.value
                        $Changed = $true
                    }
                    if ($Program.runValue -and (Get-ItemProperty -Path $RunKey -Name $Program.runValue -ErrorAction SilentlyContinue)) {
                        Remove-ItemProperty -Path $RunKey -Name $Program.runValue -ErrorAction Stop
                        $Changed = $true
                    }
                    if ($Program.process -and (Get-Process -Name $Program.process -ErrorAction SilentlyContinue)) {
                        Stop-Process -Name $Program.process -Force -ErrorAction SilentlyContinue
                        $Changed = $true
                    }

                    # Disabling is the safety net; `uninstallPerUser` asks for
                    # the real thing. A prompt on the booth screen is accepted
                    # (asked 18/11/2026), a half-removed program is not.
                    if ($Program.uninstallPerUser) {
                        $Exe, $ArgList = Split-CommandLine $Command
                        $ExitCode = Invoke-InUserSession -Exe $Exe -ArgList $ArgList -TaskName "Photobooth Agent Uninstall"

                        # The uninstaller may return at once and go on in the
                        # background (agent 1.52.0 checked right away and
                        # reported OneDrive "still installed"): give it 2 min,
                        # as the machine-wide uninstallers below.
                        $Deadline = (Get-Date).AddMinutes(2)
                        while ((Get-UninstallEntries -Program $Program | Where-Object { $_.PSPath -eq $Entry.PSPath }) -and (Get-Date) -lt $Deadline) {
                            Start-Sleep -Seconds 5
                        }
                        if (Get-UninstallEntries -Program $Program | Where-Object { $_.PSPath -eq $Entry.PSPath }) {
                            throw "still installed 2 min after its uninstaller ran in the user session (exit code $($ExitCode), $Exe $ArgList)"
                        }
                        $Removed += $Program.name
                        continue
                    }

                    if ($Changed) { $Removed += "$($Program.name) (disabled)" }
                    continue
                }

                $Exe, $ArgList = Split-CommandLine $Command
                $Process = if ($ArgList) { Start-Process -FilePath $Exe -ArgumentList $ArgList -PassThru -WindowStyle Hidden }
                    else { Start-Process -FilePath $Exe -PassThru -WindowStyle Hidden }
                # `waitMinutes` (booth-config) for the long ones: removing
                # Office takes well over the usual 5 + 2 minutes.
                $WaitMinutes = if ($Program.waitMinutes) { [int]$Program.waitMinutes } else { 2 }
                if (-not $Process.WaitForExit([Math]::Max(5, $WaitMinutes) * 60000)) { throw "uninstaller still running after $([Math]::Max(5, $WaitMinutes)) min" }

                # Some uninstallers (NSIS: TeamViewer) hand over to a copy of
                # themselves and return at once: give them 2 min to finish.
                $Deadline = (Get-Date).AddMinutes($WaitMinutes)
                while ((Get-UninstallEntries -Program $Program | Where-Object { $_.PSPath -eq $Entry.PSPath }) -and (Get-Date) -lt $Deadline) {
                    Start-Sleep -Seconds 5
                }
                if (Get-UninstallEntries -Program $Program | Where-Object { $_.PSPath -eq $Entry.PSPath }) { throw "still installed after its uninstaller ran" }
                $Removed += $Program.name
            }
            catch { $Errors += "$($Program.name): $($_.Exception.Message)" }
        }
    }

    $Removed = @($Removed | Sort-Object -Unique)
    $script:CleanupStatus = [PSCustomObject]@{
        at      = (Get-Date).ToUniversalTime().ToString("o")
        removed = $Removed
        errors  = $Errors
    }
    Write-Log "Apps removal: $($Removed.Count) removed$(if ($Removed) { " ($($Removed -join ', '))" })$(if ($Errors) { "; errors: $($Errors -join ' | ')" })"
}

# --------------------------------------------------
# INVENTORY
# --------------------------------------------------

# Installed programs (uninstall entries) and Windows apps (Appx, installed and
# provisioned for new users), sent once per power-on to /api/inventory: too
# big for the 30 s heartbeat. Used to decide what to remove from the booths.
function Get-Inventory {
    $Programs = @(Get-ItemProperty -Path @(
            "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*",
            "HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*",
            "Registry::HKEY_USERS\*\Software\Microsoft\Windows\CurrentVersion\Uninstall\*"
        ) -ErrorAction SilentlyContinue |
        Where-Object { $_.DisplayName -and -not $_.SystemComponent -and -not $_.ParentKeyName } |
        ForEach-Object {
            [PSCustomObject]@{
                name      = "$($_.DisplayName)"
                version   = "$($_.DisplayVersion)"
                publisher = "$($_.Publisher)"
                scope     = $(if ($_.PSPath -match 'HKEY_USERS') { "user" } else { "machine" })
            }
        } | Sort-Object name, version -Unique)

    $Apps = @()
    $Provisioned = @()
    $Errors = @()

    try { $Apps = @(Get-AppxPackage -AllUsers -ErrorAction Stop |
        Where-Object { -not $_.IsFramework -and -not $_.IsResourcePackage } |
        ForEach-Object {
            [PSCustomObject]@{
                name         = $_.Name
                version      = "$($_.Version)"
                signature    = "$($_.SignatureKind)"
                nonRemovable = [bool]$_.NonRemovable
            }
        } | Sort-Object name -Unique) }
    catch { $Errors += "apps: $($_.Exception.Message)" }

    try { $Provisioned = @(Get-AppxProvisionedPackage -Online -ErrorAction Stop | ForEach-Object { $_.DisplayName } | Sort-Object -Unique) }
    catch { $Errors += "provisioned: $($_.Exception.Message)" }

    return [PSCustomObject]@{
        boothId     = $BoothId
        at          = (Get-Date).ToUniversalTime().ToString("o")
        windows     = "$((Get-CimInstance Win32_OperatingSystem -ErrorAction SilentlyContinue).Caption) $([Environment]::OSVersion.Version)"
        programs    = $Programs
        apps        = $Apps
        provisioned = $Provisioned
        errors      = $Errors
    }
}

function Send-Inventory {
    $Config = Get-AgentConfig
    if (-not $Config) { return }

    $Json = Get-Inventory | ConvertTo-Json -Depth 4 -Compress

    Invoke-RestMethod `
        -Uri "$($Config.apiUrl.TrimEnd('/'))/api/inventory" `
        -Method Post `
        -Headers @{ Authorization = "Bearer $($Config.agentToken)" } `
        -ContentType "application/json; charset=utf-8" `
        -Body ([Text.Encoding]::UTF8.GetBytes($Json)) `
        -TimeoutSec 60 `
        -UseBasicParsing `
        -ErrorAction Stop | Out-Null

    Write-Log "Inventory sent ($([int]($Json.Length / 1024)) KB)"
}

# --------------------------------------------------
# CHROME UPDATE
# --------------------------------------------------

# Chrome Remote Desktop stopped working on CINEBOOTH-26 until Chrome was
# updated by hand (2026-11-09). A booth is off most of the time, so Google's
# own scheduled update rarely gets its turn, and Chrome drifts versions behind
# until its remote desktop host no longer talks to Google's servers. At each
# power-on the agent asks Google's updater for the update and lets it do the
# work: nothing is downloaded here, no restart. Asked for, like Chrome's own
# "About" page does, and not just woken: on its own the updater checks at most
# every 4.5 hours and waits for its turn in Google's gradual rollouts (on
# 2026-12-10 it kept 158 while the same PC, asked, was offered 159).
# Kiosk booths only (the mother station keeps its own pace).
$ChromeUpdate = $null
$GoogleUpdatePolicy = "HKLM:\SOFTWARE\Policies\Google\Update"
# Chrome's own app id for the per-app update policy.
$ChromeUpdatePolicy = "Update{8A69D345-D564-463C-AFF1-A69D9E530F96}"

$ChromeAppId = "{8A69D345-D564-463C-AFF1-A69D9E530F96}"
# The update under way: the updater's COM object, and when it was asked.
$ChromeJob = $null
# Chrome being installed again, because Google's updater is gone.
$ChromeRepair = $null
$ChromeMsiUrl = "https://dl.google.com/dl/chrome/install/googlechromestandaloneenterprise64.msi"

# The version installed. chrome.exe itself can be older: updated while open,
# Chrome only swaps it the next time it is opened.
function Get-ChromeVersion {
    $Installed = (Get-ItemProperty -Path "HKLM:\SOFTWARE\WOW6432Node\Google\Update\Clients\$ChromeAppId" -Name "pv" -ErrorAction SilentlyContinue).pv
    if ($Installed) { return "$Installed" }
    foreach ($Key in @("HKLM:\SOFTWARE\WOW6432Node\Google\Chrome\BLBeacon", "HKLM:\SOFTWARE\Google\Chrome\BLBeacon")) {
        $Version = (Get-ItemProperty -Path $Key -Name "version" -ErrorAction SilentlyContinue).version
        if ($Version) { return "$Version" }
    }
    foreach ($Exe in @("${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe", "$env:ProgramFiles\Google\Chrome\Application\chrome.exe")) {
        if (Test-Path $Exe) { return "$((Get-Item $Exe).VersionInfo.ProductVersion)" }
    }
    return $null
}

# The updater Google ships: GoogleUpdater (since 2023) first, then the
# historical GoogleUpdate.exe, whose path is in the registry.
# "--wake --system" is what Google's own scheduled task runs. Without --system
# (before 1.63.0) the updater looked for itself in the account's profile, found
# nothing, updated nothing and still exited 0.
function Get-ChromeUpdater {
    $Roots = @("${env:ProgramFiles(x86)}\Google\GoogleUpdater", "$env:ProgramFiles\Google\GoogleUpdater")
    $New = Get-ChildItem -Path $Roots -Filter "updater.exe" -Recurse -File -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if ($New) { return [PSCustomObject]@{ name = "GoogleUpdater"; path = $New.FullName; args = @("--wake", "--system") } }

    foreach ($Key in @("HKLM:\SOFTWARE\WOW6432Node\Google\Update", "HKLM:\SOFTWARE\Google\Update")) {
        $Path = (Get-ItemProperty -Path $Key -Name "path" -ErrorAction SilentlyContinue).path
        if ($Path -and (Test-Path $Path)) { return [PSCustomObject]@{ name = "GoogleUpdate"; path = $Path; args = @("/ua", "/installsource", "scheduler") } }
    }
    return $null
}

# The update goes on long after Update-Chrome returned: the version is read
# again for each heartbeat (before 1.63.0 the dashboard showed the one from
# power-on until the next power-on).
function Get-ChromeStatus {
    if ($ChromeUpdate) {
        $Now = Get-ChromeVersion
        if ($Now -and $Now -ne $ChromeUpdate.version) {
            Write-Log "Chrome updated: $($ChromeUpdate.version) -> $Now"
            if (-not $ChromeUpdate.previous) { $ChromeUpdate.previous = $ChromeUpdate.version }
            $ChromeUpdate.version = $Now
        }
    }
    return $ChromeUpdate
}

function Update-Chrome {
    $Before = Get-ChromeVersion
    # Chrome not installed on this booth: nothing to keep up to date.
    if (-not $Before -or $ChromeRepair) { return }

    # A policy set to 0 blocks every update: forcing them means lifting it.
    $PolicyFixed = @()
    foreach ($Name in @("UpdateDefault", $ChromeUpdatePolicy)) {
        $Value = (Get-ItemProperty -Path $GoogleUpdatePolicy -Name $Name -ErrorAction SilentlyContinue).$Name
        if ($null -ne $Value -and [int]$Value -eq 0) {
            Set-ItemProperty -Path $GoogleUpdatePolicy -Name $Name -Value 1
            $PolicyFixed += $Name
            Write-Log "Chrome updates were disabled by policy ($Name): re-enabled"
        }
    }

    $script:ChromeUpdate = [PSCustomObject]@{
        at          = (Get-Date).ToUniversalTime().ToString("o")
        version     = $Before
        previous    = $null
        latest      = $null
        state       = "checking"
        updater     = "Google"
        policyFixed = $PolicyFixed
        error       = $null
    }

    try {
        $Bundle = (New-Object -ComObject "GoogleUpdate.Update3WebMachine" -ErrorAction Stop).createAppBundleWeb()
        $Bundle.initialize()
        $Bundle.createInstalledApp($ChromeAppId)
        $Bundle.checkForUpdate()
        $script:ChromeJob = [PSCustomObject]@{ bundle = $Bundle; since = Get-Date; installing = $false }
        return
    }
    catch {
        Write-Log "Chrome update: Google's updater cannot be asked ($($_.Exception.Message)), woken instead"
        # Said on the dashboard: SIGNATURE-4 stayed on 155 without a word.
        $script:ChromeUpdate.error = "Google's updater cannot be asked: $($_.Exception.Message)"

        # Service (80070424) or component (80040154) gone: Chrome will never be
        # updated again on this booth, unless it is installed again over itself.
        if ($_.Exception.Message -match "80070424|80040154") {
            try { Start-ChromeRepair; return }
            catch {
                $script:ChromeRepair = $null
                $script:ChromeUpdate.error = "Chrome cannot be installed again: $($_.Exception.Message)"
                Write-Log $script:ChromeUpdate.error
            }
        }
    }

    # Second best: the updater woken, free to find nothing to do yet.
    $script:ChromeUpdate.state = "woken"
    $Updater = Get-ChromeUpdater
    if ($Updater) {
        $script:ChromeUpdate.updater = $Updater.name
        try { Start-Process -FilePath $Updater.path -ArgumentList $Updater.args -WindowStyle Hidden -ErrorAction Stop }
        catch { $script:ChromeUpdate.error = "$($_.Exception.Message)" }
    }
    else { $script:ChromeUpdate.error = "no Google updater found" }
}

# Chrome installed again over itself by Google's own installer, which brings
# the updater back (SIGNATURE-4, 2026-12-10). It may be in the middle of an
# event: downloaded in low priority (only the bandwidth nobody uses), installed
# without a window, Chrome neither opened nor closed, Windows not restarted.
function Start-ChromeRepair {
    $File = "$AgentDir\media\chrome.msi"
    New-Item -ItemType Directory -Path (Split-Path $File) -Force | Out-Null
    Get-BitsTransfer -Name "PhotoboothChrome" -ErrorAction SilentlyContinue | Remove-BitsTransfer -ErrorAction SilentlyContinue
    Remove-Item $File -Force -ErrorAction SilentlyContinue

    $Job = Start-BitsTransfer -Source $ChromeMsiUrl -Destination $File -DisplayName "PhotoboothChrome" -Priority Low -Asynchronous -ErrorAction Stop
    $script:ChromeRepair = [PSCustomObject]@{ file = $File; job = $Job.JobId; since = Get-Date; process = $null; shortcut = $false }
    $script:ChromeUpdate.state = "repairing"
    $script:ChromeUpdate.error = $null
    Write-Log "Chrome: Google's updater is missing, downloading Chrome to install it again"
}

# Called at each heartbeat, never waits.
function Step-ChromeRepair {
    if (-not $ChromeRepair) { return }
    $Link = "$env:PUBLIC\Desktop\Google Chrome.lnk"

    try {
        if (-not $ChromeRepair.process) {
            $Job = Get-BitsTransfer -JobId $ChromeRepair.job -ErrorAction Stop

            if ("$($Job.JobState)" -in @("Error", "Cancelled")) { throw "download failed: $($Job.ErrorDescription)" }
            if ("$($Job.JobState)" -ne "Transferred") {
                if (((Get-Date) - $ChromeRepair.since).TotalHours -gt 6) { throw "download not finished after 6 h ($($Job.JobState))" }
                return
            }

            Complete-BitsTransfer -BitsJob $Job -ErrorAction Stop
            $Signature = Get-AuthenticodeSignature -FilePath $ChromeRepair.file
            if ("$($Signature.Status)" -ne "Valid" -or $Signature.SignerCertificate.Subject -notmatch '(^|, )O=Google LLC(,|$)') {
                throw "installer not signed by Google ($($Signature.Status)), refused"
            }

            Write-Log "Chrome: installing again, silently"
            $ChromeRepair.shortcut = Test-Path $Link
            $ChromeRepair.process = Start-Process -FilePath "$env:WINDIR\System32\msiexec.exe" -WindowStyle Hidden -PassThru -ErrorAction Stop `
                -ArgumentList "/i `"$($ChromeRepair.file)`" /qn /norestart REBOOT=ReallySuppress MSIRESTARTMANAGERCONTROL=Disable"
            # Read now, or the exit code is lost once the process has ended.
            $null = $ChromeRepair.process.Handle
            return
        }

        if (-not $ChromeRepair.process.HasExited) { return }

        $Code = $ChromeRepair.process.ExitCode
        if ($Code -notin @(0, 3010)) { throw "installer ended with code $Code" }

        # No new icon on the booth's desktop.
        if (-not $ChromeRepair.shortcut) { Remove-Item $Link -Force -ErrorAction SilentlyContinue }
        $ChromeUpdate.state = "installed"
        Write-Log "Chrome installed again ($(Get-ChromeVersion))"
    }
    catch {
        $ChromeUpdate.state = "failed"
        $ChromeUpdate.error = "Chrome cannot be installed again: $($_.Exception.Message)"
        Write-Log $ChromeUpdate.error
    }

    Get-BitsTransfer -Name "PhotoboothChrome" -ErrorAction SilentlyContinue | Remove-BitsTransfer -ErrorAction SilentlyContinue
    Remove-Item $ChromeRepair.file -Force -ErrorAction SilentlyContinue
    $script:ChromeRepair = $null
    Save-SetupStatus
}

# Called at each heartbeat: the update goes on in Google's own service, the
# agent only looks at where it is and never waits for it.
function Step-ChromeUpdate {
    if (-not $ChromeJob) { return }

    try {
        $State = $ChromeJob.bundle.appWeb(0).currentState
        $Code = [int]$State.stateValue

        # 4: update available.
        if ($Code -eq 4 -and -not $ChromeJob.installing) {
            $ChromeUpdate.latest = "$($State.availableVersion)"
            Write-Log "Chrome update: $($ChromeUpdate.version) -> $($ChromeUpdate.latest), installing"
            $ChromeJob.installing = $true
            $ChromeUpdate.state = "installing"
            $ChromeJob.bundle.install()
            return
        }

        # 14: installed. 16: nothing newer. 17: error.
        if ($Code -eq 14) { $ChromeUpdate.state = "installed" }
        elseif ($Code -eq 16) { $ChromeUpdate.state = "current" }
        elseif ($Code -eq 17) { throw ("Google's updater error 0x{0:X8} {1}" -f [int]$State.errorCode, $State.completionMessage) }
        elseif (((Get-Date) - $ChromeJob.since).TotalMinutes -gt 60) { throw "not finished after 60 min (state $Code)" }
        else { return }

        Write-Log "Chrome update: $($ChromeUpdate.state) ($(Get-ChromeVersion))"
    }
    catch {
        $ChromeUpdate.state = "failed"
        $ChromeUpdate.error = "$($_.Exception.Message)"
        Write-Log "Chrome update error: $($_.Exception.Message)"
    }

    $script:ChromeJob = $null
    Save-SetupStatus
}

# --------------------------------------------------
# KIOSK SETTINGS
# --------------------------------------------------

# Booths (not the mother station: booth-config says "kiosk") must never
# sleep, lock, show a screensaver, notifications or Windows tips, nor restart
# for updates while logged on, and their booth software must start maximized.
# Applied at power-on (idempotent), the result is reported in "kiosk".
$Kiosk = $false
$KioskStatus = $null
# $true once the booth account has been left without a password, $false when a
# check stopped the agent (reason in $AutoLogonNoPasswordWhy); stays $null on
# the mother station, which is not a kiosk type.
$AutoLogonNoPassword = $null
$AutoLogonNoPasswordWhy = $null

# Runs $Action on the registry hive (Registry::HKEY_USERS\...) of each real
# user profile, loading the hive of users who are not logged on.
function Invoke-OnUserHives {
    param([scriptblock]$Action)

    foreach ($P in Get-CimInstance Win32_UserProfile -Filter "Special=False" -ErrorAction SilentlyContinue) {
        $Hive = "Registry::HKEY_USERS\$($P.SID)"
        $Loaded = $false

        if (-not (Test-Path $Hive)) {
            $Dat = Join-Path $P.LocalPath "NTUSER.DAT"
            if (-not (Test-Path $Dat)) { continue }
            & reg.exe load "HKU\PhotoboothAgentTmp" "$Dat" 2>$null | Out-Null
            if ($LASTEXITCODE -ne 0) { continue }
            $Hive = "Registry::HKEY_USERS\PhotoboothAgentTmp"
            $Loaded = $true
        }

        try { & $Action $Hive }
        finally {
            if ($Loaded) {
                [GC]::Collect(); [GC]::WaitForPendingFinalizers()
                & reg.exe unload "HKU\PhotoboothAgentTmp" 2>$null | Out-Null
            }
        }
    }
}

function Set-RegistryValue {
    param([string]$Path, [string]$Name, $Value, [string]$Type = "DWord")

    if (-not (Test-Path $Path)) { New-Item -Path $Path -Force | Out-Null }
    New-ItemProperty -Path $Path -Name $Name -Value $Value -PropertyType $Type -Force | Out-Null
}

# Where one booth application may live, best source first. Program Files is not
# enough: LumaBooth 8 installs into the user profile, so a booth running
# LumaBooth 8.4 was reported as having no booth software at all.
function Get-BoothExePaths {
    param([string]$App)

    $Paths = @()

    # 1. The running process: the one source that cannot be stale.
    $Proc = Get-Process -Name $App -ErrorAction SilentlyContinue | Where-Object { $_.Path } | Select-Object -First 1
    if ($Proc) { $Paths += "$($Proc.Path)" }

    # 2. Where the installer says it put it, machine-wide and per user.
    $Uninstall = @(Get-ItemProperty -Path @(
        "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*",
        "HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*",
        "Registry::HKEY_USERS\*\Software\Microsoft\Windows\CurrentVersion\Uninstall\*"
    ) -ErrorAction SilentlyContinue | Where-Object { "$($_.DisplayName)" -match "^$App" })

    foreach ($Entry in $Uninstall) {
        $Location = "$($Entry.InstallLocation)".Trim().Trim('"')
        if ($Location) { $Paths += (Join-Path $Location "$App.exe") }
        $Icon = "$($Entry.DisplayIcon)".Split(",")[0].Trim().Trim('"')
        if ($Icon -like "*.exe") { $Paths += $Icon }
    }

    # 3. The usual folders: Program Files, then every profile's own Programs.
    $Roots = @($env:ProgramFiles, ${env:ProgramFiles(x86)})
    $Roots += @(Get-CimInstance Win32_UserProfile -Filter "Special=False" -ErrorAction SilentlyContinue |
        Where-Object { $_.LocalPath } | ForEach-Object { Join-Path $_.LocalPath "AppData\Local\Programs" })
    # LumaBooth 8 installs as "Program Files\dslrBooth\LumaBooth.exe": the
    # folder names and the exe names do not match, so cross them.
    foreach ($Root in $Roots | Where-Object { $_ }) {
        foreach ($Folder in @("LumaBooth", "dslrBooth")) { $Paths += (Join-Path $Root "$Folder\$App.exe") }
    }

    return @($Paths | Where-Object { $_ } | Select-Object -Unique)
}

# The booth software Windows must start by itself: LumaBooth when installed,
# dslrBooth otherwise (same rule as the welcome video).
function Find-BoothExe {
    foreach ($App in @("LumaBooth", "dslrBooth")) {
        foreach ($Exe in @(Get-BoothExePaths -App $App)) {
            if (Test-Path -Path $Exe -PathType Leaf) {
                return [PSCustomObject]@{ app = $App; path = "$((Get-Item $Exe).FullName)" }
            }
        }
    }
    return $null
}

# A booth whose software is not in the Startup folder shows an empty desktop at
# power-on and nobody notices until the event. The agent only set existing
# shortcuts to maximized; it now makes sure there is one, enabled.
$StartupApproved = "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\StartupFolder"

function Set-BoothAutostart {
    $Booth = Find-BoothExe
    if (-not $Booth) { return "no booth software installed" }

    $Enabled = @(Get-AutostartEntries | Where-Object { $_.enabled -and "$($_.command)" -like "*$($Booth.path)*" })
    if ($Enabled.Count) { return "$($Booth.app) started by Windows ($($Enabled[0].source))" }

    # An application installed inside a profile can only be started from that
    # user's own Startup folder; anything else goes in the all-users one.
    $Folder = "$env:ProgramData\Microsoft\Windows\Start Menu\Programs\StartUp"
    $Owner = @(Get-CimInstance Win32_UserProfile -Filter "Special=False" -ErrorAction SilentlyContinue |
        Where-Object { $_.LocalPath -and $Booth.path -like "$($_.LocalPath)\*" } | Select-Object -First 1)
    if ($Owner.Count) { $Folder = Join-Path "$($Owner[0].LocalPath)" "AppData\Roaming\Microsoft\Windows\Start Menu\Programs\Startup" }
    New-Item -ItemType Directory -Path $Folder -Force | Out-Null
    $LinkName = "$($Booth.app).lnk"
    $Link = Join-Path $Folder $LinkName

    $Shell = New-Object -ComObject WScript.Shell
    $Shortcut = $Shell.CreateShortcut($Link)
    $Shortcut.TargetPath = $Booth.path
    $Shortcut.WorkingDirectory = Split-Path $Booth.path
    $Shortcut.WindowStyle = 3
    $Shortcut.Save()

    # So it cannot stay unticked in the Startup tab of the Task Manager.
    Remove-ItemProperty -Path "HKLM:\$StartupApproved" -Name $LinkName -ErrorAction SilentlyContinue
    Invoke-OnUserHives -Action {
        param($Hive)
        Remove-ItemProperty -Path "$Hive\$StartupApproved" -Name $LinkName -ErrorAction SilentlyContinue
    }

    Write-Log "Startup shortcut created for $($Booth.app): $Link"
    return "$($Booth.app) startup shortcut created"
}

function Set-KioskSettings {
    $Errors = @()
    $Done = @()

    # Best performance, before the timeouts: they belong to the current plan.
    try {
        $How = Set-BestPerformance
        if ($How -ne "already") {
            Write-Log "Power: best performance ($How)"
            # Told by the next health check, without waiting 10 minutes.
            if ($script:PcHealth) { $script:NextHealthCheck = Get-Date }
        }
        $Done += "performance"
    }
    catch { $Errors += "performance: $($_.Exception.Message)" }

    # Never sleep, hibernate or turn the screen off; no sign-in on wake-up.
    try {
        foreach ($Setting in @("standby-timeout", "hibernate-timeout", "monitor-timeout")) {
            foreach ($Power in @("ac", "dc")) {
                & powercfg.exe /change "$Setting-$Power" 0 | Out-Null
                if ($LASTEXITCODE -ne 0) { throw "powercfg $Setting-$Power failed" }
            }
        }
        & powercfg.exe /setacvalueindex SCHEME_CURRENT SUB_NONE CONSOLELOCK 0 | Out-Null
        & powercfg.exe /setdcvalueindex SCHEME_CURRENT SUB_NONE CONSOLELOCK 0 | Out-Null
        & powercfg.exe /setactive SCHEME_CURRENT | Out-Null
        # Setting the plan again may have dropped the mode.
        if ($Done -contains "performance") { $null = Set-BestPerformance }
        $Done += "power"
    }
    catch { $Errors += "power: $($_.Exception.Message)" }

    # No automatic restart for updates while someone is logged on.
    try {
        Set-RegistryValue -Path "HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU" -Name "NoAutoRebootWithLoggedOnUsers" -Value 1
        $Done += "updates"
    }
    catch { $Errors += "updates: $($_.Exception.Message)" }

    # No "finish setting up your PC" / privacy screens replayed after a Windows
    # feature update (the per-user SCOOBE switch below does not cover them).
    try {
        Set-RegistryValue -Path "HKLM:\SOFTWARE\Policies\Microsoft\Windows\OOBE" -Name "DisablePrivacyExperience" -Value 1
        $Done += "oobe"
    }
    catch { $Errors += "oobe: $($_.Exception.Message)" }

    # Display scaling 100 % for every user, from their next sign-in: LumaBooth
    # and dslrBooth screens are designed for 1920x1080 at 100 % (PRO-31 came at
    # 125 %, so LumaBooth worked in 1536x864). Only when every screen's native
    # mode (EDID) is at most 1920 px wide: on a 4K screen 100 % is far too small.
    try {
        $Widths = @(Get-CimInstance -Namespace root\wmi -ClassName WmiMonitorListedSupportedSourceModes -ErrorAction Stop | ForEach-Object {
            [int]$_.MonitorSourceModes[$_.PreferredMonitorSourceModeIndex].HorizontalActivePixels
        })
        $Widest = ($Widths | Measure-Object -Maximum).Maximum

        if (-not $Widest) {
            $Errors += "scaling: screen resolution unknown"
        }
        elseif ($Widest -le 1920) {
            Invoke-OnUserHives -Action {
                param($Hive)
                Set-RegistryValue -Path "$Hive\Control Panel\Desktop" -Name "LogPixels" -Value 96
                Set-RegistryValue -Path "$Hive\Control Panel\Desktop" -Name "Win8DpiScaling" -Value 1
            }
            $Done += "scaling"
        }
        else {
            Write-Log "Display scaling left as is: $Widest px wide screen"
        }
    }
    catch { $Errors += "scaling: $($_.Exception.Message)" }

    # Per user: screensaver off (also as a policy, so it stays off),
    # notifications and Windows tips/suggestions off.
    try {
        Invoke-OnUserHives -Action {
            param($Hive)
            Set-RegistryValue -Path "$Hive\Control Panel\Desktop" -Name "ScreenSaveActive" -Value "0" -Type String
            Set-RegistryValue -Path "$Hive\Software\Policies\Microsoft\Windows\Control Panel\Desktop" -Name "ScreenSaveActive" -Value "0" -Type String
            Set-RegistryValue -Path "$Hive\Software\Policies\Microsoft\Windows\Control Panel\Desktop" -Name "ScreenSaverIsSecure" -Value "0" -Type String
            Set-RegistryValue -Path "$Hive\Software\Microsoft\Windows\CurrentVersion\PushNotifications" -Name "ToastEnabled" -Value 0
            $Cdm = "$Hive\Software\Microsoft\Windows\CurrentVersion\ContentDeliveryManager"
            foreach ($Name in @("SoftLandingEnabled", "SystemPaneSuggestionsEnabled", "SubscribedContent-338389Enabled", "SubscribedContent-310093Enabled", "SubscribedContent-338388Enabled")) {
                Set-RegistryValue -Path $Cdm -Name $Name -Value 0
            }
            Set-RegistryValue -Path "$Hive\Software\Microsoft\Windows\CurrentVersion\UserProfileEngagement" -Name "ScoobeSystemSettingEnabled" -Value 0
        }
        $Done += "users"
    }
    catch { $Errors += "users: $($_.Exception.Message)" }

    # The booth account keeps no password: nothing to go stale, no sign-in
    # screen at power-on. Reported in "autoLogon.noPassword".
    try {
        $Why = Clear-AutoLogonPassword
        $script:AutoLogonNoPasswordWhy = $Why
        if ($Why -eq "done") {
            if (-not $script:AutoLogonNoPassword) { Write-Log "Booth account left without a password: automatic sign-in cannot go stale" }
            $script:AutoLogonNoPassword = $true
            $Done += "password"
        }
        else {
            $script:AutoLogonNoPassword = $false
            Write-Log "Booth account password left as is: $Why"
        }
    }
    catch {
        $script:AutoLogonNoPasswordWhy = "$($_.Exception.Message)"
        $Errors += "password: $($_.Exception.Message)"
    }

    # Booth software started maximized from the Startup folders.
    $Fixed = 0
    try {
        $Shell = New-Object -ComObject WScript.Shell
        $Folders = @("$env:ProgramData\Microsoft\Windows\Start Menu\Programs\StartUp") +
            @(Get-CimInstance Win32_UserProfile -Filter "Special=False" -ErrorAction SilentlyContinue |
                ForEach-Object { "$($_.LocalPath)\AppData\Roaming\Microsoft\Windows\Start Menu\Programs\Startup" })

        foreach ($Link in Get-ChildItem -Path $Folders -Filter "*.lnk" -File -ErrorAction SilentlyContinue) {
            $Shortcut = $Shell.CreateShortcut($Link.FullName)
            if ("$($Link.Name) $($Shortcut.TargetPath)" -notmatch ($BoothApps -join '|')) { continue }
            if ($Shortcut.WindowStyle -eq 3) { continue }

            $Shortcut.WindowStyle = 3
            $Shortcut.Save()
            $Fixed++
            Write-Log "Startup shortcut set to maximized: $($Link.FullName)"
        }
        $Done += "shortcuts"
    }
    catch { $Errors += "shortcuts: $($_.Exception.Message)" }

    # The booth software must be in the Startup folder, and enabled.
    $Autostart = $null
    try {
        $Autostart = Set-BoothAutostart
        $Done += "autostart"
    }
    catch { $Errors += "autostart: $($_.Exception.Message)" }

    # Reported only: automatic sign-in at power-on.
    $Winlogon = Get-ItemProperty "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon" -ErrorAction SilentlyContinue
    $AutoLogon = if ("$($Winlogon.AutoAdminLogon)" -eq "1" -and $Winlogon.DefaultUserName) { "$($Winlogon.DefaultUserName)" } else { $null }

    # Show the new shortcut state on the dashboard right away.
    $script:SoftwareCache = $null

    $script:KioskStatus = [PSCustomObject]@{
        appliedAt         = (Get-Date).ToUniversalTime().ToString("o")
        done              = $Done
        errors            = $Errors
        shortcutsFixed    = $Fixed
        autostart         = $Autostart
        autoLogon         = $AutoLogon
    }
    Write-Log "Kiosk settings applied ($($Done -join ', '))$(if ($Errors) { " errors: $($Errors -join ' | ')" })"
}

# --------------------------------------------------
# SELF-UPDATE
# --------------------------------------------------

# Every $UpdateCheckInterval seconds, compare VERSION on GitHub main with ours
# (nothing is sent while the commit named by the last heartbeat is still the same).
# Files are fetched at the exact commit SHA so VERSION and agent.ps1 always
# come from the same push (raw.githubusercontent.com caches each URL for ~5 min).
$LastCheckedSha = $null
$NextUpdateCheck = Get-Date

# The event files are checked in the wait between heartbeats, every few
# seconds: the synchronisation writes an event the moment it is downloaded and
# the booth software reads it when the event is started, which can follow at
# once. Tying this to the heartbeat would slow it down every time the heartbeat
# is slowed down.
$SettingsCheckInterval = 5
$NextSettingsCheck = Get-Date

# Heartbeat round-trip (ms) and consecutive failures, reported in "network".
$LastHeartbeatMs = $null
$FailedHeartbeats = 0

function Update-Agent {

    # Latest commit of main: from the dashboard (the commit it was deployed
    # from, in the answer to the last heartbeat or else /api/version), not
    # limited like the GitHub API (60 requests per hour and per IP without a
    # token); GitHub API as a fallback.
    $Sha = $null
    if ($script:HeartbeatReply -and $script:LastReportAt -and ((Get-Date) - $script:LastReportAt).TotalMinutes -lt 15) {
        $Sha = $script:HeartbeatReply.sha
    }

    $Config = Get-AgentConfig
    if (-not $Sha -and $Config) {
        try {
            $Sha = (Invoke-RestMethod -Uri "$($Config.apiUrl.TrimEnd('/'))/api/version" -TimeoutSec 15 -UseBasicParsing -ErrorAction Stop).sha
        }
        catch { }
    }

    if (-not $Sha) {
        $Sha = Invoke-RestMethod `
            -Uri "https://api.github.com/repos/$Repo/commits/main" `
            -Headers @{ Accept = "application/vnd.github.sha" } `
            -TimeoutSec 15 `
            -UseBasicParsing `
            -ErrorAction Stop
    }

    $Sha = "$Sha".Trim()

    if ($Sha -notmatch '^[0-9a-f]{40}$') {
        throw "Unexpected commit SHA '$Sha'"
    }

    if ($Sha -eq $script:LastCheckedSha) {
        return
    }

    $RawUrl = "https://raw.githubusercontent.com/$Repo/$Sha"

    $RemoteVersion = "$(Invoke-RestMethod -Uri "$RawUrl/VERSION" -TimeoutSec 15 -UseBasicParsing -ErrorAction Stop)".Trim()

    $Remote = $null
    $Local = $null

    if (-not [version]::TryParse($RemoteVersion, [ref]$Remote)) {
        throw "Invalid remote version '$RemoteVersion'"
    }

    if (-not [version]::TryParse($AgentVersion, [ref]$Local)) {
        $Local = [version]"0.0"
    }

    $script:LastCheckedSha = $Sha

    if ($Remote -le $Local) {
        return
    }

    Write-Log "Update available: $AgentVersion -> $RemoteVersion ($($Sha.Substring(0, 7)))"

    # agent.ps1 and the popup helper ship together; both must download and
    # parse before either replaces a working file.
    $Files = @("agent.ps1", "popup.ps1")

    foreach ($File in $Files) {

        $New = "$AgentDir\$File.new"

        Invoke-WebRequest `
            -Uri "$RawUrl/agent/$File" `
            -OutFile $New `
            -TimeoutSec 30 `
            -UseBasicParsing `
            -ErrorAction Stop

        $ParseErrors = $null
        [System.Management.Automation.Language.Parser]::ParseFile($New, [ref]$null, [ref]$ParseErrors) | Out-Null

        if ($ParseErrors -or (Get-Item $New).Length -lt 1024) {
            $Files | ForEach-Object { Remove-Item "$AgentDir\$_.new" -Force -ErrorAction SilentlyContinue }
            throw "Downloaded $File is invalid, update skipped"
        }
    }

    foreach ($File in $Files) {
        Move-Item -Path "$AgentDir\$File.new" -Destination "$AgentDir\$File" -Force -ErrorAction Stop
    }

    Set-Content -Path $VersionFile -Value $RemoteVersion -ErrorAction Stop

    Write-Log "Updated to $RemoteVersion, restarting agent"

    # The new process inherits our SYSTEM identity; no reboot needed.
    Start-Process `
        -FilePath "powershell.exe" `
        -ArgumentList "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$AgentDir\agent.ps1`"" `
        -WindowStyle Hidden

    exit 0
}

# --------------------------------------------------
# LAST SETUP RESULTS
# --------------------------------------------------

# Results of the power-on setup (fonts, drivers, video, kiosk, programs),
# saved after each setup pass and reloaded when the agent starts, so the
# dashboard keeps showing them while the setup runs again (after a restart or
# an update) instead of an almost empty "Programmes" column.
$SetupStatusFile = "$AgentDir\setup-status.json"

function Save-SetupStatus {
    try {
        [PSCustomObject]@{
            fonts            = $script:FontsStatus
            drivers          = $script:DriversStatus
            startScreenVideo = $script:StartScreenStatus
            kiosk            = $script:KioskStatus
            installs         = $script:InstallStatus
            cleanup          = $script:CleanupStatus
            stickerPacks     = $script:StickerPacksStatus
            chromeUpdate     = $script:ChromeUpdate
        } | ConvertTo-Json -Depth 6 | Set-Content -Path $SetupStatusFile -Encoding UTF8
    }
    catch { Write-Log "Setup status save error: $($_.Exception.Message)" }
}

function Restore-SetupStatus {
    if (-not (Test-Path $SetupStatusFile)) { return }
    try {
        $Saved = Get-Content -Path $SetupStatusFile -Raw | ConvertFrom-Json
        if ($Saved.fonts) { $script:FontsStatus = $Saved.fonts }
        if ($Saved.drivers) { $script:DriversStatus = @($Saved.drivers | ForEach-Object { $_ }) }
        if ($Saved.startScreenVideo) { $script:StartScreenStatus = $Saved.startScreenVideo }
        if ($Saved.kiosk) { $script:KioskStatus = $Saved.kiosk }
        if ($Saved.installs) { $script:InstallStatus = @($Saved.installs | ForEach-Object { $_ }) }
        if ($Saved.cleanup) { $script:CleanupStatus = $Saved.cleanup }
        if ($Saved.stickerPacks) { $script:StickerPacksStatus = $Saved.stickerPacks }
        if ($Saved.chromeUpdate) { $script:ChromeUpdate = $Saved.chromeUpdate }
    }
    catch { Write-Log "Setup status restore error: $($_.Exception.Message)" }
}

# --------------------------------------------------
# START
# --------------------------------------------------

Write-Log "========================================"
Write-Log "Photobooth Agent started"
Write-Log "Agent version: $AgentVersion"
Write-Log "Booth ID: $BoothId"
Write-Log "Heartbeat interval: $HeartbeatInterval seconds, reported when something changes or every $ReportInterval seconds"

try {
    if (Test-NewBoot) {
        $LogonWatchSince = Get-Date
        try { Start-StartupCheck } catch { Write-Log "Power-on panel error: $($_.Exception.Message)" }
        Clear-OldPrintJobs -Reason "Windows startup"
    }
    else { Resume-StartupCheck }
}
catch {
    Write-Log "Startup purge error: $($_.Exception.Message)"
}

# Agent installed or updated after power-on, nothing known yet: the current
# boot can still confirm an unattended sign-in.
if (-not $LogonWatchSince -and -not $UnattendedLogon) {
    try { Test-BootDesktop } catch { Write-Log "Sign-in check error: $($_.Exception.Message)" }
}

# First thing: the booth software has usually not been opened yet.
try { Remove-OldEvents } catch { Write-Log "Past events error: $($_.Exception.Message)" }

Restore-SetupStatus
Read-RenameFile
try { Repair-AutoLogon } catch { Write-Log "Automatic sign-in repair error: $($_.Exception.Message)" }

try {
    Install-PopupHelper
}
catch {
    Write-Log "Popup helper setup error: $($_.Exception.Message)"
}

# Booth setup (config, printer drivers, fonts) runs once per power-on, right
# after the first heartbeat, and is retried every 5 min only while the
# dashboard or Drive cannot be reached. A booth without a type in the
# dashboard keeps checking its config hourly, to pick it up once it is set.
$BoothType = $null
$SetupDone = @{ config = $false; drivers = $false; fonts = $false; video = $false; stickers = $false; lights = $false; kiosk = $false; installs = $false; inventory = $false }
$NextLightsFix = Get-Date
$NextConfigCheck = (Get-Date).AddMinutes(1)
$NextSetupTry = Get-Date
$NextUntypedCheck = Get-Date
$NextFontsRetry = (Get-Date).AddHours(1)
$NextTemplateFontsCheck = Get-Date
$NextFirewallCheck = Get-Date
$NextStripPrinterCheck = Get-Date
$TemplateFontsNoWaitAfter = (Get-Date).AddMinutes(10)
$NextVideoRetry = (Get-Date).AddMinutes(15)
$NextPrinterRepair = Get-Date

# With Fast Startup, "Shut down" hibernates the system and this process just
# resumes later: a long gap between two loop turns means the PC was off/asleep.
$LastLoopTime = Get-Date
# Same, between two turns only: a long download within a turn is no power-on.
$IdleSince = Get-Date

# --------------------------------------------------
# HEARTBEAT LOOP
# --------------------------------------------------

while ($true) {

    $Gap = ((Get-Date) - $LastLoopTime).TotalMinutes
    $LastLoopTime = Get-Date

    if (((Get-Date) - $IdleSince).TotalMinutes -gt 10) {
        try { Start-StartupCheck } catch { Write-Log "Power-on panel error: $($_.Exception.Message)" }
    }

    if ($Gap -gt 10) {
        $SetupDone = @{ config = $false; drivers = $false; fonts = $false; video = $false; stickers = $false; lights = $false; kiosk = $false; installs = $false; inventory = $false }
        $NextSetupTry = Get-Date
        $LogonWatchSince = Get-Date

        try {
            Clear-OldPrintJobs -Reason "resumed after $([int]$Gap) min off/asleep"
        }
        catch {
            Write-Log "Resume purge error: $($_.Exception.Message)"
        }
    }

    # Keep the log under ~5 MB (previous content kept in agent.log.1).
    if ((Test-Path $LogFile) -and (Get-Item $LogFile).Length -gt 5MB) {
        Move-Item -Path $LogFile -Destination "$LogFile.1" -Force -ErrorAction SilentlyContinue
    }

    try {

        $Status = Get-AgentStatus

        $StatusJson = $Status | ConvertTo-Json -Depth 10

        $StatusJson | Set-Content -Path $StatusFile -Encoding UTF8

        Write-Log "Heartbeat OK"

    }
    catch {

        Write-Log "Heartbeat error: $($_.Exception.Message)"
        $StatusJson = $null

    }

    Step-StartupCheck

    if ($StatusJson -and (Test-ReportDue -Status $Status)) {

        # Round-trip time and failures are reported with the next heartbeat.
        $Stopwatch = [Diagnostics.Stopwatch]::StartNew()

        try {

            $Result = Send-Heartbeat -Json $StatusJson

            if ($Result -eq "sent") {
                $LastHeartbeatMs = [int]$Stopwatch.ElapsedMilliseconds
                $FailedHeartbeats = 0
                $LastReportAt = Get-Date
                $LastReportSignature = Get-StatusSignature -Status $Status

                # The dashboard moved the old name's settings with this heartbeat.
                if ($PreviousBoothId) {
                    $PreviousBoothId = $null
                    Remove-Item $RenameFile -Force -ErrorAction SilentlyContinue
                }
            }

            Write-Log "Remote heartbeat $Result"

        }
        catch {

            $FailedHeartbeats++
            Write-Log "Remote heartbeat error: $($_.Exception.Message)"

        }
    }

    if (-not ($SetupDone.config -and $SetupDone.drivers -and $SetupDone.fonts -and $SetupDone.video -and $SetupDone.stickers -and $SetupDone.lights -and $SetupDone.kiosk -and $SetupDone.installs -and $SetupDone.inventory) -and (Get-Date) -ge $NextSetupTry) {

        $NextSetupTry = (Get-Date).AddMinutes(5)

        if (-not $SetupDone.config) {
            try { Update-BoothConfig; $SetupDone.config = $true }
            catch { Write-Log "Booth config error: $($_.Exception.Message)" }

            if ($SetupDone.config) {
                try { Update-ComputerName }
                catch { Write-Log "Computer rename error: $($_.Exception.Message)" }
            }
        }

        Step-StartupCheck
        # Right after the config: quick, and the lights matter during an event.
        if ($SetupDone.config -and -not $SetupDone.lights) {
            try { Install-LightsScript -Arduino $Status.arduino; $SetupDone.lights = $true }
            catch { Write-Log "Lights script error: $($_.Exception.Message)" }
        }

        Step-StartupCheck
        # Per-driver / per-font problems are reported, not retried in a loop:
        # only an unreachable dashboard or Drive (exception) is retried.
        if ($SetupDone.config -and -not $SetupDone.drivers) {
            try { Install-PrinterDrivers; $SetupDone.drivers = $true }
            catch { Write-Log "Drivers error: $($_.Exception.Message)" }
        }

        Step-StartupCheck
        if (-not $SetupDone.fonts) {
            try { Install-Fonts; $SetupDone.fonts = $true }
            catch { Write-Log "Fonts error: $($_.Exception.Message)" }
        }

        Step-StartupCheck
        if ($SetupDone.config -and -not $SetupDone.video) {
            try { Install-StartScreenVideo; $SetupDone.video = $true }
            catch { Write-Log "Welcome video error: $($_.Exception.Message)" }
        }

        Step-StartupCheck
        # Tens of megabytes, once per booth: downloaded here, not in the
        # five-second loop that places the files.
        if ($SetupDone.config -and -not $SetupDone.stickers) {
            try { Install-StickerPacks; Set-EventStickers; $SetupDone.stickers = $true }
            catch { Write-Log "Sticker packs error: $($_.Exception.Message)" }
        }

        Step-StartupCheck
        # Local settings only: never retried, whatever happens.
        if ($SetupDone.config -and -not $SetupDone.kiosk) {
            if ($Kiosk) {
                try { Set-KioskSettings }
                catch { Write-Log "Kiosk settings error: $($_.Exception.Message)" }

                Step-StartupCheck
                try { Remove-Bloatware }
                catch {
                    Write-Log "Apps removal error: $($_.Exception.Message)"
                    # A cleanup that failed as a whole (apps list unreadable...)
                    # removed nothing: shown, not mistaken for a clean booth.
                    $CleanupStatus = [PSCustomObject]@{
                        at      = (Get-Date).ToUniversalTime().ToString("o")
                        removed = @()
                        errors  = @("cleanup failed: $($_.Exception.Message)")
                    }
                }

                Step-StartupCheck
                try { Update-Chrome }
                catch { Write-Log "Chrome update error: $($_.Exception.Message)" }
            }
            $SetupDone.kiosk = $true
        }

        Step-StartupCheck
        # Per-program problems are reported, not retried.
        if ($SetupDone.config -and -not $SetupDone.installs) {
            try { Install-Programs; $SetupDone.installs = $true }
            catch { Write-Log "Programs install error: $($_.Exception.Message)" }
        }

        Step-StartupCheck
        # After the kiosk step and installs, so that the list is up to date.
        if ($SetupDone.config -and $SetupDone.kiosk -and $SetupDone.installs -and -not $SetupDone.inventory) {
            try { Send-Inventory; $SetupDone.inventory = $true }
            catch { Write-Log "Inventory error: $($_.Exception.Message)" }
        }

        Save-SetupStatus

        if ($SetupDone.config -and $SetupDone.drivers -and $SetupDone.fonts -and $SetupDone.video -and $SetupDone.lights -and $SetupDone.kiosk -and $SetupDone.installs -and $SetupDone.inventory) {
            Write-Log "Booth setup done (type: $BoothType)"
            $NextUntypedCheck = (Get-Date).AddSeconds($BoothConfigInterval)
        }
    }

    try { Update-UnattendedLogon }
    catch { Write-Log "Sign-in check error: $($_.Exception.Message)" }

    # Fonts that failed (Drive unreachable, file in use...): retried every hour
    # instead of only at the next power-on.
    if ($SetupDone.fonts -and $FontsStatus -and @($FontsStatus.missing).Count -gt 0 -and (Get-Date) -ge $NextFontsRetry) {
        $NextFontsRetry = (Get-Date).AddHours(1)
        try { Install-Fonts; Save-SetupStatus }
        catch { Write-Log "Fonts retry error: $($_.Exception.Message)" }
    }

    # Fonts the templates ask for and this PC lacks, every 10 minutes (a
    # template made for tonight's event shows within 10 minutes). After the
    # Drive fonts are installed, so that they count; at the latest 10 minutes
    # after the agent started, should Drive stay unreachable.
    if ((Get-Date) -ge $NextTemplateFontsCheck -and ($SetupDone.fonts -or (Get-Date) -ge $TemplateFontsNoWaitAfter)) {
        $NextTemplateFontsCheck = (Get-Date).AddMinutes(10)
        try { Test-TemplateFonts }
        catch { Write-Log "Template fonts check error: $($_.Exception.Message)" }
    }

    # Firewall rules of the booth software, at start then every 10 minutes:
    # local only and quick, and a rule can be undone (Windows' own prompt
    # cancelled, software reinstalled at another path) at any time.
    if ((Get-Date) -ge $NextFirewallCheck) {
        $NextFirewallCheck = (Get-Date).AddMinutes(10)
        try { Update-BoothFirewall }
        catch {
            Write-Log "Firewall check error: $($_.Exception.Message) (line $($_.InvocationInfo.ScriptLineNumber))"
            # Shown on the dashboard: a check that fails must not just vanish.
            $FirewallStatus = [PSCustomObject]@{
                apps      = @()
                error     = "$($_.Exception.Message) (line $($_.InvocationInfo.ScriptLineNumber))"
                checkedAt = (Get-Date).ToUniversalTime().ToString("o")
            }
        }
    }

    # Strip printer (DS620 secondary queue), every 10 minutes, booths only,
    # once the printer drivers are in place.
    if ($SetupDone.drivers -and $Kiosk -and (Get-Date) -ge $NextStripPrinterCheck) {
        $NextStripPrinterCheck = (Get-Date).AddMinutes(10)
        try { Update-StripPrinter }
        catch {
            Write-Log "Strip printer error: $($_.Exception.Message)"
            $StripPrinterStatus = [PSCustomObject]@{
                ok        = $false
                errors    = @("check failed: $($_.Exception.Message)")
                checkedAt = (Get-Date).ToUniversalTime().ToString("o")
            }
        }
    }

    # Welcome video the booth software had open when it was copied (file in
    # use, e.g. LumaBooth already started): retried every 15 minutes instead
    # of only at the next power-on.
    #
    # And retried when the place it belongs to has moved. The video is
    # installed once, next to the booth software; upgrading a booth from
    # dslrBooth 7 to LumaBooth 8 changes that folder, while the install
    # recorded as done still points at the old one, still there, still
    # reported fine. A7 was upgraded on 2026-12-09 and lost its welcome video
    # that way: the file sat in the dslrBooth profile, where LumaBooth 8 never
    # looks, and nothing said so. The folders wanted now are therefore
    # compared with the ones that were installed.
    if ($SetupDone.video -and $StartScreenStatus -and (Get-Date) -ge $NextVideoRetry) {
        $NextVideoRetry = (Get-Date).AddMinutes(15)

        $Installed = @($StartScreenStatus.targets | ForEach-Object { "$($_.path)" })
        $Wanted = @(try { Get-StartScreenTargets | ForEach-Object { "$($_.path)" } } catch { $Installed })

        $Failed = @($StartScreenStatus.targets | Where-Object { -not $_.ok }).Count -gt 0
        $Moved = @($Wanted | Where-Object { $Installed -notcontains $_ }).Count -gt 0

        if ($Failed -or $Moved) {
            if ($Moved) { Write-Log "Welcome video: the booth software moved, installing it again" }
            try { Install-StartScreenVideo; Save-SetupStatus }
            catch { Write-Log "Welcome video retry error: $($_.Exception.Message)" }
        }
    }

    # Events are filled when they arrive (see $StickersDue); this is the safety
    # net, for a file that was locked then or deleted since.
    if ($SetupDone.config) {
        try { Set-EventStickers }
        catch { Write-Log "Stickers error: $($_.Exception.Message)" }
    }

    try { Remove-OldEvents }
    catch { Write-Log "Past events error: $($_.Exception.Message)" }

    try { Step-ChromeUpdate; Step-ChromeRepair }
    catch { Write-Log "Chrome update error: $($_.Exception.Message)" }

    # Printer plugged in before its driver was installed: queue repaired (see
    # Repair-PrinterQueues), at most every 15 minutes.
    if ($SetupDone.drivers -and $Status -and (Get-Date) -ge $NextPrinterRepair) {
        $NextPrinterRepair = (Get-Date).AddMinutes(15)
        try { Repair-PrinterQueues -Devices $Status.printerDevices }
        catch { Write-Log "Printer queue repair error: $($_.Exception.Message)" }
    }

    if ($SetupDone.config -and -not $BoothType -and (Get-Date) -ge $NextUntypedCheck) {

        $NextUntypedCheck = (Get-Date).AddSeconds($BoothConfigInterval)

        try {
            Update-BoothConfig
            if ($BoothType) { Install-PrinterDrivers }
        }
        catch {
            Write-Log "Booth config error: $($_.Exception.Message)"
        }
    }

    # Lights script edited, deleted or Arduino moved to another port: rewrite it
    # (at most once a minute if the write keeps failing).
    if ($SetupDone.lights -and $Status -and $Status.lights -and -not $Status.lights.ok -and (Get-Date) -ge $NextLightsFix) {
        $NextLightsFix = (Get-Date).AddMinutes(1)
        try { Install-LightsScript -Arduino $Status.arduino }
        catch { Write-Log "Lights script error: $($_.Exception.Message)" }
    }

    try {
        if ($Status) { Update-PrinterAlert -Status $Status }
        if ($Status) { Restore-PopupHelper -Status $Status }
    }
    catch {
        Write-Log "Paper alert error: $($_.Exception.Message)"
    }

    # Booth config again when the dashboard says it may have changed (hourly if
    # it does not say): a Smart Flash switch in the dashboard reaches the lights
    # script without restarting the booth.
    if ($SetupDone.config -and (Get-Date) -ge $NextConfigCheck) {
        $NextConfigCheck = (Get-Date).AddMinutes(1)
        try {
            $ConfigNow = "$($HeartbeatReply.config)"
            $ConfigDue = if ($ConfigNow) { $ConfigNow -ne $BoothConfigSeen } else { (Get-Date) -ge $NextBoothConfigFetch }
            if ($ConfigDue) {
                Update-BoothConfig
                $BoothConfigSeen = $ConfigNow
                $NextBoothConfigFetch = (Get-Date).AddSeconds($BoothConfigInterval)
            }
            Update-ComputerName
        }
        catch { Write-Log "Booth config check error: $($_.Exception.Message)" }

        # A brightness or Smart Flash change is written right away: left to the
        # check above, it waited for the next heartbeat, which first reported
        # the script as wrong ("Erreur de script" for a minute, 2026-12-10).
        if ($SetupDone.lights -and $Status) {
            try { Install-LightsScript -Arduino $Status.arduino }
            catch { Write-Log "Lights script error: $($_.Exception.Message)" }
        }
    }

    if ((Get-Date) -ge $NextUpdateCheck) {

        $NextUpdateCheck = (Get-Date).AddSeconds($UpdateCheckInterval)

        try {
            Update-Agent
        }
        catch {
            Write-Log "Update check error: $($_.Exception.Message)"
        }
    }

    # Wait for the next heartbeat; an update check falling due meanwhile (the
    # interval can be shorter than the heartbeat, e.g. while testing) runs on time.
    $NextHeartbeat = (Get-Date).AddSeconds($HeartbeatInterval)
    $IdleSince = Get-Date
    while ((Get-Date) -lt $NextHeartbeat) {
        Step-StartupCheck
        Start-Sleep -Seconds ([Math]::Max(1, ((@($NextHeartbeat, $NextUpdateCheck, $NextSettingsCheck) | Sort-Object | Select-Object -First 1) - (Get-Date)).TotalSeconds))

        if ($SetupDone.config -and (Get-Date) -ge $NextSettingsCheck) {
            $NextSettingsCheck = (Get-Date).AddSeconds($SettingsCheckInterval)
            try { Set-EventSettings }
            catch { Write-Log "Event settings error: $($_.Exception.Message)" }

            # Only when an event has just arrived: the team opens it within
            # seconds, and a sticker not there yet is an empty cell.
            if ($StickersDue) {
                $StickersDue = $false
                try { Set-EventStickers }
                catch { Write-Log "Stickers error: $($_.Exception.Message)" }
            }
        }

        # A popup goes away as soon as its problem is fixed, and the dashboard
        # is told right away (heartbeat now rather than at its time).
        if ($Status) {
            try { if (Clear-FixedAlert -Status $Status) { $NextHeartbeat = Get-Date } }
            catch { Write-Log "Alert check error: $($_.Exception.Message)" }
        }

        if ((Get-Date) -ge $NextUpdateCheck -and (Get-Date) -lt $NextHeartbeat) {
            $NextUpdateCheck = (Get-Date).AddSeconds($UpdateCheckInterval)
            try { Update-Agent }
            catch { Write-Log "Update check error: $($_.Exception.Message)" }
        }
    }
}