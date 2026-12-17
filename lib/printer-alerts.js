// Booth types and the printer alert popups each one shows. Shared by
// /api/booth-config (what the agents apply) and /api/printer-alerts (what the
// dashboard's Configuration tab displays), so both always agree.
import QRCode from "qrcode";
import { LIGHTS_SCRIPT_ORIGINAL_FIXED } from "./lights-script.js";

// Booth models, assigned in the dashboard as booths come in.
export const BOOTH_TYPES = ["Station mère", "Signature", "Cinebooth 150", "Cinebooth Illimité"];

// Types whose PCs are booths run in kiosk mode (no sleep, lock, screensaver,
// notifications; booth software started maximized). Never the mother station.
export const KIOSK_TYPES = BOOTH_TYPES.filter((type) => type !== "Station mère");

// What the Configuration tab says about each type's printer.
export const TYPE_NOTES = {
  "Station mère": "Pas d'imprimante photo surveillée : aucune popup.",
  Signature: "Imprimante DNP (DS620).",
  "Cinebooth 150": "Imprimante Citizen CZ-01 (mêmes codes d'état que les DNP).",
  "Cinebooth Illimité": "Imprimante DNP (DS620).",
};

// Popups shown on the booth screen when its DNP printer reports a problem,
// per booth type. Guests see them; the event referent scans the QR code.
// The agent picks the first alert whose `codes` contain the DNP status code
// (`whenEmpty`: also when no prints are left, `otherErrors`: any code >= 1000,
// `whenLow`: 1 to N prints left and no error, shown minimized).
// DNP "STATUS" codes, as listed by Gutenprint's DNP backend (dnpds40).
// Shared by the agents (popup "info" line), the booths table and the
// Configuration tab. 1 / 500 / 510 / 900 are normal states, >= 1000 errors.
// Meanings: Gutenprint's DNP backend, and the DS620 driver manual (table of
// errors and remedies). Seen on our booths up to 2026-12-17: 1000 to 1400 only.
export const DNP_CODES = {
  0: "En attente",
  1: "Impression",
  // Not a DNP code: one misread answer (SIGNATURE-4, 2026-12-11, in the middle of
  // a 1400), most likely an answer's length header taken for the status.
  8: "Non traité (lecture ratée)",
  500: "Refroidissement de la tête",
  510: "Refroidissement du moteur papier",
  900: "Veille",
  1000: "Capot ouvert",
  1010: "Bac à chutes absent",
  1100: "Fin de papier",
  1200: "Fin de ruban",
  1300: "Bourrage papier",
  1400: "Ruban d'encre bloqué ou mal installé",
  1500: "Format du papier ou du ruban incorrect",
  1600: "Erreur de données",
  2000: "Erreur de tension de la tête",
  2010: "Erreur d'alimentation USB",
  2100: "Erreur de position de la tête",
  2200: "Erreur du ventilateur d'alimentation",
  2300: "Erreur de coupe",
  2400: "Erreur du rouleau presseur",
  2500: "Température de la tête anormale",
  2600: "Température du média anormale",
  2610: "Température du moteur papier anormale",
  2700: "Erreur de tension du ruban",
  2800: "Erreur du module RFID",
  2900: "Erreur de communication interne",
  3000: "Erreur système",
};

// Printer drivers each booth type must have. The agent installs a missing one
// from the zip below, but only if its SHA-256 matches (a file replaced on the
// Drive is refused) and its catalog signature is valid. Drive folders:
// DNP 1p4v-jUk8CXSULBV1kEpMff6Ooj86VecR, Citizen 1zzFZRdhfa-oRdbwowTiKT_MqSf6H2YLH.
const DRIVE_DOWNLOAD = (id) => `https://drive.usercontent.google.com/download?id=${id}&export=download&confirm=t`;

const DNP_DS620_DRIVER = {
  id: "dnp-ds620",
  printerDriverName: "DP-DS620",
  // The only hardware ID in DPDS620.inf: a printer plugged in before the driver
  // was installed is matched on it to get its queue (agent >= 1.39.0).
  hardwareId: "USBPRINT\\Dai_Nippon_Printing_C84D",
  // Its USB device: restarted once by the agent when Windows never created its
  // USBPRINT node (a soft unplug/replug, agent >= 1.40.0).
  usbId: "VID_1452&PID_8B01",
  url: DRIVE_DOWNLOAD("1e3QB78t1WGswp88Ps0z2e3OIWCj_-7gB"), // Win_10_DP-DS620_Driver.zip, v1.0.5.2
  sha256: "68FF978FCC84B5E6F436DB8669C67DFF4AB770746E8A4EA8C97C501D833A54E5",
  inf: "Win_10_DP-DS620_Driver/10/DriverPackage/DPDS620.inf",
  signer: "Dai Nippon Printing",
  kind: "printer",
  trustPublisher: true,
};

// Citizen CZ-01: the vendor ships an unsigned InstallShield setup (Drive file
// CZ01_Driver.zip), but the driver package inside it (MSI -> Data1.cab) has a
// catalog signed by CITIZEN SYSTEMS JAPAN. Repackaged with the MSI's x64 layout
// and served by the dashboard (public/drivers/), installed like the DNP one.
const CITIZEN_CZ01_DRIVER = {
  id: "citizen-cz01",
  printerDriverName: "CITIZEN CZ-01",
  hardwareId: "USBPRINT\\CITIZEN_SYSTEMS_CZ-079A7",
  usbId: "VID_1343&PID_000C",
  url: "https://photobooth-agent.vercel.app/drivers/citizen-cz01-1.0.1.1.zip", // v1.0.1.1
  sha256: "DEF6D26777D25BF63759E2BD00CECF248E0CD5F9BF97B339269EEF2B89B0537C",
  inf: "CZ01_x64/CSJCZ01.inf",
  signer: "CITIZEN SYSTEMS JAPAN",
  kind: "printer",
  trustPublisher: true,
};

