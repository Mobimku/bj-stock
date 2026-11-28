-- Restore canonical F-STK-04 after the owner patch changed argument names and status flow.
-- Also drop the 4-argument variant introduced by 202607120010_fase8_owner.sql; replaying from
-- scratch without this line fails with 42P13 (parameter rename p_alasan).
drop function if exists public.delist_unit(text, text, text, text);
drop function if exists public.delist_unit(text, text, text);

create function public.delist_unit(
  p_id_unit text,
  p_alasan text,
  p_jenis text
)
returns public.units
language plpgsql
security definer
set search_path = ''
as $$
declare
  unit_record public.units;
  fin_txn public.finance_transactions;
  active_service_count integer;
begin
  perform public.require_admin_or_owner();

  if nullif(btrim(p_alasan), '') is null then
    raise exception 'Alasan delist wajib diisi';
  end if;
  if p_jenis not in ('rusak', 'retur_supplier', 'salah_input', 'hilang') then
    raise exception 'Jenis delist tidak valid';
  end if;

  select * into unit_record
  from public.units
  where id_unit = p_id_unit
  for update;

  if not found then
    raise exception using errcode = 'P0002', message = 'Unit tidak ditemukan';
  end if;
  if unit_record.status not in ('Ready', 'Listed') then
    raise exception 'Hanya unit berstatus Ready atau Listed yang dapat delist';
  end if;

  select count(*) into active_service_count
  from public.service_orders
  where id_unit = p_id_unit
    and status in ('Diterima', 'Diagnosa', 'Dikerjakan');

  if active_service_count > 0 then
    raise exception 'Unit tidak dapat delist karena masih ada % service order aktif. Selesaikan atau batalkan servis terlebih dahulu.', active_service_count;
  end if;

  perform set_config('app.delist_flow', 'on', true);
  update public.units
  set status = 'Delisted',
      delist_jenis = p_jenis,
      delist_alasan = btrim(p_alasan),
      delist_tanggal = current_date
  where id_unit = p_id_unit
  returning * into unit_record;
  perform set_config('app.delist_flow', 'off', true);

  if p_jenis in ('retur_supplier', 'salah_input') then
    for fin_txn in
      select ft.*
      from public.finance_transactions ft
      where ft.source_module = 'Stock'
        and ft.source_id = p_id_unit
        and ft.is_reversal = false
        and not exists (
          select 1
          from public.finance_transactions rev
          where rev.reversal_of = ft.id_transaksi
            and rev.is_reversal = true
        )
    loop
      insert into public.finance_transactions (
        arah, kategori, id_account, jumlah,
        source_module, source_type, source_id, catatan,
        is_reversal, reversal_of
      ) values (
        case when fin_txn.arah = 'Masuk' then 'Keluar' else 'Masuk' end,
        fin_txn.kategori, fin_txn.id_account, fin_txn.jumlah,
        fin_txn.source_module, fin_txn.source_type, fin_txn.source_id,
        'Delist unit: ' || p_jenis || ' — ' || btrim(p_alasan),
        true, fin_txn.id_transaksi
      );
    end loop;
  end if;

  if p_jenis = 'salah_input' then
    delete from public.upgrade_log where id_unit = p_id_unit;
    delete from public.units where id_unit = p_id_unit;
    return null;
  end if;

  return unit_record;
end;
$$;

revoke all on function public.delist_unit(text, text, text) from public;
grant execute on function public.delist_unit(text, text, text) to authenticated;
