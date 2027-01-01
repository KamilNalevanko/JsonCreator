import { createClient } from "@supabase/supabase-js";
import {
  getPlacementHistory,
  HISTORY_AUTO_MIN,
  HISTORY_AUTO_SHARE,
  HISTORY_SUGGEST_MIN,
  HISTORY_SUGGEST_SHARE,
  type PlacementHistory,
} from "./placementHistory";
import {
  loadPriceRefs,
  priceRatio,
  isSuspicious,
  loadPlacementMedians,
  placementRatio,
  isPlacementSuspicious,
  type PlacementMedians,
} from "./priceCheck";
import {
  pad2,
  fixFlyerYear,
  normalizeSkDate,
  normalizePrice,
  capitalizeFirst,
  repairDateRange,
  parseAmountNumber,
} from "../../../../lib/normalize";
import hierarchyData from "../../../../assets/hierarchia.json";
import { placementId, splitPlacementId } from "../../../../lib/placementId";
import { loadLearned, loadPlacementFixes, nameKey, type Learned } from "./learned";
import skLabels from "../../../../assets/langs/sk.json";
import czLabels from "../../../../assets/langs/cs.json";
import plLabels from "../../../../assets/langs/pl.json";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface Product {
  name: string;
  amount: string;
  unit: string;
  price_sale: string;
  price_regular: string;
  note: string;
  page?: number;
  placementKey?: string;
  food?: boolean;
  date_from?: string;
  date_to?: string;
  requires_card?: boolean;
  requires_coupon?: boolean;
  /** Akcia „N+M zadarmo" / „2. za polovicu", keď je vytlačená cena za 1 ks pred akciou. */
  multibuy?: string;
  /** cena za kus pri akcii, ak je VYTLAČENÁ („przy zakupie 3 – 2,66 zł") */
  deal_price?: string;
}

// Jednoznačné frázy „len s kartou / aplikáciou" (SK/CZ/PL) — rovnaké ako
// v appke (lib/loyalty/card_requirement.dart). `` nepozná diakritiku,
// preto hranice slov cez \p{L}.
const CARD_PHRASES: RegExp[] = [
  /lidl\s*plus/i,
  /kaufland\s*card/i,
  /club\s*card|clubcard/i,
  /moja\s*biedronka|moją\s*biedronką|moja\s*biedronką/i,
  /billa\s*club|jö\s*bonus/i,
  /albert\s*plus|moje\s*albert/i,
  /(^|[^\p{L}])s\s+(vernostn\p{L}*\s+)?kart(ou|ami)(?![\p{L}])/iu,
  /(^|[^\p{L}])s\s+(vernostn\p{L}*\s+)?(aplikáciou|aplikácii|aplikací|aplikaci)(?![\p{L}])/iu,
  /(^|[^\p{L}])(z\s+(kartą|aplikacją)|w\s+aplikacji)(?![\p{L}])/iu,
];
const COUPON_PHRASES: RegExp[] = [
  /(^|[^\p{L}])(kupón\p{L}*|kupon\p{L}*)(?![\p{L}])/iu,
];

interface ParsedResponse {
  meta?: {
    date_from?: string;
    date_to?: string;
  };
  products?: Product[];
}
const SHOP_PATTERNS: Array<{
  pattern: RegExp;
  shop: string;
  country?: string;
}> = [
  { pattern: /\bkaufland\b/i, shop: "kaufland" },
  { pattern: /\blidl\b/i, shop: "lidl" },
  { pattern: /\bbilla\b/i, shop: "billa" },
  { pattern: /\btesco\b/i, shop: "tesco-hypermarket" },
  { pattern: /\bcoop\s*jednota\b/i, shop: "coop-jednota" },
  { pattern: /\balbert\b/i, shop: "albert-hypermarket" },
  { pattern: /\bglobus\b/i, shop: "globus" },
  { pattern: /\bpenny\b/i, shop: "peny" },
  { pattern: /\baldi\b/i, shop: "aldi" },
  { pattern: /\bbiedronka\b/i, shop: "biedronka", country: "pl" },
  { pattern: /\bauchan\b/i, shop: "auchan-hypermarket" },
  { pattern: /\bcarrefour\b/i, shop: "carrefour" },
  { pattern: /\b[zż]abka\b/i, shop: "zabka", country: "pl" },
  { pattern: /\bnetto\b/i, shop: "netto", country: "pl" },
  { pattern: /\bdino\b/i, shop: "dino", country: "pl" },
];

const COUNTRY_PATTERNS: Array<{ pattern: RegExp; country: string }> = [
  { pattern: /\b(slovakia|slovensko|slovenská republika)\b/i, country: "sk" },
  { pattern: /\b(czech|česká republika|czechia)\b/i, country: "cz" },
  { pattern: /\b(poland|polska|rzeczpospolita)\b/i, country: "pl" },
  // price format hints
  { pattern: /\b\d+[,.]\d+\s*€/i, country: "sk" },
  { pattern: /\b\d+[,.]\d+\s*Kč/i, country: "cz" },
  { pattern: /\b\d+[,.]\d+\s*zł/i, country: "pl" },
];

function detectShopAndCountry(text: string): {
  shop: string | null;
  country: string | null;
} {
  let shop: string | null = null;
  let country: string | null = null;

  for (const { pattern, shop: s, country: c } of SHOP_PATTERNS) {
    if (pattern.test(text)) {
      shop = s;
      if (c) country = c;
      break;
    }
  }
  if (!country) {
    for (const { pattern, country: c } of COUNTRY_PATTERNS) {
      if (pattern.test(text)) {
        country = c;
        break;
      }
    }
  }
  return { shop, country };
}

// Date/price/name normalization helpers are shared with the client — see lib/normalize.ts.

// Some flyers (e.g. Biedronka) print a per-PRODUCT validity right in the product
// text ("oferta od 29.06 do 4.07", "29.06-30.06"). Pull that range out so each
// product gets its OWN dates instead of one page/flyer range. The year is optional
// and defaults to the current year. Returns null when no clear range is present.
function extractOfferDateRange(
  text: string,
): { date_from: string; date_to: string } | null {
  const s = text || "";
  const valid = (d: string, mo: string) => {
    const dd = Number(d);
    const mm = Number(mo);
    return dd >= 1 && dd <= 31 && mm >= 1 && mm <= 12;
  };
  const build = (
    d1: string,
    m1: string,
    y1: string | undefined,
    d2: string,
    m2: string,
    y2: string | undefined,
  ) => ({
    date_from: `${pad2(d1)}.${pad2(m1)}.${fixFlyerYear(y1 || "")}`,
    date_to: `${pad2(d2)}.${pad2(m2)}.${fixFlyerYear(y2 || "")}`,
  });
  // "od 29.06 do 4.07" (years optional)
  let m = s.match(
    /\bod\s+(\d{1,2})\.\s*(\d{1,2})\.?(?:\s*(\d{2,4}))?\s+do\s+(\d{1,2})\.\s*(\d{1,2})\.?(?:\s*(\d{2,4}))?/i,
  );
  if (m && valid(m[1], m[2]) && valid(m[4], m[5]))
    return build(m[1], m[2], m[3], m[4], m[5], m[6]);
  // "29.06-30.06" dash range
  m = s.match(
    /(\d{1,2})\.\s*(\d{1,2})\.?(?:\s*(\d{2,4}))?\s*[-–]\s*(\d{1,2})\.\s*(\d{1,2})\.?(?:\s*(\d{2,4}))?/,
  );
  if (m && valid(m[1], m[2]) && valid(m[4], m[5]))
    return build(m[1], m[2], m[3], m[4], m[5], m[6]);
  return null;
}

// Returns the first candidate that normalizes to a real "DD.MM.YYYY" date, else "".
function firstValidSkDate(
  ...candidates: (string | undefined | null)[]
): string {
  for (const c of candidates) {
    const n = normalizeSkDate(c ?? "");
    if (/^\d{2}\.\d{2}\.\d{4}$/.test(n)) return n;
  }
  return "";
}

// Všetky rozsahy platnosti v texte („platí/platia od [deň] D. M.[ YYYY] do
// [deň] D. M. YYYY", aj „D. M. – D. M. YYYY" v hlavičke). Rok pri prvom dátume
// je voliteľný (Tesco: „od 27. 12.2026 do 3. 1.2027" — predtým sa nenašlo).
// Preskakujú sa dátumy z poznámok pod čiarou (prieskum, súťaž, respondenti),
// ktoré s platnosťou akcie nesúvisia (Lidl: „prieskum … od 20. 10. do 25. 10.").
const NOT_VALIDITY_CONTEXT =
  /(prieskum|průzkum|respondent|realizovan|období|badani|ankiet|súťaž|soutěž|konkurs|losovani|žrebovani)/i;
function findDateRanges(text: string): { date_from: string; date_to: string }[] {
  const re =
    /(?:plat(?:í|ia)\s+)?od\s+(?:\p{L}+\s+)?(\d{1,2})\.\s*(\d{1,2})\.?\s*(20\d{2})?\s+do\s+(?:\p{L}+\s+)?(\d{1,2})\.\s*(\d{1,2})\.?\s*(20\d{2})/giu;
  const out: { date_from: string; date_to: string }[] = [];
  for (const m of (text || "").matchAll(re)) {
    const before = text.slice(Math.max(0, (m.index ?? 0) - 120), m.index ?? 0);
    if (NOT_VALIDITY_CONTEXT.test(before)) continue;
    const [, d1, m1, y1, d2, m2, y2] = m;
    if (Number(m1) < 1 || Number(m1) > 12 || Number(m2) < 1 || Number(m2) > 12) continue;
    // Bez roka pri „od" → rok z „do"; prelom rokov (28.12. – 3.1. 2027) opraví repairDateRange.
    const r = repairDateRange(`${pad2(d1)}.${pad2(m1)}.${y1 || y2}`, `${pad2(d2)}.${pad2(m2)}.${y2}`);
    out.push({ date_from: r.date_from, date_to: r.date_to });
  }
  return out;
}

// Najčastejší rozsah v texte (pri remíze ten skôr uvedený). Hlavička letáku
// sa opakuje na mnohých stranách, kým kupóny/špeciálne ponuky (iný rozsah) len
// raz — „prvý nájdený" preto pri Tescu bral kupónový rozsah 30.12.–5.1.
function detectFlyerDateRange(
  text: string,
): { date_from: string; date_to: string } | null {
  const all = findDateRanges(text);
  if (!all.length) return null;
  const count = new Map<string, number>();
  for (const r of all) {
    const k = `${r.date_from}|${r.date_to}`;
    count.set(k, (count.get(k) || 0) + 1);
  }
  let best = all[0];
  let bestN = 0;
  for (const r of all) {
    const n = count.get(`${r.date_from}|${r.date_to}`) || 0;
    if (n > bestN) {
      best = r;
      bestN = n;
    }
  }
  return best;
}

function cleanProductName(
  name: string,
  retailerHints: string[],
  ownBrands: string[] = [],
): string {
  let cleaned = (name || "").replace(/\s+/g, " ").trim();
  if (!cleaned) return "";

  const retailerWords = [
    ...retailerHints,
    "lidl",
    "kaufland",
    "billa",
    "tesco",
    "coop",
    "jednota",
    "biedronka",
    "albert",
    "auchan",
    "carrefour",
    "globus",
    "penny",
    "dino",
    "zabka",
    "żabka",
    "netto",
  ]
    .map((v) => v.replace(/[-_]+/g, " ").trim())
    .filter(Boolean);

  const own = new Set(ownBrands.map((b) => b.toLowerCase()));
  for (const word of retailerWords) {
    // „Tesco smotana" v Tescu = vlastná značka → nechať (zákazník ju dopisoval ručne).
    if (own.has(word.toLowerCase())) continue;
    const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    cleaned = cleaned.replace(new RegExp(`^${escaped}\\s+`, "i"), "").trim();
  }

  cleaned = cleaned
    .replace(/^(s\s+)?lidl\s+plus\s+/i, "")
    .replace(/^cenov[ýy]\s+(lider|líder)\s+/i, "")
    .replace(/^dlhodobo\s+zlacnen[ée]\s+/i, "")
    .replace(/^super\s*cena\s+/i, "")
    .replace(/^supercena\s+/i, "")
    .replace(/^ušetr[ií]te\s+/i, "")
    .replace(/\s+/g, " ")
    .trim();

  return cleaned;
}

// „2+1 zadarmo" s vytlačenou cenou za 1 ks pred akciou → skutočná cena za kus
// (2 platené z 3 = cena × 2/3); „2x50%" (druhý za polovicu) = cena × 0,75.
// Zákazník to inak prepočítaval ručne (hlavne poľské letáky).
function applyMultibuy(
  price: string,
  multibuy: unknown,
  lang: string = "sk",
  recalc = false,
): { price: string; note: string } {
  const mb = String(multibuy || "").trim().toLowerCase().replace(/\s+/g, "");
  const n = Number(String(price).replace(",", "."));
  if (!mb || !Number.isFinite(n) || n <= 0) return { price, note: "" };
  let factor = 0;
  let total = 0;
  const m = mb.match(/^(\d+)\+(\d+)$/);
  if (m) {
    const paid = Number(m[1]);
    const free = Number(m[2]);
    if (paid >= 1 && free >= 1 && paid + free <= 12) {
      factor = paid / (paid + free);
      total = paid + free;
    }
  } else {
    // Druhý kus za X alebo za -P % → priemer za kus pri kúpe 2 (tak to počíta zákazník:
    // Aldi Boczek 6,99 + 1,39 → 4,19).
    const sec = mb.match(/^(?:2nd|2x):?(-?)(\d+(?:[.,]\d+)?)(%?)$/);
    if (sec) {
      const v = Number(sec[2].replace(",", "."));
      const second = sec[3] === "%" || sec[1] === "-" ? n * (1 - v / 100) : v;
      if (second >= 0 && second < n) {
        factor = (n + second) / 2 / n;
        total = 2;
      }
    }
  }
  if (!factor) return { price, note: "" };
  // Kamil 30.12.: akciová cena = cena VYTLAČENÁ pri produkte, nič sa
  // neprepočítava. Akcia (2+1, 2. kus za…) sa len zapíše do poznámky.
  // Starý prepočet sa dá zapnúť MULTIBUY_RECALC=on.
  if (!recalc && process.env.MULTIBUY_RECALC !== "on") {
    const nm = mb.match(/^(\d+)\+(\d+)$/);
    const second = mb.replace(/^(2nd|2x):?/, "");
    const free = lang === "pl" ? "gratis" : lang === "cz" ? "zdarma" : "zadarmo";
    const piece = lang === "pl" ? "szt." : "ks";
    const info = nm
      ? `akcia ${nm[1]}+${nm[2]} ${free}`.replace(/^akcia/, lang === "pl" ? "promocja" : lang === "cz" ? "akce" : "akcia")
      : `2. ${piece} za ${/%$/.test(second) ? second : `${second}`}`;
    return { price, note: info };
  }
  const eff = (Math.round(n * factor * 100) / 100).toFixed(2).replace(".", ",");
  const label = mb.startsWith("2nd") || mb.startsWith("2x") ? `2. ks za ${mb.replace(/^(2nd|2x):?/, "")}` : mb;
  const note =
    lang === "pl"
      ? `cena za 1 szt. przy zakupie ${total} szt. (${label}, przeliczone z ${price})`
      : lang === "cz"
      ? `cena za 1 ks při koupi ${total} ks (${label}, přepočteno z ${price})`
      : `cena za 1 ks pri kúpe ${total} ks (${label}, prepočítané z ${price})`;
  return { price: eff, note };
}

function appendNote(note: string, extra: string): string {
  const cleanNote = (note || "").replace(/\s+/g, " ").trim();
  const cleanExtra = (extra || "").replace(/\s+/g, " ").trim();
  if (!cleanExtra) return cleanNote;
  if (!cleanNote) return cleanExtra;
  if (cleanNote.toLowerCase().includes(cleanExtra.toLowerCase()))
    return cleanNote;
  return `${cleanNote}, ${cleanExtra}`;
}

