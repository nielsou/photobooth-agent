// A booth marked as stolen in the dashboard: the team is told on WhatsApp as
// soon as it reports again, with the internet address it reports from. That
// address is what the police can ask the provider about, so every connection
// is kept, with its time.
import { send, alertsConfigured, referentsEnding } from "./booth-alerts.js";
import { getStolenBooth, saveSighting, getBoothTypes } from "./store.js";

// Silent for longer than this: switched on again, worth a new message.
const GAP_SECONDS = 600;
// A 4G connection changes address often: not one message each time.
const IP_CHANGE_SECONDS = 30 * 60;
const MAX_SIGHTINGS = 200;

const NETWORKS = { ethernet: "câble", wifi: "Wi-Fi", cellular: "4G/5G" };
const seconds = (from, to) => (from ? (Date.parse(to) - Date.parse(from)) / 1000 : Infinity);

// Where the request comes from, as Vercel sees it. The city is the provider's
// best guess, often another town.
export function connectionOf(request, ip) {
  let city = request.headers.get("x-vercel-ip-city") || null;
  try { city = city && decodeURIComponent(city); } catch { /* as it came */ }
  return { ip, city, country: request.headers.get("x-vercel-ip-country") || null };
}

// Pure: the record after this heartbeat, and whether to tell the team.
// record: { since, tell?, seen, notifiedAt, pending, sightings: [{ from, to, ip, city, country, network, networkType }] }
export function nextSighting(record, connection, network, now) {
  const sightings = (record.sightings || []).map((sighting) => ({ ...sighting }));
  const last = sightings.at(-1);
  const back = seconds(record.seen, now) > GAP_SECONDS;
  const place = { ...connection, network: network?.name || null, networkType: network?.type || null };
  const moved = Boolean(last) && (last.ip !== place.ip || last.network !== place.network);

  if (last && !back && !moved) last.to = now;
  else sightings.push({ from: now, to: now, ...place });

  const notify = Boolean(record.pending) || back || (moved && seconds(record.notifiedAt, now) > IP_CHANGE_SECONDS);
  return {
    record: { ...record, seen: now, sightings: sightings.slice(-MAX_SIGHTINGS), pending: notify },
    notify,
  };
}

// One line: a WhatsApp template variable cannot hold a line break.
export function stolenVariables({ boothId, type, sighting }) {
  const at = new Date(sighting.to).toLocaleString("fr-FR", { timeZone: "Europe/Paris", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  const name = sighting.network ? ` « ${sighting.network} »` : "";
  const kind = NETWORKS[sighting.networkType];
  const place = [sighting.city, sighting.country === "FR" ? null : sighting.country].filter(Boolean).join(", ");
  const text = [
    `Photobooth ${boothId}${type ? ` (${type})` : ""} : BORNE VOLÉE, ELLE VIENT DE SE CONNECTER`,
    `Le ${at}`,
    name || kind ? `Réseau${name}${kind ? ` (${kind})` : ""}` : null,
    `Adresse IP ${sighting.ip}${place ? `, vers ${place} (approximatif)` : ""}`,
  ].filter(Boolean).join(" - ");
  return { 1: text.replace(/\s+/g, " ") };
}

// `tell`: the last digits of the referents to tell, all of them without it.
// Returns true when the booth is a stolen one.
export async function reportStolenBooth(boothId, status, now, connection) {
  const before = await getStolenBooth(boothId);
  if (!before) return false;

  const { record, notify } = nextSighting(before, connection, status.network, now);
  // Saved before sending. Until a message has left, `pending` has the next
  // heartbeat try again.
  await saveSighting(boothId, record);
  if (!notify || !alertsConfigured()) return true;

  const type = (await getBoothTypes())[boothId] || null;
  await send(stolenVariables({ boothId, type, sighting: record.sightings.at(-1) }), referentsEnding(record.tell || []));
  await saveSighting(boothId, { ...record, pending: false, notifiedAt: now });
  return true;
}
