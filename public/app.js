"use strict";

const REFRESH_MS = 60000;
const TOKEN_KEY = "photobooth-dashboard-token";

const $ = (id) => document.getElementById(id);

let token = readToken();
let timer = null;
let boothTypes = [];
let brightnessRange = { min: 0, max: 100 };

function readToken() {
  try { return localStorage.getItem(TOKEN_KEY) || ""; } catch { return ""; }
}

function writeToken(value) {
  try {
    if (value) localStorage.setItem(TOKEN_KEY, value);
    else localStorage.removeItem(TOKEN_KEY);
  } catch { /* storage unavailable: keep token in memory only */ }
}

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") node.className = value;
    else node[key] = value;
  }
  for (const child of children) {
    if (child == null) continue;
    node.append(child instanceof Node ? child : String(child));
  }
  return node;
}

function badge(text, kind) {
  return el("span", { class: `badge ${kind}` }, text);
}

// A badge explained in its tooltip.
function tipBadge(text, kind, title) {
  return el("span", { class: `badge ${kind}`, title }, text);
}

function formatAge(seconds) {
  if (seconds == null) return "jamais";
  if (seconds < 60) return `il y a ${seconds} s`;
  if (seconds < 3600) return `il y a ${Math.floor(seconds / 60)} min`;
  if (seconds < 86400) return `il y a ${Math.floor(seconds / 3600)} h`;
  return `il y a ${Math.floor(seconds / 86400)} j`;
}

function formatDate(iso) {
  const date = iso ? new Date(iso) : null;
  return date && !Number.isNaN(date.getTime()) ? date.toLocaleString() : "—";
}

// Agents before 1.3.0 still report virtual printers.
const VIRTUAL_PRINTER = /OneNote|Print to PDF|XPS Document Writer|^Fax$/i;

// The printers worth showing: no virtual ones, and no dead copy. A printer
// plugged into another USB port gets a second queue from Windows ("CITIZEN
// CZ-01 (Copie 1)"), the first one staying "Débranchée" with nothing behind
// it (CINEBOOTH-32, 2026-12-12). A booth has one printer per model (the strip
// printer is the same DS620 queue), so when exactly one queue of a driver is
// plugged in, its unplugged USB queues are hidden. Left as they are in
// Windows: the booth software prints fine.
function shownPrinters(printers) {
  const list = asList(printers).filter((p) => !VIRTUAL_PRINTER.test(p.name || ""));
  const plugged = (driver) => list.filter((p) => p.driver === driver && p.connected === true).length;
  return list.filter((p) => !(p.connected === false && p.connection === "usb" && p.driver && plugged(p.driver) === 1));
}

// Spooler printer status flags (Get-Printer PrinterStatus) → label, severity.
const PRINTER_STATUS = {
  Error: ["Erreur", "bad"],
  PaperJam: ["Bourrage", "bad"],
  PaperOut: ["Plus de papier", "bad"],
  PaperProblem: ["Problème papier", "bad"],
  OutputBinFull: ["Bac de sortie plein", "bad"],
  NoToner: ["Plus d'encre", "bad"],
  DoorOpen: ["Capot ouvert", "bad"],
  UserIntervention: ["Intervention requise", "bad"],
  OutOfMemory: ["Mémoire pleine", "bad"],
  Offline: ["Hors ligne", "bad"],
  ServerOffline: ["Hors ligne", "bad"],
  NotAvailable: ["Indisponible", "bad"],
  Paused: ["En pause", "warn"],
  ManualFeed: ["Alimentation manuelle", "warn"],
  TonerLow: ["Encre faible", "warn"],
  DriverUpdateNeeded: ["Pilote à mettre à jour", "warn"],
  PendingDeletion: ["Suppression en cours", "warn"],
  WarmingUp: ["Préchauffage", "muted"],
  Initializing: ["Démarrage", "muted"],
  PowerSave: ["Veille", "muted"],
  Waiting: ["En attente", "muted"],
  Printing: ["Impression", "ok"],
  Processing: ["Impression", "ok"],
  Busy: ["Impression", "ok"],
  IoActive: ["Impression", "ok"],
};

// Win32_Printer.DetectedErrorState → label, severity.
const ERROR_STATE = {
  3: ["Papier faible", "warn"],
  4: ["Plus de papier", "bad"],
  5: ["Encre faible", "warn"],
  6: ["Plus d'encre", "bad"],
  7: ["Capot ouvert", "bad"],
  8: ["Bourrage", "bad"],
  9: ["Hors ligne", "bad"],
  10: ["Maintenance requise", "bad"],
  11: ["Bac de sortie plein", "bad"],
};

const JOB_STATUS = {
  Printing: "Impression", Spooling: "Envoi", Paused: "En pause", Error: "Erreur",
  Offline: "Hors ligne", PaperOut: "Plus de papier", Blocked: "Bloqué",
  UserIntervention: "Intervention requise", Deleting: "Suppression",
  Printed: "Imprimé", Complete: "Imprimé", Normal: "En attente",
};

// A job waiting longer than this means the queue is stuck.
const STUCK_JOB_SECONDS = 120;

function asList(value) {
  return Array.isArray(value) ? value : value ? [value] : [];
}

function formatDuration(seconds) {
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min`;
  return `${Math.floor(seconds / 3600)} h ${Math.floor((seconds % 3600) / 60)} min`;
}

// Returns [[label, severity], ...] describing the printer's state.
function printerProblems(p) {
  if (p.connected === false) return [["Débranchée", "bad"]];

  const flags = String(p.status || "").split(",").map((f) => f.trim()).filter(Boolean);
  const states = [];

  if (p.workOffline && !flags.includes("Offline")) states.push(["Hors ligne", "bad"]);
  for (const flag of flags) if (PRINTER_STATUS[flag]) states.push(PRINTER_STATUS[flag]);
  if (ERROR_STATE[p.errorState]) states.push(ERROR_STATE[p.errorState]);
  const dnpState = dnpStatus(p.dnp?.statusCode);
  if (dnpState) states.push(dnpState);

  // Deduplicate labels (e.g. PaperOut flag + "no paper" error state).
  return states.filter(([label], i) => states.findIndex(([l]) => l === label) === i);
}

// Cinebooth 150 whose prints are used up (popup "finished"): the normal end,
// shown in grey. With many prints still counted it is a broken ribbon.
const FINISHED_MAX_LEFT = 9;

function kitDone(p, popupShown) {
  return popupShown === "finished" && Boolean(p.dnp) && !(p.dnp.mediaRemaining > FINISHED_MAX_LEFT);
}

function isPrinterInTrouble(p, popupShown = null) {
  if (kitDone(p, popupShown)) return false;
  return printerProblems(p).some(([, severity]) => severity === "bad")
    || (Number(p.oldestJobSeconds) || 0) > STUCK_JOB_SECONDS;
}

// Prints left and print queue, in one badge: the worst of the two gives the color.

function queueState(p) {
  const count = Number(p.queueJobs) || 0;
  if (count === 0) return { label: "file vide", kind: "muted", jobs: [] };

  const oldest = Number(p.oldestJobSeconds) || 0;
  const stuck = oldest > STUCK_JOB_SECONDS;
  const jobs = asList(p.jobs).map((job) => {
    const flag = String(job.status || "").split(",")[0].trim();
    const pages = job.totalPages ? ` · ${job.pagesPrinted || 0}/${job.totalPages} p.` : "";
    return el("li", {}, `${job.document || "Sans nom"} — ${JOB_STATUS[flag] || flag || "?"}${pages}`);
  });

  return { label: `${count} en file` + (stuck ? ` · bloquée ${formatDuration(oldest)}` : ""), kind: stuck ? "bad" : "warn", jobs, stuck, oldest };
}

// DNP "STATUS" code names, sent by the server (lib/printer-alerts.js).
let dnpCodes = {};

function dnpLabel(code) {
  return dnpCodes[code] || `Code ${code}`;
}

// 1 printing, 500/510/900 normal waiting states, >= 1000 errors.
function dnpStatus(code) {
  if (!Number.isInteger(code) || code === 0) return null;
  if (code === 1) return ["Impression", "ok"];
  if (code >= 1000) return [`${dnpLabel(code)} (${code})`, "bad"];
  return [dnpLabel(code), "muted"];
}

// Prints left on a DNP printer's media (agent >= 1.6.0, DNP over USB only).
const LOW_MEDIA = 50;

function mediaState(dnp) {
  if (!dnp) return null;

  const left = dnp.mediaRemaining;
  const title = [dnp.media && `Média ${dnp.media}`, ...asList(dnp.errors)].filter(Boolean).join(" · ");

  if (left === null || left === undefined) {
    // The printer is plugged in but did not answer the agent's query.
    if (asList(dnp.errors).length > 0) return { label: "Ne répond pas", kind: "bad", title };
    return { label: "Tirages ?", kind: "muted", title: title || "Compteur DNP indisponible" };
  }

  return { label: `${left} tirage${left > 1 ? "s" : ""}`, kind: left === 0 ? "bad" : left < LOW_MEDIA ? "warn" : "ok", title };
}

// Older agents (< 1.4.0) don't report connection/queue details.
function printerReady(p) {
  const problems = printerProblems(p);
  return p.connected === true && !problems.some(([, s]) => s === "bad")
    && !problems.some(([label]) => label === "Impression");
}

// How long a DNP printer has been in trouble ("depuis 12 min"). `since` is
// what the server saw; already there when the booth came on: "au moins".
// "depuis 12 min": how long the printer has been in this error.
function statusSince(code, since) {
  if (!since || since.code !== code || code < 1000) return null;
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(since.since)) / 1000));
  return `depuis ${since.atLeast ? "au moins " : ""}${seconds < 60 ? "1 min" : formatDuration(seconds)} (le ${formatDate(since.since)}${since.atLeast ? " ou avant" : ""})`;
}

// The printer's name carries its state: green when all is well, and then
// nothing else is said. What does not prevent printing ("Veille",
// "Impression") is in the tooltip; a problem has its own badge beside it.
// `strip`: the secondary printer badge, on the line of the main printer.
// One printer's badge: "46 / 0" (prints left / in the queue), "KO" when
// something is wrong, "Terminé" once the included prints are used up. The
// name, the queue and the reason are in its card.
function printerState(p, since, popupShown) {
  const problems = printerProblems(p);
  const done = kitDone(p, popupShown);
  const media = done ? null : mediaState(p.dnp);
  const queue = queueState(p);
  const count = Number(p.queueJobs) || 0;

  const trouble = done ? [] : problems.filter(([, s]) => s === "bad" || s === "warn");
  const bad = !done && (p.connected === false || trouble.some(([, s]) => s === "bad") || media?.kind === "bad" || queue.stuck);
  const warn = trouble.length > 0 || media?.kind === "warn" || count > 0;
  const kind = done ? "muted" : bad ? "bad" : warn ? "warn" : p.connected === true || media ? "ok" : "muted";

  const left = p.dnp?.mediaRemaining;
  const label = done ? "Terminé" : bad ? "KO"
    : Number.isFinite(left) ? `${left} / ${count}`
    : count ? `${count} en file` : "OK";

  const sinceText = done ? null : statusSince(p.dnp?.statusCode, since);
  return { label, kind, card: () => printerCard(p, problems, kind, { done, since: sinceText, jobs: queue.jobs }) };
}

function printersCell(boothId, printers, strip, stripMain, since, popupShown = null) {
  const list = shownPrinters(printers);

  if (list.length === 0) return el("div", { class: "printer-notes" }, el("span", { class: "hint" }, "Aucune"), ...strip);

  return el("ul", { class: "printers" }, ...list.map((p) => {
    const state = printerState(p, since, popupShown);
    return el("li", {}, withCard(el("span", { class: `badge ${state.kind} card-trigger` }, state.label), state.card));
  }));
}

// On a phone, one badge for all the booth's printers: the worst of them, or
// "KO" when the print service is stopped or a driver is missing.
function printersPhoneBadge(s, since) {
  const states = shownPrinters(s.printers).map((p) => printerState(p, since, s.printerAlert));
  const spooler = s.spooler && String(s.spooler).toLowerCase() !== "running";
  const drivers = driverChecks(s.drivers, s.printers);
  const rank = { bad: 0, warn: 1, ok: 2, muted: 3 };
  const worst = [...states].sort((a, b) => rank[a.kind] - rank[b.kind])[0];
  const broken = spooler || drivers.length > 0;
  const card = () => el("div", {},
    broken ? el("div", { class: "card" },
      el("div", { class: "card-head" }, "Impression", badge("KO", "bad")),
      problemList([spooler && `Service d'impression Windows : ${s.spooler}`, ...drivers.map((li) => li.textContent || flattenText(li))].filter(Boolean), [])) : null,
    ...states.map((st) => st.card()));
  if (!worst && !broken) return el("span", { class: "hint" }, "Aucune");
  const label = broken && worst?.kind !== "bad" ? "KO" : worst.label;
  const kind = broken ? "bad" : worst.kind;
  return withCard(el("span", { class: `badge ${kind} card-trigger` }, label), card);
}

// The text of a node built by el(), for a card line.
function flattenText(node) {
  if (node == null) return "";
  if (typeof node === "string") return node;
  return [...(node.childNodes || node.children || [])].map(flattenText).join("") || node.textContent || "";
}

// Type: chosen once in the dashboard, then read-only.
function typeCell(booth) {
  if (booth.type) return el("span", { class: "nowrap" }, booth.type);

  const select = el("select", {
    class: "type-select",
    title: "Type de booth (définitif)",
    onchange: () => setType(booth.boothId, select.value, select),
  },
    el("option", { value: "" }, "Sans type"),
    ...boothTypes.map((type) => el("option", { value: type }, type)),
  );
  return select;
}

