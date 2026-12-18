import { createClient } from "redis";
import { nextHistory } from "./history.js";
import { nextSensorHistory } from "./sensor-history.js";

// Latest status per booth, kept in a single Redis hash (field = boothId).
// REDIS_URL is set by the Vercel Marketplace "Redis" integration.

const BOOTHS_KEY = "photobooth:booths";

let clientPromise = null;

// One connection per function instance, reused across invocations.
function getClient() {
  if (!process.env.REDIS_URL) {
    throw new Error("Server misconfigured: REDIS_URL is not set");
  }

  if (!clientPromise) {
    const client = createClient({
      url: process.env.REDIS_URL,
      socket: { connectTimeout: 5000, reconnectStrategy: false },
    });

    client.on("error", (error) => {
      console.error("Redis error:", error.message);
      clientPromise = null;
    });

    clientPromise = client.connect().catch((error) => {
      clientPromise = null;
      throw error;
    });
  }

  return clientPromise;
}

export async function saveBoothStatus(boothId, record) {
  const client = await getClient();
  await client.hSet(BOOTHS_KEY, boothId, JSON.stringify(record));
}

export async function listBoothStatuses() {
  const client = await getClient();
  const entries = await client.hGetAll(BOOTHS_KEY);

  return Object.entries(entries).map(([boothId, value]) => {
    try {
      return JSON.parse(value);
    } catch {
      return { boothId, status: null, receivedAt: null };
    }
  });
}

export async function deleteBooth(boothId) {
  const client = await getClient();
  return (await client.hDel(BOOTHS_KEY, boothId)) === 1;
}

// Booth model chosen in the dashboard (field = boothId). Kept apart from the
// status so heartbeats never overwrite it.
const BOOTH_TYPES_KEY = "photobooth:booth-types";

export async function getBoothTypes() {
  const client = await getClient();
  return client.hGetAll(BOOTH_TYPES_KEY);
}

// Sets the type only if the booth has none yet; returns false otherwise.
export async function assignBoothType(boothId, type) {
  const client = await getClient();
  return Boolean(await client.hSetNX(BOOTH_TYPES_KEY, boothId, type));
}

// Every DNP status code ever received (field = code): first/last time and
// booth, number of heartbeats reporting it. Spots codes we never saw before.
const DNP_CODES_SEEN_KEY = "photobooth:dnp-codes-seen";

// `codes`: [{ code, model }] (model: "DS620", "CZ-01"... from the firmware;
// plain numbers are accepted too). The models that sent each code are kept.
export async function recordDnpCodes(boothId, codes, at) {
  const client = await getClient();

  for (const item of codes) {
    const code = typeof item === "object" ? item.code : item;
    const model = typeof item === "object" ? item.model : null;
    const field = String(code);
    const previous = await client.hGet(DNP_CODES_SEEN_KEY, field);
    let entry = null;
    try { entry = previous && JSON.parse(previous); } catch { entry = null; }

    entry = entry
      ? { ...entry, lastSeen: at, lastBooth: boothId, count: (entry.count || 0) + 1 }
      : { code, firstSeen: at, firstBooth: boothId, lastSeen: at, lastBooth: boothId, count: 1 };
    if (model && !(entry.models || []).includes(model)) entry.models = [...(entry.models || []), model];

    await client.hSet(DNP_CODES_SEEN_KEY, field, JSON.stringify(entry));
  }
}

export async function listDnpCodesSeen() {
  const client = await getClient();
  return Object.values(await client.hGetAll(DNP_CODES_SEEN_KEY))
    .map((value) => { try { return JSON.parse(value); } catch { return null; } })
    .filter(Boolean)
    .sort((a, b) => a.code - b.code);
}

// "End of media" episodes reported by the DNP printers: 1100 paper end, 1200
// ribbon end, 1500 paper / ribbon mismatch. One entry per episode, not per
// heartbeat: opened on the first heartbeat with one of these codes, closed on
// the first one back to a normal state (< 1000). Other errors in between
// (1000: cover open while the kit is changed) keep it open, and so does a
// heartbeat without printer (switched off for the change). Kept: how many
// prints the printer counted when it happened, and after (back near the
// kit's size: kit replaced). To tell a broken ribbon (1200 with plenty left)
// from a counter a few prints behind at the end of a kit (2026-12-04).
const MEDIA_END_KEY = "photobooth:media-end-episodes";
const MEDIA_END_OPEN_KEY = "photobooth:media-end-open";
const MEDIA_END_MAX = 300;
export const MEDIA_END_CODES = [1100, 1200, 1500];

