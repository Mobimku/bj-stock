-- ============================================================
-- Finance Module — Fase 5
-- Tables, RLS, seed, helper functions, integration triggers & RPCs
-- ============================================================

-- ============================================================
-- 1. Finance Tables (SPEC §3.1)
-- ============================================================

create table public.finance_accounts (
  id_account uuid primary key default gen_random_uuid(),
  nama text not null,
  tipe text not null check (tipe in ('Kas','Bank','E-Wallet')),
  is_active boolean not null default true,
  created_at timestamptz not null default now()
);

create table public.finance_transactions (
  id_transaksi uuid primary key default gen_random_uuid(),
  tanggal date not null default current_date,
  arah text not null check (arah in ('Masuk','Keluar')),
  kategori text not null check (kategori in (
    'Pembelian Unit','Pembelian Part','Biaya Upgrade Eksternal',
    'Penjualan Unit','Pendapatan Servis','Operasional',
    'Modal Disetor','Retur Unit','Retur Servis','Lainnya'
  )),
  id_account uuid not null references public.finance_accounts(id_account),
  jumlah numeric not null check (jumlah > 0),
  source_module text not null check (source_module in ('Stock','BankStock','Sales','Servis','Manual','Retur')),
  source_type text,
  source_id text,
  source_event_key text unique,
  is_reversal boolean not null default false,
  reversal_of uuid references public.finance_transactions(id_transaksi),
  catatan text,
  created_by uuid,
  created_at timestamptz not null default now()
);

create table public.returns (
  id_retur uuid primary key default gen_random_uuid(),
  source_type text not null check (source_type in ('Sales','Servis')),
  source_id text not null,
  alasan text not null,
  jumlah_refund numeric not null check (jumlah_refund >= 0),
  status text not null default 'Diproses' check (status in ('Diproses','Selesai','Ditolak')),
  tanggal date not null default current_date,
  created_by uuid,
  created_at timestamptz not null default now()
);

create table public.receivables (
  id_receivable uuid primary key default gen_random_uuid(),
  source_type text not null check (source_type in ('Sales','Servis')),
  source_id text not null,
  id_customer uuid references public.customers(id_customer),
  total_tagihan numeric not null check (total_tagihan > 0),
  total_dibayar numeric not null default 0 check (total_dibayar >= 0),
  jatuh_tempo date,
  status text not null default 'Belum Lunas'
    check (status in ('Belum Lunas','Lunas','Dibatalkan')),
  unique (source_type, source_id)
);

create table public.finance_payments (
  id_payment uuid primary key default gen_random_uuid(),
  id_receivable uuid not null references public.receivables(id_receivable),
  id_transaksi uuid not null unique references public.finance_transactions(id_transaksi),
  jumlah numeric not null check (jumlah > 0),
  tanggal date not null default current_date,
  created_at timestamptz not null default now()
);

create unique index finance_transactions_one_reversal
on public.finance_transactions (reversal_of)
where is_reversal = true;

create unique index returns_one_completed_per_source
on public.returns (source_type, source_id)
where status = 'Selesai';

-- Restock event log — each row is a unique restock for idempotent finance tracking
create table public.bank_stock_restock (
  id_restock uuid primary key default gen_random_uuid(),
  id_part text not null references public.bank_stock(id_part),
  qty_added integer not null check (qty_added > 0),
  modal_per_unit numeric not null check (modal_per_unit > 0),
  created_at timestamptz not null default now()
);

-- ============================================================
-- 2. RLS — only admin can access finance tables
-- ============================================================

alter table public.finance_accounts enable row level security;
alter table public.finance_transactions enable row level security;
alter table public.returns enable row level security;
alter table public.receivables enable row level security;
alter table public.finance_payments enable row level security;
alter table public.bank_stock_restock enable row level security;

grant select on
  public.finance_accounts,
  public.finance_transactions,
  public.returns,
  public.receivables,
  public.finance_payments,
  public.bank_stock_restock
to authenticated;

create policy "admins manage finance_accounts"
on public.finance_accounts for all to authenticated
using (public.current_user_role() = 'admin')
with check (public.current_user_role() = 'admin');

create policy "admins manage finance_transactions"
on public.finance_transactions for all to authenticated
using (public.current_user_role() = 'admin')
with check (public.current_user_role() = 'admin');

create policy "admins manage returns"
on public.returns for all to authenticated
using (public.current_user_role() = 'admin')
with check (public.current_user_role() = 'admin');

create policy "admins manage receivables"
on public.receivables for all to authenticated
using (public.current_user_role() = 'admin')
with check (public.current_user_role() = 'admin');

create policy "admins manage finance_payments"
on public.finance_payments for all to authenticated
using (public.current_user_role() = 'admin')
with check (public.current_user_role() = 'admin');

