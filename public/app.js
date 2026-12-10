"use strict";

const REFRESH_MS = 30000;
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

function isPrinterInTrouble(p) {
  return printerProblems(p).some(([, severity]) => severity === "bad")
    || (Number(p.oldestJobSeconds) || 0) > STUCK_JOB_SECONDS;
}

function queueView(p, key) {
  const count = Number(p.queueJobs) || 0;
  if (count === 0) return badge("File vide", "muted");

  const oldest = Number(p.oldestJobSeconds) || 0;
  const stuck = oldest > STUCK_JOB_SECONDS;
  const label = `${count} en file` + (stuck ? ` · bloquée ${formatDuration(oldest)}` : "");

  const jobs = asList(p.jobs).map((job) => {
    const flag = String(job.status || "").split(",")[0].trim();
    const pages = job.totalPages ? ` · ${job.pagesPrinted || 0}/${job.totalPages} p.` : "";
    return el("li", {}, `${job.document || "Sans nom"} — ${JOB_STATUS[flag] || flag || "?"}${pages}`);
  });

  if (jobs.length === 0) return badge(label, stuck ? "bad" : "warn");

  const details = el("details", { class: "jobs" },
    el("summary", {}, badge(label, stuck ? "bad" : "warn")),
    el("ul", {}, ...jobs),
  );
  details.dataset.key = key;
  return details;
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

function mediaView(dnp) {
  if (!dnp) return null;

  const left = dnp.mediaRemaining;
  const details = [dnp.media && `Média ${dnp.media}`, ...asList(dnp.errors)].filter(Boolean).join(" · ");

  if (left === null || left === undefined) {
    // The printer is plugged in but did not answer the agent's query.
    if (asList(dnp.errors).length > 0) {
      return el("span", { class: "badge bad", title: details }, "Ne répond pas");
    }
    return el("span", { class: "badge muted", title: details || "Compteur DNP indisponible" }, "Tirages ?");
  }

  const kind = left === 0 ? "bad" : left < LOW_MEDIA ? "warn" : "ok";
  return el("span", { class: `badge ${kind}`, title: details }, `${left} tirage${left > 1 ? "s" : ""}`);
}

function printersCell(boothId, printers) {
  const list = asList(printers).filter((p) => !VIRTUAL_PRINTER.test(p.name || ""));

  if (list.length === 0) return el("span", { class: "hint" }, "Aucune");

  return el("ul", { class: "printers" }, ...list.map((p) => {
    const problems = printerProblems(p);
    const connection = p.connection === "usb" ? "USB" : p.connection === "network" ? "Réseau" : null;

    // Older agents (< 1.4.0) don't report connection/queue details.
    const ready = p.connected === true && !problems.some(([, s]) => s === "bad")
      && !problems.some(([label]) => label === "Impression");

    // Two lines on phones (state + name / connection + queue), one on desktop.
    return el("li", {},
      el("div", { class: "printer-line" },
        ...problems.map(([label, severity]) => badge(label, severity)),
        ready ? badge("Prête", "ok") : null,
        p.default ? el("span", { class: "star", title: "Imprimante par défaut de Windows" }, "★") : null,
        el("span", { class: "printer-name", title: p.name || "" }, p.name || "?"),
      ),
      el("div", { class: "printer-line" },
        connection ? el("span", { class: "hint" }, connection) : null,
        p.connected === false ? null : mediaView(p.dnp),
        p.connected === false ? null : queueView(p, `${boothId}|${p.name}`),
      ),
    );
  }));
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
// "Modulable" (Smart Flash on) or "Fixe" (always 100 %), as written in the
// booth's script when known; a wrong lights script turns it red.
function arduinoCell(boards, lights, smartFlash) {
  if (boards === undefined) return el("span", { class: "hint" }, "?");

  const list = asList(boards);
  if (list.length === 0) return el("span", { class: "hint", title: "Aucune carte Arduino vue par Windows" }, "Aucune");

  const scriptError = lightsError(lights, list);

  // Same layout as the printers: state badge first, then the port.
  const plugged = list.filter((board) => board.present);
  const shown = plugged.length ? plugged : list;

  return el("ul", { class: "printers" }, ...shown.map((board) => {
    const [label, kind] = !board.present ? ["Débranchée", "warn"]
      : board.driverMissing ? ["Pilote manquant", "bad"]
      : scriptError ? ["Erreur de script", "bad"]
      : lightsFixed(lights, smartFlash) ? ["Fixe", "ok"]
      : Number.isInteger(lights?.min) && Number.isInteger(lights?.max) ? [`${lights.min} → ${lights.max}`, "ok"]
      : ["Modulable", "ok"];
    return el("li", { title: `${board.name || "?"} (${board.usbId || "?"})` },
      badge(label, kind),
      el("span", {}, board.com || board.name || "?"),
    );
  }));
}

// Smart Flash on/off (booth.smartFlash, server side): off, the lights script
// always sends FIXED_BRIGHTNESS (lights on a generator). Applied by the booth
// within about 1 min (agent >= 1.28.0).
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
// within about a minute). Off: MIN = MAX = 100; on: the saved MIN / MAX.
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

function lightsNote(lights, boards) {
  if (!lights) return null;
  const error = lightsError(lights, boards);
  const title = `${lights.path}${lights.com ? ` (${lights.com})` : ""}${error ? ` : ${error}` : ""}`;
  return el("div", { class: "hint", title }, error ? "Erreur de script" : "Script OK");
}

// "Programmes" column: one line per thing the agent installs or checks,
// a green check when it is fine, a red cross when it is not.
function check(ok, text, title, ...extra) {
  // Mark and text never split over two lines; only the badge may wrap.
  return el("li", { class: "check", title: title || "" },
    el("span", { class: "check-label" },
      el("span", { class: `mark ${ok == null ? "unknown" : ok ? "ok" : "bad"}` }, ok == null ? "?" : ok ? "✓" : "✗"),
      " ",
      text),
    ...extra);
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

function softwareChecks(software) {
  return asList(software).map((app) => {
    const [label, kind] = !app.running ? ["Fermé", "warn"] : WINDOW_STATES[app.window] || ["Ouvert", "ok"];
    const title = app.running
      ? `Lancé le ${formatDate(app.startedAt)}${app.window ? "" : " (état de la fenêtre inconnu : popup helper absent)"}`
      : `${app.app} n'est pas lancé`;
    return check(true, `${app.app} ${app.version || "?"}`, title, badge(label, kind));
  });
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
    ? check(false, `Polices : ${problems.join(" ; ")}`, lines.join("\n"))
    : check(true, "Polices", lines.join("\n"));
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
    return check(false, "Principale en coupe 2 pouces", `L'imprimante principale coupe ses tirages en deux : les photos 4x6 sortiront coupés au milieu.\n\n${title}`);
  }
  if (!strip.ok) return check(false, "Secondaire KO", explained);
  const badges = [];
  if (differences.length) badges.push(badge(`${differences.length} réglage${differences.length > 1 ? "s" : ""} ≠ principale`, "warn"));
  return check(true, "Secondaire OK", explained, ...badges);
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
      : check(true, `Pare-feu ${a.app}`, title, ...(lastFix.length ? [badge("réparé", "warn")] : []));
  });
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

// Drivers the booth type needs (agent >= 1.15.0); "manual" ones (Citizen)
// are only checked (agent >= 1.22.0).
// The Arduino (CH341) driver is not listed: the Smart Flash badge already says
// "Pilote manquant" when it is missing.
function driverChecks(drivers) {
  return asList(drivers).filter((d) => !/arduino/i.test(d.name || "")).map((d) => d.installed
    ? check(true, `Pilote ${d.name}`)
    : d.manual
      ? check(false, `Pilote ${d.name} : à installer à la main`, "Pas installé automatiquement par l'agent")
      : check(false, `Pilote ${d.name} : ${d.error ? "erreur" : "manquant"}`, d.error || ""));
}

// Welcome video put where dslrBooth / LumaBooth expect it (agent >= 1.17.0).
function videoCheck(video, software) {
  if (!video) return null;
  const targets = asList(video.targets);
  if (targets.length === 0) return check(false, "Vidéo d'accueil : LumaBooth introuvable");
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
    return check(false, `Vidéo d'accueil installée pour ${video.app}, la borne utilise ${apps.join(" et ")}`, title);
  }
  return targets.every((t) => t.ok)
    ? check(true, `Vidéo d'accueil (${video.app})`, title)
    : check(false, `Vidéo d'accueil (${video.app}) : erreur`, title);
}

