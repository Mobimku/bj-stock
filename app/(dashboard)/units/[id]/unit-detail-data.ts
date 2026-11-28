import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { buildUnitPhotoSets, unitDetailSchema, upgradeHistorySchema, specHistorySchema } from "@/lib/validation/unit";
import { bankPartSchema } from "@/lib/validation/bank-stock";

export type UnitDetailOk = {
  unit: z.infer<typeof unitDetailSchema>;
  upgrades: z.infer<typeof upgradeHistorySchema>;
  parts: z.infer<typeof bankPartSchema>[];
  specHistory: z.infer<typeof specHistorySchema>;
  isAdmin: boolean; isTeknisi: boolean; isOwner: boolean;
  activeReservationId: string | null;
  warnings: string[];
};

export type UnitDetailResult =
  | { status: "not-found" }
  | { status: "error"; message: string }
  | ({ status: "ok" } & UnitDetailOk);

export async function loadUnitDetailData(id: string): Promise<UnitDetailResult> {
  const supabase = await createClient();
  const [unitResult, historyResult, authResult, partsResult, specHistoryResult, reservationResult, photoSetsResult] = await Promise.all([
    supabase.from("units").select("id_unit, jenis_unit, judul, brand, model, serial_number, spek_awal, spek_saat_ini, kondisi_fisik, kondisi_fungsi, sumber_beli, modal_awal, total_modal, harga_listing, status, tanggal_masuk, qr_payload, delist_jenis, delist_alasan, delist_tanggal, source_code, source_product_id, source_availability, source_list_price, source_sale_price").eq("id_unit", id).maybeSingle(),
    supabase.from("upgrade_log").select("id_log, id_part, jenis, biaya, spek_setelah, tanggal, catatan").eq("id_unit", id).order("tanggal", { ascending: false }),
    supabase.auth.getUser(),
    supabase.from("bank_stock").select("*").gt("stock_qty", 0).order("jenis_part"),
    supabase.from("unit_spec_history").select("id_history, id_unit, spek_saat_ini, kondisi_fisik, kondisi_fungsi, changed_by, changed_at, catatan").eq("id_unit", id).order("changed_at", { ascending: false }),
    supabase.from("reservations").select("id_reservation").eq("id_unit", id).eq("status", "Dipesan").maybeSingle(),
    supabase.from("unit_photo_sets").select("id_set, id_unit, display_ordinal, is_selected, created_at, updated_at, unit_photos(id_photo, id_set, position, storage_path, public_url, content_type, byte_size, checksum, created_at, updated_at)").eq("id_unit", id).order("display_ordinal", { ascending: true }).order("position", { ascending: true, referencedTable: "unit_photos" }),
  ]);

  if (!unitResult.data && !unitResult.error) return { status: "not-found" };
  if (unitResult.error || historyResult.error || partsResult.error || specHistoryResult.error || photoSetsResult.error) {
    const detail = unitResult.error ? ` (Unit: ${unitResult.error.message})` : "";
    return { status: "error", message: `Detail unit gagal dimuat.${detail}` };
  }

  let photoSets: ReturnType<typeof buildUnitPhotoSets>;
  try {
    photoSets = buildUnitPhotoSets(id, photoSetsResult.data);
  } catch (error) {
    if (error instanceof Error) return { status: "error", message: "Format set foto unit tidak valid." };
    throw error;
  }
  const unit = unitDetailSchema.safeParse(unitResult.data ? { ...unitResult.data, photo_sets: photoSets } : null);
  const upgrades = upgradeHistorySchema.safeParse(historyResult.data);
  const parts = z.array(bankPartSchema).safeParse(partsResult.data);
  const specHistory = specHistorySchema.safeParse(specHistoryResult.data);

  if (!unit.success || !upgrades.success || !parts.success || !specHistory.success) {
    return { status: "error", message: "Format detail unit tidak valid." };
  }

  const isAdmin = ["admin", "owner"].includes(authResult.data.user?.app_metadata.role ?? "");
  const isTeknisi = authResult.data.user?.app_metadata.role === "teknisi";
  const isOwner = authResult.data.user?.app_metadata.role === "owner";

  const warnings: string[] = [];
  let activeReservationId: string | null = null;
  if (reservationResult.data && !reservationResult.error) {
    activeReservationId = reservationResult.data.id_reservation;
  } else if (reservationResult.error) {
    warnings.push("Data reservasi gagal dimuat.");
  }

  return {
    status: "ok",
    unit: unit.data,
    upgrades: upgrades.data,
    parts: parts.data,
    specHistory: specHistory.data,
    isAdmin, isTeknisi, isOwner,
    activeReservationId,
    warnings,
  };
}