// Strip printing on DS620 booths (agent >= 1.58.0): the agent always checks
// the booth software's secondary printer (same DS620, 2-inch cut) and reports
// it. With this switch on it also sets it up, as done by hand on SIGNATURE-4
// on 2026-12-08. Off at first, to check on the dashboard that SIGNATURE-4
// showed OK and the other DS620 booths KO; on since 2026-12-08 once that was
// confirmed (server only, the agents read it within a minute).
export const STRIP_PRINTER_FIX = true;

export const PRINTER_DRIVERS = {
  Signature: [DNP_DS620_DRIVER],
  "Cinebooth Illimité": [DNP_DS620_DRIVER],
  "Cinebooth 150": [CITIZEN_CZ01_DRIVER],
};

// Drivers every booth needs whatever its type: the CH340/CH341 USB-serial
// chip of the Arduino clones (WHQL, Microsoft-signed). Individual files from
// the "PROJET LUMIERES" Drive folder, each checked against its SHA-256.
const ch341 = (name, id, sha256) => ({ name, url: DRIVE_DOWNLOAD(id), sha256 });

export const DEVICE_DRIVERS = [
  {
    id: "wch-ch341",
    name: "CH341 (Arduino)",
    infName: "ch341ser.inf",
    inf: "CH341SER.INF",
    signer: "Microsoft Windows Hardware Compatibility Publisher",
    files: [
      ch341("CH341SER.INF", "14uyspJJoNgmOWQ_3t2icy8oyRXw5hxIh", "11B026414C2AF50CED5DCE6B5749F20E1432D7DCDEB19F4B7BD8DC14D272DF4B"),
      ch341("CH341SER.CAT", "1Wq8dqFIE1je9wz8NCIn7bNKl3BGqfA9W", "65C95FAEE9777E4C2E658F7DCEFB8F6EF484D37473F169A04F5E5AB67D895F1E"),
      ch341("CH341S64.SYS", "1aryxkXj35l0ax7WzcLavPFUCgljqGgKF", "69BD224BCC87792A95CCEF7DD2092D1AC1EBBF98B9D5A847EE2AEB424CD5CE7B"),
      ch341("CH341SER.SYS", "1EanXwMqpcsmx7UI5Af-46jZg1yBHganN", "593A5169E2F1E78505BE588E3D57F76003D7E318117D0932BA138308BFC8801C"),
      ch341("CH341PT.DLL", "1ITRYCqMqbTTLj01kg89s_PRYPBu__pxw", "7A905A8FC29D43623C1A7EEC32CF37392B6C0DEC002022229AD09AA15B1602D4"),
      ch341("CH341S98.SYS", "12U4m6nO21EUi1O30QJD5Fm3Eofq-Y3sZ", "195FF2B65CB62830FD13DB530F618C078A99B1634056A41C21C494E9B55D383D"),
      ch341("CH341SER.VXD", "1OIpvW2a1FHiLl90qk1z4wJ84m-vnHAcV", "2A946F316EDD7E1185DEEAFDC2DE52B2D2843198BE098A724233C12F9CCD0DAE"),
    ],
  },
];

// dslrBooth "trigger application" driving the lights through the Arduino
// (sends "set_brightness N" to its COM port at each step of a session).
// event_generator points dslrBooth to this path. The agent writes it with the
// booth's actual Arduino COM port.
//
// The original script from the "Event logger" Drive folder with only its
// countdown line fixed (lib/lights-script.js: rises from MIN to MAX). The
// rewritten script (LIGHTS_SCRIPT_CONTENT: SMART_FLASH_ACTIVATED...) is on hold
// until tested with a card: its DTR=OFF broke the lights. The original has no
// SMART_FLASH_ACTIVATED line: the dashboard hides the on/off switch.
export const LIGHTS_SCRIPT = {
  content: LIGHTS_SCRIPT_ORIGINAL_FIXED,
  path: String.raw`C:\dslrBooth\PROJET_LUMIERES\DSLR_Tiggers.bat`,
};

// Smart Flash on (modulated lights) unless turned off for the booth in the
// dashboard (lights always at FIXED_BRIGHTNESS), changeable any time.
// `settings`: the booth's MIN / MAX from the Configuration tab, if any.
// Smart Flash off (lights on a generator): MIN and MAX both forced to
// SMART_FLASH_OFF_BRIGHTNESS, so every step sends it; the saved MIN / MAX come
// back when it is turned on again.
export const SMART_FLASH_OFF_BRIGHTNESS = 100;

export function lightsScriptFor(smartFlashActivated, settings) {
  const off = smartFlashActivated === false;
  return {
    ...LIGHTS_SCRIPT,
    smartFlashActivated: !off,
    minBrightness: off ? SMART_FLASH_OFF_BRIGHTNESS : Number.isInteger(settings?.min) ? settings.min : null,
    maxBrightness: off ? SMART_FLASH_OFF_BRIGHTNESS : Number.isInteger(settings?.max) ? settings.max : null,
  };
}

// Brightness values the Arduino accepts (set_brightness N).
export const BRIGHTNESS_RANGE = { min: 0, max: 100 };

