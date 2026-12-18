# Photobooth Agent - popup helper
#
# Runs in the logged-on user's session (the agent runs as SYSTEM in session 0
# and cannot show windows). Watches alert.json written by the agent and shows
# a fullscreen, always-on-top popup over dslrBooth while the printer has a
# problem. "OK" minimizes it to a floating "!" badge (tap to reopen); both go
# away by themselves once the agent removes alert.json. Countdown alerts (few
# prints left) start as the badge, showing the count instead of the "!".
# Also shows, once per power-on, the panel for the person installing the booth
# (startup.json: what is ready, what is not).
# Started at logon by the "Photobooth Agent Popup" task.

param(
    [string]$AgentDir = "C:\ProgramData\PhotoboothAgent"
)

$ErrorActionPreference = "Continue"
$AlertFile = "$AgentDir\alert.json"

# One helper per session. After an update, the previous one starts this one just
# before it ends: leave it the time to, or nobody would show the popups any more
# (SIGNATURE-4, 2026-12-17).
$CreatedNew = $false
$Mutex = New-Object System.Threading.Mutex($true, "Local\PhotoboothAgentPopup", [ref]$CreatedNew)
if (-not $CreatedNew) {
    $Mine = $false
    try { $Mine = $Mutex.WaitOne(15000) }
    catch {
        $Cause = $_.Exception
        while ($Cause) { if ($Cause -is [System.Threading.AbandonedMutexException]) { $Mine = $true }; $Cause = $Cause.InnerException }
    }
    if (-not $Mine) { exit }
}

Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase

[xml]$Xaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        WindowStyle="None" AllowsTransparency="True" Background="#99000000"
        Topmost="True" WindowState="Maximized" ShowInTaskbar="False" ResizeMode="NoResize"
        FontFamily="Segoe UI" ShowActivated="True">
  <Border x:Name="Card" Background="White" CornerRadius="20" Padding="44,40" MaxWidth="1100" BorderBrush="#D92D20" BorderThickness="0"
          HorizontalAlignment="Center" VerticalAlignment="Center">
    <Grid>
      <Grid.ColumnDefinitions>
        <ColumnDefinition Width="*"/>
        <ColumnDefinition Width="Auto"/>
      </Grid.ColumnDefinitions>
      <StackPanel Grid.Column="0" Margin="0,0,44,0" VerticalAlignment="Center">
        <Border x:Name="BadgeBorder" Background="#FAEEDA" CornerRadius="8" Padding="12,5" HorizontalAlignment="Left" Margin="0,0,0,18">
          <TextBlock x:Name="BadgeText" Foreground="#854F0B" FontSize="18"/>
        </Border>
        <TextBlock x:Name="TitleText" FontSize="40" FontWeight="SemiBold" Foreground="#1B1F24" Margin="0,0,0,12"/>
        <TextBlock x:Name="MessageText" FontSize="26" Foreground="#1B1F24" TextWrapping="Wrap" Margin="0,0,0,12"/>
        <TextBlock x:Name="DetailText" FontSize="20" Foreground="#5F5E5A" TextWrapping="Wrap" Margin="0,0,0,14"/>
        <TextBlock x:Name="InfoText" FontSize="15" Foreground="#888780" TextWrapping="Wrap" Margin="0,0,0,26"/>
        <Button x:Name="OkButton" Content="OK" FontSize="24" Padding="56,12" HorizontalAlignment="Left"
                Background="#2F5BEA" Foreground="White" BorderThickness="0" Cursor="Hand"/>
      </StackPanel>
      <StackPanel Grid.Column="1" VerticalAlignment="Center">
      <!-- Slideshow of the alert ("slides": images + captions), e.g. how to load
           the paper: one image every 2.5 s. -->
      <!-- Video loop of the alert ("clip"), e.g. loading the paper: silent. -->
      <StackPanel x:Name="ClipPanel" Visibility="Collapsed" Margin="0,0,0,18" Width="320">
        <MediaElement x:Name="ClipPlayer" Width="320" LoadedBehavior="Manual" UnloadedBehavior="Stop" IsMuted="True" Stretch="Uniform"/>
        <TextBlock x:Name="ClipCaption" FontSize="17" Foreground="#1B1F24" TextWrapping="Wrap" Margin="0,8,0,0"/>
      </StackPanel>
      <StackPanel x:Name="SlidesPanel" Visibility="Collapsed" Margin="0,0,0,18" Width="320">
        <Border CornerRadius="10" ClipToBounds="True" Background="#F1EFE8">
          <Image x:Name="SlideImage" Width="320" Stretch="Uniform"/>
        </Border>
        <TextBlock x:Name="SlideCaption" FontSize="17" Foreground="#1B1F24" TextWrapping="Wrap" Margin="0,8,0,0"/>
      </StackPanel>
      <StackPanel x:Name="QrPanel" VerticalAlignment="Center">
        <Image x:Name="QrImage" Width="240" Height="240" RenderOptions.BitmapScalingMode="NearestNeighbor"/>
        <TextBlock x:Name="QrCaptionText" FontSize="16" Foreground="#888780" TextAlignment="Center"
                   TextWrapping="Wrap" MaxWidth="240" Margin="0,10,0,0"/>
      </StackPanel>
      </StackPanel>
    </Grid>
  </Border>