async function setType(boothId, type, select) {
  if (!type) return;

  if (!confirm(`${boothId} est un « ${type} » ?

Ce choix ne pourra plus être modifié dans le dashboard.`)) {
    select.value = "";
    select.blur();
    return;
  }

  try {
    await api(`/api/booths?id=${encodeURIComponent(boothId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type }),
    });
  } catch (error) {
    showError(error.message);
  }
  refresh();
}

// Arduino boards seen as USB serial ports (agent >= 1.13.0). The COM number
// matters to the booth software; without its driver a board has no COM port.
// Smart Flash (Arduino) column. A plugged board says how the lights work:
// The range the lights go through, MIN → MAX, or "Fixe" (always 100 %), as
// written in the booth's lights script. Not reported yet (agent just started):
// the range set in the dashboard, grey until the booth confirms it.
function arduinoCell(boards, lights, smartFlash, settings) {
  if (boards === undefined) return el("span", { class: "hint" }, "?");

  const list = asList(boards);
  if (list.length === 0) return el("span", { class: "hint", title: "Aucune carte Arduino vue par Windows" }, "Aucune");

  const scriptError = lightsError(lights, list);

  // Same layout as the printers: state badge first, then the port.
  const plugged = list.filter((board) => board.present);
  const shown = plugged.length ? plugged : list;

  // The badge alone; the board, its port and the script on a tap.
  return el("ul", { class: "printers" }, ...shown.map((board) => {
    const [label, kind] = !board.present ? ["Débranchée", "warn"]
      : board.driverMissing ? ["Pilote manquant", "bad"]
      : scriptError ? ["Erreur de script", "bad"]
      : lightsFixed(lights, smartFlash) ? ["Fixe", "ok"]
      : Number.isInteger(lights?.min) && Number.isInteger(lights?.max) ? [`${lights.min} → ${lights.max}`, "ok"]
      : settings ? [`${settings.min} → ${settings.max}`, "muted"]
      : ["…", "muted"];
    return el("li", {}, withCard(el("span", { class: "card-trigger" }, badge(label, kind)),
      () => arduinoCard(board, lights, smartFlash, settings, scriptError, label, kind)));
  }));
}

function arduinoCard(board, lights, smartFlash, settings, scriptError, label, kind) {
  const range = lightsFixed(lights, smartFlash) ? "Fixes à 100 %"
    : Number.isInteger(lights?.min) ? `${lights.min} → ${lights.max}`
    : settings ? `${settings.min} → ${settings.max} (pas encore confirmé par la borne)` : "pas encore dit par la borne";
  return el("div", { class: "card" },
    el("div", { class: "card-head" }, "Smart Flash", badge(label, kind)),
    problemList([!board.present ? null : board.driverMissing ? "pilote de la carte manquant" : null, scriptError ? `script : ${scriptError}` : null].filter(Boolean), board.present ? [] : ["carte débranchée"]),
    cardSection("Carte Arduino", cardRows([
      ["Branchée", board.present ? "✓ Oui" : "✗ Non"],
      ["Port", board.com || "aucun"],
      ["Pilote", board.driverMissing ? "✗ Manquant" : "✓ Installé"],
      board.name && ["Nom", board.name],
      board.usbId && ["USB", board.usbId],
    ])),
    cardSection("Lumières", cardRows([
      ["Smart Flash", smartFlash === false ? "OFF (générateur : toujours à 100 %)" : "ON"],
      ["Puissance", range],
      lights && ["Script", lights.missing ? "✗ Absent" : scriptError ? `✗ ${scriptError}` : `✓ OK${lights.com ? ` (${lights.com})` : ""}`],
      lights?.path && ["Fichier", lights.path],
    ])));
}

// Smart Flash on/off (booth.smartFlash, server side): off, the lights script
// always sends FIXED_BRIGHTNESS (lights on a generator). Applied by the booth
// within about 5 min (agent >= 1.28.0).
function smartFlashSwitch(booth, onDone = refresh) {
  const s = booth.status || {};
  if (!s.lights && asList(s.arduino).length === 0) return null;

  const input = el("input", {
    type: "checkbox",
    onchange: () => setSmartFlash(booth.boothId, input.checked, onDone),
  });
  input.checked = booth.smartFlash !== false;

  const pending = lightsPending(booth);

  return el("label", {
    class: "switch",
    title: booth.smartFlash !== false
      ? "Smart Flash activé : lumières modulées pendant la session (MIN / MAX)"
      : "Smart Flash désactivé : MIN et MAX forcés à 100, lumières toujours à 100 (générateur)",
  },
    input,
    el("span", { class: "switch-track" }),
    el("span", {}, booth.smartFlash !== false ? "ON" : "OFF"),
    pending ? el("span", { class: "hint" }, "(en cours d'application)") : null,
  );
}

// Script on the booth not yet matching the dashboard (agent applies changes
// within about 5 min). Off: MIN = MAX = 100; on: the saved MIN / MAX.
function lightsPending(booth) {
  const lights = (booth.status || {}).lights;
  if (!lights || !Number.isInteger(lights.min)) return false;
  const wanted = booth.smartFlash === false ? { min: 100, max: 100 } : booth.lightsSettings;
  if (!wanted) return booth.smartFlash !== false && lights.min === 100 && lights.max === 100;
  return lights.min !== wanted.min || lights.max !== wanted.max;
}

// Lights fixed at 100 (Smart Flash off, or MIN = MAX = 100 in the script).
function lightsFixed(lights, smartFlash) {
  if (lights && lights.smartFlash != null) return lights.smartFlash === false;
  if (lights && Number.isInteger(lights.min)) return lights.min === 100 && lights.max === 100;
  return smartFlash === false;
}

async function setSmartFlash(boothId, activated, onDone) {
  try {
    await api(`/api/booths?id=${encodeURIComponent(boothId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ smartFlash: activated }),
    });
  } catch (error) {
    showError(error.message);
  }
  onDone();
}

// What is wrong with the lights script, or null.
function lightsError(lights, boards) {
  if (!lights) return null;
  if (lights.missing) return "script absent";

  let expected = lights.expected;
  if (expected === undefined) {
    const plugged = asList(boards).find((b) => b.present && b.com && !b.driverMissing);
    expected = plugged ? plugged.com : lights.com;
  }
  if (lights.com !== expected) return `script sur ${lights.com || "aucun port"}, carte sur ${expected}`;
  if (lights.ok === false) return "script modifié";
  return null;
}

// "Programmes" column: one line per thing the agent installs or checks,
// a green check when it is fine, a red cross when it is not.
function check(ok, text, title, ...extra) {
  // Mark and text never split over two lines; only the badge may wrap.
  const [kind, mark] = ok === "warn" ? ["warn", "!"] : ok == null ? ["unknown", "?"] : ok ? ["ok", "✓"] : ["bad", "✗"];
  const li = el("li", { class: "check", title: title || "" },
    el("span", { class: "check-label" },
      el("span", { class: `mark ${kind}` }, mark),
      " ",
      text),
    ...extra);
  li.dataset.kind = kind;
  return li;
}

// Several checks on one line: the ones that are fine share it, named one after
// the other; each of the others keeps a line of its own, saying what is wrong.
// A part is { ok, name, text, title, badge }: `badge` turns the line orange. A
// part that is fine but for a detail (`late`) has its name in orange. A
// part given as a plain name is one the booth has not reported (agent just
// started, or too old): said so, or a green line would hide it.
function groupChecks(...parts) {
  const all = parts.filter((p) => p && typeof p !== "string");
  const silent = parts.filter((p) => typeof p === "string");
  const good = all.filter((p) => p.ok === true);
  const join = (list) => list.length > 1 ? `${list.slice(0, -1).join(", ")} & ${list.at(-1)}` : list[0];
  const names = el("span", {}, ...good.flatMap((p, i) => [
    i === 0 ? null : i === good.length - 1 ? " & " : ", ",
    p.late ? el("span", { class: "late" }, p.name) : p.name,
  ]));
  const badges = good.map((p) => p.badge).filter(Boolean);
  return [
    ...(good.length ? [check(badges.length || good.some((p) => p.late) ? "warn" : true, names, good.map((p) => p.title).filter(Boolean).join("\n\n"), ...badges)] : []),
    ...all.filter((p) => p.ok !== true).map((p) => check(p.ok, p.text, p.title)),
    ...(silent.length ? [check(null, `${join(silent)} : pas d'info`, "La borne ne l'a pas encore dit : son agent vient de démarrer, ou sa version est trop ancienne")] : []),
  ];
}

// dslrBooth / LumaBooth window right now (agent >= 1.20.0): fullscreen is
// expected during an event.
const WINDOW_STATES = {
  fullscreen: ["Plein écran", "ok"],
  maximized: ["Maximisé", "ok"],
  normal: ["Fenêtré", "warn"],
  minimized: ["Réduit", "warn"],
  hidden: ["Caché", "warn"],
};

// The newest version of each program seen on a booth, switched on or not:
// the ones behind it are shown in orange.
let newestVersions = {};

const SHORT_NAMES = { LumaBooth: "Luma" };
const shortVersion = (version) => String(version || "?").replace(/(\.0)+$/, "");

function programVersions(s) {
  return [...asList(s.software).map((app) => [app.app, app.version]), ["Agent", s.agentVersion]].filter(([, version]) => version);
}

function findNewestVersions(booths) {
  const newest = {};
  for (const [name, version] of booths.flatMap((booth) => programVersions(booth.status || {}))) {
    if (!newest[name] || versionBefore(newest[name], version)) newest[name] = version;
  }
  return newest;
}

// The booth software and the agent, on one line to keep the rows short. The
// window is mentioned only when it is not where it should be.
function versionsCheck(s) {
  const isLate = ([name, version]) => Boolean(newestVersions[name]) && versionBefore(version, newestVersions[name]);
  const versions = programVersions(s);
  const parts = versions.map((part) => el("span", { class: isLate(part) ? "late" : "" }, `${SHORT_NAMES[part[0]] || part[0]} ${shortVersion(part[1])}`));
  if (!s.agentVersion) parts.push("Agent ?");

  const windows = asList(s.software).map((app) => [app, ...(!app.running ? ["Fermé", "warn"] : WINDOW_STATES[app.window] || ["Ouvert", "ok"])]);
  const title = [
    ...versions.map((part) => `${part[0]} ${part[1]}${isLate(part) ? ` : en retard, la plus récente est ${newestVersions[part[0]]}` : ""}`),
    ...windows.map(([app, label]) => app.running
      ? `${app.app} : ${label.toLowerCase()}, lancé le ${formatDate(app.startedAt)}${app.window ? "" : " (état de la fenêtre inconnu : popup helper absent)"}`
      : `${app.app} n'est pas lancé`),
  ].join("\n");

  return check(!s.agentVersion ? false : versions.some(isLate) ? "warn" : true,
    el("span", {}, ...parts.flatMap((part, i) => (i ? [" · ", part] : [part]))), title,
    ...windows.filter(([, , kind]) => kind !== "ok").map(([, label, kind]) => badge(label, kind)));
}

// One "Polices" line for both font checks:
// - fonts of the shared Drive folder (agent >= 1.14.0; reason of each failure
//   and hourly retry since 1.39.0);
// - fonts the dslrBooth / LumaBooth templates ask for that the booth lacks
//   (agent >= 1.53.0), newest templates first.
// Red, naming the fonts, when a Drive font did not install or a template
// saved in the last 30 days needs a missing font (an event being prepared).
// Fonts only older templates need leave it green (a font nobody uses any
// more would otherwise stay red for ever): listed in the tooltip only.
const RECENT_TEMPLATE_DAYS = 30;

function shortList(names, max = 3) {
  return names.length > max ? `${names.slice(0, max).join(", ")} +${names.length - max}` : names.join(", ");
}

function fontsCheck(fonts, templateFonts) {
  if (!fonts && !templateFonts) return null;

  const lines = [];
  const problems = [];

  if (fonts) {
    const missing = asList(fonts.missing);
    const errors = asList(fonts.errors);
    if (missing.length) {
      problems.push(`${missing.length} police${missing.length > 1 ? "s" : ""} du Drive non installée${missing.length > 1 ? "s" : ""}`);
      lines.push("Polices du dossier Drive non installées :", ...(errors.length ? errors.map((e) => `  ${e.name} : ${e.error}`) : missing.map((m) => `  ${m}`)), "  Nouvel essai toutes les heures.", "");
    } else {
      lines.push(`Les ${fonts.expected} polices du dossier Drive sont installées.`, "");
    }
  }

  if (templateFonts) {
    const since = Date.now() - RECENT_TEMPLATE_DAYS * 86400000;
    const isRecent = (m) => asList(m.templates).some((t) => Date.parse(t.savedAt) >= since);
    const missing = asList(templateFonts.missing);
    const recent = missing.filter(isRecent);
    const old = missing.filter((m) => !isRecent(m));
    const describe = (m) => [
      `  ${m.font} : ${m.count} modèle${m.count > 1 ? "s" : ""}`,
      ...asList(m.templates).map((t) => `    ${t.name} (enregistré le ${formatDate(t.savedAt)})`),
      ...(m.count > asList(m.templates).length ? [`    … et ${m.count - asList(m.templates).length} autre(s)`] : []),
    ].join("\n");

    if (recent.length) {
      problems.push(`${shortList(recent.map((m) => m.font))} absente${recent.length > 1 ? "s" : ""}`);
      lines.push(`Polices absentes, demandées par des modèles récents (moins de ${RECENT_TEMPLATE_DAYS} jours) :`, ...recent.map(describe),
        "  À faire : choisir une police installée dans le modèle, ou ajouter la police au dossier Drive.", "");
    } else {
      lines.push(`Les modèles récents (moins de ${RECENT_TEMPLATE_DAYS} jours) n'utilisent que des polices installées.`, "");
    }
    if (old.length) {
      lines.push(`Pour info, polices absentes demandées seulement par d'anciens modèles (plus de ${RECENT_TEMPLATE_DAYS} jours) :`, ...old.map(describe), "");
    }
    lines.push(`${templateFonts.templates} modèles vérifiés le ${formatDate(templateFonts.checkedAt)}`);
  }

  if (fonts) lines.push(`Dossier Drive vérifié le ${formatDate(fonts.checkedAt)}`);

  return problems.length
    ? { ok: false, text: `Polices : ${problems.join(" ; ")}`, title: lines.join("\n") }
    : { ok: true, name: "Polices", title: lines.join("\n") };
}

// Strip printing on DS620 booths (agent >= 1.58.0): the booth software's
// secondary printer = the same DS620, with the main printer's settings and the
// 2-inch cut. Always checked; set up by the agent only once the server switch
// STRIP_PRINTER_FIX is on (`fix`). OK / KO on the line, the reasons and the
// settings that differ from the main printer's in the tooltip.
const STRIP_PROBLEMS = [
  [/^no secondary printer chosen.*$/, "aucune imprimante secondaire choisie dans LumaBooth"],
  [/^secondary printer '(.*)' not found.*$/, "imprimante secondaire « $1 » introuvable dans Windows"],
  [/^secondary printer settings never saved.*$/, "imprimante secondaire jamais configurée"],
  [/^2-inch cut off on the secondary printer.*$/, "coupe 2 pouces non activée sur l'imprimante secondaire"],
  [/^no main printer chosen.*$/, "aucune imprimante principale choisie dans LumaBooth"],
  [/^main printer '(.*)' not found.*$/, "imprimante principale « $1 » introuvable dans Windows"],
  [/^booth software settings not found.*$/, "réglages de LumaBooth introuvables sur la borne"],
];

function stripProblemText(problem) {
  for (const [pattern, text] of STRIP_PROBLEMS) if (pattern.test(problem)) return problem.replace(pattern, text);
  return problem;
}

// A setting of LumaBooth, so a line of the Programmes column (no longer a
// badge next to the printer).
function stripPrinterCheck(strip) {
  if (!strip) return null;
  const problems = asList(strip.problems).map(stripProblemText);
  const errors = asList(strip.errors);
  const differences = asList(strip.differences);
  const title = [
    strip.main ? `Principale : ${strip.main}${strip.mainCut ? ` (${strip.mainCut === "CUT_2INCH" ? "coupe 2 pouces" : "coupe standard"})` : ""}` : null,
    strip.secondary ? `Secondaire : ${strip.secondary}${strip.secondCut ? ` (${strip.secondCut === "CUT_2INCH" ? "coupe 2 pouces" : "coupe standard"})` : ""}` : null,
    ...problems.map((p) => `À régler : ${p}`),
    ...errors.map((e) => `Erreur : ${e}`),
    ...(differences.length ? ["Autres réglages différents de la principale (sans effet sur la coupe) :", ...differences.map((d) => `  ${d}`)] : []),
    strip.fix ? "Correction automatique : activée" : "Correction automatique : désactivée (surveillance seule)",
    `Vérifié le ${formatDate(strip.checkedAt)}, toutes les 10 min`,
  ].filter(Boolean).join("\n");

  // Short on the line, explained in the tooltip.
  const explained = [
    strip.ok
      ? "L'imprimante secondaire est prête pour les bandelettes : les modèles bandelette (deux 2x6 sur un 4x6) sortiront coupés au milieu."
      : "L'imprimante secondaire n'est pas prête : un modèle bandelette imprimerait sans la coupe au milieu, ou pas du tout.",
    "Réglage attendu (comme sur SIGNATURE-4) : dans LumaBooth, imprimante secondaire = la même DNP DS620, configurée comme la principale avec « coupe 2 pouces » activée.",
    "",
    title,
  ].join("\n");

  if (strip.mainCut === "CUT_2INCH") {
    return check(false, "Imprimante principale en coupe 2 pouces", `L'imprimante principale coupe ses tirages en deux : les photos 4x6 sortiront coupés au milieu.\n\n${title}`);
  }
  if (!strip.ok) return check(false, "Imprimante secondaire (bandelettes) pas prête", explained);
  if (differences.length) return check("warn", `Imprimante secondaire : ${differences.length} réglage${differences.length > 1 ? "s" : ""} ≠ principale`, explained);
  return check(true, "Imprimante secondaire (bandelettes)", explained);
}

// The booth type's printer plugged in but without a print queue (agent
// repairs it), or a plugged-in printer its driver does not know (agent >=
// 1.39.0), or seen on USB but never enumerated as a printer by Windows (agent
// >= 1.40.0: restarted once). Nothing when it has its queue or is unplugged.
const REPAIR_ACTIONS = { queue: "file créée", scan: "re-scan Windows", restart: "redémarrage USB" };

function repairText(repair, driver) {
  if (!repair || repair.driver !== driver) return "Réparation automatique en attente (au plus toutes les 15 min)";
  const action = REPAIR_ACTIONS[repair.action] || repair.action || "réparation";
  return repair.ok
    ? `${action} le ${formatDate(repair.at)} : OK`
    : `${action} le ${formatDate(repair.at)} en échec : ${repair.error}`;
}