function cleanSupplementalNote(note: string): string {
  let cleaned = (note || "").replace(/\s+/g, " ").trim();
  if (!cleaned) return "";

  cleaned = cleaned
    // per-unit prices and technical price formulas belong nowhere in the product record
    .replace(
      /\(?\s*=\s*1\s*(kg|l|liter|litre|pranie|dávka|porcia)\b[\s\d.,/€-]*\)?/gi,
      " ",
    )
    // bare per-kg/per-100g price like "1 kg 9,95", "cena za 1 kg 9,95 €", "1 kg od /", "1 kg 1,73 / 1,98"
    .replace(
      /(cena\s+za\s+)?\b1\s*(kg|l|liter|litre)\b\s*(od\b)?[\s\d.,/€-]*/gi,
      " ",
    )
    .replace(/\b(1\s*(kg|l|liter|litre))\s*[=:]\s*\d+[,.]\d+\s*€?/gi, " ")
    .replace(/\b(KC|BC|A)\s*:?\s*\d+[,.]\d+\b/gi, " ")
    .replace(/\bB-?C\s*\d+[,.]\d+[^,;]*/gi, " ")
    .replace(/\bdiscount\s*\d+%/gi, " ")
    .replace(/[-–]\s*\d+\s*%/g, " ")
    // deposit / returnable-packaging fee is never useful in a product note
    // (SK/CZ "záloha (za vratný obal)", PL "kaucja", DE "Pfand"); strips a trailing price too
    .replace(
      /,?\s*(?:z[áa]loh\w*|kaucj\w*|pfand)\w*[^,;0-9]*(?:\d+[,.]\d+)?/gi,
      " ",
    )
    // loyalty-card per-unit comparison price, e.g. "= 9,68 s Clubcard", "= 5,53 s kartou"
    .replace(
      /,?\s*=?\s*(?:\d+[,.]\d+\s*)?(?:s|z|so|with)?\s*(?:clubcard|kart[a-ząé]*)\b\w*/gi,
      " ",
    )
    // offer validity dates belong in the date fields, not the note
    // ("oferta od 29.06 do 4.07", "oferta 29.06-30.06", "od 29.06 do 1.07")
    .replace(
      /,?\s*\boferta\b\s*(?:od\s*)?\d{1,2}\.\s*\d{1,2}\.?(?:\s*\d{2,4})?(?:\s*(?:do|[-–])\s*\d{1,2}\.\s*\d{1,2}\.?(?:\s*\d{2,4})?)?/gi,
      " ",
    )
    .replace(
      /,?\s*\bod\s+\d{1,2}\.\s*\d{1,2}\.?(?:\s*\d{2,4})?\s+do\s+\d{1,2}\.\s*\d{1,2}\.?(?:\s*\d{2,4})?/gi,
      " ",
    )
    // bare "discount/sale" words are not useful metadata (the price fields already say it)
    .replace(
      /\b(z[ľl]ava|sleva|akci[ae]|akcj\w*|zni[zż]k\w*|rabat\w*|obni[zż]k\w*|promocj\w*|sleva|wyprzeda[zż]\w*)\b/gi,
      " ",
    )
    // leftover lone slash / "od" after a price was stripped
    .replace(/\s+\/\s+/g, " ")
    .replace(/(^|,)\s*\/\s*(?=,|$)/g, "$1")
    // a bare currency symbol is never useful in a note (prices are excluded by design)
    .replace(/€/g, " ")
    // remove parentheses/brackets left empty after a price was stripped, e.g. "( )", "(=)", "( - )"
    .replace(/[([{][^\p{L}\p{N}]*[)\]}]/gu, " ")
    // drop a lone dangling open/close bracket with no real content around it
    .replace(/\s[([{]\s|\s[)\]}]\s/g, " ")
    .replace(/^\s*[)\]}]\s*|\s*[([{]\s*$/g, "")
    // remove empty generic packaging notes when amount/unit already captured it
    .replace(/^(s\s+)?balením$/i, "")
    .replace(/^balenie$/i, "")
    .replace(/^balení$/i, "")
    .replace(/^opakowanie$/i, "")
    .replace(/\s*,\s*,+/g, ", ")
    .replace(/^\s*,\s*|\s*,\s*$/g, "")
    .replace(/\s+/g, " ")
    .trim();

  // Do not keep long editorial/tasting descriptions in note.
  // Notes should stay as short sale/package metadata, not product copywriting.
  if (cleaned.length > 140) {
    cleaned = cleaned
      .slice(0, 140)
      .replace(/[,;]\s*[^,;]*$/, "")
      .trim();
  }

  return cleaned;
}

function moveNameDetailsToNote(
  name: string,
  note: string,
): { name: string; note: string } {
  let cleanedName = (name || "").replace(/\s+/g, " ").trim();
  let cleanedNote = note || "";

  const detailPatterns: RegExp[] = [
    /\b(rôzne\s+druhy|různé\s+druhy|różne\s+rodzaje|różne\s+smaki|various\s+(types|kinds|flavours|flavors))\b/gi,
    /\b(pultový\s+predaj|pultový\s+prodej|pultovy\s+predaj|pultovy\s+prodej|na\s+váhu|na\s+váze|luzem|luzowy|counter\s+sale)\b/gi,
    /\b(bez\s+drobov|bez\s+drobů|bez\s+kości|bez\s+kosti|without\s+giblets)\b/gi,
    /\b(pevný\s+podiel\s*\d+\s*(g|%))\b/gi,
    /\b(cena\s+za\s+1\s*kg|cena\s+za\s+100\s*g|price\s+per\s+1\s*kg|price\s+per\s+100\s*g)\b/gi,
    /\b(mimoriadna\s+ponuka|mimořádná\s+nabídka|oferta\s+specjalna|do\s+vypredania\s+zásob|do\s+vyčerpania\s+zásob|do\s+vyprodání\s+zásob|do\s+wyczerpania\s+zapasów)\b/gi,
    /\b(chladené|chlazené|chłodzone|mrazené|mražené|mrożone|balené|pakované|pakowane|packaged)\b/gi,
    /\b(\d+\s*[+x×]\s*\d+\s*(zadarmo|zdarma|gratis|free))\b/gi,
  ];

  for (const pattern of detailPatterns) {
    cleanedName = cleanedName.replace(pattern, (match) => {
      cleanedNote = appendNote(cleanedNote, match);
      return " ";
    });
  }

  cleanedName = cleanedName
    .replace(/\s+alebo\s*$/i, "")
    .replace(/\s+nebo\s*$/i, "")
    .replace(/\s+lub\s*$/i, "")
    .replace(/\s+albo\s*$/i, "")
    .replace(/\s*,\s*,+/g, ", ")
    .replace(/^\s*[,;/-]\s*|\s*[,;/-]\s*$/g, "")
    .replace(/\s+/g, " ")
    .trim();

  return { name: cleanedName, note: cleanSupplementalNote(cleanedNote) };
}

function normalizeExtractedAmountUnitNote(
  amountValue: unknown,
  unitValue: unknown,
  noteValue: unknown,
): { amount: string; unit: string; note: string } {
  let amount =
    amountValue === null || amountValue === undefined
      ? ""
      : String(amountValue).trim();
  // The model sometimes puts the unit into "amount" (e.g. "500 g", "110 ml").
  // Amount must stay a bare number — the unit belongs in `unit`. Strip a trailing
  // unit, both glued ("500g") and space-separated ("500 g"). For multipacks this
  // only drops the final unit token (e.g. "8 x 0,5 l + 4 l" → "8 x 0,5 l + 4").
  amount = amount
    .replace(/^([\d.,]+)(kg|dkg|dag|hg|mg|g|ml|cl|dl|l|ks)\.?$/i, "$1")
    .replace(
      /\s+(kg|dkg|dag|hg|mg|g|ml|cl|dl|l|ks|kus(?:y|ov)?|pcs?|szt|sztuk[ia]?|opak|zv[äa]zok|svaz[eo]k|p[ęe]czek)\.?\s*$/i,
      "",
    )
    .trim();
  // Canonical decimal separator: the model alternates "1.5" / "1,5" between
  // runs — keep plain decimals comma-based like prices ("1.5" → "1,5").
  if (/^\d+\.\d+$/.test(amount)) amount = amount.replace(".", ",");
  let unit =
    unitValue === null || unitValue === undefined
      ? ""
      : String(unitValue).trim().toLowerCase();
  let note =
    noteValue === null || noteValue === undefined
      ? ""
      : String(noteValue).replace(/\s+/g, " ").trim();

  unit = unit
    .replace(/^litre?$/i, "l")
    .replace(/^liter$/i, "l")
    .replace(/^gramy?$/i, "g")
    .replace(/^grams?$/i, "g")
    .replace(/^kilogramy?$/i, "kg")
    .replace(/^kusy?$/i, "ks")
    .replace(/^kus$/i, "ks")
    .replace(/^piece$/i, "ks")
    .replace(/^pcs?$/i, "ks")
    // Poľské letáky (Stokrotka, Dino…): „szt." = kus, „opak." = balenie.
    .replace(/^szt\.?$|^sztuk[ia]?$|^opak\.?$|^op\.?$/i, "ks")
    .replace(/^ks\.$/i, "ks")
    .replace(/^svazok$/i, "zväzok")
    .replace(/^zvazok$/i, "zväzok")
    .replace(/^svazek$/i, "zväzok")
    .replace(/^pęczek$/i, "zväzok")
    .replace(/^peczek$/i, "zväzok")
    .replace(/^bunch$/i, "zväzok");

  if (unit === "null" || unit === "none" || unit === "undefined") unit = "";

  // dag/dkg/cl/dl → g/ml (poľské „dag", české „dkg").
  const num = (v: string) => Number(v.replace(",", "."));
  const fmt = (n: number) => String(Math.round(n * 1000) / 1000).replace(".", ",");
  if (/^\d+([.,]\d+)?$/.test(amount)) {
    const n = num(amount);
    if (unit === "dag" || unit === "dkg") { amount = fmt(n * 10); unit = "g"; }
    else if (unit === "cl") { amount = fmt(n * 10); unit = "ml"; }
    else if (unit === "dl") { amount = fmt(n * 100); unit = "ml"; }
    // Zjavne prehodená jednotka: „100 kg" saláma za 0,99 → 100 g; „0,5 g" → 0,5 kg.
    else if (unit === "kg" && n >= 50) unit = "g";
    else if (unit === "l" && n >= 50) unit = "ml";
    else if (unit === "g" && n > 0 && n < 1) unit = "kg";
    else if (unit === "ml" && n > 0 && n < 1) unit = "l";
  }

  // „cena za 1 kg" bez gramáže (Kaufland mäso, pultový predaj) → 1 kg, inak
  // editor hlási „chýba množstvo" a zákazník to dopisuje ručne.
  if (!amount || amount === "0") {
    const per = note.match(/(?:cena\s+)?za\s*1\s*(kg|l)\b/i);
    if (per) { amount = "1"; unit = per[1].toLowerCase(); }
    else if (unit === "kg" || unit === "l") amount = "1";
  }

  const allowedUnits = ["g", "kg", "ml", "l", "ks", "zväzok", ""];
  if (!allowedUnits.includes(unit)) {
    note = appendNote(note, `${amount} ${unit}`.trim());
    unit = "";
  }

  return { amount, unit, note: cleanSupplementalNote(note) };
}

const skCount = (n: number, one: string, few: string, many: string) =>
  `${n} ${n === 1 ? one : n >= 2 && n <= 4 ? few : many}`;

// Priebežný rad: vždy najviac `limit` úloh naraz, ďalšia začne hneď, ako
// ktorákoľvek skončí. Predtým sa čakalo na NAJPOMALŠIU zo skupiny po 4 →
// rovnaké požiadavky aj cena, ale zbytočné čakanie. Poradie výsledkov ostáva.
async function runPool<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker),
  );
  return out;
}

// Predvolený model (gpt-4.1-mini OpenAI vypína 14.1.2027). Porovnanie
// 12/2026 na letákoch Billa/Kaufland/Lidl/Biedronka: gpt-6-luna s "low" je
// presnejší na ceny a ~5× lacnejší — viď scripts/bench-results.jsonl.
const DEFAULT_AI_MODEL = "gpt-6-luna";

type TextLine = { text: string; cx: number; cy: number };

// Poradie produktov v rámci strany ako na papieri: riadok po riadku, zľava
// doprava. Model vracia produkty v poradí textovej vrstvy PDF, ktoré býva
// náhodné (zákazník pri kontrole „skáče" po strane a hľadá). Poloha produktu =
// riadok textovej vrstvy, ktorý sa najviac zhoduje s jeho názvom (zriedkavé
// slová vážia viac, aby značka z bannera nestiahla všetko k sebe). Produkt bez
// zhody ostane hneď za predchádzajúcim. Strany bez textovej vrstvy (napr.
// naskenované letáky) ostávajú v poradí od modelu — ten číta obrázok po rade.
const readingWords = (s: string) =>
  (s || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3)
    .map((w) => w.slice(0, 5));

function sortByReadingOrder<T extends { name?: string; page?: number | null }>(
  items: T[],
  getPage: (pageNum: number) => { lines: TextLine[]; width: number; height: number } | null,
): T[] {
  const byPage = new Map<number, T[]>();
  for (const it of items) {
    const p = it.page ?? 0;
    if (!byPage.has(p)) byPage.set(p, []);
    byPage.get(p)!.push(it);
  }
  const out: T[] = [];
  for (const p of [...byPage.keys()].sort((a, b) => a - b)) {
    const group = byPage.get(p)!;
    const data = group.length > 1 && p > 0 ? getPage(p) : null;
    if (!data || data.lines.length < 5) {
      out.push(...group);
      continue;
    }
    const lineWords = data.lines.map((l) => new Set(readingWords(l.text)));
    const df = new Map<string, number>();
    for (const set of lineWords) for (const w of set) df.set(w, (df.get(w) || 0) + 1);
    const pos: ({ x: number; y: number } | null)[] = group.map((it) => {
      const words = [...new Set(readingWords(it.name || ""))];
      let best = -1;
      let bestScore = 0;
      lineWords.forEach((set, i) => {
        let score = 0;
        for (const w of words) if (set.has(w)) score += 1 / (df.get(w) || 1);
        if (score > bestScore) {
          bestScore = score;
          best = i;
        }
      });
      if (best < 0 || bestScore < 0.5) return null;
      const l = data.lines[best];
      return { x: l.cx / data.width, y: l.cy / data.height };
    });
    if (!pos.some(Boolean)) {
      out.push(...group);
      continue;
    }
    // Bez zhody → pozícia predchádzajúceho (resp. nasledujúceho) produktu.
    const firstKnown = pos.find(Boolean)!;
    let last = firstKnown;
    const filled = pos.map((q, i) => {
      if (q) last = q;
      return { it: group[i], i, ...(q || last) };
    });
    filled.sort((a, b) => a.y - b.y || a.i - b.i);
    const ROW_TOL = 0.06;
    let row: typeof filled = [];
    const flush = () => {
      row.sort((a, b) => a.x - b.x || a.i - b.i);
      out.push(...row.map((r) => r.it));
      row = [];
    };
    for (const f of filled) {
      if (row.length && f.y - row[0].y > ROW_TOL) flush();
      row.push(f);
    }
    flush();
  }
  return out;
}

// GPT-5 / o-series reasoning models only accept the default temperature (1) and
// reject the max_tokens param the Supabase proxy forwards — omit both for them.
// Classic models (gpt-4.1-mini, gpt-4o-mini…) keep temperature 0 + a token cap.
function modelTuning(
  model: string,
  maxCompletionTokens: number,
): Record<string, unknown> {
  // gpt-6 / gpt-5.x: len predvolená temperature. Krátke uvažovanie ("low")
  // vyšlo v porovnaní 12/2026 najpresnejšie na ceny pri nízkej cene.
  // Úroveň sa dá zvoliť príponou "model@low" (len na porovnávanie modelov)
  // alebo cez OPENAI_REASONING_EFFORT.
  const [base, suffix] = model.trim().split("@");
  if (/^(gpt-6|gpt-5\.\d)/i.test(base)) {
    const effort = (suffix || process.env.OPENAI_REASONING_EFFORT || "low").trim();
    return {
      max_completion_tokens: effort === "none" ? maxCompletionTokens : maxCompletionTokens * 3,
      reasoning_effort: effort,
    };
  }
  if (/^(gpt-5|o\d)/i.test(model.trim()))
    return { max_completion_tokens: maxCompletionTokens * 2, reasoning_effort: "minimal" };
  return { temperature: 0, max_completion_tokens: maxCompletionTokens };
}

type ChatCompletionResponse = {
  choices?: Array<{ message?: { content?: string | null } }>;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    prompt_tokens_details?: { cached_tokens?: number };
  };
};