// Kiosk settings applied at power-on on booths (agent >= 1.22.0): no sleep,
// lock, screensaver, notifications; startup shortcut maximized.
const KIOSK_PARTS = { power: "veille et écran", updates: "redémarrages Windows Update", oobe: "écrans de configuration après mise à jour", scaling: "échelle d'affichage 100 % (à la prochaine ouverture de session)", users: "écran de veille et notifications", shortcuts: "raccourci de démarrage", autostart: "logiciel photo au démarrage", password: "compte sans mot de passe" };

function kioskCheck(kiosk) {
  if (!kiosk) return null;
  const errors = asList(kiosk.errors);
  const title = [
    `Appliqué le ${formatDate(kiosk.appliedAt)}`,
    ...asList(kiosk.done).map((part) => `OK : ${KIOSK_PARTS[part] || part}`),
    ...errors.map((error) => `ERREUR ${error}`),
    kiosk.shortcutsFixed ? `${kiosk.shortcutsFixed} raccourci(s) passé(s) en maximisé` : null,
    // 1.48.0: the booth software is in the Startup folder, and enabled.
    kiosk.autostart ? `Démarrage : ${kiosk.autostart}` : null,
    kiosk.autoLogon ? `Ouverture de session automatique : ${kiosk.autoLogon}` : "Pas d'ouverture de session automatique configurée",
  ].filter(Boolean).join("\n");
  return check(errors.length === 0, errors.length ? "Mode kiosque : erreur" : "Mode kiosque", title);
}

