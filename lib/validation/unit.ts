import { z } from "zod";

const optionalText = z.string().trim().max(2000).transform((value) => value || null);

export const unitKinds = ["Stok", "Reseller"] as const;
export const unitKindSchema = z.enum(unitKinds);

export const unitStatuses = ["Masuk", "QC", "Ready", "Listed", "Dipesan", "Terjual", "Selesai", "Delisted"] as const;
export const unitStatusSchema = z.enum(unitStatuses);

export const unitSchema = z.object({
  brand: z
    .string()
    .trim()
    .min(1, "Brand wajib diisi.")
    .max(50)
    .regex(/[a-z0-9]/i, "Brand harus memuat huruf atau angka."),
  model: z.string().trim().max(100).transform((value) => value || null),
  serialNumber: z.string().trim().max(100).transform((value) => value || null),
  initialSpecs: optionalText,
  physicalCondition: z.enum(["A", "B", "C"]),
  functionalCondition: optionalText,
  purchaseSource: z.string().trim().max(200).transform((value) => value || null),
  initialCapital: z.coerce.number().positive("Modal awal wajib lebih dari 0."),
  entryDate: z.iso.date(),
});

export const resellerUnitSchema = z.object({
  kind: z.literal("Reseller"),
  sourceCode: z.literal("optimus-admin"),
  sourceProductId: z.string().trim().regex(/^\d+$/, "Source product ID wajib berupa angka."),
  sourceRetailerId: z.string().trim().max(100).transform((value) => value || null),
  brand: z.string().trim().min(1, "Brand wajib diisi.").max(50),
  model: z.string().trim().max(100).transform((value) => value || null),
  title: z.string().trim().min(1, "Judul wajib diisi.").max(200),
  initialSpecs: optionalText,
  listPrice: z.coerce.number().positive("Harga sumber wajib lebih dari 0."),
  salePrice: z.union([
    z.coerce.number().positive("Harga promo wajib lebih dari 0."),
    z.literal("").transform(() => null),
    z.null(),
  ]).optional().transform((value) => value ?? null),
});

export const createUnitInputSchema = z.discriminatedUnion("kind", [
  unitSchema.extend({ kind: z.literal("Stok") }),
  resellerUnitSchema,
]);

export type UnitInput = z.infer<typeof unitSchema>;

const unitListBaseRowSchema = z.object({
  id_unit: z.string(),
  jenis_unit: unitKindSchema.default("Stok"),
  brand: z.string(),
  model: z.string().nullable(),
  status: unitStatusSchema,
  total_modal: z.union([z.number(), z.string()]).nullable(),
  harga_listing: z.union([z.number(), z.string()]).nullable(),
  tanggal_masuk: z.string(),
  created_at: z.string(),
});

export const unitListRowSchema = unitListBaseRowSchema.extend({
  selected_photo_url: z.url().nullable(),
  photo_remediation_required: z.boolean(),
});
export const unitListSchema = z.array(unitListRowSchema);

const photoThumbnailRowSchema = z.object({
  id_unit: z.string(),
  is_selected: z.boolean(),
  position: z.number().int().min(1).max(4),
  public_url: z.url(),
});

export function buildUnitListRows(unitsInput: unknown, photosInput: unknown) {
  const units = z.array(unitListBaseRowSchema).parse(unitsInput);
  const photos = z.array(photoThumbnailRowSchema).parse(photosInput);
  const selectedPhotos = photos.filter((photo) => photo.is_selected && photo.position === 1);
  const selectedUnitIds = selectedPhotos.map((photo) => photo.id_unit);
  if (new Set(selectedUnitIds).size !== selectedUnitIds.length) {
    throw new Error("Unit has duplicate selected thumbnails.");
  }
  const photoByUnit = new Map(selectedPhotos.map((photo) => [photo.id_unit, photo.public_url]));
  return unitListSchema.parse(units.map((unit) => ({
    ...unit,
    selected_photo_url: photoByUnit.get(unit.id_unit) ?? null,
    photo_remediation_required: unit.status === "Listed" && !photoByUnit.has(unit.id_unit),
  })));
}

const unitPhotoSchema = z.object({
  id_photo: z.string().uuid(),
  id_set: z.string().uuid(),
  position: z.number().int().min(1).max(4),
  storage_path: z.string().trim().min(1),
  public_url: z.url(),
  content_type: z.string().nullable(),
  byte_size: z.union([z.number(), z.string()]).nullable(),
  checksum: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});