function printerSetupChecks(setup, repair) {
  return asList(setup).map((p) => {
    if (p.device && p.queue) return null;

    if (p.device) {
      const where = `${p.device} sur ${p.port || "port inconnu"}${p.problemCode ? ` (code Windows ${p.problemCode})` : ""}`;
      return check(false, `${p.driver} branchée sans file d'impression`, `${where}\n${repairText(repair, p.driver)}`);
    }

    if (p.usb) {
      const title = [
        `USB : ${p.usb.instanceId} (${p.usb.status}${p.usb.problemCode ? `, code Windows ${p.usb.problemCode}` : ""}${p.usb.service ? `, ${p.usb.service}` : ""})`,
        `Enfants : ${asList(p.usb.children).join(", ") || "aucun"}`,
        ...asList(p.usb.usbPrint).map((n) => `${n.present ? "présent" : "absent"} ${n.instanceId} : ${asList(n.hardwareIds).join(", ")}`),
        repairText(repair, p.driver),
        "À défaut : débrancher puis rebrancher le câble USB de l'imprimante",
      ].join("\n");
      return check(false, `${p.driver} vue en USB mais pas comme imprimante`, title);
    }

    const others = asList(p.others);
    if (others.length === 0) return null;
    const title = [
      ...others.map((o) => `${o.name} : ${asList(o.hardwareIds).join(", ")}`),
      `Le pilote ${p.driver} n'accepte que ${p.hardwareId}`,
    ].join("\n");
    return check(false, `Imprimante non reconnue par le pilote ${p.driver}`, title);
  }).filter(Boolean);
}

// Printer drivers the booth type needs (agent >= 1.15.0), in the printers
// column; "manual" ones (Citizen) are only checked (agent >= 1.22.0). Only the
// ones that are not installed: a printer that is ready has its driver.
// The Arduino (CH341) driver is not listed: the Smart Flash badge already says
// "Pilote manquant" when it is missing.
function driverChecks(drivers, printers) {
  const ready = asList(printers).filter(printerReady);
  return asList(drivers)
    .filter((d) => !d.installed && !/arduino/i.test(d.name || ""))
    .filter((d) => !ready.some((p) => (p.name || "").includes(d.name)))
    .map((d) => d.manual
      ? check(false, `Pilote ${d.name} : à installer à la main`, "Pas installé automatiquement par l'agent")
      : check(false, `Pilote ${d.name} : ${d.error ? "erreur" : "manquant"}`, d.error || ""));
}

// Welcome video put where dslrBooth / LumaBooth expect it (agent >= 1.17.0).
function videoCheck(video, software) {
  if (!video) return null;
  const targets = asList(video.targets);
  if (targets.length === 0) return { ok: false, text: "Vidéo d'accueil : LumaBooth introuvable" };
  const title = [
    ...targets.map((t) => `${t.ok ? "OK" : "ERREUR"} ${t.path}${t.error ? " : " + t.error : ""}`),
    // 1.50.0: where LumaBooth keeps its voice packs, and which ones are there.
    video.folder ? `Packs de voix : ${video.folder}` : null,
    asList(video.voices).length ? `Installés : ${asList(video.voices).join(", ")}` : null,
  ]
    .filter(Boolean)
    .join("\n");
  // The copy can succeed in a folder the booth software never reads: until
  // 1.50.0 the video went to the dslrBooth profile on booths running
  // LumaBooth, and the dashboard still showed it green.
  const apps = asList(software).map((x) => x.app);
  if (video.app && apps.length && !apps.includes(video.app)) {
    return { ok: false, text: `Vidéo d'accueil installée pour ${video.app}, la borne utilise ${apps.join(" et ")}`, title };
  }
  return targets.every((t) => t.ok)
    ? { ok: true, name: "Vidéo", title: `Vidéo d'accueil (${video.app})\n${title}` }
    : { ok: false, text: `Vidéo d'accueil (${video.app}) : erreur`, title };
}

// Programs the agent installs on booths when missing (agent >= 1.24.0).
function installChecks(installs) {
  return asList(installs).map((p) => p.installed
    ? { ok: true, name: p.name }
    : { ok: false, text: `${p.name} : installation en erreur`, title: p.error || "" });
}

// Chrome kept up to date at each power-on (agent >= 1.46.0): a booth is off
// most of the time, so Google's own scheduled update rarely gets its turn and
// Chrome Remote Desktop ends up refusing to connect (CINEBOOTH-26, 09/11/2026).
// Orange when Google now serves a newer version to everyone.
let chromeHead = null;

function versionBefore(a, b) {
  const [x, y] = [a, b].map((v) => String(v).split(".").map(Number));
  const i = x.findIndex((n, at) => n !== y[at]);
  return i >= 0 && x[i] < y[i];
}

function chromeCheck(chrome) {
  if (!chrome) return null;
  const when = `Vérifié le ${formatDate(chrome.at)}`;
  if (chrome.error) return { ok: false, text: `Chrome ${chrome.version || "?"} : mise à jour impossible`, title: `${chrome.error}\n${when}` };
  // `latest` (agent >= 1.64.0): what Google answered this very booth.
  const target = [chrome.latest, chromeHead].filter(Boolean).find((v) => chrome.version && versionBefore(chrome.version, v));
  const late = Boolean(target);
  const title = [
    `Chrome ${chrome.version || "?"}${chrome.previous ? ` (depuis ${chrome.previous})` : ""}`,
    late ? `En retard : Google en est à ${target}${["installing", "repairing"].includes(chrome.state) ? ", mise à jour en cours" : ""}` : null,
    `Mise à jour demandée à chaque démarrage à ${chrome.updater || "l'updater Google"}`,
    asList(chrome.policyFixed).length ? "Mises à jour Chrome réactivées (elles étaient bloquées par une stratégie)" : null,
    when,
  ].filter(Boolean).join("\n");
  return { ok: true, name: "Chrome", title, badge: late ? badge(chrome.version, "warn") : null };
}

// BIOS "power on when the power comes back" (agent >= 1.32.0): readable
// only on Dell, HP and Lenovo; "?" with the PC model otherwise.
function biosCheck(hardware) {
  if (!hardware) return null;
  const model = [hardware.manufacturer, hardware.model].filter(Boolean).join(" ");
  const value = hardware.acPowerRecovery;
  if (!value) {
    return check(null, "BIOS : redémarrage secteur à vérifier", `${model} : réglage du BIOS non lisible depuis Windows (seulement Dell, HP, Lenovo). À vérifier dans le BIOS : « Restore on AC power loss » = Power On.`);
  }
  const on = /\bon\b|enable/i.test(value) && !/off|disable|last|previous/i.test(value);
  return check(on, on ? "BIOS : redémarre au retour du courant" : `BIOS : ne redémarre pas seul (${value})`, `${model} · ${hardware.source}`);
}

// Automatic sign-in at power-on (agent >= 1.38.0): without it, or when it
// still names the computer's old name (after a rename), Windows asks for the
// password. The agent repairs the old name at its next start. Since agent
// 1.42.0 it also says what happened at the last power-on (`unattended`): a
// user without a password needs no automatic sign-in at all.
function autoLogonCheck(autoLogon) {
  if (!autoLogon) return null;
  const seen = autoLogon.unattended;
  const when = seen
    ? `${seen.source === "boot" ? "Constaté" : "Vu"} le ${formatDate(seen.checkedAt)}${seen.delaySeconds != null ? ` : bureau ${seen.delaySeconds} s après la mise sous tension` : ""}`
    : "";
  if (seen && seen.unattended === false) {
    return check(false, "Session auto : mot de passe demandé au démarrage",
      `Après une coupure de courant, la borne resterait sur l'écran de connexion : configurer l'ouverture de session automatique (Autologon)\n${when}`);
  }
  // Not configured. A desktop within 3 min of power-on only suggests a user
  // without a password: a password typed quickly looks the same (photobooth22,
  // 2026-12-03, shown green "sans mot de passe" while it asked for one).
  if (!autoLogon.enabled) {
    return check(null, "Session auto : non configurée",
      [
        seen && seen.unattended
          ? "Au dernier démarrage le bureau est apparu vite : soit le compte n'a pas de mot de passe, soit quelqu'un l'a tapé"
          : "Pas encore vérifié au démarrage",
        "L'agent configure la session auto (et retire le mot de passe du compte) sur les bornes qui ont un type de borne",
        when,
      ].filter(Boolean).join("\n"));
  }
  if (!autoLogon.domainOk) return check(false, `Session auto : ancien nom (${autoLogon.domain})`, "Corrigé par l'agent : sans mot de passe au démarrage suivant");
  // 1.45.0: the booth account has no password at all, so nothing can go stale.
  if (autoLogon.noPassword) return check(true, `Session auto (${autoLogon.user || "?"}, sans mot de passe)`, "Le compte de la borne n'a aucun mot de passe : rien ne peut se périmer");
  // 1.46.0: it says which check stopped it, instead of staying silent.
  if (autoLogon.noPassword === false) {
    return check(null, `Session auto (${autoLogon.user || "?"}, mot de passe gardé)`,
      `L'agent n'a pas retiré le mot de passe du compte : ${autoLogon.noPasswordWhy || "raison inconnue"}`);
  }
  return check(true, `Session auto (${autoLogon.user || "?"})`);
}

// Screens Windows sees (agent >= 1.41.0). A booth has one: two identical ones
// are the same screen on two cables (HDMI + USB-C), a virtual one comes from
// remote-control software (Parsec, spacedesk...). Nothing with one real screen.
const VIRTUAL_DISPLAY = /virtual|parsec|spacedesk|indirect/i;

function displaysCheck(displays) {
  if (!displays) return null;
  const monitors = asList(displays.monitors).filter((m) => m.active !== false);
  const adapters = asList(displays.adapters);
  const virtual = [...adapters.map((a) => a.name), ...monitors.map((m) => m.connection)].some((n) => VIRTUAL_DISPLAY.test(n || ""));
  if (monitors.length <= 1 && !virtual) return null;

  // Each input of a screen has its own EDID: on PRO-31 the same Realtek "FHD"
  // screen showed up as RTK0156 on USB-C (DisplayPort) and RTK1850 on HDMI,
  // with different serials. Same maker and model is enough to say so.
  const sameScreen = monitors.length > 1 && new Set(monitors.map((m) => `${m.maker}|${m.model}`)).size === 1;
  const text = sameScreen ? `Écran vu ${monitors.length} fois` : virtual ? "Écran virtuel détecté" : `${monitors.length} écrans détectés`;
  const title = [
    ...monitors.map((m) => `${m.maker} ${m.model} (n° ${m.serial || "?"}) : ${m.connection || "connexion ?"}`),
    ...adapters.map((a) => `Carte graphique : ${a.name}`),
    sameScreen ? "Même écran branché par deux câbles vidéo (HDMI + USB-C) : débrancher le HDMI, l'USB-C fait image et tactile (à défaut Win+P → « Écran PC uniquement »)" : null,
    virtual ? "Pilote d'écran virtuel (logiciel de prise en main à distance) : à désinstaller" : null,
  ].filter(Boolean).join("\n");
  return check(false, text, title);
}

// What LumaBooth for Windows asks of a PC (support.lumasoft.co, "Hardware
// Requirements", March 2026): Intel Core i5 9th generation or Ryzen 5, four
// cores, 8 GB (runs with 4). Atom, Celeron, Pentium, N95 and ARM: too slow.
// A graphics card of its own is only recommended. Returns [severity, text] or null.
function processorBelowSpecs(h) {
  const name = h.processor || "";
  if (!name) return null;
  if (/Celeron|Pentium|Atom|Intel.*\bGold\b|Processor N\d|\bN\d{2,3}\b|Snapdragon|Microsoft SQ/i.test(name)) return ["bad", "processeur trop faible pour LumaBooth"];
  if (h.processorCores < 4) return ["bad", `processeur à ${h.processorCores} cœurs, il en faut 4`];
  const core = name.match(/\bi([3579])-(\d{4,5})/);
  // i5-9400: 9th generation, i5-12600H: 12th. i7-1165G7 and i5-1235U: 11th, 12th.
  const generation = core && (core[2].length === 5 || core[2][0] === "1" ? Number(core[2].slice(0, 2)) : Number(core[2][0]));
  if ((core && (core[1] === "3" || generation < 9)) || /Ryzen 3\b|Intel.*\bCore.* 3 \d/.test(name)) return ["warn", "processeur sous les specs LumaBooth"];
  return null;
}

// "Santé PC" column (agent >= 1.70.0): OK, or only what is wrong; the figures
// are in the tooltip. Crashes count for a week: older ones are only told.
// Limits: HEALTH_LIMITS (lib/printer-alerts.js), shared with the panel at power-on.
let healthLimits = {};

function healthCell(h, type, devices) {
  if (!h) return el("span", { class: "hint", title: "Agent 1.70.0 minimum, relevé 2 min après l'allumage" }, "?");
  const limits = healthLimits;
  const bad = [];
  const warn = [];
  const recent = (events) => Boolean(events?.last) && Date.now() - Date.parse(events.last) < limits.crashDays * 86400000;
  const disks = asList(h.disks);

  // Not a booth: no event runs on it.
  const below = type === "Station mère" ? null : processorBelowSpecs(h);
  if (below) (below[0] === "bad" ? bad : warn).push(below[1]);
  // Windows sees a little less than what is fitted (graphics memory).
  if (type !== "Station mère" && h.memoryGB < 7) (h.memoryGB < 3.5 ? bad : warn).push(`${Math.round(h.memoryGB)} Go de mémoire, il en faut 8`);

  if (Number.isFinite(h.diskFreeGB)) {
    if (h.diskFreeGB < limits.diskFreeBad) bad.push(`disque plein (${h.diskFreeGB} Go libres)`);
    else if (h.diskFreeGB < limits.diskFreeWarn) warn.push(`${h.diskFreeGB} Go libres sur le disque`);
  }
  for (const disk of disks) {
    if (disk.health && disk.health !== "Healthy") bad.push("disque en mauvais état");
    if (disk.wear >= limits.wearBad) bad.push(`disque usé à ${disk.wear} %`);
    else if (disk.wear >= limits.wearWarn) warn.push(`disque usé à ${disk.wear} %`);
    if (disk.temperature >= limits.diskHot) warn.push(`disque à ${disk.temperature} °C`);
  }
  if (recent(h.diskErrors)) bad.push("erreurs du disque");
  if (recent(h.blueScreens)) bad.push("écran bleu");
  if (recent(h.appCrashes)) warn.push("LumaBooth a planté");
  // Set by the agent on booths (agent >= 1.71.0).
  if (type !== "Station mère" && h.bestPerformance === false) warn.push("pas en mode performances");
  // The printer's own verdict (agent >= 1.72.0), made for panoramas: perhaps
  // stricter than for a photo. A hot head is normal after prints: tooltip only.
  const sensors = asList(devices).map((d) => d?.sensors).filter(Boolean);
  if (sensors.some((s) => s.verdict?.mediaCold)) warn.push("imprimante : papier trop froid");
  if (sensors.some((s) => s.verdict?.humid)) warn.push("imprimante : air trop humide");
  if (h.memoryUsed >= limits.memoryFull) warn.push(`mémoire pleine à ${h.memoryUsed} %`);

  const line = (ok) => (text) => check(ok, text[0].toUpperCase() + text.slice(1));
  return withCard(el("div", { class: "card-trigger" },
    bad.length || warn.length
      ? el("ul", { class: "checks wrap" }, ...[...new Set(bad)].map(line(false)), ...[...new Set(warn)].map(line("warn")))
      : badge("OK", "ok")), () => healthCard(h, bad, warn, sensors, recent));
}

// The sticker packs the booth keeps, so that an event does not carry them
// (agent >= 1.62.0). "missing" are the stickers an event lists
// that are neither in its folder nor in a pack: empty cells for the guests.
function stickerPacksCheck(packs) {
  if (!packs) return null;

  const held = asList(packs.packs);
  const missing = asList(packs.missing);
  const failed = asList(packs.failed);
  const title = [
    ...held.map((h) => `Pack sur la borne : ${h.replace(/ (\d+)$/, " ($1 stickers)")}`),
    `${Number(packs.filled) || 0} sticker(s) servi(s) depuis le démarrage de l'agent`,
    ...(missing.length ? [`Introuvables sur la borne (${missing.length}) : ${missing.slice(0, 20).join(", ")}${missing.length > 20 ? "…" : ""}`] : []),
    ...(missing.length && asList(packs.missingIn).length ? [`Event : ${packs.missingIn.join(", ")}`] : []),
    ...failed.map((f) => `ERREUR ${f.pack || f.file} : ${f.error}`),
  ].join("\n");

  if (failed.length) return { ok: false, text: `Stickers : ${failed.length} pack${failed.length > 1 ? "s" : ""} en échec`, title };
  if (held.length === 0) return { ok: null, text: "Stickers : aucun pack", title };
  return { ok: true, name: "Stickers", late: missing.length > 0, title: `${held.length} pack${held.length > 1 ? "s" : ""} de stickers\n${title}` };
}

