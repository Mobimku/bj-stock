-- Release-aware resale enforcement.
-- A unit may have multiple historical invoices, but only one unreleased
-- physical owner. Release is represented by a completed return or a sale
-- whose current physical unit has moved through warranty replacement.

drop index if exists public.sales_id_unit_active_unique;

create or replace function public.enforce_active_physical_unit_owner()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (
    select 1
    from public.sales existing
    left join lateral (
      select wr.replacement_unit_id
      from public.warranty_replacements wr
      where wr.id_invoice = existing.id_invoice
      order by wr.sequence_no desc
      limit 1
    ) latest on true
    where existing.id_invoice <> new.id_invoice
      and existing.status is distinct from 'Dibatalkan'
      and not exists (
        select 1
        from public.returns completed_return
        where completed_return.source_type = 'Sales'
          and completed_return.source_id = existing.id_invoice
          and completed_return.status = 'Selesai'
      )
      and coalesce(latest.replacement_unit_id, existing.id_unit) = new.id_unit
  ) then
    raise exception 'Unit sudah memiliki penjualan aktif' using errcode = '23505';
  end if;

  return new;
end;
$$;

 drop trigger if exists enforce_active_physical_unit_owner on public.sales;
 create trigger enforce_active_physical_unit_owner
   before insert on public.sales
   for each row execute function public.enforce_active_physical_unit_owner();
