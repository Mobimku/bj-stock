-- Forward-only corrective migration for the service-cancellation release.
--
-- Problem: 202608160001_service_cancel_contract.sql added an AFTER DELETE
-- trigger (restore_service_part_stock) that increments bank_stock by 1 per
-- deleted service_part_log row. Live production ALREADY has
-- adjust_service_part_stock (AFTER INSERT OR DELETE OR UPDATE) which restores
-- +1 on DELETE. With both triggers, cancelling a service with part logs
-- restored stock twice.
--
-- Fix: drop the redundant trigger/function. adjust_service_part_stock stays
-- the single canonical restock path; prepare_service_part_log and
-- recalculate_service_part_cost are untouched.

drop trigger if exists restore_service_part_stock on public.service_part_log;
drop function if exists public.restore_service_part_stock();
