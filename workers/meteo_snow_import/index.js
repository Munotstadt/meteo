// Cloudflare Worker "meteo_snow_import"
// Holt Schneehöhen (HS), Neuschnee (HN_1D) und Wasserwert (HNW_1D) der manuellen SLF-Messfelder
// (Study Plots) und legt sie in D1 (Binding DB, Tabelle meteo_snow_daily) ab.
//
//  - Cron (alle 3 h): letzte 7 Tage pro aktiver Station über die SLF Measurement API
//  - GET /backfill?station=7ZU0&since=2016-10-01[&dry=1]
//      lädt die komplette Stationsdatei von measurement-data.slf.ch und schreibt ab "since".
//      dry=1 schreibt nichts und zeigt nur eine Vorschau (ohne Auth).
//      Schreibend nur mit Header "Authorization: Bearer <SNOW_ADMIN_TOKEN>" (Secret).
//      station=all verarbeitet alle aktiven Stationen nacheinander.
//
// Datenquelle: WSL-Institut für Schnee- und Lawinenforschung SLF (https://www.slf.ch)

const API = "https://measurement-api.slf.ch/public/api/study-plot/station";
const FILES = "https://measurement-data.slf.ch/study-plot/data/by_station";
const CHUNK = 400; // Zeilen pro INSERT (JSON-Parameter bleibt weit unter den D1-Limits)

const num = (v) => {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  if (s === "" || /^(nan|null|na|none)$/i.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) && n > -900 ? n : null; // -999 u.ä. = fehlend
};

// obs_date = UTC-Datum des Zeitstempels (manuelle Messung ~06:00 UTC = 07/08 Uhr Ortszeit)
const dateOf = (ts) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(ts).trim());
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
};

function parseCsv(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== "" && !l.startsWith("#"));
  if (lines.length < 2) return [];
  const delim = (lines[0].match(/;/g) || []).length > (lines[0].match(/,/g) || []).length ? ";" : ",";
  const head = lines[0].split(delim).map((h) => h.trim().replace(/^"|"$/g, ""));
  const ix = (n) => head.indexOf(n);
  const iD = ix("measure_date"), iHS = ix("HS"), iHN = ix("HN_1D"), iHW = ix("HNW_1D");
  if (iD < 0 || iHS < 0) throw new Error("Unerwartete CSV-Spalten: " + head.join("|"));
  const out = [];
  for (let i = 1; i < lines.length; i++) {
    const c = lines[i].split(delim).map((x) => x.trim().replace(/^"|"$/g, ""));
    const d = dateOf(c[iD]);
    if (!d) continue;
    out.push({ d, hs: num(c[iHS]), hn: iHN >= 0 ? num(c[iHN]) : null, hw: iHW >= 0 ? num(c[iHW]) : null });
  }
  return out;
}

async function upsert(env, code, rows) {
  const now = new Date().toISOString();
  let n = 0;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const part = rows.slice(i, i + CHUNK).map((r) => [r.d, r.hs, r.hn, r.hw]);
    await env.DB.prepare(
      `INSERT INTO meteo_snow_daily (station_code, obs_date, hs_cm, hn_1d_cm, hnw_1d_mm, fetched_at)
       SELECT ?1, json_extract(value,'$[0]'), json_extract(value,'$[1]'), json_extract(value,'$[2]'), json_extract(value,'$[3]'), ?2
       FROM json_each(?3) WHERE true
       ON CONFLICT(station_code, obs_date) DO UPDATE SET
         hs_cm=excluded.hs_cm, hn_1d_cm=excluded.hn_1d_cm, hnw_1d_mm=excluded.hnw_1d_mm, fetched_at=excluded.fetched_at`
    ).bind(code, now, JSON.stringify(part)).run();
    n += part.length;
  }
  return n;
}

async function activeStations(env) {
  const { results } = await env.DB.prepare("SELECT code FROM meteo_snow_stations WHERE active=1 ORDER BY sort_order").all();
  return results.map((r) => r.code);
}

async function importRecent(env) {
  const report = {};
  for (const code of await activeStations(env)) {
    try {
      const res = await fetch(`${API}/${encodeURIComponent(code)}/measurements?period_in_days=7`);
      if (!res.ok) throw new Error("HTTP " + res.status);
      const js = await res.json();
      const byDay = new Map();
      for (const m of js) {
        const d = dateOf(m.measure_date);
        if (d) byDay.set(d, { d, hs: num(m.HS), hn: num(m.HN_1D), hw: num(m.HNW_1D) });
      }
      report[code] = await upsert(env, code, [...byDay.values()]);
    } catch (e) {
      report[code] = "Fehler: " + e.message;
    }
  }
  return report;
}

async function backfillOne(env, code, since, dry) {
  const res = await fetch(`${FILES}/${encodeURIComponent(code)}.csv`);
  if (!res.ok) throw new Error(`${code}: HTTP ${res.status}`);
  const rows = parseCsv(await res.text()).filter((r) => r.d >= since);
  if (dry) {
    return { code, rows: rows.length, first: rows.slice(0, 3), last: rows.slice(-3) };
  }
  return { code, rows: await upsert(env, code, rows), from: rows[0]?.d, to: rows.at(-1)?.d };
}

export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(importRecent(env).then((r) => console.log("snow import", JSON.stringify(r))));
  },

  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname !== "/backfill") {
      const { results } = await env.DB.prepare(
        "SELECT station_code, COUNT(*) n, MIN(obs_date) first, MAX(obs_date) last FROM meteo_snow_daily GROUP BY station_code"
      ).all();
      return Response.json({ worker: "meteo_snow_import", stations: results });
    }

    const dry = url.searchParams.get("dry") === "1";
    if (!dry) {
      const ok = env.SNOW_ADMIN_TOKEN && req.headers.get("authorization") === `Bearer ${env.SNOW_ADMIN_TOKEN}`;
      if (!ok) return new Response("unauthorized", { status: 401 });
    }
    const station = url.searchParams.get("station") || "all";
    const since = url.searchParams.get("since") || `${new Date().getUTCFullYear() - 11}-10-01`;
    try {
      const codes = station === "all" ? await activeStations(env) : [station];
      const out = [];
      for (const c of codes) out.push(await backfillOne(env, c, since, dry));
      return Response.json({ dry, since, result: out });
    } catch (e) {
      return Response.json({ error: e.message }, { status: 500 });
    }
  },
};
