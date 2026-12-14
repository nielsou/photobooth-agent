// When each booth was switched on, the time it spent in error, and since when
// its printer shows its current status. Built from the heartbeats alone (one every 5 min,
// or as soon as something changes).
//
// A booth that stops reporting is either off or without internet. LumaBooth
// tells the two apart: it starts with the PC, so if the one running now was
// already running before the silence, the PC never stopped.

// Shorter silences are not told apart: two heartbeats, an agent update or a slow network.
const GAP_SECONDS = 600;
const KEEP_SECONDS = 90 * 86400;
// Older than this, a start time is more likely a wrong clock than a fact.
const PROOF_MAX_SECONDS = 7 * 86400;
const MAX_SEGMENTS = 1000;

const toSeconds = (iso) => Math.floor(Date.parse(iso) / 1000);

// Since when the PC is known to be on (server clock), or null.
function onSince(status, now) {
  const sent = toSeconds(status.timestamp);
  const skew = Number.isFinite(sent) ? now - sent : 0;
  const starts = (Array.isArray(status.software) ? status.software : [])
    .filter((app) => app?.running && app.startedAt)
    .map((app) => toSeconds(app.startedAt) + skew)
    .filter((start) => Number.isFinite(start) && start <= now && now - start <= PROOF_MAX_SECONDS);
  return starts.length ? Math.min(...starts) : null;
}

// The first printer reporting a status: a booth has one.
export function reportingPrinter(status) {
  return (Array.isArray(status.dnpDevices) ? status.dnpDevices : []).find((device) => Number.isInteger(device?.statusCode)) || null;
}

// Cinebooth 150 whose prints are used up (popup "finished", lib/printer-alerts.js):
// the normal end, no error. With many prints still counted, it is a broken ribbon.
const FINISHED_MAX_LEFT = 9;

export function kitFinished(status) {
  if (status?.printerAlert !== "finished") return false;
  const printer = reportingPrinter(status);
  return !(printer?.mediaRemaining > FINISHED_MAX_LEFT);
}

// The error the booth is in, or null: "camera", a printer status code, or
// "paper" (none left, without an error code). Read from what it measures, not
// from the popup on its screen, which follows a heartbeat later. Like the
// popups, only while LumaBooth runs: a printer open in the workshop is no error.
function currentError(status) {
  if (Array.isArray(status.software) && !status.software.some((app) => app?.running)) return null;
  if (status.printerAlert === "camera" && status.camera?.ok === false) return "camera";
  if (kitFinished(status)) return null;
  const printer = reportingPrinter(status);
  if (!printer) return null;
  if (printer.statusCode >= 1000) return printer.statusCode;
  return printer.mediaRemaining === 0 ? "paper" : null;
}

// Pure: since when the booth has been on (seconds since 1970), or null. A
// power-on is a silence in its history; one too short to show there restarts
// LumaBooth all the same. record: its history after this heartbeat, or null.
export function poweredOnSince(record, status, at) {
  const segments = Array.isArray(record?.segments) ? record.segments : [];
  let start = segments.at(-1)?.[0] ?? null;
  for (let i = segments.length - 2; i >= 0 && segments[i][1] >= start; i--) start = segments[i][0];
  const starts = [start, onSince(status, toSeconds(at))].filter((time) => time !== null);
  return starts.length ? Math.max(...starts) : null;
}

// Pure: the booth's history after this heartbeat.
// record: { segments: [[start, end, kind], ...], errors: [[start, end, error], ...], error, printer: { code, since, atLeast } }
// Seconds since 1970. `error`: the one going on (the last of `errors`). kind 0: reporting, 1: on but unreachable; off between.
// atLeast: the status was already there when we started looking.
export function nextHistory(record, status, at) {
  const now = toSeconds(at);
  const segments = (Array.isArray(record?.segments) ? record.segments : [])
    .filter(([, end]) => end > now - KEEP_SECONDS)
    .map((segment) => [...segment]);
  const last = segments.at(-1);
  const lastSeen = last?.[1];
  const proof = onSince(status, now);

  let uninterrupted = true;
  if (!last) {
    uninterrupted = false;
    segments.push([proof ?? now, now, 0]);
  } else if (now - last[1] <= GAP_SECONDS) {
    last[1] = Math.max(last[1], now);
  } else if (proof !== null && proof <= last[1]) {
    segments.push([last[1], now, 1], [now, now, 0]);
  } else {
    uninterrupted = false;
    if (proof !== null && now - proof > GAP_SECONDS) segments.push([proof, now, 1]);
    segments.push([now, now, 0]);
  }

  const code = reportingPrinter(status)?.statusCode;
  let printer = null;
  if (code !== undefined) {
    printer = uninterrupted && record.printer?.code === code
      ? record.printer
      : { code, since: at, atLeast: !uninterrupted };
  }

  // An error lasts until the first heartbeat without it, unless the booth was
  // off or silent meanwhile: then nobody knows when it ended.
  const errors = (Array.isArray(record?.errors) ? record.errors : [])
    .filter(([, end]) => end > now - KEEP_SECONDS)
    .map((entry) => [...entry]);
  const error = currentError(status);
  const ongoing = uninterrupted && record.error != null ? errors.at(-1) : null;
  if (ongoing && (ongoing[2] === error || now - lastSeen <= GAP_SECONDS)) ongoing[1] = now;
  if (error !== null && ongoing?.[2] !== error) errors.push([now, now, error]);

  return { segments: segments.slice(-MAX_SEGMENTS), errors: errors.slice(-MAX_SEGMENTS), error, printer };
}