</Window>
"@

$Window = [Windows.Markup.XamlReader]::Load((New-Object System.Xml.XmlNodeReader $Xaml))

# Minimized form: a round "!" floating bottom-right, in front of dslrBooth.
# Tapping it opens the popup again.
[xml]$BadgeXaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        WindowStyle="None" AllowsTransparency="True" Background="Transparent"
        Topmost="True" ShowInTaskbar="False" ResizeMode="NoResize" ShowActivated="False"
        Width="120" Height="120">
  <Button x:Name="ReopenButton" Background="#F2A30F" Cursor="Hand" AutomationProperties.Name="Show printer problem"
          RenderTransformOrigin="0.5,0.5">
    <Button.RenderTransform>
      <ScaleTransform x:Name="Pulse" ScaleX="0.86" ScaleY="0.86"/>
    </Button.RenderTransform>
    <Button.Triggers>
      <EventTrigger RoutedEvent="FrameworkElement.Loaded">
        <BeginStoryboard>
          <Storyboard RepeatBehavior="Forever" AutoReverse="True">
            <DoubleAnimation Storyboard.TargetName="Pulse" Storyboard.TargetProperty="ScaleX" To="1" Duration="0:0:0.75"/>
            <DoubleAnimation Storyboard.TargetName="Pulse" Storyboard.TargetProperty="ScaleY" To="1" Duration="0:0:0.75"/>
          </Storyboard>
        </BeginStoryboard>
      </EventTrigger>
    </Button.Triggers>
    <Button.Template>
      <ControlTemplate TargetType="Button">
        <Grid>
          <Ellipse x:Name="BadgeRing" Fill="#1B1F24"/>
          <Ellipse Fill="White" Margin="7"/>
          <Ellipse Fill="{TemplateBinding Background}" Margin="12"/>
          <TextBlock x:Name="BadgeMark" Text="!" Foreground="#1B1F24" FontFamily="Segoe UI" FontSize="62" FontWeight="Black"
                     HorizontalAlignment="Center" VerticalAlignment="Center" Margin="0,-8,0,0"/>
        </Grid>
      </ControlTemplate>
    </Button.Template>
  </Button>
</Window>
"@

$Badge = [Windows.Markup.XamlReader]::Load((New-Object System.Xml.XmlNodeReader $BadgeXaml))

# Panel at power-on (startup.json), drawn smaller on a small or turned screen.
[xml]$StartupXaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        WindowStyle="None" AllowsTransparency="True" Background="#99000000"
        Topmost="True" WindowState="Maximized" ShowInTaskbar="False" ResizeMode="NoResize"
        FontFamily="Segoe UI" ShowActivated="True">
  <Viewbox Stretch="Uniform" StretchDirection="DownOnly" Margin="32">
    <Border Background="White" CornerRadius="20" Padding="44,36" Width="860">
      <StackPanel>
        <TextBlock x:Name="BoothText" FontSize="20" Foreground="#5F5E5A" Margin="0,0,0,4"/>
        <TextBlock x:Name="HeadlineText" FontSize="40" FontWeight="SemiBold" Foreground="#1B1F24" Margin="0,0,0,18"/>
        <StackPanel x:Name="ItemsPanel"/>
        <WrapPanel x:Name="GaugesPanel" Margin="0,16,-20,0"/>
        <Grid Margin="0,26,0,0">
          <Grid.ColumnDefinitions>
            <ColumnDefinition Width="Auto"/>
            <ColumnDefinition Width="*"/>
          </Grid.ColumnDefinitions>
          <Button x:Name="CloseButton" FontSize="24" Padding="56,12" Background="#2F5BEA" Foreground="White" BorderThickness="0" Cursor="Hand"/>
          <StackPanel Grid.Column="1" Margin="28,0,0,0" VerticalAlignment="Center">
            <TextBlock x:Name="CheckedText" FontSize="16" Foreground="#5F5E5A"/>
            <TextBlock x:Name="ClosingText" FontSize="16" Foreground="#5F5E5A"/>
          </StackPanel>
        </Grid>
      </StackPanel>
    </Border>
  </Viewbox>