create policy "admins manage bank_stock_restock"
on public.bank_stock_restock for all to authenticated
using (public.current_user_role() = 'admin')
with check (public.current_user_role() = 'admin');

-- Teknisi has no matching policy → RLS denies all access (SPEC §3.1 pt.11)

-- ============================================================
-- 3. Seed Default Accounts
-- ============================================================

insert into public.finance_accounts (nama, tipe) values ('Kas Toko', 'Kas');
insert into public.finance_accounts (nama, tipe) values ('Bank Utama', 'Bank');

-- ============================================================
-- 4. Finance Immutability — no UPDATE/DELETE on transactions
-- ============================================================

create function public.protect_finance_transactions()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'Transaksi keuangan tidak dapat diubah; gunakan reversal';
end;
$$;

create trigger protect_finance_transactions
before update or delete on public.finance_transactions
for each row execute function public.protect_finance_transactions();

-- ============================================================
-- 5. Helper: resolve account by name
-- ============================================================

create function public.resolve_account_id(p_nama text)
returns uuid
language sql
stable
set search_path = ''
as $$
  select id_account from public.finance_accounts where nama = p_nama and is_active = true limit 1
$$;

revoke all on function public.resolve_account_id(text) from public;
grant execute on function public.resolve_account_id(text) to authenticated;

-- ============================================================
-- 6. Helper: idempotent finance transaction inserter
-- ============================================================

create function public.record_finance_txn(
  p_arah text,
  p_kategori text,
  p_id_account uuid,
  p_jumlah numeric,
  p_source_module text,
  p_source_type text default null,
  p_source_id text default null,
  p_source_event_key text default null,
  p_catatan text default null,
  p_tanggal date default current_date
)
returns public.finance_transactions
language plpgsql
security definer
set search_path = ''
as $$
declare
  txn public.finance_transactions;
begin
  insert into public.finance_transactions (
    tanggal, arah, kategori, id_account, jumlah,
    source_module, source_type, source_id, source_event_key, catatan
  ) values (
    p_tanggal, p_arah, p_kategori, p_id_account, p_jumlah,
    p_source_module, p_source_type, p_source_id, p_source_event_key, p_catatan
  )
  on conflict (source_event_key) do nothing
  returning * into txn;

  if txn.id_transaksi is null and p_source_event_key is not null then
    select * into txn
    from public.finance_transactions
    where source_event_key = p_source_event_key;

    if txn.arah is distinct from p_arah
      or txn.kategori is distinct from p_kategori
      or txn.id_account is distinct from p_id_account
      or txn.jumlah is distinct from p_jumlah
      or txn.source_module is distinct from p_source_module
      or txn.source_type is distinct from p_source_type
      or txn.source_id is distinct from p_source_id
      or txn.tanggal is distinct from p_tanggal then
      raise exception 'Event Finance sudah tercatat dengan data berbeda';
    end if;
  end if;

  return txn;
end;
$$;

revoke all on function public.record_finance_txn(text, text, uuid, numeric, text, text, text, text, text, date) from public;

-- ============================================================
-- 7. Modify enforce_unit_status_transition — allow returns flow
-- ============================================================

create or replace function public.enforce_unit_status_transition()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.status = old.status then
    new.updated_at := now();
    return new;
  end if;

  if (old.status = 'Masuk' and new.status = 'QC')
    or (old.status = 'QC' and new.status = 'Ready')
    or (old.status = 'Ready' and new.status = 'Listed')
    or (old.status = 'Terjual' and new.status = 'Ready'
      and current_setting('app.returns_flow', true) = 'on')
    or (old.status in ('Ready', 'Listed') and new.status = 'Terjual'
      and current_setting('app.sales_flow', true) = 'on') then
    new.updated_at := now();
    return new;
  end if;

  raise exception 'Transisi status unit dari % ke % tidak diizinkan', old.status, new.status;
end;
$$;

-- ============================================================
-- 8. Unit Purchase — AFTER INSERT trigger on units
-- ============================================================

create function public.journal_unit_purchase()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  kas_id uuid;
begin
  if new.modal_awal > 0 then
    select id_account into kas_id from public.finance_accounts where nama = 'Kas Toko' limit 1;
    perform public.record_finance_txn(
      'Keluar', 'Pembelian Unit', kas_id, new.modal_awal,
      'Stock', 'Unit', new.id_unit, 'unit-purchase:' || new.id_unit
    );
  end if;
  return new;
end;
$$;

create trigger journal_unit_purchase
after insert on public.units
for each row execute function public.journal_unit_purchase();

-- ============================================================
-- 9. Bank Stock Restock — log + trigger
-- ============================================================