// Apps and programs removed from booths at power-on (agent >= 1.25.0). Shown
// even when all went well: a booth never cleaned (no kiosk type) and a clean
// booth must not look the same (both showed nothing).
function cleanupCheck(cleanup) {
  if (!cleanup) return null;
  const removed = asList(cleanup.removed);
  const errors = asList(cleanup.errors);
  const title = [
    `Vérifié le ${formatDate(cleanup.at)}`,
    removed.length ? `Retiré : ${removed.join(", ")}` : "Rien à retirer",
    ...errors.map((error) => `ERREUR ${error}`),
  ].join("\n");
  const text = errors.length ? `Nettoyage : ${errors.length} erreur${errors.length > 1 ? "s" : ""}`
    : removed.length ? `Nettoyage (${removed.length} retiré${removed.length > 1 ? "s" : ""})` : "Nettoyage";
  return check(errors.length === 0, text, title);
}

// Programs the agent installs on booths when missing (agent >= 1.24.0).
function installChecks(installs) {
  return asList(installs).map((p) => p.installed
    ? check(true, p.name)
    : check(false, `${p.name} : installation en erreur`, p.error || ""));
}

// Chrome kept up to date at each power-on (agent >= 1.46.0): a booth is off
// most of the time, so Google's own scheduled update rarely gets its turn and
// Chrome Remote Desktop ends up refusing to connect (CINEBOOTH-26, 09/11/2026).
function chromeCheck(chrome) {
  if (!chrome) return null;
  const when = `Vérifié le ${formatDate(chrome.at)}`;
  if (chrome.error) return check(false, `Chrome ${chrome.version || "?"} : mise à jour impossible`, `${chrome.error}\n${when}`);
  const fixed = asList(chrome.policyFixed).length ? "\nMises à jour Chrome réactivées (elles étaient bloquées par une stratégie)" : "";
  const from = chrome.previous ? ` (depuis ${chrome.previous})` : "";
  return check(true, `Chrome ${chrome.version || "?"}${from}`, `Mis à jour à chaque démarrage par ${chrome.updater || "l'updater Google"}${fixed}\n${when}`);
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

// Settings the agent forces into the booth's event files (agent >= 1.53.0):
// the live view on the welcome screen, which the booth software does not apply
// from the event it downloads. Nothing is shown when there is nothing to force
// (mother station, or once the list is emptied after the vendor's fix).
function eventSettingsCheck(settings) {
  if (!settings) return null;

  const forced = asList(settings.settings);
  const events = Number(settings.events) || 0;
  const ok = Number(settings.ok) || 0;
  const failed = asList(settings.failed);
  const title = [
    ...forced.map((s) => `Forcé dans chaque event : ${s}`),
    `${Number(settings.fixed) || 0} fichier(s) réécrit(s) depuis le démarrage de l'agent`,
    ...failed.map((f) => `ERREUR ${f.file} : ${f.error}`),
  ].join("\n");

  const label = `${forced.length} réglage${forced.length > 1 ? "s" : ""} forcé${forced.length > 1 ? "s" : ""}`;

  // No event file at all: the booth has not synchronised yet, so nothing was
  // forced and the welcome screen will show whatever the event brings.
  if (events === 0) return check(null, `${label} : aucun event sur la borne`, title);
  if (ok < events) return check(false, `${label} sur ${ok}/${events} events`, title);
  return check(true, `${label} sur ${events} event${events > 1 ? "s" : ""}`, title);
}

// The sticker packs the booth keeps, so that an event does not carry them
// (agent >= 1.62.0). "missing" are the stickers an event lists
// that are neither in its folder nor in a pack: empty cells for the guests.
function stickerPacksCheck(packs) {
  if (!packs) return null;

  const held = asList(packs.packs);
  const missing = asList(packs.missing);
  const failed = asList(packs.failed);
  const events = Number(packs.events) || 0;
  const title = [
    ...held.map((h) => `Pack sur la borne : ${h.replace(/ (\d+)$/, " ($1 stickers)")}`),
    `${Number(packs.filled) || 0} sticker(s) servi(s) depuis le démarrage de l'agent`,
    ...(missing.length ? [`Introuvables sur la borne (${missing.length}) : ${missing.slice(0, 20).join(", ")}${missing.length > 20 ? "…" : ""}`] : []),
    ...failed.map((f) => `ERREUR ${f.pack || f.file} : ${f.error}`),
  ].join("\n");

  const label = `${held.length} pack${held.length > 1 ? "s" : ""} de stickers`;

  if (failed.length) return check(false, `${label} : ${failed.length} en échec`, title);
  if (held.length === 0) return check(null, "Aucun pack de stickers", title);
  if (missing.length) return check(false, `${label} : ${missing.length} sticker(s) introuvable(s)`, title);
  return check(true, `${label} sur ${events} event${events > 1 ? "s" : ""}`, title);
}

function programsCell(s) {
  const items = [
    ...softwareChecks(s.software),
    check(Boolean(s.agentVersion), `Agent ${s.agentVersion || "?"}`),
    fontsCheck(s.fonts, s.templateFonts),
    ...firewallChecks(s.firewall),
    ...driverChecks(s.drivers),
    ...printerSetupChecks(s.printerSetup, s.printerRepair),
    displaysCheck(s.displays),
    videoCheck(s.startScreenVideo, s.software),
    eventSettingsCheck(s.eventSettings),
    stickerPacksCheck(s.stickerPacks),
    kioskCheck(s.kiosk),
    cleanupCheck(s.cleanup),
    ...installChecks(s.installs),
    chromeCheck(s.chromeUpdate),
    autoLogonCheck(s.autoLogon),
  ].filter(Boolean);
  return el("ul", { class: "checks" }, ...items);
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

  if (!n) return s.internet === false ? badge("Pas d'internet", "bad") : el("span", { class: "hint" }, "?");

  const label = NETWORK_TYPES[n.type] || n.type;

  if (s.internet === false) return badge(`${label} · pas d'internet`, "bad");

  const [kind, reasons] = networkQuality(n);
  const text = Number.isFinite(n.latencyMs) ? `${label} · ${n.latencyMs} ms` : label;
  const title = [
    ...reasons,
    n.description,
    n.linkSpeed,
    n.signal != null ? `signal ${n.signal} %` : null,
    n.heartbeatMs != null ? `envoi dashboard ${n.heartbeatMs} ms` : null,
  ].filter(Boolean).join(" · ");

  return el("span", { class: "network", title },
    badge(text, kind),
    n.name ? el("span", { class: "hint" }, n.name) : null,
    reasons.length ? el("span", { class: "hint" }, reasons[0]) : null,
  );
}

// Printer alert popups shown on the booth screen (agent >= 1.10.0).
const POPUP_LABELS = { camera: "Appareil photo non détecté", paper: "Plus de papier", paperWrong: "Papier mal installé", jam: "Bourrage", open: "Imprimante ouverte", error: "Problème d'imprimante" };

// Booth-wide printing notes shown above the printers list: Windows print
// service stopped (nothing prints at all), popup currently on the booth screen.
function boothPrinterNotes(spooler, popupShown) {
  const notes = [];

  if (spooler && String(spooler).toLowerCase() !== "running") {
    notes.push(el("span", { title: `Service d'impression Windows : ${spooler}` }, badge("Spouleur arrêté", "bad")));
  }

  if (popupShown) {
    notes.push(el("span", { class: "hint", title: "Popup affichée sur l'écran du booth" },
      `popup « ${POPUP_LABELS[popupShown] || popupShown} » à l'écran`));
  }

  return notes.length ? el("div", { class: "printer-notes" }, ...notes) : null;
}

// Caméra column (agent >= 1.36.0): the camera dslrBooth last connected,
// present or not in Windows right now (switched off / booth not opened).
function cameraCell(camera) {
  if (camera === undefined) return el("span", { class: "hint" }, "?");
  if (!camera || !camera.expected) {
    const seen = asList(camera && camera.present);
    return el("span", { class: "hint", title: `Vue par Windows : ${seen.join(", ") || "aucune"}` }, "Jamais utilisée par LumaBooth");
  }
  const title = [
    `Caméra du booth : ${camera.expected}`,
    `Vue par Windows : ${asList(camera.present).join(", ") || "aucune"}`,
    camera.ok ? null : "Ouvrir le booth et allumer la caméra, puis relancer LumaBooth.",
  ].filter(Boolean).join("\n");
  return el("ul", { class: "printers", title },
    el("li", {}, badge(camera.ok ? "Branchée" : "Absente", camera.ok ? "ok" : "bad"), el("span", {}, camera.expected)));
}

function boothRow(booth) {
  const s = booth.status || {};

  const forget = booth.online ? null :
    el("button", { type: "button", class: "small", onclick: () => forgetBooth(booth.boothId) }, "Retirer");

  // State and network in one cell: online, the network used and its quality
  // ("Câble · 27 ms"); offline, "Hors ligne". Offline, everything else is the
  // last known status, shown grey.
  let state;
  if (booth.online) {
    state = s.network || s.internet === false ? networkCell(s) : badge("En ligne", "ok");
  } else {
    state = badge("Hors ligne", "bad");
    state.classList.add("keep");
  }

  return el("tr", {
    class: booth.online ? "" : "offline",
    title: booth.online ? "" : `Hors ligne : dernières infos reçues le ${formatDate(booth.receivedAt)}`,
  },
    el("td", { class: "booth" }, booth.boothId,
      renameState(booth) ? el("div", { class: "hint" }, renameState(booth)) : null),
    el("td", {}, typeCell(booth)),
    el("td", { class: "nowrap", title: formatDate(booth.receivedAt) },
      state,
      el("div", { class: "hint" }, formatAge(booth.ageSeconds))),
    el("td", {}, arduinoCell(s.arduino, s.lights, booth.smartFlash), lightsNote(s.lights, s.arduino)),
    el("td", {}, cameraCell(s.camera)),
    el("td", { class: "printers-cell" },
      boothPrinterNotes(s.spooler, s.printerAlert || (s.paperOutPopup ? "paper" : null)),
      printersCell(booth.boothId, s.printers),
      s.stripPrinter ? el("ul", { class: "checks" }, stripPrinterCheck(s.stripPrinter)) : null),
    el("td", {}, programsCell(s)),
    el("td", {}, forget),
  );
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
  $("booths").replaceChildren();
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
    dnpCodes = data.dnpCodes || dnpCodes;
    flagUnknownCodes(asList(data.unknownCodesSeen));
    const booths = data.booths || [];
    const online = booths.filter((b) => b.online).length;
    const troubled = booths
      .filter((b) => b.online)
      .flatMap((b) => asList(b.status?.printers))
      .filter((p) => !VIRTUAL_PRINTER.test(p.name || "") && isPrinterInTrouble(p)).length;

    $("login").hidden = true;
    $("logout").hidden = false;
    if ($("tabs").hidden) {
      $("tabs").hidden = false;
      showTab(currentTab);
    }
    showError("");
    $("summary").textContent = `${online}/${booths.length} en ligne`
      + (troubled ? ` · ${troubled} imprimante${troubled > 1 ? "s" : ""} en défaut` : "");
    $("updated").textContent = `MAJ ${new Date().toLocaleTimeString()}`;
    $("empty").hidden = booths.length > 0;
    $("fleet").hidden = booths.length === 0;
    // Keep expanded print queues open across refreshes.
    const open = new Set([...document.querySelectorAll("details.jobs[open]")].map((d) => d.dataset.key));
    $("booths").replaceChildren(...booths.map(boothRow));
    for (const d of document.querySelectorAll("details.jobs")) d.open = open.has(d.dataset.key);
  } catch (error) {
    showError(error.message);
  }

  if (token) timer = setTimeout(refresh, REFRESH_MS);
}

