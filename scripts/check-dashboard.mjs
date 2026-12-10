// Smoke test of public/app.js: loads the whole dashboard script in a fake DOM,
// renders the booths table and the Configuration tab with realistic data, and
// fails on any runtime error (e.g. a helper function that no longer exists).
// Usage: node scripts/check-dashboard.mjs
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");

class FakeElement {
  constructor(tag = "div") {
    this.tag = tag;
    this.children = [];
    this.hidden = false;
    this.textContent = "";
    this.value = "";
    this.dataset = {};
    this.className = "";
    const classes = new Set();
    this.classList = {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
      toggle: (c, on) => ((on ?? !classes.has(c)) ? classes.add(c) : classes.delete(c)),
    };
  }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  addEventListener() {}
  focus() {}
  blur() {}
}

const elements = {};
const document = {
  createElement: (tag) => new FakeElement(tag),
  getElementById: (id) => (elements[id] ||= new FakeElement()),
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener: () => {},
  activeElement: null,
  visibilityState: "visible",
};

const now = new Date().toISOString();
const printer = (extra) => ({
  name: "DP-DS620", default: true, connection: "usb", connected: true, status: "Normal",
  errorState: 0, queueJobs: 0, workOffline: false, manufacturer: "Dai Nippon Printing", ...extra,
});