create function public.journal_part_restock()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  kas_id uuid;
  total_cost numeric;
begin
  select id_account into kas_id from public.finance_accounts where nama = 'Kas Toko' limit 1;
  total_cost := new.qty_added * new.modal_per_unit;
  perform public.record_finance_txn(
    'Keluar', 'Pembelian Part', kas_id, total_cost,
    'BankStock', 'Part', new.id_part, 'part-restock:' || new.id_restock::text
  );
  return new;
end;
$$;

create trigger journal_part_restock
after insert on public.bank_stock_restock
for each row execute function public.journal_part_restock();

-- Modify create_bank_part to log restock
create or replace function public.create_bank_part(
  p_jenis_part text,
  p_kondisi text,
  p_stock_qty integer,
  p_modal_per_unit numeric,
  p_sumber text
)
returns public.bank_stock
language plpgsql
security definer
set search_path = ''
as $$
declare
  part_code text := regexp_replace(upper(split_part(btrim(p_jenis_part), ' ', 1)), '[^A-Z0-9]', '', 'g');
  next_number integer;
  new_part public.bank_stock;
begin
  if public.current_user_role() is distinct from 'admin' then
    raise exception 'Hanya admin yang dapat menambah part';
  end if;
  if part_code = '' then
    raise exception 'Jenis part harus memuat huruf atau angka';
  end if;

  perform pg_advisory_xact_lock(hashtext('part:' || part_code));

  select coalesce(max((regexp_match(id_part, '([0-9]+)$'))[1]::integer), 0) + 1
  into next_number
  from public.bank_stock
  where id_part like 'BS-' || part_code || '-%';

  if next_number > 999 then
    raise exception 'Nomor part sudah mencapai batas 999';
  end if;

  insert into public.bank_stock (
    id_part, jenis_part, kondisi, stock_qty, modal_per_unit, sumber
  ) values (
    'BS-' || part_code || '-' || lpad(next_number::text, 3, '0'),
    btrim(p_jenis_part), p_kondisi, p_stock_qty, p_modal_per_unit,
    nullif(btrim(p_sumber), '')
  )
  returning * into new_part;

  if p_stock_qty > 0 then
    insert into public.bank_stock_restock (id_part, qty_added, modal_per_unit)
    values (new_part.id_part, p_stock_qty, p_modal_per_unit);
  end if;

  return new_part;
end;
$$;

-- Modify update_bank_part to log restock
create or replace function public.update_bank_part(
  p_id_part text,
  p_jenis_part text,
  p_kondisi text,
  p_stock_addition integer,
  p_modal_per_unit numeric,
  p_sumber text
)
returns public.bank_stock
language plpgsql
security definer
set search_path = ''
as $$
declare
  updated_part public.bank_stock;
begin
  if public.current_user_role() is distinct from 'admin' then
    raise exception 'Hanya admin yang dapat mengubah part';
  end if;
  if p_stock_addition < 0 then
    raise exception 'Jumlah restock tidak boleh negatif';
  end if;

  update public.bank_stock
  set jenis_part = btrim(p_jenis_part),
      kondisi = p_kondisi,
      stock_qty = stock_qty + p_stock_addition,
      modal_per_unit = p_modal_per_unit,
      sumber = nullif(btrim(p_sumber), '')
  where id_part = p_id_part
  returning * into updated_part;

  if not found then
    raise exception using errcode = 'P0002', message = 'Part tidak ditemukan';
  end if;

  if p_stock_addition > 0 then
    insert into public.bank_stock_restock (id_part, qty_added, modal_per_unit)
    values (p_id_part, p_stock_addition, p_modal_per_unit);
  end if;

  return updated_part;
end;
$$;

-- ============================================================
-- 10. External Upgrade — journal insert/update/delete corrections
-- ============================================================

create function public.journal_external_upgrade()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  kas_id uuid;
  active_txn public.finance_transactions;
