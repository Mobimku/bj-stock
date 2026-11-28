import { NextResponse } from "next/server";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { createUnitInputSchema } from "@/lib/validation/unit";

export async function POST(request: Request) {
  try {
    const supabase = await createClient();
    const { data: authData } = await supabase.auth.getUser();

    if (!authData.user) {
      return NextResponse.json({ error: "Sesi login diperlukan." }, { status: 401 });
    }
    if (!["admin", "owner"].includes(authData.user.app_metadata.role)) {
      return NextResponse.json({ error: "Hanya admin dan owner yang dapat menambah unit." }, { status: 403 });
    }

    const raw = await request.json().catch(() => null);
    if (!raw) {
      return NextResponse.json({ error: "Format body tidak valid." }, { status: 400 });
    }

    const input = createUnitInputSchema.safeParse({
      kind: raw.kind === "Reseller" ? "Reseller" : "Stok",
      ...raw,
      initialCapital: raw.initialCapital ? Number(raw.initialCapital) : undefined,
      listPrice: raw.listPrice ? Number(raw.listPrice) : undefined,
      salePrice: raw.salePrice ? Number(raw.salePrice) : null,
    });

    if (!input.success) {
      return NextResponse.json(
        { error: input.error.issues[0]?.message ?? "Input unit tidak valid." },
        { status: 400 },
      );
    }

    const rpc = input.data.kind === "Reseller"
      ? supabase.rpc("create_reseller_unit", {
          p_source_code: input.data.sourceCode,
          p_source_product_id: input.data.sourceProductId,
          p_source_retailer_id: input.data.sourceRetailerId,
          p_brand: input.data.brand,
          p_model: input.data.model,
          p_judul: input.data.title,
          p_spek_saat_ini: input.data.initialSpecs,
          p_source_list_price: input.data.listPrice,
          p_source_sale_price: input.data.salePrice,
        })
      : supabase.rpc("create_unit", {
          p_brand: input.data.brand,
          p_model: input.data.model ?? null,
          p_serial_number: input.data.serialNumber ?? null,
          p_spek_awal: input.data.initialSpecs ?? null,
          p_kondisi_fisik: input.data.physicalCondition,
          p_kondisi_fungsi: input.data.functionalCondition ?? null,
          p_sumber_beli: input.data.purchaseSource ?? null,
          p_modal_awal: input.data.initialCapital,
          p_tanggal_masuk: input.data.entryDate,
        });

    const { data: unit, error: createError } = await rpc.single();

    const parsed = z.object({ id_unit: z.string() }).safeParse(unit);
    if (createError || !parsed.success) {
      const duplicate = createError?.code === "23505";
      return NextResponse.json(
        { error: duplicate ? "Serial number sudah terdaftar." : "Unit gagal disimpan." },
        { status: duplicate ? 400 : 500 },
      );
    }

    return NextResponse.json({ idUnit: parsed.data.id_unit }, { status: 201 });
  } catch (error) {
    console.error("POST /api/units failed", error);
    return NextResponse.json({ error: "Terjadi kesalahan server." }, { status: 500 });
  }
}