// The Programmes card: one line per thing, fine or not (the cell groups them).
// Like groupChecks, but each part on a line of its own.
function splitChecks(...parts) {
  return parts.filter(Boolean).map((p) => typeof p === "string"
    ? check(null, `${p} : pas d'info`, "La borne ne l'a pas encore dit : son agent vient de démarrer, ou sa version est trop ancienne")
    : p.ok === true ? check(p.badge || p.late ? "warn" : true, p.name, p.title, ...(p.badge ? [p.badge] : []))
    : check(p.ok, p.text, p.title));
}

// One line per program: LumaBooth with its window, the agent.
function versionChecks(s) {
  const isLate = ([name, version]) => Boolean(newestVersions[name]) && versionBefore(version, newestVersions[name]);
  const apps = asList(s.software);
  const lines = programVersions(s).map((part) => {
    const [name, version] = part;
    const app = apps.find((a) => a.app === name);
    const [state, kind] = !app ? [null, "ok"] : !app.running ? ["Fermé", "warn"] : WINDOW_STATES[app.window] || ["Ouvert", "ok"];
    const title = [
      `${name} ${version}${isLate(part) ? ` : en retard, la plus récente est ${newestVersions[name]}` : ""}`,
      app ? (app.running ? `${state} depuis le ${formatDate(app.startedAt)}${app.window ? "" : " (état de la fenêtre inconnu : popup helper absent)"}` : `${name} n'est pas lancé`) : null,
    ].filter(Boolean).join("\n");
    return check(isLate(part) || kind !== "ok" ? "warn" : true, `${name} ${shortVersion(version)}`, title, ...(app && kind !== "ok" ? [badge(state, kind)] : []));
  });
  if (!s.agentVersion) lines.push(check(false, "Agent ?", "La borne ne dit pas sa version"));
  return lines;
}

// Windows firewall rules the booth software needs for fotoShare (agent >=
// 1.54.0): the agent repairs them; a red line means it could not, or that the
// check itself failed (agent >= 1.55.0 reports why).
function firewallChecks(firewall) {
  if (!firewall) return [];
  if (firewall.error) return [check(false, "Pare-feu : vérification en échec", `${firewall.error}\nVérifié le ${formatDate(firewall.checkedAt)}`)];
  const apps = asList(firewall.apps);
  if (apps.length === 0) return [check(null, "Pare-feu : LumaBooth introuvable", `Vérifié le ${formatDate(firewall.checkedAt)}`)];
  return apps.map((a) => {
    const errors = asList(a.errors);
    const lastFix = asList(a.lastFix);
    const title = [
      a.exe,
      ...errors.map((e) => `Erreur : ${e}`),
      ...(lastFix.length ? [`Réparé le ${formatDate(a.fixedAt)} :`, ...lastFix.map((f) => `  ${f}`)] : []),
      `Vérifié le ${formatDate(firewall.checkedAt)}, toutes les 10 min`,
    ].join("\n");
    return errors.length
      ? check(false, `Pare-feu ${a.app} : non réparé`, title)
      : check(true, `Pare-feu ${a.app}`, title);
  });
}

// Kiosk settings applied at power-on on booths (agent >= 1.22.0).
const KIOSK_PARTS = { power: "veille et écran", updates: "redémarrages Windows Update", oobe: "écrans de configuration après mise à jour", scaling: "échelle d'affichage 100 %", users: "écran de veille et notifications", shortcuts: "raccourci de démarrage", autostart: "logiciel photo au démarrage", password: "compte sans mot de passe", performance: "mode Meilleures performances" };

function kioskCheck(kiosk) {
  if (!kiosk) return null;
  const errors = asList(kiosk.errors);
  const title = [
    `Appliqué le ${formatDate(kiosk.appliedAt)}`,
    ...asList(kiosk.done).map((part) => `OK : ${KIOSK_PARTS[part] || part}`),
    ...errors.map((error) => `ERREUR ${error}`),
    kiosk.shortcutsFixed ? `${kiosk.shortcutsFixed} raccourci(s) passé(s) en maximisé` : null,
    kiosk.autostart ? `Démarrage : ${kiosk.autostart}` : null,
  ].filter(Boolean).join("\n");
  return check(errors.length === 0, errors.length ? `Mode kiosque : ${errors.length} erreur${errors.length > 1 ? "s" : ""}` : "Mode kiosque", title);
}

// Apps and programs removed from booths at power-on (agent >= 1.25.0).
function cleanupCheck(cleanup) {
  if (!cleanup) return null;
  const removed = asList(cleanup.removed);
  const errors = asList(cleanup.errors);
  const title = [
    `Vérifié le ${formatDate(cleanup.at)}`,
    removed.length ? `Retiré : ${removed.join(", ")}` : "Rien à retirer",
    ...errors.map((error) => `ERREUR ${error}`),
  ].join("\n");
  return check(errors.length === 0, errors.length ? `Nettoyage de Windows : ${errors.length} erreur${errors.length > 1 ? "s" : ""}` : "Nettoyage de Windows", title);
}

// Settings the agent forces into the booth's event files (agent >= 1.53.0).
function eventSettingsCheck(settings) {
  if (!settings) return null;
  const forced = asList(settings.settings);
  if (!forced.length) return null;
  const events = Number(settings.events) || 0;
  const ok = Number(settings.ok) || 0;
  const failed = asList(settings.failed);
  const title = [
    ...forced.map((s) => `Forcé dans chaque event : ${s}`),
    `${Number(settings.fixed) || 0} fichier(s) réécrit(s) depuis le démarrage de l'agent`,
    ...failed.map((f) => `ERREUR ${f.file} : ${f.error}`),
  ].join("\n");
  const label = `Réglages forcés des events (${forced.length})`;
  if (events === 0) return check(true, `${label} : aucun event sur la borne`, title);
  if (ok < events) return check(false, `${label} : ${ok}/${events} events`, title);
  return check(true, `${label} : ${events} event${events > 1 ? "s" : ""}`, title);
}

// Every printer driver the booth type needs, installed or not.
function allDriverChecks(drivers) {
  return asList(drivers).filter((d) => !/arduino/i.test(d.name || "")).map((d) => d.installed
    ? check(true, `Pilote ${d.name}`)
    : d.manual ? check(false, `Pilote ${d.name} : à installer à la main`, "Pas installé automatiquement par l'agent")
    : check(false, `Pilote ${d.name} : ${d.error ? "erreur" : "manquant"}`, d.error || ""));
}

function programItems(s, type, split = false) {
  // Only what this booth is expected to report.
  const known = Boolean(type && s.agentVersion);
  const kiosk = known && type !== "Station mère";
  const group = split ? splitChecks : groupChecks;
  const items = [
    ...(split ? versionChecks(s) : [versionsCheck(s)]),
    ...group(
      videoCheck(s.startScreenVideo, s.software) || (known && "Vidéo"),
      fontsCheck(s.fonts, s.templateFonts) || (known && "Polices"),
      stickerPacksCheck(s.stickerPacks) || (known && "Stickers")),
    ...group(...installChecks(s.installs), chromeCheck(s.chromeUpdate) || (kiosk && "Chrome")),
    ...printerSetupChecks(s.printerSetup, s.printerRepair),
    stripPrinterCheck(s.stripPrinter),
    displaysCheck(s.displays),
    autoLogonCheck(s.autoLogon),
  ];
  // Checked at every power-on, fine on nearly every booth: in the card, and
  // in the cell only when they failed. A missing driver is in the printers column.
  const more = [...firewallChecks(s.firewall), kioskCheck(s.kiosk), cleanupCheck(s.cleanup), eventSettingsCheck(s.eventSettings)];
  return [...items, ...more.filter((li) => li && (split || li.dataset.kind === "bad")), ...(split ? allDriverChecks(s.drivers) : [])].filter(Boolean);
}

// "OK" when every line is fine, else the lines that are not; all of them, with
// their details, on a tap.
function programsCell(s, type) {
  const notFine = programItems(s, type).filter((li) => li.dataset.kind !== "ok");
  const card = () => {
    const items = programItems(s, type, true);
    const wrong = items.filter((li) => li.dataset.kind !== "ok").length;
    // A phone has no hover: what a line's tooltip says, written under it.
    for (const li of items) if (li.title) li.append(el("div", { class: "card-note" }, li.title));
    return el("div", { class: "card" },
      el("div", { class: "card-head" }, "Programmes", wrong ? badge(`${wrong} point${wrong > 1 ? "s" : ""} à voir`, items.some((li) => li.dataset.kind === "bad") ? "bad" : "warn") : badge("OK", "ok")),
      el("ul", { class: "checks card-checks" }, ...items));
  };
  // On a phone, a single badge: "Error" when a check failed, "Update" when one
  // is to watch, "OK" otherwise.
  const worst = notFine.some((li) => li.dataset.kind === "bad") ? ["Error", "bad"]
    : notFine.some((li) => li.dataset.kind === "warn") ? ["Update", "warn"] : ["OK", "ok"];
  return el("div", {},
    withCard(el("div", { class: "card-trigger desk-only" },
      notFine.length ? el("ul", { class: "checks" }, ...notFine) : badge("OK", "ok")), card),
    withCard(el("span", { class: `badge ${worst[1]} card-trigger phone-only` }, worst[0]), card));
}

// Network used to reach the internet (agent >= 1.7.0).
const NETWORK_TYPES = { ethernet: "Câble", wifi: "Wi-Fi", cellular: "4G/5G", other: "Autre" };

// Link quality (agent >= 1.8.0): ping latency/loss to 1.1.1.1, Wi-Fi signal.
// Returns [severity, reasons].
function networkQuality(n) {
  const bad = [];
  const warn = [];
  const latency = n.latencyMs;
  const loss = n.packetLoss;

  if (Number.isFinite(loss) && loss >= 60) bad.push(`${loss} % de perte`);
  else if (Number.isFinite(loss) && loss > 0) warn.push(`${loss} % de perte`);

  if (Number.isFinite(latency) && latency >= 400) bad.push(`latence ${latency} ms`);
  else if (Number.isFinite(latency) && latency >= 150) warn.push(`latence ${latency} ms`);

  if (n.type === "wifi" && Number.isFinite(n.signal)) {
    if (n.signal < 25) bad.push(`signal ${n.signal} %`);
    else if (n.signal < 50) warn.push(`signal ${n.signal} %`);
  }

  if (n.failedHeartbeats > 0) warn.push(`${n.failedHeartbeats} envoi(s) raté(s)`);

  return bad.length ? ["bad", [...bad, ...warn]] : warn.length ? ["warn", warn] : ["ok", []];
}

function networkCell(s) {
  const n = s.network;

  if (!n) return s.internet === false ? badge("Pas d'internet", "bad") : badge("OK", "ok");

  const label = NETWORK_TYPES[n.type] || n.type;
  if (s.internet === false) return badge(`${label} · pas d'internet`, "bad");

  // Fine: the connection and its latency ("Câble · 26 ms"); else what is wrong.
  const [kind, reasons] = networkQuality(n);
  return kind === "ok" ? badge(Number.isFinite(n.latencyMs) ? `${label} · ${n.latencyMs} ms` : label, "ok")
    : el("span", { class: "network" }, badge(`${label} · ${reasons[0]}`, kind), reasons.length > 1 ? el("span", { class: "hint" }, reasons.slice(1).join(" · ")) : null);
}

function networkCard(booth) {
  const s = booth.status || {};
  const n = s.network;
  const [kind, reasons] = n ? networkQuality(n) : ["ok", []];
  const state = !booth.online ? ["Hors ligne", "bad"] : s.internet === false ? ["Pas d'internet", "bad"] : kind === "ok" ? ["OK", "ok"] : [kind === "bad" ? "Mauvais" : "Moyen", kind];
  return el("div", { class: "card" },
    el("div", { class: "card-head" }, "Network", badge(...state)),
    problemList(kind === "bad" ? reasons : [], kind === "warn" ? reasons : []),
    n ? cardSection("Connexion", cardRows([
      ["Type", NETWORK_TYPES[n.type] || n.type || "?"],
      n.name && ["Réseau", n.name],
      n.signal != null && ["Signal Wi-Fi", cardMeter(n.signal, `${n.signal} %`, n.signal < 25 ? "bad" : n.signal < 50 ? "warn" : "ok")],
      Number.isFinite(n.latencyMs) && ["Latence", `${n.latencyMs} ms`],
      Number.isFinite(n.packetLoss) && ["Perte", `${n.packetLoss} %`],
      n.linkSpeed && ["Débit de la carte", n.linkSpeed],
      n.description && ["Carte réseau", n.description],
      n.heartbeatMs != null && ["Envoi au dashboard", `${n.heartbeatMs} ms`],
      n.failedHeartbeats > 0 && ["Envois ratés", String(n.failedHeartbeats)],
    ])) : null,
    cardSection("Dashboard", cardRows([
      ["Dernières nouvelles", `${formatDate(booth.receivedAt)} (${formatAge(booth.ageSeconds)})`],
    ])));
}

// Printer alert popups shown on the booth screen (agent >= 1.10.0).
const POPUP_LABELS = { camera: "Appareil photo non détecté", finished: "Impressions terminées", paper: "Plus de papier", paperWrong: "Ruban d'encre bloqué", ribbon: "Problème de ruban d'encre", mismatch: "Mauvais format de papier ou de ruban", jam: "Bourrage", open: "Imprimante ouverte", error: "Problème d'imprimante" };

// Booth-wide printing notes shown above the printers list: Windows print
// service stopped (nothing prints at all), popup currently on the booth screen.
function boothPrinterNotes(spooler, popupShown) {
  const notes = [];

  if (spooler && String(spooler).toLowerCase() !== "running") {
    notes.push(el("span", { title: `Service d'impression Windows : ${spooler}` }, badge("Spouleur arrêté", "bad")));
  }

  // The camera's own is told in its column (cameraCell).
  if (popupShown && popupShown !== "camera") {
    notes.push(el("span", { class: "hint", title: "Popup affichée sur l'écran du booth" },
      `popup « ${POPUP_LABELS[popupShown] || popupShown} » à l'écran`));
  }

  return notes.length ? el("div", { class: "printer-notes" }, ...notes) : null;
}

// Caméra column (agent >= 1.36.0): the camera dslrBooth last connected,
// present or not in Windows right now (switched off / booth not opened).
function cameraCell(camera, popupShown) {
  if (camera === undefined) return el("span", { class: "hint" }, "?");
  if (!camera || !camera.expected) {
    const seen = asList(camera && camera.present);
    return el("span", { class: "hint", title: `Vue par Windows : ${seen.join(", ") || "aucune"}` }, "Jamais utilisée par LumaBooth");
  }
  // Fine: one badge, the camera's name; the details on a tap.
  const card = () => el("div", { class: "card" },
    el("div", { class: "card-head" }, "Caméra", badge(camera.ok ? "Branchée" : "Absente", camera.ok ? "ok" : "bad")),
    camera.ok ? null : problemList(["Ouvrir le booth et allumer la caméra, puis relancer LumaBooth"], []),
    cardSection("Appareil", cardRows([
      ["Utilisé par LumaBooth", camera.expected],
      ["Vu par Windows", asList(camera.present).join(", ") || "aucun"],
      popupShown === "camera" && ["Popup", `« ${POPUP_LABELS.camera} » à l'écran de la borne`],
    ])));
  return withCard(el("div", { class: "card-trigger" },
    camera.ok ? badge(camera.expected, "ok")
      : el("ul", { class: "printers" }, el("li", {}, badge("Absente", "bad"), el("span", { class: "desk-only" }, camera.expected)))), card);
}

// On a phone each row is a card and each cell a line: its column's name on
// the left (data-label), what it shows on the right.
function labelledCell(label, props, ...children) {
  const td = el("td", props, el("div", { class: "cell-body" }, ...children));
  td.dataset.label = label;
  return td;
}