begin
  if tg_op = 'UPDATE'
    and new.id_part is not distinct from old.id_part
    and new.biaya is not distinct from old.biaya then
    return new;
  end if;

  if tg_op in ('UPDATE', 'DELETE') and old.id_part is null and old.biaya > 0 then
    select ft.* into active_txn
    from public.finance_transactions ft
    where ft.source_module = 'Stock'
      and ft.source_type = 'UpgradeLog'
      and ft.source_id = old.id_log::text
      and ft.is_reversal = false
      and not exists (
        select 1 from public.finance_transactions reversal
        where reversal.reversal_of = ft.id_transaksi and reversal.is_reversal = true
      )
    order by ft.created_at desc
    limit 1
    for update;

    if found then
      insert into public.finance_transactions (
        arah, kategori, id_account, jumlah,
        source_module, source_type, source_id, catatan,
        is_reversal, reversal_of
      ) values (
        case when active_txn.arah = 'Masuk' then 'Keluar' else 'Masuk' end,
        active_txn.kategori, active_txn.id_account, active_txn.jumlah,
        active_txn.source_module, active_txn.source_type, active_txn.source_id,
        'Koreksi biaya upgrade eksternal', true, active_txn.id_transaksi
      );
    end if;
  end if;

  if tg_op in ('INSERT', 'UPDATE') and new.id_part is null and new.biaya > 0 then
    select id_account into kas_id from public.finance_accounts where nama = 'Kas Toko' limit 1;
    perform public.record_finance_txn(
      'Keluar', 'Biaya Upgrade Eksternal', kas_id, new.biaya,
      'Stock', 'UpgradeLog', new.id_log::text,
      case
        when tg_op = 'INSERT' then 'upgrade:' || new.id_log::text
        else 'upgrade-correction:' || new.id_log::text || ':' || gen_random_uuid()::text
      end
    );
  end if;
  return coalesce(new, old);
end;
$$;

create trigger journal_external_upgrade
after insert or update or delete on public.upgrade_log
for each row execute function public.journal_external_upgrade();

-- ============================================================
-- 11. Modify complete_sale — add finance + receivable
-- ============================================================

create or replace function public.complete_sale()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  kas_id uuid;
  bank_id uuid;
begin
  perform set_config('app.sales_flow', 'on', true);
  update public.units set status = 'Terjual' where id_unit = new.id_unit;
  perform set_config('app.sales_flow', 'off', true);

  insert into public.warranty (id_unit, tanggal_mulai, tanggal_berakhir)
  values (
    new.id_unit, new.tanggal_transaksi,
    new.tanggal_transaksi + new.durasi_garansi_hari
  );

  if new.metode_bayar in ('Tunai', 'Transfer') then
    select id_account into kas_id from public.finance_accounts where nama = 'Kas Toko' limit 1;
    select id_account into bank_id from public.finance_accounts where nama = 'Bank Utama' limit 1;
    perform public.record_finance_txn(
      'Masuk', 'Penjualan Unit',
      case when new.metode_bayar = 'Tunai' then kas_id else bank_id end,
      new.harga_jual, 'Sales', 'SalesInvoice', new.id_invoice,
      'sale:' || new.id_invoice
    );
  elsif new.metode_bayar = 'Cicilan' then
    insert into public.receivables (source_type, source_id, id_customer, total_tagihan)
    values ('Sales', new.id_invoice, new.id_customer, new.harga_jual);
  end if;

  return new;
end;
$$;

-- ============================================================
-- 12. Payment RPCs — sales & service
-- ============================================================

create function public.record_sale_payment(
  p_id_invoice text,
  p_jumlah numeric,
  p_event_key text,
  p_id_account uuid default null
)
returns public.finance_payments
language plpgsql
security definer
set search_path = ''
as $$
declare
  rec_id uuid;
  txn_id uuid;
  sale_record public.sales;
  account_id uuid;
  payment public.finance_payments;
  event_key text;
begin
  if public.current_user_role() is distinct from 'admin' then
    raise exception 'Hanya admin yang dapat mencatat pembayaran';
  end if;
  if p_jumlah <= 0 then
    raise exception 'Jumlah pembayaran harus lebih dari 0';
  end if;
  if nullif(btrim(p_event_key), '') is null then
    raise exception 'Event key pembayaran wajib diisi';
  end if;

  select * into sale_record from public.sales where id_invoice = p_id_invoice for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'Invoice tidak ditemukan';
  end if;
  if sale_record.metode_bayar <> 'Cicilan' then
    raise exception 'Pembayaran tambahan hanya untuk penjualan Cicilan';
  end if;

  account_id := coalesce(p_id_account, (
    select id_account from public.finance_accounts where nama = 'Kas Toko' limit 1
  ));
  event_key := 'sale-payment:' || btrim(p_event_key);

  select fp.* into payment
  from public.finance_payments fp
  join public.finance_transactions ft on ft.id_transaksi = fp.id_transaksi
  where ft.source_event_key = event_key;
  if found then
    if exists (
      select 1 from public.finance_transactions ft
      where ft.source_event_key = event_key
        and (ft.source_id is distinct from p_id_invoice
          or ft.jumlah is distinct from p_jumlah
          or ft.id_account is distinct from account_id)
    ) then
      raise exception 'Event pembayaran sudah dipakai dengan data berbeda';
    end if;
    return payment;
  end if;

  select id_receivable into rec_id
  from public.receivables
  where source_type = 'Sales' and source_id = p_id_invoice
  for update;

  if not found then
    insert into public.receivables (source_type, source_id, id_customer, total_tagihan)
    values ('Sales', p_id_invoice, sale_record.id_customer, sale_record.harga_jual)
    returning id_receivable into rec_id;
  end if;

  if (select total_dibayar + p_jumlah > total_tagihan
      from public.receivables where id_receivable = rec_id) then
    raise exception 'Pembayaran melebihi sisa tagihan';
  end if;

  txn_id := (
    select id_transaksi from public.record_finance_txn(
      'Masuk', 'Penjualan Unit', account_id, p_jumlah,
      'Sales', 'Payment', p_id_invoice,
      event_key
    )
  );

  insert into public.finance_payments (id_receivable, id_transaksi, jumlah)
  values (rec_id, txn_id, p_jumlah)
  returning * into payment;

  update public.receivables
  set total_dibayar = total_dibayar + p_jumlah,
      status = case when total_dibayar + p_jumlah >= total_tagihan then 'Lunas' else 'Belum Lunas' end
  where id_receivable = rec_id;

  return payment;
