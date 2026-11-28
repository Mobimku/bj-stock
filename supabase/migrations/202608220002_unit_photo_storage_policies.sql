-- Harden direct Storage mutation: public bucket reads remain public; only Admin/Owner may mutate.
do $$
declare pol record;
begin
  for pol in select policyname from pg_policies where schemaname='storage' and tablename='objects' and (policyname like '%unit-photos%' or policyname like '%unit photos%') loop
    execute format('drop policy if exists %I on storage.objects', pol.policyname);
  end loop;
end $$;

create policy "unit-photos-authenticated-select" on storage.objects for select to authenticated
using (bucket_id='unit-photos');
create policy "unit-photos-manager-insert" on storage.objects for insert to authenticated
with check (bucket_id='unit-photos' and coalesce(auth.jwt()->'app_metadata'->>'role','') in ('admin','owner'));
create policy "unit-photos-manager-update" on storage.objects for update to authenticated
using (bucket_id='unit-photos' and coalesce(auth.jwt()->'app_metadata'->>'role','') in ('admin','owner'))
with check (bucket_id='unit-photos' and coalesce(auth.jwt()->'app_metadata'->>'role','') in ('admin','owner'));
create policy "unit-photos-manager-delete" on storage.objects for delete to authenticated
using (bucket_id='unit-photos' and coalesce(auth.jwt()->'app_metadata'->>'role','') in ('admin','owner'));