export async function trackMediaEnd(boothId, device, at) {
  if (!device || !Number.isInteger(device.statusCode)) return;
  const client = await getClient();
  const code = device.statusCode;
  const remaining = Number.isInteger(device.mediaRemaining) ? device.mediaRemaining : null;
  const openId = await client.hGet(MEDIA_END_OPEN_KEY, boothId);

  if (openId) {
    if (code >= 1000) return;
    let episode = null;
    try { episode = JSON.parse(await client.hGet(MEDIA_END_KEY, openId)); } catch { episode = null; }
    if (episode) {
      episode.endedAt = at;
      episode.remainingAfter = remaining;
      await client.hSet(MEDIA_END_KEY, openId, JSON.stringify(episode));
    }
    await client.hDel(MEDIA_END_OPEN_KEY, boothId);
    return;
  }

  if (!MEDIA_END_CODES.includes(code)) return;
  const model = String(device.firmware || "").trim().split(/\s+/)[0] || device.vendor || null;
  const id = `${at}|${boothId}`;
  await client.hSet(MEDIA_END_KEY, id, JSON.stringify({ id, boothId, code, model, remaining, at }));
  await client.hSet(MEDIA_END_OPEN_KEY, boothId, id);

  const ids = (await client.hKeys(MEDIA_END_KEY)).sort();
  if (ids.length > MEDIA_END_MAX) await client.hDel(MEDIA_END_KEY, ids.slice(0, ids.length - MEDIA_END_MAX));
}

export async function listMediaEnds() {
  const client = await getClient();
  return Object.values(await client.hGetAll(MEDIA_END_KEY))
    .map((value) => { try { return JSON.parse(value); } catch { return null; } })
    .filter(Boolean)
    .sort((a, b) => String(b.at).localeCompare(String(a.at)));
}

// Failed dashboard logins per IP, expiring after the lockout window.
const AUTH_FAIL_PREFIX = "photobooth:authfail:";

export async function getAuthFailures(ip) {
  const client = await getClient();
  return Number(await client.get(AUTH_FAIL_PREFIX + ip)) || 0;
}

export async function recordAuthFailure(ip, windowSeconds) {
  const client = await getClient();
  const key = AUTH_FAIL_PREFIX + ip;

  if ((await client.incr(key)) === 1) {
    await client.expire(key, windowSeconds);
  }
}

// Installed software reported by each booth once per power-on (field = boothId).
const INVENTORY_KEY = "photobooth:inventory";

export async function saveInventory(boothId, record) {
  const client = await getClient();
  await client.hSet(INVENTORY_KEY, boothId, JSON.stringify(record));
}

export async function listInventories() {
  const client = await getClient();
  const entries = await client.hGetAll(INVENTORY_KEY);
  return Object.entries(entries).map(([boothId, value]) => {
    try {
      return JSON.parse(value);
    } catch {
      return { boothId, inventory: null, receivedAt: null };
    }
  });
}

// Booths whose Smart Flash is turned off in the dashboard (lights always at
// the script's FIXED_BRIGHTNESS, e.g. on a generator), changeable any time.
// Field = boothId; absent = Smart Flash on.
const SMART_FLASH_OFF_KEY = "photobooth:smart-flash-off";

export async function getSmartFlashOff() {
  const client = await getClient();
  return client.hGetAll(SMART_FLASH_OFF_KEY);
}

export async function setSmartFlash(boothId, activated) {
  const client = await getClient();
  if (activated) await client.hDel(SMART_FLASH_OFF_KEY, boothId);
  else await client.hSet(SMART_FLASH_OFF_KEY, boothId, new Date().toISOString());
}

// Smart Flash MIN / MAX brightness per booth, set in the dashboard's
// Configuration tab (field = boothId, JSON { min, max }; absent = the script's
// own values).
const LIGHTS_SETTINGS_KEY = "photobooth:lights-settings";

export async function getLightsSettings() {
  const client = await getClient();
  const entries = await client.hGetAll(LIGHTS_SETTINGS_KEY);
  const settings = {};
  for (const [boothId, value] of Object.entries(entries)) {
    try { settings[boothId] = JSON.parse(value); } catch { /* ignore */ }
  }
  return settings;
}

export async function setLightsSettings(boothId, min, max) {
  const client = await getClient();
  await client.hSet(LIGHTS_SETTINGS_KEY, boothId, JSON.stringify({ min, max }));
}

// Computer renames requested from the dashboard (field = current boothId,
// value JSON { name, requestedAt }). The booth renames itself (applied by
// Windows at its next restart), then reports its previous name: everything
// stored under the old name moves to the new one (migrateBooth).
const RENAMES_KEY = "photobooth:renames";

export async function getRenames() {
  const client = await getClient();
  const entries = await client.hGetAll(RENAMES_KEY);
  const renames = {};
  for (const [boothId, value] of Object.entries(entries)) {
    try { renames[boothId] = JSON.parse(value); } catch { /* ignore */ }
  }
  return renames;
}

export async function setRename(boothId, name) {
  const client = await getClient();
  if (name) await client.hSet(RENAMES_KEY, boothId, JSON.stringify({ name, requestedAt: new Date().toISOString() }));
  else await client.hDel(RENAMES_KEY, boothId);
}

