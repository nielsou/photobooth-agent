// Tells the team (email + WhatsApp) when a booth reports a problem during an event.
// The heartbeat already carries the popup the booth is showing
// (`printerAlert`, only while the booth software runs). Once it has lasted
// long enough, the server calls a Google Apps Script, which finds the event
// and its delivery driver in the Prod sheet and sends the messages: no phone
// number and no Twilio key here, this repository is public.
// Off until ALERT_WEBHOOK_URL and ALERT_WEBHOOK_SECRET are set on Vercel.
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

async function post(payload) {
  const response = await fetch(process.env.ALERT_WEBHOOK_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ secret: process.env.ALERT_WEBHOOK_SECRET, ...payload }),
    // The agent gives the heartbeat 15 s.
    signal: AbortSignal.timeout(11000),
  });
  // Apps Script always answers 200, with its own ok / error.
  const result = await response.json().catch(() => null);
  if (!result?.ok) throw new Error(`Alert not sent: ${result?.error || `HTTP ${response.status}`}`);
}

export async function reportBoothProblem(boothId, status, now) {
  if (!process.env.ALERT_WEBHOOK_URL || !process.env.ALERT_WEBHOOK_SECRET) return;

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

  try {
    await post({
      key: `${boothId}|${notify}|${entry.since}`,
      boothId, type,
      problem: notify,
      title: ALERT_RULES[notify].title,
      detail: code === null ? null : `code ${code}${DNP_CODES[code] && DNP_CODES[code] !== ALERT_RULES[notify].title ? `, ${DNP_CODES[code]}` : ""}`,
      since: entry.since,
    });
  } catch (error) {
    // Tried again at the next heartbeat; the script ignores a key it has
    // already handled, so an answer lost on the way sends nothing twice.
    entry.tries = (entry.tries || 0) + 1;
    if (entry.tries < MAX_TRIES) entry.notifiedAt = null;
    await setAlertState(boothId, state);
    throw error;
  }
}
