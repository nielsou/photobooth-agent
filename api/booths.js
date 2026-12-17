import { authorizeDashboard } from "../lib/dashboard-auth.js";
import { json, BOOTH_ID_PATTERN } from "../lib/http.js";
import { BOOTH_TYPES, DNP_CODES, BRIGHTNESS_RANGE, HEALTH_LIMITS } from "../lib/printer-alerts.js";
import { missingAlertSettings, referentsEnding } from "../lib/booth-alerts.js";
import { getChromeHead } from "../lib/chrome.js";
import { listBoothStatuses, deleteBooth, getBoothTypes, assignBoothType, listDnpCodesSeen, getSmartFlashOff, setSmartFlash, getLightsSettings, setLightsSettings, getRenames, setRename, getHistories, getStolenBooths, setStolen } from "../lib/store.js";

// Windows computer name: 1 to 15 letters, digits or hyphens, not only digits.
const COMPUTER_NAME_PATTERN = /^(?=.*[A-Z-])[A-Z0-9-]{1,15}$/;

// The agent posts at least every 5 min, and tries again every minute when that fails.
const OFFLINE_AFTER_SECONDS = 480;

// Booths online first, by name ("SIGNATURE-4" before "SIGNATURE-10"); then the
// offline ones, the last seen first and those never seen at the end.
const byName = new Intl.Collator("fr", { numeric: true, sensitivity: "base" }).compare;
function byPresence(a, b) {
  if (a.online !== b.online) return b.online - a.online;
  const age = (booth) => booth.ageSeconds ?? Infinity;
  if (!a.online && age(a) !== age(b)) return age(a) - age(b);
  return byName(a.boothId, b.boothId);
}


// GET /api/booths
// Authorization: Bearer <DASHBOARD_TOKEN>
export async function GET(request) {
  let records;
  let types;
  let codesSeen;
  let smartFlashOff;
  let lightsSettings;
  let renames;
  let chromeHead;
  let histories;
  let stolen;
  try {
    const denied = await authorizeDashboard(request);
    if (denied) return denied;

    [records, types, codesSeen, smartFlashOff, lightsSettings, renames, chromeHead, histories, stolen] = await Promise.all([listBoothStatuses(), getBoothTypes(), listDnpCodesSeen(), getSmartFlashOff(), getLightsSettings(), getRenames(), getChromeHead(), getHistories(), getStolenBooths()]);
  } catch (error) {
    console.error(error);
    return json({ error: "Storage unavailable" }, 503);
  }

  const now = Date.now();

  const booths = records
    .map((record) => {
      const lastSeen = record.receivedAt ? Date.parse(record.receivedAt) : NaN;
      const ageSeconds = Number.isFinite(lastSeen) ? Math.max(0, Math.round((now - lastSeen) / 1000)) : null;

      return {
        ...record,
        type: types[record.boothId] || null,
        smartFlash: !(record.boothId in smartFlashOff),
        lightsSettings: lightsSettings[record.boothId] || null,
        rename: renames[record.boothId] || null,
        stolen: stolen[record.boothId] || null,
        printerSince: histories[record.boothId]?.printer || null,
        ageSeconds,
        online: ageSeconds !== null && ageSeconds <= OFFLINE_AFTER_SECONDS,
      };
    })
    .sort(byPresence);

  return json({
    serverTime: new Date(now).toISOString(),
    offlineAfterSeconds: OFFLINE_AFTER_SECONDS,
    boothTypes: BOOTH_TYPES,
    brightnessRange: BRIGHTNESS_RANGE,
    healthLimits: HEALTH_LIMITS,
    dnpCodes: DNP_CODES,
    chromeHead,
    alertsMissing: missingAlertSettings(),
    unknownCodesSeen: codesSeen.filter((entry) => !(entry.code in DNP_CODES)).map((entry) => entry.code),
    booths,
  });
}

// DELETE /api/booths?id=<boothId>  (forget a decommissioned booth)
// Authorization: Bearer <DASHBOARD_TOKEN>
export async function DELETE(request) {
  const boothId = new URL(request.url).searchParams.get("id") || "";

  try {
    const denied = await authorizeDashboard(request);
    if (denied) return denied;

    if (!BOOTH_ID_PATTERN.test(boothId)) {
      return json({ error: "Missing or invalid id" }, 400);
    }

    const deleted = await deleteBooth(boothId);
    return json({ ok: true, deleted }, deleted ? 200 : 404);
  } catch (error) {
    console.error(error);
    return json({ error: "Storage unavailable" }, 503);
  }
}

