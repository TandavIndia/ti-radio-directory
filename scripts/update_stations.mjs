import fs from "node:fs";

const OUT_FILE = process.env.OUT_FILE || "stations.json";
const MAX_STATIONS = 160;
const CHECK_CONCURRENCY = 12;
const TIMEOUT_MS = 5500;

const curated = JSON.parse(fs.readFileSync("curated_stations.json", "utf8"));

function detectCategory(s) {
  const txt = `${s.name || ""} ${s.tags || ""} ${s.language || ""}`.toLowerCase();
  if (/lo-?fi|chillhop/.test(txt)) return "Focus Lo-Fi";
  if (/meditat|mantra|yoga|om\b|healing/.test(txt)) return "Meditation";
  if (/relax|sleep|nature|rain|calm|ambient|spa/.test(txt)) return "Mind Relax";
  if (/classical|piano|instrumental|focus|study|brain/.test(txt)) return "Brain Power";
  if (/bhakti|bhajan|aarti|kirtan|devotional|gurbani/.test(txt)) return "Bhakti";
  if (/news|air|akashvani|vividh/.test(txt)) return "AIR & News";
  if (/punjabi/.test(txt)) return "Punjabi";
  if (/marathi/.test(txt)) return "Marathi";
  if (/tamil|telugu|malayalam|kannada/.test(txt)) return "South";
  if (/hindi|bollywood|retro/.test(txt)) return "Hindi";
  return "Top India";
}

async function isRealAudioStream(url) {
  if (!url || !/^https:\/\//i.test(url)) return false;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "GET",
      redirect: "follow",
      signal: ctrl.signal,
      headers: { "User-Agent": "Mozilla/5.0 TandavIndiaRadio/2.0", "Icy-MetaData": "0" }
    });
    if (!res.ok) return false;
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    const ok =
      ct.includes("audio/") ||
      ct.includes("mpegurl") ||
      ct.includes("application/octet-stream") ||
      /\.m3u8(\?|$)/i.test(url);
    try { await res.body?.cancel(); } catch {}
    return ok && !ct.includes("text/html");
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchIndianCandidates() {
  const urls = [
    "https://de1.api.radio-browser.info/json/stations/bycountrycodeexact/IN?limit=250&hidebroken=true&is_https=true&order=clickcount&reverse=true",
    "https://at1.api.radio-browser.info/json/stations/bycountrycodeexact/IN?limit=250&hidebroken=true&is_https=true&order=clickcount&reverse=true"
  ];
  for (const u of urls) {
    try {
      const r = await fetch(u, { signal: AbortSignal.timeout(10000) });
      if (r.ok) return await r.json();
    } catch {}
  }
  return [];
}

async function main() {
  const seen = new Set();
  const candidates = [];

  // 1. Always keep our curated Study / Lo-Fi / Brain / Meditation / AIR FIRST
  for (const c of curated) {
    const u = String(c.url || "").trim();
    if (!u || seen.has(u)) continue;
    seen.add(u);
    candidates.push({
      id: c.id || `cur_${candidates.length}`,
      name: String(c.name || "Station").trim(),
      category: c.category || "Focus Lo-Fi",
      language: String(c.language || "Instrumental").trim(),
      state: String(c.state || "India").trim(),
      url: u,
      backup_url: String(c.backup_url || "").trim(),
      hls: Boolean(c.hls || /\.m3u8(?:\?|$)/i.test(u)),
      curated: true
    });
  }

  // 2. Add top Indian stations from Radio Browser
  const raw = await fetchIndianCandidates();
  for (const s of raw) {
    const primary = String(s.url_resolved || s.url || "").trim();
    const backup = s.url && s.url !== primary ? String(s.url).trim() : "";
    if (!/^https:\/\//i.test(primary) || seen.has(primary)) continue;
    seen.add(primary);
    candidates.push({
      id: String(s.stationuuid || `rb_${candidates.length}`),
      name: String(s.name || "Indian Radio").replace(/\s+/g, " ").trim().slice(0, 48),
      category: detectCategory(s),
      language: String(s.language || "").split(",")[0].trim(),
      state: String(s.state || "India").trim().slice(0, 24),
      url: primary,
      backup_url: /^https:\/\//i.test(backup) ? backup : "",
      hls: Number(s.hls) === 1 || /\.m3u8(?:\?|$)/i.test(primary),
      curated: false
    });
  }

  // 3. Strictly verify every stream (real audio header + fast response)
  const alive = [];
  for (let i = 0; i < candidates.length && alive.length < MAX_STATIONS; i += CHECK_CONCURRENCY) {
    const batch = candidates.slice(i, i + CHECK_CONCURRENCY);
    const results = await Promise.all(
      batch.map(async (st) => {
        if (await isRealAudioStream(st.url)) return st;
        if (st.backup_url && await isRealAudioStream(st.backup_url)) {
          return { ...st, url: st.backup_url, backup_url: "" };
        }
        return null;
      })
    );
    for (const r of results) if (r && alive.length < MAX_STATIONS) alive.push(r);
  }

  const out = {
    updated_at: new Date().toISOString(),
    count: alive.length,
    stations: alive
  };
  fs.writeFileSync(OUT_FILE, JSON.stringify(out, null, 2));
  console.log(`Saved ${alive.length} strictly verified stations to ${OUT_FILE}`);
}

main();