end;
$$;

create function public.record_service_payment(
  p_id_servis text,
  p_jumlah numeric,
  p_event_key text,
  p_id_account uuid default null
)
returns public.finance_payments
language plpgsql
security definer
set search_path = ''
as $$
declare
  rec_id uuid;
  txn_id uuid;
  service_record public.service_orders;
  account_id uuid;
  payment public.finance_payments;
  event_key text;
begin
  if public.current_user_role() is distinct from 'admin' then
    raise exception 'Hanya admin yang dapat mencatat pembayaran servis';
  end if;
  if p_jumlah <= 0 then
    raise exception 'Jumlah pembayaran harus lebih dari 0';
  end if;
  if nullif(btrim(p_event_key), '') is null then
    raise exception 'Event key pembayaran servis wajib diisi';
  end if;

  select * into service_record from public.service_orders where id_servis = p_id_servis for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'Order servis tidak ditemukan';
  end if;

  account_id := coalesce(p_id_account, (
    select id_account from public.finance_accounts where nama = 'Kas Toko' limit 1
  ));
  event_key := 'service-payment:' || btrim(p_event_key);

  select fp.* into payment
  from public.finance_payments fp
  join public.finance_transactions ft on ft.id_transaksi = fp.id_transaksi
  where ft.source_event_key = event_key;
  if found then
    if exists (
      select 1 from public.finance_transactions ft
      where ft.source_event_key = event_key
        and (ft.source_id is distinct from p_id_servis
          or ft.jumlah is distinct from p_jumlah
          or ft.id_account is distinct from account_id)
    ) then
      raise exception 'Event pembayaran servis sudah dipakai dengan data berbeda';
    end if;
    return payment;
  end if;

  select id_receivable into rec_id
  from public.receivables
  where source_type = 'Servis' and source_id = p_id_servis
  for update;

  if not found then
    insert into public.receivables (source_type, source_id, id_customer, total_tagihan)
    values ('Servis', p_id_servis, service_record.id_customer, service_record.total_biaya)
    returning id_receivable into rec_id;
  end if;

  if (select total_dibayar + p_jumlah > total_tagihan
      from public.receivables where id_receivable = rec_id) then
    raise exception 'Pembayaran melebihi sisa tagihan';
  end if;

  txn_id := (
    select id_transaksi from public.record_finance_txn(
      'Masuk', 'Pendapatan Servis', account_id, p_jumlah,
      'Servis', 'Payment', p_id_servis,
      event_key
    )
  );

  insert into public.finance_payments (id_receivable, id_transaksi, jumlah)
  values (rec_id, txn_id, p_jumlah)
  returning * into payment;

  update public.receivables
  set total_dibayar = total_dibayar + p_jumlah,
      status = case when total_dibayar + p_jumlah >= total_tagihan then 'Lunas' else 'Belum Lunas' end
  where id_receivable = rec_id;

  return payment;
end;
$$;

-- ============================================================
-- 13. Manual RPCs — Operasional & Modal Disetor
-- ============================================================

create function public.record_opex(
  p_jumlah numeric,
  p_catatan text,
  p_tanggal date default current_date,
  p_id_account uuid default null
)
returns public.finance_transactions
language plpgsql
security definer
set search_path = ''
as $$
declare
  account_id uuid;