// Programs installed on the booths (kiosk types) when missing: official
// installer, refused unless its SHA-256 matches, run silently. `detect` is
// matched against the Windows uninstall entries (DisplayName).
export const INSTALL_PROGRAMS = [
  {
    id: "notepad-plus-plus",
    name: "Notepad++",
    detect: "^Notepad\\+\\+",
    url: "https://github.com/notepad-plus-plus/notepad-plus-plus/releases/download/v8.9.8.1/npp.8.9.8.1.Installer.x64.exe",
    sha256: "26F3BCCED788FADBAC4E7E577B430EA2CE6060CF3BCAD993EF4612ECD7D743DA",
    args: "/S",
  },
];

// Removed from the booths (kiosk types) at every power-on, in case a Windows
// update brings them back. Windows apps (Appx names): removed for every user
// and from the provisioned packages (future users).
export const REMOVE_APPS = [
  // Xbox
  "Microsoft.GamingApp", "Microsoft.XboxGamingOverlay", "Microsoft.Xbox.TCUI", "Microsoft.XboxIdentityProvider",
  "Microsoft.XboxSpeechToTextOverlay", "Microsoft.Edge.GameAssist",
  // Office / Teams / OneDrive
  "Microsoft.MicrosoftOfficeHub", "Microsoft.OutlookForWindows", "Microsoft.M365Companions", "Microsoft.Office.ActionsServer",
  "Microsoft.OfficePushNotificationUtility", "MSTeams", "Microsoft.OneDriveSync",
  // News, weather, search, widgets / Start experiences
  "Microsoft.BingNews", "Microsoft.BingWeather", "Microsoft.BingSearch", "Microsoft.StartExperiencesApp",
  "MicrosoftWindows.Client.WebExperience",
  // Family, voice recorder, Feedback Hub, Copilot, Cortana, Mobile Plans
  "MicrosoftCorporationII.MicrosoftFamily", "Microsoft.WindowsSoundRecorder", "Microsoft.WindowsFeedbackHub",
  "Microsoft.Copilot", "Microsoft.549981C3F5F10", "Microsoft.OneConnect",
  // Other apps with no use on a booth
  "Clipchamp.Clipchamp", "Microsoft.MicrosoftSolitaireCollection", "Microsoft.ZuneMusic", "Microsoft.YourPhone",
  "MicrosoftWindows.CrossDevice", "Microsoft.Todos", "Microsoft.PowerAutomateDesktop", "Microsoft.GetHelp",
  "Microsoft.MicrosoftStickyNotes", "Microsoft.MicrosoftJournal", "Microsoft.Whiteboard", "Microsoft.Windows.DevHome",
  "Microsoft.Messaging", "Microsoft.WindowsAlarms", "Microsoft.Paint", "Microsoft.WindowsCalculator",
  // Maps, Contacts (the app, not the shell's PeopleExperienceHost), Mail
  // and Calendar, Minecraft Education.
  "Microsoft.WindowsMaps", "Microsoft.People", "microsoft.windowscommunicationsapps",
  "Microsoft.MinecraftEducationEdition",
  // Seen on the booths and just as useless there: Mixed Reality Portal, Tips,
  // Films & TV (Zune Music is already above), personal Teams, and the one
  // Xbox overlay the list above was missing.
  "Microsoft.MixedReality.Portal", "Microsoft.Getstarted", "Microsoft.ZuneVideo",
  "MicrosoftTeams", "Microsoft.XboxGameOverlay",
  // Quick Assist: the booths are reached with Chrome Remote Desktop.
  "MicrosoftCorporationII.QuickAssist",
];

// Classic programs removed from the booths: `detect` matches the uninstall
// entry's DisplayName; `extraArgs` makes the uninstaller silent. Per-user
// installs (OneDrive) are first neutralised -- `policy` set, `runValue`
// removed from the user's Run key, `process` stopped -- and then, with
// `uninstallPerUser`, really uninstalled: their uninstaller runs inside the
// user's own session, since it only uninstalls for the account running it.
export const REMOVE_PROGRAMS = [
  { name: "Copilot", detect: "^Copilot$", publisher: "Microsoft", extraArgs: "--force-uninstall" },
  {
    name: "OneDrive", detect: "^Microsoft OneDrive$", publisher: "Microsoft",
    policy: { path: String.raw`HKLM:\SOFTWARE\Policies\Microsoft\Windows\OneDrive`, name: "DisableFileSyncNGSC", value: 1 },
    runValue: "OneDrive", process: "OneDrive", uninstallPerUser: true,
  },
  // Found on some older booths. NSIS uninstaller: /S = silent.
  { name: "TeamViewer", detect: "^TeamViewer", publisher: "TeamViewer", extraArgs: "/S" },
  // Office (Click-to-Run: "Microsoft 365 - fr-fr", "Microsoft Office
  // Professional Plus 2021 - fr-fr", OneNote...), found on photobooth22.
  // OfficeClickToRun.exe runs silently with DisplayLevel=False; it takes long,
  // hence waitMinutes (agent >= 1.56.0; older agents report a timeout while
  // the removal goes on). Not the Teams Meeting Add-in "for Microsoft Office"
  // (an MSI whose uninstall string may be a repair, i.e. a window on screen).
  { name: "Office", detect: "^Microsoft (365|Office|OneNote)\\b", publisher: "Microsoft", extraArgs: "DisplayLevel=False", waitMinutes: 20 },
];

