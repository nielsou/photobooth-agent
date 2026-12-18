# Photobooth Agent

Windows agent that monitors each photobooth, plus a Vercel API and dashboard that
show the latest status of every booth.

```
booth (agent.ps1)
  ├─ every 60 s: writes C:\ProgramData\PhotoboothAgent\status.json
  └─ on a change, or every 5 min: POST /api/heartbeat ──► Vercel ──► Redis (latest status per booth)
                                          ▲
dashboard (public/) ── GET /api/booths ───┘
```

This repository is public. **No secret is ever committed**: tokens live in Vercel
environment variables and, on each booth, in `C:\ProgramData\PhotoboothAgent\config.json`
(readable only by SYSTEM and Administrators).

## Layout

| Path | Role |
| --- | --- |
| `agent/agent.ps1` | Windows agent, runs as SYSTEM at startup, checks itself every 60 s, heartbeat on a change or every 5 min |
| `installer/install.ps1` | Installs/updates the agent, writes `config.json`, creates the startup task |
| `VERSION` | Agent version downloaded by the installer |
| `api/heartbeat.js` | `POST` — receives a booth's `status.json`; `GET` — checks a code (auth: `DASHBOARD_TOKEN`) |
| `api/booths.js` | `GET` — latest status of every booth; `DELETE ?id=` — forget a booth (auth: `DASHBOARD_TOKEN`) |
| `api/history.js` | `GET` — when each booth was on (auth: `DASHBOARD_TOKEN`) |
| `lib/` | Shared code for the API (auth, Redis storage) |
| `public/` | Static dashboard |

The booth ID is `$env:COMPUTERNAME`. A booth is shown offline after 8 min.

What the booths send is kept low on purpose, the Vercel plan being limited in computing
time (agent >= 1.67.0). A booth looks at itself every minute but reports only when
something the team must know changes (`Get-StatusSignature`: a printer error, the camera,
LumaBooth closed, the lights...), every 5 min otherwise, and every minute around a problem
so that the alerts go out on time (`Test-ReportDue`). Prints left and print jobs follow
with the next report. The answer to a heartbeat says which commit is deployed and whether
the booth's configuration may have changed, so it no longer asks for either. A setting
changed in the dashboard therefore reaches the booth within about 5 min.

## Vercel setup (once)

Already done for project `photobooth-agent` (team "Niels' projects"), kept here for reference.

1. Import `nielsou/photobooth-agent` in Vercel (framework preset: **Other**, no build command).
   Every push to `main` then redeploys automatically.
2. **Storage** → connect a Redis database to the project (currently `redis-lime-mountain`).
   This adds `REDIS_URL`. Data lives in the hash `photobooth:booths`.
3. **Settings → Environment Variables**, add `DASHBOARD_TOKEN` (Production, type
   Sensitive): the single password used for the dashboard **and** as the booths'
   installation code. Dashboard and heartbeat share a per-IP lockout (5 wrong codes,
   then 1 hour blocked).
4. Redeploy so the new variables are picked up.

See `.env.example` for the variable names (no values).

## Booth install / update

Double-click `installer\install.cmd` on the booth, or run in PowerShell (it elevates itself):

```powershell
.\install.ps1 -AgentToken "<dashboard password>"
```

`-ApiUrl` defaults to the production dashboard. Without `-AgentToken`, the installer
reuses the existing `config.json` or asks for the installation code (the dashboard
password). Every code is checked with the dashboard before being saved; a stored code
that is now refused is asked again. Leaving it empty keeps the agent local-only.

The agent logs to `C:\ProgramData\PhotoboothAgent\logs\agent.log`
(`Remote heartbeat sent` / `Remote heartbeat error: ...`), rotated at 5 MB.

On power-on (real Windows startup, or resume after a Fast Startup shutdown/sleep,
detected as a > 10 min gap between two loop turns), the agent removes print jobs
older than 2 hours from every queue, so leftovers from a previous event are not
printed at the next one. Recent jobs are kept. Restarting the agent alone (e.g. a
self-update) does not purge.

### Paper-out popup (Signature booths)

When the DNP printer reports paper end (1100), ribbon end (1200) or no prints left,
the agent writes `alert.json`; `popup.ps1`, started at every logon by the
"Photobooth Agent Popup" task in the user's session, shows a fullscreen,
always-on-top popup over dslrBooth ("Appelez votre référent événement" + QR code
to the procedure video). "OK" hides it for `snoozeMinutes`; it disappears once
the printer is fine again. The agent (SYSTEM) creates the task and downloads
`popup.ps1` itself when they are missing, and restarts the helper if needed
(agent >= 1.74.0: also when the helper stopped by itself, at most every 2 min; a helper
restarting after an update waits up to 15 s for the old one to let go instead of quitting).
Texts, link and snooze live in `api/booth-config.js`
per booth type (only Signature for now); the agent fetches them when they change.