const booths = {
  boothTypes: ["Station mère", "Signature"],
  chromeHead: "158.0.8127.108",
  dnpCodes: { 0: "En attente", 1: "Impression", 1100: "Fin de papier", 1300: "Bourrage papier" },
  unknownCodesSeen: [4242],
  booths: [
    {
      boothId: "ONLINE-FULL", type: "Signature", smartFlash: false, rename: { name: "PHOTOBOOTH-27" }, online: true, ageSeconds: 5, receivedAt: now,
      status: {
        agentVersion: "1.16.0", internet: true, spooler: "Running", printerAlert: "jam", paperOutPopup: true,
        network: { type: "wifi", name: "Salle", signal: 35, latencyMs: 220, packetLoss: 33, failedHeartbeats: 1 },
        arduino: [{ name: "USB-SERIAL CH340 (COM7)", com: "COM7", usbId: "VID_1A86&PID_7523", present: true, driverMissing: false }],
        fonts: { expected: 23, missing: ["Amarillo.ttf", "gabriola.ttf"], errors: [{ name: "gabriola.ttf", error: "Access denied" }], checkedAt: now },
        templateFonts: {
          templates: 591,
          missing: [
            { font: "HelveticaNeue", count: 20, templates: [{ name: "20261203F111126-26", savedAt: now }, { name: "20260623_F260526-62", savedAt: "2026-06-18T22:12:25.000Z" }] },
            { font: "Old Font", count: 1, templates: [{ name: "2024 wedding", savedAt: "2024-05-01T10:00:00.000Z" }] },
          ],
          checkedAt: now,
        },
        stripPrinter: { main: "DP-DS620", secondary: "", mainCut: "CUT_STANDARD", fix: false, ok: false, problems: ["no secondary printer chosen in the booth software", "secondary printer settings never saved (printer_settings_2.xml missing)"], differences: [], lastFix: [], errors: [], checkedAt: now },
        firewall: {
          apps: [
            { app: "LumaBooth", exe: "C:\\Program Files\\dslrBooth\\LumaBooth.exe", ok: true, actions: [], errors: [], fixedAt: now, lastFix: ["rule 'LumaBooth' set to allow LumaBooth.exe on every profile"] },
            { app: "dslrBooth", exe: "C:\\Program Files\\dslrBooth\\dslrBooth.exe", ok: false, actions: [], errors: ["rule 'dslrBooth': Access is denied."], fixedAt: null, lastFix: null },
          ],
          checkedAt: now,
        },
        printerSetup: [
          { driver: "DP-DS620", hardwareId: "USBPRINT\\Dai_Nippon_Printing_C84D", device: "DP-DS620", port: "USB001", problemCode: 28, queue: null, others: [] },
          { driver: "DP-QW410", hardwareId: "USBPRINT\\X", device: null, port: null, problemCode: null, queue: null,
            others: [{ name: "DP-DS620A", hardwareIds: ["USBPRINT\\Dai_Nippon_Printing_ABCD"] }] },
          { driver: "OK", hardwareId: "Y", device: "OK", port: "USB002", problemCode: 0, queue: "OK", others: [] },
          { driver: "USB-ONLY", hardwareId: "Z", device: null, port: null, problemCode: null, queue: null, others: [],
            usb: { instanceId: "USB\\VID_1452&PID_8B01\\DS6C27054244", status: "OK", problemCode: 0, service: "usbprint", children: [],
              usbPrint: [{ instanceId: "USBPRINT\\Dai_Nippon_Printing_C84D\\7&1&0&USB001", present: false, hardwareIds: ["USBPRINT\\Dai_Nippon_Printing_C84D"] }] } },
        ],
        printerRepair: { driver: "DP-DS620", device: "USBPRINT\\X&USB001", at: now, action: null, ok: false, error: "USB port 'USB001' not found" },
        drivers: [{ name: "DP-DS620", installed: true }, { name: "Other", installed: false, error: "boom" }],
        lights: { path: "C:/dslrBooth/PROJET_LUMIERES/DSLR_Tiggers.bat", com: "COM6", expected: "COM7", smartFlash: true, ok: false, arduinoSeen: true },
        displays: {
          monitors: [
            { maker: "IVM", model: "PL2492H", serial: "1234", connection: "HDMI", active: true, instance: "DISPLAY\\A" },
            { maker: "IVM", model: "PL2492H", serial: "16843009", connection: "DisplayPort", active: true, instance: "DISPLAY\\B" },
          ],
          adapters: [{ name: "Intel(R) UHD Graphics", status: "OK" }, { name: "Parsec Virtual Display Adapter", status: "OK" }],
        },
        kiosk: { appliedAt: now, done: ["power", "oobe", "scaling", "users"], errors: ["shortcuts: boom"], shortcutsFixed: 1, autoLogon: "booth" },
        autoLogon: { enabled: false, user: null, domain: null, registryPwd: false, domainOk: true,
          unattended: { unattended: false, delaySeconds: null, source: "power-on", checkedAt: now } },
        chromeUpdate: { at: now, version: "158.0.8127.89", previous: null, updater: "GoogleUpdater", policyFixed: [], error: null },
        installs: [{ name: "Notepad++", installed: true, error: null }, { name: "X", installed: false, error: "boom" }],
        cleanup: { at: now, removed: ["Microsoft.BingNews"], errors: ["OneDrive: boom"] },
        hardware: { manufacturer: "GEEKOM", model: "A7", acPowerRecovery: null, source: null },
        camera: { expected: "USB CAMERA", present: ["Apple iPhone"], ok: false },
        software: [
          { app: "dslrBooth", version: "7.49.3.1", running: true, startedAt: now, window: "fullscreen",
            autostart: [{ source: "startup", scope: "booth", name: "dslrBooth.lnk", command: "C:/dslrBooth.exe", maximized: true, enabled: true }] },
          { app: "LumaBooth", version: "1.2", running: false, startedAt: null, window: null,
            autostart: [{ source: "run", scope: "all", name: "Luma", command: "luma.exe", maximized: false, enabled: false }] },
        ],
        startScreenVideo: { app: "dslrBooth", targets: [{ app: "dslrBooth", path: "C:/booth/x.mp4", ok: false, error: "in use" }] },
        eventSettings: { settings: ["IsShowTemplateDuringLiveViewEnabled=true", "NotIsShowTemplateDuringLiveViewEnabled=false", "LiveViewStartScreen=true"], events: 42, ok: 41, fixed: 12, failed: [{ file: "x.lcfg", error: "in use" }] },
        stickerPacks: { packs: ["noel 80"], events: 7, filled: 160, missing: ["logo-client.png"], failed: [] },
        dnpDevices: [{ statusCode: 1300, mediaRemaining: 12 }],
        printers: [
          printer({ dnp: { mediaRemaining: 12, statusCode: 1300, errors: [] }, queueJobs: 2, oldestJobSeconds: 300,
            jobs: [{ document: "a.jpg", status: "Printing", pagesPrinted: 0, totalPages: 1 }] }),
          printer({ name: "HP", default: false, connection: "network", status: "PaperOut", errorState: 4 }),
        ],
      },
    },
    { boothId: "OFFLINE-OLD", type: "Signature", online: false, ageSeconds: 9000, receivedAt: now,
      status: { agentVersion: "1.2.0", software: [], internet: false, spooler: "Stopped", printers: [],
        autoLogon: { enabled: false, domainOk: true, unattended: { unattended: true, delaySeconds: 42, source: "boot", checkedAt: now } } } },
    { boothId: "NO-STATUS", online: false, ageSeconds: null, receivedAt: null, status: null },
  ],
};