</Window>
"@

$StartupWindow = [Windows.Markup.XamlReader]::Load((New-Object System.Xml.XmlNodeReader $StartupXaml))
$StartupFile = "$AgentDir\startup.json"
$StartupClosedFile = "$env:PUBLIC\PhotoboothAgent\startup-closed.json"

$Startup = @{
    # Panel on screen, and the last one closed (kept on disk: this helper
    # restarts after an update, and must not show it a second time).
    Id = $null
    ClosedId = $null
    Raw = $null
    Panel = $null
    ShownAt = $null
    OkSince = $null
}
try { $Startup.ClosedId = (Get-Content $StartupClosedFile -Raw -ErrorAction Stop | ConvertFrom-Json).id } catch { }

function Get-Color {
    param([string]$Color)
    return New-Object Windows.Media.SolidColorBrush ([Windows.Media.ColorConverter]::ConvertFromString($Color))
}

# One line: a round mark (never the color alone), the item, what it says.
function New-StartupLine {
    param($Item)

    $Look = switch ($Item.state) {
        "ok"    { @{ Back = "#1E8E4E"; Fore = "#FFFFFF"; Mark = "$([char]0x2713)"; Text = "#5F5E5A" } }
        "warn"  { @{ Back = "#F2A30F"; Fore = "#1B1F24"; Mark = "!"; Text = "#1B1F24" } }
        "bad"   { @{ Back = "#D92D20"; Fore = "#FFFFFF"; Mark = "$([char]0x2715)"; Text = "#1B1F24" } }
        default { @{ Back = "#E4E2DB"; Fore = "#5F5E5A"; Mark = "$([char]0x2026)"; Text = "#5F5E5A" } }
    }

    $Grid = New-Object Windows.Controls.Grid
    $Grid.Margin = New-Object Windows.Thickness 0, 10, 0, 10
    foreach ($Width in 60, 190, 0) {
        $Column = New-Object Windows.Controls.ColumnDefinition
        if ($Width) { $Column.Width = New-Object Windows.GridLength $Width }
        $Grid.ColumnDefinitions.Add($Column)
    }

    $Mark = New-Object Windows.Controls.TextBlock
    $Mark.Text = $Look.Mark
    $Mark.FontSize = 22
    $Mark.FontWeight = "Bold"
    $Mark.FontFamily = New-Object Windows.Media.FontFamily "Segoe UI, Segoe UI Symbol"
    $Mark.Foreground = Get-Color $Look.Fore
    $Mark.HorizontalAlignment = "Center"
    $Mark.VerticalAlignment = "Center"
    $Round = New-Object Windows.Controls.Border
    $Round.Width = 40
    $Round.Height = 40
    $Round.CornerRadius = New-Object Windows.CornerRadius 20
    $Round.Background = Get-Color $Look.Back
    $Round.HorizontalAlignment = "Left"
    $Round.VerticalAlignment = "Center"
    $Round.Child = $Mark

    $Label = New-Object Windows.Controls.TextBlock
    $Label.Text = "$($Item.label)"
    $Label.FontSize = 24
    $Label.FontWeight = "SemiBold"
    $Label.Foreground = Get-Color "#1B1F24"
    $Label.VerticalAlignment = "Center"
    [Windows.Controls.Grid]::SetColumn($Label, 1)

    $Text = New-Object Windows.Controls.TextBlock
    $Text.Text = "$($Item.text)"
    $Text.FontSize = 22
    $Text.TextWrapping = "Wrap"
    $Text.Foreground = Get-Color $Look.Text
    $Text.VerticalAlignment = "Center"
    [Windows.Controls.Grid]::SetColumn($Text, 2)

    foreach ($Part in $Round, $Label, $Text) { $Grid.Children.Add($Part) | Out-Null }
    return $Grid
}