function boothRow(booth) {
  const s = booth.status || {};

  // State and network in one cell: online, the network used and its quality
  // ("Câble · 27 ms"); offline, "Hors ligne". Offline, everything else is the
  // last known status, shown grey.
  let state;
  if (booth.online) {
    state = networkCell(s);
  } else {
    state = badge("Hors ligne", "bad");
    state.classList.add("keep");
  }

  const row = el("tr", {
    class: booth.online ? "" : "offline",
    title: booth.online ? "" : `Hors ligne : dernières infos reçues le ${formatDate(booth.receivedAt)}`,
  },
    el("td", { class: "booth" }, booth.boothId,
      renameState(booth) ? el("div", { class: "hint" }, renameState(booth)) : null,
      el("div", { class: "booth-type" }, typeCell(booth)),
      stolenNote(booth.stolen)),
    el("td", { class: "nowrap" }, withCard(el("div", { class: "card-trigger" },
      state,
      el("div", { class: "hint" }, formatAge(booth.ageSeconds))), () => networkCard(booth))),
    // The mother station is no booth: only whether it is online and its PC
    // matter (on a phone, the N/A lines are not shown at all).
    ...(booth.type === "Station mère"
      ? ["Smart Flash", "Caméra", "Imprimantes", "Programmes"].map((label) => labelledCell(label, { class: "na" }, el("span", { class: "hint" }, "N/A")))
      : [
        labelledCell("Smart Flash", {}, arduinoCell(s.arduino, s.lights, booth.smartFlash, booth.lightsSettings)),
        labelledCell("Caméra", {}, cameraCell(s.camera, s.printerAlert)),
        labelledCell("Imprimantes", { class: "printers-cell" },
          el("div", { class: "desk-only" },
            boothPrinterNotes(s.spooler, s.printerAlert || (s.paperOutPopup ? "paper" : null)),
            printersCell(booth.boothId, s.printers, [], s.stripPrinter?.main, booth.online ? booth.printerSince : null, s.printerAlert),
            el("ul", { class: "checks" }, ...driverChecks(s.drivers, s.printers))),
          el("div", { class: "phone-only" }, printersPhoneBadge(s, booth.online ? booth.printerSince : null))),
        labelledCell("Programmes", {}, programsCell(s, booth.type)),
      ]),
    labelledCell("Santé PC", {}, healthCell(s.health, booth.type, s.dnpDevices)),
  );
  // On a phone, each cell is only a dot of its color, which opens its card.
  [...row.children].slice(1).forEach((td, i) => td.append(phoneDot(td, PHONE_COLUMNS[i])));
  return row;
}

// On a phone: one line per booth, one colored dot per column (the worst badge
// of the cell); a tap on the dot opens the same card as on a computer.
const PHONE_COLUMNS = ["Network", "Smart Flash", "Caméra", "Imprimantes", "Programmes", "Santé PC"];
// One icon per column, drawn in the color of its state.
const PHONE_ICONS = {
  "Network": '<circle cx="12" cy="12" r="4"/><path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8"/>',
  "Smart Flash": '<path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/>',
  "Caméra": '<path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/>',
  "Imprimantes": '<path d="M6 9V2h12v7"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/>',
  "Programmes": '<path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><path d="M17 21v-8H7v8"/><path d="M7 3v5h8"/>',
  "Santé PC": '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/>',
};
function phoneIcon(dot, column) {
  dot.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${PHONE_ICONS[column] || ""}</svg>`;
  return dot;
}
const DOT_KINDS = ["bad", "warn", "ok", "muted"];
function phoneDot(td, column) {
  if (td.classList.contains("na")) return phoneIcon(el("span", { class: "phone-dot none", ariaLabel: `${column} : N/A` }), column);
  const kinds = new Set();
  let trigger = null;
  let phoneTrigger = null;
  let titled = null;
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    const classes = String(node.className || "").split(/\s+/);
    if (classes.includes("badge")) for (const k of DOT_KINDS) if (classes.includes(k)) kinds.add(k);
    if (node.dataset?.card) {
      if (classes.includes("phone-only")) phoneTrigger ||= node;
      else trigger ||= node;
    }
    if (node.title && !titled) titled = node;
    for (const child of node.children || []) walk(child);
  };
  walk(td);
  const kind = DOT_KINDS.find((k) => kinds.has(k)) || "muted";
  const label = { bad: "en erreur", warn: "à surveiller", ok: "OK", muted: "inconnu" }[kind];
  const dot = phoneIcon(el("span", { class: `phone-dot ${kind}`, ariaLabel: `${column} : ${label}` }), column);
  const source = phoneTrigger || trigger;
  if (source && detailCards.has(source)) return withCard(dot, detailCards.get(source));
  if (titled) dot.title = titled.title;
  return dot;
}

// Marked as stolen (lib/stolen-booths.js): where it reported from since then.
function stolenNote(stolen) {
  if (!stolen) return null;
  const seen = asList(stolen.sightings);
  const line = (s) => [formatDate(s.to), `IP ${s.ip}`, s.network, s.city].filter(Boolean).join(" · ");
  const mark = badge("Volée", "bad");
  mark.classList.add("keep");
  return el("div", { title: seen.length ? seen.slice(-20).reverse().map(line).join("\n") : "Aucune connexion depuis le signalement" },
    mark,
    el("div", { class: "hint" }, seen.length ? line(seen.at(-1)) : "pas reconnectée"));
}

// Stats tab: how many machines of each type.
function statsRows(booths) {
  const groups = [...boothTypes, null]
    .map((type) => [type, booths.filter((b) => (boothTypes.includes(b.type) ? b.type : null) === type)])
    .filter(([type, list]) => type || list.length);
  const row = (name, list, props = {}) => el("tr", props,
    el("td", { class: "booth" }, name),
    el("td", { class: "num" }, list.length),
    el("td", { class: "num" }, list.filter((b) => b.online).length));
  return [
    ...groups.map(([type, list]) => row(type || "Sans type", list, { title: list.map((b) => b.boothId).join(", ") })),
    row("Total", booths, { class: "total" }),
  ];
}

function showError(message) {
  $("error").textContent = message;
  $("error").hidden = !message;
}

function showLogin() {
  clearTimeout(timer);
  $("login").hidden = false;
  $("logout").hidden = true;
  $("tabs").hidden = true;
  $("view-config").hidden = true;
  $("view-stats").hidden = true;
  $("view-history").hidden = true;
  $("history").replaceChildren();
  $("resolution").replaceChildren();
  historyData = null;
  $("booths").replaceChildren();
  $("stats").replaceChildren();
  $("fleet").hidden = true;
  $("empty").hidden = true;
  $("summary").textContent = "";
  $("updated").textContent = "";
  $("token").focus();
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { ...options.headers, Authorization: `Bearer ${token}` },
    cache: "no-store",
  });

  if (response.status === 401) {
    token = "";
    writeToken("");
    showLogin();
    throw new Error("Mot de passe incorrect.");
  }

  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Erreur HTTP ${response.status}`);
  return data;
}

async function refresh() {
  clearTimeout(timer);
  if (!token) return showLogin();

  try {
    // Do not rebuild the table while a type list is open.
    if (document.activeElement?.classList.contains("type-select")) {
      timer = setTimeout(refresh, REFRESH_MS);
      return;
    }

    const data = await api("/api/booths");
    boothTypes = data.boothTypes || [];
    brightnessRange = data.brightnessRange || brightnessRange;
    chromeHead = data.chromeHead || null;
    healthLimits = data.healthLimits || {};
    newestVersions = findNewestVersions(asList(data.booths));
    dnpCodes = data.dnpCodes || dnpCodes;
    flagUnknownCodes(asList(data.unknownCodesSeen));
    const booths = data.booths || [];
    // The mother station is no booth: left out of the counts at the top.
    const fleet = booths.filter((b) => b.type !== "Station mère");
    const online = fleet.filter((b) => b.online).length;
    const troubled = fleet
      .filter((b) => b.online)
      .flatMap((b) => shownPrinters(b.status?.printers).map((p) => [p, b.status?.printerAlert]))
      .filter(([p, popupShown]) => isPrinterInTrouble(p, popupShown)).length;

    $("login").hidden = true;
    $("logout").hidden = false;
    if ($("tabs").hidden) {
      $("tabs").hidden = false;
      showTab(currentTab);
    }
    const alertsOff = asList(data.alertsMissing);
    showError(alertsOff.length ? `Alertes WhatsApp coupées : réglage absent dans Vercel (${alertsOff.join(", ")}).` : "");
    $("summary").textContent = `${online}/${fleet.length} en ligne`
      + (troubled ? ` · ${troubled} imprimante${troubled > 1 ? "s" : ""} en défaut` : "");
    $("updated").textContent = `MAJ ${new Date().toLocaleTimeString()}`;
    $("empty").hidden = booths.length > 0;
    $("fleet").hidden = booths.length === 0;
    // Keep expanded print queues open across refreshes.
    const open = new Set([...document.querySelectorAll("details.jobs[open]")].map((d) => d.dataset.key));
    $("booths").replaceChildren(...booths.map(boothRow));
    const offline = booths.length - booths.filter((b) => b.online).length;
    $("show-offline").hidden = offline === 0;
    $("show-offline").textContent = $("fleet").classList.contains("with-offline")
      ? "Cacher les machines hors ligne"
      : `Voir les ${offline} machine${offline > 1 ? "s" : ""} hors ligne`;
    $("stats").replaceChildren(...statsRows(booths));
    if ((currentTab === "history" || currentTab === "stats") && historyData) loadHistory();
    for (const d of document.querySelectorAll("details.jobs")) d.open = open.has(d.dataset.key);
  } catch (error) {
    showError(error.message);
  }

  // Not while nobody is looking: coming back to the tab refreshes it.
  if (token && document.visibilityState !== "hidden") timer = setTimeout(refresh, REFRESH_MS);
}

$("login").addEventListener("submit", (event) => {
  event.preventDefault();
  token = $("token").value.trim();
  writeToken(token);
  $("token").value = "";
  refresh();
});

// Tabs: booths table / read-only popup configuration.
const TABS = ["booths", "history", "stats", "config"];
let currentTab = TABS.find((tab) => location.hash === `#${tab}`) || "booths";
let configLoaded = false;

function showTab(tab) {
  currentTab = tab;
  for (const name of TABS) $(`view-${name}`).hidden = name !== tab;
  for (const button of document.querySelectorAll("#tabs button")) {
    button.classList.toggle("active", button.dataset.tab === tab);
  }
  try { history.replaceState(null, "", tab === "booths" ? location.pathname : `#${tab}`); } catch { /* ignore */ }
  if (tab === "config") loadConfig();
  if (tab === "history" || tab === "stats") loadHistory();
  if (tab !== "history") hideTip();
}

for (const button of document.querySelectorAll("#tabs button")) {
  button.addEventListener("click", () => showTab(button.dataset.tab));
}

function triggerLabels(alert) {
  if (alert.id === "camera") return ["Appareil photo du booth non détecté pendant ~1 min (LumaBooth lancé)"];
  const labels = asList(alert.codes).map((code) => {
    return `${dnpLabel(code)} (${code})${alert.withPrintsLeft ? ", avec des tirages restants (agent ≥ 1.56.0)" : ""}${alert.maxLeft ? `, avec ${alert.maxLeft} tirages restants ou moins (agent ≥ 1.73.0)` : ""}`;
  });
  if (alert.whenLow) labels.push(`${alert.whenLow} tirages restants ou moins, sans erreur : pastille avec le nombre, sans popup (un appui l'ouvre)`);
  if (alert.whenEmpty) labels.push("0 tirage restant");
  if (alert.otherErrors) labels.push("Toute autre erreur (code ≥ 1000)");
  return labels;
}

function alertRow(alert) {
  return el("tr", {},
    el("td", {}, el("ul", { class: "triggers" }, ...triggerLabels(alert).map((label) => el("li", {}, label)))),
    el("td", {},
      el("div", { class: "popup-title" }, String(alert.title || "").replace("{n}", alert.whenLow ?? "N")),
      el("div", {}, alert.message),
      el("div", { class: "hint" }, alert.detail),
      asList(alert.slides).length ? el("div", { class: "slides" },
        ...asList(alert.slides).filter((slide) => slide.dataUrl).map((slide) =>
          el("figure", {}, el("img", { src: slide.dataUrl, alt: slide.caption, width: 160 }), el("figcaption", { class: "hint" }, slide.caption)))) : null,
    ),
    el("td", { class: "qr-cell" },
      alert.url
        ? el("a", { href: alert.url, target: "_blank", rel: "noopener noreferrer", title: alert.url },
            el("img", { src: alert.qrDataUrl, alt: `QR code vers ${alert.url}`, width: 88, height: 88 }),
            el("div", {}, "Voir la vidéo"))
        : el("span", { class: "hint" }, "Pas de QR code"),
    ),
  );
}

function typeCard(entry) {
  const alerts = asList(entry.alerts);

  return el("article", { class: "config-card" },
    el("h2", {}, entry.type),
    entry.note ? el("p", { class: "hint" }, entry.note) : null,
    alerts.length === 0 ? null : el("div", { class: "table-wrap" },
      el("table", {},
        el("thead", {}, el("tr", {}, el("th", {}, "Déclenchée par"), el("th", {}, "Popup à l'écran"), el("th", {}, "QR code"))),
        el("tbody", {}, ...alerts.map(alertRow)),
      ),
    ),
    alerts.length === 0 ? null : el("p", { class: "hint" },
      "Bouton OK : réduit la popup en pastille « ! » en bas à droite de l'écran ; un appui dessus la rouvre. Un nouveau problème rouvre la popup. Tout disparaît seul quand l'imprimante est de nouveau prête."),
  );
}

function flagUnknownCodes(codes) {
  const button = document.querySelector('#tabs button[data-tab="config"]');
  if (!button) return;
  const n = codes.length;
  button.textContent = n ? `Configuration · ${n} code${n > 1 ? "s" : ""} inconnu${n > 1 ? "s" : ""}` : "Configuration";
  button.classList.toggle("warn", n > 0);
}

// Paper / ribbon end episodes (1100, 1200, 1500), newest first, with the
// prints the printer counted then and once back to normal. Collected since
// 2026-12-04 to see whether a 1200 with a few prints left is a counter
// running behind at the end of a kit (then the "ribbon" popup shows where
// "no paper" was meant) or a real ribbon problem (plenty left).
const KIT_END_SUSPECT = 10;

function mediaEndsCard(episodes) {
  const rows = asList(episodes).map((e) => {
    const left = Number.isInteger(e.remaining) ? e.remaining : null;
    const popup = e.code === 1200 && left > 0 ? "Problème de ruban d'encre"
      : e.code === 1500 ? "Mauvais format de papier ou de ruban" : "Plus de papier photo";
    const reading = e.code !== 1200 ? ""
      : left === null ? "compteur inconnu"
      : left === 0 ? "fin de kit"
      : left < KIT_END_SUSPECT ? "fin de kit probable, compteur en retard ?"
      : "problème de ruban (bourrage, cassé)";
    const after = e.endedAt
      ? `${Number.isInteger(e.remainingAfter) ? `${e.remainingAfter} tirages` : "?"} le ${formatDate(e.endedAt)}`
      : "en cours";
    return el("tr", {},
      el("td", {}, formatDate(e.at)),
      el("td", {}, e.boothId),
      el("td", {}, `${dnpLabel(e.code)} (${e.code})${e.model ? ` · ${e.model}` : ""}`),
      el("td", {}, left === null ? "?" : String(left)),
      el("td", {}, popup),
      el("td", {}, after),
      el("td", { class: "hint" }, reading),
    );
  });
  return el("article", { class: "config-card" },
    el("h2", {}, "Fins de papier / ruban"),
    el("p", { class: "hint" }, "Chaque fin de papier (1100), fin de ruban (1200) ou mauvais format de papier ou de ruban (1500), avec les tirages que l'imprimante comptait à ce moment et une fois revenue à la normale (proche de la taille du kit : kit changé). Une fin de ruban avec quelques tirages restants seulement est sans doute la fin du kit, compteur en retard."),
    rows.length === 0 ? el("p", { class: "hint" }, "Aucun épisode depuis le 04/12/2026.") : el("div", { class: "table-wrap" },
      el("table", {},
        el("thead", {}, el("tr", {}, ...["Quand", "Booth", "Code", "Tirages restants", "Popup", "Après", "Lecture"].map((h) => el("th", {}, h)))),
        el("tbody", {}, ...rows),
      ),
    ),
  );
}

// Every DNP code ever reported by a booth; unknown ones need identifying.
// Popup a printer status code shows on the booth screen (same for every
// printer booth type): the first alert listing the code, else the "any other
// error" one for codes >= 1000; normal states show nothing.
function popupForCode(code, types) {
  const alerts = asList((asList(types).find((type) => asList(type.alerts).some((a) => a.codes)) || {}).alerts)
    .filter((alert) => alert.id !== "camera");
  return alerts.find((alert) => asList(alert.codes).includes(code)) ||
    (code >= 1000 ? alerts.find((alert) => alert.otherErrors) : null) || null;
}

