import type { SupabaseClient } from "@supabase/supabase-js";
import { calculateUnitPrice, normalizeNameKey, parseAmountNumber } from "../../../../lib/normalize";

// ---------------------------------------------------------------------------
// Kontrola cien podľa databázy: rovnaký produkt (rovnaký name_key) v TEJ ISTEJ
// krajine — najprv v tom istom obchode (posledná akcia), inak medián ostatných
// obchodov krajiny. Porovnáva sa cena za jednotku (kg / l / ks), takže iná
// gramáž nevadí. Záznamy toho istého letáku (rovnaký obchod + rovnaký dátum
// od) sa nepočítajú — inak by sa leták „overoval" sám sebou.
//
// Nič sa tu neopravuje — len sa vrátia podozrivé položky (napr. Jacobs 29,99
// namiesto 299,90 Kč). O oprave rozhodne druhé čítanie strany a zákazník.
// ---------------------------------------------------------------------------

export const PRICE_HIGH_RATIO = Number(process.env.PRICE_HIGH_RATIO || 2.5);
export const PRICE_LOW_RATIO = Number(process.env.PRICE_LOW_RATIO || 0.4);

type Row = { name_key: string; shop: string; price_sale: string; amount: string; unit: string; date_from: string };

export type PriceRef = {
  /** cena za jednotku z databázy */
  refUnit: number;
  /** čitateľný popis pre editor, napr. „naposledy v tomto obchode 299,90 (1 kg)" */
  refText: string;
  sameShop: boolean;
};

type Cand = { u: number; b: string; size: number; day: number; same: boolean; r: Row };

const base = (unit: string) => {
  const u = (unit || "").toLowerCase();
  if (u === "g" || u === "kg") return "w";
  if (u === "ml" || u === "l") return "v";
  if (u === "ks") return "p";
  return "";
};

// množstvo v základnej jednotke (g / ml / ks) — na porovnanie veľkosti balenia
const sizeOf = (amount: string, unit: string) => {
  const n = parseAmountNumber(amount);
  const u = (unit || "").toLowerCase();
  if (!Number.isFinite(n) || n <= 0) return NaN;
  return u === "kg" || u === "l" ? n * 1000 : n;
};

const num = (s: string) => {
  const n = parseFloat(String(s || "").replace(",", "."));
  return Number.isFinite(n) ? n : NaN;
};

const dayNum = (s: string) => {
  const m = String(s || "").match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
  return m ? Date.UTC(Number(m[3]), Number(m[2]) - 1, Number(m[1])) / 864e5 : -1e9;
};

export function unitPriceOf(price: string, amount: string, unit: string): number {
  const u = calculateUnitPrice(price, amount, unit);
  return u ? num(u) : NaN;
}

// Porovnáva sa len s cenou z posledných ~4 mesiacov (sezónne ovocie a
// zelenina majú v lete inú cenu) a s podobne veľkým balením (0,5 l voda je
// za liter drahšia ako 1,5 l — to nie je chyba).
const MAX_AGE_DAYS = Number(process.env.PRICE_REF_MAX_AGE_DAYS || 120);
const MAX_SIZE_RATIO = 2.5;

export type PriceRefs = Map<string, Cand[]>;

/** Načíta kandidátov na porovnanie pre názvy z letáku (len pár stoviek riadkov). */
export async function loadPriceRefs(
  db: SupabaseClient,
  country: string,
  shop: string,
  flyerDateFrom: string,
  names: string[],
): Promise<PriceRefs> {
  const keys = [...new Set(names.map((n) => normalizeNameKey(n)).filter(Boolean))];
  const rows: Row[] = [];
  for (let i = 0; i < keys.length; i += 80) {
    const { data, error } = await db
      .from("master_products_v2")
      .select("name_key, shop, price_sale, amount, unit, date_from")
      .eq("country", country)
      .in("name_key", keys.slice(i, i + 80))
      .limit(2000);
    if (error) throw error;
    rows.push(...((data as Row[]) || []));
  }
  const now = dayNum(flyerDateFrom) > 0 ? dayNum(flyerDateFrom) : Date.now() / 864e5;
  const out: PriceRefs = new Map();
  for (const r of rows) {
    const day = dayNum(r.date_from);
    // ten istý leták (aj s posunutým „od" o pár dní) sa nepočíta
    if (shop && r.shop === shop && flyerDateFrom && Math.abs(day - dayNum(flyerDateFrom)) <= 3) continue;
    if (now - day > MAX_AGE_DAYS) continue;
    const u = unitPriceOf(r.price_sale, r.amount, r.unit);
    const b = base(r.unit);
    const size = sizeOf(r.amount, r.unit);
    if (!Number.isFinite(u) || u <= 0 || !b || !Number.isFinite(size)) continue;
    const arr = out.get(r.name_key) || [];
    arr.push({ u, b, size, day, same: r.shop === shop, r });
    out.set(r.name_key, arr);
  }
  return out;
}