begin
  if public.current_user_role() is distinct from 'admin' then
    raise exception 'Hanya admin yang dapat mencatat biaya operasional';
  end if;
  if p_jumlah <= 0 then
    raise exception 'Jumlah harus lebih dari 0';
  end if;
  if nullif(btrim(p_catatan), '') is null then
    raise exception 'Catatan wajib diisi untuk biaya operasional';
  end if;
  if p_tanggal is null then
    raise exception 'Tanggal wajib diisi';
  end if;

  account_id := coalesce(p_id_account, (
    select id_account from public.finance_accounts where nama = 'Kas Toko' limit 1
  ));

  return public.record_finance_txn(
    'Keluar', 'Operasional', account_id, p_jumlah,
    'Manual', null, null, null, btrim(p_catatan), p_tanggal
  );
end;
$$;

create function public.record_modal_disetor(
  p_jumlah numeric,
  p_catatan text,
  p_tanggal date default current_date,
  p_id_account uuid default null
)
returns public.finance_transactions
language plpgsql
security definer
set search_path = ''
as $$
declare
  account_id uuid;
begin
  if public.current_user_role() is distinct from 'admin' then
    raise exception 'Hanya admin yang dapat mencatat modal disetor';
  end if;
  if p_jumlah <= 0 then
    raise exception 'Jumlah harus lebih dari 0';
  end if;
  if p_tanggal is null then
    raise exception 'Tanggal wajib diisi';
  end if;

  account_id := coalesce(p_id_account, (
    select id_account from public.finance_accounts where nama = 'Kas Toko' limit 1
  ));

  return public.record_finance_txn(
    'Masuk', 'Modal Disetor', account_id, p_jumlah,
    'Manual', null, null, null,
    coalesce(nullif(btrim(p_catatan), ''), 'Setoran modal'), p_tanggal
  );
end;
$$;

-- ============================================================
-- 14. Reversal RPC
-- ============================================================

create function public.reverse_transaction(
  p_id_transaksi uuid,
  p_catatan text default null
)
returns public.finance_transactions
language plpgsql
security definer
set search_path = ''
as $$
declare
  original public.finance_transactions;
  reversal public.finance_transactions;
  payment_receivable_id uuid;
  payment_amount numeric;
begin
  if public.current_user_role() is distinct from 'admin' then
    raise exception 'Hanya admin yang dapat melakukan reversal';
  end if;

  select * into original
  from public.finance_transactions
  where id_transaksi = p_id_transaksi
  for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'Transaksi tidak ditemukan';
  end if;
  if original.is_reversal then
    raise exception 'Tidak dapat reversal terhadap transaksi reversal';
  end if;

  perform 1 from public.finance_transactions
  where reversal_of = p_id_transaksi and is_reversal = true;
  if found then
    raise exception 'Transaksi ini sudah di-reversal';
  end if;

  insert into public.finance_transactions (
    arah, kategori, id_account, jumlah,
    source_module, source_type, source_id, catatan,
    is_reversal, reversal_of
  ) values (
    case when original.arah = 'Masuk' then 'Keluar' else 'Masuk' end,
    original.kategori, original.id_account, original.jumlah,
    original.source_module, original.source_type, original.source_id,
    coalesce(nullif(btrim(p_catatan), ''), 'Reversal: ' || original.kategori),
    true, p_id_transaksi
  )
  returning * into reversal;

  select fp.id_receivable, fp.jumlah
  into payment_receivable_id, payment_amount
  from public.finance_payments fp
  where fp.id_transaksi = original.id_transaksi;

  if found then
    update public.receivables
    set total_dibayar = greatest(total_dibayar - payment_amount, 0),
        status = case
          when greatest(total_dibayar - payment_amount, 0) >= total_tagihan then 'Lunas'
          else 'Belum Lunas'
        end
    where id_receivable = payment_receivable_id;
  end if;

  return reversal;
end;
$$;

-- ============================================================
-- 15. Process Return — atomic: returns + finance + unit revert + warranty
-- ============================================================

create function public.process_return(
  p_source_type text,
  p_source_id text,
  p_alasan text,
  p_jumlah_refund numeric,
  p_id_account uuid default null
)
returns public.returns
language plpgsql
security definer
set search_path = ''
as $$
declare
  refund_account_id uuid;
  retur_record public.returns;
  sale_unit_id text;
  invoice_total numeric;
  received_total numeric;
  account_count integer;