async function createOpenAIChatCompletion(
  payload: Record<string, unknown>,
): Promise<ChatCompletionResponse> {
  // "gpt-6-luna@low" → OpenAI dostane len názov modelu (úroveň už je v payloade).
  if (typeof payload.model === "string" && payload.model.includes("@"))
    payload = { ...payload, model: payload.model.split("@")[0] };
  // Gemini ide priamo cez OpenAI-kompatibilné rozhranie Googlu (kľúč len v
  // .env.local ako GEMINI_API_KEY) — mimo OpenAI kreditu a Supabase funkcie.
  if (/^gemini/i.test(String(payload.model || ""))) {
    const key = process.env.GEMINI_API_KEY;
    if (!key) throw new Error("Chýba GEMINI_API_KEY v .env.local.");
    const { max_completion_tokens, ...rest } = payload;
    const res = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        body: JSON.stringify({ ...rest, max_tokens: max_completion_tokens }),
      },
    );
    const text = await res.text();
    if (!res.ok) {
      const error = new Error(`Gemini failed (${res.status}): ${text.slice(0, 400)}`) as Error & {
        status?: number;
      };
      error.status = res.status;
      throw error;
    }
    return JSON.parse(text) as ChatCompletionResponse;
  }
  const supabaseUrl =
    process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
  // Funkcia pustí len service_role kľúč (verejný kľúč je v appke).
  const supabaseAnonKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const functionName =
    process.env.SUPABASE_OPENAI_FUNCTION || "openai-chat-completion";

  if (!supabaseUrl) {
    throw new Error(
      "Chýba NEXT_PUBLIC_SUPABASE_URL / SUPABASE_URL v prostredí.",
    );
  }
  if (!supabaseAnonKey) {
    throw new Error(
      "Chýba SUPABASE_SERVICE_ROLE_KEY v prostredí.",
    );
  }

  const response = await fetch(
    `${supabaseUrl.replace(/\/$/, "")}/functions/v1/${functionName}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: supabaseAnonKey,
        Authorization: `Bearer ${supabaseAnonKey}`,
      },
      body: JSON.stringify(payload),
    },
  );

  const text = await response.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }

  if (!response.ok) {
    const rawError =
      typeof data === "object" && data && "error" in data
        ? (data as { error?: unknown }).error
        : undefined;
    const message =
      rawError === undefined
        ? text || `HTTP ${response.status}`
        : typeof rawError === "string"
          ? rawError
          : JSON.stringify(rawError);
    const error = new Error(
      `Supabase OpenAI function failed (${response.status}): ${message}`,
    ) as Error & { status?: number };
    error.status = response.status;
    throw error;
  }

  return data as ChatCompletionResponse;
}

export async function POST(req: Request) {
  let tempStoragePath = "";
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let sbClient: any = null;
  try {
    // Support two modes:
    // 1) JSON body with storagePath (PDF stored in Supabase) — used on Vercel
    // 2) FormData with file (direct upload) — fallback / local dev
    let buffer: Uint8Array;
    let formCountry = "";
    let formShop = "";
    let formModel = "";
    // „Doplniť stranu": len vybrané strany (napr. "5" alebo "5,7"), prázdne = všetky.
    let onlyPagesRaw = "";

    const contentType = req.headers.get("content-type") || "";
    if (contentType.includes("application/json")) {
      const body = await req.json();
      formCountry = (body.country as string) || "";
      formShop = (body.shop as string) || "";
      onlyPagesRaw = String(body.only_pages ?? "");
      const storagePath = (body.storagePath as string) || "";
      tempStoragePath = storagePath;
      if (!storagePath) {
        return Response.json(
          { error: "Chýba PDF (storagePath)." },
          { status: 400 },
        );
      }
      // Download PDF from Supabase Storage
      const supabaseUrl =
        process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
      const serviceRole = process.env.SUPABASE_SERVICE_ROLE_KEY;
      if (!supabaseUrl || !serviceRole) {
        return Response.json(
          { error: "Missing SUPABASE env." },
          { status: 500 },
        );
      }
      const sb = createClient(supabaseUrl, serviceRole);
      sbClient = sb;
      const { data: blob, error: dlErr } = await sb.storage
        .from("cap-data")
        .download(storagePath);
      if (dlErr || !blob) {
        return Response.json(
          { error: `PDF download failed: ${dlErr?.message || "no data"}` },
          { status: 400 },
        );
      }
      buffer = new Uint8Array(await blob.arrayBuffer());
    } else {
      const form = await req.formData();
      const file = form.get("file");
      formCountry = (form.get("country") as string | null) || "";
      formShop = (form.get("shop") as string | null) || "";
      formModel = (form.get("model") as string | null) || "";
      onlyPagesRaw = (form.get("only_pages") as string | null) || "";
      if (!file || !(file instanceof File)) {
        return Response.json({ error: "Chýba PDF súbor." }, { status: 400 });
      }
      buffer = new Uint8Array(await file.arrayBuffer());
    }

    // Parse PDF using MuPDF (WASM — full JPEG2000 / JPX support)
    const mupdf = (await import("mupdf")).default;

    const doc = mupdf.Document.openDocument(buffer, "application/pdf");
    const totalPages = doc.countPages();
    const pages = totalPages;

    // Quick text extraction from first few pages for shop/country detection
    const textSamplePages: string[] = [];
    for (let i = 0; i < Math.min(3, pages); i++) {
      try {
        const page = doc.loadPage(i);
        const text = page.toStructuredText().asText();
        textSamplePages.push(text);
      } catch {
        /* skip */
      }
    }
    const textSample = textSamplePages.join(" ");
    const { shop: detectedShop, country: detectedCountry } =
      detectShopAndCountry(textSample);
    const detectedDateRange = detectFlyerDateRange(textSample);

    // Determine language: prefer auto-detection from PDF content, fallback to form
    const country = detectedCountry || formCountry || "sk";
    const lang = country === "pl" ? "pl" : country === "cz" ? "cz" : "sk";
    // Porovnanie modelov (scripts/benchmark-models.mjs): model z požiadavky,
    // len keď je zapnuté ALLOW_MODEL_OVERRIDE=1 (nikdy v bežnom editore).
    const modelOverride =
      process.env.ALLOW_MODEL_OVERRIDE === "1" ? formModel.trim() : "";

    // Render all pages to JPEG images (serially to keep memory usage stable)
    // Accuracy modes:
    // - fast: cheapest production default, lower image quality, 4-page batches
    // - balanced: optional higher quality
    // - accurate: optional debug/quality mode, higher image quality
    const ACCURACY_MODE = (process.env.PDF_ACCURACY_MODE || "fast")
      .trim()
      .toLowerCase();
    const isAccurateMode = ACCURACY_MODE === "accurate";
    const isFastMode = ACCURACY_MODE === "fast";

    const RENDER_SCALE = Number(
      process.env.PDF_RENDER_SCALE ||
        (isAccurateMode ? 1.15 : isFastMode ? 0.8 : 1.0),
    );
    const JPEG_QUALITY = Number(
      process.env.PDF_JPEG_QUALITY ||
        (isAccurateMode ? 85 : isFastMode ? 70 : 78),
    );
    const PAGE_TEXT_LIMIT = Number(
      process.env.PAGE_TEXT_LAYER_LIMIT ||
        (isAccurateMode ? 6000 : isFastMode ? 2800 : 4500),
    );
    const rawImageDetail = (
      process.env.OPENAI_IMAGE_DETAIL || (isAccurateMode ? "high" : "auto")
    )
      .trim()
      .toLowerCase();
    const IMAGE_DETAIL: "high" | "low" | "auto" =
      rawImageDetail === "high" || rawImageDetail === "low"
        ? rawImageDetail
        : "auto";

    const MAX_BASE64_SIZE = 3_500_000; // ~2.6 MB JPEG — safety cap per image
    const pageImages: {
      pageNum: number;
      imageData: string;
      textData: string;
      // NEORAZANÁ textová vrstva. textData (orezaná na PAGE_TEXT_LIMIT) je len
      // pre AI payload — page-fix a coverage odhady musia pracovať s plným
      // textom, inak na dlhých stranách "nevidia" produkty za limitom
      // (napr. page-fix presunul Mrkvu zo strany 4, lebo v orezanom texte
      // strany 4 už jej názov nebol).
      fullTextData: string;
    }[] = [];

    const onlyPages = new Set(
      onlyPagesRaw
        .split(/[\s,;]+/)
        .map((s) => Number(s))
        .filter((n) => Number.isInteger(n) && n >= 1 && n <= pages),
    );
    if (onlyPagesRaw.trim() && onlyPages.size === 0) {
      return Response.json(
        { error: `Neplatné číslo strany. Leták má ${pages} strán.` },
        { status: 400 },
      );
    }

    for (let i = 0; i < pages; i++) {
      if (onlyPages.size > 0 && !onlyPages.has(i + 1)) continue;
      try {
        const page = doc.loadPage(i);
        let fullTextData = "";
        try {
          fullTextData = page
            .toStructuredText()
            .asText()
            .replace(/\n{3,}/g, "\n\n")
            .trim();
        } catch {
          fullTextData = "";
        }
        const textData = fullTextData.slice(0, PAGE_TEXT_LIMIT);
        const pixmap = page.toPixmap(
          mupdf.Matrix.scale(RENDER_SCALE, RENDER_SCALE),
          mupdf.ColorSpace.DeviceRGB,
          false, // no alpha (required for JPEG output)
          true, // render annotations
        );
        let jpegData = pixmap.asJPEG(JPEG_QUALITY, false);
        let imageData = Buffer.from(jpegData).toString("base64");

        // If image is too large, re-render at lower quality to stay within OpenAI payload limits
        if (imageData.length > MAX_BASE64_SIZE) {
          console.log(
            `[render] Page ${i + 1}: ${(imageData.length / 1024).toFixed(0)} KB base64 — too large, re-compressing at quality 50`,
          );
          jpegData = pixmap.asJPEG(50, false);
          imageData = Buffer.from(jpegData).toString("base64");
        }

        console.log(
          `[render] Page ${i + 1}: ${(imageData.length / 1024).toFixed(0)} KB base64`,
        );
        pixmap.destroy();
        pageImages.push({ pageNum: i + 1, imageData, textData, fullTextData });
      } catch (e) {
        console.error(`Chyba pri renderovaní strany ${i + 1}:`, e);
      }
    }
    // Release the PDF document
    doc.destroy();

    if (pageImages.length === 0) {
      return Response.json(
        { error: "Nepodarilo sa vyrenderovať žiadnu stranu PDF." },
        { status: 400 },
      );
    }

    console.log(
      `Vyrenderovaných ${pageImages.length} strán, spracovávam cez Vision AI...`,
    );
    console.log(
      `[settings] mode=${ACCURACY_MODE} renderScale=${RENDER_SCALE} jpeg=${JPEG_QUALITY} textLimit=${PAGE_TEXT_LIMIT} imageDetail=${IMAGE_DETAIL}`,
    );

    // Batch pages for vision API.
    // Production default is 4 pages/request to keep analysis cheap and reasonably fast.
    // You can still override with VISION_BATCH_SIZE=1 or 2 only for debugging quality.
    const VISION_BATCH_SIZE = Number(process.env.VISION_BATCH_SIZE || 4);

    // Keep this OFF by default. When enabled, dense pages may be sent alone,
    // which improves accuracy but increases request count/cost.
    const AUTO_BATCH_BY_DENSITY =
      (process.env.VISION_AUTO_BATCH_BY_DENSITY || "false").toLowerCase() ===
      "true";

    // Odhad počtu ponúk na strane = počet "cenových" čísel / 2 (akciová +
    // prečiarknutá cena na kachlík). Aby odhad nebol nafúknutý, treba vyhodiť
    // všetko, čo cena ponuky NIE JE:
    //  - jednotkové ceny v zátvorkách  "(=1 kg KC: 2,34 / A: 2,69)"   [SK/Kaufland]
    //  - jednotkové ceny bez zátvoriek "1 kg 96,94 Kč", "100 g 13,86 Kč" [CZ/Penny]
    //  - značka najnižšej ceny za 30 dní "< 23,90 Kč"                  [CZ]
    //  - šablónové placeholdery "00,00" / "00 %" (Penny ich má 2-3 na kachlík)
    // Bez tohto vychádzal expected pri Penny 3-4x nadsadený → coverage
    // re-analyzoval skoro každú stranu (10+ min) a model, tlačený hláškou
    // "táto strana má ~81 ponúk", si produkty DOMÝŠĽAL a zdvojoval.
    const priceLikeCount = (text: string) => {
      const cleaned = (text || "")
        .replace(/\(=[^)]*\)/g, " ")
        // Jednotková cena bez zátvoriek MUSÍ končiť menou ("1 kg 96,94 Kč").
        // Bez tejto podmienky regex spáril gramáž s reálnou cenou na ďalšom
        // riadku (Kaufland: "155 g" + "0,33") a zmazal skutočnú cenu.
        .replace(
          /\b\d+(?:[.,]\d+)?\s*(?:kg|g|l|ml|ks)\s+\d{1,4}[,.]\d{2}\s*(?:Kč|Kc|€|EUR|zł|zl)/gi,
          " ",
        )
        .replace(/[<>]\s*\d{1,4}[,.]\d{2}/g, " ")
        .replace(/\b0+[,.]0+\b/g, " ");
      return (cleaned.match(/\b\d{1,3}[,.]\d{2}\b/g) || []).length;
    };
    const isDenseOfferPage = (text: string) =>
      priceLikeCount(text) >= 10 || text.length > 4200;

    // ── Odhad počtu ponúk na strane ────────────────────────────────────────
    // Používa sa na detekciu "slabo extrahovaných" strán. MUSÍ byť realistický:
    // nadsadený odhad tlačí model pri re-analýze vymýšľať neexistujúce varianty
    // (reálny prípad Penny CZ: "Zakysaná smetana 20 %", ktorá v letáku nie je).
    //
    // Penny/CZ letáky majú na každej dlaždici 4–6 cenových tokenov: akciovú
    // cenu, prečiarknutú, percento a prázdne šablónové "00,00" placeholdery →
    // delenie dvomi nadhodnotilo počet ponúk ~3x. Preto:
    //  • placeholdery (00,00 / 0,00) sa nepočítajú,
    //  • na stranách s placeholdermi (šablónový layout) použijeme počet
    //    JEDNOTKOVÝCH cien ("1 kg 96,94 Kč", "100 g 13,86 Kč") — tie sú
    //    spoľahlivo jedna na dlaždicu — a poistku real/4,
    //  • inak (Kaufland a spol.) ostáva pôvodné real/2.
    const placeholderPriceCount = (text: string) =>
      ((text || "").match(/\b0{1,3}[,.]0{2}\b/g) || []).length;
    const realPriceCount = (text: string) =>
      ((text || "").replace(/\(=[^)]*\)/g, "").match(/\b\d{1,3}[,.]\d{2}\b/g) || [])
        .filter((x) => !/^0{1,3}[,.]0{2}$/.test(x)).length;
    const unitPriceCount = (text: string) =>
      ((text || "").match(/\b\d+(?:[,.]\d+)?\s*(?:kg|g|l|ml|ks|m)\s*\d{1,3}[,.]\d{2}/gi) || [])
        .length;
    // Percentuálna zľava („− 43 %", „-30%") býva jedna na dlaždicu. Tesco má
    // na dlaždici 4–5 cien (Clubcard, bežná, 2× cena za kg) → real/2 dával
    // 37 ponúk na strane so 16 → 20+ falošných „neúplných strán" a zbytočné
    // druhé čítanie.
    const percentBadgeCount = (text: string) =>
      ((text || "").match(/[−–-]\s?\d{1,2}\s?%/g) || []).length;
    const estimateOfferCount = (text: string) => {
      const real = realPriceCount(text);
      if (placeholderPriceCount(text) >= 5) {
        // šablónový layout (Penny) — jednotkové ceny sú najpresnejší signál
        return Math.max(unitPriceCount(text), Math.round(real / 4));
      }
      const half = Math.round(real / 2);
      const pct = percentBadgeCount(text);
      if (pct >= 4 && pct < half) return Math.max(pct, Math.round(real / 5));
      return half;
    };

    const batches: {
      pageNum: number;
      imageData: string;
      textData: string;
    }[][] = [];
    if (AUTO_BATCH_BY_DENSITY && VISION_BATCH_SIZE > 1) {
      let current: { pageNum: number; imageData: string; textData: string }[] =
        [];
      const flush = () => {
        if (current.length) {
          batches.push(current);
          current = [];
        }
      };

      for (const page of pageImages) {
        // Dense flyer pages have many prices/product boxes. Keep them isolated to reduce hallucinated names.
        if (isDenseOfferPage(page.textData)) {
          flush();
          batches.push([page]);
          continue;
        }
        current.push(page);
        if (current.length >= VISION_BATCH_SIZE) flush();
      }
      flush();
    } else {
      for (let i = 0; i < pageImages.length; i += VISION_BATCH_SIZE) {
        batches.push(pageImages.slice(i, i + VISION_BATCH_SIZE));
      }
    }

    const PRODUCT_SCHEMA = `{
  "meta": { "date_from": "DD.MM.YYYY or null", "date_to": "DD.MM.YYYY or null" },
  "products": [{ "name": "Brand + product when brand is readable, e.g. Lindt Lindor pralinky", "amount": "...", "unit": "g/kg/ml/l/ks/zväzok/null", "price_sale": "...", "note": "...", "page": N, "placementKey": "...", "food": true, "date_from": "DD.MM.YYYY or empty", "date_to": "DD.MM.YYYY or empty", "requires_card": false, "requires_coupon": false, "multibuy": "", "deal_price": "" }]
}`;

    // Build placement lookup + translated list for AI
    type HierarchyItem = {
      Kategória: string;
      Podkategórie: {
        Podkategória: string;
        Zaradenia: { Zaradenie: string }[];
      }[];
    };
    const labelsMap: Record<string, Record<string, string>> = {
      sk: skLabels,
      cz: czLabels,
      pl: plLabels,
    };
    const labels = labelsMap[lang] || skLabels;
    // Kľúč = placementId („mozarella@m_kk_a_taven_syry" pri zaradeniach, ktoré sú
    // vo viacerých podkategóriách). Holý dvojznačný kľúč ukazuje na PRVÚ výskyt.
    const placementLookup: Record<
      string,
      { categoryKey: string; subcategoryKey: string; placementKey: string }
    > = {};
    const placementLines: string[] = [];
    for (const cat of hierarchyData as HierarchyItem[]) {
      const catLabel =
        (labels as Record<string, string>)[cat["Kategória"]] ||
        cat["Kategória"];
      placementLines.push(`\n## ${catLabel}`);
      for (const sub of cat["Podkategórie"]) {
        const subLabel =
          (labels as Record<string, string>)[sub["Podkategória"]] ||
          sub["Podkategória"];
        const keys: string[] = [];
        for (const z of sub["Zaradenia"]) {
          const realKey = z["Zaradenie"];
          const key = placementId(realKey, sub["Podkategória"]);
          const entry = {
            categoryKey: cat["Kategória"],
            subcategoryKey: sub["Podkategória"],
            placementKey: realKey,
          };
          placementLookup[key] = entry;
          if (key !== realKey && !placementLookup[realKey]) placementLookup[realKey] = entry;
          const label = (labels as Record<string, string>)[realKey] || realKey;
          keys.push(`${key}:${label}`);
        }
        if (keys.length > 0) {
          placementLines.push(`  ${subLabel}: ${keys.join(", ")}`);
        }
      }
    }
    const PLACEMENTS_PROMPT = placementLines.join("\n");

    // Load known products from DB for classification hints
    // Strategy: prefer products from the same country+shop (most relevant),
    // fallback-supplement with other products from the same country if too few.
    let knownProductsPrompt = "";
    const dbKnownMap = new Map<string, string>(); // lowercase name → placementKey (for post-AI reclassification)
    // Same-shop known product names (full, brand included). Used later as ground truth
    // to correct hallucinated own-brand prefixes (e.g. a false "K-Classic" on a product
    // the DB lists without an own brand).
    const shopKnownNames: string[] = [];
    // Zaradenia, ktoré zákazník ručne opravil (krajina).
    let placementFixes = new Map<string, { placementKey: string; subcategoryKey: string; shop: string }>();
    // Pamäť zaradení krajiny (kam sa rovnaké produkty zaraďovali doteraz).
    let placementHistory: PlacementHistory | null = null;
    // Učenie z opráv zákazníka v tomto obchode (ai_flyer_runs).
    let learned: Learned = { prompt: "", renames: new Map(), runs: 0 };
    try {
      const supabaseUrl =
        process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
      const serviceRole = process.env.SUPABASE_SERVICE_ROLE_KEY;
      const queryShop = formShop || detectedShop || "";
      const queryCountry = country; // already resolved (from PDF detect or form)
      if (supabaseUrl && serviceRole) {
        const supabaseDb = createClient(supabaseUrl, serviceRole);

        const dedup = (rows: { name: string; placement: string; subcategory?: string }[]) => {
          const seen = new Set<string>();
          const pairs: string[] = [];
          for (const r of rows) {
            const key = (r.name || "").toLowerCase().trim();
            if (!key || seen.has(key)) continue;
            seen.add(key);
            pairs.push(`${r.name}→${placementId(r.placement, r.subcategory)}`);
          }
          return pairs;
        };

        let pairs: string[] = [];

        // 1) Filtered by country + shop — no row limit (shop DB can have 1000+ products)
        if (queryCountry && queryShop) {
          // Supabase vráti najviac 1000 riadkov naraz → po stranách (obchod má aj 6000+).
          const shopRows: { name: string; placement: string; subcategory?: string }[] = [];
          for (let off = 0; off < 20000; off += 1000) {
            const { data: page } = await supabaseDb
              .from("master_products_v2")
              .select("name, placement, subcategory")
              .eq("country", queryCountry)
              .eq("shop", queryShop)
              .not("placement", "eq", "")
              .order("date_to", { ascending: false })
              .range(off, off + 999);
            if (!page?.length) break;
            shopRows.push(...page);
            if (page.length < 1000) break;
          }
          if (shopRows.length) {
            pairs = dedup(shopRows);
            for (const r of shopRows) {
              if (r.name) shopKnownNames.push(r.name);
            }
          }
        }

        // 2) If fewer than 50 results (new/unknown shop), supplement with the rest of the country
        if (pairs.length < 50 && queryCountry) {
          const seenNames = new Set(
            pairs.map((p) => p.split("→")[0].toLowerCase().trim()),
          );
          let query = supabaseDb
            .from("master_products_v2")
            .select("name, placement, subcategory")
            .eq("country", queryCountry)
            .not("placement", "eq", "")
            .limit(1000);
          if (queryShop) query = query.neq("shop", queryShop);
          const { data: countryRows } = await query;
          if (countryRows) {
            for (const r of countryRows) {
              const key = (r.name || "").toLowerCase().trim();
              if (!key || seenNames.has(key)) continue;
              seenNames.add(key);
              pairs.push(`${r.name}→${placementId(r.placement, r.subcategory)}`);
            }
          }
        }

        if (queryCountry) {
          try {
            placementFixes = await loadPlacementFixes(supabaseDb, queryCountry);
            if (placementFixes.size) console.log(`[learn] ${placementFixes.size} zaradení opravených zákazníkom (krajina)`);
          } catch (e) {
            console.error("[learn] Opravy zaradení sa nenačítali:", e);
          }
        }
        if (queryCountry && queryShop) {
          try {
            learned = await loadLearned(supabaseDb, queryCountry, queryShop);
            if (learned.runs)
              console.log(`[learn] ${learned.runs} letákov s opravami, ${learned.renames.size} naučených názvov, pokyny ${learned.prompt.length} znakov`);
          } catch (e) {
            console.error("[learn] Nepodarilo sa načítať opravy:", e);
          }
        }

        if (queryCountry) {
          try {
            placementHistory = await getPlacementHistory(supabaseDb, queryCountry);
          } catch (e) {
            console.error("[history] Nepodarilo sa načítať pamäť zaradení:", e);
          }
        }

        if (pairs.length > 0) {
          // Keep the prompt compact. The full map is still kept locally for post-processing.
          const promptLimit = Number(
            process.env.KNOWN_PRODUCTS_PROMPT_LIMIT ||
              (isAccurateMode ? 80 : isFastMode ? 180 : 120),
          );
          // Rovnaký počet príkladov, ale najčastejšie produkty obchodu s jasným
          // zaradením z histórie — nie prvé náhodné riadky z databázy.
          const historyPairs = placementHistory?.topPairs(queryShop, promptLimit) || [];
          const promptPairs =
            historyPairs.length >= promptLimit / 2
              ? historyPairs
              : pairs.slice(0, promptLimit);
          knownProductsPrompt = `\n\nKNOWN PRODUCTS from this shop/country (name→placementKey). Use these only as hints for OCR correction and classification of similar visible products. Do not copy products that are not visible in the flyer pages. Do not override a clearly visible flyer/product-package name with a different database name:\n${promptPairs.join("\n")}`;
          // Populate DB known map for post-AI reclassification
          for (const p of pairs) {
            const idx = p.indexOf("→");
            if (idx > 0) {
              dbKnownMap.set(
                p.slice(0, idx).toLowerCase().trim(),
                p.slice(idx + 1).trim(),
              );
            }
          }
        }
      }
    } catch (e) {
      console.error("Failed to load known products from DB:", e);
    }

    const targetLanguageName =
      lang === "pl" ? "Polish" : lang === "cz" ? "Czech" : "Slovak";

    // Retailer private-label (own brand) hint — helps the model recognise small
    // stylised own-brand logos (e.g. the red "K" of Kaufland's "K-Classic") that
    // are otherwise hard to read as text.
    const PRIVATE_LABELS: Record<string, string[]> = {
      kaufland: [
        "K-Classic",
        "K-Gold",
        "K-Bio",
        "K-take it veggie",
        "K-Purland",
        "K-to go",
      ],
      lidl: [
        "Milbona",
        "Pilos",
        "Combino",
        "Freeway",
        "Crownfield",
        "Dulano",
        "Sondey",
        "Alesto",
        "Vitasia",
        "Italiamo",
        "Cien",
      ],
      billa: ["Clever", "Billa", "Billa Bio", "Billa Premium", "Vegavita"],
      tesco: ["Tesco", "Tesco Finest", "Tesco Organic", "Tesco Plant Chef"],
      coop: ["Coop", "Coop Jednota", "Dobré z našej dediny", "Tempo"],
      peny: ["Penny", "Boni", "San Fabio", "Penny Ready"],
      penny: ["Penny", "Boni", "San Fabio", "Penny Ready"],
      globus: ["Globus", "Korrekt", "Globus Quality"],
      albert: ["Albert", "Albert Excellent", "Albert Bio", "Albert Quality"],
      aldi: ["Milsani", "Almare", "Gut Bio"],
      biedronka: ["Biedronka", "Go Active", "Dada"],
      auchan: ["Auchan", "Pewex"],
      carrefour: ["Carrefour", "Carrefour Bio", "Carrefour Classic"],
      stokrotka: ["Stokrotka"],
      fresh: ["Fresh"],
    };
    const resolvedShopKey = (detectedShop || formShop || "").toLowerCase();
    // „tesco-supermarket", „albert-hypermarket", „billa-velka" → rodina obchodu.
    const shopOwnBrands =
      PRIVATE_LABELS[resolvedShopKey] ||
      PRIVATE_LABELS[resolvedShopKey.split("-")[0]] ||
      [];
    // Obchody, ktorých vlastná značka nesie priamo názov obchodu („Tesco smotana",
    // „Albert mléko", „Billa…") — názov obchodu na obale je tu ZNAČKA, nie reklama.
    const storeNameBrand = shopOwnBrands.find(
      (b) => b.toLowerCase() === resolvedShopKey.split("-")[0],
    );
    const privateLabelHint =
      shopOwnBrands.length > 0
        ? `\n\nRETAILER PRIVATE LABELS (own brands of this shop): ${shopOwnBrands.join(", ")}.
- Use one of these own brands when you can clearly see its own-brand logo on THIS product — printed ON the package itself OR as a badge beside its title. Kaufland's "K-Classic" logo = a RED square containing a white "K" with the white word "CLASSIC"; whenever you see that red-K + white-"CLASSIC" logo on a product, its brand is "K-Classic" → put "K-Classic" at the START of the name. Read the actual logo; do not infer it just because a product looks generic. If a DIFFERENT manufacturer brand is printed on the pack (e.g. "Vegeta", "Haribo", "Lindt"), that brand wins — use it instead of the store own brand.
- The badge must belong to THIS product. Do NOT carry a badge or brand over from a neighbouring offer tile (tiles are packed close together). Country-of-origin flags/coats-of-arms ("made in"), quality seals, award medals, eco/bio/vegan logos, and the plain store name ("Kaufland", "Lidl") are NOT product brands.
- If the product shows no clearly readable brand AND no own-brand badge of its own (e.g. packaging shows only a generic product type like "VLOČKY"), leave the brand EMPTY. An empty brand is better than a guessed one.${storeNameBrand ? `
- IMPORTANT for this shop: "${storeNameBrand}" is ALSO a product brand. When the pack or the tile title shows "${storeNameBrand}" (e.g. "${storeNameBrand} smotana na varenie", "${storeNameBrand} Finest…"), the name MUST start with "${storeNameBrand}" — never drop it. Only the page header / store logo in the corner is not a brand.` : ""}`
        : "";

    const PRODUCT_RULES = `You extract supermarket flyer products. country="${country}", language="${targetLanguageName}". Return ONLY valid JSON in the schema.

TASK: Extract only food, drinks and alcohol. One visible offer = one record. Include small corner products if edible. Skip non-food and pure campaign/legal areas.
- SKIP loyalty-POINTS redemption offers entirely: products obtainable only for collected loyalty points (signals: "LEN ZA VAŠE BODY", "BEZ DOPLATKU", "AKTIVÁCIA BODOV", a negative number like "-295" instead of a price). These have NO real price — never turn the points value into a price. But an offer that has a REAL money price and only needs a loyalty card, the store app or a coupon is a normal offer — KEEP it and mark it (see CARD / COUPON).

NAME (short, clean):
- BRAND FIRST (always): actively look for the product's brand on its package before naming it — check the logo even on small/dark/glossy packs; most packaged products do carry a brand, so make the effort and try not to leave it missing. When a brand is readable, the name MUST start with it, then the product type. Even if the flyer writes the product type first, REORDER so the brand leads: write "Brand + product type", never "product type + Brand". Examples: "Lindt Lindor čokoládové pralinky", "Davidoff instantná káva". Add the sub-brand/line if printed together (e.g. "Lindt Lindor", "Figaro Tatiana", "Haribo Goldbären"). Write the brand exactly as printed; do not translate it.
- Use only a brand you can actually read for that product. Never invent one, guess it, or copy it from a neighbouring tile (e.g. lollipops are not automatically "Skittles"). If you truly cannot read any brand, leave it out — but only as a last resort, after genuinely looking.
- NEVER invent products or variants. Output one record per PRINTED tile only: do not add a second version with a different percentage/flavour/size unless that variant is genuinely printed as its own offer with its own price, and never emit the same tile twice.
- NEVER output a record with an empty "name". Some pages (typically fresh fruit/vegetable spreads) list all names in one text block and all prices in another — pair each name with its price by their POSITION in the image. If you genuinely cannot read a product's name even from the image, OMIT that record entirely (do not emit a nameless price).
- Keep the product term in the flyer's language; do not translate. Prefer text attached to the same pack; prefer a short clean name over a long uncertain one.
- Exclude retailer names, loyalty programs, slogans, headers, campaign/award/QR/website text, and sale/package details.${privateLabelHint}

NOTE (short) — put here, not in name: various kinds/flavours; counter/loose/by weight; chilled/frozen/packaged; without giblets/bone; multipack or 1+1/3+3; drained weight; special offer/while stocks last. NEVER put in note (exclude entirely): deposit / returnable-packaging fees in ANY language (e.g. "záloha za vratný obal 0,15", "zálohované obaly", "kaucja za butelkę", "Pfand"); % discounts; crossed-out prices; per-kg/per-l comparison prices including loyalty-card formulas (e.g. "= 9,68 s Clubcard"); legal text and marketing copy.

AMOUNT/UNIT:
- "amount" = string (never a number); the sold package amount, not the per-kg/per-l comparison.
- Sold by weight with only "cena za 1 kg" / "1 kg" / "cena za 1 l" printed (meat, deli counter, loose produce) → amount "1", unit "kg" (or "l"). Never leave amount empty then.
- "unit" ∈ {g, kg, ml, l, ks, zväzok, ""}; use "zväzok" for bunches. For a multipack sold for ONE price ("4 × 330 ml", "6 × 1,5 l", "balenie 4 ks" of 250 ml cans): amount = the TOTAL (1320 ml, 9 l, 1000 ml) and put "4 × 330 ml" into note. Only when the price is clearly per ONE piece ("cena za 1 ks pri kúpe 4 ks") keep the amount of one piece.

PRICES:
- Extract ONLY "price_sale" = the final customer price of the offer.
- Sold by weight with the BIG price per 100 g ("1,59 /100 g", "2,99 zł/100 g") and a small "15,90 zł/kg": price_sale = the BIG per-100-g price, amount "100", unit "g" (do not convert to kg).
- If ONE product shows BOTH a normal price and a LOWER price with card / coupon / app ("S kupónom 1,55", "Clubcard cena", "z aplikacją 11,99 / bez aplikacji 15,99", "s Lidl Plus", "s aplikací"), price_sale = the LOWER card/coupon/app price, mark requires_card/requires_coupon and keep the short condition in note (e.g. "s kupónom v aplikácii"). Never put that lower price only into the note.
- IGNORE every other number around the offer: crossed-out old prices, "BĚŽNÁ CENA", per-kg/per-l comparison prices, percentages. Do not output them anywhere.
- Many flyers (especially Czech ones, prices in Kč) print the decimal part as SMALL RAISED digits after a big number (e.g. big "129" with a small "90" = 129,90). Read such a pair as ONE price with a decimal comma — never as two prices, never as "12990", and never guess missing decimals. In the TEXT LAYER such prices appear GLUED: "13990" means 139,90 and "5990" means 59,90 (the last two digits are the decimals).
- The same applies to EURO flyers (Slovakia): a big "1" with small raised "49" = 1,49 — NEVER 149 or 149,00. Grocery prices in € are almost always below 30; a result like 149,00 / 249,00 for a chocolate or snack means you glued the raised cents — fix it.
- NEVER use as "price_sale" the small reference prices printed at the END of the product description or next to a "▼" mark: "Nejnižší cena za posledních 30 dní", "najnižšia cena za posledných 30 dní", "Najniższa cena z 30 dni", "naposledy", "předchozí / původní cena", "poprzednia cena", "cena przed obniżką", "BEZ APLIKACE" / "bez karty" price (when an app/card price is the big one). Penny and Albert print such a number as the last line under the description (e.g. "• vybrané druhy • ▼ 149,90 Kč" or "1 l 339,80 Kč < 179,90 Kč" — the number after "<" or "▼" is the 30-day reference price, NEVER the sale price) — it is NOT the offer price. "price_sale" is the BIG number in the highlighted price tag of the tile.
- DEAL PRICE: when the flyer PRINTS the price per piece under a multi-buy / quantity deal ("cena za 1 opak. przy zakupie 3 opak. – 2,66 zł", "cena za 1 ks pri kúpe 2 ks 0,69 €", "při koupi 2 ks 1 ks za 39,90", "cena za kus pri kúpe 2 kusov", Lidl "1,74 od 2 kusov -50% S Lidl Plus 3,49" → deal_price "1,74", price_sale "3,49"), copy that printed number into "deal_price" (e.g. "2,66"). If no such per-piece price is printed, "deal_price" is "". Never calculate it yourself.
- MULTI-BUY ("2+1 zdarma", "1+1 zadarmo", "2+1 GRATIS", "3 za 2", "kup 2 zapłać za 1", "druhý za polovicu", "drugi produkt -50%", "2. kus -50 %"): if the big printed price is the normal price of ONE piece (the flyer does NOT print an already recalculated per-piece price), put that printed single price into "price_sale" and set "multibuy": "N+M" (N paid + M free, e.g. "2+1", "1+1", "6+2"; "3 za 2" = "2+1").
- SECOND-PIECE deals ("-80% NA CO DRUGI PRODUKT", "cena za co drugą szt.", "druhý kus za 1,39", "2. ks -50 %"): put the REGULAR single price ("cena regularna /szt.", "bežná cena") into "price_sale" and set "multibuy": "2nd:<price of the second piece>" (e.g. regular 6,99 and "1,39 cena za co drugą szt." → price_sale "6,99", multibuy "2nd:1,39"). If only the percentage is printed, use "2nd:-50%". If the flyer already prints the effective per-piece price under the deal (e.g. "cena za 1 ks pri kúpe 2 ks", "1,55 € za 1 ks pri kúpe 2"), use that price and leave "multibuy" "". Otherwise "multibuy" is "".
- "X zł/szt. przy zakupie 2 szt." / "przy zakupie 3 szt." / "przy zakupie 4-paka" / "pri kúpe 2 ks" next to the BIG price = that big price IS ALREADY the per-piece price when buying that many (Auchan, Stokrotka, Carrefour). price_sale = that big price, "multibuy" "", put "przy zakupie 2 szt." into note. This is NOT a second-piece deal and NOT N+M. The smaller "Przy zakupie 1 szt.: 13,99 zł" is the single-piece price — never use it.
- "cena za 1 szt. poza promocją" / "mimo akce" / "mimo akciu" next to the BIG price = the NORMAL price outside the deal, NOT the sale price. The sale price is the smaller box "cena za 1 szt. przy zakupie 2 szt. 6,98" or the line "cena za 1 szt. przy zakupie 6 szt. – 3,32 zł" → use THAT price, "multibuy" "". Only if no such per-piece deal price is printed, use the big price with "multibuy" (e.g. "5+1").
- A deal with NO real price printed ("5+5 po groszu", "druhý za 1 cent", only a percentage badge without any price) → skip the product unless a normal price is printed for it.
- Write "price_sale" as a plain number with a decimal comma (e.g. "1,49"), WITHOUT a currency sign (no €, Kč, zł).
- Copy the price EXACTLY as printed on that offer. If you cannot clearly read it, leave it "" — an empty price is better than an estimated one. Never invent prices.

CARD / COUPON (per product) — the app shows a badge and offers the shopper's loyalty card, so mark these carefully:
- "requires_card": true when the advertised price is valid ONLY with the store's loyalty card or the store app / membership. Typical signals printed on or right next to THIS offer: "s Lidl Plus", "Lidl Plus" badge, "s Kaufland Card", "Kaufland Card" price tag, "Clubcard" / "s Clubcard", "Moja Biedronka" / "z kartą Moja Biedronka", "jö Bonus Club", "Billa Club", "Albert Plus", "Moje Albert", "s kartou", "s vernostnou kartou", "s aplikáciou", "s aplikací", "z kartą", "z aplikacją", "w aplikacji", "cena v aplikaci", a price label in the card/app colours with the card logo.
- "requires_coupon": true when the price needs a COUPON to be activated or presented: "kupón", "s kupónom", "s kuponem", "kupon", "z kuponem", "aktivuj kupón v aplikácii", "kupon w aplikacji", a cut-out coupon frame with a price.
- A coupon activated in the store app usually needs the app/card too → set BOTH true.
- The badge must belong to THIS offer — do not copy it from a neighbouring tile or from a page-wide banner that is not tied to specific products. If the flyer shows two prices (regular and card price), "price_sale" is the card price only when it is the prominent one; otherwise keep the normal price and set requires_card=false.
- When unsure, set false. Also keep the short condition in "note" (e.g. "s Lidl Plus", "s kupónom").

DATES (per product):
- If THIS product prints its OWN validity next to it (e.g. "oferta od 29.06 do 4.07", "29.06-30.06", "platí od…do…"), put that range in the product's "date_from"/"date_to" as DD.MM.YYYY. Copy the day and month exactly as printed. If the year is missing, still fill day.month and use the current year.
- If the product has NO its own printed dates (validity comes only from a page/flyer header), leave "date_from"/"date_to" EMPTY — do not copy the header date into every product.
- Do NOT keep offer dates in "note"; the date belongs only in the date fields.

ORDER: list a page's products in the visual reading order of its IMAGE — top row from left to right, then the next row — NOT in text-layer order.
INPUT: each page = text layer + image. Use the text to verify names/brands/amounts/prices; use the image to map text to the right product and to read package logos. Ignore footer/banner/QR/website/non-food text.

FOOD vs NON-FOOD (language-independent — judge by what the product actually is, not by keywords):
- This catalogue keeps ONLY human food, drinks and alcohol.
- For EVERY product you output, set "food": true if it is edible human food / drink / alcohol, otherwise "food": false.
- Non-food (food=false) includes e.g.: pet food, cosmetics, hygiene & oral care, cleaning/laundry, paper goods, flowers/plants, clothing & footwear, toys, electronics & appliances, cookware/dishes, tools, garden, stationery.
- Non-food items: list them SHORT, only {"name": "...", "page": N, "food": false} (no other fields) — the editor uses them only to know the page was read completely. When in doubt about edibility, set food=false.

CLASSIFY ("placementKey" from the list): classify by the product, not the brand. Use an exact placement if it exists, else a clearly-matching broader one. Do not map unknown items to unrelated ones. Empty is better than confidently wrong, but do classify common items when a reasonable placement exists.
Avoid these category mix-ups — judge by what the product physically IS, not by a loosely similar word:
- FRESH fruit/vegetables (loose, per kg/ks, "čerstvé", from local growers) go to FRESH produce placements — NEVER to sterilized/canned (kompót, sterilizované) or frozen (mrazené) placements. Canned = jar/tin only; frozen = explicitly frozen product only.
- A bar/stick eaten as a snack (chocolate bar, wafer bar, muesli bar) is a confectionery BAR — never a spread/cream. Spreads/creams come in a jar or tube and are spreadable.
- Canned or jarred fruit in slices, halves or pieces (in syrup/juice) is preserved/sterilized FRUIT — never jam/marmalade. Jam is a spreadable fruit purée.
- A child's fizzy or still soft DRINK (e.g. sparkling juice, kids' lemonade) is a soft drink / lemonade — not a milk or yogurt drink, unless it actually contains milk or yogurt.
- Breakfast cereals / muesli / cereal flakes are a breakfast/cereal product — never a ready-made or chilled meal.

PLACEMENT LIST:
${PLACEMENTS_PROMPT}
Use ONLY the key before ":". Dates may be null. "page" must be the N from the "=== PAGE N" marker of the page where the product is printed — NEVER the page number printed on the flyer itself (printed numbers often differ).${knownProductsPrompt}${learned.prompt}`;

    // Static instruction block — identical for every batch of this flyer. Kept in
    // a separate `system` message so OpenAI's automatic prompt caching reuses it
    // across batches (big saving when many/dense batches are sent per flyer).
    const SYSTEM_PROMPT = `OUTPUT JSON SCHEMA:\n${PRODUCT_SCHEMA}\n\n${PRODUCT_RULES}`;

    type VisionContentPart =
      | { type: "text"; text: string }
      | {
          type: "image_url";
          image_url: { url: string; detail: "high" | "low" | "auto" };
        };

    // Helper: call OpenAI with retry on rate limit (429)
    async function callWithRetry<T>(
      fn: () => Promise<T>,
      maxRetries = 5,
    ): Promise<T | null> {
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
          return await fn();
        } catch (err: unknown) {
          const status = (err as { status?: number })?.status;
          // Výpadok proxy/OpenAI (5xx, timeout funkcie, prerušené spojenie)
          // — predtým sa dávka hneď vzdala a jej strany sa stratili. Dva
          // ďalšie pokusy s krátkou pauzou; platí sa len za úspešné volanie.
          const transient =
            status === undefined || status >= 500 || status === 408;
          if (transient && attempt < Math.min(2, maxRetries)) {
            const waitMs = 2000 * (attempt + 1);
            console.log(
              `Dočasná chyba (${status ?? "sieť"}), skúšam znova o ${waitMs / 1000}s (pokus ${attempt + 1}/2)...`,
            );
            await new Promise((r) => setTimeout(r, waitMs));
            continue;
          }
          if (status === 429 && attempt < maxRetries) {
            // Parse "try again in X.XXXs" from error message
            const msg = (err as { message?: string })?.message ?? "";
            const retryMatch = msg.match(/try again in ([\d.]+)s/i);
            const apiWaitMs = retryMatch
              ? Math.ceil(parseFloat(retryMatch[1]) * 1000) + 500
              : 0;
            const fallbackMs = Math.min(3000 * Math.pow(2, attempt), 30000);
            const waitMs = Math.max(apiWaitMs, fallbackMs);
            console.log(
              `Rate limit, čakám ${(waitMs / 1000).toFixed(1)}s (pokus ${attempt + 1}/${maxRetries})...`,
            );
            await new Promise((r) => setTimeout(r, waitMs));
          } else {
            throw err;
          }
        }
      }
      return null;
    }

    // Token tracking
    const tokenStats = {
      totalPromptTokens: 0,
      totalCompletionTokens: 0,
      totalCachedTokens: 0,
      // Breakdown of the text-only second-pass classification calls (subset of totals).
      classifyPromptTokens: 0,
      classifyCompletionTokens: 0,
      classifyCachedTokens: 0,
      batches: [] as {
        batch: number;
        promptTokens: number;
        completionTokens: number;
        promptChars: number;
      }[],
    };
    // Log prompt size (chars + rough token estimate: ~1 char ≈ 0.25 tokens for text; images billed separately)
    const systemPromptChars = PRODUCT_RULES.length;
    const systemPromptTokenEst = Math.round(systemPromptChars / 4);
    console.log(
      `[tokens] System prompt: ${systemPromptChars} chars ≈ ${systemPromptTokenEst} tokens (text only, excl. images)`,
    );
    console.log(
      `[tokens] knownProducts block: ${knownProductsPrompt.length} chars ≈ ${Math.round(knownProductsPrompt.length / 4)} tokens`,
    );
    console.log(
      `[tokens] Batches: ${batches.length} × up to ${VISION_BATCH_SIZE} pages each`,
    );

    // Process batches with limited concurrency. Too much parallel vision work can cause rate limits and noisier results.
    // Fast mode 4 (bolo 3): pri hustých CZ letákoch (Penny, 31 strán = 31 dávok)
    // to skráti čakanie o ~25 % a stále sa zmestíme do TPM limitu.
    // Dá sa preladiť cez VISION_MAX_CONCURRENT (napr. 3 pri rate-limit chybách).
    const MAX_CONCURRENT = Number(
      process.env.VISION_MAX_CONCURRENT || (isAccurateMode ? 2 : 6),
    );
    const batchResults: (ParsedResponse | null)[] = new Array(
      batches.length,
    ).fill(null);

    let doneBatches = 0;
    {
      const poolResults = await runPool(
        batches,
        MAX_CONCURRENT,
        async (batch, batchIdx): Promise<ParsedResponse | null> => {
          const isFirst = batchIdx === 0;

          try {
            return await callWithRetry(async () => {
              const content: VisionContentPart[] = [
                {
                  type: "text",
                  text: `Analyze these supermarket flyer pages (batch ${batchIdx + 1}/${batches.length}).${!isFirst ? " For this non-first batch, meta dates may be null." : ""}`,
                },
              ];

              for (const pg of batch) {
                content.push({
                  type: "text",
                  text: `=== PAGE ${pg.pageNum} TEXT LAYER ===\n${pg.textData || "(no text layer)"}`,
                });
                content.push({
                  type: "text",
                  text: `=== PAGE ${pg.pageNum} IMAGE ===`,
                });
                content.push({
                  type: "image_url",
                  image_url: {
                    url: `data:image/jpeg;base64,${pg.imageData}`,
                    detail: IMAGE_DETAIL,
                  },
                });
              }

              const promptChars = content.reduce(
                (sum, p) => sum + (p.type === "text" ? p.text.length : 200),
                0,
              );
              const payloadSizeMB =
                content.reduce(
                  (sum, p) =>
                    sum +
                    (p.type === "text"
                      ? p.text.length
                      : (p as { image_url: { url: string } }).image_url.url
                          .length),
                  0,
                ) /
                (1024 * 1024);
              console.log(
                `[payload] Batch ${batchIdx + 1}/${batches.length}: ~${payloadSizeMB.toFixed(1)} MB (${batch.length} pages)`,
              );

              const visionModel = (
                modelOverride || process.env.OPENAI_VISION_MODEL || DEFAULT_AI_MODEL
              ).trim();
              const response = await createOpenAIChatCompletion({
                model: visionModel,
                response_format: { type: "json_object" },
                ...modelTuning(visionModel, 24000),
                messages: [
                  { role: "system", content: SYSTEM_PROMPT },
                  { role: "user", content },
                ],
              });

              const usage = response.usage;
              if (usage) {
                const cached = usage.prompt_tokens_details?.cached_tokens || 0;
                tokenStats.totalPromptTokens += usage.prompt_tokens;
                tokenStats.totalCompletionTokens += usage.completion_tokens;
                tokenStats.totalCachedTokens += cached;
                tokenStats.batches.push({
                  batch: batchIdx + 1,
                  promptTokens: usage.prompt_tokens,
                  completionTokens: usage.completion_tokens,
                  promptChars,
                });
                console.log(
                  `[tokens] Batch ${batchIdx + 1}/${batches.length}: prompt=${usage.prompt_tokens} (cached=${cached}) compl=${usage.completion_tokens} total=${usage.total_tokens} (promptChars=${promptChars})`,
                );
              }

              const responseText =
                response.choices?.[0]?.message?.content?.trim() ?? "";
              if (!responseText) return null;

              try {
                return JSON.parse(responseText) as ParsedResponse;
              } catch {
                const jsonStart = responseText.indexOf("{");
                const jsonEnd = responseText.lastIndexOf("}");
                if (jsonStart !== -1 && jsonEnd !== -1 && jsonEnd > jsonStart) {
                  try {
                    return JSON.parse(
                      responseText.slice(jsonStart, jsonEnd + 1),
                    ) as ParsedResponse;
                  } catch {
                    console.error(
                      `Dávka ${batchIdx + 1}: neplatný JSON, preskakujem`,
                    );
                  }
                }
                return null;
              }
            });
          } catch (err) {
            console.error(
              `Dávka ${batchIdx + 1}/${batches.length} zlyhala: ${(err as Error).message}`,
            );
            return null;
          } finally {
            doneBatches++;
            console.log(`Spracované dávky ${doneBatches} / ${batches.length}`);
          }
        },
      );
      poolResults.forEach((result, i) => {
        batchResults[i] = result;
      });
    }

    const meta = { date_from: "", date_to: "" };
    let allProducts: Product[] = [];

    // Model občas pri neznačkovom ovocí/zelenine (hlavne PDF bez textovej
    // vrstvy — len obrázky) nechá "name" prázdny a názov dá do "note"
    // (Biedronka 30.11.: čučoriedky, mrkva, kaleráb… celé strany prázdne).
    // 1. Taká strana ide na re-analýzu (AI ju prečíta znova samostatne).
    // 2. Len ak ani to nepomôže, vezme sa názov z poznámky — a nie, keď je
    //    v poznámke komentár modelu („No text layer, no brand visible").
    const looksLikeName = (note: string) =>
      note.length >= 3 &&
      note.length <= 70 &&
      !/text layer|brand|visible|readable|unknown|n\/a|not |no /i.test(note);
    const rescueNames = (list: Product[]) => {
      const rescued: string[] = [];
      for (const p of list) {
        const note = String(p.note || "").trim();
        if (!String(p.name || "").trim() && looksLikeName(note)) {
          p.name = note.charAt(0).toUpperCase() + note.slice(1);
          p.note = "";
          rescued.push(p.name);
        }
      }
      if (rescued.length) {
        console.log(`[names] Názov doplnený z poznámky: ${rescued.join(", ")}`);
      }
      return list;
    };
    // Bezmenné záznamy z prvého behu podľa strany (záloha, ak re-analýza zlyhá).
    const namelessByPage = new Map<number, Product[]>();

    // Strany z dávok, ktoré úplne zlyhali (chyba API / neplatný JSON). Bez
    // tohto sa celé 4 strany potichu stratili (reálny prípad: Biedronka
    // 23.–28. 11., chýbali celé strany s ovocím a zeleninou) — coverage ich
    // nechytil, lebo fotkové strany majú v texte málo cien (expected < 4).
    const failedBatchPages = new Set<number>();
    batchResults.forEach((parsed, i) => {
      if (!parsed) for (const pg of batches[i]) failedBatchPages.add(pg.pageNum);
    });
    if (failedBatchPages.size) {
      console.warn(
        `[coverage] Zlyhané dávky — strany ${[...failedBatchPages].sort((a, b) => a - b).join(", ")} sa skúsia znova po jednej`,
      );
    }

    // Strana musí byť jedna zo strán dávky. Model občas napíše číslo strany
    // VYTLAČENÉ na letáku (zákazník 1.1.: Albert/Tesco – analyzoval stranu 30
    // a produkty prišli ako „strana 33"; strana 22 prázdna, jej produkty
    // pri 24). Oprava: 1) jediná strana v dávke → tá, 2) rovnaký posun pre
    // všetky zlé čísla v dávke (vytlačené číslovanie) → posun, 3) inak
    // najbližšia strana dávky; page-fix nižšie to ešte overí textom.
    batchResults.forEach((parsed, bi) => {
      if (!parsed || !Array.isArray(parsed.products)) return;
      const nums = batches[bi].map((pg) => pg.pageNum);
      const inBatch = new Set(nums);
      const bad = parsed.products.filter((p) => p.page == null || !inBatch.has(Number(p.page)));
      if (!bad.length) return;
      let shift: number | null = null;
      if (nums.length > 1) {
        const shifts = new Map<number, number>();
        for (const p of bad) {
          if (p.page == null) continue;
          for (const n of nums) {
            const d = Number(p.page) - n;
            shifts.set(d, (shifts.get(d) || 0) + 1);
          }
        }
        const full = [...shifts.entries()].filter(([, c]) => c === bad.filter((p) => p.page != null).length);
        if (full.length === 1) shift = full[0][0];
      }
      for (const p of bad) {
        const was = p.page;
        if (nums.length === 1) p.page = nums[0];
        else if (shift != null && p.page != null) p.page = Number(p.page) - shift;
        else {
          const w = Number(p.page) || nums[0];
          p.page = nums.reduce((a, b) => (Math.abs(b - w) < Math.abs(a - w) ? b : a), nums[0]);
        }
        console.log(`[page-clamp] "${p.name}": strana ${was} mimo dávky [${nums.join(",")}] → ${p.page}`);
      }
    });

    for (const parsed of batchResults) {
      if (!parsed) continue;
      if (!meta.date_from && parsed.meta?.date_from)
        meta.date_from = parsed.meta.date_from;
      if (!meta.date_to && parsed.meta?.date_to)
        meta.date_to = parsed.meta.date_to;
      if (!Array.isArray(parsed.products)) continue;
      for (const p of parsed.products) {
        if (!String(p.name || "").trim() && p.page != null) {
          const arr = namelessByPage.get(p.page) || [];
          arr.push(p);
          namelessByPage.set(p.page, arr);
        } else {
          allProducts.push(p);
        }
      }
    }

    // ─── Coverage check + automatic re-run of under-extracted pages ───
    // A dense page sometimes comes back with only a couple of products (vision
    // attention failure — e.g. a photo-collage page with 11 offers returning 2).
    // Estimate the expected offer count from price-like tokens in the page's text
    // layer (each offer prints regular+sale ≈ 2 tokens); if a page yielded less
    // than half of that, re-analyze THAT page alone once with an explicit
    // completeness instruction and merge the results (dedupe below removes overlaps).
    // ── Vernostné kupónové strany ("LEN ZA VAŠE BODY") ────────────────────
    // Model má v prompte príkaz tieto strany preskočiť, ale nie vždy poslúchne
    // a z bodových hodnôt ("-295") vyrába falošné ceny ("2,95"). Poistka:
    // produkty zo strán, ktorých textová vrstva obsahuje bodové/kupónové
    // markery, sa zahodia celé.
    {
      const couponPages = new Set<number>();
      for (const pg of pageImages) {
        const t = (pg.fullTextData || pg.textData || "").toLowerCase();
        if (
          /za va[šs]e body|bez doplatku|jen za va[šs]e body|za wasze punkty/.test(t)
        ) {
          couponPages.add(pg.pageNum);
        }
      }
      if (couponPages.size) {
        const before = allProducts.length;
        const dropped = allProducts.filter(
          (p) => p.page != null && couponPages.has(p.page),
        );
        if (dropped.length) {
          allProducts = allProducts.filter(
            (p) => !(p.page != null && couponPages.has(p.page)),
          );
          console.log(
            `[coupon-filter] Strany ${[...couponPages].join(",")}: zahodených ${before - allProducts.length} bodových/kupónových položiek: ${dropped
              .map((p) => p.name)
              .join(", ")}`,
          );
        }
      }
    }

    // ── Oprava zle očíslovaných strán podľa textovej vrstvy ────────────────
    // Model pri viacstranovej dávke občas označí produkty číslom poslednej
    // strany dávky (napr. celé ovocie zo strán 5–6 skončí ako "strana 9").
    // Strany potom v editore vyzerajú prázdne ("vynechané ovocie") a coverage
    // re-runy sa minú naprázdno — ich výsledky zhodí dedupe ako duplicity.
    // Textová vrstva PDF je pravda: ak sa názov produktu na udanej strane
    // nenachádza, ale nachádza sa (ideálne aj s cenou/gramážou) práve na
    // jednej inej strane, presunieme ho tam. Beží PRED coverage kontrolou,
    // aby re-runy mierili na strany, kde naozaj niečo chýba.
    {
      const nrm = (s: string) =>
        (s || "")
          .normalize("NFD")
          .replace(/[̀-ͯ]/g, "")
          .toLowerCase();
      const pageTextByNum = new Map<number, string>();
      for (const pg of pageImages)
        pageTextByNum.set(pg.pageNum, nrm(pg.fullTextData || pg.textData || ""));
      const tokensOf = (name: string) =>
        nrm(name)
          .split(/[^a-z0-9]+/)
          .filter((t) => t.length >= 3)
          .slice(0, 6);
      const hasAll = (text: string, toks: string[]) =>
        toks.length > 0 && toks.every((t) => text.includes(t));
      let movedCount = 0;
      for (const p of allProducts) {
        const toks = tokensOf(p.name || "");
        if (toks.length === 0) continue;
        const claimedText =
          p.page != null ? pageTextByNum.get(p.page) : undefined;
        // Názov na udanej strane sedí → nechaj tak. (Názvy prečítané len
        // z obrázka/loga v textovej vrstve nie sú — tie sa nikam nehýbu,
        // lebo nižšie nenájdu žiadnu kandidátsku stranu.)
        if (claimedText && hasAll(claimedText, toks)) continue;
        const price = String(p.price_sale || "").trim();
        const priceVariants = price
          ? [price.replace(",", "."), price.replace(".", ",")]
          : [];
        const amount = String(p.amount || "").trim();
        const amountVariants = amount
          ? [amount.replace(",", "."), amount.replace(".", ",")]
          : [];
        let best: { pageNum: number; score: number } | null = null;
        let bestTies = 0;
        for (const [pageNum, text] of pageTextByNum) {
          if (!hasAll(text, toks)) continue;
          let score = 1;
          if (priceVariants.some((v) => v && text.includes(v))) score += 2;
          if (amountVariants.some((v) => v && text.includes(v))) score += 1;
          if (!best || score > best.score) {
            best = { pageNum, score };
            bestTies = 1;
          } else if (score === best.score) {
            bestTies += 1;
          }
        }
        // Presuň len pri JEDNOZNAČNEJ zhode (bez remízy) a len keď okrem
        // názvu sedí aj CENA (score >= 3). Gramáž nestačí — krátke čísla
        // ("30") sedia hocikde (reálny prípad: "Vajcia M 30 ks" sa presunuli
        // na stranu s receptom kvôli "30 g strúhaného eidamu").
        if (best && best.score >= 3 && bestTies === 1 && best.pageNum !== p.page) {
          console.log(`[page-fix] "${p.name}": strana ${p.page} → ${best.pageNum}`);
          p.page = best.pageNum;
          movedCount += 1;
        }
      }
      if (movedCount) {
        console.log(
          `[page-fix] ${movedCount} produktov presunutých na správnu stranu podľa textovej vrstvy`,
        );
      }
    }

    // Limit 16 (24 meraním nepridalo produkty, len cenu). Strany zo
    // zlyhaných dávok idú vždy (nepočítajú sa do limitu).
    const COVERAGE_MAX_RETRIES = Number(process.env.COVERAGE_MAX_RETRIES || 16);
    const coverageWarnings: string[] = [];
    {
      const extractedPerPage = new Map<number, number>();
      for (const p of allProducts) {
        // Produkty s PRÁZDNYM názvom sa nepočítajú — dedupe ich neskôr aj tak
        // zahodí. Bez tejto podmienky strana, kde model vrátil same bezmenné
        // záznamy (reálny prípad: ovocie na strane 5), vyzerala "pokrytá",
        // re-analýza sa nespustila a produkty potichu zmizli.
        if (p.page != null && (p.name || "").trim())
          extractedPerPage.set(p.page, (extractedPerPage.get(p.page) || 0) + 1);
      }
      const lowPages: { pageNum: number; expected: number; got: number }[] = [];
      for (const pg of pageImages) {
        // Odhad z PLNÉHO textu — orezaný textData na dlhých stranách podhodnotil
        // počet ponúk.
        const expected = estimateOfferCount(pg.fullTextData || pg.textData);
        const got = extractedPerPage.get(pg.pageNum) || 0;
        // Prah 0.6 (predtým 0.5): strana 6 so 4 z ~8 ponúk prešla tesne bez
        // re-analýzy a Kivi + Avokádo sa stratili. Presnejší expected (plný
        // text bez jednotkových cien) drží počet falošných poplachov nízko.
        const nameless = namelessByPage.get(pg.pageNum)?.length || 0;
        if (failedBatchPages.has(pg.pageNum)) {
          // Prvý beh stranu vôbec nevidel → vždy znova, bez ohľadu na odhad.
          lowPages.push({ pageNum: pg.pageNum, expected: Math.max(expected, 1), got });
        } else if (nameless > 0) {
          // AI vrátila produkty bez názvu → stranu prečíta znova samostatne.
          lowPages.push({ pageNum: pg.pageNum, expected: Math.max(expected, got + nameless), got });
        } else if (expected >= 4 && got < expected * 0.6) {
          lowPages.push({ pageNum: pg.pageNum, expected, got });
        }
      }
      // Najprv strany zo zlyhaných dávok, potom podľa toho, koľko chýba —
      // aby sa limit neminul na strany s malým rozdielom.
      const mustRetry = (n: number) =>
        failedBatchPages.has(n) || namelessByPage.has(n);
      lowPages.sort((a, b) => {
        const fa = mustRetry(a.pageNum) ? 1 : 0;
        const fb = mustRetry(b.pageNum) ? 1 : 0;
        if (fa !== fb) return fb - fa;
        return b.expected - b.got - (a.expected - a.got);
      });
      const retryLimit =
        COVERAGE_MAX_RETRIES +
        lowPages.filter((l) => mustRetry(l.pageNum)).length;

      const parseLooseJson = (txt: string): ParsedResponse | null => {
        try {
          return JSON.parse(txt) as ParsedResponse;
        } catch {
          const a = txt.indexOf("{");
          const b = txt.lastIndexOf("}");
          if (a !== -1 && b > a) {
            try {
              return JSON.parse(txt.slice(a, b + 1)) as ParsedResponse;
            } catch {
              return null;
            }
          }
          return null;
        }
      };

      // Re-analýzy bežia PARALELNE (predtým sekvenčne — pri 17 slabých stranách
      // to bolo 5+ minút čistého čakania a tvorilo väčšinu z 10-minútovej
      // analýzy Penny). Najprv sa paralelne vyžiadajú výsledky, potom sa
      // sekvenčne zlúčia, takže poradie logov aj výsledok ostávajú rovnaké.
      type CoverageLow = { pageNum: number; expected: number; got: number };
      type CoverageResult = {
        low: CoverageLow;
        parsed: ParsedResponse | null;
        failed: boolean;
        skipped: boolean;
      };

      const runCoveragePage = async (low: CoverageLow): Promise<CoverageResult> => {
        const pg = pageImages.find((p) => p.pageNum === low.pageNum);
        if (!pg) return { low, parsed: null, failed: false, skipped: true };
        console.log(
          `[coverage] Page ${low.pageNum}: extracted ${low.got}, expected ~${low.expected} — re-analyzing page alone`,
        );
        // Slabé strany bývajú fotkami nabité (čerstvé ovocie) a v bežnom
        // rozlíšení model názvy z obrázka neprečíta ani na druhý pokus —
        // vracia bezmenné kachlíky. Re-run preto dostane stranu nanovo
        // vyrenderovanú v 2x rozlíšení a vyššej JPEG kvalite.
        let rerunImage = pg.imageData;
        try {
          const hiDoc = mupdf.Document.openDocument(buffer, "application/pdf");
          const hiPage = hiDoc.loadPage(low.pageNum - 1);
          const hiPixmap = hiPage.toPixmap(
            mupdf.Matrix.scale(2, 2),
            mupdf.ColorSpace.DeviceRGB,
            false,
            true,
          );
          const hiB64 = Buffer.from(hiPixmap.asJPEG(80, false)).toString("base64");
          hiPixmap.destroy();
          hiDoc.destroy();
          if (hiB64.length <= MAX_BASE64_SIZE) {
            rerunImage = hiB64;
            console.log(
              `[coverage] Page ${low.pageNum}: hi-res re-render ${(hiB64.length / 1024).toFixed(0)} KB`,
            );
          }
        } catch {
          // re-render zlyhal → použije sa pôvodný obrázok
        }
        try {
          const parsed = await callWithRetry(async () => {
            const coverageModel = (
              modelOverride || process.env.OPENAI_VISION_MODEL || DEFAULT_AI_MODEL
            ).trim();
            const response = await createOpenAIChatCompletion({
              model: coverageModel,
              response_format: { type: "json_object" },
              ...modelTuning(coverageModel, 24000),
              messages: [
                { role: "system", content: SYSTEM_PROMPT },
                {
                  role: "user",
                  content: [
                    {
                      type: "text",
                      text: `Re-analysis of a single flyer page. Extract EVERY distinct offer that is actually PRINTED on this page, including small tiles and corner offers.
CRITICAL: never invent products and never output a variant that is not printed (e.g. do NOT add a "20 %" version next to a printed "18 %" one). Do not duplicate the same tile. If this page has only a few offers, return only those — an accurate short list is correct, a padded list is a failure.`,
                    },
                    {
                      type: "text",
                      text: `=== PAGE ${pg.pageNum} TEXT LAYER ===\n${pg.textData || "(no text layer)"}`,
                    },
                    { type: "text", text: `=== PAGE ${pg.pageNum} IMAGE ===` },
                    {
                      type: "image_url",
                      image_url: {
                        url: `data:image/jpeg;base64,${rerunImage}`,
                        detail: "high",
                      },
                    },
                  ] as VisionContentPart[],
                },
              ],
            });
            const usage = response.usage;
            if (usage) {
              tokenStats.totalPromptTokens += usage.prompt_tokens;
              tokenStats.totalCompletionTokens += usage.completion_tokens;
              tokenStats.totalCachedTokens +=
                usage.prompt_tokens_details?.cached_tokens || 0;
            }
            const txt = response.choices?.[0]?.message?.content?.trim() ?? "";
            return txt ? parseLooseJson(txt) : null;
          });
          return { low, parsed, failed: false, skipped: false };
        } catch (e) {
          console.error(
            `[coverage] Page ${low.pageNum} re-run failed: ${(e as Error).message}`,
          );
          return { low, parsed: null, failed: true, skipped: false };
        }
      };

      // Paralelný beh v dávkach po MAX_CONCURRENT.
      const coverageTargets = lowPages.slice(0, retryLimit);
      const coverageResults: CoverageResult[] = await runPool(
        coverageTargets,
        MAX_CONCURRENT,
        (low) => runCoveragePage(low),
      );

      // Zlúčenie výsledkov — sekvenčne, aby bolo deterministické.
      const rerunAdded = new Set<number>();
      for (const res of coverageResults) {
        if (res.skipped) continue;
        const low = res.low;
        if (res.failed) {
          coverageWarnings.push(
            `Strana ${low.pageNum}: re-analýza zlyhala — skontroluj ručne.`,
          );
          continue;
        }
        const rerunProducts = res.parsed?.products;
        if (Array.isArray(rerunProducts)) rescueNames(rerunProducts);
        if (Array.isArray(rerunProducts) && rerunProducts.length > 0) {
          // Re-run číta TÚ ISTÚ stranu znova a má IBA DOPĹŇAŤ, nie mazať
          // ani zlučovať. Preskočí sa jedine položka, ktorá už na strane
          // existuje s ÚPLNE rovnakým názvom + gramážou + jednotkou
          // (diakriticky necitlivo — Sojová/Sójová). Nič múdrejšie:
          // rozdielne značky/názvy ostávajú OBE a rozhodne používateľ.
          const nrmName = (v?: string) =>
            (v || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
          const nrmAmt = (v?: string) =>
            String(v || "").toLowerCase().replace(/,/g, ".").replace(/\s+/g, " ").trim();
          const nrmUnit = (v?: string) => String(v || "").toLowerCase().trim();
          const exactKey = (p: { name?: string; amount?: string; unit?: string }) =>
            `${nrmName(p.name)}|${nrmAmt(p.amount)}|${nrmUnit(p.unit)}`;
          const exactKeys = new Set(
            allProducts.filter((p) => p.page === low.pageNum).map(exactKey),
          );
          const fresh = rerunProducts.filter(
            (rp) => String(rp.name || "").trim() && !exactKeys.has(exactKey(rp)),
          );
          for (const p of fresh) p.page = low.pageNum;
          if (fresh.length) rerunAdded.add(low.pageNum);
          allProducts.push(...fresh);
          console.log(
            `[coverage] Page ${low.pageNum}: re-run found ${rerunProducts.length} products, ${fresh.length} new (merged)`,
          );
          // Aj po re-analýze je strana stále slabá → povedz to používateľovi
          // (predtým sa také strany tvárili ako v poriadku — napr. strana 5
          // s ovocím, kde re-run vrátil len zlomok ponúk).
          const totalAfter = low.got + fresh.length;
          if (totalAfter < low.expected * 0.6) {
            coverageWarnings.push(
              `Strana ${low.pageNum}: AI načítala ${skCount(totalAfter, "produkt", "produkty", "produktov")}, ale na strane je ~${skCount(low.expected, "cena", "ceny", "cien")} (skúšala 2×). Zvyšok sú zvyčajne nepotraviny — pozri stranu, či nechýba potravina.`,
            );
          }
        } else if (low.got === 0) {
          // Prvý beh aj re-analýza vrátili 0 → strana takmer isto neobsahuje
          // potraviny (Penny str. 24-25: vedrá, plasty; marketingové strany).
          // Nezaťažujeme používateľa červeným varovaním, len do konzoly.
          console.log(
            `[coverage] Page ${low.pageNum}: 0 produktov aj po re-analýze — zrejme nepotravinová strana, bez varovania`,
          );
        } else {
          coverageWarnings.push(
            `Strana ${low.pageNum}: AI načítala ${skCount(low.got, "produkt", "produkty", "produktov")}, ale na strane je ~${skCount(low.expected, "cena", "ceny", "cien")}. Zvyšok sú zvyčajne nepotraviny — pozri stranu, či nechýba potravina.`,
          );
        }
      }
      // Záloha: strana s bezmennými produktmi, kde re-analýza nič nepridala
      // (zlyhala / zase bez názvov) → názvy z poznámky.
      for (const [pageNum, list] of namelessByPage) {
        if (rerunAdded.has(pageNum)) continue;
        const rescued = rescueNames(list).filter((p) => String(p.name || "").trim());
        allProducts.push(...rescued);
      }
      for (const low of lowPages.slice(retryLimit)) {
        coverageWarnings.push(
          `Strana ${low.pageNum}: AI načítala ${skCount(low.got, "produkt", "produkty", "produktov")}, ale na strane je ~${skCount(low.expected, "cena", "ceny", "cien")}. Zvyšok sú zvyčajne nepotraviny — pozri stranu, či nechýba potravina.`,
        );
      }
    }

    // Prefer dates read from PDF text layer when available. This fixes common vision mistakes with years.
    // Platnosť celého letáku = najčastejší rozsah zo VŠETKÝCH strán (nie len
    // z prvých troch — tam býva kupónová/špeciálna ponuka s iným rozsahom).
    const wholeFlyerRange =
      detectFlyerDateRange(pageImages.map((pg) => pg.fullTextData || pg.textData || "").join(" \n ")) ||
      detectedDateRange;
    if (wholeFlyerRange) {
      meta.date_from = wholeFlyerRange.date_from;
      meta.date_to = wholeFlyerRange.date_to;
    }
    // Canonicalize the global meta so any AI-provided fallback date is consistent too.
    meta.date_from = normalizeSkDate(meta.date_from);
    meta.date_to = normalizeSkDate(meta.date_to);

    // Per-page validity: many flyers print a different "platí/platia od … do …"
    // header on each page (e.g. Tesco: page 1 = 24.6–30.6, page 2 = 24.6–7.7,
    // page 3 = 16.6–29.6). Detect each page's own range from its text layer so a
    // product gets its page's dates instead of one global range for the whole flyer.
    const pageDateRanges = new Map<
      number,
      { date_from: string; date_to: string }
    >();
    for (const pg of pageImages) {
      const r = detectFlyerDateRange(pg.fullTextData || pg.textData);
      if (r) pageDateRanges.set(pg.pageNum, r);
    }

    // Sort by page number numerically before deduplication
    allProducts.sort((a, b) => (a.page ?? 0) - (b.page ?? 0));

    // Final dedupe — zlučuje LEN úplne identické ČÍTANIA toho istého kachlíka:
    // rovnaký názov + gramáž + jednotka + akciová cena (diakriticky necitlivo,
    // s normalizovanou gramážou/cenou). Vzniká pri dávkovom spracovaní a pri
    // coverage re-behoch, keď model prečíta ten istý kachlík viackrát (typicky
    // husté strany ako Penny — inak sa produkty dvoja/troja).
    // POZOR: NEzlučuje RÔZNE produkty — iná značka/cena/gramáž = iný kľúč =
    // ostávajú OBE (napr. "K-Classic Tortilla chips" vs "Chio Tortilla chips").
    // Zaradenie sa do kľúča zámerne nedáva — re-beh môže ten istý produkt
    // klasifikovať mierne inak a chceme aj tak zlúčiť.
    const seen = new Set<string>();
    const droppedNoName: string[] = [];
    const droppedDupes: string[] = [];
    const deduped = allProducts.filter((p) => {
      const nameKey = (p.name || "")
        .normalize("NFD")
        .replace(/[̀-ͯ]/g, "")
        .toLowerCase()
        .replace(/\s+/g, " ")
        .trim();
      if (!nameKey) {
        droppedNoName.push(p.name || "(prázdny názov)");
        return false;
      }
      const key = [
        nameKey,
        String(p.amount || "").toLowerCase().replace(/,/g, ".").replace(/\s+/g, " ").trim(),
        String(p.unit || "").toLowerCase().trim(),
        normalizePrice(p.price_sale),
      ].join("|");
      if (seen.has(key)) {
        droppedDupes.push(`${p.name} ${p.amount || ""}${p.unit || ""} @${p.price_sale || "?"}`);
        return false;
      }
      seen.add(key);
      return true;
    });
    if (droppedDupes.length) {
      console.log(
        `[dedupe] Removed ${droppedDupes.length} identical duplicate read(s): ${droppedDupes.join(", ")}`,
      );
    }
    if (droppedNoName.length) {
      console.log(
        `[dedupe] Removed ${droppedNoName.length} product(s) with empty name`,
      );
    }

    const retailerHints = [formShop, detectedShop || ""].filter(Boolean);

    // Normalize for keyword matching: strip diacritics (handles NFD/decomposed
    // accents from the model, e.g. "Brumík"/"Piškótový") and lowercase.
    const normForMatch = (s: string) =>
      (s || "")
        .normalize("NFD")
        .replace(/[̀-ͯ]/g, "")
        .toLowerCase();

    // Krmivo pre zvieratá: model ho má značiť food=false, ale často nechá flag
    // prázdny (a chýbajúci flag = ponechať). Jednoznačné vzory v názve/poznámke
    // preto doznačíme sami (SK/CZ/PL).
    for (const p of deduped) {
      const nameNote = `${p.name || ""} ${p.note || ""}`;
      if (
        // aj s prívlastkom medzi: "pre MALÉ psy", "pro DOSPĚLÉ kočky"
        // (\S namiesto \w — \w nechytá diakritiku, "malé" by prekĺzlo)
        /\b(pre|pro)\s+(\S+\s+)?(psy|psov|psa|ma[čc]ky|ko[čc]ky)\b|\bdla\s+(\S+\s+)?(ps[óo]w|kot[óo]w)\b/i.test(
          nameNote,
        )
      ) {
        p.food = false;
      }
      // Kvety/rastliny: model ich väčšinou označí food=false sám, ale občas
      // jedna prekĺzne (reálny prípad: "Kytica ruží" skončila v pečive).
      if (/\bkytic|kvetin[áa]č|\bru[žz][ae]\s|orchide|chryzant|bukiet|kwiat/i.test(nameNote)) {
        p.food = false;
      }
    }

    // Drop non-food using the model's own food/non-food judgement (food=false).
    // Language-independent and scalable — no keyword lists to maintain per country.
    // Missing flag defaults to food (kept), so we never over-remove.
    const foodDeduped = deduped.filter((p) => p.food !== false);
    if (foodDeduped.length < deduped.length) {
      const droppedNonFood = deduped.filter((p) => p.food === false);
      console.log(
        `[filter] Removed ${droppedNonFood.length} non-food (AI food=false): ${droppedNonFood
          .map((p) => p.name)
          .join(", ")}`,
      );
    }

    // Tesco: „Cena 0,41 € za 1 ks platí pri kúpe 6 ks · 4 + 2 zadarmo" — veľká
    // cena JE už cena za kus → multibuy sa neprepočítava (inak 0,27).
    const pageTextByNum = new Map(pageImages.map((pg) => [pg.pageNum, pg.fullTextData || pg.textData || ""]));
    const printedPerPiece = (item: Product) => {
      const price = normalizePrice(item.price_sale);
      const txt = item.page != null ? pageTextByNum.get(item.page) || "" : "";
      if (!price || !txt) return false;
      const esc = price.replace(/[.,]/g, "[.,]");
      return (
        new RegExp(`${esc}\\s*(?:€|Kč|zł)?\\s*za\\s+1\\s+(?:ks|kus|szt\\.?)\\s+(?:plat[ií]\\s+)?(?:pri|při|przy)\\s+(?:k[uú]pe|koupi|zakupie)`, "i").test(txt) ||
        // Auchan: „cena za 1 szt. przy zakupie 6 szt. – 3,32 zł"
        new RegExp(`za\\s+1\\s+(?:ks|kus|szt\\.?)\\s+(?:pri|při|przy)\\s+(?:k[uú]pe|koupi|zakupie)\\s+\\d+\\s*(?:ks|kus[yů]?|szt\\.?|opak\\.?)\\s*[–-]\\s*${esc}\\b`, "i").test(txt)
      );
    };
    const mbFor = (item: Product) =>
      item.multibuy && printedPerPiece(item) ? "" : item.multibuy;
    // Akciová cena = cena VYTLAČENÁ pri produkte (Kamil 30.12.):
    //  1) leták vytlačil cenu za kus pri akcii („przy zakupie 3 – 2,66 zł",
    //     „cena za kus pri kúpe 2 ks") → tá (tak ukladá zákazník),
    //  2) inak veľká vytlačená cena; akcia 2+1 len do poznámky (Albert
    //     „2+1 zdarma 89,00" → 89,00),
    //  3) PL: veľká cena pri akcii N+M je „poza promocją" (mimo akcie) a cena
    //     za kus pri akcii je vždy vytlačená vedľa — ak ju AI neprečítala,
    //     vyjde rovnako prepočtom (overené: Auchan 8 z 8 produktov).
    const dealCache = new Map<Product, { price: string; note: string }>();
    const dealFor = (item: Product) => {
      const hit = dealCache.get(item);
      if (hit) return hit;
      const base = normalizePrice(item.price_sale);
      const mb = mbFor(item);
      const info = applyMultibuy(base, mb, lang);
      const dp = normalizePrice(item.deal_price || "");
      const bn = Number(base.replace(",", "."));
      const dn = Number(dp.replace(",", "."));
      let out: { price: string; note: string };
      if (dp && dn > 0 && bn > 0 && dn < bn && dn >= bn * 0.3) {
        const pieceNote = lang === "pl" ? "cena za 1 szt. w promocji" : lang === "cz" ? "cena za 1 ks v akci" : "cena za 1 ks v akcii";
        out = { price: dp, note: info.note ? `${info.note}, ${pieceNote}` : "" };
      } else if (lang === "pl" && mb && process.env.MULTIBUY_RECALC !== "off") {
        out = applyMultibuy(base, mb, lang, true);
      } else {
        out = info;
      }
      dealCache.set(item, out);
      return out;
    };
    // Akciová cena „za kus pri kúpe N ks" skončila v poznámke a ako cena je
    // veľká cena BEZ akcie (Auchan „cena za 1 szt. poza promocją 3,98" +
    // „przy zakupie 2 szt. 3,58"). Zákazník ukladá cenu pri kúpe N ks → tá
    // vyhrá, keď je nižšia. Platí aj pre falošné „2nd:" pri rovnakom texte.
    for (const item of foodDeduped as Product[]) {
      const nt = item.note || "";
      const m =
        nt.match(/(?:przy\s+zakupie|pri\s+k[uú]pe|při\s+koupi)\s+(\d+)\s*(?:szt|ks|kus[yů]?|opak)\.?[^\d]{0,30}?(\d{1,4}[,.]\d{2})/i) ||
        nt.match(/(?:cena\s+)?za\s+(?:1\s+)?(?:szt|ks|kus)\.?\s+(\d{1,4}[,.]\d{2})\s*(?:zł|zl|€|Kč)/i);
      if (!m) continue;
      const deal = normalizePrice(m[m.length - 1]);
      const cur = normalizePrice(item.price_sale);
      const dn = Number(deal.replace(",", "."));
      const cn = Number(cur.replace(",", "."));
      const mb = item.multibuy || "";
      if (!(dn > 0 && cn > 0 && dn < cn && dn >= cn * 0.4)) continue;
      // „N+M" s vytlačenou cenou za kus pri kúpe N+M ks → prepočet by bol
      // dvojitý; „2nd:" pri texte „cena za 1 szt. przy zakupie 2" je to isté.
      if (mb && !/^2nd:/i.test(mb) && !/^\d+\+\d+$/.test(mb)) continue;
      console.log(`[deal] ${item.name}: ${cur} → ${deal} (cena za kus pri kúpe viacerých z poznámky)`);
      item.price_sale = deal;
      item.multibuy = "";
    }
    // AI občas zapíše „2nd:3,99" / „2+1" do poznámky namiesto do multibuy.
    for (const item of foodDeduped as Product[]) {
      if (item.multibuy || !item.note) continue;
      const m = item.note.match(/(?:^|[\s;,])(2nd:\s*-?\d+(?:[.,]\d+)?\s*%?)(?=$|[\s;,])/i);
      if (m) {
        item.multibuy = m[1].replace(/\s+/g, "");
        item.note = item.note.replace(m[1], "").replace(/^[\s;,]+|[\s;,]+$/g, "").replace(/[;,]\s*[;,]/g, ";");
      }
    }
    const items = foodDeduped.map((item: Product) => {
      let pk = item.placementKey || "";
      // Validate placementKey — clear invalid ones so reclassification can fix them
      if (pk && !placementLookup[pk]) {
        console.log(
          `[reclass] Invalid placementKey "${pk}" for "${item.name}" — clearing`,
        );
        pk = "";
      }

      const normalized = normalizeExtractedAmountUnitNote(
        item.amount,
        item.unit,
        item.note,
      );
      // Multipack: „Kofola 2,19 · 330 ml · 4 × 330 ml" → cena je za celé
      // balenie → množstvo 1320 ml (zákazník ukladá celkové množstvo; s 330 ml
      // vychádzala cena za liter 4× vyššia). Nie keď je cena za 1 kus.
      {
        const nt = normalized.note || "";
        const perPiece = /(cena\s+)?za\s+1\s*(ks|kus|szt)|\/\s*(ks|szt)\b|przy\s+zakupie|pri\s+k[uú]pe|při\s+koupi/i.test(nt);
        const one = parseAmountNumber(normalized.amount);
        const unit = (normalized.unit || "").toLowerCase();
        if (!perPiece && Number.isFinite(one) && one > 0 && ["g", "ml", "l", "kg"].includes(unit)) {
          const mm = nt.match(/(\d{1,2})\s*[x×]\s*(\d+(?:[.,]\d+)?)\s*(g|kg|ml|l)\b/i);
          const mk = nt.match(/balen[ií]e?\s+(\d{1,2})\s*ks|(\d{1,2})\s*-?\s*pack/i);
          let n = 0;
          if (mm && mm[3].toLowerCase() === unit && Math.abs(parseFloat(mm[2].replace(",", ".")) - one) < 1e-6) n = Number(mm[1]);
          else if (mk) {
            // „balenie 4 ks" len pri typickej plechovke/fľaši (inak môže byť
            // množstvo už celkové)
            const ml = unit === "l" ? one * 1000 : unit === "ml" ? one : NaN;
            if ([150, 200, 250, 330, 355, 440, 500].includes(Math.round(ml))) n = Number(mk[1] || mk[2]);
          }
          if (n >= 2 && n <= 24) {
            const total = Math.round(one * n * 1000) / 1000;
            console.log(`[multipack] ${item.name}: ${normalized.amount} ${unit} × ${n} → ${total}`);
            normalized.amount = String(total).replace(".", ",");
          }
        }
      }
      const cleanedBaseName = cleanProductName(item.name || "", retailerHints, shopOwnBrands);
      const moved = moveNameDetailsToNote(cleanedBaseName, normalized.note);

      const parent = pk ? placementLookup[pk] : undefined;
      // Date priority for THIS product's validity:
      //   1) the AI's own per-product date (when the offer printed its own dates),
      //   2) a date parsed from the product's note text ("oferta od … do …"),
      //   3) this page's detected range, 4) the global flyer range.
      const productRange = extractOfferDateRange(item.note || "");
      const pageRange =
        item.page != null ? pageDateRanges.get(item.page) : undefined;
      // Prelom rokov: „od 28.12. do 3.1. 2027" → od 28.12.2026 (nie 2027).
      const dates = repairDateRange(
        firstValidSkDate(item.date_from, productRange?.date_from, pageRange?.date_from, meta.date_from),
        firstValidSkDate(item.date_to, productRange?.date_to, pageRange?.date_to, meta.date_to),
      );

      return {
        name: capitalizeFirst(moved.name),
        amount: normalized.amount,
        unit: normalized.unit,
        price_sale: dealFor(item).price,
        // Regular (crossed-out) price is no longer extracted — the AI only reads
        // the sale price. The field stays in the shape for editor/DB compatibility.
        price_regular: "",
        note: dealFor(item).note ? appendNote(moved.note, dealFor(item).note) : moved.note,
        date_from: dates.date_from,
        date_to: dates.date_to,
        page: item.page ?? null,
        // Akcia len s kartou / kupónom — AI to označí, text v poznámke
        // (napr. „s Lidl Plus") to doistí. Editor to dá skontrolovať.
        requiresCard:
          item.requires_card === true ||
          CARD_PHRASES.some((re) => re.test(`${item.note || ""} ${item.name || ""}`)),
        requiresCoupon:
          item.requires_coupon === true ||
          COUPON_PHRASES.some((re) => re.test(`${item.note || ""} ${item.name || ""}`)),
        categoryKey: parent?.categoryKey || "",
        subcategoryKey: parent?.subcategoryKey || "",
        placementKey: pk,
        // Pamäť zaradení (vyplní sa nižšie): návrh z histórie a pôvodná voľba
        // AI, ak ju história automaticky prepísala — editor ich ukáže.
        historyPlacementKey: "",
        historyCount: 0,
        historyTotal: 0,
        aiPlacementKey: "",
        // Kontrola ceny podľa databázy (vyplní sa nižšie).
        priceCheck: "",
        // Možná duplicita (ten istý produkt na inej strane) — editor ju len
        // ukáže, nič sa nemaže samo.
        dupOf: "",
      };
    }).filter((it) => {
      // „5+5 po groszu": AI vymyslí cenu 0,01 — skutočná cena v letáku nie je.
      const n = Number(String(it.price_sale || "").replace(",", "."));
      if (it.price_sale && n > 0 && n < 0.05) {
        console.log(`[price] Vyradené (cena ${it.price_sale}): ${it.name}`);
        return false;
      }
      return true;
    });

    // ─── Pamäť zaradení ───
    // Rovnaký produkt sa už v minulosti zaraďoval → jasná väčšina vyhráva.
    // Bez zaradenia: doplní sa (a ušetrí sa druhé volanie AI). Iné ako AI:
    // pri veľmi silnej zhode sa opraví, inak len návrh v editore.
    if (placementHistory) {
      let filled = 0;
      let fixed = 0;
      let suggested = 0;
      for (const item of items) {
        const v = placementHistory.vote(item.name);
        if (!v || !placementLookup[v.placementKey]) continue;
        if (v.count < HISTORY_SUGGEST_MIN || v.share < HISTORY_SUGGEST_SHARE) continue;
        if (item.placementKey === v.placementKey) continue;
        const parent = placementLookup[v.placementKey];
        const strong = v.count >= HISTORY_AUTO_MIN && v.share >= HISTORY_AUTO_SHARE;
        if (!item.placementKey || strong) {
          if (item.placementKey) {
            item.aiPlacementKey = item.placementKey;
            fixed++;
          } else {
            filled++;
          }
          item.placementKey = v.placementKey;
          item.categoryKey = parent.categoryKey;
          item.subcategoryKey = parent.subcategoryKey;
        } else {
          suggested++;
        }
        item.historyPlacementKey = v.placementKey;
        item.historyCount = v.count;
        item.historyTotal = v.total;
      }
      console.log(
        `[history] doplnené ${filled}, opravené ${fixed}, návrhov ${suggested} (z ${items.length})`,
      );
    }

    // ─── Post-AI reclassification: fix empty/invalid placementKey ───
    // Build a keyword reference from DB known products + correctly classified batch products
    const refMap = new Map<string, string>(); // lowercase name → placementKey
    // 1) DB known products (highest priority)
    for (const [name, pk] of dbKnownMap) refMap.set(name, pk);
    // 2) Products from this batch that AI classified correctly
    for (const it of items) {
      if (it.placementKey && it.categoryKey) {
        const key = it.name.toLowerCase().trim();
        if (!refMap.has(key)) refMap.set(key, it.placementKey);
      }
    }

    // For unclassified items, try to find best match from reference
    const needsReclass = items.filter(
      (it) => !it.placementKey || !it.categoryKey,
    );
    if (needsReclass.length > 0 && refMap.size > 0) {
      // Tokenize reference names for keyword matching
      const tokenize = (s: string) =>
        normForMatch(s)
          .replace(/[^\p{L}\p{N}]/gu, " ")
          .split(/\s+/)
          .filter((w) => w.length > 2);
      const refEntries = Array.from(refMap.entries()).map(([name, pk]) => ({
        tokens: tokenize(name),
        placement: pk,
      }));

      let reclassified = 0;
      for (const item of needsReclass) {
        const itemTokens = tokenize(item.name);
        if (itemTokens.length === 0) continue;

        // Score each reference by shared token count
        let bestPk = "";
        let bestScore = 0;
        for (const ref of refEntries) {
          const shared = itemTokens.filter((t) =>
            ref.tokens.includes(t),
          ).length;
          // Require at least 2 shared tokens or 50% of item tokens
          const minRequired = Math.max(2, Math.ceil(itemTokens.length * 0.4));
          if (shared >= minRequired && shared > bestScore) {
            bestScore = shared;
            bestPk = ref.placement;
          }
        }

        if (bestPk && placementLookup[bestPk]) {
          const parent = placementLookup[bestPk];
          console.log(
            `[reclass] "${item.name}" → ${bestPk} (score ${bestScore}/${itemTokens.length})`,
          );
          item.placementKey = bestPk;
          item.categoryKey = parent.categoryKey;
          item.subcategoryKey = parent.subcategoryKey;
          reclassified++;
        }
      }
      if (reclassified > 0) {
        console.log(
          `[reclass] Fixed ${reclassified}/${needsReclass.length} unclassified products`,
        );
      }
    }

    // ─── Second-pass AI classification (text-only) ───
    // Replaces the old hand-written keyword regex fallback. For products still
    // unclassified after DB token-matching, we send just their names plus the full
    // placement list to the model and let it pick the best key. Language-independent
    // and scales to any country with no per-language rules to maintain. Text-only,
    // so it's cheap and the placement list is cached across this flyer's chunks.
    const stillUnclassified = items.filter(
      (it) => !it.placementKey || !it.categoryKey,
    );
    if (stillUnclassified.length > 0) {
      // Dedupe by name — many offers can share the same product name.
      const uniqueNames = Array.from(
        new Set(stillUnclassified.map((it) => it.name.trim()).filter(Boolean)),
      );

      const CLASSIFY_SYSTEM = `You classify supermarket products into a fixed placement taxonomy. Output language context: "${targetLanguageName}".
For each product name, choose the single best matching placementKey from the list below. Classify by what the product IS, not by its brand. Use an exact placement if one exists, otherwise the closest clearly-matching broader one. If no placement reasonably fits, return an empty string for that product — an empty key is better than a wrong one.
Return ONLY valid JSON: {"classifications":[{"name":"<exact input name>","placementKey":"<key from list or empty>"}]}. Use ONLY the key before ":".

PLACEMENT LIST:
${PLACEMENTS_PROMPT}`;

      const classifyModel = (
        modelOverride ||
        process.env.OPENAI_CLASSIFY_MODEL ||
        process.env.OPENAI_VISION_MODEL ||
        DEFAULT_AI_MODEL
      ).trim();
      const CLASSIFY_CHUNK = Number(process.env.CLASSIFY_CHUNK_SIZE || 60);

      // Collect all model answers first (name → placementKey), then apply once.
      // Chunks are independent text-only calls → run them in PARALLEL (faster on
      // large flyers; the cache saving from serial runs was negligible).
      const classifyChunks: string[][] = [];
      for (let i = 0; i < uniqueNames.length; i += CLASSIFY_CHUNK) {
        classifyChunks.push(uniqueNames.slice(i, i + CLASSIFY_CHUNK));
      }
      const classMap = new Map<string, string>();
      const chunkResults = await Promise.all(
        classifyChunks.map((chunk) =>
          callWithRetry(async () => {
          const response = await createOpenAIChatCompletion({
            model: classifyModel,
            response_format: { type: "json_object" },
            ...modelTuning(classifyModel, 8000),
            messages: [
              { role: "system", content: CLASSIFY_SYSTEM },
              {
                role: "user",
                content: `Classify these products:\n${chunk
                  .map((n, idx) => `${idx + 1}. ${n}`)
                  .join("\n")}`,
              },
            ],
          });

          const usage = response.usage;
          if (usage) {
            const cached = usage.prompt_tokens_details?.cached_tokens || 0;
            tokenStats.totalPromptTokens += usage.prompt_tokens;
            tokenStats.totalCompletionTokens += usage.completion_tokens;
            tokenStats.totalCachedTokens += cached;
            tokenStats.classifyPromptTokens += usage.prompt_tokens;
            tokenStats.classifyCompletionTokens += usage.completion_tokens;
            tokenStats.classifyCachedTokens += cached;
          }

          const txt = response.choices?.[0]?.message?.content?.trim() ?? "";
          if (!txt) return null;
          const parseLoose = (s: string) => {
            try {
              return JSON.parse(s);
            } catch {
              const a = s.indexOf("{");
              const b = s.lastIndexOf("}");
              if (a !== -1 && b > a) {
                try {
                  return JSON.parse(s.slice(a, b + 1));
                } catch {
                  return null;
                }
              }
              return null;
            }
          };
          return parseLoose(txt) as {
            classifications?: { name?: string; placementKey?: string }[];
          } | null;
          }).catch((err) => {
            console.error(
              `[reclass-ai] Classification chunk failed: ${(err as Error).message}`,
            );
            return null;
          }),
        ),
      );
      for (const res of chunkResults) {
        const classifications = res?.classifications;
        if (!Array.isArray(classifications)) continue;
        for (const c of classifications) {
          const pk = (c?.placementKey || "").trim();
          const name = (c?.name || "").trim().toLowerCase();
          if (name && pk && placementLookup[pk]) classMap.set(name, pk);
        }
      }

      let secondPassClassified = 0;
      for (const item of stillUnclassified) {
        if (item.placementKey && item.categoryKey) continue;
        const pk = classMap.get(item.name.trim().toLowerCase());
        if (pk && placementLookup[pk]) {
          const parent = placementLookup[pk];
          item.placementKey = pk;
          item.categoryKey = parent.categoryKey;
          item.subcategoryKey = parent.subcategoryKey;
          secondPassClassified++;
          console.log(`[reclass-ai] "${item.name}" → ${pk}`);
        }
      }
      if (secondPassClassified > 0) {
        console.log(
          `[reclass-ai] Second-pass AI classified ${secondPassClassified}/${stillUnclassified.length} products`,
        );
      }
    }

    // ─── Sibling placement correction from hierarchy labels ───
    // Generic, language-independent fix for "valid but wrong sibling" results: if a
    // product name clearly matches a DIFFERENT placement label within the SAME
    // subcategory (e.g. an item literally called "Želé cukríky" placed under
    // "Dražé cukríky"), switch to the better-matching sibling. Driven purely by the
    // translated hierarchy labels — no per-product keyword lists to maintain.
    {
      const tokenizeWords = (s: string) =>
        normForMatch(s)
          .replace(/[^\p{L}\p{N}]/gu, " ")
          .split(/\s+/)
          .filter((w) => w.length > 2);

      // subcategoryKey → [{ key, label tokens }]
      const siblingsBySubcat = new Map<
        string,
        { key: string; tokens: string[] }[]
      >();
      for (const [key, parent] of Object.entries(placementLookup)) {
        const label = (labels as Record<string, string>)[key] || key;
        const arr = siblingsBySubcat.get(parent.subcategoryKey) || [];
        arr.push({ key, tokens: tokenizeWords(label) });
        siblingsBySubcat.set(parent.subcategoryKey, arr);
      }

      let siblingFixed = 0;
      for (const item of items) {
        if (!item.placementKey || !item.subcategoryKey) continue;
        // Zaradenie potvrdené históriou nechávame — tá vie viac než zhoda slov.
        if (item.placementKey === item.historyPlacementKey) continue;
        const siblings = siblingsBySubcat.get(item.subcategoryKey);
        if (!siblings || siblings.length < 2) continue;

        const nameTokens = new Set(tokenizeWords(item.name));
        if (nameTokens.size === 0) continue;

        const currentTokens =
          siblings.find((s) => s.key === item.placementKey)?.tokens || [];
        const overlap = (tokens: string[]) =>
          tokens.filter((t) => nameTokens.has(t)).length;
        const currentScore = overlap(currentTokens);

        let bestKey = item.placementKey;
        let bestScore = currentScore;
        for (const sib of siblings) {
          if (sib.key === item.placementKey) continue;
          const s = overlap(sib.tokens);
          // Switch only on a STRONG sibling match: it must beat the current label,
          // overlap on at least TWO label words, AND contribute a distinctive word
          // (≥4 chars) the current label lacks. The ≥2 floor prevents flipping a
          // correct-but-lexically-unrelated placement (e.g. "Vegeta", "Rôzne druhy")
          // onto a sibling that merely shares one generic word like "cestoviny".
          const distinctive = sib.tokens.some(
            (t) =>
              t.length >= 4 && nameTokens.has(t) && !currentTokens.includes(t),
          );
          if (s > bestScore && s >= 2 && distinctive) {
            bestScore = s;
            bestKey = sib.key;
          }
        }

        if (bestKey !== item.placementKey) {
          const parent = placementLookup[bestKey];
          console.log(
            `[reclass-sibling] "${item.name}" ${item.placementKey} → ${bestKey}`,
          );
          item.placementKey = bestKey;
          item.categoryKey = parent.categoryKey;
          item.subcategoryKey = parent.subcategoryKey;
          siblingFixed++;
        }
      }
      if (siblingFixed > 0) {
        console.log(
          `[reclass-sibling] Corrected ${siblingFixed} sibling placements`,
        );
      }
    }

    // ─── Own-brand correction against same-shop DB ground truth ───
    // The vision model sometimes adds a retailer own-brand (e.g. "K-Classic") to a
    // product that does not carry it — a stubborn false positive that prompt/render
    // tuning does not reliably fix (the badge is a tiny image, no text-layer signal).
    // The curated DB knows the truth: if the same-shop product is listed WITHOUT an
    // own brand, strip the hallucinated prefix. Deterministic, scales with the DB.
    if (shopOwnBrands.length > 0 && shopKnownNames.length > 0) {
      // Hyphen/space-insensitive matcher for each own brand (e.g. "K-Classic" also
      // matches "K Classic", "K classic").
      const brandRes = shopOwnBrands.map((b) => ({
        label: b,
        re: new RegExp(
          b
            .split(/[-\s]+/)
            .map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
            .join("[-\\s]*"),
          "i",
        ),
      }));
      const detectBrand = (name: string) =>
        brandRes.find((b) => b.re.test(name))?.label || null;
      const stripBrands = (name: string) => {
        let n = name;
        for (const b of brandRes) n = n.replace(b.re, " ");
        return n.replace(/\s+/g, " ").trim();
      };
      // Brand-stripped, order-independent key of the product's "core" name.
      const coreTokens = (name: string) =>
        normForMatch(stripBrands(name))
          .replace(/[^\p{L}\p{N}]/gu, " ")
          .split(/\s+/)
          .filter((w) => w.length > 2);
      const coreKey = (name: string) => coreTokens(name).slice().sort().join(" ");

      // DB truth: core name → own brand label, or "" when the DB lists it brand-less.
      // A definite own brand always wins over a brand-less sighting of the same core.
      const dbBrandTruth = new Map<string, string>();
      for (const nm of shopKnownNames) {
        if (coreTokens(nm).length < 2) continue; // skip generic single-word names
        const key = coreKey(nm);
        if (!key) continue;
        const b = detectBrand(nm);
        if (b) dbBrandTruth.set(key, b);
        else if (!dbBrandTruth.has(key)) dbBrandTruth.set(key, "");
      }

      let brandStripped = 0;
      for (const item of items) {
        const itemBrand = detectBrand(item.name);
        if (!itemBrand) continue; // only correct false positives (strip), never invent
        if (coreTokens(item.name).length < 2) continue;
        const truth = dbBrandTruth.get(coreKey(item.name));
        if (truth === "") {
          const stripped = stripBrands(item.name);
          if (stripped && stripped.toLowerCase() !== item.name.toLowerCase()) {
            console.log(
              `[brand] Strip "${itemBrand}" from "${item.name}" (DB lists it brand-less) → "${stripped}"`,
            );
            item.name = stripped;
            brandStripped++;
          }
        }
      }
      if (brandStripped > 0) {
        console.log(
          `[brand] Removed ${brandStripped} hallucinated own-brand prefix(es) using DB`,
        );
      }

      // Opačný smer: AI vlastnú značku vynechala („Smotana na varenie"), no
      // zákazník ten istý produkt v tomto obchode VŽDY ukladal so značkou
      // („Tesco smotana na varenie") → značku doplniť. Len pri jednoznačnej
      // zhode (všetky výskyty v DB s tou istou značkou, žiadny bez nej).
      const brandVotes = new Map<string, Set<string>>();
      for (const nm of shopKnownNames) {
        if (coreTokens(nm).length < 2) continue;
        const key = coreKey(nm);
        if (!key) continue;
        if (!brandVotes.has(key)) brandVotes.set(key, new Set());
        brandVotes.get(key)!.add(detectBrand(nm) || "");
      }
      let brandAdded = 0;
      for (const item of items) {
        if (detectBrand(item.name)) continue;
        if (coreTokens(item.name).length < 2) continue;
        const votes = brandVotes.get(coreKey(item.name));
        if (!votes || votes.size !== 1) continue;
        const [brand] = [...votes];
        if (!brand) continue;
        item.name = `${brand} ${item.name}`;
        brandAdded++;
      }
      if (brandAdded > 0) console.log(`[brand] Doplnená vlastná značka podľa DB: ${brandAdded}×`);
    }

    // Non-food filtering is handled above by the AI "food" flag (food=false),
    // which is language-independent and needs no per-country keyword lists.

    // Drop offers without any usable price (e.g. teaser products like "Avokádo"
    // or "Kaizerka" shown without a number). Both prices empty => skip.
    const hasPrice = (p: { price_sale?: string; price_regular?: string }) =>
      Boolean((p.price_sale || "").trim() || (p.price_regular || "").trim());
    // ─── Rovnaký názov ako v databáze obchodu ───
    // Len keď sú to PRESNE tie isté slová, iné poradie / veľké písmená /
    // diakritika („Horká Orion čokoláda" = „Orion čokoláda horká"). Čo i len
    // jedno iné slovo (mliečna vs. horká, 20 % vs. 30 %) → názov sa nemení.
    {
      const tokenKey = (n: string) =>
        (n || "")
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .toLowerCase()
          .split(/[^\p{L}\p{N}%]+/u)
          .filter(Boolean)
          .sort()
          .join(" ");
      const counts = new Map<string, Map<string, number>>();
      for (const n of shopKnownNames) {
        const k = tokenKey(n);
        if (!k) continue;
        const m = counts.get(k) || new Map<string, number>();
        m.set(n, (m.get(n) || 0) + 1);
        counts.set(k, m);
      }
      let renamed = 0;
      for (const it of items) {
        const m = counts.get(tokenKey(it.name));
        if (!m) continue;
        const best = [...m.entries()].sort((a, b) => b[1] - a[1])[0][0];
        if (best && best !== it.name) {
          console.log(`[name] „${it.name}" → „${best}" (rovnaké slová ako v databáze obchodu)`);
          it.name = best;
          renamed++;
        }
      }
      if (renamed) console.log(`[name] ${renamed} názvov zjednotených s databázou obchodu`);
    }

    // ─── Kontrola cien podľa databázy + druhé čítanie podozrivých ───
    // Rovnaký produkt v tej istej krajine (najprv ten istý obchod). Cena za
    // jednotku mimo 0,4×–2,5× → strana sa prečíta znova LEN pre tie produkty
    // (bez prezradenia starej ceny, aby sa AI neprispôsobila). Oprava sa
    // prijme len keď druhé čítanie dá inú cenu, ktorá už sedí; inak zostane
    // produkt označený na kontrolu.
    if (process.env.PRICE_CHECK !== "off") {
      try {
        const sbUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
        const sbKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
        const shopForCheck = formShop || detectedShop || "";
        if (sbUrl && sbKey && country) {
          const t0 = Date.now();
          const db = createClient(sbUrl, sbKey);
          const refs = await loadPriceRefs(
            db,
            country,
            shopForCheck,
            normalizeSkDate(meta.date_from || ""),
            items.map((it) => it.name),
          );
          let medians: PlacementMedians = new Map();
          try {
            medians = await loadPlacementMedians(db, country);
          } catch (e) {
            console.warn(`[pricecheck] mediány zaradení nedostupné: ${(e as Error).message}`);
          }
          // zaradenie produktu („kľúč@podkategória" alebo „kľúč")
          const plOf = (it: (typeof items)[number]) => {
            const sp = splitPlacementId(String(it.placementKey || ""));
            return { k: sp.placementKey, sub: sp.subcategoryKey || String(it.subcategoryKey || "") };
          };
          // vlastná história produktu má prednosť; zaradenie len ako záloha
          const ratioOf = (it: { name: string; price_sale: string; amount: string; unit: string }, pl: { k: string; sub: string }) => {
            const r = priceRatio(it, refs);
            if (r) return { ...r, suspicious: isSuspicious(r.ratio), weak: false };
            const q = placementRatio(it, pl.k, pl.sub, medians);
            if (q) return { ...q, suspicious: isPlacementSuspicious(q.ratio), weak: true };
            return null;
          };
          // weak = len podľa zaradenia (rozptyl je veľký: šampanské vs. lacné
          // víno) → strana sa potichu prečíta znova, ale ak druhé čítanie nič
          // neopraví, zákazník varovanie NEVIDÍ (inak veľa falošných poplachov).
          const suspects: { idx: number; ratio: number; refText: string; weak: boolean }[] = [];
          // Multipack (4 x 330 ml plechovky, 6 x 1,5 l) má za liter inú cenu
          // ako jedna fľaša → porovnanie dáva falošné poplachy (Tesco Pepsi).
          const isMultipack = (it: (typeof items)[number]) =>
            /\d+\s*[x×]\s*\d/i.test(`${it.note || ""} ${it.amount || ""} ${it.name || ""}`) ||
            /\b\d+\s*-?\s*(pack|pak|paka|balenie)\b/i.test(`${it.note || ""} ${it.name || ""}`);
          items.forEach((it, idx) => {
            if (isMultipack(it)) return;
            const r = ratioOf(it, plOf(it));
            if (r && r.suspicious) suspects.push({ idx, ratio: r.ratio, refText: r.ref.refText, weak: r.weak });
          });
          const describe = (price: string, ratio: number, refText: string) =>
            `Cena ${price} je ${ratio >= 1 ? `${ratio.toFixed(1)}× vyššia` : `${(1 / ratio).toFixed(1)}× nižšia`} (za kg/l/ks) ako ${refText} — skontroluj v letáku`;
          const byPage = new Map<number, typeof suspects>();
          for (const sx of suspects) {
            const pg = items[sx.idx].page;
            if (pg == null) continue;
            byPage.set(pg, [...(byPage.get(pg) || []), sx]);
          }
          let fixedCount = 0;
          const checkModel = (modelOverride || process.env.OPENAI_VISION_MODEL || DEFAULT_AI_MODEL).trim();
          await runPool([...byPage.entries()], MAX_CONCURRENT, async ([pageNum, list]) => {
            const pg = pageImages.find((p) => p.pageNum === pageNum);
            if (!pg) return;
            const lines = list
              .map((sx, j) => `${j}. ${items[sx.idx].name}${items[sx.idx].note ? ` (${items[sx.idx].note.slice(0, 60)})` : ""}`)
              .join("\n");
            try {
              const parsed = await callWithRetry(async () => {
                const response = await createOpenAIChatCompletion({
                  model: checkModel,
                  response_format: { type: "json_object" },
                  ...modelTuning(checkModel, 4000),
                  messages: [
                    {
                      role: "user",
                      content: [
                        {
                          type: "text",
                          text: `Look carefully at this flyer page and find each product listed below. For each one read EXACTLY what is printed: the final SALE price of ONE offer (the big highlighted price; not the crossed-out, not the "lowest price in 30 days", not the price per kg/l unless the product is sold by weight), and the amount + unit that THIS price buys. For a multipack write the pieces too, e.g. "4 x 330" + "ml" (4 cans for that price), "6 x 1,5" + "l". Read every digit and the decimal separator carefully (e.g. 299,90 vs 29,99). If a product is not on the page, set "found": false.
Products:
${lines}
Return JSON: {"checks":[{"j":0,"found":true,"price_sale":"299,90","amount":"1","unit":"kg"}]}`,
                        },
                        { type: "text", text: `=== PAGE ${pageNum} TEXT LAYER ===\n${(pg.fullTextData || pg.textData || "(no text layer)").slice(0, 6000)}` },
                        { type: "image_url", image_url: { url: `data:image/jpeg;base64,${pg.imageData}`, detail: "high" } },
                      ] as VisionContentPart[],
                    },
                  ],
                });
                const usage = response.usage;
                if (usage) {
                  tokenStats.totalPromptTokens += usage.prompt_tokens;
                  tokenStats.totalCompletionTokens += usage.completion_tokens;
                  tokenStats.totalCachedTokens += usage.prompt_tokens_details?.cached_tokens || 0;
                }
                const txt = response.choices?.[0]?.message?.content?.trim() ?? "";
                if (!txt) return null;
                try {
                  return JSON.parse(txt.slice(txt.indexOf("{"), txt.lastIndexOf("}") + 1));
                } catch {
                  return null;
                }
              });
              const checks = (parsed as { checks?: { j: number; found?: boolean; price_sale?: string; amount?: string; unit?: string }[] } | null)?.checks || [];
              for (const sx of list) {
                const it = items[sx.idx];
                const j = list.indexOf(sx);
                const c = checks.find((x) => Number(x.j) === j);
                const newPrice = c && c.found !== false ? normalizePrice(c.price_sale || "") : "";
                // gramáž z druhého čítania: „4 x 330 ml" → 1320 ml (+ poznámka „4 x 330 ml")
                let newAmount = it.amount;
                let newUnit = it.unit;
                let packNote = "";
                if (c && c.found !== false && c.amount) {
                  const rawA = String(c.amount).trim();
                  const um = rawA.match(/^(.*?)\s*(kg|g|ml|l|ks)\.?$/i);
                  const amountText = (um ? um[1] : rawA).trim();
                  const unitText = String(c.unit || (um ? um[2] : "") || it.unit).toLowerCase().trim();
                  const total = parseAmountNumber(amountText);
                  if (Number.isFinite(total) && total > 0 && ["g", "kg", "ml", "l", "ks"].includes(unitText)) {
                    newAmount = String(Math.round(total * 1000) / 1000).replace(".", ",");
                    newUnit = unitText;
                    if (/[x×]/i.test(amountText)) packNote = `${amountText.replace(/\s*[x×]\s*/i, " x ")} ${unitText}`;
                  }
                }
                const priceChanged = !!newPrice && newPrice !== normalizePrice(it.price_sale);
                const amountChanged =
                  parseAmountNumber(newAmount) !== parseAmountNumber(it.amount) || newUnit !== it.unit;
                if (newPrice && (priceChanged || amountChanged)) {
                  const cand = {
                    name: it.name,
                    price_sale: newPrice,
                    amount: newAmount,
                    unit: newUnit,
                  };
                  const pl = plOf(it);
                  let r2 = ratioOf(cand, pl);
                  if (!r2) {
                    // nová gramáž/jednotka sa nedá porovnať → skús len novú cenu
                    cand.amount = it.amount;
                    cand.unit = it.unit;
                    r2 = ratioOf(cand, pl);
                  }
                  if (r2 && !r2.suspicious) {
                    console.log(`[pricecheck] ${it.name}: ${it.price_sale} ${it.amount}${it.unit} → ${cand.price_sale} ${cand.amount}${cand.unit}`);
                    it.priceCheck = `✓ Opravené druhým čítaním: ${it.price_sale} ${it.amount} ${it.unit} → ${cand.price_sale} ${cand.amount} ${cand.unit} (${sx.refText})`;
                    it.price_sale = cand.price_sale;
                    it.amount = cand.amount;
                    it.unit = cand.unit;
                    if (packNote && cand.amount === newAmount) it.note = appendNote(it.note || "", packNote);
                    fixedCount++;
                    continue;
                  }
                }
                if (!sx.weak) it.priceCheck = describe(it.price_sale, sx.ratio, sx.refText);
              }
            } catch (e) {
              console.error(`[pricecheck] strana ${pageNum}: ${(e as Error).message}`);
              for (const sx of list) {
                if (!sx.weak) items[sx.idx].priceCheck = describe(items[sx.idx].price_sale, sx.ratio, sx.refText);
              }
            }
          });
          for (const sx of suspects)
            if (!sx.weak && !items[sx.idx].priceCheck) items[sx.idx].priceCheck = describe(items[sx.idx].price_sale, sx.ratio, sx.refText);
          console.log(
            `[pricecheck] ${refs.size} produktov s históriou, ${suspects.length} podozrivých, ${fixedCount} opravených druhým čítaním (${Date.now() - t0} ms)`,
          );
        }
      } catch (e) {
        console.error("[pricecheck] kontrola cien zlyhala:", (e as Error).message);
      }
    }

    // „kľúč@podkategória" → skutočný kľúč zaradenia + správna podkategória.
    // historyPlacementKey / aiPlacementKey ostávajú s „@" (editor ich rozloží),
    // aby návrh z histórie vedel, do ktorej podkategórie patrí.
    for (const it of items) {
      const pid = it.placementKey || "";
      if (!pid) continue;
      const parent = placementLookup[pid];
      if (parent) {
        it.placementKey = parent.placementKey;
        it.categoryKey = parent.categoryKey;
        it.subcategoryKey = parent.subcategoryKey;
      } else if (pid.includes("@")) {
        it.placementKey = splitPlacementId(pid).placementKey;
      }
    }
    // ─── Názvy, ktoré zákazník opakovane opravil (min. 2 letáky) ───
    // Úplne na konci, aby to nijaký neskorší krok neprepísal späť.
    if (learned.renames.size) {
      const nk = (n: string) => n.normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();
      const known = new Set(shopKnownNames.map(nk));
      // poistky: cieľ musí byť v databáze obchodu (zákazník ho neskôr nezmenil)
      // a pôvodný názov NESMIE byť sám platným produktom (dobrý názov sa
      // nikdy neprepisuje na podobný)
      const map = new Map(
        [...learned.renames]
          .filter(([a, b]) => known.has(nk(b)) && !known.has(nk(a)))
          .map(([a, b]) => [nk(a), b]),
      );
      for (const it of items) {
        const to = map.get(nk(it.name || ""));
        if (to && to !== it.name) {
          console.log(`[learn] „${it.name}" → „${to}" (zákazník takto opravil v ≥2 letákoch)`);
          it.name = to;
        }
      }
    }
    // ─── Zaradenia, ktoré zákazník ručne opravil ───
    // Jeho voľba má prednosť pred históriou aj AI (rovnaký názov v krajine).
    if (placementFixes.size) {
      let applied = 0;
      for (const it of items) {
        const f = placementFixes.get(nameKey(it.name || ""));
        if (!f) continue;
        const id = placementId(f.placementKey, f.subcategoryKey);
        const parent = placementLookup[id] || placementLookup[f.placementKey];
        if (!parent || parent.subcategoryKey !== f.subcategoryKey) continue;
        if (it.placementKey === id && it.subcategoryKey === parent.subcategoryKey) continue;
        it.placementKey = id;
        it.categoryKey = parent.categoryKey;
        it.subcategoryKey = parent.subcategoryKey;
        applied++;
      }
      if (applied) console.log(`[learn] ${applied} zaradení podľa zákazníkových opráv`);
    }

    // ─── Produkty, ktoré zákazník opakovane maže ───
    // Zmazané aspoň v 2 rôznych letákoch tohto obchodu (nie ako duplicita ani
    // pre chýbajúce zaradenie) a v databáze obchodu nikdy uložené → vynechá sa.
    // Zákazník vidí v hlásení, čo sa vynechalo.
    if (learned.deleted?.size) {
      const known = new Set(shopKnownNames.map(nameKey));
      const skipped: string[] = [];
      for (let i = items.length - 1; i >= 0; i--) {
        const k = nameKey(items[i].name || "");
        if (k && learned.deleted.has(k) && !known.has(k)) {
          skipped.push(items[i].name);
          items.splice(i, 1);
        }
      }
      if (skipped.length) {
        console.log(`[learn] vynechané (zákazník ich zmazal v ≥2 letákoch): ${skipped.join(", ")}`);
        coverageWarnings.push(`Vynechané podľa tvojich predošlých mazaní (${skipped.length}): ${skipped.slice(0, 8).join(", ")}${skipped.length > 8 ? "…" : ""}`);
      }
    }

    // ─── Možné duplicity (ten istý produkt na inej strane) ───
    // Rovnaká cena aj gramáž a názov jedného je obsiahnutý v druhom
    // („Smetana ke šlehání" ⊂ „Smetana ke šlehání 31%"). Len označenie.
    {
      const tk = (n: string) => new Set(nameKey(n).split(" ").filter((w) => w.length > 1));
      const am = (it: { amount?: string; unit?: string }) => `${String(it.amount || "").replace(",", ".").replace(/\s+/g, "")}${String(it.unit || "").toLowerCase()}`;
      let marked = 0;
      for (let i = 0; i < items.length; i++) {
        const a = items[i];
        if (a.dupOf) continue;
        const ta = tk(a.name || "");
        if (ta.size < 1) continue;
        for (let j = 0; j < i; j++) {
          const b = items[j];
          if (a.page === b.page || normalizePrice(a.price_sale) !== normalizePrice(b.price_sale) || am(a) !== am(b)) continue;
          const tb = tk(b.name || "");
          const [small, big] = ta.size <= tb.size ? [ta, tb] : [tb, ta];
          const inter = [...small].filter((w) => big.has(w)).length;
          if (small.size >= 1 && inter === small.size && (small.size >= 2 || big.size <= 2)) {
            a.dupOf = `Možná duplicita: rovnaký produkt aj na str. ${b.page} („${b.name}", ${b.price_sale})`;
            marked++;
            break;
          }
        }
      }
      if (marked) console.log(`[dupes] ${marked} možných duplicít označených`);
    }

    const pricedItems = sortByReadingOrder(items.filter(hasPrice), (pageNum) => {
      try {
        const pg = doc.loadPage(pageNum - 1);
        const [, , w, h] = pg.getBounds();
        const json = JSON.parse(pg.toStructuredText().asJSON()) as {
          blocks?: { lines?: { text?: string; bbox?: { x: number; y: number; w: number; h: number } }[] }[];
        };
        const lines: TextLine[] = [];
        for (const b of json.blocks || [])
          for (const l of b.lines || [])
            if (l.text && l.bbox)
              lines.push({ text: l.text, cx: l.bbox.x + l.bbox.w / 2, cy: l.bbox.y + l.bbox.h / 2 });
        return { lines, width: w || 1, height: h || 1 };
      } catch {
        return null;
      }
    });
    if (pricedItems.length < items.length) {
      const dropped = items.filter((p) => !hasPrice(p));
      console.log(
        `[filter] Removed ${dropped.length} without price: ${dropped.map((p) => p.name).join(", ")}`,
      );
    }

    // Final token summary log
    const totalTokens =
      tokenStats.totalPromptTokens + tokenStats.totalCompletionTokens;
    // Približné cenníky ($ za 1M tokenov: vstup, vstup z cache, výstup).
    // Pri neznámom modeli sa ráta ako predvolený model.
    const PRICES: Record<string, [number, number, number]> = {
      "gpt-4.1-mini": [0.4, 0.1, 1.6],
      "gpt-6-luna": [0.1, 0.01, 0.5],
      "gpt-4.1-nano": [0.1, 0.025, 0.4],
      "gpt-5-mini": [0.25, 0.025, 2.0],
      "gpt-5-nano": [0.05, 0.005, 0.4],
      "gemini-2.5-flash-lite": [0.1, 0.025, 0.4],
      "gemini-2.5-flash": [0.3, 0.075, 2.5],
    };
    const usedModel = (
      modelOverride || process.env.OPENAI_VISION_MODEL || DEFAULT_AI_MODEL
    ).trim();
    const [pIn, pCached, pOut] = PRICES[usedModel.split("@")[0]] || PRICES[DEFAULT_AI_MODEL];
    const estimateCost = (
      promptTokens: number,
      cachedTokens: number,
      completionTokens: number,
    ) =>
      ((promptTokens - cachedTokens) / 1_000_000) * pIn +
      (cachedTokens / 1_000_000) * pCached +
      (completionTokens / 1_000_000) * pOut;

    const cachedPromptTokens = tokenStats.totalCachedTokens;
    const costUsd = estimateCost(
      tokenStats.totalPromptTokens,
      cachedPromptTokens,
      tokenStats.totalCompletionTokens,
    );
    // Cost of the text-only second-pass classification calls (subset of total).
    const classifyCostUsd = estimateCost(
      tokenStats.classifyPromptTokens,
      tokenStats.classifyCachedTokens,
      tokenStats.classifyCompletionTokens,
    );
    console.log(`[tokens] ===== SUMMARY =====`);
    console.log(
      `[tokens] Prompt tokens total:     ${tokenStats.totalPromptTokens} (cached ${cachedPromptTokens})`,
    );
    console.log(
      `[tokens] Completion tokens total: ${tokenStats.totalCompletionTokens}`,
    );
    console.log(`[tokens] Grand total:             ${totalTokens}`);
    console.log(
      `[tokens] Classification pass:     prompt=${tokenStats.classifyPromptTokens} (cached ${tokenStats.classifyCachedTokens}) compl=${tokenStats.classifyCompletionTokens} → $${classifyCostUsd.toFixed(4)}`,
    );
    console.log(
      `[tokens] Est. total cost (USD):   $${costUsd.toFixed(4)} (all-in: vision prompt incl. images + completion + classification pass)`,
    );
    console.log(
      `[tokens] knownProducts chars:     ${knownProductsPrompt.length} ≈ ${Math.round(knownProductsPrompt.length / 4)} est. tokens`,
    );

    const result: Record<string, unknown> = {
      meta,
      items: pricedItems,
      detectedShop: detectedShop ?? null,
      detectedCountry: detectedCountry ?? null,
      coverageWarnings,
      tokenStats: {
        promptTokens: tokenStats.totalPromptTokens,
        cachedPromptTokens: tokenStats.totalCachedTokens,
        completionTokens: tokenStats.totalCompletionTokens,
        totalTokens,
        estimatedCostUsd: parseFloat(costUsd.toFixed(4)),
        classificationPass: {
          promptTokens: tokenStats.classifyPromptTokens,
          cachedPromptTokens: tokenStats.classifyCachedTokens,
          completionTokens: tokenStats.classifyCompletionTokens,
          estimatedCostUsd: parseFloat(classifyCostUsd.toFixed(4)),
        },
        batches: tokenStats.batches,
        knownProductsChars: knownProductsPrompt.length,
      },
      debugSettings: {
        accuracyMode: ACCURACY_MODE,
        renderScale: RENDER_SCALE,
        jpegQuality: JPEG_QUALITY,
        pageTextLimit: PAGE_TEXT_LIMIT,
        imageDetail: IMAGE_DETAIL,
        visionBatchSize: VISION_BATCH_SIZE,
        autoBatchByDensity: AUTO_BATCH_BY_DENSITY,
        maxConcurrent: MAX_CONCURRENT,
      },
    };

    // Clean up temp PDF from Supabase Storage (must await before returning, Vercel kills process after response)
    if (tempStoragePath && sbClient) {
      try {
        await sbClient.storage.from("cap-data").remove([tempStoragePath]);
      } catch (e: unknown) {
        console.error("Failed to delete temp PDF:", e);
      }
    }

    return Response.json(result);
  } catch (err) {
    // Clean up temp PDF even on error
    if (tempStoragePath && sbClient) {
      try {
        await sbClient.storage.from("cap-data").remove([tempStoragePath]);
      } catch {
        /* ignore */
      }
    }
    const message = err instanceof Error ? err.message : "Neznáma chyba";
    console.error("Chyba pri spracovaní PDF:", message);
    return Response.json({ error: message, success: false }, { status: 500 });
  }
}

export async function GET() {
  return Response.json({
    message: "PDF Parser API (Text only - OpenAI)",
    status: "ready",
    apiKeyConfiguredInSupabaseFunction: true,
  });
}