# A small graph: the value, a bar cut in zones (good in green), a marker where
# the booth stands and the limits under it.
function New-StartupGauge {
    param($Gauge)

    $Width = 178.0
    $Colors = @{ ok = "#8FD3A8"; warn = "#F6CE7E"; bad = "#F1A59E" }
    $Range = [double]$Gauge.max - [double]$Gauge.min
    $ToX = { param($Value) $Width * [Math]::Max(0.0, [Math]::Min(1.0, ([double]$Value - [double]$Gauge.min) / $Range)) }

    $Canvas = New-Object Windows.Controls.Canvas
    $Canvas.Width = $Width
    $Canvas.Height = 46
    $Put = {
        param($Element, [double]$Left, [double]$Top)
        [Windows.Controls.Canvas]::SetLeft($Element, $Left)
        [Windows.Controls.Canvas]::SetTop($Element, $Top)
        $Canvas.Children.Add($Element) | Out-Null
    }

    $From = 0.0
    $Zones = @($Gauge.zones)
    for ($i = 0; $i -lt $Zones.Count; $i++) {
        $To = & $ToX $Zones[$i].to
        $Last = $i -eq $Zones.Count - 1
        $Bar = New-Object Windows.Controls.Border
        # 2 px left between two zones.
        $Bar.Width = [Math]::Max(1.0, $To - $From - $(if ($Last) { 0 } else { 2 }))
        $Bar.Height = 10
        $Bar.Background = Get-Color $Colors["$($Zones[$i].state)"]
        $Left = $(if ($i -eq 0) { 4 } else { 0 })
        $Right = $(if ($Last) { 4 } else { 0 })
        $Bar.CornerRadius = New-Object Windows.CornerRadius $Left, $Right, $Right, $Left
        & $Put $Bar $From 10

        if (-not $Last) {
            $Limit = New-Object Windows.Controls.TextBlock
            $Limit.Text = "$($Zones[$i].to)"
            $Limit.FontSize = 13
            $Limit.Foreground = Get-Color "#5F5E5A"
            $Limit.Width = 40
            $Limit.TextAlignment = "Center"
            # Two limits too close to each other: only the second one is written.
            $Close = $i + 1 -lt $Zones.Count - 1 -and ((& $ToX $Zones[$i + 1].to) - $To) -lt 24
            if (-not $Close) { & $Put $Limit ([Math]::Max(-12.0, [Math]::Min($Width - 28, $To - 21))) 26 }
        }
        $From = $To
    }

    $Marker = New-Object Windows.Controls.Border
    $Marker.Width = 8
    $Marker.Height = 26
    $Marker.CornerRadius = New-Object Windows.CornerRadius 4
    $Marker.Background = Get-Color "#1B1F24"
    $Marker.BorderBrush = Get-Color "#FFFFFF"
    $Marker.BorderThickness = New-Object Windows.Thickness 1.5
    & $Put $Marker ([Math]::Max(0.0, [Math]::Min($Width - 8, (& $ToX $Gauge.number) - 4))) 2

    $Label = New-Object Windows.Controls.TextBlock
    $Label.Text = "$($Gauge.label)"
    $Label.FontSize = 16
    $Label.Foreground = Get-Color "#5F5E5A"
    $Value = New-Object Windows.Controls.TextBlock
    $Value.Text = "$($Gauge.value)$(if ($Gauge.state -eq "bad") { " !" })"
    $Value.FontSize = 28
    $Value.FontWeight = "SemiBold"
    $Value.Foreground = Get-Color $(if ($Gauge.state -eq "bad") { "#B42318" } else { "#1B1F24" })

    $Tile = New-Object Windows.Controls.StackPanel
    $Tile.Width = $Width
    $Tile.Margin = New-Object Windows.Thickness 0, 8, 20, 0
    foreach ($Part in $Label, $Value, $Canvas) { $Tile.Children.Add($Part) | Out-Null }
    return $Tile
}

function Close-Startup {
    if ($Startup.Id) {
        $Startup.ClosedId = $Startup.Id
        $Startup.Id = $null
        try {
            New-Item -ItemType Directory -Path (Split-Path $StartupClosedFile) -Force | Out-Null
            [PSCustomObject]@{ id = $Startup.ClosedId } | ConvertTo-Json | Set-Content -Path $StartupClosedFile -Encoding UTF8
        }
        catch { }
    }
    $StartupWindow.Hide()
}

