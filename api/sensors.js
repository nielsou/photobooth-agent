import { authorizeDashboard } from "../lib/dashboard-auth.js";
import { json } from "../lib/http.js";
import { getSensorHistories } from "../lib/store.js";

// GET /api/sensors
// Authorization: Bearer <DASHBOARD_TOKEN>
// What each booth's printer sensors said over 30 days (lib/sensor-history.js),
// for the Historique and Stats tabs.
export async function GET(request) {
  try {
    const denied = await authorizeDashboard(request);
    if (denied) return denied;

    return json({ serverTime: new Date().toISOString(), booths: await getSensorHistories() });
  } catch (error) {
    console.error(error);
    return json({ error: "Storage unavailable" }, 503);
  }
}
