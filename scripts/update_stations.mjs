import fs from "node:fs";
import path from "node:path";

const API_HOSTS = [
  "https://de1.api.radio-browser.info",
  "https://de2.api.radio-browser.info",
  "https://nl1.api.radio-browser.info"
];

const MAX_STATIONS = 180;
const CHECK_CONCURRENCY = 12;
const CHECK_TIMEOUT_MS = 5500;

function detectCategory(s) {
  const txt = `${s.name || ""} ${s.tags || ""} ${s.language || ""} ${s.state || ""}`.toLowerCase();
  if (/lofi|lo-fi|study|focus|ambient|chill/.test(txt)) return "Focus Lo-Fi";
  if (/bhakti|aarti|bhajan|devotional|kirtan|mantra|shabad|gurbani|spiritual|temple/.test(txt)) return "Bhakti";
  if (/\bair\b|akashvani|vividh|news|sansad|prasar/.test(txt)) return "AIR & News";
  if (/bhojpuri/.test(txt)) return "Bhojpuri";
  if (/punjabi/.test(txt)) return "Punjabi";
  if (/marathi/.test(txt)) return "Marathi";
  if (/bengali|bangla/.test(txt)) return "Bengali";
  if (/tamil|telugu|malayalam|kannada/.test(txt)) return "South";
  if (/hindi|bollywood|mirchi|retro|90s/.test(txt)) return "Hindi";
  return "Top India";
}

async function fetchFromRadioBrowser() {
  const q = "/json/stations/search?countrycode=IN&hidebroken=true&lastcheckok=1&order=clickcount&reverse=true&limit=260";
  for (const host of API_HOSTS) {
    try {
      const res = await fetch(host + q, {
        headers: { "User-Agent": "TandavIndia-RadioUpdater/1.0" },
        signal: AbortSignal.timeout(12000)
      });
      if (!res.ok) continue;
      const data = await res.json();
      if (Array.isArray(data) && data.length > 0) return data;
    } catch (_) {}
  }
  return [];
}

async function isStreamAlive(url) {
  if (!url || !/^https:\/\//i.test(url)) return false;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), CHECK_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "GET",
      redirect: "follow",
      headers: { "User-Agent": "TandavIndia-RadioUpdater/1.0", "Range": "bytes=0-1" },
      signal: ctrl.signal
    });
    const ok = res.ok || res.status === 206 || res.status === 302;
    ctrl.abort(); // Stop immediately after headers so we download ~0 bytes
    return ok;
  } catch (_) {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const root = process.cwd();
  const curatedPath = path.join(root, "curated_stations.json");
  let curated = [];
  if (fs.existsSync(curatedPath)) {
    try { curated = JSON.parse(fs.readFileSync(curatedPath, "utf8")); } catch (_) {}
  }

  const raw = await fetchFromRadioBrowser();
  const seenUrls = new Set();
  const candidates = [];

  for (const c of curated) {
    const u = String(c.url || "").trim();
    if (!u || seenUrls.has(u)) continue;
    seenUrls.add(u);
    candidates.push({
      id: c.id || `cur_${candidates.length}`,
      name: String(c.name || "Station").trim(),
      category: c.category || "Top India",
      language: String(c.language || "").trim(),
      state: String(c.state || "India").trim(),
      url: u,
      backup_url: String(c.backup_url || "").trim(),
      hls: Boolean(c.hls || /\.m3u8(?:$|\?)/i.test(u)),
      curated: true
    });
  }

  for (const s of raw) {
    const primary = String(s.url_resolved || s.url || "").trim();
    const backup = s.url && s.url !== primary ? String(s.url).trim() : "";
    if (!/^https:\/\//i.test(primary) || seenUrls.has(primary)) continue;
    seenUrls.add(primary);
    candidates.push({
      id: String(s.stationuuid || `rb_${candidates.length}`),
      name: String(s.name || "Indian Radio").replace(/\s+/g, " ").trim().slice(0, 48),
      category: detectCategory(s),
      language: String(s.language || "").split(",")[0].trim(),
      state: String(s.state || "India").trim().slice(0, 24),
      url: primary,
      backup_url: /^https:\/\//i.test(backup) ? backup : "",
      hls: Number(s.hls) === 1 || /\.m3u8(?:$|\?)/i.test(primary),
      curated: false
    });
  }

  const alive = [];
  for (let i = 0; i < candidates.length && alive.length < MAX_STATIONS; i += CHECK_CONCURRENCY) {
    const batch = candidates.slice(i, i + CHECK_CONCURRENCY);
    const results = await Promise.all(batch.map(async (st) => {
      if (await isStreamAlive(st.url)) return st;
      if (st.backup_url && await isStreamAlive(st.backup_url)) {
        return { ...st, url: st.backup_url, backup_url: "" };
      }
      // Keep curated entries even if a host temporarily blocks datacenter IPs
      return st.curated ? st : null;
    }));
    for (const r of results) {
      if (r && alive.length < MAX_STATIONS) alive.push(r);
    }
  }

  const out = {
    updated_at: new Date().toISOString(),
    count: alive.length,
    stations: alive.map(({ curated: _c, ...rest }) => rest)
  };
  fs.writeFileSync(path.join(root, "stations.json"), JSON.stringify(out, null, 2));
  console.log(`Saved ${alive.length} verified stations to stations.json`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
