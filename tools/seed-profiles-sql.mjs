// Generates a SQL upsert script from a local git-ignored data/<season>-profiles.json file
// so a host/admin can seed Supabase player_profiles after running migration 043_player_profiles.sql.
// Usage: node tools/seed-profiles-sql.mjs season1 > private/seed-season1-profiles.sql
import fs from 'fs';

const season = (process.argv[2] || 'season1').replace(/[^a-z0-9_-]/gi, '');
const src = new URL(`../data/${season}-profiles.json`, import.meta.url);
if (!fs.existsSync(src)) {
  console.error(`File not found: ${src.pathname}`);
  process.exit(1);
}
const payload = JSON.parse(fs.readFileSync(src, 'utf8'));
const rows = Object.entries(payload.profiles || {});
console.log(`-- Generated seed for ${season} (${rows.length} player profiles). Run in Supabase SQL Editor after migration 043.`);
console.log('begin;');
for (const [pid, prof] of rows) {
  const jsonLit = JSON.stringify(prof).replace(/'/g, "''");
  console.log(`insert into player_profiles (person_id, profile, updated_at) values ('${pid}'::uuid, '${jsonLit}'::jsonb, now()) on conflict (person_id) do update set profile = excluded.profile, updated_at = now();`);
}
console.log('commit;');
