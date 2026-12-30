import { createClient } from "@supabase/supabase-js";

import { putFlyerObject, readFlyerText } from "./flyer-storage";

// ---------------------------------------------------------------------------
// Ako dlho držať leták na úložisku.
//
// Leták platí napr. týždeň, ale produkt z neho môže byť v akcii mesiac (akcia
// 1.–30. 11. v letáku 1.–7. 11.). Appka pri produkte ukazuje „Zobraziť
// v letáku" a otvorí leták, ktorého platnosť sedí so začiatkom akcie
// produktu. Keby sa leták po týždni zmazal, preklik by zmizol, hoci produkt
// je stále v akcii — a v novom letáku môže mať iný názov, takže tam ho
// nenájdeme.
//
// Preto si k letáku v index.json zapíšeme `keepUntil` = najneskorší koniec
// akcie produktu, ktorý na tento leták odkazuje (má „Strana letáka").
// Leták sa nemaže, kým nie je po `dateTo` AJ po `keepUntil`. Appka ho po
// `dateTo` medzi letákmi neukazuje, ale preklik z produktu naň funguje.
// ---------------------------------------------------------------------------

const BUCKET = "cap-data";

export type FlyerEntry = {
  id: string;
  pages: number;
  dateFrom: string | null;
  dateTo: string | null;
  uploadedAt: string;
  keepUntil?: string;
  /** Naplánované zverejnenie (ISO) — kým nenastane, leták je v `scheduled`. */
  publishAt?: string;
};

type PageRef = { from: string; to: string };

/** Dnešok v miestnom čase ako YYYY-MM-DD. */
export function todayIso(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
    d.getDate(),
  ).padStart(2, "0")}`;
}

/** „18.11.2026" → „2026-11-18" (aj ISO nechá tak). */
function toIso(value: unknown): string | null {
  const s = (value ?? "").toString().trim();
  const sk = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(s);
  if (sk) return `${sk[3]}-${sk[2].padStart(2, "0")}-${sk[1].padStart(2, "0")}`;
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  return null;
}

function collectRefs(node: unknown, today: string, out: PageRef[]): void {
  if (Array.isArray(node)) {
    for (const n of node) collectRefs(n, today, out);
    return;
  }
  if (!node || typeof node !== "object") return;
  const obj = node as Record<string, unknown>;
  const page = Number(obj["Strana letáka"]);
  if (page > 0) {
    const from = toIso(obj["Dátum akcie od"]);
    const to = toIso(obj["Dátum akcie do"]);
    if (from && to && to >= today) out.push({ from, to });
  }
  for (const v of Object.values(obj)) {
    if (v && typeof v === "object") collectRefs(v, today, out);
  }
}

/** Produkty obchodu, ktoré sú ešte v akcii a odkazujú na stranu letáka. */
async function activePageRefs(country: string, shop: string): Promise<PageRef[]> {
  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || "";
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
  if (!url || !key) throw new Error("Chýba SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY.");
  const supabase = createClient(url, key, { auth: { persistSession: false } });

  const basePath = `databazy/${country}`;
  const list = await supabase.storage
    .from(BUCKET)
    .list(basePath, { limit: 1000, search: shop });
  if (list.error) throw new Error(list.error.message);
  const nameRe = new RegExp(`^${shop.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(_\\d+)?\\.json$`);
  const files = (list.data ?? []).map((f) => f.name).filter((n) => nameRe.test(n));

  const today = todayIso();
  const refs: PageRef[] = [];
  for (const name of files) {
    const dl = await supabase.storage.from(BUCKET).download(`${basePath}/${name}`);
    if (dl.error || !dl.data) {
      // Nečitateľný slot — radšej chybu, než leták zmazať naslepo.
      throw new Error(`${name}: ${dl.error?.message ?? "nedá sa stiahnuť"}`);
    }
    try {
      collectRefs(JSON.parse(await dl.data.text()), today, refs);
    } catch {
      /* poškodený JSON appka aj tak nenačíta */
    }
  }
  return refs;
}

/**
 * Doplní každému letáku `keepUntil` podľa produktov, ktoré naň odkazujú.
 * Vráti true, keď sa niečo zmenilo. Pri chybe (nedostupná DB) vyhodí výnimku —
 * volajúci potom radšej nič nemaže.
 */
export async function annotateKeepUntil(
  country: string,
  shop: string,
  flyers: FlyerEntry[],
): Promise<boolean> {
  const refs = await activePageRefs(country, shop);
  let changed = false;
  for (const f of flyers) {
    let until: string | null = null;
    if (f.dateFrom && f.dateTo) {
      for (const r of refs) {
        if (r.from >= f.dateFrom && r.from <= f.dateTo && (!until || r.to > until)) {
          until = r.to;
        }
      }
    }
    // Len keď je to naozaj dlhšie ako platnosť letáka.
    const next = until && f.dateTo && until > f.dateTo ? until : undefined;
    if (next !== f.keepUntil) {
      changed = true;
      if (next) f.keepUntil = next;
      else delete f.keepUntil;
    }
  }
  return changed;
}

/** Je leták po platnosti A nikto naň už neodkazuje? */
export function isFlyerDone(f: FlyerEntry, today = todayIso()): boolean {
  if (!f.dateTo || f.dateTo >= today) return false;
  return !(f.keepUntil && f.keepUntil >= today);
}

/**
 * Po nahratí produktov obchodu prepočíta `keepUntil` v index.json letákov
 * (nič nemaže). Chyby len vráti ako text — nahratie produktov kvôli tomu
 * nesmie zlyhať.
 */
export async function refreshKeepUntil(country: string, shop: string): Promise<string | null> {
  try {
    const path = `letaky/${country}/${shop}/index.json`;
    const text = await readFlyerText(path);
    if (!text) return null;
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed?.flyers)) return null;
    const flyers = parsed.flyers as FlyerEntry[];
    if (!(await annotateKeepUntil(country, shop, flyers))) return null;
    await putFlyerObject(path, JSON.stringify({ ...parsed, flyers }, null, 2), "application/json");
    return null;
  } catch (e) {
    return `Leták ${country}/${shop}: ${e instanceof Error ? e.message : String(e)}`;
  }
}
