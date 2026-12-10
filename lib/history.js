// When each booth was switched on, and since when its printer shows its
// current status. Built from the heartbeats alone (one a minute).
//
// A booth that stops reporting is either off or without internet. LumaBooth
// tells the two apart: it starts with the PC, so if the one running now was
// already running before the silence, the PC never stopped.

// Shorter silences are not told apart: an agent update or a slow network.
const GAP_SECONDS = 300;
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

// Pure: the booth's history after this heartbeat.
// record: { segments: [[start, end, kind], ...], printer: { code, since, atLeast } }
// Seconds since 1970. kind 0: reporting, 1: on but unreachable; off between.
// atLeast: the status was already there when we started looking.
export function nextHistory(record, status, at) {
  const now = toSeconds(at);
  const segments = (Array.isArray(record?.segments) ? record.segments : [])
    .filter(([, end]) => end > now - KEEP_SECONDS)
    .map((segment) => [...segment]);
  const last = segments.at(-1);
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

  return { segments: segments.slice(-MAX_SEGMENTS), printer };
}