/** Pomer ceny za jednotku k referencii, alebo null ak sa nedá porovnať. */
export function priceRatio(
  item: { name: string; price_sale: string; amount: string; unit: string },
  refs: PriceRefs,
): { ratio: number; ref: PriceRef } | null {
  const list = refs.get(normalizeNameKey(item.name));
  if (!list?.length) return null;
  const b = base(item.unit);
  const size = sizeOf(item.amount, item.unit);
  const u = unitPriceOf(item.price_sale, item.amount, item.unit);
  if (!b || !Number.isFinite(size) || !Number.isFinite(u) || u <= 0) return null;
  const similar = list.filter(
    (c) => c.b === b && Math.max(c.size, size) / Math.min(c.size, size) <= MAX_SIZE_RATIO,
  );
  const same = similar.filter((c) => c.same).sort((a, z) => z.day - a.day)[0];
  if (same) {
    return {
      ratio: u / same.u,
      ref: {
        refUnit: same.u,
        sameShop: true,
        refText: `naposledy v tomto obchode ${same.r.price_sale} (${same.r.amount} ${same.r.unit}, od ${same.r.date_from})`,
      },
    };
  }
  const others = similar.filter((c) => !c.same).sort((a, z) => a.u - z.u);
  if (others.length < 2) return null; // jeden cudzí záznam je slabý dôkaz
  const med = others[Math.floor(others.length / 2)];
  return {
    ratio: u / med.u,
    ref: {
      refUnit: med.u,
      sameShop: false,
      refText: `v iných obchodoch krajiny zvyčajne ${med.r.price_sale} (${med.r.amount} ${med.r.unit})`,
    },
  };
}

export const isSuspicious = (ratio: number) => ratio >= PRICE_HIGH_RATIO || ratio <= PRICE_LOW_RATIO;

// ─── Záloha: bežná cena za kg/l/ks v zaradení (keď produkt nemá históriu) ───
// Počíta databáza (funkcia cap_placement_unit_medians) → pár desiatok kB.
// Rozptyl v zaradení je veľký (lacné vs. prémiové víno), preto len hrubé
// chyby: 6× a viac (napr. 14,90 namiesto 149,90).
export type PlacementMedians = Map<string, number>;
export const PLACEMENT_HIGH_RATIO = Number(process.env.PRICE_PLACEMENT_HIGH_RATIO || 6);
export const PLACEMENT_LOW_RATIO = 1 / PLACEMENT_HIGH_RATIO;

export async function loadPlacementMedians(db: SupabaseClient, country: string): Promise<PlacementMedians> {
  const out: PlacementMedians = new Map();
  const { data, error } = await db.rpc("cap_placement_unit_medians", { p_country: country });
  if (error) throw error;
  for (const r of (data as { placement: string; subcategory: string | null; base: string; med: number; n: number }[]) || []) {
    const med = Number(r.med);
    if (!(med > 0)) continue;
    out.set(`${r.placement}|${r.subcategory || ""}|${r.base}`, med);
    // bez podkategórie: len ak je kľúč jednoznačný (prvý výskyt vyhrá, druhý zmaže)
    const k = `${r.placement}||${r.base}`;
    if (out.has(k) && out.get(k) !== med) out.set(k, NaN);
    else out.set(k, med);
  }
  return out;
}

export function placementRatio(
  item: { price_sale: string; amount: string; unit: string },
  placement: string,
  subcategory: string,
  medians: PlacementMedians,
): { ratio: number; ref: PriceRef } | null {
  if (!placement) return null;
  const b = base(item.unit);
  const u = unitPriceOf(item.price_sale, item.amount, item.unit);
  if (!b || !Number.isFinite(u) || u <= 0) return null;
  const med = medians.get(`${placement}|${subcategory || ""}|${b}`) ?? medians.get(`${placement}||${b}`);
  if (!med || !Number.isFinite(med)) return null;
  const unitLabel = b === "w" ? "kg" : b === "v" ? "l" : "ks";
  return {
    ratio: u / med,
    ref: {
      refUnit: med,
      sameShop: false,
      refText: `bežná cena v tomto zaradení ${med.toFixed(2).replace(".", ",")} za ${unitLabel}`,
    },
  };
}

export const isPlacementSuspicious = (ratio: number) => ratio >= PLACEMENT_HIGH_RATIO || ratio <= PLACEMENT_LOW_RATIO;