// Settings the booth software must have but does not get from the event it
// downloads. The live view on the welcome screen is asked for at event
// creation (showLiveViewOnStartScreen in the Luma config) and LumaBooth does
// not apply it: LumaSoft bug, fix announced. Until then the agent writes these
// into the event files on the booth itself. Only a setting the file already
// has is rewritten, so nothing is ever added to an event. Empty this list once
// the fix is out: the agent then stops touching the files, and the events keep
// the value they have, which is the one we want.
// Served to every booth, the mother station included: these are settings of
// the events themselves, not of the machine, and the mother station downloads
// and opens the same events (measured on A7 on 2026-12-09, where the live view
// stayed off download after download while the booths were being put right).
export const BOOTH_SETTINGS = [
  // The live view inside the welcome screen template. Measured on A7 the 9th
  // of December 2026, on an event the booth downloaded from the account: every
  // live view flag already arrives true (the cloud does carry
  // showLiveViewOnStartScreen) and the template does hold its StartLiveView
  // layer, full screen, yet nothing is drawn. Setting this one setting by hand
  // on one event made the camera appear. No generator can do it instead: the
  // cloud config has no field for it, so the value only exists on the booth.
  { key: "IsShowTemplateDuringLiveViewEnabled", value: true },
  // The booth software keeps the opposite of the setting beside it, for its
  // own screens; left alone, the two disagree.
  { key: "NotIsShowTemplateDuringLiveViewEnabled", value: false },

  // Both already arrive true from the cloud; they are kept so an event that
  // somehow lacks them is still put right. A key the file does not already
  // have is never added.
  { key: "IsLiveViewOnStartScreenEnabled", value: true },
  { key: "LiveViewStartScreen", value: true },
];


// Welcome ("touch to start") video every booth must have, from Google Drive.
// The agent puts it where the booth software looks for it: LumaBooth if
// installed (Program Files<Luma...>contentVirtualAttendantAudio - American
// Femalephotoboothparisvideo.mp4), dslrBooth otherwise (user's AppDataRoaming// dslrBoothAssetsVirtualAttendantphotoboothparis-ONETOUCH 3.0.mp4, asset id
// "photoboothparis" used by event_generator). Refused unless the SHA-256 matches.
// The sticker packs ("digital props") the booths keep all year, so that an
// event stops carrying them. The booth software downloads every sticker an
// event lists, one file at a time, into that event's own folder: eight events
// each brought the same 80 Christmas files down on A7 (2026-12-10), about a
// minute each, and they are uploaded again for every event that is created. With the pack on the booth,
// an event created without those files finds them there.
//
// Published on the Drive like the welcome video and the drivers, and refused
// if the fingerprint moved. One per month, then the theme packs a client can
// pick in the quote tunnel (stickers_packs.PACKS_MAISON). The old 80-file
// "noel" pack was replaced by "12-decembre" on 2026-12-14: a booth that still
// holds it removes it, as it is no longer listed. An event asks for bare file
// names, so those in the zips start with the pack's name. Without Python,
// fabrique_packs.mjs (same folder) makes the same bytes.
// Built by Documents\FlashSociety\photobooth-stickersabrique_packs.py.
export const STICKER_PACKS = [
  { name: "01-janvier", url: DRIVE_DOWNLOAD("12zrqD6AE0xWkiGUTTwm8u6xOAUJ34yAH"), sha256: "A12A6E8ADCA984F417261E450BC754615B54FCA37E85CEF989D829B09B5C0254" },
  { name: "02-fevrier", url: DRIVE_DOWNLOAD("1BZ8N1ehA9tIFB6XopLR-uXw4sm2ECZt-"), sha256: "2979898D9FBF382D87529779FFBBEAE229A325B84A951598C27368BCD7E325BF" },
  { name: "03-mars", url: DRIVE_DOWNLOAD("10lTL_p-MKm1b7tjpOKaodeeLbnYkjD0u"), sha256: "3BAA051C5BA8AB47E2F67B4632FD292DF719A3275F68427CBF0CE329761D310B" },
  { name: "04-avril", url: DRIVE_DOWNLOAD("1ZVkPpvJHv0_sLmCddPlo5eBCwx5bt1KO"), sha256: "023E769E78549215E1A7B12D139AFE420AACEBF546CA4E16476C908EF697A693" },
  { name: "05-mai", url: DRIVE_DOWNLOAD("1Q5J2-VdB4Gme63n4SuTOn74kLWmMAtAX"), sha256: "57EF8A3BAD4F9880E99129A6FEED3352774DD95BBEC7CC7BC78984DBA38A0AA9" },
  { name: "06-juin", url: DRIVE_DOWNLOAD("1l-ZHBBMgHNGQhh1H6XezvdKtN4IALuFE"), sha256: "8FEA02D91C53A3455C38EAA8839F3259B15A3322B8F71BFD35A988E1B3CB4530" },
  { name: "07-juillet", url: DRIVE_DOWNLOAD("1oNOyZ5_vAIrA8PSKKAYbvm0aHq56rKsc"), sha256: "A47510928D7887F7C628BA45558463886FFC5C6F5D4EE7581169FC1C9BC6B0A7" },
  { name: "08-aout", url: DRIVE_DOWNLOAD("1Vhh6WtN11345M7swIkkHMFpQ8fBcDqOU"), sha256: "4DB35B687B8FDFB9D3FED96842AEBEDBD9836A41679E553752794E89CA68624A" },
  { name: "09-septembre", url: DRIVE_DOWNLOAD("1zoufmMzxT4HBeyCuS3rdqAyQNKOX2fun"), sha256: "AFE06E883B6CBA679A5C35FB1E36DE6B71AC461ECD29AE4508041D918D8BB658" },
  { name: "10-octobre", url: DRIVE_DOWNLOAD("1zqVZEc8aMixlT9DkbC74p_Mqwlu0Hl09"), sha256: "AB6D42394DD2BD754DCFA758C64663772E986B0C704944C291D19013418E9E40" },
  { name: "11-novembre", url: DRIVE_DOWNLOAD("15ATiX987yE5pQpbuqHScmXGHnp4CvNLX"), sha256: "5390C428C04AA95BA1A186A6ED51DD88CCC64779580D05787A7AD529BF0D3523" },
  { name: "12-decembre", url: DRIVE_DOWNLOAD("11oUkWLtB5PV5PMBlQ5p0cUn8pA3pyPB3"), sha256: "9F62739BA27AF225BE65CBA906FE1A34E2D94DB204F9D390B03895975CC25FAF" },
  { name: "aviation", url: DRIVE_DOWNLOAD("1IujXMEkwgKL4yutkqrP0djjVV8HSYBgU"), sha256: "87CD95B1F75C49021665E9BB1B23A238FF2DDA20F39F8D3026E1EB764C658F1E" },
  { name: "mariage", url: DRIVE_DOWNLOAD("19caNHtnVA4R4zCiV0NJt2b66qpv_lAXH"), sha256: "6E7C308A80854A4EAD7943D2CE4F6A2B62A739EF9AF24EF94B7BC01AB5932B69" },
  { name: "anniversaire", url: DRIVE_DOWNLOAD("1qMM9oWfZ_ZVnFIMsrUv4FePwtpZz1y1v"), sha256: "BF4390DECD3AA3AEA240AF0FABEDF04703087FEBD59CD382BC3CEFD3DF041AAE" },
  { name: "gatsby", url: DRIVE_DOWNLOAD("1PeQSK3cmDPWvI4n6m2wdZqrNqlDPqPpX"), sha256: "A3031E225F45B0EBAF535146B5542111FB81B67D1FE6E08E3461ECAF3509FFCB" },
  { name: "futuriste", url: DRIVE_DOWNLOAD("1-9_kMBMsHuvk5VJRbxrsynDHb39nMn8D"), sha256: "32DCF84004F45098897BFA26C44A372FE4E498B21BF63C704B9CD09D64158E56" },
  { name: "diplomes", url: DRIVE_DOWNLOAD("1dZ7FqbFXUJgpWWHFPOB7-TBOTryCr-6-"), sha256: "F712B8C59FFB1BACCA8FFCFABD4E49E97CB74F28E540B9A11EB7462B2374FAC4" },
  { name: "babyshower", url: DRIVE_DOWNLOAD("14Ved82C9Db6RA5V7p-6wEzFO5zUBIEGg"), sha256: "597A7B1D79191574D9C01A4909FEF3ABBF92C85E49F1A66D6759A1B9B971701D" },
  { name: "evjf", url: DRIVE_DOWNLOAD("1a_B6bGbu8Ooa8sB0qQDHadAbUGcs05sg"), sha256: "C462D974111C53C79C255F1A5C80C8177410B33C3B8DB209E74E6F9449248EEF" },
  { name: "casino", url: DRIVE_DOWNLOAD("1tINbUzXSAiBQYVuvJEguMH-YFaORr12I"), sha256: "59789ED590F319DD63199D0BF30E3F54D21D0760B2A9E4C0A3EE45A36F2BB1CA" },
  { name: "disco", url: DRIVE_DOWNLOAD("1kVQH-vCdroax-OESfrRaL35o_6X3zLan"), sha256: "0EA7F281BC02B040BEA25F101F29294CA079765722B612F3193AAF76C89520CC" },
];