function codesCard(codesSeen, types) {
  const weekAgo = Date.now() - 7 * 86400000;
  const rows = asList(codesSeen).map((entry) => {
    const known = entry.code in dnpCodes;
    const isNew = Date.parse(entry.firstSeen) > weekAgo;
    return el("tr", {},
      el("td", { class: "nowrap" }, String(entry.code)),
      el("td", {},
        known ? dnpLabel(entry.code) : badge("Inconnu — à identifier", "warn"),
        isNew ? el("span", { class: "hint" }, " · nouveau") : null,
      ),
      el("td", { class: "nowrap" }, asList(entry.models).join(", ") || el("span", { class: "hint" }, "?")),
      (() => {
        const popup = popupForCode(entry.code, types);
        return el("td", {}, popup
          ? el("div", { title: [popup.message, popup.detail].filter(Boolean).join("\n") }, el("strong", {}, popup.title), el("div", { class: "hint" }, popup.message))
          : el("span", { class: "hint" }, "Aucun (état normal)"));
      })(),
      el("td", { class: "nowrap" }, formatDate(entry.firstSeen), el("div", { class: "hint" }, entry.firstBooth)),
      el("td", { class: "nowrap" }, formatDate(entry.lastSeen), el("div", { class: "hint" }, entry.lastBooth)),
      el("td", { class: "nowrap" }, String(entry.count)),
    );
  });

  return el("article", { class: "config-card" },
    el("h2", {}, "Codes reçus des imprimantes"),
    el("p", { class: "hint" }, "Chaque code d'état DNP remonté par un booth, depuis la mise en place du suivi. Un code inconnu n'est pas dans la liste de référence : il déclenche la popup « Problème d'imprimante » s'il est ≥ 1000."),
    rows.length === 0 ? el("p", { class: "hint" }, "Aucun code reçu pour l'instant.") : el("div", { class: "table-wrap" },
      el("table", {},
        el("thead", {}, el("tr", {},
          el("th", {}, "Code"), el("th", {}, "Signification"), el("th", {}, "Imprimantes"), el("th", {}, "Popup affiché"), el("th", {}, "Premier relevé"),
          el("th", {}, "Dernier relevé"), el("th", {}, "Relevés"))),
        el("tbody", {}, ...rows),
      ),
    ),
  );
}

// Smart Flash settings per booth (Configuration tab): on/off, MIN and MAX
// brightness. "Dans le script" is what the booth reads in its lights script
// (agent >= 1.29.0); a change is applied by the booth within about 5 min.
const DEFAULT_LIGHTS = { min: 9, max: 80 };

function smartFlashRow(booth) {
  const s = booth.status || {};
  const lights = s.lights || {};
  const wanted = booth.lightsSettings || {};
  const current = {
    min: Number.isInteger(wanted.min) ? wanted.min : Number.isInteger(lights.min) ? lights.min : DEFAULT_LIGHTS.min,
    max: Number.isInteger(wanted.max) ? wanted.max : Number.isInteger(lights.max) ? lights.max : DEFAULT_LIGHTS.max,
  };

  const range = brightnessRange;
  const minInput = el("input", { type: "number", class: "num-input", min: range.min, max: range.max, step: 1 });
  const maxInput = el("input", { type: "number", class: "num-input", min: range.min, max: range.max, step: 1 });
  minInput.value = String(current.min);
  maxInput.value = String(current.max);
  const off = booth.smartFlash === false;
  if (off) {
    // Off: the booth uses 100 / 100; the saved values come back when on.
    minInput.disabled = true;
    maxInput.disabled = true;
    minInput.title = maxInput.title = "Smart Flash désactivé : 100 / 100 sur le booth";
  }

  const save = el("button", {
    type: "button",
    class: "small",
    disabled: off,
    onclick: () => saveLightsSettings(booth.boothId, minInput, maxInput, save),
  }, "Enregistrer");

  const inScript = Number.isInteger(lights.min) ? `MIN ${lights.min} · MAX ${lights.max}` : "pas encore remonté";
  const pending = lightsPending(booth);

  return el("tr", {},
    el("td", { class: "booth" }, booth.boothId, booth.online ? null : el("div", { class: "hint" }, "hors ligne")),
    el("td", {}, smartFlashSwitch(booth, loadConfig)),
    el("td", {}, minInput),
    el("td", {}, maxInput),
    el("td", {}, save),
    el("td", { class: "nowrap" }, el("span", { class: "hint" }, inScript),
      pending ? el("div", { class: "hint" }, "en cours d'application") : null),
  );
}