const unitPhotoSetRowSchema = z.object({
  id_set: z.string().uuid(),
  id_unit: z.string(),
  display_ordinal: z.coerce.number().finite().int().positive(),
  is_selected: z.boolean(),
  created_at: z.string(),
  updated_at: z.string(),
  unit_photos: z.array(unitPhotoSchema),
});

export const unitPhotoSetSchema = unitPhotoSetRowSchema.omit({ unit_photos: true }).extend({
  photos: z.array(unitPhotoSchema),
  photo_count: z.number().int().min(0).max(4),
  is_complete: z.boolean(),
});
export const unitPhotoSetsSchema = z.array(unitPhotoSetSchema);

export function buildUnitPhotoSets(idUnit: string, input: unknown) {
  const rows = z.array(unitPhotoSetRowSchema).parse(input);
  const seenOrdinals = new Set<string>();
  const sets = rows.map((row) => {
    if (row.id_unit !== idUnit) throw new Error("Photo set belongs to another unit.");
    const ordinal = String(row.display_ordinal);
    if (seenOrdinals.has(ordinal)) throw new Error("Duplicate photo-set ordinal.");
    seenOrdinals.add(ordinal);
    if (row.unit_photos.some((photo) => photo.id_set !== row.id_set)) {
      throw new Error("Photo belongs to another set.");
    }
    // Supabase nested ORDER BY is unreliable for some PostgREST versions; sort
    // defensively so production reads don't flake on row order.
    const sortedPhotos = [...row.unit_photos].sort((left, right) => left.position - right.position);
    const positions = sortedPhotos.map((photo) => photo.position);
    if (new Set(positions).size !== positions.length) throw new Error("Duplicate photo position.");
    if (positions.some((position) => position < 1 || position > 4)) throw new Error("Photo position out of range.");
    if (positions.some((position, index) => position !== index + 1)) {
      throw new Error("Photo positions must be unique and ordered.");
    }
    return {
      ...row,
      unit_photos: sortedPhotos,
      photos: sortedPhotos,
      photo_count: sortedPhotos.length,
      is_complete: sortedPhotos.length === 4,
    };
  });
  sets.sort((left, right) => Number(left.display_ordinal) - Number(right.display_ordinal));
  return unitPhotoSetsSchema.parse(sets);
}

export const unitDetailSchema = z.object({
  id_unit: z.string(),
  jenis_unit: unitKindSchema.default("Stok"),
  brand: z.string(),
  model: z.string().nullable(),
  judul: z.string().nullable().optional(),
  serial_number: z.string().nullable(),
  spek_awal: z.string().nullable(),
  spek_saat_ini: z.string().nullable(),
  kondisi_fisik: z.enum(["A", "B", "C"]).nullable(),
  kondisi_fungsi: z.string().nullable(),
  sumber_beli: z.string().nullable(),
  modal_awal: z.union([z.number(), z.string()]).nullable(),
  total_modal: z.union([z.number(), z.string()]).nullable(),
  harga_listing: z.union([z.number(), z.string()]).nullable(),
  status: unitStatusSchema,
  tanggal_masuk: z.string(),
  photo_sets: unitPhotoSetsSchema,
  qr_payload: z.string().nullable(),
  delist_jenis: z.enum(["rusak", "retur_supplier", "salah_input", "hilang"]).nullable().optional(),
  delist_alasan: z.string().nullable().optional(),
  delist_tanggal: z.string().nullable().optional(),
}).superRefine((value, context) => {
  if (value.jenis_unit === "Stok" && (value.modal_awal === null || value.total_modal === null)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["modal_awal"], message: "Stok unit requires modal." });
  }
});

export const upgradeHistorySchema = z.array(
  z.object({
    id_log: z.string().uuid(),
    id_part: z.string().nullable(),
    jenis: z.enum(["part", "service", "downgrade"]),
    biaya: z.union([z.number(), z.string()]),
    spek_setelah: z.string().nullable(),
    tanggal: z.string(),
    catatan: z.string().nullable(),
  }),
);

export const specHistorySchema = z.array(
  z.object({
    id_history: z.string().uuid(),
    id_unit: z.string(),
    spek_saat_ini: z.string().nullable(),
    kondisi_fisik: z.enum(["A", "B", "C"]).nullable(),
    kondisi_fungsi: z.string().nullable(),
    changed_by: z.string().uuid().nullable(),
    changed_at: z.string(),
    catatan: z.string().nullable(),
  }),
);
