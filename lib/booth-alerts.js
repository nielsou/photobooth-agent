// Tells the team on WhatsApp when a booth reports a problem during an event,
// and when that problem is over.
// The heartbeat already carries the popup the booth is showing
// (`printerAlert`, only while the booth software runs). Once it has lasted
// long enough, the server sends one WhatsApp message through Twilio.
//
// It goes to a fixed list of referents, not to the driver of that event:
// finding them would mean reading the Prod sheet from here, which is a Google
// service account, its key and a Sheets client for a name. The referents know
// which booth is where.
//
// No key and no phone number here, this repository is public: the four values
// live in Vercel's environment variables and the alerts stay off until they
// are all set (TWILIO_SID, TWILIO_TOKEN, TWILIO_WHATSAPP_FROM,
// TWILIO_ALERT_CONTENT_SID, ALERT_WHATSAPP_TO).
import { DNP_CODES } from "./printer-alerts.js";
import { reportingPrinter, kitFinished } from "./history.js";
import { getAlertState, setAlertState, getBoothTypes } from "./store.js";

// Problems worth a message, and how long they must last first (seconds): a
// referent changing the paper opens the cover and clears it within minutes.
// Not listed = never sent (paperLow: the prints left are only a warning).
export const ALERT_RULES = {
  camera: { title: "Appareil photo non détecté", wait: 120 },
  jam: { title: "Bourrage papier", wait: 60 },
  ribbon: { title: "Problème de ruban d'encre", wait: 60 },
  mismatch: { title: "Mauvais format de papier ou de ruban", wait: 120 },
  paper: { title: "Plus de papier photo", wait: 120 },
  paperWrong: { title: "Ruban d'encre bloqué ou mal installé", wait: 120 },
  error: { title: "Problème d'imprimante", wait: 60 },
  open: { title: "Imprimante ouverte", wait: 600 },
};

// On these the paper is not reloaded (150 prints included): running out is
// the normal end of the roll, not a problem.
const NO_RELOAD_TYPES = ["Cinebooth 150"];

// A problem gone for less than this is the same one coming back.
const FORGET_AFTER = 10 * 60;

// Just switched on: the camera is not on yet, and whoever switched the booth
// on is still there. How long a problem lasts counts from there only (PRO-33
// took 6 min 30 to find its camera on 2026-12-10).
const STARTING_UP = 5 * 60;

// Over for this long before saying so: a problem that comes and goes is not.
const RESOLVED_AFTER = 2 * 60;

// Last seen longer ago than this (booth off, LumaBooth closed): too late to
// say it is over, nobody knows when it was.
const ABANDON_AFTER = 60 * 60;

// An unreachable script must not slow down every heartbeat of the booth.
const MAX_TRIES = 5;

const seconds = (from, to) => (Date.parse(to) - Date.parse(from)) / 1000;

// Somebody was told, so they are told when it is over too.
const wasTold = (entry) => Boolean(entry.notifiedAt) && !entry.silent;

// Seen working again. No popup is not enough: there is none either once
// LumaBooth is closed or the printer unplugged.
function isOver(problem, status) {
  if (!(Array.isArray(status.software) && status.software.some((app) => app?.running))) return false;
  if (status.printerAlert in ALERT_RULES) return false;
  if (problem === "camera") return status.camera?.ok === true;
  const printer = reportingPrinter(status);
  return Boolean(printer) && printer.statusCode < 1000 && printer.mediaRemaining !== 0;
}

// Pure: what to remember about a booth, which problem to report now and which
// ones reported before are over.
// state: { <problem>: { since, seen, notifiedAt, silent?, overSince? } }
// onSince: when the booth was switched on (seconds since 1970), or null.
export function nextAlertState(state, problem, now, status = {}, onSince = null) {
  const next = {};
  const resolved = [];
  for (const [id, entry] of Object.entries(state || {})) {
    const told = wasTold(entry);
    if (seconds(entry.seen, now) >= (told ? ABANDON_AFTER : FORGET_AFTER)) continue;
    const overSince = isOver(id, status) ? entry.overSince || now : undefined;
    if (told && overSince && seconds(overSince, now) >= RESOLVED_AFTER) resolved.push({ ...entry, id, overSince });
    else next[id] = { ...entry, overSince };
  }

  if (!problem || !(problem in ALERT_RULES)) return { state: next, notify: null, resolved };

  const known = next[problem] && seconds(next[problem].seen, now) < FORGET_AFTER ? next[problem] : null;
  const entry = { ...(known || { since: now, notifiedAt: null }), seen: now };
  next[problem] = entry;

  const started = onSince === null ? -Infinity : onSince + STARTING_UP;
  const lasted = Date.parse(now) / 1000 - Math.max(Date.parse(entry.since) / 1000, started);
  const due = !entry.notifiedAt && lasted >= ALERT_RULES[problem].wait;
  return { state: next, notify: due ? problem : null, resolved };
}

const twilio = () => ({
  sid: process.env.TWILIO_SID,
  token: process.env.TWILIO_TOKEN,
  from: process.env.TWILIO_WHATSAPP_FROM,
  // The approved template (Twilio "Content"), the one the delivery reminders
  // already use. WhatsApp refuses free text to someone who has not written to
  // the number within 24 h, and a referent never does: without the template
  // nothing arrives at all (error 63016).
  content: process.env.TWILIO_ALERT_CONTENT_SID,
  // One "+33..." per line, or separated by commas.
  to: (process.env.ALERT_WHATSAPP_TO || "").split(/[\s,;]+/).filter(Boolean),
});