# Returns $true while the panel is on screen: the problem popups wait, it says
# the same things.
function Update-Startup {
    $File = Get-Item $StartupFile -ErrorAction SilentlyContinue
    if (-not $File) {
        $Startup.Id = $null
        if ($StartupWindow.IsVisible) { $StartupWindow.Hide() }
        return $false
    }

    $Raw = $null
    try { $Raw = Get-Content -Path $StartupFile -Raw -ErrorAction Stop; $Panel = $Raw | ConvertFrom-Json } catch { return $StartupWindow.IsVisible }
    if (-not $Panel -or -not $Panel.id) { return $StartupWindow.IsVisible }
    if ($Panel.id -eq $Startup.ClosedId) { return $false }

    $New = $Panel.id -ne $Startup.Id
    if ($New) {
        # Left over from the last time the booth was on: the agent has not
        # written this power-on's panel yet.
        if ([Math]::Abs(((Get-Date) - $File.LastWriteTime).TotalMinutes) -gt 5) { return $false }
        $Startup.Id = $Panel.id
        $Startup.ShownAt = Get-Date
        $Startup.OkSince = $null
    }

    if ($Raw -ne $Startup.Raw -or $New) {
        $Startup.Raw = $Raw
        $StartupWindow.FindName("BoothText").Text = "$($Panel.booth)"
        $StartupWindow.FindName("HeadlineText").Text = "$($Panel.headline)"
        $StartupWindow.FindName("HeadlineText").Foreground = Get-Color $(switch ($Panel.state) { "ok" { "#17713D" } "bad" { "#B42318" } default { "#1B1F24" } })
        $StartupWindow.FindName("CheckedText").Text = "$($Panel.checked)"
        $StartupWindow.FindName("CloseButton").Content = "$($Panel.button)"
        $Lines = $StartupWindow.FindName("ItemsPanel").Children
        $Lines.Clear()
        foreach ($Item in @($Panel.items)) { $Lines.Add((New-StartupLine -Item $Item)) | Out-Null }
        # A graph that cannot be drawn must not cost the panel its lines.
        $Graphs = $StartupWindow.FindName("GaugesPanel").Children
        $Graphs.Clear()
        foreach ($Gauge in @($Panel.gauges | Where-Object { $_ })) { try { $Graphs.Add((New-StartupGauge -Gauge $Gauge)) | Out-Null } catch { } }
    }

    # Closes alone: a booth restarted during an event must not stay behind it.
    if ($Panel.state -eq "ok") { if (-not $Startup.OkSince) { $Startup.OkSince = Get-Date } } else { $Startup.OkSince = $null }
    $Left = [int]$Panel.closeAfter.problem - ((Get-Date) - $Startup.ShownAt).TotalSeconds
    if ($Startup.OkSince) { $Left = [Math]::Min($Left, [int]$Panel.closeAfter.ok - ((Get-Date) - $Startup.OkSince).TotalSeconds) }
    if ($Left -le 0) {
        Close-Startup
        return $false
    }
    $StartupWindow.FindName("ClosingText").Text = "$($Panel.closing)".Replace("{time}", ("{0}:{1:00}" -f [Math]::Floor([Math]::Ceiling($Left) / 60), ([Math]::Ceiling($Left) % 60)))

    if (-not $StartupWindow.IsVisible) {
        $StartupWindow.Show()
        $StartupWindow.Activate() | Out-Null
    }
    else {
        # Stay in front of LumaBooth, which opens meanwhile.
        $StartupWindow.Topmost = $false
        $StartupWindow.Topmost = $true
    }
    return $true
}

$StartupWindow.FindName("CloseButton").Add_Click({ Close-Startup })
$StartupWindow.Add_Closing({ $_.Cancel = $true; Close-Startup })

$State = @{
    ShownKey = $null
    # alert.json as last displayed: the agent rewrites it when the count of a
    # countdown alert changes (same "since"): content updated, not reopened.
    ShownRaw = $null
    Minimized = $false
    Slides = @()
    SlideIndex = -1
    ClipOk = $false
    ScriptTime = (Get-Item $PSCommandPath).LastWriteTimeUtc
    # Booth software launches (process ids) already maximized once.
    MaximizedPids = @{}
}

function Show-Badge {
    $Area = [System.Windows.SystemParameters]::WorkArea
    $Badge.Left = $Area.Right - $Badge.Width - 28
    $Badge.Top = $Area.Bottom - $Badge.Height - 28
    $Badge.Show()
}

$SlideTimer = New-Object Windows.Threading.DispatcherTimer
$SlideTimer.Interval = [TimeSpan]::FromSeconds(2.5)

