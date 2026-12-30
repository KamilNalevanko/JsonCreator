import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import {
  normalizeNameKey,
  normalizePrice,
  calculateUnitPrice, repairDateRange } from "../../../../lib/normalize";

interface AiItem {
  name: string;
  amount?: string;
  unit?: string;
  price_sale?: string;
  price_regular?: string;
  note?: string;
  date_from?: string;
  date_to?: string;
  categoryKey?: string;
  subcategoryKey?: string;
  placementKey?: string;
  /** Zaradenie zmenil človek v editore → má prednosť pred DB. */
  placementEdited?: boolean;
}

/* Pomocná fn: vráti novú hodnotu, ale ak je prázdna, ponechá starú z DB */
const mergeField = (aiValue: string, dbValue: string) =>
  aiValue || dbValue || "";

export async function POST(req: Request) {
  try {
    const supabaseUrl =
      process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
    const serviceRole = process.env.SUPABASE_SERVICE_ROLE_KEY;

    if (!supabaseUrl || !serviceRole) {
      return NextResponse.json(
        { ok: false, error: "Missing SUPABASE env (URL or SERVICE_ROLE_KEY)." },
        { status: 500 }
      );
    }

    const body = await req.json().catch(() => ({}));
    const country = (body?.country || "").toString().toLowerCase().trim();
    const shop = (body?.shop || "").toString().toLowerCase().trim();
    const items: AiItem[] = Array.isArray(body?.items) ? body.items : [];

    if (!["sk", "cz", "pl"].includes(country)) {
      return NextResponse.json(
        { ok: false, error: "Neplatná krajina. Použi sk/cz/pl." },
        { status: 400 }
      );
    }
    if (!shop) {
      return NextResponse.json(
        { ok: false, error: "Chýba názov obchodu." },
        { status: 400 }
      );
    }
    if (items.length === 0) {
      return NextResponse.json(
        { ok: false, error: "Žiadne položky na uloženie." },
        { status: 400 }
      );
    }

    const supabase = createClient(supabaseUrl, serviceRole, {
      auth: { persistSession: false },
    });

    const validItems = items.filter((item) => item.name?.trim());
    if (validItems.length === 0) {
      return NextResponse.json(
        { ok: false, error: "Žiadne platné položky (chýba názov)." },
        { status: 400 }
      );
    }

    // Načítaj existujúce záznamy z DB pre exact match (country + shop + name_key)
    const nameKeys = validItems.map((item) => normalizeNameKey(item.name));
    const { data: existingRows } = await supabase
      .from("master_products_v2")
      .select("name_key,name,category,subcategory,placement,amount,unit,price_regular,price_regular_unit,price_sale,price_sale_unit,info,date_from,date_to")
      .eq("country", country)
      .eq("shop", shop)
      .in("name_key", nameKeys);

    const allShopRowsList = existingRows || [];

    // Exact match mapa
    const existingMap = new Map(
      allShopRowsList.map((row) => [row.name_key as string, row])
    );

    // Voľná zhoda: názov, ktorý sa líši len pomlčkou/apostrofom/medzerami
    // („XL puding – granátové jablko" vs „XL puding - granátové jablko"),
    // je TEN ISTÝ produkt → aktualizuje sa existujúci riadok namiesto
    // vytvorenia duplicity. Kľúč z DB (name_key) sa zachová (strážny pes).
    const looseKey = (v: string) =>
      normalizeNameKey(v).replace(/[^\p{L}\p{N}%]+/gu, " ").trim();
    const missing = validItems.filter((it) => !existingMap.has(normalizeNameKey(it.name)));
    const looseMap = new Map<string, Record<string, string>>();
    if (missing.length) {
      for (let off = 0; off < 30000; off += 1000) {
        const { data: page } = await supabase
          .from("master_products_v2")
          .select("name_key,name,category,subcategory,placement,amount,unit,price_regular,price_regular_unit,price_sale,price_sale_unit,info,date_from,date_to")
          .eq("country", country)
          .eq("shop", shop)
          .range(off, off + 999);
        if (!page?.length) break;
        for (const row of page) {
          const k = looseKey(String(row.name || row.name_key || ""));
          if (k && !looseMap.has(k)) looseMap.set(k, row as Record<string, string>);
        }
        if (page.length < 1000) break;
      }
    }

    const records = validItems.map((item) => {
      const exactKey = normalizeNameKey(item.name);
      const loose = existingMap.has(exactKey) ? undefined : looseMap.get(looseKey(item.name));
      const nameKey = loose ? String(loose.name_key) : exactKey;
      const existing = existingMap.get(nameKey) || loose;
      const db = existing || {} as Record<string, string>;

      // Pre existujúce záznamy: zachovaj name/category/subcategory/placement z DB
      // Pre nové záznamy: použi AI hodnoty
      const resolvedNameKey = nameKey;
      // Názov = presne to, čo je v editore (aj zákazníkova oprava preklepu
      // alebo značky). Predtým sa pri známom produkte nechal starý názov z DB
      // a oprava sa do databázy nedostala (do appky áno).
      const resolvedName = item.name.trim() || db.name || "";
      // Ručná oprava v editore (placementEdited) VŽDY vyhrá — inak sa oprava
      // známeho produktu (napr. šunka zo šunkovej salámy) pri uložení tíško
      // vrátila na staré zaradenie z DB.
      const keepDb = existing && !(item.placementEdited && item.placementKey);
      const resolvedCategory = keepDb ? (db.category || item.categoryKey || "") : (item.categoryKey || "");
      const resolvedSubcategory = keepDb ? (db.subcategory || item.subcategoryKey || "") : (item.subcategoryKey || "");
      const resolvedPlacement = keepDb ? (db.placement || item.placementKey || "") : (item.placementKey || "");

      const resolvedAmount = mergeField(item.amount || "", db.amount || "");
      const resolvedUnit = mergeField(item.unit || "", db.unit || "");
      // Canonical comma-decimal prices so the DB never mixes "0.45" and "0,45".
      const resolvedPriceRegular = normalizePrice(
        mergeField(item.price_regular || "", db.price_regular || "")
      );
      const resolvedPriceSale = normalizePrice(
        mergeField(item.price_sale || "", db.price_sale || "")
      );

      return {
        country,
        shop,
        name: resolvedName,
        name_key: resolvedNameKey,
        category: resolvedCategory,
        subcategory: resolvedSubcategory,
        placement: resolvedPlacement,
        amount: resolvedAmount,
        unit: resolvedUnit,
        price_regular: resolvedPriceRegular,
        price_regular_unit: calculateUnitPrice(
          resolvedPriceRegular,
          resolvedAmount,
          resolvedUnit
        ),
        price_sale: resolvedPriceSale,
        price_sale_unit: calculateUnitPrice(
          resolvedPriceSale,
          resolvedAmount,
          resolvedUnit
        ),
        info: mergeField(item.note || "", db.info || ""),
        // Poistka: obrátený/zlý rok (prelom rokov) sa opraví aj pri uložení.
        ...(({ date_from, date_to }) => ({ date_from, date_to }))(
          repairDateRange(
            mergeField(item.date_from || "", db.date_from || ""),
            mergeField(item.date_to || "", db.date_to || ""),
          ),
        ),
        autoscrap: true,
      };
    });

    // Deduplikácia – PostgreSQL upsert nedokáže aktualizovať rovnaký riadok dvakrát
    const deduped = [
      ...new Map(records.map((r) => [r.name_key, r])).values(),
    ];

    const { error } = await supabase
      .from("master_products_v2")
      .upsert(deduped, { onConflict: "country,shop,name_key" });

    if (error) {
      return NextResponse.json(
        { ok: false, error: error.message },
        { status: 500 }
      );
    }

    return NextResponse.json({ ok: true, saved: deduped.length, merged: deduped });
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "Neznáma chyba";
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}
