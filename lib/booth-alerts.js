// Tells the team on WhatsApp when a booth reports a problem during an event.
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
// are all set (TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_WHATSAPP_FROM,
// ALERT_WHATSAPP_TO).
import { DNP_CODES } from "./printer-alerts.js";
import { getAlertState, setAlertState, getBoothTypes } from "./store.js";

// Problems worth a message, and how long they must last first (seconds): a
// referent changing the paper opens the cover and clears it within minutes.
// Not listed = never sent (paperLow: the prints left are only a warning).
export const ALERT_RULES = {
  camera: { title: "Appareil photo non détecté", wait: 120 },
  jam: { title: "Bourrage papier", wait: 60 },
  ribbon: { title: "Problème de ruban d'encre", wait: 60 },
  mismatch: { title: "Papier et ruban différents", wait: 120 },
  paper: { title: "Plus de papier photo", wait: 120 },
  paperWrong: { title: "Papier mal installé", wait: 120 },
  error: { title: "Problème d'imprimante", wait: 60 },
  open: { title: "Imprimante ouverte", wait: 600 },
};

// On these the paper is not reloaded (150 prints included): running out is
// the normal end of the roll, not a problem.
const NO_RELOAD_TYPES = ["Cinebooth 150"];

// A problem gone for less than this is the same one coming back.
const FORGET_AFTER = 10 * 60;

// An unreachable script must not slow down every heartbeat of the booth.
const MAX_TRIES = 5;

const seconds = (from, to) => (Date.parse(to) - Date.parse(from)) / 1000;

// Pure: what to remember about a booth, and which problem to report now.
// state: { <problem>: { since, seen, notifiedAt } }
export function nextAlertState(state, problem, now) {
  const next = {};
  for (const [id, entry] of Object.entries(state || {})) {
    if (seconds(entry.seen, now) < FORGET_AFTER) next[id] = entry;
  }

  if (!problem || !(problem in ALERT_RULES)) return { state: next, notify: null };

  const entry = { ...(next[problem] || { since: now, notifiedAt: null }), seen: now };
  next[problem] = entry;

  const due = !entry.notifiedAt && seconds(entry.since, now) >= ALERT_RULES[problem].wait;
  return { state: next, notify: due ? problem : null };
}

const twilio = () => ({
  sid: process.env.TWILIO_ACCOUNT_SID,
  token: process.env.TWILIO_AUTH_TOKEN,
  from: process.env.TWILIO_WHATSAPP_FROM,
  // One "+33..." per line, or separated by commas.
  to: (process.env.ALERT_WHATSAPP_TO || "").split(/[\s,;]+/).filter(Boolean),
});

export function alertsConfigured() {
  const { sid, token, from, to } = twilio();
  return Boolean(sid && token && from && to.length);
}

// What a referent reads on their phone, kept short: WhatsApp cuts the preview.
export function alertText({ boothId, type, title, detail, since }, now) {
  const minutes = Math.round((Date.parse(now) - Date.parse(since)) / 60000);
  return [
    `\u26a0\ufe0f ${title}`,
    `Borne ${boothId}${type ? ` (${type})` : ""}`,
    detail ? `Imprimante : ${detail}` : null,
    `Depuis ${minutes} min, personne n\'est intervenu.`,
  ].filter(Boolean).join("\n");
}

async function send(text) {
  const { sid, token, from, to } = twilio();
  const url = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`;
  const auth = Buffer.from(`${sid}:${token}`).toString("base64");

  // One call per referent: Twilio takes a single number at a time, and one
  // phone refusing the message must not keep the others from being told.
  const results = await Promise.allSettled(to.map(async (number) => {
    const response = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ From: `whatsapp:${from}`, To: `whatsapp:${number}`, Body: text }),
      // The agent gives the heartbeat 15 s.
      signal: AbortSignal.timeout(8000),
    });
    if (response.ok) return;
    const body = await response.json().catch(() => null);
    // Twilio says more than the status does: 63016 is "no approved template
    // for a message outside the 24 h window", the one that will bite first.
    throw new Error(`${body?.code || response.status}: ${body?.message || "refused"}`);
  }));

  const failed = results.filter((r) => r.status === "rejected");
  if (failed.length === to.length) throw new Error(`WhatsApp not sent: ${failed[0].reason?.message}`);
  // Someone got it, so the problem is reported: the rest is logged, not retried.
  for (const f of failed) console.error(`WhatsApp refused by one number: ${f.reason?.message}`);
}

export async function reportBoothProblem(boothId, status, now) {
  if (!alertsConfigured()) return;

  const problem = typeof status.printerAlert === "string" ? status.printerAlert : null;
  const before = await getAlertState(boothId);
  if (!before && !problem) return;

  const { state, notify } = nextAlertState(before, problem, now);
  if (!notify) return setAlertState(boothId, state);

  const type = (await getBoothTypes())[boothId] || null;
  const entry = state[notify];
  entry.notifiedAt = now;
  // Saved before sending: the next heartbeat may arrive meanwhile.
  await setAlertState(boothId, state);
  if (notify === "paper" && NO_RELOAD_TYPES.includes(type)) return;

  const device = (Array.isArray(status.dnpDevices) ? status.dnpDevices : []).find((d) => Number.isInteger(d?.statusCode));
  const code = notify === "camera" ? null : device?.statusCode ?? null;

  const detail = code === null ? null
    : `code ${code}${DNP_CODES[code] && DNP_CODES[code] !== ALERT_RULES[notify].title ? `, ${DNP_CODES[code]}` : ""}`;

  try {
    await send(alertText({ boothId, type, title: ALERT_RULES[notify].title, detail, since: entry.since }, now));
  } catch (error) {
    // Tried again at the next heartbeat. A message Twilio took in but whose
    // answer was lost on the way would then be sent twice; never retrying
    // would lose it outright.
    entry.tries = (entry.tries || 0) + 1;
    if (entry.tries < MAX_TRIES) entry.notifiedAt = null;
    await setAlertState(boothId, state);
    throw error;
  }
}