export const START_SCREEN_VIDEO = {
  url: DRIVE_DOWNLOAD("1NwpCRyVAqtmF4nWfQb0hO7_DREGmOHEI"), // photoboothparis.mp4 (1080p60, 79 s)
  sha256: "8FD8FDF98B6CDBC704879971161A48300FE1B4092A552CACCDB7BEE0158873F6",
  size: 36874579,
};

// Procedure videos (YouTube channel Photobooth Paris, per assistance playlist).
const VIDEOS = {
  signaturePaper: "https://youtu.be/NmE4PZwt-yA", // Assistance Signature - 2 - Remplacement du papier photo et encre
  // DNP booths other than Signature (YouTube playlist "starbooth-pro").
  cineboothIllimitePaper: "https://youtu.be/7_P5nb0iPJE", // Comment changer le papier et l'encre
  jam: "https://youtu.be/FHIYNH55hVo", // Assistance Signature / starbooth-pro - 4 - Comment réparer un bourrage papier
  // Cinebooth 150 (Citizen CZ-01), playlist "Photobooth".
  citizenPaper: "https://youtu.be/qPPVA1Bxaco", // Ça n'imprime plus : comment remplacer le papier et l'encre
};

const COMMON = {
  badge: "Impression en pause",
  detail: "Vous pouvez continuer à prendre des photos : elles s'imprimeront dès que le problème sera réglé.",
  qrCaption: "Référent : scannez pour la procédure",
};

// Same DNP alerts for every booth type, only the videos differ.
// Slideshow shown on the paper popups (images in lib/popup-images/, one set
// per printer model): how to load the paper, in the operator's words.
const DS620_PAPER_SLIDES = [
  { image: "ds620-load-1.jpg", caption: "1. Dérouler par l'extérieur, comme un rouleau de PQ" },
  { image: "ds620-load-2.jpg", caption: "2. Faire tourner le rouleau à la main, de haut en bas : le papier avance dans l'imprimante jusqu'au bip" },
];