function Show-NextSlide {
    if ($State.Slides.Count -eq 0) { return }
    $State.SlideIndex = ($State.SlideIndex + 1) % $State.Slides.Count
    $Slide = $State.Slides[$State.SlideIndex]

    $Bitmap = New-Object Windows.Media.Imaging.BitmapImage
    $Bitmap.BeginInit()
    $Bitmap.CacheOption = [Windows.Media.Imaging.BitmapCacheOption]::OnLoad
    $Bitmap.UriSource = New-Object Uri "$AgentDir\popup-$($Slide.image)"
    $Bitmap.EndInit()
    $Window.FindName("SlideImage").Source = $Bitmap
    $Window.FindName("SlideCaption").Text = "$($Slide.caption)"
}

$SlideTimer.Add_Tick({ try { Show-NextSlide } catch { } })

# Loop the clip; if it cannot be played (no video codec...), show the slides.
$Window.FindName("ClipPlayer").Add_MediaEnded({
    $Window.FindName("ClipPlayer").Position = [TimeSpan]::Zero
    $Window.FindName("ClipPlayer").Play()
})
$Window.FindName("ClipPlayer").Add_MediaFailed({
    $State.ClipOk = $false
    $Window.FindName("ClipPanel").Visibility = "Collapsed"
    if ($State.Slides.Count -gt 0) {
        Show-NextSlide
        $Window.FindName("SlidesPanel").Visibility = "Visible"
        $SlideTimer.Start()
    }
})

function Show-Alert {
    param($Alert, [switch]$Update)

    $Window.FindName("BadgeText").Text = $Alert.badge

    # "critical" (booth cannot take photos, e.g. camera off): red, not the
    # orange of the printer warnings, also for the minimized badge.
    $Critical = $Alert.severity -eq "critical"
    $Brush = { param($Color) New-Object Windows.Media.SolidColorBrush ([Windows.Media.ColorConverter]::ConvertFromString($Color)) }
    $Window.FindName("Card").BorderThickness = New-Object Windows.Thickness $(if ($Critical) { 8 } else { 0 })
    $Window.FindName("BadgeBorder").Background = & $Brush $(if ($Critical) { "#FDE3E1" } else { "#FAEEDA" })
    $Window.FindName("BadgeText").Foreground = & $Brush $(if ($Critical) { "#B42318" } else { "#854F0B" })
    $Window.FindName("BadgeText").FontWeight = $(if ($Critical) { "Bold" } else { "Normal" })
    $Window.FindName("TitleText").Foreground = & $Brush $(if ($Critical) { "#B42318" } else { "#1B1F24" })
    $Badge.FindName("ReopenButton").Background = & $Brush $(if ($Critical) { "#E5484D" } else { "#F2A30F" })

    # Countdown alert (few prints left): the count instead of the "!", in a
    # calm sand badge, not bold (not a problem yet). The ControlTemplate's
    # named parts are only reachable from the template.
    $Reopen = $Badge.FindName("ReopenButton")
    $Reopen.ApplyTemplate() | Out-Null
    $Mark = $Reopen.Template.FindName("BadgeMark", $Reopen)
    $Ring = $Reopen.Template.FindName("BadgeRing", $Reopen)
    $Countdown = $null -ne $Alert.count
    if ($Ring) { $Ring.Fill = & $Brush $(if ($Countdown) { "#B89A66" } else { "#1B1F24" }) }
    if ($Countdown) { $Reopen.Background = & $Brush "#E9D8B4" }
    if ($Mark) {
        $Mark.Text = if ($Countdown) { "$($Alert.count)" } else { "!" }
        $Mark.FontWeight = if ($Countdown) { "Normal" } else { "Black" }
        $Mark.Foreground = & $Brush $(if ($Countdown) { "#6B5530" } else { "#1B1F24" })
    }
    $Window.FindName("TitleText").Text = $Alert.title
    $Window.FindName("MessageText").Text = $Alert.message
    $Window.FindName("DetailText").Text = $Alert.detail
    $Window.FindName("QrCaptionText").Text = $Alert.qrCaption

    # Booth / printer / error code, read out by the client when calling support.
    $Info = $Window.FindName("InfoText")
    $Info.Text = "$($Alert.info)"
    $Info.Visibility = if ($Alert.info) { "Visible" } else { "Collapsed" }

    # Video loop (e.g. loading the paper), else the slideshow below.
    $Player = $Window.FindName("ClipPlayer")
    $ClipFile = if ($Alert.clip -and "$($Alert.clip.name)" -match '^[a-z0-9-]+\.mp4$') { "$AgentDir\popup-$($Alert.clip.name)" } else { $null }
    $State.ClipOk = [bool]($ClipFile -and (Test-Path $ClipFile))
    if ($State.ClipOk) {
        $Player.Source = New-Object Uri $ClipFile
        $Window.FindName("ClipCaption").Text = "$($Alert.clip.caption)"
        $Window.FindName("ClipPanel").Visibility = "Visible"
        $Player.Position = [TimeSpan]::Zero
        $Player.Play()
    }
    else {
        $Player.Stop()
        $Window.FindName("ClipPanel").Visibility = "Collapsed"
    }

    # Slideshow (e.g. how to load the paper): images saved by the agent.
    $State.Slides = @(@($Alert.slides) | Where-Object { $_ -and $_.image -match '^[a-z0-9-]+\.jpg$' -and (Test-Path "$AgentDir\popup-$($_.image)") })
    $State.SlideIndex = -1
    if (-not $State.ClipOk -and $State.Slides.Count -gt 0) {
        Show-NextSlide
        $Window.FindName("SlidesPanel").Visibility = "Visible"
        $SlideTimer.Start()
    }
    else {
        $SlideTimer.Stop()
        $Window.FindName("SlidesPanel").Visibility = "Collapsed"
    }

    $QrPath = "$AgentDir\$($Alert.qrFile)"
    if ($Alert.qrFile -and (Test-Path $QrPath)) {
        # OnLoad + IgnoreImageCache: read the file now and do not lock it.
        $Bitmap = New-Object Windows.Media.Imaging.BitmapImage
        $Bitmap.BeginInit()
        $Bitmap.CacheOption = [Windows.Media.Imaging.BitmapCacheOption]::OnLoad
        $Bitmap.CreateOptions = [Windows.Media.Imaging.BitmapCreateOptions]::IgnoreImageCache
        $Bitmap.UriSource = New-Object Uri $QrPath
        $Bitmap.EndInit()
        $Window.FindName("QrImage").Source = $Bitmap
        $Window.FindName("QrPanel").Visibility = "Visible"
    }
    else {
        # Alert without a procedure video (open cover, other printer errors).
        $Window.FindName("QrPanel").Visibility = "Collapsed"
    }

    $State.ShownKey = "$($Alert.id)|$($Alert.since)"

    # Same problem, new content (count): keep what is on screen as it is.
    if ($Update) {
        if ($State.Minimized) { $Player.Pause() }
        return
    }

    # Countdown alert: badge only, the popup opens when it is tapped.
    if ($Alert.minimized) {
        Minimize-Alert
        return
    }

    $State.Minimized = $false

    $Badge.Hide()
    $Window.Show()
    $Window.Activate() | Out-Null
}

