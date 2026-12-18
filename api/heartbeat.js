import { createHash } from "node:crypto";
import { authorizeDashboard, clientIp } from "../lib/dashboard-auth.js";
import { json, BOOTH_ID_PATTERN } from "../lib/http.js";
import { saveBoothStatus, recordDnpCodes, migrateBooth, trackMediaEnd, updateHistory, updateSensorHistory, getConfigInputs } from "../lib/store.js";
import { reportingPrinter, poweredOnSince } from "../lib/history.js";
import { reportBoothProblem } from "../lib/booth-alerts.js";
import { reportStolenBooth, connectionOf } from "../lib/stolen-booths.js";

const MAX_BODY_BYTES = 64 * 1024;

// Booths use the same password as the dashboard (one code for humans), so
// the heartbeat gets the same per-IP lockout against guessing.

// GET /api/heartbeat
// Authorization: Bearer <DASHBOARD_TOKEN>
// Lets the installer check the code it was given before saving it.
export async function GET(request) {
  try {
    const denied = await authorizeDashboard(request);
    if (denied) return denied;
  } catch (error) {
    console.error(error);
    return json({ error: "Storage unavailable" }, 503);
  }

  return json({ ok: true });
}

// POST /api/heartbeat
// Authorization: Bearer <DASHBOARD_TOKEN>
// Body: the agent's status.json
// Answers what the booth would otherwise come and ask for (agent >= 1.67.0):
// sha: the commit deployed (see /api/version), to update itself;
// config: changes when its /api/booth-config may have (null: unknown).
export async function POST(request) {
  try {
    const denied = await authorizeDashboard(request);
    if (denied) return denied;
  } catch (error) {
    console.error(error);
    return json({ error: "Storage unavailable" }, 503);
  }

  const raw = await request.text();

  if (Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) {
    return json({ error: "Payload too large" }, 413);
  }

  let status;
  try {
    // PowerShell 5.1 likes to prepend a BOM.
    status = JSON.parse(raw.replace(/^﻿/, ""));
  } catch {
    return json({ error: "Body must be JSON" }, 400);
  }

  if (!status || typeof status !== "object" || Array.isArray(status)) {
    return json({ error: "Body must be a JSON object" }, 400);
  }

  const boothId = typeof status.boothId === "string" ? status.boothId.trim() : "";

  if (!BOOTH_ID_PATTERN.test(boothId)) {
    return json({ error: "Missing or invalid boothId" }, 400);
  }

  const receivedAt = new Date().toISOString();

  // Renamed booth (agent >= 1.33.0): its settings move to the new name.
  const previousBoothId = typeof status.previousBoothId === "string" ? status.previousBoothId.trim() : "";
  if (previousBoothId && previousBoothId !== boothId && BOOTH_ID_PATTERN.test(previousBoothId)) {
    try {
      await migrateBooth(previousBoothId, boothId);
    } catch (error) {
      console.error(error);
      return json({ error: "Storage unavailable" }, 503);
    }
  }

  try {
    await saveBoothStatus(boothId, { boothId, receivedAt, status });
  } catch (error) {
    console.error(error);
    return json({ error: "Storage unavailable" }, 503);
  }

  // Keep track of every DNP status code ever reported (best effort).
  // With the printer model ("DS620 04.31" firmware -> "DS620", CZ-01...).
  const seen = new Map();
  for (const device of Array.isArray(status.dnpDevices) ? status.dnpDevices : []) {
    if (!Number.isInteger(device?.statusCode)) continue;
    const model = String(device.firmware || "").trim().split(/\s+/)[0] || device.vendor || null;
    seen.set(`${device.statusCode}|${model}`, { code: device.statusCode, model });
  }
  const codes = [...seen.values()];

  if (codes.length) {
    try {
      await recordDnpCodes(boothId, codes, receivedAt);
    } catch (error) {
      console.error(error);
    }
  }

  // Paper / ribbon end episodes, with the prints left (best effort).
  const printer = reportingPrinter(status);
  if (printer) {
    try {
      await trackMediaEnd(boothId, printer, receivedAt);
    } catch (error) {
      console.error(error);
    }
  }

  // When the booth is on, and since when its printer is in this state (best effort).
  let history = null;
  try {
    history = await updateHistory(boothId, status, receivedAt);
  } catch (error) {
    console.error(error);
  }

  // The printer's sensors, kept for the dashboard (best effort): always the
  // last reading before an error, to see how the printer was then.
  try {
    const errorStarted = history?.error != null && history.errors.at(-1)?.[0] === Math.floor(Date.parse(receivedAt) / 1000);
    await updateSensorHistory(boothId, status, receivedAt, errorStarted);
  } catch (error) {
    console.error(error);
  }

  // A stolen booth is back online (best effort).
  let stolen = false;
  try {
    stolen = await reportStolenBooth(boothId, status, receivedAt, connectionOf(request, clientIp(request)));
  } catch (error) {
    stolen = true;
    console.error(error);
  }

  // Email + WhatsApp to the team when the problem lasts (best effort).
  try {
    if (!stolen) await reportBoothProblem(boothId, status, receivedAt, poweredOnSince(history, status, receivedAt));
  } catch (error) {
    console.error(error);
  }

  const sha = process.env.VERCEL_GIT_COMMIT_SHA || null;
  let config = null;
  try {
    config = createHash("sha256").update(JSON.stringify([sha, await getConfigInputs(boothId)])).digest("base64url").slice(0, 16);
  } catch (error) {
    console.error(error);
  }

  return json({ ok: true, boothId, receivedAt, sha, config });
}