// Short silent loop of the procedure video (YouTube Zzl-L60KPQ4, 2:00-2:15,
// sped up x1.5), served by the dashboard (public/popup-clips/) and played in
// the paper popups; the agent downloads it once (SHA-256 checked). The slides
// are the fallback when the clip cannot be played.
const DS620_PAPER_CLIP = {
  name: "ds620-load.mp4",
  path: "/popup-clips/ds620-load.mp4",
  sha256: "3D22B53B05589E3BBA19A3665CBE30ED14329316A5AF7CF3A345A011679EBE03",
  caption: "Dérouler par l'extérieur, puis faire tourner le rouleau à la main de haut en bas : le papier avance jusqu'au bip",
};

// Citizen CZ-01 (Cinebooth 150): supplier's tutorial (YouTube BoFqx95_oMU,
// Arcenciel Sublimation, 0:44-0:57, x1.5): flanges on the roll, roll in,
// paper pushed in until the beep, drawer closed.
const CITIZEN_PAPER_CLIP = {
  name: "citizen-load.mp4",
  path: "/popup-clips/citizen-load.mp4",
  sha256: "7824B70668EC9A5EB791790FCA780AE7FEDB906535521EEC50E44CCB1225CCFC",
  caption: "Mettre les flasques de chaque côté du rouleau, insérer le rouleau, pousser le papier jusqu'au bip puis refermer",
};

// Few prints left (agent >= 1.44.0): no popup, only the bottom-right badge
// showing the count (9 down to 1, updated live); tapping it opens the popup.
// `{n}` is replaced by the count, `titleOne` is used for the last print.
// At 0 the "paper" alert takes over, as before.
const LOW_PAPER = 9;

function lowPaperAlert(message) {
  return {
    id: "paperLow",
    whenLow: LOW_PAPER,
    minimized: true,
    badge: "Papier bientôt terminé",
    title: "Plus que {n} photos à imprimer",
    titleOne: "Plus qu'une photo à imprimer",
    message,
    detail: null,
    qrCaption: null,
    url: null,
  };
}

function dnpAlerts({ paperUrl, jamUrl, paperSlides = null, paperClip = null, lowPaperMessage }) {
  return [
    lowPaperAlert(lowPaperMessage),
    {
      ...COMMON,
      // 1200 "ribbon end" while the printer still counts prints left: paper
      // and ribbon come as one kit and end together, so the ribbon is broken
      // or not the paper's (photobooth22 / PRO-31, 2026-12-03: 347 left, and
      // the "no paper" popup sent the referent to reload paper).
      // `withPrintsLeft` (agent >= 1.56.0): only with prints left; at 0 the
      // kit is really finished and the "paper" alert below shows. Older
      // agents ignore it and always show this one for 1200.
      id: "ribbon",
      codes: [1200],
      withPrintsLeft: true,
      // Seen as a ribbon jam on PRO-31 (2026-12-03). House rule: no repair on
      // site, the whole consumable (paper + ribbon) is replaced, so the same
      // procedure as the "paper" alert (slides, clip, video).
      slides: paperSlides,
      clip: paperClip,
      title: "Problème de ruban d'encre",
      message: "Appelez votre référent événement : par précaution, remplacer tout le consommable (papier + ruban).",
      detail: "Vous pouvez continuer à prendre des photos : elles s'imprimeront dès que le consommable sera remplacé.",
      url: paperUrl,
    },
    {
      ...COMMON,
      // 1500: the size set in the printer and the ribbon's do not match (manual):
      // a ribbon from another kit, or a kit of the wrong size.
      id: "mismatch",
      codes: [1500],
      title: "Mauvais format de papier ou de ruban",
      message: "Appelez votre référent événement : le papier et le ruban doivent venir du même kit, au format prévu pour cette borne.",
      url: paperUrl,
    },
    {
      ...COMMON,
      id: "paper",
      codes: [1100, 1200],
      whenEmpty: true,
      slides: paperSlides,
      clip: paperClip,
      title: "Plus de papier photo",
      message: "Appelez votre référent événement pour remettre du papier.",
      detail: "Vous pouvez continuer à prendre des photos : elles s'imprimeront dès que le papier sera remis.",
      url: paperUrl,
    },
    {
      ...COMMON,
      // 1400 "ribbon error" (Gutenprint): a ribbon jam (SIGNATURE-10, 2026-12-17), or
      // the kit loaded the wrong way round after a reload. The id dates from when
      // only the second was known: kept, agents and open alerts know it.
      id: "paperWrong",
      codes: [1400],
      slides: paperSlides,
      clip: paperClip,
      title: "Ruban d'encre bloqué",
      message: "Appelez votre référent événement : sortir le papier et le ruban, puis les remettre dans le bon sens. Si ça recommence, remplacer tout le consommable.",
      detail: "Bien suivre le sens indiqué dans la vidéo. Vous pouvez continuer à prendre des photos : elles s'imprimeront dès que le ruban sera remis.",
      url: paperUrl,
    },
    {
      ...COMMON,
      id: "jam",
      codes: [1300],
      title: "Bourrage papier",
      message: "Appelez votre référent événement pour dégager le papier.",
      url: jamUrl,
    },
    {
      ...COMMON,
      id: "open",
      codes: [1000, 1010],
      title: "Imprimante ouverte",
      message: "Appelez votre référent événement pour refermer l'imprimante, avec son bac à chutes bien en place.",
      // A warning is enough here, no procedure video.
      url: null,
    },
    {
      ...COMMON,
      id: "error",
      // 1600 and 2000 up: only cleared by switching the printer off and on, and
      // what it had in memory is lost (manual).
      otherErrors: true,
      title: "Problème d'imprimante",
      message: "Appelez votre référent événement : éteindre l'imprimante, puis la rallumer. Si l'erreur revient, contacter le technicien.",
      detail: "Vous pouvez continuer à prendre des photos : elles restent disponibles en numérique.",
      url: null,
    },
  ];
}