function Hide-All {
    $State.ShownKey = $null
    $State.ShownRaw = $null
    $State.Minimized = $false
    if ($Window.IsVisible) { $Window.Hide() }
    if ($Badge.IsVisible) { $Badge.Hide() }
    $Window.FindName("ClipPlayer").Stop()
    $SlideTimer.Stop()
}

# OK: minimize to the "!" badge until the problem is solved.
function Minimize-Alert {
    $State.Minimized = $true
    $Window.Hide()
    $Window.FindName("ClipPlayer").Pause()
    Show-Badge
}

# dslrBooth / LumaBooth window state for the dashboard: the agent runs in
# session 0 and cannot see this session's windows, so tell it (every 3 s).
# Once per launch of the booth software, if its window opens "windowed" during
# its first minute, it is maximized (it ignores the shortcut's "Maximized").
# Never again for that launch: the operator must be able to resize it.
$BoothWindowFile = "$env:PUBLIC\PhotoboothAgent\booth-window.json"

Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices;
public static class BoothWindow {
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
    [StructLayout(LayoutKind.Sequential)] public struct MONITORINFO { public int Size; public RECT Monitor; public RECT Work; public int Flags; }
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int i);
    [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr h, int flags);
    [DllImport("user32.dll")] static extern bool GetMonitorInfo(IntPtr m, ref MONITORINFO info);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
    public static void Maximize(IntPtr h) { ShowWindow(h, 3); }
    public static string State(IntPtr h) {
        if (h == IntPtr.Zero || !IsWindowVisible(h)) return "hidden";
        if (IsIconic(h)) return "minimized";
        RECT r; GetWindowRect(h, out r);
        MONITORINFO mi = new MONITORINFO(); mi.Size = Marshal.SizeOf(mi);
        GetMonitorInfo(MonitorFromWindow(h, 2), ref mi);
        bool caption = (GetWindowLong(h, -16) & 0x00C00000) == 0x00C00000;
        if (!caption && r.L <= mi.Monitor.L && r.T <= mi.Monitor.T && r.R >= mi.Monitor.R && r.B >= mi.Monitor.B) return "fullscreen";
        if (IsZoomed(h)) return "maximized";
        return "normal";
    }
}
"@

