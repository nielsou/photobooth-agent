// The Chrome version a booth should be running, from Google's public release
// list. Google rolls a version out little by little, and several are current at
// the same time: a booth is late only when it is older than all of them.
const RELEASES = "https://versionhistory.googleapis.com/v1/chrome/platforms/win64/channels/stable"
  + "/versions/all/releases?filter=endtime=none,fraction%3E0&page_size=100";
const KEEP_MS = 60 * 60 * 1000;
const RETRY_MS = 10 * 60 * 1000;

let head = null;
let nextCheck = 0;

function compare(a, b) {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

// Never fails: without an answer the dashboard simply does not judge.
export async function getChromeHead() {
  const now = Date.now();
  if (now < nextCheck) return head;
  nextCheck = now + RETRY_MS;
  try {
    const response = await fetch(RELEASES, { signal: AbortSignal.timeout(3000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const { releases = [] } = await response.json();
    const versions = releases.map((r) => r.version).filter((v) => /^\d+(\.\d+){3}$/.test(v));
    if (versions.length) {
      head = versions.sort(compare)[0];
      nextCheck = now + KEEP_MS;
    }
  } catch (error) {
    console.error("Chrome releases:", error.message);
  }
  return head;
}