// Booth camera not detected: shown when the camera dslrBooth uses has been
// missing for about a minute (agent >= 1.37.0, booths only), in red: the
// booth cannot take photos. Per type:
// - Cinebooths: the camera is switched on by hand, inside the booth. Clip
//   from "Comment démarrer le photobooth" (Photobooth Paris, 1:54-2:14,
//   x1.5): opening the booth, pressing the camera's ON button.
// - Signature: nothing to switch on, a missing camera is a failure: call the
//   technician.
const CAMERA_COMMON = {
  ...COMMON,
  id: "camera",
  severity: "critical",
  badge: "Photobooth à l'arrêt",
};

const CAMERA_OFF_ALERT = {
  ...CAMERA_COMMON,
  title: "Appareil photo éteint",
  message: "Ouvrez le booth et allumez l'appareil photo (bouton ON).",
  detail: "Si l'écran indique encore qu'aucune caméra n'est détectée, relancez LumaBooth.",
  url: "https://youtu.be/yJ0xvc2KWIE?t=114",
  clip: {
    name: "camera-on.mp4",
    path: "/popup-clips/camera-on.mp4",
    sha256: "AA4DB27E06C2EFECAAB552061C836525E90DA55F07C1D4E0F3F7DE7651E16807",
    caption: "Ouvrir le booth, puis appuyer sur le bouton ON de l'appareil photo",
  },
};

const CAMERA_FAILURE_ALERT = {
  ...CAMERA_COMMON,
  title: "Appareil photo non détecté",
  message: "Appelez votre référent événement : il faut contacter le technicien.",
  detail: "Le photobooth ne peut pas prendre de photos tant que l'appareil n'est pas détecté.",
  url: null,
};

export const CAMERA_ALERTS = {
  Signature: CAMERA_FAILURE_ALERT,
  "Cinebooth 150": CAMERA_OFF_ALERT,
  "Cinebooth Illimité": CAMERA_OFF_ALERT,
};

// Cinebooth 150: the prints included are used up. That is the normal end of
// the printing, not a problem (Niels, 2026-12-14): nothing to reload, no
// message to the team, only the badge after the countdown. The Citizen ends
// its kit on 1200 "ribbon end" with a few prints still counted (2 on
// CINEBOOTH-32), or on 1100 / 0 left. With more than LOW_PAPER prints left the
// paper or the ribbon is broken: `maxLeft` (agent >= 1.73.0) then leaves it to
// the alert below. Older agents ignore it and show this one for any 1100 or
// 1200, which the server (WhatsApp) and the dashboard put right (lib/history.js
// kitFinished).
export const FINISHED_MAX_LEFT = LOW_PAPER;

const KIT_FINISHED_ALERT = {
  id: "finished",
  codes: [1100, 1200],
  maxLeft: FINISHED_MAX_LEFT,
  whenEmpty: true,
  minimized: true,
  badge: "Impressions terminées",
  title: "Toutes les impressions incluses ont été utilisées",
  message: "Vous pouvez continuer à prendre des photos : elles restent disponibles en numérique.",
  detail: null,
  qrCaption: null,
  url: null,
};

function kitFinishedAlerts(alerts) {
  return alerts.flatMap((alert) => alert.id === "ribbon" ? [KIT_FINISHED_ALERT, { ...alert, codes: [1100, 1200], title: "Problème de papier ou de ruban" }] : alert.id === "paper" ? [] : [alert]);
}

// Booths whose paper the event referent reloads.
const RELOAD_LOW_PAPER = "Contactez votre référent pour procéder au changement du papier.";

export const PRINTER_ALERTS = {
  Signature: dnpAlerts({ paperUrl: VIDEOS.signaturePaper, jamUrl: VIDEOS.jam, paperSlides: DS620_PAPER_SLIDES, paperClip: DS620_PAPER_CLIP, lowPaperMessage: RELOAD_LOW_PAPER }),
  "Cinebooth Illimité": dnpAlerts({ paperUrl: VIDEOS.cineboothIllimitePaper, jamUrl: VIDEOS.jam, paperSlides: DS620_PAPER_SLIDES, paperClip: DS620_PAPER_CLIP, lowPaperMessage: RELOAD_LOW_PAPER }),
  // The Citizen CZ-01 answers the DNP protocol with the same codes (1000 cover
  // open, 1200 ribbon end seen on PHOTOBOOTH-26). No Citizen jam video yet.
  // 150 prints included: the paper is not reloaded, the end is no problem.
  "Cinebooth 150": kitFinishedAlerts(dnpAlerts({
    paperUrl: VIDEOS.citizenPaper, jamUrl: null, paperClip: CITIZEN_PAPER_CLIP,
    lowPaperMessage: "Une fois le papier terminé, vous pourrez toujours faire des photos numériques.",
  })),
};

// Panel shown once per power-on, for the person who installs the booth (agent
// >= 1.69.0, booths only): is everything plugged in and ready? The agent checks
// each item and picks its text here; what is missing turns green by itself once
// fixed. Closed by "OK", or alone: a booth restarted during an event must not
// stay behind it.

// Does the paper have to be changed before leaving (Niels, 2026-12-16)? Fewer
// prints left than `changeBelow`: yes. From there up to `guestsUpTo`: it depends
// on the number of guests. No `guestsUpTo`: nothing in between.
const STARTUP_PAPER = {
  Signature: { changeBelow: 150, guestsUpTo: 300 },
  "Cinebooth 150": { changeBelow: 100 },
  "Cinebooth Illimité": { changeBelow: 150, guestsUpTo: 300 },
};

