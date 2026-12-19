// GET /api/snow
//   -> { stations: [{ code, label, elevation_m, latest: {date, hs, hn}, prev_hs, last_date }] }
// GET /api/snow?station=7ZU0
//   -> { station, rows: [[obs_date, hs_cm, hn_1d_cm], ...] }  aufsteigend, ab Beginn des hydrologischen
//      Jahres vor 11 Wintern (aktuelle Saison + 10 vollständige Vorjahre).
export async function onRequestGet({ request, env }) {
  const station = new URL(request.url).searchParams.get("station");
  try {
    if (station) {
      const now = new Date();
      const hy = now.getUTCMonth() >= 9 ? now.getUTCFullYear() : now.getUTCFullYear() - 1; // Saison startet 1. Okt
      const from = `${hy - 10}-10-01`;
      const { results } = await env.DB.prepare(
        `SELECT obs_date, hs_cm, hn_1d_cm FROM meteo_snow_daily
         WHERE station_code = ? AND obs_date >= ? ORDER BY obs_date ASC`
      ).bind(station, from).all();
      return Response.json(
        { station, rows: results.map((r) => [r.obs_date, r.hs_cm, r.hn_1d_cm]) },
        { headers: { "cache-control": "public, max-age=600" } }
      );
    }

    const { results } = await env.DB.prepare(
      `SELECT s.code, s.label, s.elevation_m, s.lat, s.lon, s.source,
              (SELECT obs_date FROM meteo_snow_daily d WHERE d.station_code=s.code AND d.hs_cm IS NOT NULL ORDER BY obs_date DESC LIMIT 1) AS d0,
              (SELECT hs_cm FROM meteo_snow_daily d WHERE d.station_code=s.code AND d.hs_cm IS NOT NULL ORDER BY obs_date DESC LIMIT 1) AS hs0,
              (SELECT hn_1d_cm FROM meteo_snow_daily d WHERE d.station_code=s.code AND d.hs_cm IS NOT NULL ORDER BY obs_date DESC LIMIT 1) AS hn0,
              (SELECT hs_cm FROM meteo_snow_daily d WHERE d.station_code=s.code AND d.hs_cm IS NOT NULL ORDER BY obs_date DESC LIMIT 1 OFFSET 1) AS hs1
       FROM meteo_snow_stations s WHERE s.active=1 ORDER BY s.sort_order`
    ).all();
    return Response.json(
      {
        stations: results.map((r) => ({
          code: r.code, label: r.label, elevation_m: r.elevation_m, lat: r.lat, lon: r.lon, source: r.source,
          latest: r.d0 ? { date: r.d0, hs: r.hs0, hn: r.hn0 } : null, prev_hs: r.hs1,
        })),
      },
      { headers: { "cache-control": "public, max-age=300" } }
    );
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 });
  }
}
