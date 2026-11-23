import { applyD1Migrations, env } from "cloudflare:test";

// Three dives on one trip: a watch dive with GPS and a profile, a manual dive with no GPS
// the next day, and a dive that is not mine (hidden).
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
await env.DB.batch([
  env.DB.prepare("DELETE FROM media"),
  env.DB.prepare("DELETE FROM samples"),
  env.DB.prepare("DELETE FROM enrichment"),
  env.DB.prepare("DELETE FROM geo"),
  env.DB.prepare("DELETE FROM dives"),
  env.DB.prepare(`INSERT INTO dives (id, seq, start_local, start_gmt, name, source, garmin_location, lat, lon,
      max_depth_m, avg_depth_m, duration_min, min_temp_c, max_temp_c, o2_pct, avg_hr, max_hr, has_profile)
    VALUES (101, 1, '2024-03-01 09:00:00', '2024-03-01 13:00:00', 'Single-Gas Dive', 'watch', 'Kralendijk',
      12.15, -68.28, 18.4, 10.2, 52, 27.5, 28, 32, 90, 120, 1)`),
  env.DB.prepare(`INSERT INTO dives (id, seq, start_local, start_gmt, name, source, max_depth_m, duration_min, o2_pct)
    VALUES (102, 2, '2024-03-02 10:30:00', '2024-03-02 14:30:00', 'Salt Pier', 'manual', 12, 61, 21)`),
  env.DB.prepare(`INSERT INTO dives (id, seq, start_local, start_gmt, name, source, max_depth_m, duration_min, o2_pct)
    VALUES (103, NULL, '2024-03-02 14:00:00', '2024-03-02 18:00:00', 'Gauge Dive', 'watch', 30, 40, 21)`),
  env.DB.prepare("INSERT INTO enrichment (dive_id, site, buddy, tags, hidden) VALUES (101, '1000 Steps', 'Sam, Alex', 'turtle, wreck', 0)"),
  env.DB.prepare("INSERT INTO enrichment (dive_id, tags, hidden) VALUES (102, 'night', 0)"),
  env.DB.prepare("INSERT INTO enrichment (dive_id, hidden) VALUES (103, 1)"),
  env.DB.prepare(`INSERT INTO geo (dive_id, lat, lon, area, region, country, country_code, display_name, nearby_sites, dive_centres)
    VALUES (101, 12.15, -68.28, 'Kralendijk', 'Bonaire', 'Caribbean Netherlands', 'BQ', 'Kralendijk, Bonaire',
      '[{"name":"1000 Steps","distance_m":350}]', '[{"name":"Buddy Dive","distance_m":1200}]')`),
  ...Array.from({ length: 5 }, (_, i) =>
    env.DB.prepare("INSERT INTO samples VALUES (101, ?, ?, 27.5, 95)").bind(i * 60, i * 3.5)),
]);
