import { authorizeDashboard } from "../lib/dashboard-auth.js";
import { json } from "../lib/http.js";
import { getHistories, getHistoryStart } from "../lib/store.js";

// GET /api/history
// Authorization: Bearer <DASHBOARD_TOKEN>
// When each booth was on and in error, for the dashboard's Historique tab (lib/history.js).
export async function GET(request) {
  try {
    const denied = await authorizeDashboard(request);
    if (denied) return denied;

    const [histories, since] = await Promise.all([getHistories(), getHistoryStart()]);
    return json({
      serverTime: new Date().toISOString(),
      since,
      booths: Object.fromEntries(Object.entries(histories).map(([boothId, record]) => [boothId, { segments: record.segments || [], errors: record.errors || [], error: record.error ?? null }])),
    });
  } catch (error) {
    console.error(error);
    return json({ error: "Storage unavailable" }, 503);
  }
}