async function forgetBooth(boothId) {
  if (!confirm(`Retirer ${boothId} du dashboard ? Il réapparaîtra à son prochain heartbeat.`)) return;
  try {
    await api(`/api/booths?id=${encodeURIComponent(boothId)}`, { method: "DELETE" });
  } catch (error) {
    showError(error.message);
  }
  refresh();
}

$("login").addEventListener("submit", (event) => {
  event.preventDefault();
  token = $("token").value.trim();
  writeToken(token);
  $("token").value = "";
  refresh();
});

// Tabs: booths table / read-only popup configuration.
let currentTab = location.hash === "#config" ? "config" : "booths";
let configLoaded = false;

function showTab(tab) {
  currentTab = tab;
  $("view-booths").hidden = tab !== "booths";
  $("view-config").hidden = tab !== "config";
  for (const button of document.querySelectorAll("#tabs button")) {
    button.classList.toggle("active", button.dataset.tab === tab);
  }
  try { history.replaceState(null, "", tab === "config" ? "#config" : location.pathname); } catch { /* ignore */ }
  if (tab === "config") loadConfig();
}

for (const button of document.querySelectorAll("#tabs button")) {
  button.addEventListener("click", () => showTab(button.dataset.tab));
}

function triggerLabels(alert) {
  if (alert.id === "camera") return ["Appareil photo du booth non détecté pendant ~1 min (LumaBooth lancé)"];
  const labels = asList(alert.codes).map((code) => {
    return `${dnpLabel(code)} (${code})${alert.withPrintsLeft ? ", avec des tirages restants (agent ≥ 1.56.0)" : ""}`;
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
      : e.code === 1500 ? "Papier et ruban différents" : "Plus de papier photo";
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
    el("p", { class: "hint" }, "Chaque fin de papier (1100), fin de ruban (1200) ou papier et ruban différents (1500), avec les tirages que l'imprimante comptait à ce moment et une fois revenue à la normale (proche de la taille du kit : kit changé). Une fin de ruban avec quelques tirages restants seulement est sans doute la fin du kit, compteur en retard."),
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
// (agent >= 1.29.0); a change is applied by the booth within about 1 min.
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
      "Lumières pilotées par la carte Arduino : MIN au repos, montée de MIN à MAX pendant le compte à rebours, MAX pour la photo. Modifie MIN ou MAX puis Enregistrer : le booth réécrit son script en 1 min environ, « Dans le script » montre ce qu'il lit vraiment."),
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
// itself within about a minute and Windows uses the new name from its next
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
      "Le booth se renomme en 1 min environ ; Windows utilise le nouveau nom à son prochain redémarrage (jamais forcé). Ses réglages (type, Smart Flash, MIN / MAX) suivent automatiquement. Bureau à distance Chrome peut garder l'ancien nom."),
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