// Moves a renamed booth's settings to its new name (idempotent: settings
// already present under the new name are kept). The old status is dropped.
export async function migrateBooth(oldId, newId) {
  const client = await getClient();
  for (const key of [BOOTH_TYPES_KEY, SMART_FLASH_OFF_KEY, LIGHTS_SETTINGS_KEY, INVENTORY_KEY, HISTORY_KEY, SENSORS_KEY, STOLEN_KEY]) {
    const value = await client.hGet(key, oldId);
    if (value != null) {
      await client.hSetNX(key, newId, value);
      await client.hDel(key, oldId);
    }
  }
  await client.hDel(BOOTHS_KEY, oldId);
  await client.hDel(RENAMES_KEY, oldId);
}

// Everything stored that a booth's configuration is made of (api/booth-config.js).
export async function getConfigInputs(boothId) {
  const client = await getClient();
  return Promise.all([BOOTH_TYPES_KEY, SMART_FLASH_OFF_KEY, LIGHTS_SETTINGS_KEY, RENAMES_KEY].map((key) => client.hGet(key, boothId)));
}

// When each booth was on and since when its printer shows its status
// (lib/history.js), field = boothId. Kept when a booth is removed from the
// dashboard: it comes back with its past.
const HISTORY_KEY = "photobooth:history";
const HISTORY_START_KEY = "photobooth:history-start";

const parseHistory = (value) => { try { return JSON.parse(value) || {}; } catch { return {}; } };

export async function getHistories() {
  const client = await getClient();
  const entries = await client.hGetAll(HISTORY_KEY);
  return Object.fromEntries(Object.entries(entries).map(([boothId, value]) => [boothId, parseHistory(value)]));
}

// When the recording started: nothing is known before.
export async function getHistoryStart() {
  const client = await getClient();
  return client.get(HISTORY_START_KEY);
}

export async function updateHistory(boothId, status, at) {
  const client = await getClient();
  const value = await client.hGet(HISTORY_KEY, boothId);
  if (!value) await client.setNX(HISTORY_START_KEY, at);
  const record = nextHistory(value ? parseHistory(value) : null, status, at);
  await client.hSet(HISTORY_KEY, boothId, JSON.stringify(record));
  return record;
}

// What each booth's printer sensors said over time (lib/sensor-history.js),
// field = boothId. Written with each new reading (the last one is kept aside
// for a change of verdict).
const SENSORS_KEY = "photobooth:sensors";

export async function updateSensorHistory(boothId, status, at, errorStarted) {
  const client = await getClient();
  const value = await client.hGet(SENSORS_KEY, boothId);
  const record = nextSensorHistory(value ? parseHistory(value) : null, status, at, errorStarted);
  if (record) await client.hSet(SENSORS_KEY, boothId, JSON.stringify(record));
}

export async function getSensorHistories() {
  const client = await getClient();
  const entries = await client.hGetAll(SENSORS_KEY);
  return Object.fromEntries(Object.entries(entries).map(([boothId, value]) => [boothId, parseHistory(value)]));
}

// Booths marked as stolen in the dashboard (lib/stolen-booths.js), field =
// boothId: since when, and every connection seen from then on.
const STOLEN_KEY = "photobooth:stolen";

export async function getStolenBooths() {
  const client = await getClient();
  const entries = await client.hGetAll(STOLEN_KEY);
  return Object.fromEntries(Object.entries(entries).map(([boothId, value]) => [boothId, parseHistory(value)]));
}

export async function getStolenBooth(boothId) {
  const client = await getClient();
  const value = await client.hGet(STOLEN_KEY, boothId);
  return value ? parseHistory(value) : null;
}

// Marking it twice keeps what was seen since the first time.
export async function setStolen(boothId, stolen, tell = null) {
  const client = await getClient();
  if (stolen) await client.hSetNX(STOLEN_KEY, boothId, JSON.stringify({ since: new Date().toISOString(), tell, sightings: [] }));
  else await client.hDel(STOLEN_KEY, boothId);
}

export async function saveSighting(boothId, record) {
  const client = await getClient();
  await client.hSet(STOLEN_KEY, boothId, JSON.stringify(record));
}

// Problems being followed on each booth (lib/booth-alerts.js), field = boothId.
const ALERT_STATE_KEY = "photobooth:alert-state";

export async function getAlertState(boothId) {
  const client = await getClient();
  const value = await client.hGet(ALERT_STATE_KEY, boothId);
  try { return value ? JSON.parse(value) : null; } catch { return null; }
}

export async function setAlertState(boothId, state) {
  const client = await getClient();
  if (state && Object.keys(state).length) await client.hSet(ALERT_STATE_KEY, boothId, JSON.stringify(state));
  else await client.hDel(ALERT_STATE_KEY, boothId);
}