begin
  if public.current_user_role() is distinct from 'admin' then
    raise exception 'Hanya admin yang dapat memproses retur';
  end if;
  if nullif(btrim(p_alasan), '') is null then
    raise exception 'Alasan retur wajib diisi';
  end if;
  if p_jumlah_refund <= 0 then
    raise exception 'Jumlah refund harus lebih dari 0';
  end if;

  -- Validate source exists and get reference amount
  if p_source_type = 'Sales' then
    select id_unit, harga_jual into sale_unit_id, invoice_total
    from public.sales where id_invoice = p_source_id for update;
    if not found then
      raise exception using errcode = 'P0002', message = 'Invoice penjualan tidak ditemukan';
    end if;
    select
      coalesce(sum(case when arah = 'Masuk' then jumlah else -jumlah end), 0),
      count(distinct id_account)
    into received_total, account_count
    from public.finance_transactions
    where kategori = 'Penjualan Unit'
      and source_id = p_source_id;
  elsif p_source_type = 'Servis' then
    select total_biaya into invoice_total
    from public.service_orders where id_servis = p_source_id for update;
    if not found then
      raise exception using errcode = 'P0002', message = 'Order servis tidak ditemukan';
    end if;
    select
      coalesce(sum(case when arah = 'Masuk' then jumlah else -jumlah end), 0),
      count(distinct id_account)
    into received_total, account_count
    from public.finance_transactions
    where kategori = 'Pendapatan Servis'
      and source_id = p_source_id;
  else
    raise exception 'Tipe sumber retur tidak valid';
  end if;

  if exists (
    select 1 from public.returns
    where source_type = p_source_type and source_id = p_source_id and status = 'Selesai'
  ) then
    raise exception 'Sumber transaksi ini sudah diretur';
  end if;
  if p_jumlah_refund > least(invoice_total, received_total) then
    raise exception 'Refund tidak boleh melebihi pembayaran yang diterima';
  end if;

  refund_account_id := p_id_account;
  if refund_account_id is null then
    if account_count <> 1 then
      raise exception 'Pilih akun refund untuk transaksi dengan beberapa akun pembayaran';
    end if;
    select id_account into refund_account_id
    from public.finance_transactions
    where kategori = case when p_source_type = 'Sales' then 'Penjualan Unit' else 'Pendapatan Servis' end
      and source_id = p_source_id
      and arah = 'Masuk'
    order by created_at desc
    limit 1;
  end if;
  if not exists (
    select 1 from public.finance_accounts
    where id_account = refund_account_id and is_active = true
  ) then
    raise exception 'Akun refund tidak valid';
  end if;

  -- Create return record
  insert into public.returns (source_type, source_id, alasan, jumlah_refund, status)
  values (p_source_type, p_source_id, btrim(p_alasan), p_jumlah_refund, 'Selesai')
  returning * into retur_record;

  -- Finance: record refund as cash outflow
  perform public.record_finance_txn(
    'Keluar',
    case when p_source_type = 'Sales' then 'Retur Unit' else 'Retur Servis' end,
    refund_account_id, p_jumlah_refund,
    'Retur', p_source_type, retur_record.id_retur::text,
    'return:' || retur_record.id_retur::text
  );

  -- For unit returns: revert status + close warranty
  if p_source_type = 'Sales' and sale_unit_id is not null then
    perform set_config('app.returns_flow', 'on', true);
    update public.units set status = 'Ready' where id_unit = sale_unit_id;
    perform set_config('app.returns_flow', 'off', true);

    update public.warranty
    set status = 'Habis'
    where id_unit = sale_unit_id and status = 'Aktif';
  end if;

  return retur_record;
end;
$$;

-- ============================================================
-- 16. Finance Reports
-- ============================================================

