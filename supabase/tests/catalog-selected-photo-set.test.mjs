import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";

const catalogUrl = new URL("../migrations/202607130013_fase9_catalog.sql", import.meta.url);
const presentationUrl = new URL("../migrations/202607160001_catalog_presentation_settings.sql", import.meta.url);
const photoSetsUrl = new URL("../migrations/202608220001_unit_photo_sets.sql", import.meta.url);
const selectedCatalogUrl = new URL("../migrations/202608220003_catalog_selected_photo_sets.sql", import.meta.url);
const hardeningUrl = new URL("../migrations/202608220004_photo_set_f2_hardening.sql", import.meta.url);

assert.ok(existsSync(fileURLToPath(selectedCatalogUrl)), "forward catalog photo-set migration must exist");

const db = new PGlite();
await db.exec(`
  create role anon;
  create role authenticated;
  create schema auth;
  create function auth.jwt() returns jsonb language sql stable as $$ select '{}'::jsonb $$;
  create function public.current_user_role() returns text language sql stable as $$ select 'owner'::text $$;
  create table public.app_settings (key text primary key, value text not null, updated_at timestamptz default now());
  create table public.units (
    id_unit text primary key, brand text not null, model text, spek_saat_ini text,
    kondisi_fisik text, kondisi_fungsi text, modal_awal numeric not null default 1,
    total_modal numeric not null default 1, harga_listing numeric, foto_url text[],
    status text not null, tanggal_masuk date not null, created_at timestamptz default now(),
    updated_at timestamptz not null default now()
  );
`);

const catalogSql = await readFile(catalogUrl, "utf8");
const presentationSql = await readFile(presentationUrl, "utf8");
const photoSetsSql = await readFile(photoSetsUrl, "utf8");
await db.exec(catalogSql);
await db.exec(presentationSql);
await db.exec(`
  insert into public.units(id_unit,brand,model,spek_saat_ini,kondisi_fungsi,harga_listing,foto_url,status,tanggal_masuk,updated_at) values
    ('BJ-SELECTED','Lenovo','Selected','spec','normal',5000000,array['https://sentinel.test/legacy.webp'],'Listed','2026-08-01','2026-08-22T03:00:00Z'),
    ('BJ-GRANDFATHERED','Acer','Legacy','spec','normal',4000000,array['https://sentinel.test/incomplete.webp'],'Listed','2026-08-02','2026-08-22T02:00:00Z'),
    ('BJ-READY','HP','Hidden','spec','normal',3000000,array['https://sentinel.test/ready.webp'],'Ready','2026-08-03','2026-08-22T01:00:00Z');
`);
await db.exec(photoSetsSql);
await db.exec(await readFile(hardeningUrl, "utf8"));
await db.exec(`
  insert into public.unit_photo_sets(id_set,id_unit,is_selected) values
    ('10000000-0000-4000-8000-000000000001','BJ-SELECTED',false),
    ('20000000-0000-4000-8000-000000000002','BJ-SELECTED',false);
  insert into public.unit_photos(id_set,position,storage_path,public_url) values
    ('10000000-0000-4000-8000-000000000001',1,'draft/one','https://sentinel.test/draft-1.webp'),
    ('10000000-0000-4000-8000-000000000001',2,'draft/two','https://sentinel.test/draft-2.webp'),
    ('20000000-0000-4000-8000-000000000002',4,'selected/four','https://catalog.test/4.webp'),
    ('20000000-0000-4000-8000-000000000002',2,'selected/two','https://catalog.test/2.webp'),
    ('20000000-0000-4000-8000-000000000002',1,'selected/one','https://catalog.test/1.webp'),
    ('20000000-0000-4000-8000-000000000002',3,'selected/three','https://catalog.test/3.webp');
  update public.unit_photo_sets set is_selected=true where id_set='20000000-0000-4000-8000-000000000002';
`);
await db.exec(await readFile(selectedCatalogUrl, "utf8"));

const identity = await db.query(`
  select p.proname, pg_get_function_identity_arguments(p.oid) as args,
    pg_get_function_result(p.oid) as result, p.prosecdef,
    p.proconfig, p.provolatile,
    has_function_privilege('anon', p.oid, 'EXECUTE') as anon_execute,
    has_function_privilege('authenticated', p.oid, 'EXECUTE') as authenticated_execute
  from pg_proc p join pg_namespace n on n.oid=p.pronamespace
  where n.nspname='public' and p.proname in ('get_catalog_units','get_catalog_unit')
  order by p.proname, args
`);
assert.equal(identity.rows.length, 2, "must not create overloads");
assert.deepEqual(identity.rows.map(({ proname, args }) => [proname, args]), [["get_catalog_unit", "p_id_unit text"], ["get_catalog_units", ""]]);
for (const row of identity.rows) {
  assert.equal(row.prosecdef, true);
  assert.deepEqual(row.proconfig, ["search_path=\"\""]);
  assert.equal(row.provolatile, "s");
  assert.equal(row.anon_execute, true);
  assert.equal(row.authenticated_execute, true);
}
assert.equal(identity.rows[0].result, "TABLE(id_unit text, brand text, model text, spek_saat_ini text, kondisi_fungsi text, harga_listing numeric, foto_url text[], status text, tanggal_masuk date)");
assert.equal(identity.rows[1].result, "TABLE(id_unit text, brand text, model text, spek_saat_ini text, kondisi_fungsi text, harga_listing numeric, foto_url text[], updated_at timestamp with time zone)");

const list = await db.query("select * from public.get_catalog_units()");
assert.deepEqual(list.fields.map(({ name, dataTypeID }) => [name, dataTypeID]), [["id_unit",25],["brand",25],["model",25],["spek_saat_ini",25],["kondisi_fungsi",25],["harga_listing",1700],["foto_url",1009],["updated_at",1184]]);
assert.deepEqual(list.rows.map(({ id_unit }) => id_unit), ["BJ-SELECTED", "BJ-GRANDFATHERED"]);
assert.deepEqual(list.rows[0].foto_url, ["https://catalog.test/1.webp","https://catalog.test/2.webp","https://catalog.test/3.webp","https://catalog.test/4.webp"]);
assert.equal(list.rows[1].foto_url, null);
assert.doesNotMatch(JSON.stringify(list.rows), /sentinel|draft|storage_path|id_set|id_photo|is_selected/);

const detail = await db.query("select * from public.get_catalog_unit('BJ-SELECTED')");
assert.equal(detail.rows.length, 1);
assert.deepEqual(detail.rows[0].foto_url, list.rows[0].foto_url);
const hiddenDetail = await db.query("select * from public.get_catalog_unit('BJ-READY')");
assert.equal(hiddenDetail.rows.length, 0, "non-Listed units are unavailable to the public detail RPC");
const missingDetail = await db.query("select * from public.get_catalog_unit('UNKNOWN')");
assert.equal(missingDetail.rows.length, 0);

await db.exec(photoSetsSql);
await db.exec(await readFile(selectedCatalogUrl, "utf8"));
const replay = await db.query("select foto_url from public.get_catalog_unit('BJ-SELECTED')");
assert.deepEqual(replay.rows[0].foto_url, list.rows[0].foto_url);

console.log(JSON.stringify({
  contract: identity.rows,
  listFields: list.fields.map(({ name, dataTypeID }) => ({ name, dataTypeID })),
  listRows: list.rows,
  detailRows: detail.rows,
  nonListedDetailRows: hiddenDetail.rows,
  replayRows: replay.rows,
}, null, 2));
console.log("catalog selected photo-set contract passed");
