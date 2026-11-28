-- Todo 7 hardening: require_photo_manager() wajib null-safe.
-- public.current_user_role() mengembalikan NULL untuk sesi authenticated tanpa
-- app_metadata.role, dan `NULL not in (...)` bernilai NULL sehingga guard lama
-- tidak pernah raise (fail-open) padahal seluruh RPC foto adalah security definer
-- dan melewati RLS. Selaras dengan pola null-safe require_admin_or_owner()
-- (202607260001) dan require_owner() (202607120010).
create or replace function public.require_photo_manager()
returns void language plpgsql security definer set search_path='' as $$
begin
  if coalesce(public.current_user_role(), '') not in ('admin','owner') then
    raise exception 'Hanya admin dan owner yang dapat mengelola foto unit';
  end if;
end $$;
