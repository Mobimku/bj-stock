import assert from "node:assert/strict";
import { canonicalUrl, createPhotoDb, expectReject, setActor } from "./unit-photo-sets-harness.mjs";

const mutationCases = [
  ["create", db => db.query("select public.create_unit_photo_set('ROLE')")],
  ["commit", db => db.query("select public.commit_unit_photo('ROLE',$1,1::smallint,'ROLE/p.webp','https://example.test/p.webp','image/webp',10,null)", [setId])],
  ["select", db => db.query("select public.select_unit_photo_set('ROLE',$1)", [setId])],
  ["clear", db => db.query("select public.clear_unit_photo_set_selection('ROLE')")],
  ["replace", db => db.query("select public.replace_unit_photo('ROLE',$1,1::smallint,'ROLE/r.webp','https://example.test/r.webp','image/webp',10,null)", [setId])],
  ["delete", db => db.query("select public.delete_unit_photo_set('ROLE',$1)", [setId])],
];

const db = await createPhotoDb();
await db.exec("insert into public.units(id_unit,status) values ('ROLE','Ready')");
await setActor(db, "owner");
const setId = (await db.query("select id_set from public.create_unit_photo_set('ROLE')")).rows[0].id_set;
for (let position = 1; position <= 4; position++) {
  const path = `ROLE/${setId}/${position}-${String(position).repeat(32)}.webp`;
  await db.query("select public.issue_unit_photo_upload('ROLE',$1,$2::smallint,$3,'image/webp',clock_timestamp()+interval '1 hour')", [setId, position, path]);
  await db.query("select public.commit_unit_photo('ROLE',$1,$2::smallint,$3,$4,'image/webp',10,null)", [setId, position, path, canonicalUrl(path)]);
}

for (const role of ["anon", "teknisi"]) {
  await setActor(db, role);
  for (const [name, mutate] of mutationCases) {
    await expectReject(mutate(db), role === "anon" ? /permission denied/i : /Hanya admin dan owner/i);
    assert.ok(name);
  }
}

// Sesi authenticated tanpa app_metadata.role: current_user_role() NULL wajib tetap ditolak.
// Guard lama memakai `NULL not in (...)` yang bernilai NULL, sehingga RPC security definer
// lolos tanpa role sama sekali dan melewati RLS.
await setActor(db, null);
for (const [name, mutate] of mutationCases) {
  await expectReject(mutate(db), /Hanya admin dan owner/i);
  assert.ok(name);
}

// Hitung sebagai owner: sesi tanpa role tidak dapat SELECT karena RLS, jadi count
// dari sesi tersebut tidak membuktikan apa pun soal mutasi.
await setActor(db, "owner");
const state = await db.query("select (select count(*)::int from public.unit_photo_sets where id_unit='ROLE') sets, (select count(*)::int from public.unit_photos p join public.unit_photo_sets s on s.id_set=p.id_set where s.id_unit='ROLE') photos");
assert.deepEqual(state.rows[0], { sets: 1, photos: 4 });

for (const role of ["admin", "owner"]) {
  await setActor(db, role);
  const created = await db.query("select (public.create_unit_photo_set('ROLE')).id_set");
  assert.ok(created.rows[0].id_set);
}

console.log("unit photo sets role tests passed");
await db.close();
