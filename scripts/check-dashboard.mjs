// Smoke test of public/app.js: loads the whole dashboard script in a fake DOM,
// renders the booths table and the Configuration tab with realistic data, and
// fails on any runtime error (e.g. a helper function that no longer exists).
// Usage: node scripts/check-dashboard.mjs
import { readFileSync } from "node:fs";
import { nextHistory } from "../lib/history.js";
import { nextSensorHistory } from "../lib/sensor-history.js";
import { HEALTH_LIMITS } from "../lib/printer-alerts.js";
import { nextSighting, stolenVariables } from "../lib/stolen-booths.js";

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
  setAttribute(name, value) { this[name] = value; }
  replaceChildren(...nodes) { this.children = nodes; }
  addEventListener() {}
  focus() {}
  blur() {}
}

const elements = {};
const document = {
  createElement: (tag) => new FakeElement(tag),
  createElementNS: (ns, tag) => new FakeElement(tag),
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
  healthLimits: HEALTH_LIMITS,
  dnpCodes: { 0: "En attente", 1: "Impression", 1100: "Fin de papier", 1300: "Bourrage papier" },
  unknownCodesSeen: [4242],
  booths: [
    {
      printerSince: { code: 1300, since: new Date(Date.parse(now) - 754000).toISOString(), atLeast: false },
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
        health: { checkedAt: now, bootedAt: now, processor: "Test CPU", processorLoad: 12, memoryGB: 15.7, memoryUsed: 93, diskGB: 476, diskFreeGB: 3.2,
          disks: [{ name: "SSD", health: "Healthy", temperature: 41, wear: 80, powerOnHours: 1200 }],
          blueScreens: { count: 1, last: new Date(Date.parse(now) - 86400000).toISOString() }, powerLosses: { count: 4, last: now },
          diskErrors: null, appCrashes: { count: 1, last: "2026-01-02T10:00:00.000Z" } },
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
        dnpDevices: [{ statusCode: 1300, mediaRemaining: 12, sensors: { head: 31, media: 26, humidity: 41, raw: "HDT-031;MDT-026;HMD-041", at: now } }],
        printers: [
          printer({ dnp: { mediaRemaining: 12, statusCode: 1300, errors: [] }, queueJobs: 2, oldestJobSeconds: 300,
            jobs: [{ document: "a.jpg", status: "Printing", pagesPrinted: 0, totalPages: 1 }] }),
          printer({ name: "HP", default: false, connection: "network", status: "PaperOut", errorState: 4 }),
        ],
      },
    },
    { boothId: "OFFLINE-OLD", type: "Signature", stolen: { since: now, sightings: [{ from: now, to: now, ip: "203.0.113.7", city: "Lille", network: "Livebox-TEST" }] }, online: false, ageSeconds: 9000, receivedAt: now,
      status: { agentVersion: "1.2.0", health: { checkedAt: now, memoryUsed: 40, diskFreeGB: 200, diskGB: 476, disks: { name: "SSD", health: "Healthy", wear: 0 } }, printerAlert: "camera", camera: { expected: "ZV-1F", present: [], ok: false }, software: [], internet: false, spooler: "Stopped", printers: [],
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

const clock = Math.floor(Date.parse(now) / 1000);
const history = {
  serverTime: now,
  since: new Date((clock - 3 * 86400) * 1000).toISOString(),
  booths: { "ONLINE-FULL": {
    segments: [[clock - 90000, clock - 80000, 0], [clock - 80000, clock - 70000, 1], [clock - 7200, clock - 60, 0]],
    error: null,
    errors: [[clock - 85000, clock - 84000, "camera"], [clock - 700, clock - 60, 1300]],
  } },
};

// Printer sensors: every 30 min, the last one 200 s before the jam.
const sensorSample = (ago, head) => [clock - ago, "00000", head, 120, 60, 0];
const sensors = { serverTime: now, booths: { "ONLINE-FULL": {
  keys: ["HDT", "MDT", "HMD", "PJM"],
  samples: [sensorSample(4500, 130), sensorSample(2700, 131), sensorSample(900, 129), [clock - 30, "00100", 150, 121, 95, 1]],
} } };

const fetch = async (path) => ({
  status: 200,
  ok: true,
  json: async () => (String(path).startsWith("/api/printer-alerts") ? printerAlerts : String(path).startsWith("/api/history") ? history : String(path).startsWith("/api/sensors") ? sensors : booths),
});

const globals = {
  document,
  Node: FakeElement,
  fetch,
  localStorage: { getItem: () => "token", setItem() {}, removeItem() {} },
  location: { hash: "", pathname: "/" },
  history: { replaceState() {} },
  innerWidth: 1000,
  innerHeight: 800,
  confirm: () => false,
  setTimeout: () => 0,
  clearTimeout: () => {},
};

const run = new Function(...Object.keys(globals),
  `${source}\nreturn { refresh, loadConfig, loadHistory, historyIntervals, historyProblems, median, historyOpen, boothRow, showTab, processorBelowSpecs, healthCell, openCard: (node) => detailCards.get(node)?.(), titleCard, printersCell, setHistoryPeriod: (p) => { historyPeriod = p; } };`);

const app = run(...Object.values(globals));

await app.refresh();
const rendered = document.getElementById("booths").children.length;
if (document.getElementById("error").textContent) throw new Error("booths: " + document.getElementById("error").textContent);
if (rendered !== booths.booths.length) throw new Error(`expected ${booths.booths.length} rows, got ${rendered}`);

// A card that renders nothing is the failure this harness exists for: the
// stickers one is read back from the row it was just drawn into.
const flatten = (node) =>
  typeof node === "string" ? node : (node.textContent || "") + (node.children || []).map(flatten).join(" ");
const cells = flatten(document.getElementById("booths")).replace(/\s+/g, " ");
// What a tap opens (Network, Smart Flash, printers, Programmes, Santé PC).
const tapped = [];
const openAll = (node) => { if (node?.dataset?.card) tapped.push(flatten(app.openCard(node))); for (const child of node?.children || []) openAll(child); };
openAll(document.getElementById("booths"));
const rows = `${cells} ${tapped.join(" ")}`.replace(/\s+/g, " ");
// Fine, so only behind a tap; the port and "Script OK" nowhere in the cells.
for (const hidden of ["dslrBooth 7.49.3.1 · Luma 1.2 · Agent 1.16", "COM7", "Script OK", "Salle"]) {
  if (cells.includes(hidden)) throw new Error(`should only be behind a tap: ${hidden}`);
}
if (!cells.includes("Imprimante secondaire (bandelettes) pas prête") || cells.includes("Secondaire KO")) throw new Error("secondary printer: a Programmes line");
if (cells.includes("Retirer") || cells.includes("Retrouvée")) throw new Error("no more remove / stolen buttons");
// Phones: one badge per column, "Error" / "Update" / "OK" for the programs.
const phone = [];
const collectPhone = (node) => { if (String(node?.className || "").includes("phone-only")) phone.push(flatten(node).trim()); for (const c of node?.children || []) collectPhone(c); };
collectPhone(document.getElementById("booths"));
if (!phone.includes("Error") || !phone.includes("KO")) throw new Error(`phone badges: ${phone.join(" | ")}`);
// The printer cell is one badge per printer; its name and queue are in the card.
if (!cells.includes("KO") || cells.includes("a.jpg") || !rows.includes("a.jpg")) throw new Error("a printer in error is one KO badge, its queue in the card");
for (const expected of ["Programmes", "Smart Flash", "Port COM7", "Network", "Réseau Salle", "Signal Wi-Fi 35 %"]) {
  if (!rows.includes(expected)) throw new Error(`missing from the cards: ${expected} in ${tapped.join(" | ").slice(0, 1500)}`);
}
for (const expected of ["Pilote Other : erreur", "Vidéo d'accueil (dslrBooth) : erreur", "Notepad++ & Chrome 158.0.8127.89", "X : installation en erreur", "dslrBooth 7.49.3.1", "LumaBooth 1.2", "Agent 1.16", "depuis 12 min", "Vidéo, Polices & Stickers : pas d'info", "IP 203.0.113.7 · Livebox-TEST · Lille", "✗ Disque plein (3.2 Go libres)", "✗ Écran bleu", "! Disque usé à 80 %", "! Mémoire pleine à 93 %"]) {
  if (!rows.includes(expected)) throw new Error(`missing from the booth rows: ${expected}`);
}
const late = [];
const collect = (node) => { if (node?.className === "late") late.push(flatten(node)); for (const child of node?.children || []) collect(child); };
collect(document.getElementById("booths"));
if (!late.includes("Stickers")) throw new Error(`stickers not in orange: ${late}`);
// Power-on checks that failed show in the cell; when fine, only in the card.
for (const failed of ["Pare-feu dslrBooth : non réparé", "Mode kiosque : 1 erreur", "Nettoyage de Windows : 1 erreur", "Réglages forcés des events (3) : 41/42 events"]) {
  if (!cells.includes(failed)) throw new Error(`a failed check belongs in the cell: ${failed}`);
}
for (const fine of ["Pare-feu LumaBooth", "Pilote DP-DS620"]) {
  if (cells.includes(fine) || !rows.includes(fine)) throw new Error(`a fine check is only in the card: ${fine}`);
}
for (const removed of ["Prête", "Plein écran", "introuvable", "Appareil photo non détecté", "LumaBooth a planté"]) {
  if (cells.includes(removed)) throw new Error(`should not be in the booth rows: ${removed}`);
}

const stats = flatten(document.getElementById("stats")).replace(/\s+/g, " ");
if (!stats.includes("Signature 2 1") || !stats.includes("Total 3 1")) throw new Error(`stats: ${stats}`);

await app.loadConfig();
if (document.getElementById("error").textContent) throw new Error("config: " + document.getElementById("error").textContent);
const cards = document.getElementById("config").children.length;
if (cards < 2) throw new Error(`expected config cards, got ${cards}`);

// Historique tab: 5 h by default, then 24 h, one booth opened day by day.
app.historyOpen.add("ONLINE-FULL");
await app.loadHistory();
const recent = flatten(document.getElementById("history"));
if (!recent.includes("ONLINE-FULL") || !recent.includes("5 h")) throw new Error("history on 5 h not drawn");
app.setHistoryPeriod("day");
await app.loadHistory();
if (document.getElementById("error").textContent) throw new Error("history: " + document.getElementById("error").textContent);
const drawn = flatten(document.getElementById("history"));
for (const expected of ["ONLINE-FULL", "NO-STATUS", "Éteint", "en cours", "Appareil photo non détecté", "Bourrage papier (1300)", "erreur 27 min"]) {
  if (!drawn.includes(expected)) throw new Error(`missing from the history: ${expected}`);
}

const sensorView = flatten(document.getElementById("history")).replace(/\s+/g, " ");
for (const expected of ["Capteurs de l'imprimante", "Tête", "Papier", "Humidité", "129 à 150"]) {
  if (!sensorView.includes(expected)) throw new Error(`missing from the sensors: ${expected} in the history`);
}
const beforeJam = flatten(document.getElementById("sensor-errors")).replace(/\s+/g, " ");
for (const expected of ["juste avant un souci", "Bourrage papier (1300)", "129 d'habitude 131", "3 min avant", "tout va bien"]) {
  if (!beforeJam.includes(expected)) throw new Error(`missing before the jam: ${expected} in ${beforeJam}`);
}

const solving = flatten(document.getElementById("resolution")).replace(/\s+/g, " ");
for (const expected of ["Temps pour régler un souci", "Appareil photo non détecté", "Bourrage papier (1300)", "Total 2", "Réglé"]) {
  if (!solving.includes(expected)) throw new Error(`missing from the resolution times: ${expected} in ${solving}`);
}
const problemsOf = (record, online) => app.historyProblems(record, online).map((p) => `${p.error} ${p.from}-${p.to} ${p.state}`).join(", ");
const day = [[0, 9000, 0], [20000, 30000, 0]];

const states = (...args) => app.historyIntervals(...args).map((i) => `${i.state} ${i.from}-${i.to}`).join(", ");
const same = (got, expected, what) => { if (got !== expected) throw new Error(`${what}: ${got}, expected ${expected}`); };
same(states([[2, 4, 0], [4, 5, 1], [5, 6, 0]], 0, 8000, 1000), "unknown 0-1000, off 1000-2000, on 2000-4000, alone 4000-5000, on 5000-6000, off 6000-8000", "intervals");
same(problemsOf({ segments: day, errors: [[1000, 1600, 1100], [1600, 1900, 1000], [2100, 2200, 1400], [5000, 5060, 1300]], error: null }, true), "1100 1000-2200 solved, 1300 5000-5060 solved", "one problem, several errors");
same(problemsOf({ segments: day, errors: [[8000, 9000, 1300], [29000, 30000, 1300]], error: 1300 }, true), "1300 8000-9000 off, 1300 29000-30000 open", "switched off, then going on");
same(problemsOf({ segments: day, errors: [[29000, 30000, 1300]], error: 1300 }, false), "1300 29000-30000 off", "offline with a problem");
same(problemsOf({ segments: [[0, 500, 0], [500, 900, 1], [900, 5000, 0]], errors: [[400, 500, 1300]], error: null }, true), "1300 400-500 solved", "solved during an outage");
same(String([app.median([5, 1, 9]), app.median([4, 2])]), "5,3", "median");
same(states([[1, 9, 0]], 3000, 7000, 0), "on 3000-7000", "intervals cut to the window");
same(states([], 0, 5000, 9000), "unknown 0-5000", "intervals before the recording");

// Processors against what LumaBooth asks for.
for (const [processor, expected, processorCores = 4] of [
  ["12th Gen Intel(R) Core(TM) i5-12600H", "-", 12], ["11th Gen Intel(R) Core(TM) i7-1165G7 @ 2.80GHz", "-"], ["12th Gen Intel(R) Core(TM) i5-1235U", "-", 10],
  ["Intel(R) Core(TM) i5-9400 CPU @ 2.90GHz", "-", 6], ["Intel(R) Core(TM) i5-8500T CPU @ 2.10GHz", "warn", 6], ["12th Gen Intel(R) Core(TM) i3-1215U", "warn", 6],
  ["Intel(R) N95", "bad"], ["Intel(R) N100", "bad"], ["Intel(R) Processor N150", "bad"], ["Intel(R) Celeron(R) N5105 @ 2.00GHz", "bad"],
  ["Intel(R) Core(TM) i5-9300 CPU", "bad", 2], ["AMD Ryzen 7 7840HS w/ Radeon 780M Graphics", "-", 8], ["Intel(R) Core(TM) Ultra 5 125H", "-", 14], ["", "-"],
]) same(app.processorBelowSpecs({ processor, processorCores })?.[0] || "-", expected, `processor ${processor}`);
same(flatten(app.healthCell({ processor: "Intel(R) N95", processorCores: 4, memoryGB: 15.7 }, "Station mère")).trim(), "OK", "specs not asked of the mother station");
// The printer's own verdict on heat and humidity: a hot head is normal after prints.
const climate = (verdict) => flatten(app.healthCell({}, "Station mère", [{ sensors: { head: 120, verdict } }])).trim();
same(climate({ raw: "10001", headHot: true, mediaCold: false, humid: false }), "OK", "a hot head is not a warning");
same(climate(undefined), "OK", "no verdict (Citizen)");
for (const [verdict, text] of [[{ humid: true }, "air trop humide"], [{ mediaCold: true }, "papier trop froid"]]) {
  if (!climate(verdict).includes(text)) throw new Error(`verdict not shown: ${text}`);
}

// Stolen booth: one message per power-on, again if it moves, tried again while unsent.
{
  const when = (minutes) => new Date(Date.UTC(2026, 11, 17, 14, minutes)).toISOString();
  let record = { since: when(0), sightings: [] };
  const told = [];
  const hear = (minutes, ip, sent = true) => {
    const step = nextSighting(record, { ip, city: "Lille", country: "FR" }, { name: "Box", type: "wifi" }, when(minutes));
    record = step.notify && sent ? { ...step.record, pending: false, notifiedAt: when(minutes) } : step.record;
    if (step.notify) told.push(minutes);
  };
  hear(1, "a", false); hear(2, "a"); hear(7, "a"); hear(12, "b"); hear(17, "b"); hear(40, "b"); hear(45, "b"); hear(50, "b"); hear(60, "b"); hear(70, "b"); hear(75, "c");
  same(told.join(), "1,2,40,75", "stolen booth messages");
  same(record.sightings.map((s) => s.ip).join(), "a,b,b,c", "stolen booth connections");
  same(stolenVariables({ boothId: "X-1", type: "Signature", sighting: record.sightings.at(-1) })[1],
    "Photobooth X-1 (Signature) : BORNE VOLÉE, ELLE VIENT DE SE CONNECTER - Le 17/12 16:15 - Réseau « Box » (Wi-Fi) - Adresse IP c, vers Lille (approximatif)", "stolen booth message");
}

// What the server remembers, heartbeat after heartbeat (lib/history.js).
const at = (minutes) => new Date(Date.UTC(2026, 11, 10, 12, minutes)).toISOString();
const s0 = Date.parse(at(0)) / 1000;
const beat = (minutes, lumaMinutes, code, clockOff = 0) => ({
  timestamp: new Date(Date.parse(at(minutes)) + clockOff).toISOString(),
  software: lumaMinutes === null ? [] : [{ running: true, startedAt: new Date(Date.parse(at(lumaMinutes)) + clockOff).toISOString() }],
  dnpDevices: code === null ? [] : [{ statusCode: null }, { statusCode: code }],
});
const follow = (...beats) => beats.reduce((record, [minutes, ...rest]) => nextHistory(record, beat(minutes, ...rest), at(minutes)), null);
const shown = (record) => record.segments.map(([a, b, kind]) => `${(a - s0) / 60}-${(b - s0) / 60}${kind ? "*" : ""}`).join(" ");
same(shown(follow([0, null, 0], [1, null, 0], [5, null, 0])), "0-5", "heartbeats in a row");
same(shown(follow([0, null, 0], [60, null, 0])), "0-0 60-60", "off in between");
same(shown(follow([0, -20, 0], [60, -20, 0])), "-20-0 0-60* 60-60", "on without internet");
same(shown(follow([0, -20, 0], [60, 45, 0])), "-20-0 45-60* 60-60", "off, then on without internet");
same(shown(follow([0, null, 0], [5, null, 0], [10, null, 0])), "0-10", "a heartbeat every 5 min");
same(shown(follow([0, null, 0], [10, null, 0])), "0-10", "a heartbeat missed");
same(shown(follow([0, -20, 0], [60, 58, 0])), "-20-0 60-60", "off, then on");
same(shown(follow([0, -20, 0, 3600000], [60, -20, 0, 3600000])), "-20-0 0-60* 60-60", "booth clock one hour ahead");
const since = (record) => record.printer && `${record.printer.code} ${record.printer.since}${record.printer.atLeast ? "+" : ""}`;
const failed = (record) => record.errors.map(([a, b, error]) => `${(a - s0) / 60}-${(b - s0) / 60} ${error}`).join(", ");
same(failed(follow([0, -20, 0], [1, -20, 1000], [2, -20, 1000], [3, -20, 1400], [4, -20, 0], [5, -20, 0])), "1-3 1000, 3-4 1400", "errors one after the other");
same(failed(follow([0, -20, 1300], [60, 59, 1300], [61, 59, 0])), "0-0 1300, 60-61 1300", "error across a power-off");
same(failed(follow([0, -20, 1300], [60, -20, 1300])), "0-60 1300", "error through an outage");
same(failed(follow([0, -20, 1300], [1, -20, 1300], [60, -20, 0])), "0-1 1300", "error ended during an outage");
const last = (extra) => nextHistory(null, { ...beat(0, -20, 0), ...extra }, at(0)).errors.map(([, , error]) => error).join();
same(last({ printerAlert: "camera", camera: { ok: false } }), "camera", "camera missing");
same(last({ printerAlert: "camera", camera: { ok: true } }), "", "camera back, popup about to close");
same(last({ printerAlert: "paperLow", dnpDevices: [{ statusCode: 0, mediaRemaining: 9 }] }), "", "low paper is no error");
same(failed(follow([0, null, 1300], [1, null, 1300])), "", "LumaBooth closed");
same(last({ dnpDevices: [{ statusCode: 0, mediaRemaining: 0 }] }), "paper", "no paper");
same(since(follow([0, null, 1000])), `1000 ${at(0)}+`, "status already there");
same(since(follow([0, null, 0], [1, null, 1000], [2, null, 1000])), `1000 ${at(1)}`, "status kept");
same(since(follow([0, null, 1000], [60, null, 1000])), `1000 ${at(60)}+`, "status after a power-off");
same(since(follow([0, null, 1000], [1, null, null])), null, "printer gone");

// Cinebooth 150 at the end of its prints: grey, no error, not counted in trouble.
const kitBooth = (left) => ({
  boothId: "CINE-150", type: "Cinebooth 150", online: true, ageSeconds: 5, receivedAt: now,
  status: {
    agentVersion: "1.68.0", spooler: "Running", printerAlert: "finished",
    printers: [{ name: "CITIZEN CZ-01 (Copie 1)", connected: true, connection: "usb", driver: "CITIZEN CZ-01", queueJobs: 4, oldestJobSeconds: 480,
      jobs: [{ document: "a.jpg", status: "Printing", totalPages: 1, pagesPrinted: 0 }], dnp: { statusCode: 1200, mediaRemaining: left } }],
  },
});
const kitRow = (left) => flatten(app.boothRow(kitBooth(left))).replace(/\s+/g, " ");
if (!kitRow(2).includes("Impressions terminées") || !kitRow(2).includes("Terminé") || kitRow(2).includes("KO") || kitRow(2).includes("(1200)")) throw new Error(`kit finished row: ${kitRow(2)}`);
if (!kitRow(120).includes("KO")) throw new Error("a ribbon end with 120 prints left is still an error");
same(last({ printerAlert: "finished", dnpDevices: [{ statusCode: 1200, mediaRemaining: 2 }] }), "", "Cinebooth 150 prints used up: no error");
same(last({ printerAlert: "finished", dnpDevices: [{ statusCode: 1200, mediaRemaining: 120 }] }), "1200", "ribbon end with prints left: still an error");

// The cards a tap opens in the booths table.
const healthNode = app.healthCell({ processor: "12th Gen Intel(R) Core(TM) i5-12600H", processorCores: 12, processorLoad: 39, memoryGB: 15.7, memoryUsed: 49, diskGB: 473, diskFreeGB: 423.2,
  disks: [{ name: "KINGSTON OM8TAP4512K1-A00", health: "Healthy", wear: 0, temperature: 45 }], bestPerformance: true, bootedAt: now, checkedAt: now,
  blueScreens: { count: 0 }, powerLosses: { count: 17, last: now }, diskErrors: { count: 0 }, appCrashes: { count: 0 } }, "Signature",
  [{ sensors: { head: 115, media: 105, humidity: 71, raw: "HDT-115; MDT-105; PJM-000; HDV-096; HMD-071;", at: now, verdict: { raw: "00000" } } }]);
const healthText = flatten(app.openCard(healthNode)).replace(/\s+/g, " ");
for (const expected of ["Santé du PC", "OK", "Intel Core i5-12600H · 12 cœurs", "49 % de 16 Go", "423.2 Go libres sur 473", "Meilleures performances", "Sur 30 jours", "17 Coupures ou blocages", "Capteurs de l'imprimante", "Son avis", "tout va bien", "115 Tête", "71 Humidité", "Les 2 autres capteurs", "Capteur de bourrage 0", "Tension de la tête 96"]) {
  if (!healthText.includes(expected)) throw new Error(`missing from the health card: ${expected} in ${healthText}`);
}
const printerList = app.printersCell("B", [printer({ name: "DP-DS620", driver: "DP-DS620", dnp: { statusCode: 1300, mediaRemaining: 212, media: "MT00301", firmware: "DS620 04.31", sensors: { head: 140, media: 118, humidity: 64 } } })], [], null, null);
const findCard = (node) => node?.dataset?.card ? node : (node?.children || []).map(findCard).find(Boolean);
const printerText = flatten(app.openCard(findCard(printerList))).replace(/\s+/g, " ");
for (const expected of ["DP-DS620", "Bourrage papier (1300)", "212", "MT00301", "DS620 04.31", "140 Tête"]) {
  if (!printerText.includes(expected)) throw new Error(`missing from the printer card: ${expected} in ${printerText}`);
}
same(flatten(app.titleCard("Pilote\nVersion : 1.2")).replace(/\s+/g, " ").trim(), "Pilote Version 1.2", "any other tooltip");

// Network fine: the connection and its latency, and how old the news is.
const goodNet = flatten(app.boothRow({ boothId: "NET", type: "Signature", online: true, ageSeconds: 180, receivedAt: now,
  status: { agentVersion: "1.74.0", internet: true, camera: { expected: "ZV-1F", present: ["ZV-1F"], ok: true }, network: { type: "ethernet", latencyMs: 26, packetLoss: 0, failedHeartbeats: 0 } } })).replace(/\s+/g, " ");
if (!goodNet.includes("ZV-1F") || goodNet.includes("Branchée")) throw new Error(`camera fine: one badge with its name: ${goodNet}`);
if (!goodNet.includes("Câble · 26 ms") || !goodNet.includes("il y a 3 min")) throw new Error(`network fine: ${goodNet}`);

// What the server keeps of the sensors (lib/sensor-history.js).
const reading = (sec, head, verdict = "00000", skew = 0) => ({
  timestamp: new Date((clock + sec - skew) * 1000).toISOString(),
  dnpDevices: [{ statusCode: 0, sensors: { head, media: 120, humidity: 60, raw: `HDT-${head}; MDT-120; HMD-060; PJM-000;`, at: new Date((clock + sec - 5 - skew) * 1000).toISOString(), verdict: { raw: verdict } } }],
});
const keep = (...beats) => {
  let record = null;
  for (const [sec, head, verdict, started, skew] of beats) {
    record = nextSensorHistory(record, reading(sec, head, verdict, skew), new Date((clock + sec) * 1000).toISOString(), started) || record;
  }
  return (record?.samples || []).map(([t, v, h]) => `${t - clock}:${h}:${v}`).join(", ");
};
same(keep([0, 100], [300, 101], [1800, 102], [2100, 103]), "-5:100:00000, 1795:102:00000", "one reading per 30 min");
same(keep([0, 100], [300, 101, "00000", true]), "-5:100:00000, 295:101:00000", "the reading before an error is kept");
same(keep([0, 100], [300, 101, "00100"]), "-5:100:00000, 295:101:00100", "a new verdict is kept");
same(keep([0, 100, "00020"], [60, 101, "00020"], [120, 102, "00020"], [180, 103], [240, 104]), "-5:100:00020, 115:102:00020, 175:103:00000", "both sides of a change of verdict");
same(keep([0, 100], [300, 100, "00000", true], [600, 100, "00000", true]), "-5:100:00000, 295:100:00000, 595:100:00000", "every error start");
same(keep([0, 100, "00000", false, 3600]), "-5:100:00000", "booth clock an hour behind");
same(nextSensorHistory(null, { dnpDevices: [{ statusCode: 0 }] }, now), null, "no reading, nothing written");
const citizen = nextSensorHistory(null, { timestamp: now, dnpDevices: [{ sensors: { head: 104, media: 109, humidity: 0, raw: "HDT-104; MDT-109; HMD-000; DC5-222;", at: now } }] }, now);
same(`${citizen.keys.join()} ${citizen.samples[0].slice(1).join()}`, "HDT,MDT,HMD,DC5 ,104,109,0,222", "Citizen: every figure kept, no verdict");

console.log(`dashboard OK: ${rendered} booth rows, ${cards} configuration cards`);