const printerAlerts = {
  dnpCodes: booths.dnpCodes,
  codesSeen: [{ code: 4242, firstSeen: now, firstBooth: "X", lastSeen: now, lastBooth: "Y", count: 2 }],
  mediaEnds: [
    { id: "a", boothId: "PRO-31", code: 1200, model: "DS620", remaining: 347, at: now, endedAt: now, remainingAfter: 400 },
    { id: "b", boothId: "CINE-2", code: 1200, model: "DS620", remaining: 3, at: now, endedAt: now, remainingAfter: 3 },
    { id: "c", boothId: "SIG-9", code: 1100, model: "DS620", remaining: 0, at: now },
    { id: "d", boothId: "SIG-8", code: 1500, model: "DS620", remaining: null, at: now },
  ],
  types: [
    { type: "Signature", note: "DNP", alerts: [
      { id: "paperLow", whenLow: 9, minimized: true, title: "Plus que {n} photos à imprimer", message: "m", detail: null, url: null, qrDataUrl: null },
      { id: "paper", codes: [1100], whenEmpty: true, title: "Plus de papier", message: "m", detail: "d", url: "https://x", qrDataUrl: "data:," },
      { id: "error", otherErrors: true, title: "Problème", message: "m", detail: "d", url: null, qrDataUrl: null },
    ] },
    { type: "Station mère", note: "aucune", alerts: [] },
  ],
};

const fetch = async (path) => ({
  status: 200,
  ok: true,
  json: async () => (String(path).startsWith("/api/printer-alerts") ? printerAlerts : booths),
});

const globals = {
  document,
  Node: FakeElement,
  fetch,
  localStorage: { getItem: () => "token", setItem() {}, removeItem() {} },
  location: { hash: "", pathname: "/" },
  history: { replaceState() {} },
  confirm: () => false,
  setTimeout: () => 0,
  clearTimeout: () => {},
};

const run = new Function(...Object.keys(globals),
  `${source}\nreturn { refresh, loadConfig, boothRow, showTab };`);

const app = run(...Object.values(globals));

await app.refresh();
const rendered = document.getElementById("booths").children.length;
if (document.getElementById("error").textContent) throw new Error("booths: " + document.getElementById("error").textContent);
if (rendered !== booths.booths.length) throw new Error(`expected ${booths.booths.length} rows, got ${rendered}`);

// A card that renders nothing is the failure this harness exists for: the
// stickers one is read back from the row it was just drawn into.
const flatten = (node) =>
  typeof node === "string" ? node : (node.textContent || "") + (node.children || []).map(flatten).join(" ");
const rows = flatten(document.getElementById("booths")).replace(/\s+/g, " ");
for (const expected of ["Pilote Other : erreur", "Stickers : 1 introuvable", "Vidéo d'accueil (dslrBooth) : erreur", "Notepad++ & Chrome 158.0.8127.89", "X : installation en erreur", "12 tirages - 2 en file", "Vidéo, Polices & Stickers : pas d'info"]) {
  if (!rows.includes(expected)) throw new Error(`missing from the booth rows: ${expected}`);
}
for (const removed of ["Pare-feu", "Pilote DP-DS620", "Mode kiosque", "Nettoyage", "Prête", "réglages forcés"]) {
  if (rows.includes(removed)) throw new Error(`should not be in the booth rows: ${removed}`);
}

const stats = flatten(document.getElementById("stats")).replace(/\s+/g, " ");
if (!stats.includes("Signature 2 1") || !stats.includes("Total 3 1")) throw new Error(`stats: ${stats}`);

await app.loadConfig();
if (document.getElementById("error").textContent) throw new Error("config: " + document.getElementById("error").textContent);
const cards = document.getElementById("config").children.length;
if (cards < 2) throw new Error(`expected config cards, got ${cards}`);

console.log(`dashboard OK: ${rendered} booth rows, ${cards} configuration cards`);