const STARTUP_CAMERA_MISSING = {
  Signature: "Non détecté. Vérifiez son câble USB, puis prévenez l'équipe si rien ne change.",
  "Cinebooth 150": "Non détecté. Ouvrez la borne et allumez l'appareil photo (bouton ON).",
  "Cinebooth Illimité": "Non détecté. Ouvrez la borne et allumez l'appareil photo (bouton ON).",
};

// When the PC is said to be unwell: on the dashboard ("Santé PC") and on this
// panel, agent >= 1.71.0. Sizes in GB, the rest in percent, degrees and days.
export const HEALTH_LIMITS = { diskFreeBad: 5, diskFreeWarn: 20, wearBad: 90, wearWarn: 75, diskHot: 70, memoryFull: 90, crashDays: 7 };

// The small graphs at the bottom of the panel: where the booth stands between
// `min` and `max`. A zone goes up to `to`; its limits are written under the bar.
// \u00a0: a number and its unit stay on one line.
const startupGauges = (paper, full = paper.guestsUpTo ? 400 : 150) => [
  { id: "prints", label: "Tirages restants", value: "{n}", min: 0, max: full, zones: [
    { to: paper.changeBelow, state: "bad" }, ...(paper.guestsUpTo ? [{ to: paper.guestsUpTo, state: "warn" }] : []), { to: full, state: "ok" }] },
  { id: "disk", label: "Place sur le disque", value: "{n}\u00a0Go", min: 0, max: 100, zones: [
    { to: HEALTH_LIMITS.diskFreeBad, state: "bad" }, { to: HEALTH_LIMITS.diskFreeWarn, state: "warn" }, { to: 100, state: "ok" }] },
  { id: "memory", label: "Mémoire utilisée", value: "{n}\u00a0%", min: 0, max: 100, zones: [
    { to: HEALTH_LIMITS.memoryFull, state: "ok" }, { to: 100, state: "warn" }] },
  // Left out when the disk does not give it.
  { id: "diskTemperature", label: "Température du disque", value: "{n}\u00a0°C", min: 0, max: 90, zones: [
    { to: HEALTH_LIMITS.diskHot, state: "ok" }, { to: 90, state: "warn" }] },
];

const startupCheck = (type) => ({
  headline: {
    wait: "Vérification en cours…",
    ok: "La borne est prête",
    one: "1 point à vérifier",
    many: "{n} points à vérifier",
  },
  checked: "Dernière vérification à {time}",
  closing: "Cette fenêtre se ferme toute seule dans {time}",
  button: "OK",
  waiting: "Vérification…",
  paper: STARTUP_PAPER[type],
  closeAfter: { ok: 120, problem: 600 },
  gauges: startupGauges(STARTUP_PAPER[type]),
  health: HEALTH_LIMITS,
  items: [
    {
      id: "printer",
      label: "Imprimante",
      ok: "Prête. Tirages restants : {n}.",
      okNoCount: "Prête.",
      printing: "Impression en cours.",
      change: "Changez le papier. Tirages restants : {n}.",
      guests: "Papier à changer selon le nombre d'invités. Tirages restants : {n}.",
      empty: "Changez le papier : il n'y a plus aucun tirage.",
      error: "{label}.",
      silent: "Branchée, mais elle ne répond pas. Éteignez-la puis rallumez-la.",
      missing: "Non détectée. Allumez-la et vérifiez son câble USB.",
    },
    {
      id: "camera",
      label: "Appareil photo",
      ok: "Détecté.",
      unknown: "À vérifier en prenant une photo de test.",
      missing: STARTUP_CAMERA_MISSING[type],
    },
    {
      id: "lights",
      label: "Lumières",
      ok: "Boîtier détecté.",
      driver: "Boîtier branché mais pas reconnu : prévenez l'équipe.",
      missing: "Boîtier non détecté. Vérifiez son câble USB.",
    },
    {
      id: "internet",
      label: "Internet",
      ok: "Connecté.",
      missing: "Pas de connexion. Vérifiez la box 4G (allumée, câble branché) ou le Wi-Fi.",
    },
    {
      id: "software",
      label: "LumaBooth",
      ok: "Ouvert.",
      missing: "Pas ouvert. Lancez-le avec son icône sur le bureau.",
    },
    {
      id: "pc",
      label: "Ordinateur",
      ok: "En bonne santé.",
      problem: "{label}. Prévenez l'équipe.",
      // Put together in {label}.
      diskFull: "Disque plein ({n}\u00a0Go libres)",
      diskLow: "Disque presque plein ({n}\u00a0Go libres)",
      diskSick: "Disque en mauvais état",
      diskWorn: "Disque usé à {n}\u00a0%",
      diskHot: "Disque très chaud ({n}\u00a0°C)",
      memory: "Mémoire pleine à {n}\u00a0%",
      blueScreen: "Windows a planté récemment",
      appCrash: "LumaBooth a planté récemment",
    },
  ],
});

export const STARTUP_CHECKS = Object.fromEntries(KIOSK_TYPES.map((type) => [type, startupCheck(type)]));

// Each one is drawn once per server instance: 16 ms of computing apiece, up to
// six per booth, drawn again at every request, was most of what the project
// cost on Vercel (2026-12-11).
const qrCache = new Map();

export async function qrPng(url) {
  if (!url) return null;
  if (!qrCache.has(url)) {
    const png = QRCode.toBuffer(url, { width: 600, margin: 2, errorCorrectionLevel: "M" }).then((data) => data.toString("base64"));
    png.catch(() => qrCache.delete(url));
    qrCache.set(url, png);
  }
  return qrCache.get(url);
}