create function public.get_cash_flow(
  p_start_date date,
  p_end_date date
)
returns table (
  id_transaksi uuid,
  tanggal date,
  arah text,
  kategori text,
  akun text,
  jumlah numeric,
  catatan text,
  saldo numeric,
  is_reversal boolean,
  reversed boolean
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if public.current_user_role() is distinct from 'admin' then
    raise exception 'Hanya admin yang dapat melihat laporan Finance';
  end if;
  if p_start_date is null or p_end_date is null or p_start_date > p_end_date then
    raise exception 'Periode laporan tidak valid';
  end if;

  return query
  select flow.id_transaksi, flow.tanggal, flow.arah, flow.kategori, flow.akun,
    flow.jumlah, flow.catatan, flow.saldo, flow.is_reversal, flow.reversed
  from (
    select ft.id_transaksi, ft.tanggal, ft.arah, ft.kategori, fa.nama as akun,
      ft.jumlah, ft.catatan, ft.created_at, ft.is_reversal,
      exists (
        select 1 from public.finance_transactions reversal
        where reversal.reversal_of = ft.id_transaksi and reversal.is_reversal = true
      ) as reversed,
      sum(case when ft.arah = 'Masuk' then ft.jumlah else -ft.jumlah end)
        over (order by ft.tanggal, ft.created_at, ft.id_transaksi) as saldo
    from public.finance_transactions ft
    join public.finance_accounts fa on fa.id_account = ft.id_account
    where ft.tanggal between p_start_date and p_end_date
  ) flow
  order by flow.tanggal desc, flow.created_at desc;
end;
$$;

create function public.get_receivables()
returns table (
  source_type text,
  source_id text,
  customer text,
  total_tagihan numeric,
  total_dibayar numeric,
  sisa_tagihan numeric,
  jatuh_tempo date,
  status text,
  umur_hari integer
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if public.current_user_role() is distinct from 'admin' then
    raise exception 'Hanya admin yang dapat melihat laporan Finance';
  end if;

  return query
  select r.source_type, r.source_id, c.nama,
    r.total_tagihan, r.total_dibayar,
    greatest(r.total_tagihan - r.total_dibayar, 0),
    r.jatuh_tempo, r.status,
    case
      when r.status = 'Belum Lunas' and r.jatuh_tempo is not null
        then greatest(current_date - r.jatuh_tempo, 0)
      else 0
    end
  from public.receivables r
  left join public.customers c on c.id_customer = r.id_customer
  order by r.status, r.jatuh_tempo nulls last, r.source_id;
end;
$$;

create function public.get_profit_loss(
  p_start_date date,
  p_end_date date
)
returns table (
  pendapatan_sales numeric,
  pendapatan_servis numeric,
  retur numeric,
  hpp_unit numeric,
  biaya_part_servis numeric,
  operasional numeric,
  laba_bersih numeric
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if public.current_user_role() is distinct from 'admin' then
    raise exception 'Hanya admin yang dapat melihat laporan Finance';
  end if;
  if p_start_date is null or p_end_date is null or p_start_date > p_end_date then
    raise exception 'Periode laporan tidak valid';
  end if;

  return query
  with totals as (
    select
      coalesce((select sum(s.harga_jual) from public.sales s
        where s.tanggal_transaksi between p_start_date and p_end_date), 0) as sales_revenue,
      coalesce((select sum(so.total_biaya) from public.service_orders so
        where so.status = 'Diambil'
          and so.tanggal_diambil between p_start_date and p_end_date), 0) as service_revenue,
      coalesce((select sum(r.jumlah_refund) from public.returns r
        where r.status = 'Selesai' and r.tanggal between p_start_date and p_end_date), 0) as return_total,
      coalesce((select sum(s.harga_jual - s.margin) from public.sales s
        where s.tanggal_transaksi between p_start_date and p_end_date
          and not exists (
            select 1 from public.returns r
            where r.source_type = 'Sales' and r.source_id = s.id_invoice and r.status = 'Selesai'
          )), 0) as unit_cost,
      coalesce((select sum(so.biaya_part) from public.service_orders so
        where so.status = 'Diambil'
          and so.tanggal_diambil between p_start_date and p_end_date), 0) as service_part_cost,
      coalesce((select sum(case when ft.arah = 'Keluar' then ft.jumlah else -ft.jumlah end)
        from public.finance_transactions ft
        where ft.kategori = 'Operasional'
          and ft.tanggal between p_start_date and p_end_date), 0) as operating_cost
  )
  select sales_revenue, service_revenue, return_total, unit_cost,
    service_part_cost, operating_cost,
    sales_revenue + service_revenue - return_total - unit_cost - service_part_cost - operating_cost
  from totals;
end;
$$;

-- ============================================================
-- 17. Revokes & Grants for new RPCs
-- ============================================================

revoke all on function public.journal_unit_purchase() from public;
revoke all on function public.journal_part_restock() from public;
revoke all on function public.journal_external_upgrade() from public;
revoke all on function public.protect_finance_transactions() from public;

revoke all on function public.record_sale_payment(text, numeric, text, uuid) from public;
revoke all on function public.record_service_payment(text, numeric, text, uuid) from public;
revoke all on function public.record_opex(numeric, text, date, uuid) from public;
revoke all on function public.record_modal_disetor(numeric, text, date, uuid) from public;
revoke all on function public.reverse_transaction(uuid, text) from public;
revoke all on function public.process_return(text, text, text, numeric, uuid) from public;
revoke all on function public.get_cash_flow(date, date) from public;
revoke all on function public.get_receivables() from public;
revoke all on function public.get_profit_loss(date, date) from public;

grant execute on function public.record_sale_payment(text, numeric, text, uuid) to authenticated;
grant execute on function public.record_service_payment(text, numeric, text, uuid) to authenticated;
grant execute on function public.record_opex(numeric, text, date, uuid) to authenticated;
grant execute on function public.record_modal_disetor(numeric, text, date, uuid) to authenticated;
grant execute on function public.reverse_transaction(uuid, text) to authenticated;
grant execute on function public.process_return(text, text, text, numeric, uuid) to authenticated;
grant execute on function public.get_cash_flow(date, date) to authenticated;
grant execute on function public.get_receivables() to authenticated;
grant execute on function public.get_profit_loss(date, date) to authenticated;