async function saveLightsSettings(boothId, minInput, maxInput, button) {
  const min = Number(minInput.value);
  const max = Number(maxInput.value);
  const range = brightnessRange;
  if (!Number.isInteger(min) || !Number.isInteger(max) || min < range.min || max > range.max || min > max) {
    showError(`MIN et MAX : nombres entiers de ${range.min} à ${range.max}, MIN ≤ MAX.`);
    return;
  }

  button.disabled = true;
  try {
    await api(`/api/booths?id=${encodeURIComponent(boothId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ lightsMin: min, lightsMax: max }),
    });
    showError("");
  } catch (error) {
    showError(error.message);
  }
  button.disabled = false;
  loadConfig();
}

function smartFlashCard(booths) {
  const rows = asList(booths)
    .filter((booth) => booth.status && (booth.status.lights || asList(booth.status.arduino).length))
    .map(smartFlashRow);

  return el("article", { class: "config-card" },
    el("h2", {}, "Smart Flash"),
    el("p", { class: "hint" },
      "Lumières pilotées par la carte Arduino : MIN au repos, montée de MIN à MAX pendant le compte à rebours, MAX pour la photo. Modifie MIN ou MAX puis Enregistrer : le booth réécrit son script en 5 min environ, « Dans le script » montre ce qu'il lit vraiment."),
    rows.length === 0 ? el("p", { class: "hint" }, "Aucun booth avec une carte Smart Flash.") : el("div", { class: "table-wrap" },
      el("table", {},
        el("thead", {}, el("tr", {},
          el("th", {}, "Booth"), el("th", {}, "Smart Flash"), el("th", {}, "MIN"), el("th", {}, "MAX"),
          el("th", {}, ""), el("th", {}, "Dans le script"))),
        el("tbody", {}, ...rows),
      ),
    ),
  );
}

// Computer names (Configuration tab, agent >= 1.33.0): the booth renames
// itself within about 5 min and Windows uses the new name from its next
// restart (never forced). Its settings then follow it to the new name.
function renameState(booth) {
  if (!booth.rename) return null;
  const next = (booth.status || {}).computerNameNext;
  return next === booth.rename.name
    ? `→ ${booth.rename.name} au prochain redémarrage`
    : `→ ${booth.rename.name} (en cours d'application)`;
}

function renameRow(booth) {
  const input = el("input", { type: "text", class: "name-input", maxLength: 15, placeholder: "Nouveau nom", spellcheck: false });
  input.value = booth.rename ? booth.rename.name : "";

  const button = el("button", {
    type: "button",
    class: "small",
    onclick: () => saveRename(booth.boothId, input.value.trim(), button),
  }, "Renommer");

  const cancel = booth.rename
    ? el("button", { type: "button", class: "small", onclick: () => saveRename(booth.boothId, "", cancel) }, "Annuler")
    : null;

  return el("tr", {},
    el("td", { class: "booth" }, booth.boothId, booth.online ? null : el("div", { class: "hint" }, "hors ligne")),
    el("td", {}, input),
    el("td", { class: "nowrap" }, button, " ", cancel),
    el("td", { class: "nowrap" }, el("span", { class: "hint" }, renameState(booth) || "")),
  );
}

async function saveRename(boothId, name, button) {
  if (name && !/^(?=.*[A-Za-z-])[A-Za-z0-9-]{1,15}$/.test(name)) {
    showError("Nom d'ordinateur : 1 à 15 lettres, chiffres ou tirets, pas uniquement des chiffres.");
    return;
  }

  button.disabled = true;
  try {
    await api(`/api/booths?id=${encodeURIComponent(boothId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rename: name || null }),
    });
    showError("");
  } catch (error) {
    showError(error.message);
  }
  button.disabled = false;
  loadConfig();
}

function renameCard(booths) {
  const rows = asList(booths).filter((booth) => booth.status).map(renameRow);
  return el("article", { class: "config-card" },
    el("h2", {}, "Noms des ordinateurs"),
    el("p", { class: "hint" },
      "Le booth se renomme en 5 min environ ; Windows utilise le nouveau nom à son prochain redémarrage (jamais forcé). Ses réglages (type, Smart Flash, MIN / MAX) suivent automatiquement. Bureau à distance Chrome peut garder l'ancien nom."),
    rows.length === 0 ? el("p", { class: "hint" }, "Aucun booth.") : el("div", { class: "table-wrap" },
      el("table", {},
        el("thead", {}, el("tr", {}, el("th", {}, "Ordinateur"), el("th", {}, "Nouveau nom"), el("th", {}, ""), el("th", {}, "État"))),
        el("tbody", {}, ...rows),
      ),
    ),
  );
}

// Camera per booth (Configuration tab, agent >= 1.36.0): the camera dslrBooth
// uses, whether Windows sees it, and the red popup shown on the booth when it
// has been missing for about a minute (per booth type).
function cameraCard(booths, types) {
  const popups = Object.fromEntries(asList(types).map((type) => [type.type, asList(type.alerts).find((alert) => alert.id === "camera") || null]));

  const rows = asList(booths).filter((booth) => booth.status).map((booth) => {
    const camera = booth.status.camera;
    const popup = popups[booth.type] || null;
    return el("tr", {},
      el("td", { class: "booth" }, booth.boothId, booth.online ? null : el("div", { class: "hint" }, "hors ligne")),
      el("td", {}, cameraCell(camera)),
      el("td", {}, popup
        ? el("div", {}, badge(popup.title, "bad"), el("div", { class: "hint" }, popup.message), popup.clip ? el("div", { class: "hint" }, `Vidéo : ${popup.clip.caption}`) : null)
        : el("span", { class: "hint" }, booth.type ? "Aucun popup (pas un booth)" : "Aucun popup (type non défini)")),
    );
  });

  return el("article", { class: "config-card" },
    el("h2", {}, "Appareil photo"),
    el("p", { class: "hint" },
      "L'appareil que LumaBooth utilise (le dernier qu'il a connecté) et s'il est vu par Windows. S'il reste introuvable environ 1 min alors que LumaBooth tourne, le booth affiche un popup rouge « Photobooth à l'arrêt » : sur les Cinebooth, ouvrir le booth et allumer l'appareil ; sur les Signature, appeler le technicien."),
    rows.length === 0 ? el("p", { class: "hint" }, "Aucun booth.") : el("div", { class: "table-wrap" },
      el("table", {},
        el("thead", {}, el("tr", {}, el("th", {}, "Booth"), el("th", {}, "Appareil"), el("th", {}, "Popup si non détecté"))),
        el("tbody", {}, ...rows),
      ),
    ),
  );
}

async function loadConfig() {
  try {
    const [data, boothsData] = await Promise.all([api("/api/printer-alerts"), api("/api/booths")]);
    dnpCodes = data.dnpCodes || dnpCodes;
    brightnessRange = boothsData.brightnessRange || brightnessRange;
    $("config").replaceChildren(smartFlashCard(boothsData.booths), cameraCard(boothsData.booths, data.types), renameCard(boothsData.booths), mediaEndsCard(data.mediaEnds), codesCard(data.codesSeen, data.types), ...asList(data.types).map(typeCard));
    configLoaded = true;
  } catch (error) {
    showError(error.message);
  }
}

// Historique tab: when each booth was on (api/history.js, lib/history.js).
const PERIODS = { hours: "5 h", day: "24 h", week: "7 jours", month: "30 jours" };
const PERIOD_DAYS = { hours: 1, day: 1, week: 7, month: 30 };
const STATES = { on: "Allumé", alone: "Allumé, sans internet", off: "Éteint", unknown: "Pas encore suivi" };
let historyPeriod = "hours";
const byBoothName = new Intl.Collator("fr", { numeric: true, sensitivity: "base" }).compare;
let historyData = null;
const historyOpen = new Set();

const midnight = (time, days = 0) => {
  const date = new Date(time);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days).getTime();
};
const formatHour = (time) => new Date(time).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
const formatDay = (time) => new Date(time).toLocaleDateString("fr-FR", { weekday: "short", day: "numeric", month: "short" });
const minutes = (ms) => (ms < 60000 ? "< 1 min" : formatDuration(Math.floor(ms / 60000) * 60));

// A booth's segments ([start, end, kind], seconds, only while on) as
// intervals covering `from` to `to` without a hole: { from, to, state }, ms.
// `start`: when the recording began, nothing is known before.
function historyIntervals(segments, from, to, start) {
  const out = [];
  let at = from;
  const push = (end, state) => {
    if (end <= at) return;
    const last = out.at(-1);
    if (last && last.state === state) last.to = end;
    else out.push({ from: at, to: end, state });
    at = end;
  };
  const silent = (end) => { push(Math.min(end, start), "unknown"); push(end, "off"); };

  for (const [begin, finish, kind] of asList(segments)) {
    if (finish * 1000 <= from || begin * 1000 >= to) continue;
    silent(Math.max(begin * 1000, from));
    push(Math.min(finish * 1000, to), kind ? "alone" : "on");
  }
  silent(to);
  return out;
}

const isOn = (interval) => interval.state === "on" || interval.state === "alone";
const onTime = (intervals) => intervals.filter(isOn).reduce((sum, i) => sum + i.to - i.from, 0);

// Labelled marks under which the strips are read: hours, or days.
function historyTicks(from, to, period) {
  const ticks = [];
  if (period === "hours") {
    for (let t = midnight(from); t < to; t += 3600000) {
      if (t > from) ticks.push({ at: t, label: `${new Date(t).getHours()} h` });
    }
    return ticks;
  }
  if (period === "day") {
    for (let t = midnight(from); t < to; t += 3600000) {
      if (t > from && new Date(t).getHours() % 6 === 0) ticks.push({ at: t, label: `${new Date(t).getHours()} h` });
    }
    return ticks;
  }
  const step = period === "month" ? 7 : 1;
  for (let t = midnight(from); t < to; t = midnight(t, step)) {
    const label = period === "month"
      ? new Date(t).toLocaleDateString("fr-FR", { day: "numeric", month: "short" })
      : new Date(t).toLocaleDateString("fr-FR", { weekday: "short" }).replace(".", "");
    ticks.push({ at: t, label });
  }
  return ticks;
}

const place = (from, to, start, end) => `left:${(100 * (from - start)) / (end - start)}%;width:${(100 * (to - from)) / (end - start)}%`;

const ERROR_LABELS = { camera: "Appareil photo non détecté", paper: "Plus de papier" };
const errorLabel = (error) => ERROR_LABELS[error] || `${dnpLabel(error)} (${error})`;

// The errors ([start, end, error], seconds) within `from` to `to`, in ms.
function historyErrors(errors, from, to) {
  return asList(errors)
    .map(([begin, finish, error]) => ({ from: Math.max(begin * 1000, from), to: Math.min(finish * 1000, to), label: errorLabel(error) }))
    .filter((e) => e.to > e.from);
}

const errorTime = (errors) => errors.reduce((sum, e) => sum + e.to - e.from, 0);

// Time on, and under it the time in error.
function historyTotal(intervals, errors) {
  const total = onTime(intervals);
  return el("div", { class: "num" }, total ? minutes(total) : "—",
    errors.length ? el("div", { class: "hint" }, `erreur ${minutes(errorTime(errors))}`) : null);
}

// One booth over `start` to `end`. Hovering or tapping anywhere on it says
// what the booth was doing then, not only on the thin marks.
function historyStrip(name, intervals, errors, start, end, ticks) {
  const summary = intervals.filter(isOn).map((i) => `${formatDay(i.from)} ${formatHour(i.from)} – ${formatHour(i.to)}`).join(", ");
  const strip = el("div", { class: "strip", role: "img", ariaLabel: `${name} allumé : ${summary || "jamais sur la période"}${errors.length ? ` ; en erreur ${minutes(errorTime(errors))}` : ""}` },
    ...intervals.map((i) => el("div", { class: `strip-${i.state}`, style: place(i.from, i.to, start, end) })),
    ...errors.map((e) => el("div", { class: "strip-error", style: place(e.from, e.to, start, end) })),
    ...ticks.map((t) => el("div", { class: "strip-tick", style: `left:${(100 * (t.at - start)) / (end - start)}%` })));

  const show = (event) => {
    const box = strip.getBoundingClientRect();
    const at = start + ((event.clientX - box.left) / box.width) * (end - start);
    // A short error is only a few pixels wide: the nearest one within reach.
    const reach = (6 / box.width) * (end - start);
    const error = errors.find((e) => at >= e.from && at < e.to) || errors.find((e) => at >= e.from - reach && at < e.to + reach);
    const interval = error || intervals.find((i) => at >= i.from && at < i.to);
    if (!interval) return hideTip();
    const sameDay = midnight(interval.from) === midnight(interval.to);
    showTip(event, error ? `Erreur : ${error.label}` : STATES[interval.state], [
      name,
      `${formatDay(interval.from)} ${formatHour(interval.from)} → ${sameDay ? "" : `${formatDay(interval.to)} `}${formatHour(interval.to)}`,
      minutes(interval.to - interval.from),
    ]);
  };
  strip.addEventListener("pointermove", show);
  strip.addEventListener("pointerdown", show);
  strip.addEventListener("pointerleave", hideTip);
  return strip;
}

function showTip(event, title, lines) {
  $("tip").classList.remove("tapped");
  tipFromTap = false;
  placeTip(event, el("strong", {}, title), ...lines.map((line) => el("div", {}, line)));
}

function hideTip() { $("tip").hidden = true; }

// A phone has no hover: in the booths table, a tap on a badge or a line shows
// its details, until the next tap or scroll. The PC health and printer badges
// open a card built for them; anything else, what its tooltip says.
const detailCards = new WeakMap();
function withCard(node, build) {
  node.dataset.card = "1";
  detailCards.set(node, build);
  return node;
}

const cardSection = (title, ...children) => el("section", { class: "card-section" }, el("h4", {}, title), ...children);
const cardRows = (rows) => el("dl", { class: "card-rows" },
  ...rows.filter(Boolean).flatMap(([label, value]) => [el("dt", {}, label), el("dd", {}, value)]));
const cardTile = (value, label, kind = "", note = null) => el("div", { class: `card-tile ${kind}` },
  el("b", {}, value), el("span", {}, label), note ? el("small", {}, note) : null);
// A bar from 0 to 100 %, colored by its state.
const cardMeter = (percent, text, kind = "ok") => el("div", { class: "card-meter-value" },
  el("div", { class: `card-meter ${kind}` }, el("span", { style: `width:${Math.max(2, Math.min(100, percent))}%` })),
  el("span", {}, text));
const shortDate = (iso) => (iso ? `${formatDay(Date.parse(iso))} ${formatHour(Date.parse(iso))}` : "");

// The printer's sensors and its own verdict (agent >= 1.70.0 / 1.72.0).
function sensorsSection(sensors) {
  if (!sensors) return null;
  const verdict = verdictText(sensors.verdict?.raw);
  const others = Object.entries(parseSensorText(sensors.raw)).filter(([key]) => !["HDT", "MDT", "HMD"].includes(key));
  const tiles = [[sensors.head, "Tête"], [sensors.media, "Papier"], [sensors.humidity || null, "Humidité"]]
    .filter(([value]) => Number.isFinite(value)).map(([value, label]) => cardTile(value, label));
  return cardSection("Capteurs de l'imprimante",
    verdict ? el("div", { class: "card-line" }, "Son avis : ", badge(verdict, verdict === "tout va bien" ? "ok" : "warn")) : null,
    tiles.length ? el("div", { class: "card-tiles three" }, ...tiles) : null,
    others.length ? el("details", { class: "card-more" }, el("summary", {}, `Les ${others.length} autres capteurs`),
      cardRows(others.map(([key, value]) => [sensorName(key), `${value}`]))) : null,
    el("p", { class: "card-note" }, `Mesures brutes, ni °C ni % ni volts : leur évolution est dans l'onglet Historique.${sensors.at ? ` Mesuré ${shortDate(sensors.at)}.` : ""}`));
}

function problemList(bad, warn) {
  if (!bad.length && !warn.length) return null;
  const line = (kind) => (text) => el("li", { class: kind }, text[0].toUpperCase() + text.slice(1));
  return el("ul", { class: "card-problems" }, ...[...new Set(bad)].map(line("bad")), ...[...new Set(warn)].map(line("warn")));
}

function healthCard(h, bad, warn, sensors, recent) {
  const limits = healthLimits;
  const head = el("div", { class: "card-head" }, "Santé du PC",
    bad.length || warn.length ? badge(`${new Set([...bad, ...warn]).size} point${new Set([...bad, ...warn]).size > 1 ? "s" : ""} à voir`, bad.length ? "bad" : "warn") : badge("OK", "ok"));
  const processor = String(h.processor || "").replace(/\((R|TM)\)/g, "").replace(/^\d+(st|nd|rd|th) Gen /, "").replace(/ CPU.*$| @.*$/, "").replace(/\s+/g, " ").trim();
  const diskUsed = h.diskGB ? 100 * (1 - h.diskFreeGB / h.diskGB) : null;
  const diskKind = h.diskFreeGB < limits.diskFreeBad ? "bad" : h.diskFreeGB < limits.diskFreeWarn ? "warn" : "ok";
  const counter = (label, e, kind) => !e ? cardTile("?", label, "", "non lu")
    : cardTile(e.count, label, e.count && recent(e) ? kind : "", e.last && e.count ? `dernier ${shortDate(e.last)}` : null);

  return el("div", { class: "card" }, head, problemList(bad, warn),
    cardSection("Ordinateur", cardRows([
      processor && ["Processeur", `${processor}${h.processorCores ? ` · ${h.processorCores} cœurs` : ""}`],
      Number.isFinite(h.processorLoad) && ["Occupé", cardMeter(h.processorLoad, `${h.processorLoad} %`)],
      h.memoryGB && ["Mémoire", cardMeter(h.memoryUsed, `${h.memoryUsed} % de ${Math.round(h.memoryGB)} Go`, h.memoryUsed >= limits.memoryFull ? "warn" : "ok")],
      diskUsed !== null && ["Disque", cardMeter(diskUsed, `${h.diskFreeGB} Go libres sur ${h.diskGB}`, diskKind)],
      ...asList(h.disks).map((d) => ["", [d.name, d.health === "Healthy" ? "bon état" : d.health, Number.isFinite(d.wear) ? `usé à ${d.wear} %` : null, d.temperature ? `${d.temperature} °C` : null].filter(Boolean).join(" · ")]),
      h.bestPerformance != null && ["Windows", h.bestPerformance ? "✓ Meilleures performances" : "✗ Pas en « Meilleures performances »"],
      h.bootedAt && ["Démarré", shortDate(h.bootedAt)],
    ])),
    cardSection("Sur 30 jours", el("div", { class: "card-tiles four" },
      counter("Écrans bleus", h.blueScreens, "bad"),
      counter("Coupures ou blocages", h.powerLosses, ""),
      counter("Erreurs du disque", h.diskErrors, "bad"),
      counter("Plantages LumaBooth", h.appCrashes, "warn"))),
    ...sensors.map(sensorsSection),
    h.checkedAt ? el("p", { class: "card-note" }, `Relevé ${shortDate(h.checkedAt)}`) : null);
}

function printerCard(p, problems, kind, extra = {}) {
  const d = p.dnp || {};
  const queue = Number(p.queueJobs) || 0;
  const jobs = asList(extra.jobs);
  return el("div", { class: "card" },
    el("div", { class: "card-head" }, p.name || "Imprimante",
      badge(extra.done ? "Terminé" : kind === "ok" ? "OK" : kind === "muted" ? "—" : kind === "bad" ? "KO" : "À voir", kind)),
    extra.done ? el("p", { class: "card-note" }, "Impressions incluses utilisées") : null,
    extra.since ? el("p", { class: "card-note" }, `Dans cet état ${extra.since}`) : null,
    problemList(problems.filter(([, s]) => s === "bad").map(([l]) => l), problems.filter(([, s]) => s === "warn").map(([l]) => l)),
    cardSection("Imprimante", cardRows([
      ["Branchée", p.connected === false ? "✗ Non" : `✓ ${p.connection === "usb" ? "USB" : p.connection || "Oui"}`],
      Number.isInteger(d.statusCode) && ["État", `${dnpLabel(d.statusCode)} (${d.statusCode})`],
      Number.isFinite(d.mediaRemaining) && ["Tirages restants", String(d.mediaRemaining)],
      d.media && ["Papier", d.media],
      ["File d'attente", queue ? `${queue} impression${queue > 1 ? "s" : ""}${p.oldestJobSeconds ? `, la plus vieille depuis ${formatDuration(p.oldestJobSeconds)}` : ""}` : "vide"],
      p.driver && ["Pilote", p.driver],
      d.firmware && ["Firmware", d.firmware],
      p.default && ["Windows", "★ Imprimante par défaut"],
    ])),
    jobs.length ? cardSection("En file", el("ul", { class: "card-jobs" }, ...jobs)) : null,
    sensorsSection(d.sensors));
}

// Any other tooltip: its first line as the title, "Label : value" lines aligned.
function titleCard(title) {
  const lines = String(title).split("\n").map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return null;
  const [first, ...rest] = lines;
  const pairs = rest.map((line) => line.match(/^([^:]{1,40}) : (.+)$/));
  return el("div", { class: "card" }, el("div", { class: "card-head" }, first),
    ...rest.map((line, i) => pairs[i] ? cardRows([[pairs[i][1], pairs[i][2]]]) : el("div", { class: "card-line" }, line)));
}

function placeTip(event, ...children) {
  const tip = $("tip");
  tip.replaceChildren(...children);
  tip.hidden = false;
  const width = tip.offsetWidth;
  const height = tip.offsetHeight;
  tip.style.left = `${Math.max(8, Math.min(event.clientX + 12, innerWidth - width - 8))}px`;
  const below = event.clientY + 16;
  tip.style.top = `${below + height <= innerHeight ? below : Math.max(8, event.clientY - height - 12)}px`;
}

let tipFromTap = false;
$("show-offline").addEventListener("click", () => {
  $("fleet").classList.toggle("with-offline");
  refresh();
});

$("booths").addEventListener("click", (event) => {
  if (event.target.closest?.("button, a, summary, input, select, label")) return;
  const target = event.target.closest?.("[data-card], [title]:not(tr)");
  if (!target) return;
  const card = detailCards.has(target) ? detailCards.get(target)() : titleCard(target.title);
  if (!card) return;
  // Inside the card, a tooltip would only repeat what it says.
  for (const node of card.querySelectorAll?.("[title]") || []) node.removeAttribute("title");
  // In the middle of the screen, with a cross to close it.
  const tip = $("tip");
  const close = el("button", { type: "button", class: "card-close", ariaLabel: "Fermer", onclick: () => { tipFromTap = false; tip.classList.remove("tapped"); document.body.classList.remove("card-open"); hideTip(); } }, "×");
  tip.replaceChildren(close, card);
  tip.classList.add("tapped");
  tip.style.left = "";
  tip.style.top = "";
  tip.hidden = false;
  tip.scrollTop = 0;
  document.body.classList.add("card-open");
  tipFromTap = true;
  event.stopPropagation();
});
// Closed by its cross or a tap outside it, never by scrolling; the page
// behind does not scroll while it is open.
const closeTappedTip = (event) => {
  if (!tipFromTap || $("tip").contains?.(event?.target)) return;
  tipFromTap = false;
  $("tip").classList.remove("tapped");
  document.body.classList.remove("card-open");
  hideTip();
};
// A tap beside an open card only closes it: the button, link or badge under
// the finger does nothing (caught before it reaches them).
document.addEventListener("click", (event) => {
  if (!tipFromTap || $("tip").contains?.(event.target)) return;
  event.preventDefault();
  event.stopPropagation();
  closeTappedTip(event);
}, true);

function historyAxis(start, end, ticks) {
  return el("div", { class: "history-row history-axis" },
    el("div", {}),
    el("div", { class: "axis" }, // Too close to the right edge, a label would run over the totals.
      ...ticks.filter((t) => (t.at - start) / (end - start) < 0.94).map((t) => el("span", { style: `left:${(100 * (t.at - start)) / (end - start)}%` }, t.label))),
    el("div", { class: "num hint" }, "Allumé"));
}

// One booth day by day, newest first: the figures behind its strip.
function historyDays(booth, segments, allErrors, now, start) {
  const hours = [6, 12, 18];
  const days = [];
  for (let n = 0; n < Math.max(2, PERIOD_DAYS[historyPeriod]); n++) {
    const from = midnight(now, -n);
    const to = midnight(now, 1 - n);
    if (to <= start && !asList(segments).some(([begin]) => begin * 1000 < to)) break;
    const intervals = historyIntervals(segments, from, Math.min(to, now), start);
    const on = intervals.filter(isOn);
    const errors = historyErrors(allErrors, from, Math.min(to, now));
    const ticks = hours.map((h) => ({ at: new Date(from).setHours(h), label: `${h} h` }));
    if (n === 0) days.push(historyAxis(from, to, ticks));
    days.push(el("div", { class: "history-row" },
      el("div", {}, formatDay(from),
        el("div", { class: "hint" }, on.length ? `${formatHour(on[0].from)} – ${on.at(-1).to >= now - 1000 ? "en cours" : formatHour(on.at(-1).to)}` : "éteint")),
      historyStrip(booth.boothId, intervals, errors, from, to, ticks),
      historyTotal(intervals, errors)));
    if (errors.length) {
      const shown = errors.slice(0, 6).map((e) => el("li", {}, `${formatHour(e.from)} – ${formatHour(e.to)} · ${e.label}`));
      const more = errors.length - shown.length;
      days.push(el("ul", { class: "history-errors" }, ...shown, more ? el("li", {}, `et ${more} autre${more > 1 ? "s" : ""}`) : null));
    }
  }
  return el("div", { class: "history-days" }, ...days);
}

// The printer's sensors over time (api/sensors.js, lib/sensor-history.js): raw
// counts, neither degrees nor percent, to compare from one time to the next on
// the same printer. The Citizen CZ-01 measures no humidity (always 0).
const SENSOR_ROWS = [["HDT", "Tête"], ["MDT", "Papier"], ["HMD", "Humidité"]];
// Every figure of INFO SENSOR, named as in Gutenprint (backend_dnpds40.c,
// dnpds40_get_sensors); it converts none of them. RMC / RMR: centre and right
// going by their letters (Gutenprint has them the other way round).
const SENSOR_NAMES = {
  HDT: "Température de la tête", MDT: "Température du papier", HMD: "Humidité",
  HDV: "Tension de la tête", DC5: "Tension de l'USB",
  PMK: "Repère du papier", PSZ: "Taille du papier", PNT: "Encoche du papier",
  PJM: "Capteur de bourrage", PED: "Fin de papier", PET: "Papier vide",
  RP1: "Fin du rouleau 1", RP2: "Fin du rouleau 2",
  RML: "Repère du ruban, gauche", RMC: "Repère du ruban, centre", RMR: "Repère du ruban, droite",
  CSR: "Couleur du ruban, rouge", CSG: "Couleur du ruban, vert", CSB: "Couleur du ruban, bleu",
};
const sensorName = (key) => SENSOR_NAMES[key] || key;
const parseSensorText = (raw) => Object.fromEntries([...String(raw || "").matchAll(/([A-Z][A-Z0-9]{2})[-:= ]+(\d+)/g)].map(([, key, value]) => [key, Number(value)]));
// Further apart, the booth was off or printing in between: the line breaks.
const SENSOR_GAP_MS = 2 * 3600000;
// Read longer before an error, a reading says nothing about it.
const SENSOR_BEFORE_MS = 6 * 3600000;
// The errors the sensors may explain: jams and printer faults, not the end of
// the paper, an open cover or the scrap box.
const sensorError = (error) => Number.isInteger(error) && error >= 1300;

// [{ at (ms), verdict, values: { HDT: 146, ... } }], oldest first.
function sensorSamples(record) {
  const keys = asList(record?.keys);
  return asList(record?.samples).map(([at, verdict, ...values]) => ({
    at: at * 1000,
    verdict,
    values: Object.fromEntries(keys.map((key, i) => [key, values[i] ?? null])),
  }));
}

const sensorValue = (sample, key) => {
  const value = sample?.values[key];
  return Number.isFinite(value) && !(key === "HMD" && value === 0) ? value : null;
};

function verdictText(raw) {
  if (!raw) return null;
  const said = [raw[4] !== "0" && "tête chaude", raw[3] !== "0" && "papier trop froid", raw[2] !== "0" && "air trop humide"].filter(Boolean);
  return said.length ? said.join(", ") : "tout va bien";
}

const sensorLine = (sample) => SENSOR_ROWS.map(([key, label]) => [label, sensorValue(sample, key)])
  .filter(([, value]) => value !== null).map(([label, value]) => `${label} ${value}`).join(" · ");

function sensorUsual(samples, key) {
  const values = samples.map((s) => sensorValue(s, key)).filter((v) => v !== null);
  return values.length ? Math.round(median(values)) : null;
}

const SVG = "http://www.w3.org/2000/svg";
function svgNode(tag, attributes) {
  const node = document.createElementNS(SVG, tag);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  return node;
}

// One sensor over `start` to `end`, with the errors as red marks.
function sensorChart(boothId, samples, key, label, errors, start, end) {
  const points = samples.filter((s) => s.at >= start && s.at <= end && sensorValue(s, key) !== null);
  const values = points.map((s) => sensorValue(s, key));
  const low = Math.min(...values);
  const high = Math.max(...values);
  const pad = Math.max(2, (high - low) * 0.15);
  const x = (at) => (1000 * (at - start)) / (end - start);
  const y = (value) => 36 - (32 * (value - low + pad)) / (high - low + 2 * pad);

  const svg = svgNode("svg", { viewBox: "0 0 1000 40", preserveAspectRatio: "none", "aria-hidden": "true" });
  let run = [];
  const flush = () => {
    if (!run.length) return;
    const coords = run.length === 1 ? [[x(run[0].at) - 3, y(sensorValue(run[0], key))], [x(run[0].at) + 3, y(sensorValue(run[0], key))]]
      : run.map((s) => [x(s.at), y(sensorValue(s, key))]);
    svg.append(svgNode("polyline", { points: coords.map((c) => c.map((n) => n.toFixed(1)).join(",")).join(" "), class: "sensor-line" }));
    run = [];
  };
  for (const point of points) {
    if (run.length && point.at - run.at(-1).at > SENSOR_GAP_MS) flush();
    run.push(point);
  }
  flush();

  const chart = el("div", { class: "sensor-chart", role: "img", ariaLabel: `${label} de l'imprimante de ${boothId} : de ${low} à ${high}` },
    svg, ...errors.map((e) => el("div", { class: "sensor-error", style: `left:${(100 * (e.from - start)) / (end - start)}%` })));

  const show = (event) => {
    const box = chart.getBoundingClientRect();
    const at = start + ((event.clientX - box.left) / box.width) * (end - start);
    const reach = (8 / box.width) * (end - start);
    const error = errors.find((e) => Math.abs(e.from - at) <= reach);
    // On an error: the last reading before it, as in the Stats tab.
    const near = points.reduce((best, s) => (!best || Math.abs(s.at - at) < Math.abs(best.at - at) ? s : best), null);
    const before = error && [...points].reverse().find((s) => s.at <= error.from + 60000);
    const sample = error ? (before && error.from - before.at <= SENSOR_BEFORE_MS ? before : null)
      : near && Math.abs(near.at - at) <= Math.max(reach, 45 * 60000) ? near : null;
    if (!sample && !error) return hideTip();
    showTip(event, error ? `Erreur : ${error.label}` : "Capteurs de l'imprimante", [
      ...(error ? [`${formatDay(error.from)} ${formatHour(error.from)}`] : []),
      ...(sample ? [`Mesuré ${formatDay(sample.at)} ${formatHour(sample.at)}${error ? `, ${minutes(error.from - sample.at)} avant` : ""}`, sensorLine(sample)] : ["Aucune mesure juste avant"]),
      ...(sample?.verdict ? [`Avis de l'imprimante : ${verdictText(sample.verdict)}`] : []),
    ]);
  };
  chart.addEventListener("pointermove", show);
  chart.addEventListener("pointerdown", show);
  chart.addEventListener("pointerleave", hideTip);
  return chart;
}

// Under a booth opened in the Historique tab: its sensors over the period.
function historySensors(booth, record, allErrors, from, to) {
  const samples = sensorSamples(record);
  const shown = samples.filter((s) => s.at >= from && s.at <= to);
  const title = el("div", { class: "sensor-title" }, "Capteurs de l'imprimante",
    el("span", { class: "hint" }, " · mesures brutes (ni °C ni %), à comparer d'une fois sur l'autre ; en rouge, les bourrages et pannes. Les autres capteurs n'apparaissent que s'ils ont bougé."));
  if (!shown.length) {
    return el("div", { class: "sensors" }, title, el("p", { class: "hint" }, samples.length ? "Aucune mesure sur la période." : "Aucune mesure gardée pour l'instant (suivi depuis le 18 décembre 2026)."));
  }
  const errors = historyErrors(asList(allErrors).filter(([, , error]) => sensorError(error)), from, to);
  const moved = asList(record?.keys).filter((key) => !SENSOR_ROWS.some(([main]) => main === key))
    .filter((key) => new Set(shown.map((s) => sensorValue(s, key)).filter((v) => v !== null)).size > 1)
    .map((key) => [key, sensorName(key)]);
  const rows = [...SENSOR_ROWS, ...moved].filter(([key]) => shown.some((s) => sensorValue(s, key) !== null)).map(([key, label]) => {
    const last = [...shown].reverse().find((s) => sensorValue(s, key) !== null);
    const values = shown.map((s) => sensorValue(s, key)).filter((v) => v !== null);
    return el("div", { class: "history-row" },
      el("div", {}, label),
      sensorChart(booth.boothId, shown, key, label, errors, from, to),
      el("div", { class: "num" }, sensorValue(last, key), el("div", { class: "hint" }, `${Math.min(...values)} à ${Math.max(...values)}`)));
  });
  return el("div", { class: "sensors" }, title, ...rows);
}

// Stats tab: how the printer was just before each jam or fault.
function renderSensorErrors() {
  if (!historyData) return;
  const { now, histories, booths, sensors } = historyData;
  const oldest = now - RESOLUTION_DAYS * 86400000;
  const rows = booths
    .filter((booth) => booth.type !== "Station mère")
    .flatMap((booth) => {
      const samples = sensorSamples(sensors?.[booth.boothId]);
      const usual = Object.fromEntries(SENSOR_ROWS.map(([key]) => [key, sensorUsual(samples, key)]));
      return asList(histories[booth.boothId]?.errors)
        .filter(([begin, , error]) => sensorError(error) && begin * 1000 >= oldest)
        .map(([begin, , error]) => {
          const before = [...samples].reverse().find((s) => s.at <= begin * 1000 + 60000);
          const sample = before && begin * 1000 - before.at <= SENSOR_BEFORE_MS ? before : null;
          return { boothId: booth.boothId, at: begin * 1000, error, sample, usual };
        });
    })
    .sort((a, b) => b.at - a.at);

  const cell = (row, key) => {
    const value = sensorValue(row.sample, key);
    if (value === null) return el("td", { class: "num" }, "—");
    const usual = row.usual[key];
    return el("td", { class: "num" }, value, usual !== null ? el("div", { class: "hint" }, `d'habitude ${usual}`) : null);
  };

  $("sensor-errors").replaceChildren(el("article", { class: "config-card" },
    el("h2", {}, "Capteurs de l'imprimante juste avant un souci"),
    el("p", { class: "hint" }, `Bourrages et pannes d'imprimante sur ${RESOLUTION_DAYS} jours, avec la dernière mesure prise avant (l'imprimante ne se mesure qu'au repos). Mesures brutes, ni °C ni % : « d'habitude » est la valeur du milieu de cette borne sur ${RESOLUTION_DAYS} jours. Mesures gardées depuis le 18 décembre 2026.`),
    rows.length === 0 ? el("p", { class: "hint" }, "Aucun bourrage ni panne d'imprimante sur la période.") : el("div", { class: "table-wrap" }, el("table", {},
      el("thead", {}, el("tr", {}, ...["Quand", "Photobooth", "Souci"].map((h) => el("th", {}, h)), ...[...SENSOR_ROWS.map(([, label]) => label), "Mesuré"].map((h) => el("th", { class: "num" }, h)), el("th", {}, "Avis de l'imprimante"))),
      el("tbody", {}, ...rows.slice(0, 30).map((row) => el("tr", {},
        el("td", { class: "nowrap" }, `${formatDay(row.at)} ${formatHour(row.at)}`),
        el("td", { class: "booth" }, row.boothId),
        el("td", {}, errorLabel(row.error)),
        ...SENSOR_ROWS.map(([key]) => cell(row, key)),
        el("td", { class: "num nowrap" }, row.sample ? `${minutes(row.at - row.sample.at)} avant` : "aucune mesure"),
        el("td", {}, verdictText(row.sample?.verdict) || "—"))))))));
}

function renderHistory() {
  if (!historyData) return;
  hideTip();
  const { now, since, histories, booths } = historyData;
  const start = since ? Date.parse(since) : now;
  const from = historyPeriod === "hours" ? now - 5 * 3600000
    : historyPeriod === "day" ? now - 86400000 : midnight(now, 1 - PERIOD_DAYS[historyPeriod]);
  const ticks = historyTicks(from, now, historyPeriod);

  // By name, numbers in order ("CINEBOOTH-2" before "CINEBOOTH-13").
  const rows = [...booths].sort((a, b) => byBoothName(a.boothId, b.boothId)).map((booth) => {
    // A booth online right now is on up to this minute.
    const record = histories[booth.boothId] || {};
    const segments = asList(record.segments).map((s) => [...s]);
    const allErrors = asList(record.errors).map((e) => [...e]);
    if (booth.online && segments.length) {
      segments.at(-1)[1] = Math.floor(now / 1000);
      if (allErrors.length && record.error != null) allErrors.at(-1)[1] = Math.floor(now / 1000);
    }
    const errors = historyErrors(allErrors, from, now);
    const intervals = historyIntervals(segments, from, now, start);
    const open = historyOpen.has(booth.boothId);
    const toggle = el("button", {
      type: "button",
      class: "history-name",
      ariaExpanded: String(open),
      title: "Voir jour par jour",
      onclick: () => {
        if (open) historyOpen.delete(booth.boothId); else historyOpen.add(booth.boothId);
        renderHistory();
      },
    }, `${open ? "▾" : "▸"} ${booth.boothId}`);
    return el("div", { class: "history-booth" },
      el("div", { class: "history-row" },
        toggle,
        historyStrip(booth.boothId, intervals, errors, from, now, ticks),
        historyTotal(intervals, errors)),
      open ? el("div", {}, historySensors(booth, historyData.sensors?.[booth.boothId], allErrors, from, now), historyDays(booth, segments, allErrors, now, start)) : null);
  });

  $("history").replaceChildren(
    el("div", { class: "history-head" },
      el("div", { class: "periods" }, ...Object.entries(PERIODS).map(([id, label]) => el("button", {
        type: "button",
        class: id === historyPeriod ? "active" : "",
        onclick: () => { historyPeriod = id; renderHistory(); },
      }, label))),
      el("div", { class: "legend" }, ...["on", "error", "alone", "off"].map((state) =>
        el("span", {}, el("span", { class: `swatch strip-${state}` }), state === "error" ? "En erreur" : STATES[state])))),
    el("div", { class: "history-card" }, historyAxis(from, now, ticks), ...rows),
    el("p", { class: "hint" }, `Suivi depuis le ${formatDate(since)}. Touche un photobooth pour le voir jour par jour.`));
}

// Stats tab: how long problems take to be solved.
const RESOLUTION_DAYS = 30;
// Errors this close are one problem: the paper runs out, the printer is
// opened, the paper goes in the wrong way round, then it prints.
const SAME_PROBLEM_SECONDS = 300;

// A booth's problems: { from, to, error, state } (seconds), named after their
// first error. state: "solved", "open" (going on now) or "off" (the booth was
// switched off with it: nobody knows how long it would have taken).
function historyProblems(record, online) {
  const problems = [];
  for (const [from, to, error] of asList(record.errors)) {
    const last = problems.at(-1);
    if (last && from - last.to <= SAME_PROBLEM_SECONDS) last.to = to;
    else problems.push({ from, to, error });
  }
  const segments = asList(record.segments);
  const isLast = (index) => index === segments.length - 1;
  for (const [i, problem] of problems.entries()) {
    const current = i === problems.length - 1 && record.error != null;
    const at = segments.findIndex(([from, to], n) => from <= problem.to && problem.to <= to && segments[n + 1]?.[0] !== to);
    const switchedOff = at >= 0 && segments[at][1] - problem.to <= 120 && !(isLast(at) && online);
    problem.state = current && online ? "open" : current || switchedOff ? "off" : "solved";
  }
  return problems;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length / 2;
  return sorted.length % 2 ? sorted[Math.floor(middle)] : (sorted[middle - 1] + sorted[middle]) / 2;
}

const PROBLEM_STATES = { solved: ["Réglé", "ok"], open: ["En cours", "bad"], off: ["Éteint sans régler", "warn"] };

function renderResolution() {
  if (!historyData) return;
  const { now, since, histories, booths } = historyData;
  const oldest = now / 1000 - RESOLUTION_DAYS * 86400;
  const problems = booths
    .filter((booth) => booth.type !== "Station mère")
    .flatMap((booth) => historyProblems(histories[booth.boothId] || {}, booth.online).map((p) => ({ ...p, boothId: booth.boothId })))
    .filter((p) => p.from >= oldest)
    .sort((a, b) => b.from - a.from);

  const time = (seconds) => minutes(seconds * 1000);
  const groups = Object.entries(Object.groupBy(problems, (p) => errorLabel(p.error))).sort((a, b) => b[1].length - a[1].length);
  const row = (name, list, props = {}) => {
    const solved = list.filter((p) => p.state === "solved").map((p) => p.to - p.from);
    const off = list.filter((p) => p.state === "off").length;
    return el("tr", props,
      el("td", {}, name),
      el("td", { class: "num" }, list.length),
      el("td", { class: "num" }, solved.length ? time(median(solved)) : "—"),
      el("td", { class: "num" }, solved.length ? time(Math.max(...solved)) : "—"),
      el("td", { class: "num" }, off || "—"));
  };

  $("resolution").replaceChildren(el("article", { class: "config-card" },
    el("h2", {}, "Temps pour régler un souci"),
    el("p", { class: "hint" }, `Sur ${RESOLUTION_DAYS} jours, bornes en service (LumaBooth ouvert). Le temps habituel est celui du milieu : la moitié des soucis sont réglés plus vite. Suivi depuis le ${formatDate(since)}.`),
    problems.length === 0 ? el("p", { class: "hint" }, "Aucun souci pour l'instant.") : el("div", { class: "table-wrap" }, el("table", {},
      el("thead", {}, el("tr", {}, el("th", {}, "Souci"), ...["Fois", "Temps habituel", "Le plus long", "Éteint sans régler"].map((h) => el("th", { class: "num" }, h)))),
      el("tbody", {}, ...groups.map(([name, list]) => row(name, list)), row("Total", problems, { class: "total" })))),
    problems.length === 0 ? null : el("h2", {}, "Derniers soucis"),
    problems.length === 0 ? null : el("div", { class: "table-wrap" }, el("table", {},
      el("thead", {}, el("tr", {}, ...["Quand", "Photobooth", "Souci", "Durée", ""].map((h) => el("th", {}, h)))),
      el("tbody", {}, ...problems.slice(0, 15).map((p) => el("tr", {},
        el("td", { class: "nowrap" }, `${formatDay(p.from * 1000)} ${formatHour(p.from * 1000)}`),
        el("td", { class: "booth" }, p.boothId),
        el("td", {}, errorLabel(p.error)),
        el("td", { class: "nowrap" }, time((p.state === "open" ? now / 1000 : p.to) - p.from)),
        el("td", {}, badge(...PROBLEM_STATES[p.state])))))))));
}

// Sensor readings change every 30 minutes: read again after 10.
let sensorData = null;
let sensorReadAt = 0;

async function loadHistory() {
  try {
    const fresh = Date.now() - sensorReadAt < 600000;
    const [data, boothsData, sensors] = await Promise.all([api("/api/history"), api("/api/booths"),
      fresh ? null : api("/api/sensors").catch(() => null)]);
    if (sensors) { sensorData = sensors.booths || {}; sensorReadAt = Date.now(); }
    dnpCodes = boothsData.dnpCodes || dnpCodes;
    historyData = { now: Date.parse(data.serverTime), since: data.since, histories: data.booths || {}, booths: asList(boothsData.booths), sensors: sensorData || {} };
    renderHistory();
    renderResolution();
    renderSensorErrors();
  } catch (error) {
    showError(error.message);
  }
}

$("logout").addEventListener("click", () => {
  configLoaded = false;
  $("config").replaceChildren();
  token = "";
  writeToken("");
  showError("");
  showLogin();
});

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && token) refresh();
});

refresh();
