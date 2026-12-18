// What the printer's sensors said over time (INFO SENSOR, raw counts: neither
// degrees nor percent), to put next to its jams. The agent reads them every
// 5 minutes, only while the printer is at rest (agent >= 1.70.0), and the
// DS620 adds its own verdict (INFO PANORAMA_PRINT, agent >= 1.72.0).
//
// Kept: one reading every 30 minutes, and always the last one before an error
// starts, which tells how the printer was just before it.
// record: { keys: ["HDT", "MDT", ...], samples: [[at, verdict, value per key...], ...] }
// at: seconds since 1970, server clock. verdict: "00000" or null.

const SAMPLE_SECONDS = 1800;
const KEEP_SECONDS = 31 * 86400;
const MAX_SAMPLES = 3000;

const toSeconds = (iso) => Math.floor(Date.parse(iso) / 1000);

// "HDT-146; MDT-126; HMD-060;" -> { HDT: 146, MDT: 126, HMD: 60 }
export function parseSensors(raw) {
  const values = {};
  for (const [, key, value] of String(raw || "").matchAll(/([A-Z][A-Z0-9]{2})[-:= ]+(\d+)/g)) values[key] = Number(value);
  return values;
}

// The reading the booth sends with its printer, or null.
function currentReading(status) {
  const device = (Array.isArray(status?.dnpDevices) ? status.dnpDevices : []).find((d) => d?.sensors?.at);
  if (!device) return null;
  const values = device.sensors.raw ? parseSensors(device.sensors.raw) : {};
  for (const [key, name] of [["HDT", "head"], ["MDT", "media"], ["HMD", "humidity"]]) {
    if (values[key] === undefined && Number.isFinite(device.sensors[name])) values[key] = device.sensors[name];
  }
  if (!Object.keys(values).length) return null;
  const verdict = /^\d{5}$/.test(device.sensors.verdict?.raw || "") ? device.sensors.verdict.raw : null;
  return { at: device.sensors.at, values, verdict };
}

// Pure: the record after this heartbeat, or null when nothing changes.
// errorStarted: an error begins with this heartbeat (lib/history.js).
export function nextSensorHistory(record, status, at, errorStarted = false) {
  const reading = currentReading(status);
  if (!reading) return null;
  const now = toSeconds(at);
  const sent = toSeconds(status.timestamp);
  const skew = Number.isFinite(sent) ? now - sent : 0;
  const taken = toSeconds(reading.at) + skew;
  if (!Number.isFinite(taken) || taken > now + 60) return null;

  const keys = Array.isArray(record?.keys) ? [...record.keys] : [];
  const samples = (Array.isArray(record?.samples) ? record.samples : []).filter(([time]) => time > now - KEEP_SECONDS);
  const last = samples.at(-1);
  if (last && taken <= last[0]) return null;
  if (last && taken - last[0] < SAMPLE_SECONDS && !errorStarted && last[1] === reading.verdict) return null;

  for (const key of Object.keys(reading.values)) if (!keys.includes(key)) keys.push(key);
  samples.push([taken, reading.verdict, ...keys.map((key) => reading.values[key] ?? null)]);
  return { keys, samples: samples.slice(-MAX_SAMPLES) };
}