A popup goes away within about 5 s of its problem being fixed (agent >= 1.68.0,
`Clear-FixedAlert`): while one is up, the agent checks its cause again every 5 s
(the camera, or the printer's status code, never while a job is being sent) and
removes it once fixed, then runs its heartbeat at once so the dashboard learns it
too. Before, it waited for the next heartbeat and the printer's 60 s cache, up to
two minutes. A new or changed problem still waits for the heartbeat.

Low paper (agent >= 1.44.0, alert `paperLow` with `whenLow: 9`): from 9 prints
left down to 1, with no printer error, no popup opens; the bottom-right badge
shows the count instead of the "!" and is updated as prints go out (the agent
rewrites `alert.json` with the same `since`, so the popup only refreshes).
Tapping it opens "Plus que N photos à imprimer" ("Contactez votre référent pour
procéder au changement du papier", or on Cinebooth 150, whose paper is not
reloaded, "vous pourrez toujours faire des photos numériques"). At 0 the usual
paper popup opens in full; any printer error takes precedence.

Cinebooth 150: the end of the kit (1100 or 1200) is no problem, only the badge "Impressions
terminées". Agent >= 1.73.0: with more than 9 prints left (`maxLeft`) the paper or the ribbon
is broken, and "Problème de papier ou de ruban" shows instead of telling the guests that all
their prints are used up.

### Panel at power-on

Booths only, agent >= 1.69.0: once per power-on (Windows start, or resume after > 10 min
off), a panel tells the person installing the booth what is ready and what is not:
printer (and prints left), camera, lights box, internet, LumaBooth. The agent keeps
`startup.json` up to date (every 5 s while something is missing, else 15 s, and between
two setup steps), so a line turns green once its cable is plugged in. Nothing is called
missing in the first 90 s (3 min for LumaBooth): it may only be starting.

`popup.ps1` shows it over LumaBooth and holds the problem popups meanwhile. "OK" closes
it; it also closes alone 2 min after all is well, or after 10 min, so that a booth
restarted during an event does not stay behind it. Its id is then written in
`%PUBLIC%\PhotoboothAgent\startup-closed.json`: not shown again until the next power-on,
even if the agent or the helper restarts. Texts and delays: `STARTUP_CHECKS` in
`lib/printer-alerts.js`, kept on the booth in `startup-config.json` so the panel also works
without internet.

Agent >= 1.71.0: an "Ordinateur" line with what the dashboard's "Santé PC" column calls wrong
(same `HEALTH_LIMITS`, except a processor below LumaBooth's specs: nothing to do on site), and
small graphs (`startupGauges`) of where the booth stands: prints left, room on the disk,
memory, disk temperature.

It also says whether to change the paper (`STARTUP_PAPER`): red under 150 prints left
(under 100 on a Cinebooth 150), orange "depending on the number of guests" from 150 to 300
(not on a Cinebooth 150).

### PC health

Agent >= 1.70.0, `health` in the heartbeat, read every 10 min: room left on the disk, its
wear and temperature, memory, processor load, and over 30 days the blue screens, power
losses, disk errors and crashes of LumaBooth / dslrBooth (Windows event logs). The
"Santé PC" column says OK or only what is wrong; the figures are in the tooltip. On booths
it also compares the PC with what LumaBooth asks for ([hardware requirements](https://support.lumasoft.co/en/articles/12831588-lumabooth-for-windows-dslrbooth-hardware-requirements):
Core i5 9th generation or Ryzen 5, four cores, 8 GB; no Celeron, Pentium, Atom, N95).
Power losses are only told: booths are unplugged all the time. No processor temperature:
the only one Windows has on these mini PCs is stuck at 20 °C.

### Printer temperature and humidity

Agent >= 1.70.0, `dnpDevices[].sensors`: the printer's own sensors (`INFO SENSOR`, Gutenprint
dnpds40: HDT head, MDT media, HMD humidity), with every heartbeat since 1.75.0 (every 5 min
before) and only from a printer at rest. Sent
as the printer gives them: raw sensor counts (SIGNATURE-11 on 2026-12-17: head 132, media 98,
humidity 112), neither °C nor %, and no conversion is published. Only told in the "Santé PC"
tooltip. The Citizen CZ-01 has no humidity sensor (0).
Kept 30 days by the server (`lib/sensor-history.js`, hash `photobooth:sensors`, `/api/sensors`):
one reading every 30 min, always the last one before an error starts, and both sides of a
change of verdict (the last reading before, the first after: they bound the printer's own
threshold, e.g. "media too cold" between MDT 90 and 92), with every
figure the printer gives (PJM, PED, HDV... meanings unknown). Shown as curves under a booth
opened in the Historique tab, and in Stats next to each jam or printer fault (codes >= 1300)
with the booth's usual value. What the printer itself finds
abnormal comes as status codes 500, 2500 and 2600.
A printer that does not answer is not asked again before the agent restarts.

Agent >= 1.72.0, `sensors.verdict`: what a DS620 (firmware >= 1.20) itself thinks of the heat
and humidity (`INFO PANORAMA_PRINT`: would it take a panorama?). Its limits are not
documented and may be stricter than for a photo: shown in "Santé PC" only (media too cold,
air too humid; a hot head in the tooltip), neither on the booth nor by WhatsApp.

### History: when a booth was on

`lib/history.js`, fed by every heartbeat and kept 90 days (hash `photobooth:history`),
shown in the dashboard's Historique tab (`/api/history`). A silence longer than 10 min is
either "off" or "on without internet": LumaBooth starts with the PC, so if the one
running after the silence was already running before it, the PC never stopped. (A booth
whose LumaBooth was restarted during an internet outage therefore shows as off.)

The errors met meanwhile are kept too (camera missing, printer codes >= 1000, no paper
left): the red at the bottom of the strips, the list under each day, and the time problems
take to be solved (Stats tab: errors less than 5 min apart are one problem; one the booth
was switched off with is counted apart).

The same record says since when the printer has been showing its current status
("Capot ouvert (1000) depuis 12 min"); "au moins" when it was already there the first
time the booth reported.

### Alerts to the team (email + WhatsApp)

`lib/booth-alerts.js`: when a heartbeat says the booth is showing a problem popup
(`printerAlert`: paper jam, no paper, camera missing...) and it lasts (1 to 10 min
depending on the problem, `ALERT_RULES`), `/api/heartbeat` sends one WhatsApp message
through Twilio, to each referent in `ALERT_WHATSAPP_TO`. The first 5 min
after the booth is switched on (or LumaBooth started) do not count, the camera is being
turned on. Low paper, and the end of the
roll on Cinebooth 150 (not reloaded), are never sent. A second
message says when a problem that was sent is over ("RÉGLÉ - Bourrage papier, au bout de
12 min"): seen working for 2 min, LumaBooth open, the camera or the printer answering. A
booth that goes off or whose LumaBooth closes says nothing, and after an hour it is
dropped. The same problem is sent again if it comes back after that message, or more
than 10 min after it was last seen. One number refusing the
message does not stop the others; all of them refusing is retried at the next
heartbeat, five times.

**Stolen booth** (`lib/stolen-booths.js`): "Volée" on an offline booth's row marks it. From
then on the same people get a message as soon as it reports: at each power-on, and when its
address changes (30 min apart at least). Its internet address, network name and times are
kept in Redis (hash `photobooth:stolen`, the last 200 connections, listed over its badge),
until "Retrouvée" erases them. Nothing is seen while the booth has no internet or once its
Windows is wiped. Its other alerts are not sent meanwhile. Nothing sent
to the booth tells it is marked. `PATCH /api/booths` takes `tell`, the last 4 digits of the
referents to tell; the dashboard's button tells them all.

It goes to a fixed list, not to the driver of the event: finding them means reading the
Prod sheet from the server, which is a Google service account, its key and a Sheets
client for a name. The referents know which booth is where.

Nothing here is secret: the five values live in Vercel's environment variables
(`TWILIO_SID`, `TWILIO_TOKEN`, `TWILIO_WHATSAPP_FROM`,
`TWILIO_ALERT_CONTENT_SID`, `ALERT_WHATSAPP_TO`) and the alerts stay off until all
five are set. The dashboard says so in red while one is missing.

**WhatsApp refuses free text to someone who has not written to that number within
24 h**, and a referent never writes to the booths' number. So the alert goes out as
the house template, the one the delivery reminders already use:

> Bonjour,
> {{1}}
> L'équipe Photobooth Paris

Everything the alert has to say is that single variable, and it cannot hold a line
break -- which is why the reminders join their lines with ` - ` and this does the
same:

> Photobooth A7 (Cinebooth 150) : BOURRAGE PAPIER - code 12, bourrage - Depuis 8 min,
> personne n'est intervenu

Twilio answers `63016` when the template is missing or not approved, `63007` when the
sender is wrong; the code reports the number and the message as they come.

The install folder is writable only by SYSTEM and Administrators (the agent runs as
SYSTEM, so a user-writable script would be a privilege escalation).

## Releasing a new agent version

The agent updates itself: every 5 minutes it compares `VERSION` on `main` with its own,
downloads `agent/agent.ps1` from that exact commit, checks it parses, replaces itself and
restarts (no reboot, no installer). So for every agent change:

1. Bump `VERSION` (e.g. `1.4.0` → `1.5.0`) in the same commit as the agent change.
2. Push to `main`. Booths pick it up within `$UpdateCheckInterval` (5 min; set it to 15 s while testing) once Vercel has deployed (they read the deployed commit from `/api/version`, not from the rate-limited GitHub API); the dashboard shows each
   booth's agent version.

Anyone who can push to `main` controls the code run as SYSTEM on every booth: keep
push access restricted.

## Checks

Before pushing a dashboard change: `node scripts/check-dashboard.mjs` (renders the whole
dashboard in a fake DOM with realistic data and fails on any runtime error). Before
changing when the agent reports: `powershell -NoProfile -ExecutionPolicy Bypass -File scripts\check-agent.ps1`.

## API

```
POST /api/heartbeat
Authorization: Bearer <DASHBOARD_TOKEN>
Content-Type: application/json

{ "boothId": "BOOTH-01", "agentVersion": "1.2.0", "internet": true, "spooler": "Running", "printers": [...], "timestamp": "..." }
```

```
GET /api/booths
Authorization: Bearer <DASHBOARD_TOKEN>

{ "serverTime": "...", "offlineAfterSeconds": 480,
  "booths": [ { "boothId": "BOOTH-01", "receivedAt": "...", "ageSeconds": 12, "online": true, "status": { ... } } ] }
```

## Changing the password

Change `DASHBOARD_TOKEN` in Vercel and redeploy. The dashboard asks for the new one;
each booth must re-run the installer (it sees the old code is refused and asks again).

### Fonts

Fonts used by the booth templates live in a Google Drive folder shared "anyone with
the link" (id in `api/fonts.js`). `/api/fonts` lists it (sub-folders included,
`.ttf/.otf/.ttc/.zip`); the agent downloads what is missing straight from Google and
installs it for all users (`C:\Windows\Fonts` + HKLM registry), once per power-on
(boot or resume). Add a font to the folder and every booth gets it at its next start. Apps already running (e.g.
dslrBooth) only see new fonts after a restart.

A font file already in `C:\Windows\Fonts` is never overwritten (Windows keeps it
locked, and system fonts such as `gabriola.ttf` or `cour.ttf` belong to
TrustedInstaller): the same file is only registered, a different one is replaced only
when Windows lets it. A registry entry belonging to another file (e.g. the system's
`Palatino Linotype (TrueType)` = `pala.ttf`) is never taken over: ours gets its own
name. Each failure is reported with its reason (`fonts.errors`, dashboard tooltip) and
retried every hour (agent >= 1.39.0).

Template fonts (agent >= 1.53.0): every 10 minutes the agent reads the `FontName` of
every dslrBooth / LumaBooth template on the PC (`AppData\Roaming\*Booth\Templates\<id>\template.xml`,
all profiles) and reports those no installed font provides (`templateFonts`, newest
templates first). Same rule as dslrBooth itself (`TemplateManager` in `dslrBooth.Core.dll`):
the WPF family name must match exactly, case included, so `HelveticaNeue` is *not*
provided by a font whose family is `Helvetica Neue`. Installed fonts are read from the
files (`C:\Windows\Fonts` + each profile's own fonts), so a font just installed counts
at once. The dashboard shows it red when a template saved in the last 30 days needs it,
a warning badge when only old templates do.

### Firewall (fotoShare)

LumaBooth / dslrBooth serve the fotoShare app over the local network and check the
Windows firewall at start (`WebServer` in `dslrBooth.exe`): unless a profile is
disabled, an inbound, enabled, allow rule named `<App>.exe` or `<App>` must cover the
active profile, otherwise they ask on the booth screen, and "Oui" needs an admin. A
client's Wi-Fi is usually filed as Public while the rule Windows made at the first
launch covers one profile only. Every 10 minutes (agent >= 1.54.0) the agent sets
those rules to allow the installed exe on every profile, creates `<App>.exe` when there
is none, and disables enabled inbound block rules for the exe (Windows makes one when
its own prompt is cancelled; a block always wins). Reported in `firewall.apps` (not on the dashboard).

### Printer drivers

`lib/printer-alerts.js` (`PRINTER_DRIVERS`) lists the printer drivers each booth type
needs (Signature and Cinebooth Illimité: DNP DP-DS620). A booth missing one downloads the vendor zip from
Google Drive, and installs it with `pnputil` only if the zip's SHA-256 is the expected
one and its catalog is validly signed by the vendor; the dashboard shows the result.
To ship a new driver version, upload the zip and update its Drive id and SHA-256.
The Citizen CZ-01 driver (Cinebooth 150) is installed the same way. Citizen ships
an unsigned InstallShield setup, but the driver package inside it is signed by
CITIZEN SYSTEMS JAPAN: `public/drivers/citizen-cz01-1.0.1.1.zip` is that package
(extracted from `setup_x64.exe` -> MSI -> `Data1.cab`, with the MSI's x64 folder
layout), served by the dashboard itself.

A printer plugged in **before** its driver was installed gets no print queue: Windows
already gave up on the device and does not retry by itself. Each printer driver
entry has the `hardwareId` of its INF (DP-DS620: `USBPRINT\Dai_Nippon_Printing_C84D`,
the only one in `DPDS620.inf`). The agent reports the USB printers Windows sees
(`printerDevices`: hardware IDs, USB port, problem code) and, per driver, whether its
printer is plugged in and has a queue (`printerSetup`). A matching printer without a
queue is repaired at most every 15 min: `pnputil /scan-devices`, then if still nothing
`Add-Printer` on its USB port (`printerRepair`). A plugged-in printer that matches no
driver (another DNP model) is shown as "non reconnue" with its hardware IDs. The
`hardwareId` lives server-side: fixing it needs no agent release.

Seen on PRO-31 (DS620): the USB device was there (`usbprint`, DNP queries answered)
but Windows had never created its `USBPRINT\...` node, so there was no USB port and
nothing to repair. When a driver entry also has the `usbId` of its USB device
(DP-DS620: `VID_1452&PID_8B01`) and no USBPRINT node matches, the agent restarts that
USB device once per agent run (`pnputil /restart-device`, the software equivalent of
unplugging it), then carries on with the repair above. Each such printer's USB node,
its children and every USBPRINT node Windows ever created are reported in
`printerSetup[].usb` (agent >= 1.40.0).

### Screens

A booth has one screen. The agent reports the screens Windows has connected
(`displays.monitors`: EDID maker, model, serial, and connection: HDMI, DisplayPort,
Indirect for a virtual one) and the display adapters (`displays.adapters`), re-read
every 5 min (agent >= 1.41.0). The dashboard shows a line only when something is off:
the same screen seen twice (HDMI + USB-C cables), several screens, or a virtual display
driver left by remote-control software. Each input of a screen has its own EDID: on
PRO-31 one Realtek "FHD" touchscreen showed up as RTK0156 on USB-C (DisplayPort) and
RTK1850 on HDMI, with different serials, so "same screen" means same maker and model.

### Booth setup at power-on

Booth config (type, popups), printer drivers and fonts are applied once per power-on
(Windows startup, or resume after > 10 min off/asleep), right after the first
heartbeat. They are retried every 5 min only while the dashboard or Drive cannot be
reached. A booth without a type keeps checking its config hourly, so assigning its
type in the dashboard applies right away (popups, drivers).

### Welcome video

`START_SCREEN_VIDEO` (`lib/printer-alerts.js`): the "touch to start" video on Google
Drive, with its SHA-256. At power-on the agent puts it where the booth software
expects it: LumaBooth if installed (`<install folder>\content\VirtualAttendant\<voice
pack>\photoboothparisvideo.mp4`), dslrBooth otherwise (each user's
`AppData\Roaming\dslrBooth\Assets\VirtualAttendant\photoboothparis-ONETOUCH 3.0.mp4`,
asset id `photoboothparis` used by event_generator). It is cached under
`C:\ProgramData\PhotoboothAgent\media`, so a software update wiping it is fixed at the
next power-on without downloading again. A copy refused because the file is in use
(the booth software already playing it) is retried every 15 minutes. To change the
video: upload it to Drive and update its id, SHA-256 and size.

Since 1.50.0 the LumaBooth folder comes from `Find-BoothExe`, not from the application's
name. Until then the agent looked for a folder whose name contained "Luma": on
CINEBOOTH-26 and -27, where the dslrBooth installer put LumaBooth in `Program
Files\dslrBooth`, it found none, fell back to the dslrBooth profile and copied the video
to `AppData\Roaming\dslrBooth\Assets`, which LumaBooth never reads. Those booths had no
welcome video at all and the dashboard showed the check **green**, because the copy did
succeed -- just in the wrong place. The agent now installs into the `Audio - American
Female` voice pack when it is there, into every installed pack when it is not (the event
chooses one), and reports the voice folder and the packs found
(`startScreenVideo.folder` / `.voices`). The dashboard also turns the check red when the
video was installed for an application the booth does not run.

Since 1.59.0 the agent also notices when that folder *moves*. The video is installed
once and the result is recorded; upgrading a booth from dslrBooth 7 to LumaBooth 8
changes the folder, while the recorded install still points at the old one -- still
present, still reported fine. A7 was upgraded on 2026-12-09 and silently lost its
welcome video that way. Every 15 minutes the agent now compares the folders it wants
with the ones it installed into, and installs again when they differ.

### Event settings

`BOOTH_SETTINGS` (`lib/printer-alerts.js`), served in `boothSettings` to every booth,
the mother station included: settings the booth software must have but does not get
from the event it downloads. They belong to the events, not to the machine, and the
mother station downloads the same events.
The agent writes them into the event files on the booth itself, every five seconds,
so an event downloaded from the account is put right before anyone opens it.

LumaBooth 8 keeps each downloaded event in `AppData\Roaming\dslrBooth\EventSettings\`
as `<firebase id>.lcfg` -- the folder is still called dslrBooth because upgrading in
place keeps the old name. The dslrBooth 7 folder beside it (`Settings\`,
`<id>-<event name>.lcfg`) is not read: the fleet runs LumaBooth only (2026-12-09).

Until 1.61.0 a second mechanism did the same job on its own, `Update-LiveViewInTemplates`,
and it never worked on LumaBooth 8: it looked in `Settings\` and `EventAssets\`, so it
never saw the folder the cloud events land in. It is gone; this is the only one left.

| Setting | Forced to |
| --- | --- |
| `IsShowTemplateDuringLiveViewEnabled` | `true` |
| `NotIsShowTemplateDuringLiveViewEnabled` | `false` |
| `IsLiveViewOnStartScreenEnabled` | `true` |
| `LiveViewStartScreen` | `true` |

The live view on the welcome screen was the reason for all this, and it took a measure
on the booth to find the right setting. An event downloaded from the account arrives
with every live view flag already `true` -- the cloud config does carry
`guestUserInterface.startScreen.showLiveViewOnStartScreen` -- and its welcome screen
template does hold a full-screen `StartLiveView` layer. LumaBooth starts the camera,
builds the template, and draws no live view. The one setting that changed that, tried
by hand on a single event, is `IsShowTemplateDuringLiveViewEnabled`: the cloud config
has no field for it, so no generator can set it and the value only ever exists on the
booth. Its opposite is kept beside it in the same file and is set with it.

Only the value is rewritten, in place: a setting the file does not already have is
never added, and the file keeps its own key order, indentation, line endings and
BOM. The synchronisation brings an event back from the cloud with the old value,
so a file is checked again as soon as its size or date changes. Reported in
`eventSettings` (not on the dashboard).

### Sticker packs

`STICKER_PACKS` (`lib/printer-alerts.js`), served in `stickerPacks` to every booth:
the sticker packs ("digital props") used all year, kept on the machine so that an
event stops carrying them. Each entry is `{ name, url, sha256 }`, the url a public
Drive link like the welcome video and the drivers; a pack whose fingerprint moved is
refused. The agent downloads them once, at setup, into
`C:\ProgramData\PhotoboothAgent\stickers\<name>\`, and takes off a pack the
dashboard no longer lists.

An event lists its stickers in its `.lcfg` as bare file names
(`DigitalPropsAssetIds`, with `DigitalPropsStyle` at `Custom`) and the booth
software downloads each one into `AppData\Roaming\dslrBooth\EventAssets\<event
id>\`, next to the event settings. Each event has its own
copy: on A7 on 2026-12-10, eight events each brought the same 80 Christmas files,
about a minute each, 39 MB on disk for 4.9 MB of distinct files -- and they are
uploaded again every time an event is created, which is what makes the creation slow.

So the agent fills each event's folder from the packs it holds, once, when the
event arrives on the booth (the heartbeat checks again, for a file that was locked).
Names are unique across packs -- the pack's name comes first, `01-janvier-prop-01.png`
-- because every monthly pack calls its files `prop-01.png`. The event's own list is
the instruction: a
name a local pack holds is served from the booth, a name no pack holds is left alone
for the booth software to download from the cloud as before. Stickers made for one
client therefore need no special case -- they are simply the names no pack has. A
sticker found neither way turns "Stickers" orange on the dashboard (the tooltip names the
sticker and the event).

Such a sticker never comes back on an event that is over, so that event is taken off the
booth (agent >= 1.66.0, `Remove-OldEvents`): 7 days after the date in its name, its
settings and assets are moved to `removed-events` in the agent folder. Only
while the booth software is closed (so usually at the next power-on), never the event it
last opened, and never the photos.

The files have to be in the event's own folder, not in a shared one: the booth
software drops from the list every sticker it does not find there, without saying so,
and falls back to its own gallery (seen on 2026-11-09 with a shared cloud folder).
The dashboard shows "Vidéo, Polices & Stickers" on one line when all three are fine,
and a red "Stickers" line of its own when a pack could not be downloaded or unpacked.

Once a pack is on the booths, an event can be created without uploading those
files at all. Keep the names in `DigitalPropsAssetIds`: that list is what the
agent reads.

### Lights (Arduino / Smart Flash)

The dslrBooth trigger script (`DSLR_Tiggers.bat`) is in `lib/lights-script.js` (it used
to come from the "PROJET LUMIERES" Drive folder). dslrBooth calls it at each step of a
session (`%1` = event, `%2` = countdown progress in percent) and it sends
`set_brightness N` to the Arduino: MIN at rest, rising from MIN to MAX during the
countdown, MAX for the capture. With `SMART_FLASH_ACTIVATED=FALSE` it always sends
`FIXED_BRIGHTNESS` (100), for lights on a generator.

event_generator points dslrBooth to `C:dslrBoothPROJET_LUMIERESDSLR_Tiggers.bat`; the
agent writes it there with the booth's actual Arduino COM port, the Smart Flash
setting (on/off switch per booth, in the "Smart Flash" column and the Configuration
tab) and the booth's MIN / MAX brightness when set in the Configuration tab's "Smart
Flash" card, which also shows the values the booth reads in its script. The agent
learns of a change with the answer to its heartbeat, so a switch applies within
about 5 min. Every minute it reads the file back and rewrites it if it differs
(edited, deleted, Arduino on another port); the column shows "Script OK" or "Erreur de
script". `DEVICE_DRIVERS` installs the CH341 USB-serial driver of the Arduino clones
(WHQL) on every booth when missing.

### Booth software (dslrBooth / LumaBooth)

The agent reports each installed booth software (`software` in the status):
version (Windows uninstall entry), whether it is running, how it starts with
Windows (HKLM / user Run keys, common and user Startup folders, scheduled
tasks; a shortcut set to "Maximized" is flagged, Explorer's "Startup apps"
switch is honoured) and its window state. Versions and startup entries are read
at most hourly. The window state (`fullscreen`, `maximized`, `normal`,
`minimized`) comes from the popup helper, which runs in the user's session and
writes `C:\Users\Public\PhotoboothAgent\booth-window.json` every 15 s (the agent,
in session 0, cannot see windows). The dashboard's "Logiciel" column shows it;
a missing autostart is red, except on the mother station.

### Kiosk mode (booths only)

Agent >= 1.71.0 also puts Windows on "Best performance" at each power-on, as LumaBooth
recommends (`Set-BestPerformance`: the power mode, or the high performance plan on a PC
without it).

`/api/booth-config` sends `kiosk: true` for every booth type except the mother
station (`KIOSK_TYPES`). At power-on such a booth then: never sleeps, hibernates or
turns its screen off, asks no sign-in on wake-up (powercfg, AC and DC); turns the
screensaver off for every user, also as a user policy (hives of users who are not
logged on are loaded); turns notifications and Windows tips/suggestions off; does not
restart for Windows Update while someone is logged on; does not replay the "finish
setting up your PC" / privacy screens after a feature update (`DisablePrivacyExperience`
policy; the per-user SCOOBE switch does not cover them); sets display scaling to 100 %
for every user from their next sign-in (`LogPixels` 96 + `Win8DpiScaling`), only when
every screen's native mode (EDID) is at most 1920 px wide, since LumaBooth/dslrBooth
screens are designed for 1920x1080 at 100 % and a 4K screen at 100 % is unreadable;
sets the dslrBooth/LumaBooth shortcuts of the Startup folders to "Maximized". Since 1.48.0 it also makes sure there **is** such a shortcut (`Set-BoothAutostart`, step
`autostart`): a booth whose software is not in the Startup folder shows an empty desktop
at power-on and nobody notices until the event. The agent looks for LumaBooth, else
dslrBooth, checks every autostart it already knows (Run keys, Startup folders,
scheduled tasks) for an **enabled** entry pointing at that exe, and creates a maximized
shortcut when there is none, clearing its `StartupApproved` values so it cannot stay
unticked in the Task Manager.

Finding the exe takes 1.48.1 (`Get-BoothExePaths`): 1.48.0 guessed the path from the
application's name and reported "no booth software installed" on a booth that was running
LumaBooth 8.4 at that very moment. LumaBooth 8 is installed by the dslrBooth installer and
lives in `C:\Program Files\dslrBooth\LumaBooth.exe` -- folder and exe do not match. The
agent now takes, in this order, the path of the **running process**, the `InstallLocation`
/ `DisplayIcon` of the uninstall entries (per machine *and* per user), then `LumaBooth` and
`dslrBooth` under `Program Files`, `Program Files (x86)` and every profile's
`AppData\Local\Programs`. The application is identified by the exe's name, not its
folder's. An install inside a profile gets its shortcut in that user's own Startup folder,
since the all-users one would not start it. The result is reported in `kiosk.autostart`,
next to the automatic sign-in user, and shown in the "Logiciel" column.

Since 1.49.0 the agent also repoints the automatic sign-in when the booth account has
been **renamed** (`Find-BoothAccount`). Winlogon stores the user name, so a rename leaves
it on a name that no longer exists: Windows then tries to sign in as nobody and shows the
sign-in screen, with `AutoAdminLogon` still at 1 and nothing saying why. CINEBOOTH-26 hit
this on 2026-11-10: converting its Microsoft account to a local one renamed `djdam` to
`admin` in passing, and `DefaultUserName` stayed on `djdam`. The profile folder keeps its
old name, so the account to take over is the one holding the booth settings (`booth`),
else the only local administrator. **Only ever one candidate**: on anything ambiguous the
agent changes nothing and `noPasswordWhy` says so. That booth kept starting by itself
meanwhile only because its single account has no password at all -- which is exactly what
the agent is for, but it was not the agent doing it.

Since 1.45.0 the agent also leaves the booth account **without any password**
(`Clear-AutoLogonPassword`, step `password`). The automatic sign-in's password is kept
in an LSA secret, which goes stale as soon as the account's password changes or a PIN
is added: Windows then shows its sign-in screen again with `AutoAdminLogon` still at 1,
and nothing says why — CINEBOOTH-26 stopped on a password this way on 2026-11-09. An
account with no password has no secret that can go stale. The agent blanks the password
of the account named in `DefaultUserName`, sets `AutoAdminLogon` to 1, writes an empty
`DefaultPassword` (read before the LSA secret, so it replaces a stale one; it discloses
nothing, the account has no password) and removes `AutoLogonCount`, which would make the
sign-in one-shot. Local accounts only, never on a domain-joined PC nor on a Microsoft
account, and never on the mother station, which is not a kiosk type. Windows still
refuses a blank password over the network (`LimitBlankPasswordUse`, on by default): it
only opens the console. Reported as `autoLogon.noPassword`, green in the dashboard.

1.45.0 abstained silently when one of those checks stopped it, and the dashboard could
not say which: since 1.46.0 the reason is reported in `autoLogon.noPasswordWhy` and
shown ("mot de passe gardé"). Also 1.46.0: `Get-LocalUser` is missing on some builds
and leaves `PrincipalSource` empty on others, so the account is confirmed through
`Win32_UserAccount` as well, and the password is blanked through ADSI where the
`LocalAccounts` module is absent.

When the booth account cannot be left without a password, the machine's accounts are
reported in `accounts` (agent >= 1.47.0, read only, nothing changed): name, full name,
`source` (Local or MicrosoftAccount), whether it is an administrator, its profile path,
its last use, and `booth` for the profile that holds the booth software settings. It
answers the question that blocks the decision: is there already a local account the
automatic sign-in could use, instead of converting the Microsoft account? CINEBOOTH-26
shows two users on its sign-in screen, both named Damien L.

### Chrome kept up to date (booths only)

A booth is off most of the time, so Google's own scheduled update rarely gets its turn
and Chrome drifts versions behind until its remote desktop host stops connecting —
CINEBOOTH-26 lost Chrome Remote Desktop this way on 2026-11-09, and a manual Chrome
update fixed it. At each power-on (agent >= 1.46.0, `Update-Chrome`, kiosk booths only)
the agent asks Google's own updater for the update, as Chrome's "About" page does (agent
>= 1.64.0, COM object `GoogleUpdate.Update3WebMachine`): check, then install, followed at
each heartbeat (`Step-ChromeUpdate`) without ever waiting for it. Merely waking the updater
is not enough: on its own it checks every 4.5 hours at most and waits for its turn in
Google's gradual rollouts. Waking it (`updater.exe --wake --system`, as Google's scheduled
task does) is the fallback; until 1.63.0 `--system` was missing, and it did nothing while
reporting success. Nothing is downloaded by the agent and nothing restarts; a Chrome that
was open runs the new version the next time it is opened.
When Google's updater is gone from the booth (service or component missing, SIGNATURE-4 on
2026-12-10), Chrome is installed again over itself with Google's own installer (agent >=
1.65.0, `Start-ChromeRepair`): downloaded by BITS in low priority, refused unless signed by
Google, installed without a window; Chrome is neither opened nor closed.
A Google Update policy explicitly set to 0 (`UpdateDefault`, or Chrome's own
app id) blocks every update, so the agent puts it back to 1 — forcing updates means
lifting that. Reported in `chromeUpdate` (version, previous version when it changed,
which updater, policies lifted), the version read again at each heartbeat (agent >=
1.63.0: the update ends well after it was started), and since 1.64.0 `latest` (what
Google offered this booth) and `state` (checking, installing, installed, current, woken,
repairing, failed). The "Programmes" column shows it
on the same line as Notepad++, in orange when the booth is older than every version
Google currently serves (`lib/chrome.js`: a version is rolled out little by little,
so two booths a few builds apart can both be up to date).

What matters is that Windows opens the session by itself after a power cut, which a
user without a password does as well as automatic sign-in. So the agent watches each
power-on (boot, or resume after > 10 min off): a desktop (explorer.exe) within 3 min
means no password was typed, none after 10 min means Windows waits at its sign-in
screen (`autoLogon.unattended`, kept in `logon-check.json`, agent >= 1.42.0). An agent
installed or updated after power-on can only confirm it from the boot time, never
deny it (after a Fast Startup resume the boot time is old). The dashboard shows
"Session auto (sans mot de passe)" in green, or a red "mot de passe demandé".

That check confirms, it never denies: someone typing the password within the 3 min
counts as unattended. CINEBOOTH-26 read `unattended: true, 58 s` on the very power-on
where it had asked for a password. Only `noPassword` above says it cannot happen.

LumaBooth starting windowed comes from the event config, not from Windows: the
event generator's `default-config.json` (`captureSettings.isStartInFullscreenEnabled`,
copied as `false` from the old dslrBooth `.lcfg`) is `true` since 2026-11-02.

A driver listed with `kind: "check"` is only reported (installed or not), the
dashboard then shows "à installer à la main". None is listed that way any more.

### Inventory

At power-on (after the kiosk step) the agent sends the installed programs
(uninstall entries), Windows apps (Appx, all users) and provisioned apps to
`POST /api/inventory` (stored per booth, `GET /api/inventory` to read them): too big
for the 30 s heartbeat. Used to decide what to remove from the booths.

### Programs installed on booths

`INSTALL_PROGRAMS` (`lib/printer-alerts.js`), sent to kiosk booths only: when no
uninstall entry matches `detect`, the agent downloads the official installer, refuses
it unless its SHA-256 matches, runs it silently and checks the result (dashboard,
"Logiciel" column). Currently Notepad++ (GitHub release, digest from the release
assets). To upgrade, change the URL and SHA-256.

### Apps removed from booths

`REMOVE_APPS` / `REMOVE_PROGRAMS` (`lib/printer-alerts.js`), sent to kiosk booths only:
at every power-on the agent removes those Windows apps for every user and from the
provisioned packages, and uninstalls those programs (per-user ones such as OneDrive
from the user's session, through a one-shot scheduled task). Result in `cleanup`,
shown in the "Programmes" column. TeamViewer (older booths) is removed too. Kept on purpose: Edge, Store, codecs, Photos, Camera,
Notepad, Terminal, Snipping Tool, Quick Assist, Chrome Remote Desktop.

Once per launch of dslrBooth / LumaBooth, if its window opens "windowed" during its
first minute, the popup helper maximizes it (dslrBooth ignores the shortcut's
"Maximized"); never again for that launch, so the operator can resize it.

### Renaming a computer

Configuration tab, "Noms des ordinateurs": the new name (1 to 15 letters, digits or
hyphens, unique in the fleet) is sent by `/api/booth-config` (`rename`). The agent runs
`Rename-Computer` within about a minute (cancelling it in the dashboard before the
restart puts the current name back); Windows uses the new name from the next restart,
which the agent never forces. The agent then sends `previousBoothId` with its heartbeat
and the server moves the booth's type, Smart Flash, MIN / MAX and inventory to the new
name and drops the old entry (`migrateBooth`).

### Popup slideshows

An alert can carry `slides` ([{ image, caption }]): the popup shows them in turn, one
every 2.5 s, above the QR code (DS620 paper popups: how to load the paper). Images are
JPEGs in `lib/popup-images/`, embedded by `node scripts/build-popup-images.mjs` into
`lib/popup-images.js`; booth-config sends the ones the booth needs (`popupImages`) and
the agent saves them as `popup-<name>.jpg` next to its config.

An alert can also carry a `clip` ({ name, path, sha256, caption }): a short silent
video loop served by the dashboard (`public/popup-clips/`), downloaded once by the
agent (SHA-256 checked) and played in the popup instead of the slides, which remain
the fallback. DS620 paper popups: `ds620-load.mp4`, the procedure video from 2:00 to
2:15 sped up x1.5 (ffmpeg, 480 px, no audio, ~170 KB); Citizen paper popups: `citizen-load.mp4`, the supplier's CZ-01 tutorial from 0:44 to 0:57.

### Camera

The booth camera must be on (booth opened) before dslrBooth starts. The agent takes
the camera dslrBooth last connected ("Camera Connected: <name>" in its log, remembered
in `camera.json`) and checks every 30 s whether Windows sees it (`Get-PnpDevice
-PresentOnly`, classes Camera / Image / WPD). The dashboard's Caméra column shows
"Absente" in red when it is not there. On booths, after two checks in a row (~1 min)
and only while dslrBooth / LumaBooth runs, a red ("critical") popup takes over the
printer ones (`CAMERA_ALERTS` per type): Cinebooths, "Appareil photo éteint" with a
clip of how to open the booth and press ON; Signature, "Appareil photo non détecté",
call the technician. No popup at all (printer or camera) while the booth software is
not running.
