import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";

export const migrationUrl = new URL("../migrations/202608220001_unit_photo_sets.sql", import.meta.url);
export const hardeningUrl = new URL("../migrations/202608220004_photo_set_f2_hardening.sql", import.meta.url);
export const roleGuardUrl = new URL("../migrations/202608220005_photo_manager_null_safe_role.sql", import.meta.url);
export const swapCleanupFixUrl = new URL("../migrations/202608220006_photo_set_swap_and_cleanup_fix.sql", import.meta.url);
export const publicBase = "https://project.supabase.test";
export const canonicalUrl = (path) => `${publicBase}/storage/v1/object/public/unit-photos/${path}`;

export async function createPhotoDb({ applyMigration = true, defaultRole = "owner" } = {}) {
  const db = new PGlite();
  await db.exec(`
    create role anon;
    create role authenticated;
    create schema auth;
    create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(current_setting('request.jwt.claims', true), '{}')::jsonb $$;
    create function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
    create function public.current_user_role() returns text language sql stable as $$ select coalesce(auth.jwt()->'app_metadata'->>'role', auth.jwt()->>'role') $$;
    grant usage on schema auth to anon, authenticated;
    grant execute on function auth.jwt() to anon, authenticated;
    create table public.app_settings (key text primary key, value text not null, updated_at timestamptz not null default now());
    insert into public.app_settings(key,value) values('unit_photo_public_base','${publicBase}');
    create table public.units (
      id_unit text primary key, brand text not null default 'Test', model text,
      modal_awal numeric not null default 1, total_modal numeric not null default 1,
      harga_listing numeric, status text not null default 'Masuk', foto_url text[],
      created_at timestamptz default now(), updated_at timestamptz default now()
    );
    create function public.enforce_unit_status_transition() returns trigger language plpgsql set search_path='' as $$
    begin
      if new.status = old.status then return new; end if;
      if (old.status='Masuk' and new.status='QC') or (old.status='QC' and new.status='Ready') or
         (old.status='Ready' and new.status='Listed') then return new; end if;
      raise exception 'Transisi status unit dari % ke % tidak diizinkan', old.status, new.status;
    end $$;
    create trigger enforce_unit_status_transition before update of status on public.units
      for each row execute function public.enforce_unit_status_transition();
  `);
  if (applyMigration) await applyPhotoMigration(db);
  // Guard RPC foto membaca app_metadata.role dari JWT. Tanpa claim default, seluruh
  // suite invariant/concurrency yang tidak memanggil setActor() akan ditolak oleh
  // require_photo_manager() yang sekarang null-safe. Role DB tetap superuser harness
  // agar test dapat menyiapkan fixture; hanya klaim JWT yang di-set di sini.
  if (defaultRole !== null) await setClaims(db, defaultRole);
  return db;
}

export async function applyPhotoMigration(db, { applyRoleGuard = true } = {}) {
  await db.exec(await readFile(migrationUrl, "utf8"));
  await db.exec(await readFile(hardeningUrl, "utf8"));
  if (applyRoleGuard) await db.exec(await readFile(roleGuardUrl, "utf8"));
  await db.exec(await readFile(swapCleanupFixUrl, "utf8"));
}

export async function expectReject(promise, pattern) {
  await assert.rejects(promise, pattern);
}

async function setClaims(db, role) {
  const claims = role === null ? {} : { app_metadata: { role } };
  await db.query("select set_config('request.jwt.claims', $1, false)", [JSON.stringify(claims)]);
}

export async function setActor(db, role) {
  await db.exec("reset role");
  await setClaims(db, role);
  await db.exec(role === "anon" ? "set role anon" : "set role authenticated");
}

export async function seedSet(db, unitId, count, selected = false, ordinal = 1) {
  const setId = `${ordinal.toString().padStart(8, "0")}-0000-4000-8000-${Buffer.from(unitId).toString("hex").padEnd(12, "0").slice(0, 12)}`;
  await db.query("insert into public.unit_photo_sets(id_set,id_unit,is_selected) values($1,$2,false)", [setId, unitId]);
  for (let position = 1; position <= count; position++) {
    await db.query("insert into public.unit_photos(id_set,position,storage_path,public_url) values($1,$2,$3,$4)", [setId, position, `${unitId}/${setId}/${position}-seed.webp`, `https://example.test/${unitId}/${position}.webp`]);
  }
  if (selected) await db.query("update public.unit_photo_sets set is_selected=true where id_set=$1", [setId]);
  return setId;
}