function Save-BoothWindow {
    $Apps = @(Get-Process -ErrorAction SilentlyContinue |
        Where-Object { $_.ProcessName -match '^(dslrBooth|LumaBooth)' -and $_.MainWindowHandle -ne 0 } |
        ForEach-Object {
            $WindowState = [BoothWindow]::State($_.MainWindowHandle)

            $Age = try { ((Get-Date) - $_.StartTime).TotalSeconds } catch { 999 }
            if ($WindowState -eq "normal" -and $Age -lt 60 -and -not $State.MaximizedPids.ContainsKey($_.Id)) {
                $State.MaximizedPids[$_.Id] = $true
                [BoothWindow]::Maximize($_.MainWindowHandle)
                $WindowState = [BoothWindow]::State($_.MainWindowHandle)
            }

            [PSCustomObject]@{
                app   = $(if ($_.ProcessName -match '^dslrBooth') { "dslrBooth" } else { "LumaBooth" })
                state = $WindowState
            }
        })

    New-Item -ItemType Directory -Path (Split-Path $BoothWindowFile) -Force | Out-Null
    [PSCustomObject]@{ at = (Get-Date).ToUniversalTime().ToString("o"); user = $env:USERNAME; windows = $Apps } |
        ConvertTo-Json -Depth 3 | Set-Content -Path $BoothWindowFile -Encoding UTF8
}

$WindowTimer = New-Object Windows.Threading.DispatcherTimer
$WindowTimer.Interval = [TimeSpan]::FromSeconds(3)
$WindowTimer.Add_Tick({ try { Save-BoothWindow } catch { } })
$WindowTimer.Start()
try { Save-BoothWindow } catch { }

$Window.FindName("OkButton").Add_Click({ Minimize-Alert })

# Alt+F4 behaves like OK (a closed WPF window could not be shown again).
$Window.Add_Closing({ $_.Cancel = $true; Minimize-Alert })
$Badge.Add_Closing({ $_.Cancel = $true })

$Badge.FindName("ReopenButton").Add_Click({
    $State.Minimized = $false
    $Badge.Hide()
    $Window.Show()
    if ($State.ClipOk) { $Window.FindName("ClipPlayer").Play() }
    $Window.Activate() | Out-Null
})

$Timer = New-Object Windows.Threading.DispatcherTimer
$Timer.Interval = [TimeSpan]::FromSeconds(3)
$Timer.Add_Tick({
    try {
        # Updated by the agent's self-update: restart on the new version.
        if ((Get-Item $PSCommandPath).LastWriteTimeUtc -ne $State.ScriptTime) {
            $Mutex.ReleaseMutex()
            $Mutex.Dispose()
            Start-Process powershell.exe -WindowStyle Hidden -ArgumentList "-NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$PSCommandPath`" -AgentDir `"$AgentDir`""
            $Window.Dispatcher.InvokeShutdown()
            return
        }

        if (Update-Startup) {
            if ($State.ShownKey) { Hide-All }
            return
        }

        $Alert = $null
        $Raw = $null
        if (Test-Path $AlertFile) {
            $Raw = Get-Content -Path $AlertFile -Raw -ErrorAction Stop
            $Alert = $Raw | ConvertFrom-Json
        }

        # Printer is fine again: popup and badge go away.
        if (-not $Alert) {
            Hide-All
            return
        }

        # A new problem (e.g. paper end -> jam): full popup, even if minimized
        # (countdown alerts: badge only).
        if ("$($Alert.id)|$($Alert.since)" -ne $State.ShownKey) {
            Show-Alert -Alert $Alert
            $State.ShownRaw = $Raw
            return
        }

        # Same problem, updated content (prints left): refreshed in place.
        if ($Raw -ne $State.ShownRaw) {
            Show-Alert -Alert $Alert -Update
            $State.ShownRaw = $Raw
        }

        # Stay in front of dslrBooth, which may grab the foreground.
        if ($State.Minimized) {
            if (-not $Badge.IsVisible) { Show-Badge }
            $Badge.Topmost = $false
            $Badge.Topmost = $true
        }
        elseif ($Window.IsVisible) {
            $Window.Topmost = $false
            $Window.Topmost = $true
        }
    }
    catch {
        # Alert file being rewritten: try again on the next tick.
    }
})
$Timer.Start()

[Windows.Threading.Dispatcher]::Run()