// PATCH /api/booths?id=<boothId>  body: { "type": "Signature" }, { "smartFlash": false }
//   or { "lightsMin": 9, "lightsMax": 80 } or { "rename": "PHOTOBOOTH-27" } (null cancels)
//   or { "stolen": true, "tell": ["1234"] } (false: found again; tell: last 4
//   digits of the referents to tell, all of them without it)
// Authorization: Bearer <DASHBOARD_TOKEN>
// Assigns a type to a booth that has none. Once set, it cannot be changed
// from the dashboard (fix mistakes directly in Redis). Smart Flash can be
// turned on and off any time (the booth applies it within about 5 min).
export async function PATCH(request) {
  const boothId = new URL(request.url).searchParams.get("id") || "";

  try {
    const denied = await authorizeDashboard(request);
    if (denied) return denied;

    if (!BOOTH_ID_PATTERN.test(boothId)) {
      return json({ error: "Missing or invalid id" }, 400);
    }

    const body = await request.json().catch(() => null);

    if (body && "rename" in body) {
      if (body.rename == null || body.rename === "") {
        await setRename(boothId, null);
        return json({ ok: true, boothId, rename: null });
      }

      const name = String(body.rename).trim().toUpperCase();
      if (!COMPUTER_NAME_PATTERN.test(name)) {
        return json({ error: "Nom d'ordinateur : 1 à 15 lettres, chiffres ou tirets, pas uniquement des chiffres." }, 400);
      }
      if (name === boothId.toUpperCase()) {
        await setRename(boothId, null);
        return json({ ok: true, boothId, rename: null });
      }

      const [records, renames] = await Promise.all([listBoothStatuses(), getRenames()]);
      const taken = records.some((record) => record.boothId.toUpperCase() === name) ||
        Object.entries(renames).some(([id, entry]) => id !== boothId && entry.name === name);
      if (taken) {
        return json({ error: `Le nom ${name} est déjà utilisé par un autre booth.` }, 409);
      }

      await setRename(boothId, name);
      return json({ ok: true, boothId, rename: name });
    }

    if (body && ("lightsMin" in body || "lightsMax" in body)) {
      const { lightsMin: min, lightsMax: max } = body;
      const valid = (n) => Number.isInteger(n) && n >= BRIGHTNESS_RANGE.min && n <= BRIGHTNESS_RANGE.max;
      if (!valid(min) || !valid(max) || min > max) {
        return json({ error: `MIN et MAX : nombres entiers de ${BRIGHTNESS_RANGE.min} à ${BRIGHTNESS_RANGE.max}, MIN ≤ MAX.` }, 400);
      }
      await setLightsSettings(boothId, min, max);
      return json({ ok: true, boothId, lightsMin: min, lightsMax: max });
    }

    if (typeof body?.stolen === "boolean") {
      const tell = Array.isArray(body.tell) && body.tell.length ? body.tell.map(String) : null;
      if (tell && !tell.every((digits) => /^\d{4}$/.test(digits) && referentsEnding([digits]).length === 1)) {
        return json({ error: "Destinataires : les 4 derniers chiffres de numéros de référents." }, 400);
      }
      await setStolen(boothId, body.stolen, tell);
      return json({ ok: true, boothId, stolen: body.stolen, told: tell ? tell.length : null });
    }

    if (typeof body?.smartFlash === "boolean") {
      await setSmartFlash(boothId, body.smartFlash);
      return json({ ok: true, boothId, smartFlash: body.smartFlash });
    }

    const type = body?.type;

    if (!BOOTH_TYPES.includes(type)) {
      return json({ error: "Unknown booth type", boothTypes: BOOTH_TYPES }, 400);
    }

    if (!(await assignBoothType(boothId, type))) {
      return json({ error: "Ce booth a déjà un type, il ne peut plus être modifié." }, 409);
    }

    return json({ ok: true, boothId, type });
  } catch (error) {
    console.error(error);
    return json({ error: "Storage unavailable" }, 503);
  }
}