// The settings missing in Vercel, by name: shown on the dashboard, since
// alerts that are off look exactly like booths without problems.
export function missingAlertSettings() {
  const { sid, token, from, to, content } = twilio();
  return Object.entries({
    TWILIO_SID: sid,
    TWILIO_TOKEN: token,
    TWILIO_WHATSAPP_FROM: from,
    TWILIO_ALERT_CONTENT_SID: content,
    ALERT_WHATSAPP_TO: to.length,
  }).filter(([, value]) => !value).map(([name]) => name);
}

export function alertsConfigured() {
  return missingAlertSettings().length === 0;
}

// The approved template is the house one, "Bonjour, {{1}}, L\'equipe
// Photobooth Paris": everything we have to say is its single variable. A
// WhatsApp template variable cannot hold a line break, which is why the
// delivery reminders join their lines with " - " and this does the same.
export function alertVariables({ boothId, type, title, detail, since }, now) {
  const minutes = Math.max(1, Math.round((Date.parse(now) - Date.parse(since)) / 60000));
  const text = [
    `Photobooth ${boothId}${type ? ` (${type})` : ""} : ${title.toUpperCase()}`,
    detail,
    `Depuis ${minutes} min, personne n\'est intervenu`,
  ].filter(Boolean).join(" - ");
  return { 1: text };
}

// All the problems that ended together, in one message.
export function resolvedVariables({ boothId, type, resolved }) {
  const titles = resolved.map(({ id }) => ALERT_RULES[id]?.title || id).join(" et ");
  const from = Math.min(...resolved.map(({ since }) => Date.parse(since)));
  const to = Math.max(...resolved.map(({ overSince }) => Date.parse(overSince)));
  const minutes = Math.max(1, Math.round((to - from) / 60000));
  const lasted = minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, "0")}`;
  return { 1: `Photobooth ${boothId}${type ? ` (${type})` : ""} : RÉGLÉ - ${titles}, au bout de ${lasted}` };
}

// The referents whose number ends with one of these digits. Never a number
// from outside the list: the booths know the dashboard's password too.
export function referentsEnding(endings) {
  return twilio().to.filter((number) => endings.some((digits) => number.endsWith(digits)));
}

export async function send(variables, only = null) {
  const { sid, token, from, content, to: everyone } = twilio();
  const to = only?.length ? only : everyone;
  const url = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`;
  const auth = Buffer.from(`${sid}:${token}`).toString("base64");

  // One call per referent: Twilio takes a single number at a time, and one
  // phone refusing the message must not keep the others from being told.
  const results = await Promise.allSettled(to.map(async (number) => {
    const response = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        From: `whatsapp:${from}`,
        To: `whatsapp:${number}`,
        ContentSid: content,
        ContentVariables: JSON.stringify(variables),
      }),
      // The agent gives the heartbeat 15 s.
      signal: AbortSignal.timeout(8000),
    });
    if (response.ok) return;
    const body = await response.json().catch(() => null);
    // Twilio says more than the status does: 63016 means the template was
    // not used or not approved, 63007 that the sender is wrong.
    throw new Error(`${body?.code || response.status}: ${body?.message || "refused"}`);
  }));

  const failed = results.filter((r) => r.status === "rejected");
  if (failed.length === to.length) throw new Error(`WhatsApp not sent: ${failed[0].reason?.message}`);
  // Someone got it, so the problem is reported: the rest is logged, not retried.
  for (const f of failed) console.error(`WhatsApp refused by one number: ${f.reason?.message}`);
}

export async function reportBoothProblem(boothId, status, now, onSince = null) {
  if (!alertsConfigured()) return;

  let problem = typeof status.printerAlert === "string" ? status.printerAlert : null;
  // Cinebooth 150 at the end of its prints: nothing to tell. The same popup
  // with many prints still counted is a broken ribbon.
  if (problem === "finished") problem = kitFinished(status) ? null : "ribbon";
  const before = await getAlertState(boothId);
  if (!before && !problem) return;

  const { state, notify, resolved } = nextAlertState(before, problem, now, status, onSince);

  if (resolved.length) {
    // Saved before sending, like the alerts.
    await setAlertState(boothId, state);
    const type = (await getBoothTypes())[boothId] || null;
    try {
      await send(resolvedVariables({ boothId, type, resolved }));
    } catch (error) {
      for (const { id, ...entry } of resolved) {
        entry.overTries = (entry.overTries || 0) + 1;
        if (entry.overTries < MAX_TRIES) state[id] = entry;
      }
      await setAlertState(boothId, state);
      throw error;
    }
    return;
  }

  if (!notify) return setAlertState(boothId, state);

  const type = (await getBoothTypes())[boothId] || null;
  const entry = state[notify];
  entry.notifiedAt = now;
  entry.silent = notify === "paper" && NO_RELOAD_TYPES.includes(type);
  // Saved before sending: the next heartbeat may arrive meanwhile.
  await setAlertState(boothId, state);
  if (entry.silent) return;

  const device = (Array.isArray(status.dnpDevices) ? status.dnpDevices : []).find((d) => Number.isInteger(d?.statusCode));
  const code = notify === "camera" ? null : device?.statusCode ?? null;

  const detail = code === null ? null
    : `code ${code}${DNP_CODES[code] && DNP_CODES[code] !== ALERT_RULES[notify].title ? `, ${DNP_CODES[code]}` : ""}`;

  try {
    await send(alertVariables({ boothId, type, title: ALERT_RULES[notify].title, detail, since: entry.since }, now));
  } catch (error) {
    // Tried again at the next heartbeat. A message Twilio took in but whose
    // answer was lost on the way would then be sent twice; never retrying
    // would lose it outright.
    entry.tries = (entry.tries || 0) + 1;
    if (entry.tries < MAX_TRIES) entry.notifiedAt = null;
    else entry.silent = true;
    await setAlertState(boothId, state);
    throw error;
  }
}
