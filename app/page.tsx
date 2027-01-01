"use client";

import React, { useMemo, useState, useEffect, useRef } from "react";
import {
  normalizeSkDate,
  normalizePrice as canonicalizePrice,
  calculateUnitPrice,
  normalizeNameKey,
} from "../lib/normalize";
import NotifikacieModal from "./components/NotifikacieModal";
import LetakyModal from "./components/LetakyModal";
import hierarchyData from "../assets/hierarchia.json";
import skLabels from "../assets/langs/sk.json";
import czLabels from "../assets/langs/cs.json";
import plLabels from "../assets/langs/pl.json";

type HierarchyCategory = {
  "Kategória": string;
  "Podkategórie": HierarchySubcategory[];
};

type HierarchySubcategory = {
  "Podkategória": string;
  "Zaradenia": HierarchyPlacement[];
};

type HierarchyPlacement = {
  "Zaradenie": string;
  "Produkty": FlyerProduct[];
};

type FlyerProduct = {
  "Názov": string;
  "Kategória": string;
  "Podkategória": string;
  "Zaradenie": string;
  "Množstvo": string;
  "Merná jednotka": string;
  "Bežná cena za bal.": string;
  "Bežná jednotková cena": string;
  "Akciová cena": string;
  "Akciová jednotková cena": string;
  "Doplnková Informácia": string;
  "Dátum akcie od": string;
  "Dátum akcie do": string;
  "Obchody"?: string[];
  // Akcia platí len s vernostnou kartou / aplikáciou, resp. s kupónom.
  "Vyžaduje kartu"?: boolean;
  "Vyžaduje kupón"?: boolean;
  // Strana PDF letáka, na ktorej produkt je — appka podľa nej otvorí leták
  // rovno na správnej strane (klepnutie na produkt v nákupnom zozname).
  "Strana letáka"?: number;
};

type ProductEntry = {
  id: string;
  product: FlyerProduct;
};

type LoadedProductRef = {
  categoryIndex: number;
  subcategoryIndex: number;
  placementIndex: number;
  productIndex: number;
};

type LoadedProductEntry = {
  id: string;
  name: string;
  product: FlyerProduct;
  categoryKey: string;
  subcategoryKey: string;
  placementKey: string;
  ref: LoadedProductRef;
};

type AiExtractItem = {
  name: string;
  amount?: string;
  unit?: string;
  price_sale?: string;
  price_regular?: string;
  note?: string;
  date_from?: string;
  date_to?: string;
  page?: number | null;
  product?: FlyerProduct;
  match?: null;
  suggestions?: [];
  categoryKey?: string;
  subcategoryKey?: string;
  placementKey?: string;
  requiresCard?: boolean;
  requiresCoupon?: boolean;
  /** Pamäť zaradení: kam sa produkt zaraďoval doteraz (count z total). */
  historyPlacementKey?: string;
  historyCount?: number;
  historyTotal?: number;
  /** Pôvodná voľba AI, ak ju história automaticky opravila. */
  aiPlacementKey?: string;
  /** Zaradenie zmenil človek → pri uložení má prednosť pred zaradením z DB. */
  placementEdited?: boolean;
  /** Výsledok „🔎 Skontrolovať zaradenia" (dôvod + návrh zaradenia). */
  checkIssue?: string;
  checkSuggest?: string;
  checkSuggestSub?: string;
  /** Kontrola ceny podľa databázy („⚠ …" = skontroluj, „✓ Opravené…" = info). */
  priceCheck?: string;
  /** Možná duplicita (ten istý produkt na inej strane) — len upozornenie. */
  dupOf?: string;
  /** Záznam opráv: id a pôvodný návrh AI (porovná sa s tým, čo sa nahralo). */
  aiId?: string;
  aiOrig?: AiOrig;
};

type AiOrig = {
  name: string;
  price_sale: string;
  amount: string;
  unit: string;
  placementKey: string;
  subcategoryKey: string;
};

// Označí produkty z AI (id + pôvodné hodnoty) — pri nahratí sa z toho spočíta,
// čo zákazník opravil, zmazal a pridal (učenie / presnosť podľa obchodu).
type AiRunOrig = AiOrig & { page: number | null };
const stampAiItems = (items: AiExtractItem[], runRef: { current: Map<string, AiRunOrig> }): AiExtractItem[] =>
  items.map((it) => {
    const aiId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    runRef.current.set(aiId, {
      name: it.name,
      price_sale: it.price_sale || "",
      amount: it.amount || "",
      unit: it.unit || "",
      placementKey: it.placementKey || "",
      subcategoryKey: it.subcategoryKey || "",
      page: it.page ?? null,
    });
    return {
      ...it,
      aiId,
      aiOrig: {
        name: it.name,
        price_sale: it.price_sale || "",
        amount: it.amount || "",
        unit: it.unit || "",
        placementKey: it.placementKey || "",
        subcategoryKey: it.subcategoryKey || "",
      },
    };
  });

/** Kategória a podkategória k zaradeniu (podľa hierarchie). */
const placementPath = (pkOrId: string, subKey?: string) => {
  // „mozarella@m_kk_a_taven_syry" (zaradenie vo viacerých podkategóriách)
  const [pk, idSub] = (pkOrId || "").split("@");
  if (idSub && !subKey) subKey = idSub;
  for (const c of hierarchy) {
    for (const sub of c["Podkategórie"] || []) {
      if (subKey && sub["Podkategória"] !== subKey) continue;
      if ((sub["Zaradenia"] || []).some((z) => z["Zaradenie"] === pk)) {
        return { categoryKey: c["Kategória"], subcategoryKey: sub["Podkategória"], placementKey: pk };
      }
    }
  }
  return null;
};

type AiExtractMeta = {
  date_from?: string;
  date_to?: string;
};

const hierarchy = hierarchyData as HierarchyCategory[];
const languageMap = {
  sk: skLabels,
  cz: czLabels,
  pl: plLabels,
} as Record<string, Record<string, string>>;
const labelMap = skLabels as Record<string, string>;

const unitOptions = ["g", "kg", "ml", "l", "ks", "bal"];

// helper removed - use `locLabelFor` instead

const toText = (value: unknown): string => {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
};

const toPageNumber = (value: unknown): number | null => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
};

const normalizeAiExtractItem = (item: unknown): AiExtractItem => {
  const src = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
  return {
    name: toText(src.name),
    amount: toText(src.amount),
    unit: toText(src.unit),
    price_sale: toText(src.price_sale),
    price_regular: toText(src.price_regular),
    note: toText(src.note),
    date_from: toText(src.date_from),
    date_to: toText(src.date_to),
    page: toPageNumber(src.page),
    categoryKey: toText(src.categoryKey),
    subcategoryKey: toText(src.subcategoryKey),
    placementKey: toText(src.placementKey),
    requiresCard: src.requiresCard === true,
    requiresCoupon: src.requiresCoupon === true,
    historyPlacementKey: toText(src.historyPlacementKey),
    historyCount: typeof src.historyCount === "number" ? src.historyCount : 0,
    historyTotal: typeof src.historyTotal === "number" ? src.historyTotal : 0,
    aiPlacementKey: toText(src.aiPlacementKey),
    priceCheck: toText(src.priceCheck),
    dupOf: toText(src.dupOf),
  };
};

// calculateUnitPrice + date/price canonicalization now live in lib/normalize.ts
// (shared with the API routes — single source of truth).
// Ručne zadaná cena: „1.69 €" → „1,69" (mena by appke rozbila čítanie ceny).
const normalizePrice = (value: string) => canonicalizePrice((value || "").replace(/\./g, ",").trim());

const foldSpecialLatin = (s: string) =>
  (s || "")
    // PL
    .replace(/ł/g, "l")
    .replace(/Ł/g, "l")
    // bonus (neškodí)
    .replace(/đ/g, "d")
    .replace(/Đ/g, "d")
    .replace(/ß/g, "ss")
    .replace(/ø/g, "o")
    .replace(/Ø/g, "o")
    .replace(/æ/g, "ae")
    .replace(/Æ/g, "ae")
    .replace(/œ/g, "oe")
    .replace(/Œ/g, "oe");

const normalizeKey = (value: string) =>
  foldSpecialLatin(value)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();

// “zlepená” verzia – odstráni medzery, pomlčky, bodky… nech ostane len a-z/0-9
const normalizeKeyTight = (value: string) =>
  normalizeKey(value).replace(/[^a-z0-9]+/g, "");

const GLOBAL_SHOP_TOKEN = "global";
const SHOP_ALIASES: Record<string, string> = {
  billa: "billa",
  coopjednota: "potraviny",
  coopjednotasupermarket: "supermarket",
  cooptempo: "tempo",
  fresh: "fresh",
  kaufland: "kaufland",
  lidl: "lidl",
  milkagro: "milkagro",
  mojobchod: "mojobchod",
  tescohypermarket: "tescohypermarket",
  tescosupermarket: "tescosupermarket",
  biedronka: "biedronka",
  auchanhypermarket: "auchanhipermarket",
  auchanhipermarket: "auchanhipermarket",
  auchansupermarket: "auchansupermarket",
  aldi: "aldi",
  dino: "dino",
  netto: "netto",
  carrefour: "carrefour",
  carrefourmarket: "carrefourmarket",
  carrefourexpress: "carrefourexpress",
  stokrotkaexpress: "stokrotkaexpress",
  stokrotkamarket: "stokrotkamarket",
  stokrotkasupermarket: "stokrotkasupermarket",
  zabka: "zabka",
  potraviny: "potraviny",
};
const normalizeShopToken = (value: string) => {
  const normalized = normalizeKeyTight(value);
  return SHOP_ALIASES[normalized] ?? normalized;
};
const productMatchesShop = (product: FlyerProduct, shopKey: string) => {
  const target = normalizeShopToken(shopKey);
  const tokens = (product["Obchody"] ?? []).map(normalizeShopToken);
  if (tokens.length === 0) return true;
  if (tokens.includes(GLOBAL_SHOP_TOKEN)) return true;

  const allowedTargets = new Set([target]);
  if (target === "tempo") {
    allowedTargets.add("potraviny");
  }
  if (target === "supermarket") {
    allowedTargets.add("potraviny");
    allowedTargets.add("tempo");
  }
  if (target === "tescohypermarket") {
    allowedTargets.add("tescosupermarket");
  }
  if (target === "stokrotkamarket") {
    allowedTargets.add("stokrotkaexpress");
  }
  if (target === "stokrotkasupermarket") {
    allowedTargets.add("stokrotkamarket");
    allowedTargets.add("stokrotkaexpress");
  }
  if (target === "auchanhipermarket") {
    allowedTargets.add("auchansupermarket");
  }
  if (target === "carrefourmarket") {
    allowedTargets.add("carrefourexpress");
  }
  if (target === "carrefour") {
    allowedTargets.add("carrefourmarket");
    allowedTargets.add("carrefourexpress");
  }

  return tokens.some((token) => allowedTargets.has(token));
};

// Jeden záznam tak, ako leží v publikovanom letáku (/api/flyer-products).
type FlyerSearchHit = {
  slot: string;
  name: string;
  amount: string;
  unit: string;
  priceRegular: string;
  priceSale: string;
  priceSaleUnit: string;
  info: string;
  dateFrom: string;
  dateTo: string;
  category: string;
  subcategory: string;
  placement: string;
  // Akcia platí len s vernostnou kartou / aplikáciou obchodu.
  requiresCard: boolean;
  // Akcia platí len s kupónom.
  requiresCoupon: boolean;
  inDb: boolean;
};

// ✅ jeden matcher pre všetko (názvy, info, zoznam…)
const matchesSearch = (candidate: string, query: string) => {
  const q = normalizeKey(query);
  if (!q) return true;

  const c = normalizeKey(candidate);
  if (c.includes(q)) return true;

  const qt = normalizeKeyTight(query);
  const ct = normalizeKeyTight(candidate);
  return qt.length > 0 && ct.includes(qt);
};




const parseDateFromSk = (dateStr: string): Date | null => {
  if (!dateStr) return null;
  const [day, month, year] = dateStr.split(".");
  return new Date(`${year}-${month}-${day}`);
};

const formatDateToSk = (date: Date): string => {
  const day = String(date.getDate()).padStart(2, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const year = date.getFullYear();
  return `${day}.${month}.${year}`;
};

const getDateDifference = (dateFrom: string, dateTo: string): number => {
  const from = parseDateFromSk(dateFrom);
  const to = parseDateFromSk(dateTo);
  if (!from || !to) return 0;
  return Math.floor((to.getTime() - from.getTime()) / (1000 * 60 * 60 * 24));
};

const addDaysToDate = (dateStr: string, days: number): string => {
  const date = parseDateFromSk(dateStr);
  if (!date) return "";
  date.setDate(date.getDate() + days);
  return formatDateToSk(date);
};

const getTodayDate = (): string => {
  const today = new Date();
  return formatDateToSk(today);
};

// Canonicalize any user/AI date to "DD.MM.YYYY" (zero-padded) so the flyer file and
// the DB never hold mixed formats (e.g. "24.6.2026" vs "24.06.2026"), which break the
// <input type="date"> round-trip and confuse consumers. Unparseable input is kept as-is.
// Status line for a DB product update, including the flyer-file sync result
// returned by /api/master-products/update.
const formatDbUpdateStatus = (payload: {
  flyers?: {
    updatedFiles?: string[];
    updatedProducts?: number;
    insertedFiles?: string[];
    insertedShops?: string[];
    warnings?: string[];
  };
}): string => {
  const f = payload?.flyers;
  const addedShops = f?.insertedShops?.length ? f.insertedShops.join(", ") : "";
  let msg = addedShops
    ? `Produkt pridaný do obchodu ${addedShops} (databáza).`
    : "Produkt v databáze bol upravený.";
  if (f?.insertedFiles?.length) {
    msg += ` Vložený do letáka: ${f.insertedFiles.join(", ")}.`;
  }
  if (f?.updatedFiles?.length) {
    msg += ` Aktualizovaný aj v letákoch (${f.updatedFiles.length}): ${f.updatedFiles.join(", ")}.`;
  } else if (!f?.insertedFiles?.length) {
    msg += " V letákoch na serveri sa nenašiel.";
  }
  if (f?.warnings?.length) {
    msg += ` ⚠ ${f.warnings.join(" · ")}`;
  }
  return msg;
};

const formatDateRange = (dateFrom?: string, dateTo?: string) => {
  if (dateFrom && dateTo) {
    if (dateFrom === dateTo) return dateFrom;
    return `${dateFrom} – ${dateTo}`;
  }
  if (dateFrom) return `od ${dateFrom}`;
  if (dateTo) return `do ${dateTo}`;
  return "";
};

const makeId = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(16).slice(2)}`;

export default function Home() {
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [palette, setPalette] = useState("blue");
  const [customPalette, setCustomPalette] = useState({
    background: "#ffffff",
    form: "#e9eef2",
  });
  const [showCustomPalette, setShowCustomPalette] = useState(false);
  const [language, setLanguage] = useState("sk");
  const [aiCountry, setAiCountry] = useState("");
  const [aiPdfFile, setAiPdfFile] = useState<File | null>(null);
  const [aiExtracted, setAiExtracted] = useState<AiExtractItem[]>([]);
  // Bulk date range (DD.MM.YYYY) applied to the whole flyer.
  const [bulkDateFrom, setBulkDateFrom] = useState("");
  const [bulkDateTo, setBulkDateTo] = useState("");
  // Per-page date range (DD.MM.YYYY), keyed by page number.
  const [pageDates, setPageDates] = useState<
    Record<number, { from: string; to: string }>
  >({});
  const [aiExtractMeta, setAiExtractMeta] = useState<AiExtractMeta>({});
  const [aiExtractStatus, setAiExtractStatus] = useState("");
  const [aiExtractError, setAiExtractError] = useState("");
  const [aiDebugText, setAiDebugText] = useState("");
  const [aiEditingIdx, setAiEditingIdx] = useState<number | null>(null);
  const [aiDetectedShop, setAiDetectedShop] = useState("");
  const [aiDetectedCountry, setAiDetectedCountry] = useState("");
  const [aiShop, setAiShop] = useState("");
  const [aiSaveModal, setAiSaveModal] = useState(false);
  const [aiSaveShop, setAiSaveShop] = useState("");
  const [aiSaveCountry, setAiSaveCountry] = useState("sk");
  const [aiSaveStatus, setAiSaveStatus] = useState<{ ok: boolean; msg: string } | null>(null);
  // Indexy produktov s neplatným dátumom akcie — zvýraznia sa červeno a
  // upload sa zablokuje, kým sa neopravia (inak by ich server vyradil).
  const [aiInvalidDates, setAiInvalidDates] = useState<Set<number>>(new Set());

  // JEDINÁ kontrola dátumov (na prvý klik na Nahrať): rok starší ako aktuálny
  // (napr. 2025, keď je 2026 — preklep/zlý rok z AI). Nič iné sa nekontroluje —
  // letáky sa nahrávajú aj DOPREDU, budúce ani "expirované" dátumy neriešime.
  const validateAiDatesForUpload = (): boolean => {
    const currentYear = new Date().getFullYear();
    const oldYear: number[] = [];
    aiExtracted.forEach((it, i) => {
      for (const raw of [normalizeSkDate(it.date_from), normalizeSkDate(it.date_to)]) {
        const m = raw.match(/(\d{4})/);
        if (m && Number(m[1]) < currentYear) {
          oldYear.push(i);
          return;
        }
      }
    });
    if (oldYear.length > 0) {
      setAiInvalidDates(new Set(oldYear));
      const names = oldYear
        .slice(0, 5)
        .map((i) => aiExtracted[i]?.name || "?")
        .join("; ");
      setAiExtractError(
        `⚠️ ${oldYear.length} produktov má dátum so STARÝM ROKOM (menším ako ${currentYear}): ${names}${oldYear.length > 5 ? "…" : ""}. Oprav červené polia a klikni Nahrať znova.`
      );
      return false;
    }
    setAiInvalidDates(new Set());
    setAiExtractError("");
    return true;
  };

  // Stabilný kľúč „rovnakej" položky — všetky polia VRÁTANE zaradenia.
  const aiDupKey = (it: AiExtractItem) =>
    [
      normalizeKey(it.name || ""),
      String(it.amount || "").toLowerCase().replace(/,/g, ".").replace(/\s+/g, " ").trim(),
      String(it.unit || "").toLowerCase().trim(),
      canonicalizePrice(it.price_sale),
      canonicalizePrice(it.price_regular),
      (it.note || "").trim().toLowerCase(),
      normalizeSkDate(it.date_from),
      normalizeSkDate(it.date_to),
      it.categoryKey || "",
      it.subcategoryKey || "",
      it.placementKey || "",
    ].join("|");

  // ŽIVÉ vyznačenie rovnakých položiek. Nič sa NEMAŽE ani neblokuje —
  // len sa červeno obtiahnu, nech si zákazník skontroluje, či tam obe patria.
  // Prepočíta sa automaticky pri každej úprave/zmazaní.
  const aiDupRows = useMemo(() => {
    const groups = new Map<string, number[]>();
    aiExtracted.forEach((it, i) => {
      if (!it.name?.trim()) return;
      const k = aiDupKey(it);
      groups.set(k, [...(groups.get(k) ?? []), i]);
    });
    const dup = new Set<number>();
    for (const idxs of groups.values()) {
      if (idxs.length > 1) idxs.forEach((i) => dup.add(i));
    }
    return dup;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [aiExtracted]);

  // Platné kľúče (kat||podkat||zaradenie) z hierarchie — produkt s kľúčom mimo
  // tejto množiny sa NEDÁ zaradiť do letáka.
  const hierValidKeys = useMemo(() => {
    const s = new Set<string>();
    for (const c of hierarchy)
      for (const sub of c["Podkategórie"] ?? [])
        for (const z of sub["Zaradenia"] ?? [])
          s.add(`${c["Kategória"]}||${sub["Podkategória"]}||${z["Zaradenie"]}`);
    return s;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Riadky, ktoré sa do letáka NEDOSTANÚ (prázdny názov alebo zaradenie mimo
  // hierarchie). Sú viditeľné v zozname (oranžovo vyznačené), ale NErátajú sa
  // do počtu na tlačidle — aby číslo na tlačidle = počet reálne nahraných.
  const aiUnplacedRows = useMemo(() => {
    const set = new Set<number>();
    aiExtracted.forEach((it, i) => {
      if (!it.name?.trim()) {
        set.add(i);
        return;
      }
      const key = `${it.categoryKey || ""}||${it.subcategoryKey || ""}||${it.placementKey || ""}`;
      if (!hierValidKeys.has(key)) set.add(i);
    });
    return set;
  }, [aiExtracted, hierValidKeys]);

  // JEDNO číslo všade: nahráva sa VŠETKO zo zoznamu (aj položky bez zaradenia
  // idú do letáka, len sa v appke zobrazia až po doplnení zaradenia). Takže
  // počet na tlačidle = počet v zozname = počet po nahratí. Žiadne rozdielne
  // číslo, ktoré by zákazníka stresovalo.
  const aiUploadableCount = aiExtracted.length;

  // „Len na kontrolu": skryje riadky bez akéhokoľvek upozornenia, aby zákazník
  // nemusel prechádzať celý leták (300+ produktov) — len to, čo treba overiť.
  const [aiOnlyFlagged, setAiOnlyFlagged] = useState(false);
  const [aiShowHelp, setAiShowHelp] = useState(false);
  const [aiWarnDetail, setAiWarnDetail] = useState(false);

  // ── BLOKUJÚCA kontrola cien ────────────────────────────────────────────────
  // Celá mobilná appka stojí na jednotkovej cene (porovnávanie obchodov), takže
  // produkt bez nej je nepoužiteľný. A cena 0,01 € je takmer vždy preklik alebo
  // zle prečítaný údaj. Kontroluje sa ŽIVO (pri každej úprave) a nahrávanie sa
  // pri chybe nespustí — riadky sú červené a v hláške je aj číslo strany.
  const aiPriceIssues = useMemo(() => {
    const map = new Map<number, string>();
    aiExtracted.forEach((it, i) => {
      if (!it.name?.trim()) return; // bezmenné rieši aiUnplacedRows
      const priceRaw = canonicalizePrice(it.price_sale);
      const priceNum = parseFloat(String(priceRaw).replace(",", "."));
      if (!priceRaw || Number.isNaN(priceNum)) {
        map.set(i, "chýba akciová cena");
        return;
      }
      if (priceNum <= 0.01) {
        map.set(i, `podozrivá cena ${priceRaw}`);
        return;
      }
      // Jednotková cena sa počíta z ceny + množstva + jednotky; keď vyjde
      // prázdna, chýba/nesedí množstvo alebo jednotka.
      const unitPrice = calculateUnitPrice(
        it.price_sale || "",
        it.amount || "",
        it.unit || "",
      );
      if (!unitPrice) {
        map.set(
          i,
          !String(it.amount || "").trim()
            ? "chýba množstvo → nedá sa vypočítať jednotková cena"
            : "nedá sa vypočítať jednotková cena",
        );
        return;
      }
      const unitNum = parseFloat(unitPrice.replace(",", "."));
      if (Number.isNaN(unitNum) || unitNum <= 0.01) {
        map.set(i, `podozrivá jednotková cena ${unitPrice}`);
      }
    });
    return map;
  }, [aiExtracted]);

  // Riadok, ktorý treba pozrieť (pre prepínač „Len na kontrolu").
  const aiRowFlagged = (it: AiExtractItem, i: number): boolean =>
    aiPriceIssues.has(i) ||
    aiDupRows.has(i) ||
    aiUnplacedRows.has(i) ||
    aiInvalidDates.has(i) ||
    Boolean(it.checkIssue) ||
    Boolean(it.priceCheck) ||
    Boolean(it.dupOf) ||
    Boolean(
      it.historyPlacementKey &&
        it.historyPlacementKey !== it.placementKey &&
        it.historyPlacementKey !== `${it.placementKey}@${it.subcategoryKey}`,
    ) ||
    /prepočítané|přepočteno|przeliczone/i.test(it.note || "");

  const validateAiPricesForUpload = (): boolean => {
    if (aiPriceIssues.size === 0) return true;
    // Zhrnutie po stranách, nech vie zákazník kam ísť.
    const byPage = new Map<string, string[]>();
    for (const [idx, reason] of aiPriceIssues) {
      const it = aiExtracted[idx];
      const page = it?.page != null ? `str. ${it.page}` : "bez strany";
      const list = byPage.get(page) ?? [];
      list.push(`„${it?.name || "?"}" (${reason})`);
      byPage.set(page, list);
    }
    const parts = [...byPage.entries()]
      .slice(0, 6)
      .map(([page, items]) => `${page}: ${items.slice(0, 3).join(", ")}${items.length > 3 ? ` +${items.length - 3} ďalších` : ""}`);
    setAiExtractError(
      `⛔ Nahrávanie zastavené — ${aiPriceIssues.size} ${aiPriceIssues.size === 1 ? "produkt má" : "produktov má"} chybnú cenu (červené v zozname). ${parts.join(" · ")}${byPage.size > 6 ? " · …" : ""} Oprav ich a klikni Nahrať znova.`,
    );
    return false;
  };

  const [isAiSaving, setIsAiSaving] = useState(false);
  const [isAiExtracting, setIsAiExtracting] = useState(false);
  const [isAiChecking, setIsAiChecking] = useState(false);
  // Nahratie letáka na PREZERANIE v appke (rozreže PDF na strany).
  const [isFlyerUploading, setIsFlyerUploading] = useState(false);
  const [showLetakyModal, setShowLetakyModal] = useState(false);
  // Platnosť akcie — appka podľa nej rozlišuje aktuálny a nový leták a po
  // skončení akcie leták prestane zobrazovať.
  const [flyerDateFrom, setFlyerDateFrom] = useState("");
  const [flyerDateTo, setFlyerDateTo] = useState("");
  /** Kedy poslať upozornenie na nový leták ("" = hneď po nahratí). */
  const [flyerNotifyAt, setFlyerNotifyAt] = useState("");
  const [flyerUploadMsg, setFlyerUploadMsg] = useState<
    { ok: boolean; text: string } | null
  >(null);
  const [aiElapsedSec, setAiElapsedSec] = useState(0);
  // id všetkých produktov, ktoré navrhla AI v tejto analýze (záznam opráv)
  const aiRunIdsRef = useRef<Map<string, AiRunOrig>>(new Map());
  const [shop, setShop] = useState("billa");
  const [categoryKey, setCategoryKey] = useState(
    hierarchy[0]?.["Kategória"] ?? ""
  );
  const [subcategoryKey, setSubcategoryKey] = useState(
    hierarchy[0]?.["Podkategórie"]?.[0]?.["Podkategória"] ?? ""
  );
  const [placementKey, setPlacementKey] = useState(
    hierarchy[0]?.["Podkategórie"]?.[0]?.["Zaradenia"]?.[0]?.["Zaradenie"] ??
      ""
  );
  const [form, setForm] = useState({
    name: "",
    amount: "",
    unit: "kg",
    priceRegular: "",
    priceRegularUnit: "",
    priceSale: "",
    priceSaleUnit: "",
    info: "",
    dateFrom: "",
    dateTo: "",
  });
  const [products, setProducts] = useState<ProductEntry[]>([]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [loadedFlyer, setLoadedFlyer] = useState<HierarchyCategory[] | null>(null);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [isUploading, setIsUploading] = useState(false);
  const [showNotifModal, setShowNotifModal] = useState(false);
  const [bucketPath, setBucketPath] = useState("sk");
  const [editingLoadedRef, setEditingLoadedRef] = useState<LoadedProductRef | null>(null);
  const [dbEditRef, setDbEditRef] = useState<LoadedProductRef | null>(null);
  const [previewProduct, setPreviewProduct] = useState<{
    id?: string;
    name: string;
    product: FlyerProduct;
    categoryKey: string;
    subcategoryKey: string;
    placementKey: string;
    ref?: LoadedProductRef;
  } | null>(null);
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [filteredSuggestions, setFilteredSuggestions] = useState<typeof loadedProductsList>([]);
  // Hľadanie priamo v publikovaných letákoch (to, čo reálne vidí appka).
  // Oddelené od hľadania hore, ktoré ide do databázy — v letáku sú aj záznamy,
  // ku ktorým sa cez databázu nedá dostať (staršie týždne, druhá veľkosť
  // toho istého názvu), a tie sa inak nedajú ani nájsť, ani zmazať.
  const [flyerSearchTerm, setFlyerSearchTerm] = useState("");
  const [flyerSearchItems, setFlyerSearchItems] = useState<FlyerSearchHit[]>([]);
  const [flyerSearchKey, setFlyerSearchKey] = useState("");
  const [flyerSearchLoading, setFlyerSearchLoading] = useState(false);
  const [flyerSearchError, setFlyerSearchError] = useState("");
  const [flyerSearchOnlyOrphans, setFlyerSearchOnlyOrphans] = useState(false);
  const [flyerDeletingKey, setFlyerDeletingKey] = useState("");
  const [flyerEditKey, setFlyerEditKey] = useState("");
  const [flyerEditDraft, setFlyerEditDraft] = useState<FlyerSearchHit | null>(null);
  const [flyerSavingKey, setFlyerSavingKey] = useState("");
  // Rozbalené výsledky sa zobrazujú ako plávajúci overlay (nerozhadzujú layout).
  const [flyerSearchOpen, setFlyerSearchOpen] = useState(false);
  const flyerBlockRef = useRef<HTMLDivElement | null>(null);
  const [showInfoSuggestions, setShowInfoSuggestions] = useState(false);
  const [filteredInfoSuggestions, setFilteredInfoSuggestions] = useState<string[]>([]);
  const [activeInfoSuggestionIndex, setActiveInfoSuggestionIndex] = useState<number>(-1);
  const infoSuggestionItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const suggestionsBoxRef = useRef<HTMLDivElement | null>(null);
  const infoInputRef = useRef<HTMLInputElement | null>(null);
  const infoSuggestionsBoxRef = useRef<HTMLDivElement | null>(null);
  const dateFromInputRef = useRef<HTMLInputElement | null>(null);
  const dateToInputRef = useRef<HTMLInputElement | null>(null);
  const flyerDateFromRef = useRef<HTMLInputElement | null>(null);
  const flyerDateToRef = useRef<HTMLInputElement | null>(null);
  const aiFileInputRef = useRef<HTMLInputElement | null>(null);
  const [activeSuggestionIndex, setActiveSuggestionIndex] = useState<number>(-1);
  const suggestionItemRefs = useRef<Array<HTMLDivElement | null>>([]);
  const [productListQuery, setProductListQuery] = useState("");
  const [showUploadConfirm, setShowUploadConfirm] = useState(false);
  const [showClearAllConfirm, setShowClearAllConfirm] = useState(false);
  const [dbDeleteConfirmRef, setDbDeleteConfirmRef] = useState<{
    ref: LoadedProductRef;
    name: string;
  } | null>(null);

  // ── Panel viacerých akcií (promo) jedného produktu ──────────────────────────
  type PromoRow = {
    date_from: string;
    date_to: string;
    price_sale: string;
    price_regular: string;
    note: string;
    // zaradenie sa dedí z produktu, ale necháme ho meniteľné pre istotu
    categoryKey: string;
    subcategoryKey: string;
    placementKey: string;
  };
  const [promoPanel, setPromoPanel] = useState<{
    open: boolean;
    loading: boolean;
    saving: boolean;
    name: string;
    amount: string;
    unit: string;
    categoryKey: string;
    subcategoryKey: string;
    placementKey: string;
    promos: PromoRow[];
    msg: string;
    ok: boolean;
  } | null>(null);

  const openPromoPanel = async (opts: {
    name: string;
    amount: string;
    unit: string;
    categoryKey: string;
    subcategoryKey: string;
    placementKey: string;
  }) => {
    if (!bucketPath || !shop) return;
    setPromoPanel({
      open: true,
      loading: true,
      saving: false,
      ...opts,
      promos: [],
      msg: "",
      ok: true,
    });
    try {
      const url = `/api/master-products/promos?country=${encodeURIComponent(bucketPath)}&shop=${encodeURIComponent(shop)}&name=${encodeURIComponent(opts.name)}&amount=${encodeURIComponent(opts.amount)}&unit=${encodeURIComponent(opts.unit)}`;
      const res = await fetch(url, { cache: "no-store" });
      const data = await res.json();
      const found: PromoRow[] = Array.isArray(data?.promos)
        ? data.promos.map((p: Record<string, string>) => ({
            date_from: p.date_from || "",
            date_to: p.date_to || "",
            price_sale: p.price_sale || "",
            price_regular: p.price_regular || "",
            note: p.note || "",
            categoryKey: p.categoryKey || opts.categoryKey,
            subcategoryKey: p.subcategoryKey || opts.subcategoryKey,
            placementKey: p.placementKey || opts.placementKey,
          }))
        : [];
      setPromoPanel((prev) =>
        prev
          ? {
              ...prev,
              loading: false,
              promos: found.length
                ? found
                : [
                    {
                      date_from: form.dateFrom || "",
                      date_to: form.dateTo || "",
                      price_sale: form.priceSale || "",
                      price_regular: form.priceRegular || "",
                      note: form.info || "",
                      categoryKey: opts.categoryKey,
                      subcategoryKey: opts.subcategoryKey,
                      placementKey: opts.placementKey,
                    },
                  ],
              msg: found.length
                ? `Načítaných ${found.length} akcií z letákov.`
                : "V letákoch zatiaľ žiadna akcia — pridaj prvú.",
              ok: true,
            }
          : prev,
      );
    } catch {
      setPromoPanel((prev) =>
        prev ? { ...prev, loading: false, ok: false, msg: "Načítanie akcií zlyhalo." } : prev,
      );
    }
  };

  const savePromoPanel = async () => {
    if (!promoPanel || !bucketPath || !shop) return;
    // Validácia: každá akcia musí mať cenu > 0,01 a jednotkovú cenu.
    for (let i = 0; i < promoPanel.promos.length; i++) {
      const p = promoPanel.promos[i];
      const priceNum = parseFloat(canonicalizePrice(p.price_sale).replace(",", "."));
      if (!p.price_sale || Number.isNaN(priceNum) || priceNum <= 0.01) {
        setPromoPanel({ ...promoPanel, ok: false, msg: `Akcia ${i + 1}: chýba/zlá akciová cena.` });
        return;
      }
      if (!calculateUnitPrice(p.price_sale, promoPanel.amount, promoPanel.unit)) {
        setPromoPanel({ ...promoPanel, ok: false, msg: `Akcia ${i + 1}: nedá sa vypočítať jednotková cena (skontroluj množstvo).` });
        return;
      }
      if (!p.date_from || !p.date_to) {
        setPromoPanel({ ...promoPanel, ok: false, msg: `Akcia ${i + 1}: chýba dátum od/do.` });
        return;
      }
    }
    setPromoPanel({ ...promoPanel, saving: true, msg: "" });
    try {
      const res = await fetch("/api/master-products/save-promos", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          country: bucketPath,
          shop,
          product: {
            name: promoPanel.name,
            amount: promoPanel.amount,
            unit: promoPanel.unit,
            categoryKey: promoPanel.categoryKey,
            subcategoryKey: promoPanel.subcategoryKey,
            placementKey: promoPanel.placementKey,
          },
          promos: promoPanel.promos.map((p) => ({
            date_from: normalizeSkDate(p.date_from),
            date_to: normalizeSkDate(p.date_to),
            price_sale: canonicalizePrice(p.price_sale),
            price_regular: canonicalizePrice(p.price_regular),
            note: p.note,
            amount: promoPanel.amount,
            unit: promoPanel.unit,
            categoryKey: p.categoryKey,
            subcategoryKey: p.subcategoryKey,
            placementKey: p.placementKey,
          })),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data?.ok) {
        setPromoPanel((prev) => (prev ? { ...prev, saving: false, ok: false, msg: data?.error || "Uloženie zlyhalo." } : prev));
        return;
      }
      const w = Array.isArray(data.warnings) && data.warnings.length ? ` ⚠ ${data.warnings.join(" · ")}` : "";
      setPromoPanel((prev) =>
        prev
          ? {
              ...prev,
              saving: false,
              ok: true,
              msg: `✓ Uložené: ${data.added} akcií v letáku (${(data.changedFiles || []).join(", ")}).${w}`,
            }
          : prev,
      );
      // Osvieženie načítaného zoznamu z DB.
      lastLoadKeyRef.current = "";
      loadShopJson(shop);
    } catch {
      setPromoPanel((prev) => (prev ? { ...prev, saving: false, ok: false, msg: "Sieťová chyba." } : prev));
    }
  };

  const lastLoadKeyRef = useRef<string>("");
  const appendQueueRef = useRef<Promise<void>>(Promise.resolve());
  const pendingAppendRef = useRef(0);
  const [isAppending, setIsAppending] = useState(false);
  const [isDbUpdating, setIsDbUpdating] = useState(false);
  // Prominent green confirmation shown after a successful "Uložiť zmeny"
  // (what was saved + where). Auto-clears after a few seconds.
  const [saveNotice, setSaveNotice] = useState("");
  const saveNoticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showSaveNotice = (msg: string) => {
    setSaveNotice(msg);
    if (saveNoticeTimer.current) clearTimeout(saveNoticeTimer.current);
    saveNoticeTimer.current = setTimeout(() => setSaveNotice(""), 12000);
  };
  const shopOptionsByFolder: Record<
    string,
    Array<{ value: string; label: string }>
  > = {
    sk: [
      { value: "billa", label: "Billa" },
      { value: "coop-jednota", label: "COOP Jednota" },
      { value: "coop-jednota-supermarket", label: "COOP Jednota Supermarket" },
      { value: "coop-tempo", label: "COOP Tempo" },
      { value: "fresh", label: "Fresh" },
      { value: "kaufland", label: "Kaufland" },
      { value: "lidl", label: "Lidl" },
      { value: "milk-agro", label: "Milk Agro" },
      { value: "moj-obchod", label: "Môj Obchod" },
      { value: "tesco-hypermarket", label: "Tesco Hypermarket" },
      { value: "tesco-supermarket", label: "Tesco Supermarket" },
      { value: "biedronka", label: "Biedronka" },
    ],
    pl: [
      { value: "biedronka", label: "Biedronka" },
      { value: "lidl", label: "Lidl" },
      { value: "kaufland", label: "Kaufland" },
      { value: "auchan-hypermarket", label: "Auchan Hipermarket" },
      { value: "auchan-supermarket", label: "Auchan Supermarket" },
      { value: "aldi", label: "Aldi" },
      { value: "dino", label: "Dino" },
      { value: "stokrotka-express", label: "Stokrotka Express" },
      { value: "stokrotka-market", label: "Stokrotka Market" },
      { value: "stokrotka-supermarket", label: "Stokrotka Supermarket" },
      { value: "netto", label: "Netto" },
      { value: "carrefour-express", label: "Carrefour Express" },
      { value: "carrefour-market", label: "Carrefour Market" },
      { value: "carrefour", label: "Carrefour" },
      { value: "zabka", label: "Żabka" },
    ],
    cz: [
      { value: "tesco-hypermarket", label: "Tesco Hypermarket" },
      { value: "tesco-supermarket", label: "Tesco Supermarket" },
      { value: "peny", label: "Peny" },
      { value: "lidl", label: "Lidl" },
      { value: "kaufland", label: "Kaufland" },
      { value: "globus", label: "Globus" },
      { value: "billa-velka", label: "Billa veľká" },
      { value: "billa-mala", label: "Billa malá" },
      { value: "bala", label: "Bala" },
      { value: "albert-hypermarket", label: "Albert Hypermarket" },
      { value: "albert-supermarket", label: "Albert Supermarket" },
    ],
  };
  const countryFileByFolder: Record<string, string> = {
    sk: "slovakia",
    pl: "poland",
    cz: "czechia",
  };
  const shopOptions = useMemo(
    () => shopOptionsByFolder[bucketPath] ?? [],
    [bucketPath]
  );

  useEffect(() => {
    if (!isAiExtracting) return;
    const id = setInterval(() => setAiElapsedSec(s => s + 1), 1000);
    return () => clearInterval(id);
  }, [isAiExtracting]);

  useEffect(() => {
    const saved = localStorage.getItem("theme");
    if (saved === "dark" || saved === "light") {
      setTheme(saved);
    }
  }, []);

  useEffect(() => {
    const saved = localStorage.getItem("palette");
    if (
      saved === "blue" ||
      saved === "turquoise" ||
      saved === "green" ||
      saved === "classic" ||
      saved === "pink" ||
      saved === "custom"
    ) {
      setPalette(saved);
    }
  }, []);

  useEffect(() => {
    const saved = localStorage.getItem("customPalette");
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        if (parsed?.background && parsed?.form) {
          setCustomPalette(parsed);
        }
      } catch {
        // ignore invalid storage
      }
    }
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("theme", theme);
  }, [theme]);

  useEffect(() => {
    document.documentElement.dataset.palette = palette;
    localStorage.setItem("palette", palette);
  }, [palette]);

  useEffect(() => {
    if (palette === "custom" && theme === "light") {
      document.documentElement.style.setProperty("--background", customPalette.background);
      document.documentElement.style.setProperty("--form", customPalette.form);
      document.documentElement.style.setProperty("--paper", customPalette.form);
    } else {
      document.documentElement.style.removeProperty("--background");
      document.documentElement.style.removeProperty("--form");
      document.documentElement.style.removeProperty("--paper");
    }
    localStorage.setItem("customPalette", JSON.stringify(customPalette));
  }, [palette, theme, customPalette]);


  useEffect(() => {
    setBucketPath(language);
  }, [language]);

  useEffect(() => {
    const available = shopOptionsByFolder[bucketPath] ?? [];
    const hasCurrent = available.some((option) => option.value === shop);
    if (!hasCurrent) {
      setShop(available[0]?.value ?? "");
    }
    setError("");
    setLoadedFlyer(null);
    setProducts([]);
    setEditingId(null);
    setEditingLoadedRef(null);
    setDbEditRef(null);
  }, [bucketPath]);

  const currentLabels = useMemo(
    () => languageMap[language as keyof typeof languageMap] || languageMap.sk,
    [language]
  );

  const locLabelFor = (key?: string) => {
    if (!key) return "";
    return currentLabels[key] ?? key.replace(/_/g, " ");
  };
  const t = (key: string, vars: Record<string, string> = {}) => {
    const template = currentLabels[key] ?? key.replace(/_/g, " ");
    return Object.entries(vars).reduce(
      (acc, [varKey, value]) =>
        acc.replace(new RegExp(`\\{${varKey}\\}`, "g"), value),
      template
    );
  };


  // Nahrá vybrané PDF ako leták NA PREZERANIE: server ho rozreže na strany
  // v mobilnom rozlíšení a uloží do Supabase. S AI analýzou to nesúvisí —
  // dá sa spustiť samostatne.
  const handleFlyerPagesUpload = async () => {
    if (!aiPdfFile || !aiCountry || !aiShop) {
      setFlyerUploadMsg({ ok: false, text: "Vyber PDF, krajinu aj obchod." });
      return;
    }
    if (!flyerDateFrom || !flyerDateTo) {
      setFlyerUploadMsg({ ok: false, text: "Zadaj platnosť letáka (od aj do)." });
      return;
    }
    if (flyerDateTo < flyerDateFrom) {
      setFlyerUploadMsg({ ok: false, text: "Dátum „do“ je skôr ako „od“." });
      return;
    }
    setIsFlyerUploading(true);
    setFlyerUploadMsg(null);
    try {
      const fd = new FormData();
      fd.append("file", aiPdfFile);
      fd.append("country", aiCountry);
      fd.append("shop", aiShop);
      fd.append("date_from", flyerDateFrom);
      fd.append("date_to", flyerDateTo);
      const publishIso = flyerNotifyAt ? new Date(flyerNotifyAt).toISOString() : "";
      if (publishIso && new Date(publishIso).getTime() < Date.now() - 60_000) {
        setFlyerUploadMsg({ ok: false, text: "Čas nahratia letáku je v minulosti — oprav ho alebo ho zruš (leták pôjde hneď)." });
        setIsFlyerUploading(false);
        return;
      }
      if (publishIso) fd.append("publish_at", publishIso);
      const res = await fetch("/api/flyer-pages", { method: "POST", body: fd });
      const json = await res.json().catch(() => ({}));
      if (json?.ok) {
        // Upozornenie na nový leták — pošle sa LEN tým, čo majú tento obchod
        // zaškrtnutý v appke. Keď zlyhá, leták je aj tak nahraný.
        let notifyNote = "";
        try {
          const nres = await fetch("/api/flyer-notify", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              country: aiCountry,
              shop: aiShop,
              dateFrom: flyerDateFrom,
              dateTo: flyerDateTo,
              // Prázdne = hneď; inak leták AJ upozornenie v zadaný čas (urobí to
              // server, PC môže byť vypnuté).
              sendAt: json.publishAt || undefined,
              flyerId: json.publishAt ? json.flyerId : undefined,
            }),
          });
          const njson = await nres.json().catch(() => ({}));
          const when = (iso: string) => new Date(iso).toLocaleString("sk-SK", { day: "numeric", month: "numeric", hour: "2-digit", minute: "2-digit" });
          notifyNote = njson?.error
            ? json.publishAt
              ? ` — ⛔ NAPLÁNOVANIE ZLYHALO, leták sa sám nezverejní: ${njson.error}. Zmaž ho v „Letáky v appke“ a nahraj znova.`
              : ` — upozornenie sa neposlalo: ${njson.error}`
            : njson?.scheduled
            ? ` — leták sa v appke zobrazí a upozornenie príde ${when(njson.send_at)}`
            : ` — upozornenie poslané ${njson?.sent ?? 0} používateľom`;
        } catch (e) {
          notifyNote = json.publishAt
            ? ` — ⛔ NAPLÁNOVANIE ZLYHALO, leták sa sám nezverejní: ${e instanceof Error ? e.message : String(e)}. Zmaž ho v „Letáky v appke“ a nahraj znova.`
            : ` — upozornenie sa neposlalo: ${e instanceof Error ? e.message : String(e)}`;
        }
        setFlyerUploadMsg({
          ok: true,
          text: (json.publishAt ? `Leták pripravený ⏰ ${json.pages} strán` : `Leták nahraný ✅ ${json.pages} strán`) +
            (json.removedOldPages ? ` (starý zmazaný)` : "") +
            notifyNote,
        });
      } else {
        setFlyerUploadMsg({ ok: false, text: `Chyba: ${json?.error || "neznáma"}` });
      }
    } catch (e) {
      setFlyerUploadMsg({
        ok: false,
        text: `Chyba siete: ${e instanceof Error ? e.message : String(e)}`,
      });
    } finally {
      setIsFlyerUploading(false);
    }
  };

  const handleFlyerCleanup = async () => {
    setIsFlyerUploading(true);
    setFlyerUploadMsg(null);
    try {
      const res = await fetch("/api/flyer-cleanup", { method: "POST" });
      const json = await res.json().catch(() => ({}));
      if (json?.ok) {
        setFlyerUploadMsg({
          ok: true,
          text:
            json.removedFiles > 0
              ? `Upratané ✅ zmazaných ${json.removedFiles} strán v ${json.shopsTouched} obchodoch`
              : "Upratané ✅ nič staré sa nenašlo",
        });
      } else {
        setFlyerUploadMsg({ ok: false, text: `Chyba: ${json?.error || "neznáma"}` });
      }
    } catch (e) {
      setFlyerUploadMsg({
        ok: false,
        text: `Chyba siete: ${e instanceof Error ? e.message : String(e)}`,
      });
    } finally {
      setIsFlyerUploading(false);
    }
  };

  const handleAiExtract = async () => {
    setAiExtractError("");
    setAiExtractStatus("");
    if (!aiPdfFile) {
      setAiExtractError(t("ai_extract_error_no_file"));
      return;
    }
    try {
      setIsAiExtracting(true);
      setAiElapsedSec(0);

      // Local/direct mode: send PDF directly to parse endpoint (no Supabase upload)
      const formData = new FormData();
      formData.append("file", aiPdfFile);
      formData.append("country", aiCountry);
      formData.append("shop", aiShop);

      const response = await fetch("/api/ai/parse-flyer", {
        method: "POST",
        body: formData,
      });

      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        setAiExtractError(payload?.error || t("ai_extract_failed"));
        return;
      }
      const meta =
        payload?.meta && typeof payload.meta === "object" ? payload.meta : {};
      const items = Array.isArray(payload?.items) ? payload.items : [];
      aiRunIdsRef.current = new Map();
      const normalizedItems = stampAiItems(items.map(normalizeAiExtractItem), aiRunIdsRef);
      setAiExtractMeta(meta);
      setAiExtracted(normalizedItems);
      setAiDebugText(typeof payload?.debugText === "string" ? payload.debugText : "");
      setAiDetectedShop(typeof payload?.detectedShop === "string" ? payload.detectedShop : "");
      setAiDetectedCountry(typeof payload?.detectedCountry === "string" ? payload.detectedCountry : "");
      setAiSaveStatus(null);

      // Nastav aiShop z detekovaného obchodu ak user ešte nevybral
      const detShop = typeof payload?.detectedShop === "string" ? payload.detectedShop : "";
      if (detShop && !aiShop) {
        setAiShop(detShop);
      }

      const resolvedShop = aiShop || detShop;

      const nextDateFrom = typeof meta?.date_from === "string" ? meta.date_from : "";
      const nextDateTo = typeof meta?.date_to === "string" ? meta.date_to : "";

      if (nextDateFrom || nextDateTo) {
        setForm((prev) => ({
          ...prev,
          dateFrom: nextDateFrom || prev.dateFrom,
          dateTo: nextDateTo || prev.dateTo,
        }));
      }

      setAiExtractStatus(
        `${t("ai_found_items")}: ${items.length}${costLabel(payload?.tokenStats?.estimatedCostUsd)}`
      );

      // Coverage warnings from the server: pages where fewer offers were
      // extracted than the text layer suggests — surface them so nothing
      // disappears silently.
      const warnings = Array.isArray(payload?.coverageWarnings)
        ? (payload.coverageWarnings as string[]).filter(
            (w) => typeof w === "string" && w.trim(),
          )
        : [];
      setAiExtractError(warnings.length ? `⚠ ${warnings.join(" · ")}` : "");
      // Kontrola zaradení sa spustí sama (~1 cent, ~15 s); tlačidlo ostáva
      // na opakovanie po úpravách.
      if (normalizedItems.length) void handleAiCheck(normalizedItems, true);
    } catch (err) {
      const message = err instanceof Error ? err.message : t("ai_extract_failed");
      setAiExtractError(message);
    } finally {
      setIsAiExtracting(false);
    }
  };

  // „Doplniť stranu": AI občas vynechá celú stranu — prečíta sa znova len
  // zadaná strana (alebo viac, „5,7") a produkty sa PRIDAJÚ k zoznamu.
  const [aiExtraPages, setAiExtraPages] = useState("");
  // Cena volania AI (odhad z tokenov, sedí ±20 % s faktúrou OpenAI).
  const costLabel = (usd: unknown) => {
    const n = Number(usd);
    if (!Number.isFinite(n) || n <= 0) return "";
    return ` · 💳 stálo ${n < 0.01 ? "menej ako 1 cent" : `${(n * 100).toFixed(1).replace(".", ",")} centa`} (${n.toFixed(3)} USD)`;
  };
  const handleAiExtractPages = async () => {
    setAiExtractError("");
    if (!aiPdfFile) {
      setAiExtractError(t("ai_extract_error_no_file"));
      return;
    }
    const pagesValue = aiExtraPages.trim();
    if (!pagesValue) {
      setAiExtractError("Zadaj číslo strany, napr. 5 alebo 5,7.");
      return;
    }
    try {
      setIsAiExtracting(true);
      setAiElapsedSec(0);
      const formData = new FormData();
      formData.append("file", aiPdfFile);
      formData.append("country", aiCountry);
      formData.append("shop", aiShop);
      formData.append("only_pages", pagesValue);
      const response = await fetch("/api/ai/parse-flyer", {
        method: "POST",
        body: formData,
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        setAiExtractError(payload?.error || t("ai_extract_failed"));
        return;
      }
      const items = stampAiItems(
        (Array.isArray(payload?.items) ? payload.items : []).map(normalizeAiExtractItem),
        aiRunIdsRef,
      );
      const key = (i: AiExtractItem) =>
        `${i.name.trim().toLowerCase()}|${i.price_sale}|${i.page ?? ""}`;
      let added = 0;
      setAiExtracted((prev) => {
        const seen = new Set(prev.map(key));
        const fresh = items.filter((i: AiExtractItem) => !seen.has(key(i)));
        added = fresh.length;
        // Zoradené podľa strany, nech sa nové produkty zaradia na svoje miesto.
        return [...prev, ...fresh].sort(
          (a, b) => (a.page ?? 9999) - (b.page ?? 9999),
        );
      });
      setAiSaveStatus(null);
      setAiExtractStatus(
        items.length === 0
          ? `Strana ${pagesValue}: AI nenašla žiadny produkt — pridaj ich ručne (✍️ Pridať ručne)`
          : `Strana ${pagesValue}: nájdených ${items.length}, pridaných ${added} (zvyšok už v zozname bol)${costLabel(payload?.tokenStats?.estimatedCostUsd)}`,
      );
    } catch (err) {
      setAiExtractError(err instanceof Error ? err.message : t("ai_extract_failed"));
    } finally {
      setIsAiExtracting(false);
    }
  };

  // „🔎 Skontrolovať zaradenia": AI prejde celý zoznam a označí len zjavne
  // zlé zaradenia (údené v čerstvom mäse, šunka v šunkovej saláme…). Nič
  // nemení samo — pri produkte ukáže dôvod a návrh, ktorý sa použije klikom.
  // auto=true: spustí sa samo po analýze (nezmaže varovania o stranách a
  // výsledok priradí podľa názvu+strany, nie poradia — zákazník medzitým
  // môže produkty mazať či pridávať).
  const handleAiCheck = async (itemsArg?: AiExtractItem[], auto = false) => {
    const source = itemsArg ?? aiExtracted;
    if (!source.length) return;
    if (!auto) setAiExtractError("");
    setIsAiChecking(true);
    try {
      const res = await fetch("/api/ai/check-placements", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          items: source.map((it, i) => ({
            i,
            name: it.name,
            note: it.note,
            amount: it.amount,
            unit: it.unit,
            placementKey: it.placementKey,
            subcategoryKey: it.subcategoryKey,
          })),
          country: aiCountry,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.ok) {
        if (!auto) setAiExtractError(json.error || "Kontrola zaradení zlyhala.");
        return;
      }
      const idOf = (it: AiExtractItem) => `${(it.name || "").trim().toLowerCase()}|${it.page ?? ""}`;
      const issues = new Map<string, { problem: string; suggest: string; suggestSub: string }>();
      for (const x of (json.issues || []) as { i: number; problem: string; suggest: string; suggestSub: string }[]) {
        const it = source[x.i];
        if (it) issues.set(idOf(it), x);
      }
      setAiExtracted((prev) =>
        prev.map((it) => {
          const hit = issues.get(idOf(it));
          return { ...it, checkIssue: hit?.problem, checkSuggest: hit?.suggest || undefined, checkSuggestSub: hit?.suggestSub || undefined };
        }),
      );
      setAiExtractStatus((prevStatus) => {
        const msg = issues.size
          ? `🔎 Kontrola zaradení: ${issues.size} podozrivých — sú označené fialovo`
          : "🔎 Kontrola zaradení: vyzerajú v poriadku";
        const c = Number(json.costUsd);
        const msgC = Number.isFinite(c) && c > 0 ? `${msg} (${c < 0.01 ? "< 1 cent" : `${(c * 100).toFixed(1).replace(".", ",")} c`})` : msg;
        return auto && prevStatus ? `${prevStatus} · ${msgC}` : msgC;
      });
    } catch (err) {
      if (!auto) setAiExtractError(err instanceof Error ? err.message : "Kontrola zaradení zlyhala.");
    } finally {
      setIsAiChecking(false);
    }
  };

  // „Pridať ručne": keď AI stranu neprečíta ani cez „Doplniť stranu",
  // vytvorí sa pre ňu prázdny riadok (pod ním funguje „+ Pridať produkt").
  // Žiadne volanie AI → nič to nestojí.
  const handleManualPages = () => {
    setAiExtractError("");
    const pages = [
      ...new Set(
        aiExtraPages
          .split(/[\s,;]+/)
          .map((v) => Number(v))
          .filter((n) => Number.isInteger(n) && n > 0),
      ),
    ];
    if (!pages.length) {
      setAiExtractError("Zadaj číslo strany, napr. 5 alebo 5,7.");
      return;
    }
    setAiExtracted((prev) => {
      const ref = prev.find((i) => i.date_from || i.date_to);
      const rows: AiExtractItem[] = pages.map((page) => ({
        name: "",
        page,
        date_from: ref?.date_from || "",
        date_to: ref?.date_to || "",
      }));
      return [...prev, ...rows].sort(
        (a, b) => (a.page ?? 9999) - (b.page ?? 9999),
      );
    });
    setAiSaveStatus(null);
    setAiExtractStatus(
      `Strana ${pages.join(", ")}: pridaný prázdny riadok — vyplň produkt, ďalšie cez „+ Pridať produkt"`,
    );
  };

  const applyAiItem = (item: AiExtractItem) => {
    const nextPriceRegular = item.price_regular || "";
    const nextPriceSale = item.price_sale || "";
    const nextAmount = item.amount || "";
    const nextUnit = item.unit || "kg";

    setForm((prev) => ({
      ...prev,
      name: item.name || "",
      amount: nextAmount,
      unit: nextUnit,
      priceRegular: nextPriceRegular,
      priceRegularUnit: calculateUnitPrice(nextPriceRegular, nextAmount, nextUnit),
      priceSale: nextPriceSale,
      priceSaleUnit: calculateUnitPrice(nextPriceSale, nextAmount, nextUnit),
      info: item.note || prev.info,
      dateFrom: item.date_from || aiExtractMeta.date_from || "",
      dateTo: item.date_to || aiExtractMeta.date_to || "",
    }));

    focusNameInput();
  };

  const resolveProductShops = (ref?: LoadedProductRef | null, entryId?: string | null) => {
    if (ref && loadedFlyer) {
      const { categoryIndex, subcategoryIndex, placementIndex, productIndex } = ref;
      const original =
        loadedFlyer[categoryIndex]?.["Podkategórie"]?.[subcategoryIndex]?.["Zaradenia"]?.[
          placementIndex
        ]?.["Produkty"]?.[productIndex];
      return Array.isArray(original?.["Obchody"]) ? original["Obchody"] : [];
    }
    if (entryId) {
      const existing = products.find((entry) => entry.id === entryId);
      return Array.isArray(existing?.product?.["Obchody"]) ? existing!.product["Obchody"] : [];
    }
    const normalized = normalizeShopToken(shop);
    return normalized ? [normalized] : [];
  };

  const formatCategoryPath = (cat?: string, subcat?: string, placement?: string) => {
    const parts = [cat, subcat, placement].filter(Boolean).map(p => locLabelFor(p));
    return parts.join(" / ");
  };

  const selectedCategory = useMemo(
    () => hierarchy.find((item) => item["Kategória"] === categoryKey),
    [categoryKey]
  );

  // Close suggestion dropdowns when clicking outside inputs/dropdowns
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      const target = e.target as Node | null;

      if (showSuggestions) {
        const insideName = nameInputRef.current && nameInputRef.current.contains(target as Node);
        const insideSuggestions = suggestionsBoxRef.current && suggestionsBoxRef.current.contains(target as Node);
        if (!insideName && !insideSuggestions) {
          setShowSuggestions(false);
          setFilteredSuggestions([]);
        }
      }

      if (showInfoSuggestions) {
        const insideInfo = infoInputRef.current && infoInputRef.current.contains(target as Node);
        const insideInfoSuggestions = infoSuggestionsBoxRef.current && infoSuggestionsBoxRef.current.contains(target as Node);
        if (!insideInfo && !insideInfoSuggestions) {
          setShowInfoSuggestions(false);
          setFilteredInfoSuggestions([]);
          setActiveInfoSuggestionIndex(-1);
        }
      }
    };

    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [showSuggestions, showInfoSuggestions]);

  // Zavri plávajúci overlay hľadania v letákoch pri kliknutí mimo bloku.
  useEffect(() => {
    if (!flyerSearchOpen) return;
    const handler = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (flyerBlockRef.current && !flyerBlockRef.current.contains(target)) {
        setFlyerSearchOpen(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [flyerSearchOpen]);

  // Keep keyboard highlight visible inside the info suggestions dropdown
  useEffect(() => {
    if (!showInfoSuggestions) return;
    if (activeInfoSuggestionIndex < 0) return;
    const el = infoSuggestionItemRefs.current[activeInfoSuggestionIndex];
    if (el) el.scrollIntoView({ block: "nearest", behavior: "auto" });
  }, [activeInfoSuggestionIndex, showInfoSuggestions, filteredInfoSuggestions.length]);

  // Keep keyboard highlight visible inside the suggestions dropdown
  useEffect(() => {
    if (!showSuggestions) return;
    if (activeSuggestionIndex < 0) return;
    const el = suggestionItemRefs.current[activeSuggestionIndex];
    if (el) el.scrollIntoView({ block: "nearest" });
  }, [activeSuggestionIndex, showSuggestions, filteredSuggestions.length]);


  const selectedSubcategory = useMemo(
    () =>
      selectedCategory?.["Podkategórie"].find(
        (item) => item["Podkategória"] === subcategoryKey
      ),
    [selectedCategory, subcategoryKey]
  );

  const sortedPlacements = useMemo(() => {
    const placements = selectedSubcategory?.["Zaradenia"] ?? [];
    return [...placements].sort((a, b) => {
      const aIsSpecial = normalizeKey(a["Zaradenie"]) === "rozne druhy";
      const bIsSpecial = normalizeKey(b["Zaradenie"]) === "rozne druhy";
      if (aIsSpecial === bIsSpecial) return 0;
      return aIsSpecial ? -1 : 1;
    });
  }, [selectedSubcategory]);

  useEffect(() => {
    if (!selectedCategory) {
      return;
    }
    const hasSubcategory = selectedCategory["Podkategórie"].some(
      (item) => item["Podkategória"] === subcategoryKey
    );
    if (hasSubcategory) {
      return;
    }
    const nextSub = selectedCategory["Podkategórie"][0]?.["Podkategória"] ?? "";
    setSubcategoryKey(nextSub);
  }, [selectedCategory, subcategoryKey]);

  useEffect(() => {
    if (!selectedSubcategory) {
      return;
    }
    const hasPlacement = selectedSubcategory["Zaradenia"].some(
      (item) => item["Zaradenie"] === placementKey
    );
    if (hasPlacement) {
      return;
    }
    const nextPlacement =
      selectedSubcategory["Zaradenia"][0]?.["Zaradenie"] ?? "";
    setPlacementKey(nextPlacement);
  }, [selectedSubcategory, placementKey]);

  useEffect(() => {
    const hasData = products.length > 0 || loadedFlyer !== null;
    
    if (!hasData) return;

    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = 'Máš neuložené zmeny v letáku. Naozaj chceš opustiť stránku?';
    };

    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [products, loadedFlyer]);

  const flyerData = useMemo(() => {
    const productMap = new Map<string, FlyerProduct[]>();

    // include products added during this session
    for (const entry of products) {
      const key = `${entry.product["Kategória"]}||${entry.product["Podkategória"]}||${entry.product["Zaradenie"]}`;
      const existing = productMap.get(key) ?? [];
      productMap.set(key, [...existing, entry.product]);
    }

    // include AI-extracted products
    for (const item of aiExtracted) {
      if (!item.name?.trim()) continue;
      const cat = item.categoryKey || "";
      const sub = item.subcategoryKey || "";
      const plc = item.placementKey || "";
      const key = `${cat}||${sub}||${plc}`;
      const product: FlyerProduct = {
        "Názov": item.name.trim(),
        "Kategória": cat,
        "Podkategória": sub,
        "Zaradenie": plc,
        "Množstvo": item.amount || "",
        "Merná jednotka": item.unit || "",
        "Bežná cena za bal.": item.price_regular || "",
        "Bežná jednotková cena": calculateUnitPrice(item.price_regular || "", item.amount || "", item.unit || ""),
        "Akciová cena": canonicalizePrice(item.price_sale || ""),
        "Akciová jednotková cena": calculateUnitPrice(item.price_sale || "", item.amount || "", item.unit || ""),
        "Doplnková Informácia": item.note || "",
        "Dátum akcie od": item.date_from || "",
        "Dátum akcie do": item.date_to || "",
        "Obchody": shop ? [shop] : [],
        "Vyžaduje kartu": !!item.requiresCard,
        "Vyžaduje kupón": !!item.requiresCoupon,
        ...(typeof item.page === "number" && item.page > 0 ? { "Strana letáka": item.page } : {}),
      };
      const existing = productMap.get(key) ?? [];
      productMap.set(key, [...existing, product]);
    }

    return hierarchy.map((category) => ({
      "Kategória": category["Kategória"],
      "Podkategórie": category["Podkategórie"].map((subcategory) => ({
        "Podkategória": subcategory["Podkategória"],
        "Zaradenia": subcategory["Zaradenia"].map((placement) => {
          const key = `${category["Kategória"]}||${subcategory["Podkategória"]}||${placement["Zaradenie"]}`;
          return {
            "Zaradenie": placement["Zaradenie"],
            "Produkty": productMap.get(key) ?? [],
          };
        }),
      })),
    }));
  }, [products, aiExtracted, hierarchy, shop]);

  const normalizeLoadedFlyer = (payload: unknown): HierarchyCategory[] | null => {
    if (Array.isArray(payload)) return payload as HierarchyCategory[];
    const data = (payload as { data?: unknown })?.data;
    if (Array.isArray(data)) return data as HierarchyCategory[];
    const items = (payload as { items?: unknown })?.items;
    if (Array.isArray(items)) return items as HierarchyCategory[];
    return null;
  };

  // Extrahovať všetky produkty z loadedFlyer s ich metadátami
  const loadedProductsList = useMemo<LoadedProductEntry[]>(() => {
    if (!loadedFlyer || !Array.isArray(loadedFlyer)) return [];

    const allProducts: LoadedProductEntry[] = [];

    loadedFlyer.forEach((category: HierarchyCategory, categoryIndex: number) => {
      const categoryKey = category["Kategória"];
      (category["Podkategórie"] ?? []).forEach((subcategory: HierarchySubcategory, subcategoryIndex: number) => {
        const subcategoryKey = subcategory["Podkategória"];
        (subcategory["Zaradenia"] ?? []).forEach((placement: HierarchyPlacement, placementIndex: number) => {
          const placementKey = placement["Zaradenie"];
          (placement["Produkty"] ?? []).forEach((product: FlyerProduct, productIndex: number) => {
            if (!productMatchesShop(product, shop)) return;
            allProducts.push({
              id: `loaded-${categoryIndex}-${subcategoryIndex}-${placementIndex}-${productIndex}`,
              name: product["Názov"],
              product,
              categoryKey,
              subcategoryKey,
              placementKey,
              ref: {
                categoryIndex,
                subcategoryIndex,
                placementIndex,
                productIndex,
              },
            });
          });
        });
      });
    });

    return allProducts;
  }, [loadedFlyer, shop]);

  const selectedLoadedEntry = useMemo(() => {
    if (!editingLoadedRef) return null;
    return (
      loadedProductsList.find(
        (entry) =>
          entry.ref.categoryIndex === editingLoadedRef.categoryIndex &&
          entry.ref.subcategoryIndex === editingLoadedRef.subcategoryIndex &&
          entry.ref.placementIndex === editingLoadedRef.placementIndex &&
          entry.ref.productIndex === editingLoadedRef.productIndex
      ) ?? null
    );
  }, [editingLoadedRef, loadedProductsList]);

  const dbEditEntry = useMemo(() => {
    if (!dbEditRef) return null;
    return (
      loadedProductsList.find(
        (entry) =>
          entry.ref.categoryIndex === dbEditRef.categoryIndex &&
          entry.ref.subcategoryIndex === dbEditRef.subcategoryIndex &&
          entry.ref.placementIndex === dbEditRef.placementIndex &&
          entry.ref.productIndex === dbEditRef.productIndex
      ) ?? null
    );
  }, [dbEditRef, loadedProductsList]);

  // Extrahovať všetky unikátne doplnkové info z loadedFlyer
  const loadedExtraInfosList = useMemo(() => {
    if (!loadedFlyer || !Array.isArray(loadedFlyer)) return [];
    
    const infos = new Set<string>();
    for (const category of loadedFlyer as HierarchyCategory[]) {
      for (const subcategory of category["Podkategórie"] ?? [] as HierarchySubcategory[]) {
        for (const placement of subcategory["Zaradenia"] ?? [] as HierarchyPlacement[]) {
          for (const product of placement["Produkty"] ?? [] as FlyerProduct[]) {
            if (!productMatchesShop(product, shop)) continue;
            const info = product["Doplnková Informácia"]?.trim();
            if (info) {
              infos.add(info);
            }
          }
        }
      }
    }

    return Array.from(infos).sort();
  }, [loadedFlyer, shop]);

  const jsonPreview = useMemo(() => {
    return JSON.stringify(flyerData, null, 2);
  }, [flyerData]);


  const resetFormFields = () => {
    setForm((prev) => ({
      ...prev,
      name: "",
      amount: "",
      priceRegular: "",
      priceRegularUnit: "",
      priceSale: "",
      priceSaleUnit: "",
      info: "",
    }));
  };

  // Keď vyberiem produkt zo zoznamu, naplní sa všetko
  const handleSelectProduct = (selectedProductData: {
    name: string;
    product: FlyerProduct;
    categoryKey: string;
    subcategoryKey: string;
    placementKey: string;
    ref?: LoadedProductRef;
  }) => {
    setDbEditRef(null);
    if (selectedProductData.ref) {
      setEditingLoadedRef(selectedProductData.ref);
      setEditingId(null);
    } else {
      // Skontroluj či je tento produkt už v zozname
      const existingProduct = products.find(
        (p) => p.product["Názov"].toLowerCase() === selectedProductData.name.toLowerCase() &&
        p.product["Kategória"] === selectedProductData.categoryKey &&
        p.product["Podkategória"] === selectedProductData.subcategoryKey &&
        p.product["Zaradenie"] === selectedProductData.placementKey
      );

      // Ak je, nastav na edit mode
      if (existingProduct) {
        setEditingId(existingProduct.id);
      } else {
        // Ak nie, buď to nový produkt
        setEditingId(null);
      }
      setEditingLoadedRef(null);
    }

    setCategoryKey(selectedProductData.categoryKey);
    setSubcategoryKey(selectedProductData.subcategoryKey);
    setPlacementKey(selectedProductData.placementKey);
    setForm((prev) => ({
      ...prev,
      name: selectedProductData.product["Názov"],
      amount: selectedProductData.product["Množstvo"],
      unit: selectedProductData.product["Merná jednotka"],
      priceRegular: selectedProductData.product["Bežná cena za bal."],
      priceRegularUnit: selectedProductData.product["Bežná jednotková cena"],
      priceSale: selectedProductData.product["Akciová cena"],
      priceSaleUnit: selectedProductData.product["Akciová jednotková cena"],
      info: selectedProductData.product["Doplnková Informácia"] || "",
      dateFrom: selectedProductData.product["Dátum akcie od"] || "",
      dateTo: selectedProductData.product["Dátum akcie do"] || "",
    }));
    setPreviewProduct(null);
  };

  const selectLoadedSuggestion = (p: LoadedProductEntry) => {
    handleSelectProduct({
      name: p.name,
      product: p.product,
      categoryKey: p.categoryKey,
      subcategoryKey: p.subcategoryKey,
      placementKey: p.placementKey,
      ref: p.ref,
    });
    setShowSuggestions(false);
    setFilteredSuggestions([]);
    setActiveSuggestionIndex(-1);
  };


  // Global keyboard nav for suggestion dropdowns (prevents page scroll when focus is not on the input)
  useEffect(() => {
    const hasNameList = showSuggestions && filteredSuggestions.length > 0;
    const hasInfoList = showInfoSuggestions && filteredInfoSuggestions.length > 0;
    if (!hasNameList && !hasInfoList) return;

    const onKeyDown = (e: KeyboardEvent) => {
      const key = e.key;
      if (key !== "ArrowDown" && key !== "ArrowUp" && key !== "Enter" && key !== "Escape") return;

      // Skip if focus is on an input element (local handlers will manage it)
      const activeEl = document.activeElement;
      if (activeEl instanceof HTMLInputElement || activeEl instanceof HTMLTextAreaElement) {
        return;
      }

      // If any list is open, consume keys so the page doesn't scroll.
      e.preventDefault();

      if (key === "Escape") {
        if (hasNameList) {
          setShowSuggestions(false);
          setFilteredSuggestions([]);
          setActiveSuggestionIndex(-1);
        }
        if (hasInfoList) {
          setShowInfoSuggestions(false);
          setFilteredInfoSuggestions([]);
          setActiveInfoSuggestionIndex(-1);
        }
        return;
      }

      if (key === "Enter") {
        if (hasInfoList) {
          const picked = filteredInfoSuggestions[activeInfoSuggestionIndex];
          if (picked) {
            setForm((prev) => ({ ...prev, info: picked }));
          }
          setShowInfoSuggestions(false);
          setFilteredInfoSuggestions([]);
          setActiveInfoSuggestionIndex(-1);
          focusInfoInput();
          return;
        }

        if (hasNameList) {
          const p = filteredSuggestions[activeSuggestionIndex];
          if (p) {
            selectLoadedSuggestion(p);
          }
        }
        return;
      }

      if (key === "ArrowDown") {
        if (hasInfoList) {
          setActiveInfoSuggestionIndex((prev) =>
            Math.min((prev < 0 ? 0 : prev) + 1, filteredInfoSuggestions.length - 1)
          );
          return;
        }
        if (hasNameList) {
          setActiveSuggestionIndex((prev) =>
            Math.min((prev < 0 ? 0 : prev) + 1, filteredSuggestions.length - 1)
          );
        }
        return;
      }

      if (key === "ArrowUp") {
        if (hasInfoList) {
          setActiveInfoSuggestionIndex((prev) => Math.max((prev < 0 ? 0 : prev) - 1, 0));
          return;
        }
        if (hasNameList) {
          setActiveSuggestionIndex((prev) => Math.max((prev < 0 ? 0 : prev) - 1, 0));
        }
      }
    };

    // capture=true so we catch it even if focus is on body/button and stop page scrolling
    document.addEventListener("keydown", onKeyDown, { capture: true });
    return () => document.removeEventListener("keydown", onKeyDown, { capture: true } as any);
  }, [
    showSuggestions,
    filteredSuggestions.length,
    activeSuggestionIndex,
    showInfoSuggestions,
    filteredInfoSuggestions.length,
    activeInfoSuggestionIndex,
  ]);



  const handleConfirmProduct = () => {
    if (previewProduct) {
      handleSelectProduct(previewProduct);
    }
  };

  const handleCancelPreview = () => {
    setPreviewProduct(null);
    setForm((prev) => ({ ...prev, name: "" }));
  };

  const displayProducts = useMemo(() => {
    const manual = products.map((entry) => ({
      type: "new" as const,
      id: entry.id,
      product: entry.product,
      entry,
    }));

    const ai = aiExtracted
      .filter((item) => !!item.name?.trim())
      .map((item, idx) => {
        const product: FlyerProduct = {
          "Názov": item.name.trim(),
          "Kategória": item.categoryKey || "",
          "Podkategória": item.subcategoryKey || "",
          "Zaradenie": item.placementKey || "",
          "Množstvo": item.amount || "",
          "Merná jednotka": item.unit || "",
          "Bežná cena za bal.": item.price_regular || "",
          "Bežná jednotková cena": calculateUnitPrice(item.price_regular || "", item.amount || "", item.unit || ""),
          "Akciová cena": canonicalizePrice(item.price_sale || ""),
          "Akciová jednotková cena": calculateUnitPrice(item.price_sale || "", item.amount || "", item.unit || ""),
          "Doplnková Informácia": item.note || "",
          "Dátum akcie od": item.date_from || "",
          "Dátum akcie do": item.date_to || "",
          "Obchody": shop ? [shop] : [],
          "Vyžaduje kartu": !!item.requiresCard,
          "Vyžaduje kupón": !!item.requiresCoupon,
          ...(typeof item.page === "number" && item.page > 0 ? { "Strana letáka": item.page } : {}),
        };
        const entry: ProductEntry = { id: `ai-${idx}`, product };
        return {
          type: "new" as const,
          id: entry.id,
          product,
          entry,
        };
      });

    return [...ai, ...manual];
  }, [products, aiExtracted, shop]);

  const filteredDisplayProducts = useMemo(() => {
    const query = normalizeKey(productListQuery.trim());
    if (!query) {
      return displayProducts;
    }
    return displayProducts.filter((item) =>
      normalizeKey(item.product["Názov"]).includes(query)
    );
  }, [displayProducts, productListQuery]);

  const isProductInLoadedFlyer = (product: FlyerProduct) =>
    loadedProductsList.some(
      (item) =>
        normalizeKey(item.product["Názov"]) ===
          normalizeKey(product["Názov"]) &&
        item.product["Kategória"] === product["Kategória"] &&
        item.product["Podkategória"] === product["Podkategória"] &&
        item.product["Zaradenie"] === product["Zaradenie"]
    );

  const findLoadedEntryForProduct = (product: FlyerProduct) =>
    loadedProductsList.find(
      (item) =>
        normalizeKey(item.product["Názov"]) ===
          normalizeKey(product["Názov"]) &&
        item.product["Kategória"] === product["Kategória"] &&
        item.product["Podkategória"] === product["Podkategória"] &&
        item.product["Zaradenie"] === product["Zaradenie"]
    ) ?? null;

  const isProductInLoadedFlyerExact = (product: FlyerProduct) =>
    loadedProductsList.some(
      (item) =>
        (item.product["Názov"] || "").trim() ===
          (product["Názov"] || "").trim() &&
        item.product["Kategória"] === product["Kategória"] &&
        item.product["Podkategória"] === product["Podkategória"] &&
        item.product["Zaradenie"] === product["Zaradenie"]
    );

  const normalizeProductValue = (value: unknown) => {
    if (Array.isArray(value)) {
      return [...value].map(String).sort().join("|");
    }
    if (typeof value === "string") return value.trim();
    if (value == null) return "";
    return value;
  };

  const appendProductToLoadedFlyer = (product: FlyerProduct) => {
    setLoadedFlyer((prev: HierarchyCategory[] | null) => {
      if (!prev) return prev;
      const next = JSON.parse(JSON.stringify(prev)) as HierarchyCategory[];
      const categoryIndex = next.findIndex(
        (c: HierarchyCategory) => c["Kategória"] === product["Kategória"]
      );
      if (categoryIndex === -1) return prev;
      const subIndex = (next[categoryIndex]["Podkategórie"] ?? []).findIndex(
        (s: HierarchySubcategory) => s["Podkategória"] === product["Podkategória"]
      );
      if (subIndex === -1) return prev;
      const placementIndex = (
        next[categoryIndex]["Podkategórie"][subIndex]["Zaradenia"] ?? []
      ).findIndex(
        (p: HierarchyPlacement) => p["Zaradenie"] === product["Zaradenie"]
      );
      if (placementIndex === -1) return prev;

      const placement =
        next[categoryIndex]["Podkategórie"][subIndex]["Zaradenia"][
          placementIndex
        ];
      if (!placement["Produkty"]) placement["Produkty"] = [];
      const exists = placement["Produkty"].some(
        (p: FlyerProduct) =>
          normalizeKey(p["Názov"]) === normalizeKey(product["Názov"])
      );
      if (exists) return prev;
      placement["Produkty"].push(product);
      return next;
    });
  };

  const persistNewProduct = async (product: FlyerProduct) => {
    // Persist into the country JSON stored in Supabase Storage (server-side upsert).
    if (!bucketPath) return { ok: false, added: false };
    try {
      const run = async () => {
        pendingAppendRef.current += 1;
        setIsAppending(true);
        const response = await fetch("/api/master-products/append", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ country: bucketPath, product }),
        });

        const payload = await response.json().catch(() => ({}));

        if (!response.ok) {
          console.error("Master append failed:", payload);
          setError(
            t("error_upload_failed_detail", {
              message: payload?.error || "Append failed",
            })
          );
          return { ok: false, added: false };
        }

        if (payload?.added) {
          setStatus("Produkt bol pridany do databazy.");
        } else {
          setStatus("Produkt uz existuje v databaze.");
        }

        return { ok: true, added: !!payload?.added };
      };

      const queued = appendQueueRef.current.then(run, run);
      appendQueueRef.current = queued.then(
        () => {},
        () => {}
      );
      return await queued;
    } catch (err) {
      console.error("Master append failed:", err);
      setError(
        t("error_upload_failed_detail", { message: "Append failed" })
      );
      return { ok: false, added: false };
    } finally {
      pendingAppendRef.current = Math.max(0, pendingAppendRef.current - 1);
      if (pendingAppendRef.current === 0) {
        setIsAppending(false);
      }
    }
  };

  const persistUpdatedProduct = async (
    ref: LoadedProductRef,
    product: FlyerProduct,
    original?: FlyerProduct,
    addShops?: string[],
  ) => {
    if (!bucketPath) return { ok: false };
    setError("");
    setStatus("");

    try {
      setIsDbUpdating(true);
      const response = await fetch("/api/master-products/update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          country: bucketPath,
          ref,
          product,
          // Original identity so the server can find the product in flyer files
          // even after a rename / amount change (and not touch size variants).
          original: original
            ? {
                name: original["Názov"],
                amount: original["Množstvo"],
                unit: original["Merná jednotka"],
              }
            : undefined,
          // Shops newly added via the shop-switch dropdown — server inserts the
          // product into these shops' flyers if missing.
          addShops: addShops && addShops.length ? addShops : undefined,
        }),
      });

      const payload = await response.json().catch(() => ({}));
      if (!response.ok || !payload?.ok) {
        setError(
          t("error_upload_failed_detail", {
            message: payload?.error || "Update failed",
          })
        );
        return { ok: false };
      }

      showSaveNotice(formatDbUpdateStatus(payload));
      return { ok: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : "Unknown error";
      setError(t("error_upload_failed_detail", { message }));
      return { ok: false };
    } finally {
      setIsDbUpdating(false);
    }
  };


  const addProduct = () => {
    setError("");
    setStatus("");
    if (isAppending) {
      setStatus("Prebieha ukladanie. Skus o chvilu.");
      return;
    }
    if (!categoryKey || !subcategoryKey) {
      setError(t("error_select_hierarchy"));
      return;
    }
    if (!form.name.trim()) {
      setError(t("error_product_name"));
      return;
    }

    const shops = resolveProductShops(editingLoadedRef, editingId);

    const product: FlyerProduct = {
      "Názov": form.name.trim(),
      "Kategória": categoryKey,
      "Podkategória": subcategoryKey,
      "Zaradenie": placementKey,
      "Množstvo": form.amount.trim(),
      "Merná jednotka": form.unit,
      "Bežná cena za bal.": normalizePrice(form.priceRegular),
      "Bežná jednotková cena": normalizePrice(form.priceRegularUnit),
      "Akciová cena": normalizePrice(form.priceSale),
      "Akciová jednotková cena": normalizePrice(form.priceSaleUnit),
      "Doplnková Informácia": form.info?.trim() || "",
      "Dátum akcie od": normalizeSkDate(form.dateFrom),
      "Dátum akcie do": normalizeSkDate(form.dateTo),
      "Obchody": shops,
    };

    const alreadyInLoadedFlyer = isProductInLoadedFlyer(product);

    const isCloneFromLoaded = (() => {
      if (!editingLoadedRef || !loadedFlyer) return false;
      const { categoryIndex, subcategoryIndex, placementIndex, productIndex } =
        editingLoadedRef;
      const original =
        loadedFlyer[categoryIndex]?.["Podkategórie"]?.[subcategoryIndex]?.[
          "Zaradenia"
        ]?.[placementIndex]?.["Produkty"]?.[productIndex];
      if (!original) return false;
      const originalName = (original["Názov"] || "").trim();
      const nextName = (product["Názov"] || "").trim();
      return originalName !== nextName;
    })();

    if (isCloneFromLoaded) {
      setEditingLoadedRef(null);
      setEditingId(null);
      setProducts((prev) => [...prev, { id: makeId(), product }]);
      if (!isProductInLoadedFlyerExact(product)) {
        appendProductToLoadedFlyer(product);
       void persistNewProduct(product); // bez reloadu, nech sa pridá do mastera a bude vidieť pri ďalšom načítaní letáku
      }
      resetFormFields();
      focusNameInput();
      return;
    }

    if (editingLoadedRef && loadedFlyer) {
      const refToUpdate = editingLoadedRef;
      const originalProduct =
        loadedFlyer[refToUpdate.categoryIndex]?.["Podkategórie"]?.[
          refToUpdate.subcategoryIndex
        ]?.["Zaradenia"]?.[refToUpdate.placementIndex]?.["Produkty"]?.[
          refToUpdate.productIndex
        ];
      // Always persist, even with no visible edits: "Uložiť zmeny" doubles as
      // "push this product's current state into the DB and its flyer files"
      // (fixes the case where the DB was corrected but flyers still hold old data).
      const shouldUpdateDb = true;
      const { categoryIndex, subcategoryIndex, placementIndex, productIndex } = editingLoadedRef;
      setLoadedFlyer((prev: HierarchyCategory[] | null) => {
        if (!prev) return prev;
        const next = JSON.parse(JSON.stringify(prev));

        // original placement reference
        const originalPlacement = next[categoryIndex]?.["Podkategórie"]?.[subcategoryIndex]?.["Zaradenia"]?.[placementIndex];

        // If the hierarchy didn't change, simply replace the product in-place
        if (
          originalPlacement &&
          originalPlacement["Produkty"] &&
          originalPlacement["Produkty"][productIndex]
        ) {
          // check if target location equals original
          const targetCategoryKey = product["Kategória"];
          const targetSubcategoryKey = product["Podkategória"];
          const targetPlacementKey = product["Zaradenie"];

          const sameCategory = next[categoryIndex] && next[categoryIndex]["Kategória"] === targetCategoryKey;
          const sameSubcategory = sameCategory && next[categoryIndex]["Podkategórie"]?.[subcategoryIndex]?.["Podkategória"] === targetSubcategoryKey;
          const samePlacement = sameSubcategory && next[categoryIndex]["Podkategórie"]?.[subcategoryIndex]?.["Zaradenia"]?.[placementIndex]?.["Zaradenie"] === targetPlacementKey;

          if (samePlacement) {
            originalPlacement["Produkty"][productIndex] = product;
            return next;
          }

          // remove from original location
          originalPlacement["Produkty"].splice(productIndex, 1);

          // find target indices
          const newCategoryIndex = next.findIndex((c: HierarchyCategory) => c["Kategória"] === targetCategoryKey);
          if (newCategoryIndex === -1) {
            // can't find target category: put it back into original and bail
            originalPlacement["Produkty"].splice(productIndex, 0, product);
            return next;
          }
          const newSubIndex = (next[newCategoryIndex]["Podkategórie"] ?? []).findIndex((s: HierarchySubcategory) => s["Podkategória"] === targetSubcategoryKey);
          if (newSubIndex === -1) {
            // can't find target subcategory: restore and bail
            originalPlacement["Produkty"].splice(productIndex, 0, product);
            return next;
          }
          const newPlacementIndex = (next[newCategoryIndex]["Podkategórie"]?.[newSubIndex]["Zaradenia"] ?? []).findIndex((p: HierarchyPlacement) => p["Zaradenie"] === targetPlacementKey);
          if (newPlacementIndex === -1) {
            // can't find target placement: restore and bail
            originalPlacement["Produkty"].splice(productIndex, 0, product);
            return next;
          }

          const targetPlacement = next[newCategoryIndex]["Podkategórie"][newSubIndex]["Zaradenia"][newPlacementIndex];
          if (!targetPlacement["Produkty"]) targetPlacement["Produkty"] = [];
          targetPlacement["Produkty"].push(product);
        }
        return next;
      });
      // Keep edited items in the export list (products) so export is "clean" and minimal
      setProducts((prev) => {
        const targetName = normalizeKey(product["Názov"]);
        const next = [...prev];
        const existingIndex = next.findIndex((item) =>
          normalizeKey(item.product["Názov"]) === targetName &&
          item.product["Kategória"] === product["Kategória"] &&
          item.product["Podkategória"] === product["Podkategória"] &&
          item.product["Zaradenie"] === product["Zaradenie"]
        );
        if (existingIndex >= 0) {
          next[existingIndex] = { id: next[existingIndex].id, product };
          return next;
        }
        return [...next, { id: makeId(), product }];
      });
      // Shop-switch: if the user changed the top "Názov siete" dropdown to a
      // shop that isn't already on this product, add it. The DB gets a new row
      // for that shop and the server inserts the product into that shop's flyer.
      const originalShops = Array.isArray(originalProduct?.["Obchody"])
        ? (originalProduct!["Obchody"] as string[])
        : shops;
      const dropdownShop = normalizeShopToken(shop);
      const addShops =
        dropdownShop &&
        !originalShops.map(normalizeShopToken).includes(dropdownShop)
          ? [dropdownShop]
          : [];
      if (addShops.length) {
        product["Obchody"] = Array.from(
          new Set([...originalShops, ...addShops]),
        );
      }
      if (shouldUpdateDb) {
        void persistUpdatedProduct(
          refToUpdate,
          product,
          originalProduct,
          addShops,
        );
      }
      setEditingLoadedRef(null);
    } else if (editingId) {
      if (editingId.startsWith("ai-")) {
        const aiIdx = parseInt(editingId.slice(3), 10);
        setAiExtracted((prev) =>
          prev.map((it, i) =>
            i === aiIdx
              ? {
                  ...it,
                  name: product["Názov"],
                  categoryKey: product["Kategória"],
                  subcategoryKey: product["Podkategória"],
                  placementKey: product["Zaradenie"],
                  amount: product["Množstvo"],
                  unit: product["Merná jednotka"],
                  price_regular: product["Bežná cena za bal."],
                  price_sale: product["Akciová cena"],
                  note: product["Doplnková Informácia"],
                  date_from: product["Dátum akcie od"],
                  date_to: product["Dátum akcie do"],
                }
              : it
          )
        );
      } else {
        setProducts((prev) =>
          prev.map((item) =>
            item.id === editingId ? { id: item.id, product } : item
          )
        );
      }
      setEditingId(null);
    } else {
      setProducts((prev) => [...prev, { id: makeId(), product }]);
      if (!alreadyInLoadedFlyer) {
        appendProductToLoadedFlyer(product);
        void persistNewProduct(product);
      }
    }
    resetFormFields();
       focusNameInput();
  };

  const startDbEdit = (entry: LoadedProductEntry) => {
    setEditingLoadedRef(null);
    setEditingId(null);
    setDbEditRef(entry.ref);
    setShowSuggestions(false);
    setFilteredSuggestions([]);
    setActiveSuggestionIndex(-1);
    setCategoryKey(entry.categoryKey);
    setSubcategoryKey(entry.subcategoryKey);
    setPlacementKey(entry.placementKey);
    setForm((prev) => ({
      ...prev,
      name: entry.product["Názov"] ?? "",
      amount: entry.product["Množstvo"] ?? "",
      unit: entry.product["Merná jednotka"] ?? "kg",
      priceRegular: normalizePrice(entry.product["Bežná cena za bal."] ?? ""),
      priceRegularUnit: normalizePrice(entry.product["Bežná jednotková cena"] ?? ""),
      priceSale: normalizePrice(entry.product["Akciová cena"] ?? ""),
      priceSaleUnit: normalizePrice(entry.product["Akciová jednotková cena"] ?? ""),
      info: entry.product["Doplnková Informácia"] ?? "",
      dateFrom: entry.product["Dátum akcie od"] ?? prev.dateFrom,
      dateTo: entry.product["Dátum akcie do"] ?? prev.dateTo,
    }));
  };

  const cancelDbEdit = () => {
    setDbEditRef(null);
    resetFormFields();
    focusNameInput();
  };

  const updateProductInDb = async () => {
    if (!dbEditRef || !bucketPath) return;
    setError("");
    setStatus("");

    if (!form.name.trim()) {
      setError(t("error_product_name"));
      return;
    }

    const shops = resolveProductShops(dbEditRef, null);
    const product: FlyerProduct = {
      "Názov": form.name.trim(),
      "Kategória": categoryKey,
      "Podkategória": subcategoryKey,
      "Zaradenie": placementKey,
      "Množstvo": form.amount.trim(),
      "Merná jednotka": form.unit,
      "Bežná cena za bal.": normalizePrice(form.priceRegular),
      "Bežná jednotková cena": normalizePrice(form.priceRegularUnit),
      "Akciová cena": normalizePrice(form.priceSale),
      "Akciová jednotková cena": normalizePrice(form.priceSaleUnit),
      "Doplnková Informácia": form.info?.trim() || "",
      "Dátum akcie od": normalizeSkDate(form.dateFrom),
      "Dátum akcie do": normalizeSkDate(form.dateTo),
      "Obchody": shops,
    };

    const originalDbProduct = dbEditEntry?.product;
    try {
      setIsDbUpdating(true);
      const response = await fetch("/api/master-products/update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          country: bucketPath,
          ref: dbEditRef,
          product,
          original: originalDbProduct
            ? {
                name: originalDbProduct["Názov"],
                amount: originalDbProduct["Množstvo"],
                unit: originalDbProduct["Merná jednotka"],
              }
            : undefined,
        }),
      });

      const payload = await response.json().catch(() => ({}));
      if (!response.ok || !payload?.ok) {
        setError(
          t("error_upload_failed_detail", {
            message: payload?.error || "Update failed",
          })
        );
        return;
      }

      setLoadedFlyer((prev) => {
        if (!prev) return prev;
        const next = JSON.parse(JSON.stringify(prev));
        const { categoryIndex, subcategoryIndex, placementIndex, productIndex } = dbEditRef;
        const placement =
          next?.[categoryIndex]?.["Podkategórie"]?.[subcategoryIndex]?.["Zaradenia"]?.[
            placementIndex
          ];
        if (placement?.["Produkty"]?.[productIndex]) {
          placement["Produkty"][productIndex] = product;
        }
        return next;
      });

      showSaveNotice(formatDbUpdateStatus(payload));
      setDbEditRef(null);
      resetFormFields();
      focusNameInput();
    } catch (err) {
      const message = err instanceof Error ? err.message : "Unknown error";
      setError(t("error_upload_failed_detail", { message }));
    } finally {
      setIsDbUpdating(false);
    }
  };

  const deleteProductFromDb = async (ref: LoadedProductRef, name: string) => {
    if (!bucketPath) return;
    setDbDeleteConfirmRef({ ref, name });
  };

  const confirmDeleteProductFromDb = async () => {
    if (!dbDeleteConfirmRef) {
      setError("Chyba: nie je vybrany produkt na zmazanie.");
      return;
    }
    if (!bucketPath) {
      setError("Chyba: nie je vybrana krajina.");
      return;
    }
    const entry = dbDeleteConfirmRef;
    setDbDeleteConfirmRef(null);
    setError("");
    setStatus("");

    // Načítaj pôvodný produkt z letáka — kvôli obchodu (nech server maže zo
    // správneho letáka a scope-ne DB delete na obchod) a gramáži/jednotke
    // (nech nezmaže inú veľkostnú variantu s rovnakým názvom).
    const origProduct =
      loadedFlyer?.[entry.ref.categoryIndex]?.["Podkategórie"]?.[
        entry.ref.subcategoryIndex
      ]?.["Zaradenia"]?.[entry.ref.placementIndex]?.["Produkty"]?.[
        entry.ref.productIndex
      ];
    const delShops = Array.isArray(origProduct?.["Obchody"])
      ? origProduct!["Obchody"]
      : resolveProductShops(entry.ref, null);

    try {
      setIsDbUpdating(true);
      const response = await fetch("/api/master-products/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          country: bucketPath,
          ref: entry.ref,
          product: {
            "Názov": entry.name,
            "Kategória": categoryKey,
            "Podkategória": subcategoryKey,
            "Zaradenie": placementKey,
            "Množstvo": origProduct?.["Množstvo"] ?? "",
            "Merná jednotka": origProduct?.["Merná jednotka"] ?? "",
            "Obchody": delShops,
          },
        }),
      });

      const payload = await response.json().catch(() => ({}));
      if (!response.ok || !payload?.ok) {
        setError(
          t("error_upload_failed_detail", {
            message: payload?.error || "Delete failed",
          })
        );
        return;
      }

      setLoadedFlyer((prev) => {
        if (!prev) return prev;
        const next = JSON.parse(JSON.stringify(prev));
        const { categoryIndex, subcategoryIndex, placementIndex, productIndex } = entry.ref;
        const placement =
          next?.[categoryIndex]?.["Podkategórie"]?.[subcategoryIndex]?.["Zaradenia"]?.[
            placementIndex
          ];
        if (placement?.["Produkty"]) {
          placement["Produkty"].splice(productIndex, 1);
        }
        return next;
      });

      if (
        dbEditRef &&
        dbEditRef.categoryIndex === entry.ref.categoryIndex &&
        dbEditRef.subcategoryIndex === entry.ref.subcategoryIndex &&
        dbEditRef.placementIndex === entry.ref.placementIndex &&
        dbEditRef.productIndex === entry.ref.productIndex
      ) {
        setDbEditRef(null);
        resetFormFields();
      }

      const f = payload?.flyers as
        | { removedFiles?: string[]; removedProducts?: number; warnings?: string[] }
        | undefined;
      let msg = "Produkt bol zmazaný z databázy.";
      if (f?.removedFiles?.length) {
        msg += ` Zmazaný aj z letákov (${f.removedFiles.length}): ${f.removedFiles.join(", ")}.`;
      } else {
        msg += " V letákoch na serveri sa nenašiel.";
      }
      if (f?.warnings?.length) {
        msg += ` ⚠ ${f.warnings.join(" · ")}`;
      }
      setStatus(msg);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Unknown error";
      setError(t("error_upload_failed_detail", { message }));
    } finally {
      setIsDbUpdating(false);
    }
  };

  const removeProduct = (id: string) => {
    if (id.startsWith("ai-")) {
      const aiIdx = parseInt(id.slice(3), 10);
      setAiExtracted((prev) => prev.filter((_, i) => i !== aiIdx));
    } else {
      setProducts((prev) => prev.filter((item) => item.id !== id));
    }
    if (editingId === id) {
      setEditingId(null);
      resetFormFields();
      focusNameInput();
    }
  };

  // <input type="date"> gives ISO "YYYY-MM-DD"; the app works in "DD.MM.YYYY".
  const isoToSk = (v: string) => (v ? v.split("-").reverse().join(".") : "");
  const skToIso = (v: string) => (v ? v.split(".").reverse().join("-") : "");

  // Apply the whole-flyer OD/DO range to every product.
  // Only fields that were filled in are overwritten.
  const applyBulkDates = () => {
    const df = normalizeSkDate(bulkDateFrom);
    const dt = normalizeSkDate(bulkDateTo);
    if (!df && !dt) return;
    setAiExtracted((prev) =>
      prev.map((it) => ({
        ...it,
        ...(df ? { date_from: df } : {}),
        ...(dt ? { date_to: dt } : {}),
      })),
    );
  };

  const setPageDate = (page: number, field: "from" | "to", value: string) => {
    setPageDates((prev) => {
      const cur = prev[page] || { from: "", to: "" };
      return { ...prev, [page]: { ...cur, [field]: value } };
    });
  };

  // Apply this page's own OD/DO range to the products on that page only.
  const applyPageDates = (page: number) => {
    const pd = pageDates[page] || { from: "", to: "" };
    const df = normalizeSkDate(pd.from);
    const dt = normalizeSkDate(pd.to);
    if (!df && !dt) return;
    setAiExtracted((prev) =>
      prev.map((it) =>
        it.page !== page
          ? it
          : {
              ...it,
              ...(df ? { date_from: df } : {}),
              ...(dt ? { date_to: dt } : {}),
            },
      ),
    );
  };


  const focusNameInput = () => {
  requestAnimationFrame(() => {
    nameInputRef.current?.focus();
    nameInputRef.current?.select(); // voliteľné - označí text
  });
};

  // dôležité: keď otvoríš dropdown cez šípku, focus sa môže stratiť z inputu
  // a potom šípky hore/dole nevolajú onKeyDown na inpute.
  const focusInfoInput = () => {
    requestAnimationFrame(() => {
      infoInputRef.current?.focus();
      infoInputRef.current?.select();
    });
  };

  const removeLoadedProduct = (ref: LoadedProductRef) => {
    const { categoryIndex, subcategoryIndex, placementIndex, productIndex } = ref;
    setLoadedFlyer((prev: HierarchyCategory[] | null) => {
      if (!prev) return prev;
      const next = JSON.parse(JSON.stringify(prev));
      const placement = next[categoryIndex]?.["Podkategórie"]?.[subcategoryIndex]?.["Zaradenia"]?.[placementIndex];
      if (placement?.["Produkty"]) {
        placement["Produkty"].splice(productIndex, 1);
      }
      return next;
    });
    if (
      editingLoadedRef &&
      editingLoadedRef.categoryIndex === ref.categoryIndex &&
      editingLoadedRef.subcategoryIndex === ref.subcategoryIndex &&
      editingLoadedRef.placementIndex === ref.placementIndex &&
      editingLoadedRef.productIndex === ref.productIndex
    ) {
      setEditingLoadedRef(null);
      resetFormFields();
    }
  };

  const startEdit = (entry: ProductEntry) => {
    setError("");
    setStatus("");
    const loadedEntry = findLoadedEntryForProduct(entry.product);
    setEditingId(entry.id);
    if (loadedEntry) {
      setEditingLoadedRef(loadedEntry.ref);
    } else {
      setEditingLoadedRef(null);
    }
    setCategoryKey(entry.product["Kategória"] ?? "");
    setSubcategoryKey(entry.product["Podkategória"] ?? "");
    setPlacementKey(entry.product["Zaradenie"] ?? "");
    setForm((prev) => ({
      ...prev,
      name: entry.product["Názov"] ?? "",
      amount: entry.product["Množstvo"] ?? "",
      unit: entry.product["Merná jednotka"] ?? "kg",
      priceRegular: normalizePrice(entry.product["Bežná cena za bal."] ?? ""),
      priceRegularUnit: normalizePrice(
        entry.product["Bežná jednotková cena"] ?? ""
      ),
      priceSale: normalizePrice(entry.product["Akciová cena"] ?? ""),
      priceSaleUnit: normalizePrice(
        entry.product["Akciová jednotková cena"] ?? ""
      ),
      info: entry.product["Doplnková Informácia"] ?? "",
      dateFrom: entry.product["Dátum akcie od"] ?? prev.dateFrom,
      dateTo: entry.product["Dátum akcie do"] ?? prev.dateTo,
    }));
  };

  // --- Hľadanie v publikovaných letákoch -----------------------------------
  // Údaje sa načítajú raz na dvojicu krajina+obchod a držia sa v pamäti;
  // pri prepnutí obchodu sa zahodia (kľúč sedieť nebude).
  const flyerSearchCurrentKey = `${bucketPath}|${shop}`;

  const loadFlyerSearch = async (force = false) => {
    if (!bucketPath || !shop) return;
    if (!force && flyerSearchKey === flyerSearchCurrentKey) return;
    setFlyerSearchLoading(true);
    setFlyerSearchError("");
    try {
      const res = await fetch(
        `/api/flyer-products?country=${encodeURIComponent(bucketPath)}&shop=${encodeURIComponent(shop)}`,
        { cache: "no-store" },
      );
      const data = await res.json();
      if (!res.ok || !data?.ok) {
        setFlyerSearchError(data?.error || "Letáky sa nepodarilo načítať.");
        setFlyerSearchItems([]);
        return;
      }
      setFlyerSearchItems(Array.isArray(data.items) ? data.items : []);
      setFlyerSearchKey(flyerSearchCurrentKey);
    } catch {
      setFlyerSearchError("Letáky sa nepodarilo načítať.");
      setFlyerSearchItems([]);
    } finally {
      setFlyerSearchLoading(false);
    }
  };

  const flyerHitKey = (hit: FlyerSearchHit) =>
    [hit.slot, hit.name, hit.amount, hit.unit, hit.priceSale, hit.dateFrom].join("|");

  const filteredFlyerHits = useMemo(() => {
    const term = flyerSearchTerm.trim();
    let hits = flyerSearchItems;
    if (flyerSearchOnlyOrphans) hits = hits.filter((h) => !h.inDb);
    if (term) hits = hits.filter((h) => matchesSearch(`${h.name} ${h.info}`, term));
    // Najnovšie akcie hore — v nich sa najčastejšie opravuje.
    return [...hits].sort((a, b) => b.slot.localeCompare(a.slot, "sk"));
  }, [flyerSearchItems, flyerSearchTerm, flyerSearchOnlyOrphans]);

  const startFlyerEdit = (hit: FlyerSearchHit) => {
    setFlyerEditKey(flyerHitKey(hit));
    setFlyerEditDraft({ ...hit });
    setFlyerSearchError("");
  };

  const cancelFlyerEdit = () => {
    setFlyerEditKey("");
    setFlyerEditDraft(null);
  };

  const saveFlyerEdit = async (original: FlyerSearchHit) => {
    if (!flyerEditDraft) return;
    if (!flyerEditDraft.name.trim()) {
      setFlyerSearchError("Názov nesmie byť prázdny.");
      return;
    }
    const key = flyerHitKey(original);
    setFlyerSavingKey(key);
    setFlyerSearchError("");
    try {
      const res = await fetch("/api/flyer-products", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          country: bucketPath,
          shop,
          slot: original.slot,
          // Cieľ hľadáme podľa PÔVODNÝCH hodnôt — po zmene ceny by sa už
          // ten istý záznam nenašiel.
          product: {
            name: original.name,
            amount: original.amount,
            unit: original.unit,
            priceSale: original.priceSale,
            dateFrom: original.dateFrom,
            dateTo: original.dateTo,
          },
          changes: {
            name: flyerEditDraft.name,
            amount: flyerEditDraft.amount,
            unit: flyerEditDraft.unit,
            priceRegular: flyerEditDraft.priceRegular,
            priceSale: flyerEditDraft.priceSale,
            info: flyerEditDraft.info,
            dateFrom: flyerEditDraft.dateFrom,
            dateTo: flyerEditDraft.dateTo,
            // Zaradenie — ak sa zmení, API produkt presunie v letáku.
            category: flyerEditDraft.category,
            subcategory: flyerEditDraft.subcategory,
            placement: flyerEditDraft.placement,
            // Appka pri takej akcii ukáže „len s kartou" a ponúkne kartu.
            requiresCard: flyerEditDraft.requiresCard ? "true" : "false",
            requiresCoupon: flyerEditDraft.requiresCoupon ? "true" : "false",
          },
        }),
      });
      const data = await res.json();
      if (!res.ok || !data?.ok) {
        setFlyerSearchError(data?.error || "Uloženie zlyhalo.");
        return;
      }
      cancelFlyerEdit();
      // Znovu zo servera — jednotkové ceny dopočítava API, nie prehliadač.
      await loadFlyerSearch(true);
      const dbPart = data.dbUpdated
        ? " aj v databáze"
        : data.dbNote
          ? ` (${data.dbNote})`
          : "";
      setStatus(
        data.warning
          ? `Upravené v letáku${dbPart} (${original.slot}). ${data.warning}`
          : `Upravené v letáku${dbPart} (${original.slot}). Appky to stiahnu pri ďalšom načítaní.`,
      );
    } catch {
      setFlyerSearchError("Uloženie zlyhalo.");
    } finally {
      setFlyerSavingKey("");
    }
  };

  const deleteFlyerHit = async (hit: FlyerSearchHit) => {
    const label = `${hit.name}${hit.amount ? ` (${hit.amount} ${hit.unit})` : ""} — ${hit.priceSale} €`;
    if (!window.confirm(`Zmazať z letáka?\n\n${label}\n${hit.slot}\n\nZ databázy sa nemaže nič.`)) {
      return;
    }
    const key = flyerHitKey(hit);
    setFlyerDeletingKey(key);
    setFlyerSearchError("");
    try {
      const res = await fetch("/api/flyer-products", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          country: bucketPath,
          shop,
          slot: hit.slot,
          product: {
            name: hit.name,
            amount: hit.amount,
            unit: hit.unit,
            priceSale: hit.priceSale,
            dateFrom: hit.dateFrom,
            dateTo: hit.dateTo,
          },
        }),
      });
      const data = await res.json();
      if (!res.ok || !data?.ok) {
        setFlyerSearchError(data?.error || "Mazanie zlyhalo.");
        return;
      }
      setFlyerSearchItems((prev) => prev.filter((h) => flyerHitKey(h) !== key));
      setStatus(
        data.warning
          ? `Zmazané z letáka (${hit.slot}). ${data.warning}`
          : `Zmazané z letáka (${hit.slot}). Appky to prestanú zobrazovať po ďalšom načítaní.`,
      );
    } catch {
      setFlyerSearchError("Mazanie zlyhalo.");
    } finally {
      setFlyerDeletingKey("");
    }
  };

  const cancelEdit = () => {
    setEditingLoadedRef(null);
    setEditingId(null);
    resetFormFields();
  };

  const loadShopJson = async (shopKey: string) => {
    try {
      setError("");
      setStatus("");
      if (!bucketPath) return;
      const response = await fetch(
        `/api/master-products/list?country=${encodeURIComponent(bucketPath)}`,
        { cache: "no-store" }
      );

      if (!response.ok) {
        setLoadedFlyer(null);
        setError(t("error_load_json"));
        return;
      }

      const data = await response.json();
      const normalized = normalizeLoadedFlyer(data);
      if (!normalized) {
        setLoadedFlyer(null);
        setError(t("error_load_json"));
        return;
      }

      setLoadedFlyer(normalized);
      setStatus(t("status_loaded_file"));
    } catch (err) {
      setLoadedFlyer(null);
      setError(t("error_load_json"));
      console.error("Load JSON error:", err);
    }
  };

  useEffect(() => {
    if (!shop) return;
    const available = shopOptionsByFolder[bucketPath] ?? [];
    const hasCurrent = available.some((option) => option.value === shop);
    if (!hasCurrent) return;
    const nextKey = `${bucketPath}:${shop}`;
    if (lastLoadKeyRef.current === nextKey) return;
    lastLoadKeyRef.current = nextKey;
    loadShopJson(shop);
  }, [shop, bucketPath]);

  const buildFileName = () => {
    const safeShop = shop
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "_")
      .replace(/^_+|_+$/g, "");

    return `${safeShop || "letak"}.json`;
  };

  const resolvedFileName = useMemo(() => {
    return buildFileName();
  }, [shop]);

  const downloadJson = () => {
    setStatus("");
    const safeName = resolvedFileName.endsWith(".json")
      ? resolvedFileName
      : `${resolvedFileName}.json`;
    const nameStem = safeName.replace(/\.json$/i, "");
    const nameExt = ".json";
    const blob = new Blob([jsonPreview], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = safeName;
    link.click();
    URL.revokeObjectURL(url);
  };
  const handleUploadClick = () => {
    setShowUploadConfirm(true);
  };

  const handleClearAllClick = () => {
    setShowClearAllConfirm(true);
  };

  const confirmClearAll = () => {
    setShowClearAllConfirm(false);
    // "Produkty letáku" list = displayProducts = [...aiExtracted, ...products].
    // Clearing only `products` left the AI-extracted rows visible ("veci dole
    // nezmizli"), so wipe both sources that feed the list.
    setProducts([]);
    setAiExtracted([]);
    setEditingId(null);
    setEditingLoadedRef(null);
  };

  const uploadToSupabase = async () => {
    setShowUploadConfirm(false);
    setError("");
    setStatus("");
    
    const safeName = resolvedFileName.endsWith(".json")
      ? resolvedFileName
      : `${resolvedFileName}.json`;
    const shop = safeName.replace(/\.json$/i, "");

    try {
      setIsUploading(true);
      
      const response = await fetch("/api/rotating-upload", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          country: bucketPath,
          shop: shop,
          payload: jsonPreview,
        }),
      });

      const result = await response.json();

      if (!response.ok || !result.ok) {
        setError(
          t("error_upload_failed_detail", { message: result.error || "Unknown error" })
        );
        return;
      }

      setStatus(t("status_uploaded") + ` (${result.path})`);
      setProducts([]);
      setEditingId(null);
      setEditingLoadedRef(null);
      setDbEditRef(null);
      setPreviewProduct(null);
      setShowSuggestions(false);
      setFilteredSuggestions([]);
      setActiveSuggestionIndex(-1);
      resetFormFields();
    } catch (err) {
      const message = err instanceof Error ? err.message : "Unknown error";
      setError(t("error_upload_failed_detail", { message }));
      console.error("Upload failed:", err);
    } finally {
      setIsUploading(false);
    }
  };




  return (
    <div className="relative min-h-screen">
      <NotifikacieModal
        open={showNotifModal}
        onClose={() => setShowNotifModal(false)}
        defaultCountry={
          (["sk", "cz", "pl"].includes(bucketPath) ? bucketPath : "sk") as
            | "sk"
            | "cz"
            | "pl"
        }
        shopsByCountry={shopOptionsByFolder}
        labelFor={locLabelFor}
      />
      {showLetakyModal ? (
        <LetakyModal onClose={() => setShowLetakyModal(false)} />
      ) : null}

      <main className="relative mx-auto flex w-full max-w-[1600px] flex-col gap-5 px-6 pb-12 pt-2">
        <header className="flex flex-col gap-2">
          <h1 className="sr-only">{t("app_title")}</h1>
          <span className="text-[10px] text-[color:var(--muted)]">
            Verzia editora: {process.env.NEXT_PUBLIC_EDITOR_BUILD || "vývoj"}
          </span>
        </header>

        <section className="grid gap-6 lg:grid-cols-[minmax(980px,3fr)_minmax(300px,1fr)]">
          <div className="relative rounded-3xl bg-[color:var(--form)] p-5 shadow-[var(--shadow)] animate-[fade-in_0.6s_ease-out]">
            {/* Hlavička karty: počet produktov vľavo, tlačidlá vpravo (v jednom riadku, bez prekrývania). */}
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-[0.2em] text-[color:var(--ink)]">
                Počet produktov pre reťazec <span>{loadedProductsList.length}</span>
              </div>
              <div className="flex flex-wrap items-center justify-end gap-3">
                {/* Prehľad čísel z GA4, Appodealu a Play — samostatná stránka. */}
                <a title="Otvorí v novej karte prehľad appky: počet používateľov, reklamy a príjmy."
                  href="/prehlad"
                  target="_blank"
                  rel="noopener"
                  className="rounded-xl border border-black/10 bg-[var(--surface)] px-5 py-3 text-sm font-semibold text-[color:var(--ink)] outline-none transition hover:border-black/30"
                >
                  📈 Prehľad appky
                </a>
                {/* Presnosť AI podľa obchodov (z opráv zákazníka). */}
                <a title="Otvorí v novej karte presnosť AI podľa obchodov: koľko produktov musel zákazník opraviť a či sa AI zlepšuje."
                  href="/kvalita"
                  target="_blank"
                  rel="noopener"
                  className="rounded-xl border border-black/10 bg-[var(--surface)] px-5 py-3 text-sm font-semibold text-[color:var(--ink)] outline-none transition hover:border-black/30"
                >
                  🎯 Kvalita AI
                </a>
                <button title="Pošle upozornenie (push notifikáciu) do telefónov používateľov appky."
                  type="button"
                  onClick={() => setShowNotifModal(true)}
                  className="rounded-xl border border-black/10 bg-[var(--surface)] px-5 py-3 text-sm font-semibold text-[color:var(--ink)] outline-none transition hover:border-black/30"
                >
                  📣 Poslať notifikáciu
                </button>
                <button title="Prepne vzhľad editora medzi svetlým a tmavým."
                  type="button"
                  onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
                  className="rounded-xl border border-black/10 bg-[var(--surface)] px-5 py-3 text-sm font-semibold text-[color:var(--ink)] outline-none transition hover:border-black/30"
                >
                  {theme === "dark" ? t("btn_light_mode") : t("btn_dark_mode")}
                </button>
                <select
                  className="rounded-xl border border-black/10 bg-[var(--surface)] px-5 py-3 text-sm font-semibold text-[color:var(--ink)] outline-none"
                  value={palette}
                  onClick={() => {
                    if (palette === "custom") {
                      setShowCustomPalette(true);
                    }
                  }}
                  onChange={(event) => {
                    const nextPalette = event.target.value;
                    setPalette(nextPalette);
                    if (nextPalette === "custom") {
                      setShowCustomPalette(true);
                    }
                  }}
                >
                  <option value="blue">Modrá</option>
                  <option value="turquoise">Tyrkysová</option>
                  <option value="green">Zelená</option>
                  <option value="classic">Svetlá biela</option>
                  <option value="pink">Ružová</option>
                  <option value="custom">Vlastná</option>
                </select>
                <select
                  className="rounded-xl border border-black/10 bg-[var(--surface)] px-5 py-3 text-sm font-semibold text-[color:var(--ink)] outline-none"
                  value={language}
                  onChange={(event) => { setLanguage(event.target.value); }}
                >
                  <option value="sk">🇸🇰 {t("lang_sk")}</option>
                  <option value="cz">🇨🇿 {t("lang_cz")}</option>
                  <option value="pl">🇵🇱 {t("lang_pl")}</option>
                </select>
              </div>
            </div>

            <div className="mt-5 rounded-2xl border border-black/10 bg-[var(--surface)] px-4 py-3">
              <div className="flex items-center justify-between gap-3">
                <div className="text-xs font-semibold uppercase tracking-[0.2em] text-[color:var(--ink)]">
                  AI import PDF
                </div>
                <div className="flex items-center gap-2">
                  {/* Obnova rozrobeného letáku zo schránky (napr. po páde/reštarte
                      servera) — vloží JSON z „Kopírovať JSON" a pokračuje sa ďalej. */}
                  <button title="Vloží zoznam produktov z JSON textu, ktorý máš skopírovaný (napr. z inej analýzy)."
                    type="button"
                    onClick={async () => {
                      try {
                        const text = await navigator.clipboard.readText();
                        const parsed = JSON.parse(text);
                        const list = Array.isArray(parsed) ? parsed : null;
                        if (
                          !list ||
                          list.length === 0 ||
                          !list.every(
                            (it) =>
                              it &&
                              typeof it === "object" &&
                              typeof (it as Record<string, unknown>).name === "string" &&
                              ((it as Record<string, unknown>).name as string).trim() !== ""
                          )
                        ) {
                          setAiExtractError(t("paste_json_invalid"));
                          return;
                        }
                        const items = list.map(normalizeAiExtractItem);
                        setAiExtracted(items);
                        setAiSaveStatus(null);
                        setAiExtractError("");
                        setAiExtractStatus(
                          `${t("paste_json_restored")}: ${items.length}`
                        );
                      } catch {
                        setAiExtractError(t("paste_json_clipboard_failed"));
                      }
                    }}
                    className="rounded-full border border-black/10 bg-[var(--surface)] px-3 py-1 text-[11px] font-semibold text-[color:var(--ink)] shadow-sm transition hover:border-black/25 active:scale-95"
                  >
                    📋 {t("btn_paste_json")}
                  </button>
                  {aiExtracted.length > 0 ? (
                    <button title="Skopíruje všetky nájdené produkty ako JSON text do schránky (záloha alebo poslanie ďalej)."
                      type="button"
                      onClick={() => {
                        navigator.clipboard.writeText(JSON.stringify(aiExtracted, null, 2));
                      }}
                      className="rounded-full border border-black/10 bg-[var(--surface)] px-3 py-1 text-[11px] font-semibold text-[color:var(--ink)] shadow-sm transition hover:border-black/25 active:scale-95"
                    >
                      {t("btn_copy_json_count")} ({aiExtracted.length})
                    </button>
                  ) : null}
                </div>
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-3">
                <input
                  ref={aiFileInputRef}
                  type="file"
                  accept="application/pdf"
                  onChange={(event) => {
                    const file = event.target.files?.[0] ?? null;
                    setAiPdfFile(file);
                    // Obchod (a krajina) z názvu súboru — len pri JEDNOZNAČNEJ zhode
                    // („Albert Hypermarket 4.1-12.1.pdf"), inak sa nič nevyplní.
                    if (file && !aiShop) {
                      const words = new Set(normalizeKey(file.name.replace(/\.pdf$/i, "")).split(/[^a-z0-9]+/).filter(Boolean));
                      const cands: { c: string; v: string; n: number }[] = [];
                      for (const [c, list] of Object.entries(shopOptionsByFolder)) {
                        if (aiCountry && c !== aiCountry) continue;
                        for (const o of list) {
                          const lw = normalizeKey(o.label).split(/[^a-z0-9]+/).filter(Boolean);
                          if (lw.length && lw.every((w) => words.has(w))) cands.push({ c, v: o.value, n: lw.length });
                        }
                      }
                      const best = Math.max(0, ...cands.map((x) => x.n));
                      const top = cands.filter((x) => x.n === best);
                      if (top.length === 1) {
                        if (!aiCountry) setAiCountry(top[0].c);
                        setAiShop(top[0].v);
                      }
                    }
                    setAiExtracted([]);
                    setAiExtractMeta({});
                    setAiDebugText("");
                    setAiExtractStatus("");
                    setAiExtractError("");
                  }}
                  className="hidden"
                />
                <button title="Vyber PDF leták z počítača, ktorý má AI prečítať."
                  type="button"
                  onClick={() => aiFileInputRef.current?.click()}
                  className="rounded-full border border-black/10 bg-[var(--surface)] px-4 py-2 text-xs font-semibold text-[color:var(--ink)] shadow-sm transition hover:border-black/25"
                >
                  {t("btn_select_pdf")}
                </button>
                <span className="text-xs text-[color:var(--muted)] max-w-[220px] truncate" title={aiPdfFile?.name || ""}>
                  {aiPdfFile?.name ? (aiPdfFile.name.length > 25 ? aiPdfFile.name.slice(0, 25) + "…" : aiPdfFile.name) : t("no_file_selected")}
                </span>
                <select
                  className={`rounded-full border ${aiCountry ? "border-black/10" : "border-red-400 ring-1 ring-red-300"} bg-[var(--surface)] px-3 py-2 text-xs font-semibold text-[color:var(--ink)] shadow-sm transition hover:border-black/25 focus:outline-none`}
                  value={aiCountry}
                  onChange={e => { setAiCountry(e.target.value); setAiShop(""); }}
                >
                  <option value="">— Vyber krajínu —</option>
                  <option value="sk">🇸🇰 Slovensko</option>
                  <option value="cz">🇨🇿 Česko</option>
                  <option value="pl">🇵🇱 Poľsko</option>
                </select>
                <select
                  className={`rounded-full border ${aiShop ? "border-black/10" : "border-red-400 ring-1 ring-red-300"} bg-[var(--surface)] px-3 py-2 text-xs font-semibold text-[color:var(--ink)] shadow-sm transition hover:border-black/25 focus:outline-none`}
                  value={aiShop}
                  disabled={!aiCountry}
                  onChange={e => setAiShop(e.target.value)}
                >
                  <option value="">— {t("ai_select_shop")} —</option>
                  {(shopOptionsByFolder[aiCountry] ?? []).map(s => (
                    <option key={s.value} value={s.value}>{s.label}</option>
                  ))}
                </select>
                <button title="Spustí AI analýzu vybraného PDF letáku: nájde produkty, ceny, gramáže a zaradenia. Trvá asi 1–2 minúty."
                  type="button"
                  onClick={handleAiExtract}
                  disabled={isAiExtracting || !aiCountry || !aiShop}
                  className="rounded-full bg-[color:var(--btn-neutral-bg)] px-4 py-2 text-xs font-semibold text-white shadow-[var(--btn-neutral-shadow)] transition hover:brightness-110 disabled:opacity-60"
                >
                  {isAiExtracting ? t("btn_processing") : t("btn_analyze_pdf")}
                </button>
                {aiExtracted.length > 0 && aiPdfFile ? (
                  <span className="flex items-center gap-1 rounded-full border border-[color:var(--line)] px-2 py-1">
                    <input
                      type="text"
                      inputMode="numeric"
                      value={aiExtraPages}
                      onChange={(e) => setAiExtraPages(e.target.value)}
                      placeholder="str. 5"
                      title="Číslo strany, ktorú AI vynechala (aj viac: 5,7)"
                      className="w-16 bg-transparent text-xs text-[color:var(--ink)] outline-none"
                    />
                    <button title="AI prečíta znova len zadanú stranu a pridá produkty, ktoré na nej chýbajú."
                      type="button"
                      onClick={handleAiExtractPages}
                      disabled={isAiExtracting || !aiExtraPages.trim()}
                      className="rounded-full bg-emerald-600 px-3 py-1 text-xs font-semibold text-white transition hover:brightness-110 disabled:opacity-50"
                    >
                      ➕ Doplniť stranu
                    </button>
                    <button
                      type="button"
                      onClick={handleManualPages}
                      disabled={isAiExtracting || !aiExtraPages.trim()}
                      title="Bez AI: pridá prázdny riadok pre zadanú stranu, produkty vyplníš ručne"
                      className="rounded-full border border-emerald-600 px-3 py-1 text-xs font-semibold text-emerald-700 transition hover:bg-emerald-50 disabled:opacity-50"
                    >
                      ✍️ Pridať ručne
                    </button>
                  </span>
                ) : null}
                {aiExtracted.length > 0 ? (
                  <button
                    type="button"
                    onClick={() => void handleAiCheck()}
                    disabled={isAiChecking || isAiExtracting}
                    title="AI prejde zoznam a označí zjavne zlé zaradenia (napr. údené mäso v čerstvom, šunka v šunkovej saláme) s návrhom opravy"
                    className="rounded-full bg-violet-600 px-5 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:brightness-110 disabled:opacity-50"
                  >
                    {isAiChecking ? "Kontrolujem…" : "🔎 Skontrolovať zaradenia"}
                  </button>
                ) : null}
                {isAiExtracting ? (
                  <span className="text-xs font-medium tabular-nums text-[color:var(--ink)]">⏱ {Math.floor(aiElapsedSec / 60)}:{String(aiElapsedSec % 60).padStart(2, "0")}</span>
                ) : aiElapsedSec > 0 ? (
                  <span className="text-xs font-medium tabular-nums text-[color:var(--ink)]">⏱ analýza trvala {Math.floor(aiElapsedSec / 60)}:{String(aiElapsedSec % 60).padStart(2, "0")}</span>
                ) : null}
                {aiExtractStatus ? (
                  <span className="text-sm font-medium text-[color:var(--ink)]">{aiExtractStatus}</span>
                ) : null}
                {aiExtracted.length > 0 ? (
                  <button title="Zobrazí alebo skryje vysvetlivky, čo znamenajú farby a tlačidlá pri produktoch."
                    type="button"
                    onClick={() => setAiShowHelp((v) => !v)}
                    className="rounded-full border border-black/25 px-3 py-1.5 text-sm font-semibold text-[color:var(--ink)] hover:border-black/50"
                  >
                    {aiShowHelp ? "✕ Skryť vysvetlivky" : "❓ Čo znamenajú farby a tlačidlá"}
                  </button>
                ) : null}
              </div>
              {aiShowHelp && aiExtracted.length > 0 ? (
                <div className="mt-2 space-y-1.5 rounded-xl border border-black/15 bg-[var(--surface)] px-4 py-3 text-sm leading-relaxed text-[color:var(--ink)]">
                  <div><b>💰 Kontrola ceny</b> — editor porovná cenu (za kg / l / kus) s tým istým produktom v databáze, najprv v tom istom obchode, inak v tej istej krajine. Keď je 2,5× vyššia alebo nižšia, AI si stranu prečíta znova. Ak ju tak opraví, uvidíte <b className="text-sky-700">modrý</b> riadok „✓ Opravené druhým čítaním“. Inak je riadok <b className="text-red-700">červený</b> — pozrite cenu v letáku a opravte ju alebo kliknite „Cena je OK“ (napr. veľká zľava).</div>
                  <div><b>🔎 Skontrolovať zaradenia</b> — spustí sa samo po analýze (tlačidlo ju zopakuje po úpravách). AI prejde celý zoznam a porovná každý produkt s tým, kam ste ho (alebo rovnaký produkt) doteraz zaraďovali v databáze. Zlé zaradenia označí <b className="text-violet-700">fialovo</b> s návrhom; návrh sa použije jedným klikom. Sama nič nemení.</div>
                  <div><b>👁 Len na kontrolu</b> — skryje produkty, ktoré sú v poriadku, a ukáže len tie, ktoré treba pozrieť. Skryté produkty sa nahrajú tiež, nič sa nemaže.</div>
                  <div><span className="rounded bg-red-600 px-1.5 font-bold text-white">červený</span> — zlá alebo chýbajúca cena či množstvo, duplicita alebo zlý dátum. Kým sa neopraví, leták sa nedá nahrať.</div>
                  <div><span className="rounded border-2 border-dashed border-amber-500 bg-amber-50 px-1.5 font-semibold text-amber-800">žltý prerušovaný</span> — produkt nemá zaradenie. Nahrá sa, ale v appke sa ukáže až po doplnení zaradenia.</div>
                  <div><span className="rounded border-2 border-violet-500 bg-violet-50 px-1.5 font-semibold text-violet-800">fialový</span> — AI kontrola našla podozrivé zaradenie.</div>
                  <div><span className="rounded border-2 border-sky-500 px-1.5 font-semibold text-sky-800">modrý</span> — produkt, ktorý práve upravujete (nie je to chyba).</div>
                  <div><b>⚠ Červený rámik hore „Strana X: AI načítala…“</b> — na strane je viac cien ako načítaných produktov. Zvyčajne sú to nepotraviny (drogéria, domácnosť), ktoré AI zámerne vynecháva; stačí stranu zbežne pozrieť.</div>
                </div>
              ) : null}
              {aiExtractError ? (() => {
                const parts = aiExtractError.replace(/^⚠\s*/, "").split(" · ").filter(Boolean);
                // „Strana X: AI načítala…" = len upozornenie na možno neúplnú stranu.
                const pageWarn = parts.filter((w) => /^Strana \d+: AI načítala/.test(w));
                const other = parts.filter((w) => !pageWarn.includes(w));
                const pages = pageWarn
                  .map((w) => Number(w.match(/^Strana (\d+)/)?.[1]))
                  .sort((a, b) => a - b);
                return (
                  <div className="mt-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm leading-snug text-amber-900">
                    <div className="flex items-start gap-2">
                      <div className="flex-1 space-y-1">
                        {other.map((w, k) => (
                          <div key={k} className="font-semibold text-red-700">⚠ {w}</div>
                        ))}
                        {pages.length ? (
                          <div>
                            ⚠ Na {pages.length === 1 ? "strane" : "stranách"} <b>{pages.join(", ")}</b> je viac cien ako načítaných produktov.
                            Zvyčajne sú to nepotraviny, ktoré AI zámerne vynecháva — stačí stranu zbežne pozrieť, či nechýba potravina.
                            {" "}
                            <button title="Zobrazí alebo skryje podrobnosti upozornenia." type="button" onClick={() => setAiWarnDetail((v) => !v)} className="font-semibold underline">
                              {aiWarnDetail ? "skryť podrobnosti" : "podrobnosti"}
                            </button>
                          </div>
                        ) : null}
                        {aiWarnDetail
                          ? pageWarn
                              .slice()
                              .sort((a, b) => Number(a.match(/\d+/)?.[0]) - Number(b.match(/\d+/)?.[0]))
                              .map((w, k) => <div key={k} className="pl-4 text-[13px]">• {w}</div>)
                          : null}
                      </div>
                      <button
                        type="button"
                        onClick={() => { setAiExtractError(""); setAiWarnDetail(false); }}
                        title="Zavrieť upozornenie"
                        className="shrink-0 rounded-full border border-black/20 px-3 py-1 text-sm font-semibold text-[color:var(--ink)] hover:bg-white"
                      >
                        ✕ Zavrieť
                      </button>
                    </div>
                  </div>
                );
              })() : null}
              {/* Letáky na prezeranie — samostatný riadok, aby sa nemiešali
                  s AI importom cien. */}
              <div className="mt-3 flex flex-wrap items-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/[0.06] px-3 py-2">
                <span className="text-[10px] font-bold uppercase tracking-wide text-[color:var(--muted)]">
                  Letáky na prezeranie
                </span>
                <label className="flex items-center gap-2 text-xs font-semibold text-[color:var(--ink)]">
                  Leták platí od
                  <span className="relative inline-block">
                    <input
                      ref={flyerDateFromRef}
                      type="date"
                      value={flyerDateFrom}
                      onChange={e => setFlyerDateFrom(e.target.value)}
                      className={`rounded-xl border ${flyerDateFrom ? "border-black/10" : "border-red-400 ring-1 ring-red-300"} bg-[var(--surface)] px-3 py-2 pr-9 text-sm text-[color:var(--ink)] shadow-sm outline-none cursor-pointer focus-visible:ring-2 focus-visible:ring-emerald-300`}
                    />
                    <button title="Otvorí kalendár na výber dátumu."
                      type="button"
                      onClick={() => { flyerDateFromRef.current?.showPicker?.(); flyerDateFromRef.current?.focus(); }}
                      aria-label="Otvoriť kalendár"
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400 transition hover:text-gray-600"
                    >
                      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <rect x="3" y="4" width="18" height="18" rx="2" />
                        <path d="M16 2v4M8 2v4M3 10h18" />
                      </svg>
                    </button>
                  </span>
                </label>
                <label className="flex items-center gap-2 text-xs font-semibold text-[color:var(--ink)]">
                  do
                  <span className="relative inline-block">
                    <input
                      ref={flyerDateToRef}
                      type="date"
                      value={flyerDateTo}
                      onChange={e => setFlyerDateTo(e.target.value)}
                      className={`rounded-xl border ${flyerDateTo ? "border-black/10" : "border-red-400 ring-1 ring-red-300"} bg-[var(--surface)] px-3 py-2 pr-9 text-sm text-[color:var(--ink)] shadow-sm outline-none cursor-pointer focus-visible:ring-2 focus-visible:ring-emerald-300`}
                    />
                    <button title="Otvorí kalendár na výber dátumu."
                      type="button"
                      onClick={() => { flyerDateToRef.current?.showPicker?.(); flyerDateToRef.current?.focus(); }}
                      aria-label="Otvoriť kalendár"
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400 transition hover:text-gray-600"
                    >
                      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <rect x="3" y="4" width="18" height="18" rx="2" />
                        <path d="M16 2v4M8 2v4M3 10h18" />
                      </svg>
                    </button>
                  </span>
                </label>
                <div
                  className="flex flex-col gap-1 text-xs text-[color:var(--ink)]"
                >
                  <label className="flex items-center gap-2 text-sm font-semibold">
                    📅 Čas a dátum nahratia letáku:
                    <input
                      type="datetime-local"
                      value={flyerNotifyAt}
                      onChange={(e) => setFlyerNotifyAt(e.target.value)}
                      className="rounded-xl border border-black/10 bg-[var(--surface)] px-2 py-1.5 text-sm text-[color:var(--ink)] shadow-sm outline-none"
                    />
                    {flyerNotifyAt && (
                      <button title="Zruší naplánovaný čas: leták sa zobrazí hneď po nahratí." type="button" onClick={() => setFlyerNotifyAt("")} className="rounded-full border border-black/15 px-3 py-1 text-sm font-semibold hover:border-black/40">zrušiť čas</button>
                    )}
                  </label>
                  <span className="text-sm font-medium text-[color:var(--ink)]">
                    {flyerNotifyAt
                      ? `Leták sa ľuďom v appke zobrazí ${new Date(flyerNotifyAt).toLocaleString("sk-SK", { day: "numeric", month: "numeric", hour: "2-digit", minute: "2-digit" })} a v tej chvíli príde aj upozornenie. Počítač môže byť vypnutý.`
                      : "Nevyplnené = leták sa zobrazí hneď po nahratí a hneď príde aj upozornenie."}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={handleFlyerPagesUpload}
                  disabled={
                    isFlyerUploading ||
                    !aiPdfFile ||
                    !aiCountry ||
                    !aiShop ||
                    !flyerDateFrom ||
                    !flyerDateTo
                  }
                  title="Rozreže PDF na strany a nahrá ho do appky na prezeranie"
                  className="rounded-full bg-emerald-600 px-4 py-2 text-sm font-semibold text-white shadow-sm transition hover:bg-emerald-500 disabled:opacity-50"
                >
                  {isFlyerUploading ? "Nahrávam leták…" : "📖 Nahrať leták na prezeranie"}
                </button>
                <button
                  type="button"
                  onClick={handleFlyerCleanup}
                  disabled={isFlyerUploading}
                  title="Zmaže staré a neplatné letáky zo všetkých obchodov"
                  className="rounded-full border border-[color:var(--line)] px-4 py-2 text-xs font-semibold text-[color:var(--ink)] transition hover:border-emerald-500 disabled:opacity-60"
                >
                  🧹 Upratať staré letáky
                </button>
                <button
                  type="button"
                  onClick={() => setShowLetakyModal(true)}
                  title="Prehľad nahratých letákov — dá sa v ňom aj mazať"
                  className="rounded-full border border-[color:var(--line)] px-4 py-2 text-xs font-semibold text-[color:var(--ink)] transition hover:border-emerald-500"
                >
                  📚 Letáky v appke
                </button>
                {flyerUploadMsg ? (
                  <span
                    className={`text-sm font-semibold ${flyerUploadMsg.ok ? "text-emerald-600" : "text-red-600"}`}
                  >
                    {flyerUploadMsg.text}
                  </span>
                ) : null}
              </div>


              {aiExtracted.length > 0 ? (
                <div className="mt-3 flex flex-wrap items-center gap-2 rounded-xl border border-black/10 bg-black/[0.02] px-3 py-2">
                  <span className="text-[10px] font-bold uppercase tracking-wide text-[color:var(--muted)]">{t("ai_bulk_dates") ?? "Hromadný dátum"}</span>
                  <label className="flex items-center gap-1 text-[10px] font-semibold uppercase text-[color:var(--muted)]">
                    {t("ai_label_from")}
                    <input type="date" className="rounded-md border border-black/15 bg-[var(--surface)] px-2 py-1 text-xs text-[color:var(--ink)]" value={skToIso(bulkDateFrom)} onChange={e => setBulkDateFrom(isoToSk(e.target.value))} />
                  </label>
                  <label className="flex items-center gap-1 text-[10px] font-semibold uppercase text-[color:var(--muted)]">
                    {t("ai_label_to")}
                    <input type="date" className="rounded-md border border-black/15 bg-[var(--surface)] px-2 py-1 text-xs text-[color:var(--ink)]" value={skToIso(bulkDateTo)} onChange={e => setBulkDateTo(isoToSk(e.target.value))} />
                  </label>
                  <button title="Nastaví tento dátum od–do všetkým produktom v letáku." type="button" onMouseDown={e => e.preventDefault()} onClick={() => applyBulkDates()} disabled={!bulkDateFrom && !bulkDateTo} className="rounded-md bg-black px-2.5 py-1 text-[11px] font-semibold text-white transition hover:bg-black/75 disabled:opacity-40">{t("ai_apply_whole") ?? "Použiť na celý leták"}</button>
                  <button
                    type="button"
                    onClick={() => setAiOnlyFlagged((v) => !v)}
                    title="Zobrazí len produkty s upozornením (cena, duplicita, zaradenie, dátum, prepočet akcie, kontrola AI). Ostatné sú skryté, nie zmazané — nahrajú sa všetky."
                    className={`ml-auto rounded-full px-5 py-2 text-sm font-bold transition ${aiOnlyFlagged ? "bg-violet-600 text-white" : "border border-violet-400 text-violet-700 hover:bg-violet-50"}`}
                  >
                    👁 {aiOnlyFlagged ? "Zobraziť všetko" : `Len na kontrolu (${aiExtracted.filter((it, i) => aiRowFlagged(it, i)).length})`}
                  </button>
                </div>
              ) : null}

              {aiExtracted.length > 0 ? (
                <div className="mt-3 grid max-h-[580px] gap-2 overflow-y-auto rounded-xl bg-black/[0.03] p-2">
                  {aiExtracted.map((item, idx) => {
                      if (aiOnlyFlagged && !aiRowFlagged(item, idx)) return null;
                      const showPageDivider = item.page != null && item.page !== aiExtracted[idx - 1]?.page;
                      // Zákazník opravil cenu/gramáž/jednotku → upozornenie na cenu už neplatí.
                      const upd = (field: keyof AiExtractItem, value: string) =>
                        setAiExtracted(prev => prev.map((it, i) => i === idx ? { ...it, [field]: value, ...(field === "price_sale" || field === "amount" || field === "unit" ? { priceCheck: undefined } : {}) } : it));
                      const inp = "rounded-md border border-black/10 bg-transparent px-1.5 py-0.5 text-xs text-[color:var(--ink)] focus:border-black/30 focus:outline-none";
                      const sel = "rounded-md border border-black/10 bg-transparent px-1 py-0.5 text-[10px] text-[color:var(--ink)] focus:border-black/30 focus:outline-none cursor-pointer";
                      const lbl = "text-[10px] font-semibold uppercase tracking-wide text-[color:var(--muted)] shrink-0";
                      // hierarchy pre tento item
                      const aiCat = item.categoryKey || "";
                      const aiSubcats = aiCat ? (hierarchy.find(c => c["Kategória"] === aiCat)?.["Podkategórie"] || []) : [];
                      const aiSubcat = item.subcategoryKey || "";
                      const aiPlacements = aiSubcat ? (aiSubcats.find(s => s["Podkategória"] === aiSubcat)?.["Zaradenia"] || []) : [];
                      return (
                    <React.Fragment key={idx}>
                    {showPageDivider && (
                      <div className="flex flex-wrap items-center gap-2 px-1 pt-3 pb-1">
                        <span className="text-[11px] font-bold uppercase tracking-widest text-[color:var(--ink)]">{t("ai_page")} {item.page}</span>
                        <label className="flex items-center gap-1 text-[10px] font-semibold uppercase text-[color:var(--muted)]">
                          {t("ai_label_from")}
                          <input type="date" className="rounded-md border border-black/15 bg-[var(--surface)] px-2 py-0.5 text-xs text-[color:var(--ink)]" value={skToIso(pageDates[item.page as number]?.from || "")} onChange={e => setPageDate(item.page as number, "from", isoToSk(e.target.value))} />
                        </label>
                        <label className="flex items-center gap-1 text-[10px] font-semibold uppercase text-[color:var(--muted)]">
                          {t("ai_label_to")}
                          <input type="date" className="rounded-md border border-black/15 bg-[var(--surface)] px-2 py-0.5 text-xs text-[color:var(--ink)]" value={skToIso(pageDates[item.page as number]?.to || "")} onChange={e => setPageDate(item.page as number, "to", isoToSk(e.target.value))} />
                        </label>
                        <button title="Nastaví tento dátum od–do len produktom na tejto strane." type="button" onMouseDown={e => e.preventDefault()} onClick={() => applyPageDates(item.page as number)} disabled={!(pageDates[item.page as number]?.from || pageDates[item.page as number]?.to)} className="shrink-0 rounded-md border border-black/20 px-2 py-0.5 text-[10px] font-semibold text-[color:var(--muted)] transition hover:border-black/40 hover:text-[color:var(--ink)] disabled:opacity-40">{t("ai_apply_page") ?? "Dátum na stranu"}</button>
                        <div className="h-px flex-1 bg-black/30" />
                      </div>
                    )}
                    <div
                      className={`rounded-xl border px-3 py-2 text-xs space-y-0 transition-all ${
                        aiPriceIssues.has(idx)
                          ? "border-red-600 border-2 bg-red-100 shadow-md ring-2 ring-red-400"
                          : aiDupRows.has(idx)
                          ? "border-red-500 bg-red-50 shadow-md ring-2 ring-red-300"
                          : item.checkIssue
                          ? "border-violet-500 border-2 bg-violet-50 shadow-md ring-2 ring-violet-300"
                          : aiUnplacedRows.has(idx)
                          ? "border-amber-500 border-dashed bg-amber-50 shadow-md ring-2 ring-amber-300"
                          : aiEditingIdx === idx
                          ? "border-sky-500 bg-[var(--surface)] shadow-md ring-2 ring-sky-200"
                          : "border-black/20 bg-[var(--surface)] shadow-sm"
                      }`}
                      onFocus={() => setAiEditingIdx(idx)}
                      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setAiEditingIdx(null); }}
                    >
                      {item.checkIssue && (
                        <div className="mb-1 flex flex-wrap items-center gap-2 rounded-md bg-violet-600 px-2 py-1 text-[11px] font-semibold text-white">
                          <span>🔎 {item.checkIssue}{item.checkSuggest ? ` → návrh: ${item.checkSuggestSub ? `${locLabelFor(item.checkSuggestSub).replace(/\s+/g, " ")} › ` : ""}${locLabelFor(item.checkSuggest)}` : ""}</span>
                          {item.checkSuggest && placementPath(item.checkSuggest, item.checkSuggestSub) ? (
                            <button title="Prijme zaradenie, ktoré navrhla kontrola zaradení." tabIndex={-1} onClick={() => { const path = placementPath(item.checkSuggest || "", item.checkSuggestSub); if (path) setAiExtracted(prev => prev.map((it, i) => i === idx ? { ...it, ...path, placementEdited: true, checkIssue: undefined, checkSuggest: undefined } : it)); }} className="rounded bg-white px-1.5 py-0.5 text-violet-700 hover:bg-violet-100">Použiť návrh</button>
                          ) : null}
                          <button title="Zaradenie je správne – upozornenie sa skryje." tabIndex={-1} onClick={() => setAiExtracted(prev => prev.map((it, i) => i === idx ? { ...it, checkIssue: undefined, checkSuggest: undefined } : it))} className="rounded bg-violet-500 px-1.5 py-0.5 hover:bg-violet-400">Je to OK</button>
                        </div>
                      )}
                      {/* Blokujúca chyba ceny — dôvod priamo pri produkte */}
                      {aiPriceIssues.has(idx) && (
                        <div className="mb-1 rounded-md bg-red-600 px-2 py-1 text-[11px] font-bold text-white">
                          ⛔ {item.page != null ? `Strana ${item.page} — ` : ""}
                          {aiPriceIssues.get(idx)} — oprav, inak sa leták nedá nahrať
                        </div>
                      )}
                      {/* R1: Názov + delete */}
                      <div className="flex items-center gap-2 pb-1">
                        <span className={lbl} style={{width: "3.5rem"}}>{t("ai_label_name")}</span>
                        <input className={`${inp} flex-1 font-semibold`} value={item.name || ""} placeholder={t("ai_label_name")} onChange={e => upd("name", e.target.value)} />
                        <button tabIndex={-1} onClick={() => { if (window.confirm(`Zmazať „${item.name || "produkt"}"?`)) setAiExtracted(prev => prev.filter((_, i) => i !== idx)); }}
                          className="shrink-0 rounded-md bg-red-50 px-1.5 py-0.5 text-[10px] font-bold text-red-600 hover:bg-red-100 transition" title="Zmazať">🗑</button>
                      </div>
                      {/* R2: Info + Gramáž na jednom riadku */}
                      <div className="flex items-center gap-3 border-t border-black/[0.05] py-1 flex-wrap">
                        <div className="flex min-w-0 items-center gap-1">
                          <span className={lbl}>{t("ai_label_info")}</span>
                          <input className={`${inp} w-[27rem] max-w-full`} value={item.note || ""} placeholder={t("ai_label_info")} onChange={e => upd("note", e.target.value)} />
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          <span className={lbl}>{t("ai_label_weight")}</span>
                          <input className={`${inp} w-24`} value={item.amount || ""} placeholder="0" onChange={e => upd("amount", e.target.value)} />
                          <select className={`${sel} w-14`} value={item.unit || ""} onChange={e => upd("unit", e.target.value)}>
                            <option value="">—</option>
                            {unitOptions.map(u => <option key={u} value={u}>{u}</option>)}
                          </select>
                        </div>
                      </div>
                      {/* R3: Ceny + Dátumy */}
                      <div className="flex items-center gap-3 border-t border-black/[0.05] py-1 flex-wrap">
                        <div className="flex items-center gap-1">
                          <span className={lbl}>{t("ai_label_sale")}</span>
                          <input className={`${inp} w-16 font-semibold`} value={item.price_sale || ""} placeholder="0,00" onChange={e => upd("price_sale", e.target.value)} />
                        </div>
                        <div className="flex items-center gap-1">
                          <span className={lbl}>{t("ai_label_unit")}</span>
                          <input tabIndex={-1} readOnly className={`${inp} w-16 bg-black/[0.03] text-[color:var(--muted)]`} value={calculateUnitPrice(item.price_sale || "", item.amount || "", item.unit || "")} placeholder="—" />
                        </div>
                        <div className="flex items-center gap-1">
                          <span className={lbl}>{t("ai_label_regular")}</span>
                          <input className={`${inp} w-16`} value={item.price_regular || ""} placeholder="0,00" onChange={e => upd("price_regular", e.target.value)} />
                        </div>
                        <div className="flex items-center gap-1">
                          <span className={lbl}>{t("ai_label_from")}</span>
                          <input className={`${inp} w-[5.5rem] ${aiInvalidDates.has(idx) ? "border-red-500 ring-1 ring-red-400 bg-red-50" : ""}`} value={item.date_from || ""} placeholder="DD.MM.YYYY" onChange={e => { upd("date_from", e.target.value); if (aiInvalidDates.has(idx)) setAiInvalidDates(prev => { const n = new Set(prev); n.delete(idx); return n; }); }} />
                        </div>
                        <div className="flex items-center gap-1">
                          <span className={lbl}>{t("ai_label_to")}</span>
                          <input className={`${inp} w-[5.5rem] ${aiInvalidDates.has(idx) ? "border-red-500 ring-1 ring-red-400 bg-red-50" : ""}`} value={item.date_to || ""} placeholder="DD.MM.YYYY" onChange={e => { upd("date_to", e.target.value); if (aiInvalidDates.has(idx)) setAiInvalidDates(prev => { const n = new Set(prev); n.delete(idx); return n; }); }} />
                        </div>
                      </div>
                      {/* R4: Zaradenie (Kategória / Podkategória / Zaradenie) */}
                      <div className="flex items-center gap-2 border-t border-black/[0.05] py-1 flex-wrap">
                        <select className={`${sel} ${!aiCat ? "border-red-400 ring-1 ring-red-300" : ""}`} value={aiCat} onChange={e => {
                          const nc = e.target.value;
                          const nsubs = hierarchy.find(c => c["Kategória"] === nc)?.["Podkategórie"] || [];
                          const ns = nsubs[0]?.["Podkategória"] || "";
                          const np = nsubs[0]?.["Zaradenia"]?.[0]?.["Zaradenie"] || "";
                          const updated = { ...item, categoryKey: nc, subcategoryKey: ns, placementKey: np, placementEdited: true, checkIssue: undefined, checkSuggest: undefined };
                          setAiExtracted(prev => prev.map((it, i) => i === idx ? updated : it));
                        }}>
                          <option value="">{t("ai_select_category")}</option>
                          {hierarchy.map(c => <option key={c["Kategória"]} value={c["Kategória"]}>{locLabelFor(c["Kategória"])}</option>)}
                        </select>
                        <select className={`${sel} ${!aiSubcat ? "border-red-400 ring-1 ring-red-300" : ""}`} value={aiSubcat} disabled={!aiCat} onChange={e => {
                          const ns = e.target.value;
                          const np = aiSubcats.find(s => s["Podkategória"] === ns)?.["Zaradenia"]?.[0]?.["Zaradenie"] || "";
                          const updated = { ...item, subcategoryKey: ns, placementKey: np, placementEdited: true, checkIssue: undefined, checkSuggest: undefined };
                          setAiExtracted(prev => prev.map((it, i) => i === idx ? updated : it));
                        }}>
                          <option value="">{t("ai_select_subcategory")}</option>
                          {aiSubcats.map(s => <option key={s["Podkategória"]} value={s["Podkategória"]}>{locLabelFor(s["Podkategória"])}</option>)}
                        </select>
                        <select className={`${sel} ${!item.placementKey ? "border-red-400 ring-1 ring-red-300" : ""}`} value={item.placementKey || ""} disabled={!aiSubcat} onChange={e => {
                          const np = e.target.value;
                          setAiExtracted(prev => prev.map((it, i) => i === idx ? { ...it, placementKey: np, placementEdited: true, checkIssue: undefined, checkSuggest: undefined } : it));
                        }}>
                          <option value="">{t("ai_select_placement")}</option>
                          {aiPlacements.map(p => <option key={p["Zaradenie"]} value={p["Zaradenie"]}>{locLabelFor(p["Zaradenie"])}</option>)}
                        </select>
                      </div>
                      {/* Kontrola ceny podľa databázy */}
                      {item.priceCheck ? (
                        <div className={`flex items-center gap-2 rounded-md px-2 py-1 text-sm ${item.priceCheck.startsWith("✓") ? "bg-sky-50 text-sky-800" : "bg-red-50 font-semibold text-red-700"}`}>
                          <span>{item.priceCheck.startsWith("✓") ? "" : "💰 "}{item.priceCheck}</span>
                          <button title="Cena je správna (len sa líši od starších akcií) – upozornenie sa skryje." tabIndex={-1} onClick={() => setAiExtracted(prev => prev.map((it, i) => i === idx ? { ...it, priceCheck: undefined } : it))} className="ml-auto shrink-0 rounded bg-white px-1.5 py-0.5 text-xs font-semibold hover:bg-black/5">Cena je OK</button>
                        </div>
                      ) : null}
                      {/* Možná duplicita (ten istý produkt na inej strane) */}
                      {item.dupOf ? (
                        <div className="flex items-center gap-2 rounded-md bg-orange-50 px-2 py-1 text-sm font-semibold text-orange-800">
                          <span>👯 {item.dupOf}</span>
                          <button title="Zmaže tento riadok (duplicita)." tabIndex={-1} onClick={() => setAiExtracted(prev => prev.filter((_, i) => i !== idx))} className="ml-auto shrink-0 rounded bg-white px-1.5 py-0.5 text-xs font-semibold hover:bg-black/5">Zmazať</button>
                          <button title="Nie je to duplicita – upozornenie sa skryje." tabIndex={-1} onClick={() => setAiExtracted(prev => prev.map((it, i) => i === idx ? { ...it, dupOf: undefined } : it))} className="shrink-0 rounded bg-white px-1.5 py-0.5 text-xs font-semibold hover:bg-black/5">Nie je</button>
                        </div>
                      ) : null}
                      {/* Pamäť zaradení: oprava alebo návrh z histórie */}
                      {(() => {
                        const hkId = item.historyPlacementKey || "";
                        const hk = hkId.split("@")[0];
                        const hkSub = hkId.split("@")[1];
                        const sameAsHistory = hk === item.placementKey && (!hkSub || hkSub === item.subcategoryKey);
                        const setPk = (pk: string) => {
                          const path = placementPath(pk);
                          if (path) setAiExtracted(prev => prev.map((it, i) => i === idx ? { ...it, ...path, placementEdited: true } : it));
                        };
                        const vars = { count: String(item.historyCount || 0), total: String(item.historyTotal || 0) };
                        if (item.aiPlacementKey && sameAsHistory) {
                          return (
                            <div className="flex items-center gap-2 rounded-md bg-sky-50 px-2 py-1 text-[11px] text-sky-800">
                              <span>{t("ai_history_fixed", { ...vars, ai: locLabelFor((item.aiPlacementKey || "").split("@")[0]) })}</span>
                              <button title="Vráti zaradenie, ktoré navrhla AI." tabIndex={-1} onClick={() => setPk(item.aiPlacementKey || "")} className="rounded bg-white px-1.5 py-0.5 font-semibold hover:bg-sky-100">{t("ai_history_undo")}</button>
                            </div>
                          );
                        }
                        if (hk && !sameAsHistory) {
                          return (
                            <div className="flex items-center gap-2 rounded-md bg-amber-50 px-2 py-1 text-[11px] text-amber-800">
                              <span>{t("ai_history_suggest", { ...vars, label: locLabelFor(hk) })}</span>
                              <button title="Použije zaradenie, ktoré mal tento produkt naposledy v databáze." tabIndex={-1} onClick={() => setPk(hkId)} className="rounded bg-white px-1.5 py-0.5 font-semibold hover:bg-amber-100">{t("ai_history_use")}</button>
                            </div>
                          );
                        }
                        return null;
                      })()}
                      {/* R5: Karta / kupón (AI predvyplní, človek skontroluje) + Ďalšia akcia + Duplikovať */}
                      <div className="flex items-center justify-end gap-2 border-t border-black/[0.05] pt-1">
                        <label
                          className={`flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-semibold ${item.requiresCard ? "bg-emerald-100 text-emerald-800" : "text-[color:var(--muted)]"}`}
                          title="Cena platí len s vernostnou kartou / aplikáciou obchodu — appka ukáže odznak a ponúkne kartu"
                        >
                          <input
                            type="checkbox"
                            checked={!!item.requiresCard}
                            onChange={e => setAiExtracted(prev => prev.map((it, i) => i === idx ? { ...it, requiresCard: e.target.checked } : it))}
                          />
                          💳 Karta
                        </label>
                        <label
                          className={`flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-semibold ${item.requiresCoupon ? "bg-amber-100 text-amber-800" : "text-[color:var(--muted)]"}`}
                          title="Cena platí len s kupónom"
                        >
                          <input
                            type="checkbox"
                            checked={!!item.requiresCoupon}
                            onChange={e => setAiExtracted(prev => prev.map((it, i) => i === idx ? { ...it, requiresCoupon: e.target.checked } : it))}
                          />
                          🎟️ Kupón
                        </label>
                        <span className="flex-1" />
                        <button
                          tabIndex={-1}
                          onMouseDown={e => e.preventDefault()}
                          onClick={() => {
                            // Kópia toho istého produktu ako ĎALŠIA akcia:
                            // zachová názov/gramáž/jednotku/zaradenie/info, ale
                            // vyčistí dátumy a ceny — doplníš druhú akciu (rôzna
                            // cena/dátum). Appka potom zobrazí najlacnejšiu platnú.
                            const copy = JSON.parse(JSON.stringify(item)) as AiExtractItem;
                            copy.date_from = "";
                            copy.date_to = "";
                            copy.price_sale = "";
                            copy.price_regular = "";
                            setAiExtracted(prev => [...prev.slice(0, idx + 1), copy, ...prev.slice(idx + 1)]);
                          }}
                          className="flex items-center gap-1 rounded-md bg-[color:var(--accent)]/15 px-2 py-0.5 text-[10px] font-bold text-[color:var(--accent)] transition hover:bg-[color:var(--accent)]/25"
                          title="Pridať ďalšiu akciu na ten istý produkt (iný dátum/cena)"
                        >
                          <span className="text-xs leading-none">＋</span> Ďalšia akcia
                        </button>
                        <button
                          tabIndex={-1}
                          onMouseDown={e => e.preventDefault()}
                          onClick={() => setAiExtracted(prev => [...prev.slice(0, idx + 1), JSON.parse(JSON.stringify(item)) as AiExtractItem, ...prev.slice(idx + 1)])}
                          className="flex items-center gap-1 rounded-md bg-black/[0.04] px-2 py-0.5 text-[10px] font-semibold text-[color:var(--muted)] transition hover:bg-black/[0.08] hover:text-[color:var(--ink)]"
                          title={t("ai_duplicate") ?? "Duplikovať"}
                        >
                          <span className="text-xs leading-none">⧉</span> {t("ai_duplicate") ?? "Duplikovať"}
                        </button>
                      </div>
                    </div>
                    {/* + button at end of each page group */}
                    {(idx === aiExtracted.length - 1 || aiExtracted[idx + 1]?.page !== item.page) && (
                      <button
                        onClick={() => {
                          const newItem: AiExtractItem = {
                            name: "",
                            page: item.page,
                            date_from: item.date_from || "",
                            date_to: item.date_to || "",
                          };
                          setAiExtracted(prev => [...prev.slice(0, idx + 1), newItem, ...prev.slice(idx + 1)]);
                        }}
                        className="mx-auto flex items-center gap-1 rounded-lg border border-dashed border-black/20 px-3 py-1 text-[11px] font-semibold text-[color:var(--muted)] transition hover:border-black/40 hover:text-[color:var(--ink)] hover:bg-black/[0.03]"
                        title={t("ai_add_product") ?? "Pridať produkt"}
                      >
                        <span className="text-sm leading-none">+</span> {t("ai_add_product") ?? "Pridať produkt"}
                      </button>
                    )}
                    </React.Fragment>
                      );
                    })}
                </div>
              ) : null}
              {aiExtracted.length > 0 ? (
                <div className="mt-3 flex flex-col items-end gap-1">
                  {aiPriceIssues.size > 0 ? (
                    <span className="rounded-lg bg-red-600 px-3 py-1.5 text-sm font-bold text-white">
                      ⛔ {aiPriceIssues.size} s chybnou cenou (červené) — nahrávanie zablokované
                      {(() => {
                        const pages = [...new Set(
                          [...aiPriceIssues.keys()]
                            .map((i) => aiExtracted[i]?.page)
                            .filter((p) => p != null),
                        )].sort((a, b) => (a as number) - (b as number));
                        return pages.length ? ` · strany: ${pages.join(", ")}` : "";
                      })()}
                    </span>
                  ) : null}
                  {aiUnplacedRows.size > 0 ? (
                    <span className="rounded-lg bg-amber-100 px-3 py-1.5 text-sm font-semibold text-amber-800">
                      ⚠ {aiUnplacedRows.size} bez zaradenia (oranžové) — nahrajú sa, ale v appke sa zobrazia až po doplnení zaradenia
                    </span>
                  ) : null}
                  <button title="Uloží produkty do databázy a nahrá ich do appky ako nový leták obchodu."
                    onClick={() => {
                      // Kontrola dátumov HNEĎ na prvý klik — pri chybe sa okno
                      // neotvorí, chybné produkty sa vyznačia červeno v zozname.
                      // Rovnaké položky sú vyznačené červeno v zozname (živo),
                      // ale upload sa NEblokuje — o duplicitách rozhodne zákazník.
                      if (!validateAiDatesForUpload()) return;
                      // Chybné ceny (chýbajúca jednotková cena / cena 0,01 €)
                      // nahrávanie ZASTAVIA — appka na jednotkovej cene stojí.
                      if (!validateAiPricesForUpload()) return;
                      setAiSaveShop(aiShop || aiDetectedShop || "");
                      setAiSaveCountry(aiCountry || bucketPath || aiDetectedCountry || "sk");
                      setAiSaveStatus(null);
                      setAiSaveModal(true);
                    }}
                    className="rounded-xl bg-black px-4 py-2 text-xs font-semibold text-white transition hover:bg-black/75"
                  >
                    🚀 {t("ai_upload_to_server")} ({aiUploadableCount})
                  </button>
                </div>
              ) : null}

              {aiSaveModal && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-sm">
                  <div className="w-full max-w-sm rounded-2xl bg-[var(--surface)] p-6 shadow-xl">
                    <h3 className="mb-4 text-base font-bold text-[color:var(--ink)]">{t("ai_upload_to_server")}</h3>
                    <div className="grid gap-3">
                      <label className="flex flex-col gap-1 text-xs font-semibold text-[color:var(--muted)] uppercase tracking-wide">
                        {t("ai_label_country")}
                        <select
                          className="rounded-xl border border-black/15 bg-black/[0.02] px-3 py-2 text-sm text-[color:var(--ink)] focus:outline-none focus:ring-1 focus:ring-black/20"
                          value={aiSaveCountry}
                          onChange={e => { setAiSaveCountry(e.target.value); setAiSaveShop(""); }}
                        >
                          <option value="sk">🇸🇰 {t("storage_sk")}</option>
                          <option value="cz">🇨🇿 {t("storage_cz")}</option>
                          <option value="pl">🇵🇱 {t("storage_pl")}</option>
                        </select>
                        {aiCountry && aiSaveCountry !== aiCountry ? (
                          <span className="mt-0.5 rounded-lg bg-red-100 px-2 py-1 text-[11px] font-bold normal-case text-red-700">
                            ⚠️ PDF sa analyzovalo pre „{aiCountry.toUpperCase()}", ale ukladáš do „{aiSaveCountry.toUpperCase()}" — naozaj?
                          </span>
                        ) : null}
                      </label>
                      <label className="flex flex-col gap-1 text-xs font-semibold text-[color:var(--muted)] uppercase tracking-wide">
                        {t("ai_label_shop")}
                        {aiDetectedShop ? (
                          <span className="mb-0.5 text-[11px] font-normal normal-case text-[color:var(--accent)]">
                            ✓ {t("ai_detected")}: {shopOptionsByFolder[aiSaveCountry]?.find(s => s.value === aiDetectedShop)?.label ?? aiDetectedShop}
                          </span>
                        ) : null}
                        <select
                          className="rounded-xl border border-black/15 bg-black/[0.02] px-3 py-2 text-sm text-[color:var(--ink)] focus:outline-none focus:ring-1 focus:ring-black/20"
                          value={aiSaveShop}
                          onChange={e => setAiSaveShop(e.target.value)}
                        >
                          <option value="">{t("ai_select_shop")}</option>
                          {(shopOptionsByFolder[aiSaveCountry] ?? []).map(s => (
                            <option key={s.value} value={s.value}>{s.label}</option>
                          ))}
                        </select>
                      </label>
                      {aiSaveStatus && (
                        <p className={`rounded-lg px-3 py-2 text-xs font-medium ${aiSaveStatus.ok ? "bg-green-50 text-green-700" : "bg-red-50 text-red-600"}`}>
                          {aiSaveStatus.msg}
                        </p>
                      )}
                    </div>
                    <div className="mt-5 flex justify-end gap-2">
                      <button title="Zavrie okno bez nahratia."
                        onClick={() => setAiSaveModal(false)}
                        className="rounded-xl px-4 py-2 text-xs font-semibold text-[color:var(--muted)] hover:bg-black/[0.05] transition"
                      >{t("ai_btn_cancel")}</button>
                      <button title="Uloží produkty do databázy a nahrá leták do appky."
                        disabled={!aiSaveShop || isAiSaving}
                        onClick={async () => {
                          if (!aiSaveShop) return;
                          setIsAiSaving(true);
                          setAiSaveStatus(null);
                          try {
                            // Nahráva sa PRESNE to, čo je v zozname — nič sa
                            // nemaže. Rovnaké položky sú len červeno vyznačené;
                            // ak tam nemajú byť, zmazal ich zákazník ručne.

                            // Canonicalize dates once so the DB and the flyer file always
                            // agree and never carry mixed formats (e.g. "24.6.2026").
                            const saveItems = aiExtracted.map((it) => ({
                              ...it,
                              date_from: normalizeSkDate(it.date_from),
                              date_to: normalizeSkDate(it.date_to),
                              price_sale: canonicalizePrice(it.price_sale),
                              price_regular: canonicalizePrice(it.price_regular),
                            }));

                            // 1) Uložiť/aktualizovať produkty v DB
                            const dbRes = await fetch("/api/ai/bulk-save", {
                              method: "POST",
                              headers: { "Content-Type": "application/json" },
                              body: JSON.stringify({ country: aiSaveCountry, shop: aiSaveShop, items: saveItems }),
                            });
                            const dbJson = await dbRes.json();
                            if (!dbJson.ok) {
                              setAiSaveStatus({ ok: false, msg: dbJson.error || t("ai_save_error") });
                              return;
                            }

                            // 2) Zostaviť letákový JSON z aiExtracted
                            // DÔLEŽITÉ: pre už známe produkty má bulk-save v DB
                            // ULOŽENÉ zaradenie (opravené používateľom v minulosti)
                            // a AI odhad ignoruje. Bez tohto kroku sa leták staval
                            // z AI odhadu → DB a leták sa rozišli (reálny prípad:
                            // "Mleczna Dolina Masło Ekstra" bolo v DB správne pod
                            // maslo_82, ale v letáku pod brav_ov_mas = bravčová masť,
                            // takže ho appka pod Maslom nezobrazila).
                            // Preto preberáme zaradenie, ktoré vrátil bulk-save.
                            const resolvedByKey = new Map<
                              string,
                              { category?: string; subcategory?: string; placement?: string }
                            >();
                            for (const m of (dbJson.merged ?? []) as Array<{
                              name_key?: string;
                              category?: string;
                              subcategory?: string;
                              placement?: string;
                            }>) {
                              if (m?.name_key) {
                                resolvedByKey.set(m.name_key, {
                                  category: m.category,
                                  subcategory: m.subcategory,
                                  placement: m.placement,
                                });
                              }
                            }
                            let placementFixes = 0;

                            const productMap = new Map<string, FlyerProduct[]>();
                            for (const item of saveItems) {
                              if (!item.name?.trim()) continue;
                              const resolved = resolvedByKey.get(normalizeNameKey(item.name));
                              // Preber zaradenie z DB len ak je kompletné a líši sa.
                              if (
                                resolved?.category &&
                                resolved?.subcategory &&
                                resolved?.placement &&
                                (resolved.category !== item.categoryKey ||
                                  resolved.subcategory !== item.subcategoryKey ||
                                  resolved.placement !== item.placementKey)
                              ) {
                                item.categoryKey = resolved.category;
                                item.subcategoryKey = resolved.subcategory;
                                item.placementKey = resolved.placement;
                                placementFixes += 1;
                              }
                              const cat = item.categoryKey || "";
                              const sub = item.subcategoryKey || "";
                              const plc = item.placementKey || "";
                              const key = `${cat}||${sub}||${plc}`;
                              const product: FlyerProduct = {
                                "Názov": item.name.trim(),
                                "Kategória": cat,
                                "Podkategória": sub,
                                "Zaradenie": plc,
                                "Množstvo": item.amount || "",
                                "Merná jednotka": item.unit || "",
                                "Bežná cena za bal.": item.price_regular || "",
                                "Bežná jednotková cena": "",
                                "Akciová cena": canonicalizePrice(item.price_sale || ""),
                                "Akciová jednotková cena": calculateUnitPrice(item.price_sale || "", item.amount || "", item.unit || ""),
                                "Doplnková Informácia": item.note || "",
                                "Dátum akcie od": item.date_from || "",
                                "Dátum akcie do": item.date_to || "",
                                "Obchody": [aiSaveShop],
                                "Vyžaduje kartu": !!item.requiresCard,
                                "Vyžaduje kupón": !!item.requiresCoupon,
                                ...(typeof item.page === "number" && item.page > 0 ? { "Strana letáka": item.page } : {}),
                              };
                              const existing = productMap.get(key) ?? [];
                              productMap.set(key, [...existing, product]);
                            }

                            const flyerJson = hierarchy.map((category) => ({
                              "Kategória": category["Kategória"],
                              "Podkategórie": category["Podkategórie"].map((subcategory) => ({
                                "Podkategória": subcategory["Podkategória"],
                                "Zaradenia": subcategory["Zaradenia"].map((placement) => {
                                  const key = `${category["Kategória"]}||${subcategory["Podkategória"]}||${placement["Zaradenie"]}`;
                                  return {
                                    "Zaradenie": placement["Zaradenie"],
                                    "Produkty": productMap.get(key) ?? [],
                                  };
                                }),
                              })),
                            }));

                            // NIČ nevynechať: produkty, ktorých kľúč nesedí so
                            // žiadnym uzlom hierarchie (prázdne/neplatné zaradenie)
                            // pripojíme ako ďalšie uzly na koniec letáka. Tým je
                            // počet v letáku = počet v zozname (appka ich zobrazí
                            // až po doplnení zaradenia, ale sú uložené a započítané).
                            const hierKeys = new Set<string>();
                            for (const c of hierarchy)
                              for (const s of c["Podkategórie"])
                                for (const z of s["Zaradenia"])
                                  hierKeys.add(`${c["Kategória"]}||${s["Podkategória"]}||${z["Zaradenie"]}`);
                            const droppedItems: FlyerProduct[] = [];
                            for (const [key, arr] of productMap) {
                              if (!hierKeys.has(key)) droppedItems.push(...arr);
                            }
                            if (droppedItems.length > 0) {
                              // Zoskup podľa vlastných kľúčov kat→podkat→zaradenie.
                              const extra = new Map<string, Map<string, Map<string, FlyerProduct[]>>>();
                              for (const p of droppedItems) {
                                const c = p["Kategória"] || "", s = p["Podkategória"] || "", z = p["Zaradenie"] || "";
                                if (!extra.has(c)) extra.set(c, new Map());
                                const sm = extra.get(c)!;
                                if (!sm.has(s)) sm.set(s, new Map());
                                const zm = sm.get(s)!;
                                if (!zm.has(z)) zm.set(z, []);
                                zm.get(z)!.push(p);
                              }
                              for (const [c, sm] of extra) {
                                flyerJson.push({
                                  "Kategória": c,
                                  "Podkategórie": [...sm].map(([s, zm]) => ({
                                    "Podkategória": s,
                                    "Zaradenia": [...zm].map(([z, prods]) => ({
                                      "Zaradenie": z,
                                      "Produkty": prods,
                                    })),
                                  })),
                                });
                              }
                            }
                            // Všetko pomenované je teraz v letáku → počet = zoznam.
                            const flyerCount = saveItems.filter((it) => it.name?.trim()).length;

                            // 3) Nahrať leták na server
                            const uploadRes = await fetch("/api/rotating-upload", {
                              method: "POST",
                              headers: { "Content-Type": "application/json" },
                              body: JSON.stringify({
                                country: aiSaveCountry,
                                shop: aiSaveShop,
                                payload: JSON.stringify(flyerJson, null, 2),
                              }),
                            });
                            const uploadJson = await uploadRes.json();
                            if (!uploadJson.ok) {
                              // DB už je uložená, ale leták sa NEnahral — bez opravy
                              // by appka tieto produkty nikdy nezobrazila!
                              setAiSaveStatus({
                                ok: false,
                                msg: `⚠️ POZOR: produkty sú uložené v DB, ale LETÁK SA NENAHRAL (appka ich neuvidí)! Dôvod: ${uploadJson.error || t("ai_save_error")} — oprav a klikni Nahrať znova.`,
                              });
                              return;
                            }

                            // Hláška ukazuje POČET V LETÁKU (to je to, čo appka
                            // reálne zobrazí a čo bolo na tlačidle). Ak niečo
                            // vypadlo kvôli chýbajúcemu zaradeniu, vypíšeme to —
                            // nič sa nestráca potichu.
                            // Počet v hláške = flyerCount = presne to, čo bolo na
                            // tlačidle (aiUploadableCount). Nezaradené sú už vopred
                            // vylúčené z počtu a v zozname oranžové — tu už len
                            // jemná poznámka, nie chyba (leták sa nahral).
                            const dropNote = droppedItems.length > 0
                              ? ` (z toho ${droppedItems.length} bez zaradenia — v appke sa zobrazia až po doplnení)`
                              : "";
                            const fixNote = placementFixes > 0
                              ? ` · ${placementFixes} zaradení opravených podľa databázy`
                              : "";
                            setAiSaveStatus({
                              ok: true,
                              msg: `✓ ${t("ai_upload_ok", { count: String(flyerCount), path: uploadJson.path || "" })}${dropNote}${fixNote}`,
                            });
                            // Záznam opráv (na pozadí, nikdy nezablokuje nahratie).
                            try {
                              const savedIds = new Set<string>();
                              const changes: { name: string; field: string; ai: string; final: string }[] = [];
                              let added = 0;
                              let edited = 0;
                              const np = (v?: string) => canonicalizePrice(v || "");
                              const na = (v?: string) => (v || "").replace(/\s+/g, "").replace(".", ",").toLowerCase();
                              for (const it of aiExtracted) {
                                if (!it.name?.trim()) continue;
                                if (!it.aiId || !it.aiOrig || savedIds.has(it.aiId)) { added++; continue; }
                                savedIds.add(it.aiId);
                                const o = it.aiOrig;
                                const diff: [string, string, string][] = [];
                                if (o.name.trim() !== it.name.trim()) diff.push(["name", o.name, it.name]);
                                if (np(o.price_sale) !== np(it.price_sale)) diff.push(["price_sale", o.price_sale, it.price_sale || ""]);
                                if (na(o.amount) !== na(it.amount) || (o.unit || "") !== (it.unit || "")) diff.push(["amount", `${o.amount} ${o.unit}`, `${it.amount} ${it.unit}`]);
                                if ((o.placementKey || "") !== (it.placementKey || "") || (o.subcategoryKey || "") !== (it.subcategoryKey || "")) diff.push(["placement", `${o.subcategoryKey}/${o.placementKey}`, `${it.subcategoryKey || ""}/${it.placementKey || ""}`]);
                                if (diff.length) edited++;
                                for (const [field, ai, fin] of diff) changes.push({ name: it.name, field, ai, final: fin });
                              }
                              // Zmazané a pridané produkty (učenie: čo obchod nechce / čo AI
                              // prehliadla). Dôvod zmazania, ktorý vieme rozpoznať:
                              // „dup" = rovnaký produkt ostal uložený, „nozar" = bez zaradenia.
                              const tkz = (n: string) => new Set(normalizeKey(n || "").split(/[^a-z0-9]+/).filter((w) => w.length > 2));
                              const savedList = aiExtracted.filter((x) => x.name?.trim());
                              const deletedEntries = [...aiRunIdsRef.current.entries()].filter(([id]) => !savedIds.has(id));
                              for (const [, o] of deletedEntries.slice(0, 300)) {
                                const to = tkz(o.name);
                                const isDup = savedList.some((x) => {
                                  if (np(x.price_sale) !== np(o.price_sale)) return false;
                                  const tx = tkz(x.name);
                                  const inter = [...to].filter((w) => tx.has(w)).length;
                                  return inter / Math.max(1, Math.min(to.size, tx.size)) >= 0.6;
                                });
                                const noPlacement = !o.placementKey;
                                changes.push({ name: o.name, field: "_deleted", ai: `${o.price_sale}|${o.amount} ${o.unit}|s${o.page ?? ""}|${o.subcategoryKey}/${o.placementKey}`, final: isDup ? "dup" : noPlacement ? "nozar" : "" });
                              }
                              for (const it of aiExtracted) {
                                if (!it.name?.trim() || (it.aiId && it.aiOrig)) continue;
                                changes.push({ name: it.name, field: "_added", ai: "", final: `${it.price_sale || ""}|${it.amount || ""} ${it.unit || ""}|s${it.page ?? ""}` });
                              }
                              const deleted = deletedEntries.length;
                              void fetch("/api/ai/log-run", {
                                method: "POST",
                                headers: { "Content-Type": "application/json" },
                                body: JSON.stringify({
                                  country: aiSaveCountry,
                                  shop: aiSaveShop,
                                  date_from: normalizeSkDate(aiExtracted.find((x) => x.date_from)?.date_from || ""),
                                  n_ai: aiRunIdsRef.current.size,
                                  n_saved: aiExtracted.filter((x) => x.name?.trim()).length,
                                  n_added: added,
                                  n_deleted: deleted,
                                  n_edited: edited,
                                  changes: changes.slice(0, 900),
                                }),
                              }).catch(() => {});
                            } catch {
                              // záznam opráv je len doplnok
                            }
                            // Auto-close modal after success
                            setTimeout(() => { setAiSaveModal(false); setAiSaveStatus(null); }, 2500);

                            // 4) Refresh loadedFlyer
                            setShop(aiSaveShop);
                            setBucketPath(aiSaveCountry);
                            lastLoadKeyRef.current = "";
                          } catch {
                            setAiSaveStatus({ ok: false, msg: t("ai_net_error") });
                          } finally {
                            setIsAiSaving(false);
                          }
                        }}
                        className="rounded-xl bg-black px-4 py-2 text-xs font-semibold text-white transition hover:bg-black/75 disabled:opacity-40"
                      >
                        {isAiSaving ? t("ai_saving") : `🚀 ${t("ai_btn_upload")} ${aiUploadableCount}`}
                      </button>
                    </div>
                  </div>
                </div>
              )}



              {aiDebugText ? (
                <details className="mt-3 rounded-xl border border-black/10 bg-[var(--surface)] px-3 py-2 text-xs text-[color:var(--muted)]">
                  <summary className="cursor-pointer font-semibold text-[color:var(--ink)]">
                    Textova vrstva PDF (debug)
                  </summary>
                  <pre className="mt-2 max-h-[220px] overflow-y-auto whitespace-pre-wrap text-[11px] leading-4">
                    {aiDebugText}
                  </pre>
                </details>
              ) : null}
            </div>

            <div className="mt-5 grid gap-3">
              <div className="grid gap-3 md:grid-cols-[0.25fr_0.75fr]">
                <label className="grid gap-2 text-xl font-semibold text-[color:var(--ink)]">
                  {t("label_storage_folder")}
                  <select
                    className="rounded-xl border border-black/10 bg-[var(--surface)] px-5 py-4 text-xl text-[color:var(--ink)] outline-none focus-visible:ring-2 focus-visible:ring-orange-300 focus-visible:ring-opacity-30 focus-visible:ring-offset-1"
                    value={bucketPath}
                    onChange={(event) => setBucketPath(event.target.value)}
                  >
                    <option value="sk">{t("storage_sk")}</option>
                    <option value="cz">{t("storage_cz")}</option>
                    <option value="pl">{t("storage_pl")}</option>
                  </select>
                </label>

                <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
                  <label className="grid gap-2 text-xl font-semibold text-[color:var(--ink)] md:flex-1">
                    {t("label_shop")}
                    <select
                      className="rounded-xl border border-black/10 bg-[var(--surface)] px-5 py-4 text-lg md:text-xl text-[color:var(--ink)] outline-none transition focus:border-black/30 focus-visible:ring-2 focus-visible:ring-orange-300 focus-visible:ring-opacity-30 focus-visible:ring-offset-1"
                      value={shop}
                      onChange={(event) => {
                        const nextShop = event.target.value;
                        setShop(nextShop);
                      }}
                    >
                      {shopOptions.map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              </div>

              <label className="grid gap-2 text-xl font-semibold text-[color:var(--ink)]">
                {t("label_product_name")}
                <div className="flex items-center gap-2">
                  <div className="relative flex-1 max-w-[600px]">
                    <input
                      ref={nameInputRef}
                      className="w-full rounded-xl border border-black/10 bg-[var(--surface)] px-5 py-4 pr-10 text-xl text-[color:var(--ink)] outline-none transition focus:border-black/30 focus-visible:ring-2 focus-visible:ring-orange-300 focus-visible:ring-opacity-30 focus-visible:ring-offset-1"
                      value={form.name}
                      onChange={(event) => {
                        const newName = event.target.value;
                        setForm((prev) => ({ ...prev, name: newName }));
                        
                        // Filtrujem podľa obsahovania textu v názve (case-insensitive)
                        if (newName.trim() && loadedFlyer) {
                         const filtered = loadedProductsList.filter((p) =>
                          matchesSearch(p.name, newName)
                          );

                          setFilteredSuggestions(filtered);
                          setShowSuggestions(filtered.length > 0);
                          setActiveSuggestionIndex(filtered.length > 0 ? 0 : -1);
                        } else {
                          setShowSuggestions(false);
                          setFilteredSuggestions([]);
                          setActiveSuggestionIndex(-1);
                          // Resetuj previewProduct len ak je input prázdny
                          if (!newName.trim()) {
                            setPreviewProduct(null);
                          }
                        }
                      }}
                      onFocus={() => {
                        if (form.name.trim() && filteredSuggestions.length > 0) {
                          setShowSuggestions(true);
                          setActiveSuggestionIndex((prev) => (prev < 0 ? 0 : prev));
                        }
                      }}
                      onKeyDown={(e) => {
                        const hasList = showSuggestions && filteredSuggestions.length > 0;

                        if (!hasList && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
                          if (filteredSuggestions.length > 0) {
                            e.preventDefault();
                            setShowSuggestions(true);
                            setActiveSuggestionIndex((prev) => (prev < 0 ? 0 : prev));
                          }
                          return;
                        }

                        if (!hasList) return;

                        if (e.key === "ArrowDown") {
                          e.preventDefault();
                          setActiveSuggestionIndex((prev) =>
                            Math.min(prev + 1, filteredSuggestions.length - 1)
                          );
                        } else if (e.key === "ArrowUp") {
                          e.preventDefault();
                          setActiveSuggestionIndex((prev) => Math.max(prev - 1, 0));
                        } else if (e.key === "Enter") {
                          e.preventDefault();
                          const p = filteredSuggestions[activeSuggestionIndex];
                          if (p) {
                            selectLoadedSuggestion(p);
                          }
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          setShowSuggestions(false);
                          setFilteredSuggestions([]);
                          setActiveSuggestionIndex(-1);
                        }
                      }}
                      placeholder={t("placeholder_product_name")}
                    />
                    
                    {/* Chevron button pre zobrazenie všetkých možnností */}
                      {loadedFlyer && loadedProductsList.length > 0 && (
                      <button title="Zobrazí alebo skryje zoznam produktov z databázy."
                        type="button"
                        tabIndex={-1}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => {
                          if (showSuggestions) {
                            setShowSuggestions(false);
                            setFilteredSuggestions([]);
                            setActiveSuggestionIndex(-1);
                          } else {
                            setFilteredSuggestions(loadedProductsList);
                            setShowSuggestions(true);
                            setActiveSuggestionIndex(0);
                            focusNameInput();
                          }
                        }}
                        className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 transition"
                      >
                        <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2">
                          <path d="M6 8l4 4 4-4" />
                        </svg>
                      </button>
                    )}
                    
                    {/* Custom dropdown menu */}
                      {showSuggestions && filteredSuggestions.length > 0 && (
                      <div ref={suggestionsBoxRef} className="absolute top-full left-0 right-0 mt-1 max-h-[300px] overflow-y-auto rounded-xl border border-black/10 bg-[var(--surface)] shadow-lg z-10">
                        {filteredSuggestions.map((p, idx) => (
                          <div
                            key={p.id ?? idx}
                            ref={(el) => {
                              suggestionItemRefs.current[idx] = el;
                            }}
                            onMouseEnter={() => setActiveSuggestionIndex(idx)}
                            onMouseDown={(e) => {
                              // Use mouse down so the click isn't lost due to input blur
                              e.preventDefault();
                              selectLoadedSuggestion(p);
                            }}
                            className={`w-full px-4 py-3 text-left text-sm text-[color:var(--ink)] transition border-b border-black/5 last:border-b-0 h-auto flex items-center justify-between gap-3 cursor-pointer ${
                              idx === activeSuggestionIndex
                                ? "bg-[color:var(--dropdown-highlight-bg)]"
                                : "hover:bg-[color:var(--dropdown-highlight-bg)]"
                            }`}
                          >
                            <span className="flex-1 text-left">{p.name}</span>
                            {(() => {
                              const range = formatDateRange(
                                p.product["Dátum akcie od"],
                                p.product["Dátum akcie do"],
                              );
                              return range ? (
                                <span className="shrink-0 whitespace-nowrap text-xs text-[color:var(--muted)]">
                                  {range}
                                </span>
                              ) : null;
                            })()}
                          </div>
                        ))}
                    </div>
                  )}
                </div>
                {/* Buttons vedľa inputu - viditeľné iba keď je vybraný produkt z DB */}
                {selectedLoadedEntry && (
                  <div className="flex items-center gap-2">
                    <button title="Natrvalo zmaže tento produkt z databázy (z letáku v appke ho nezmaže)."
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() =>
                        deleteProductFromDb(
                          selectedLoadedEntry.ref,
                          selectedLoadedEntry.name
                        )
                      }
                      tabIndex={-1}
                      className="rounded-md border border-[color:var(--btn-danger-outline-border)] px-5 py-3 text-base font-semibold text-[color:var(--btn-danger-outline-text)] transition hover:border-[color:var(--btn-danger-outline-border-hover)] hover:scale-[1.02] active:scale-[0.99]"
                    >
                      Zmazat z DB
                    </button>
                  </div>
                )}
              </div>
            </label>

            {/* Hľadanie priamo v letákoch. Pole hore hľadá v databáze, tu sa
                hľadá v tom, čo appka reálne stiahne — vrátane záznamov, ktoré
                v databáze nie sú a cez ňu sa k nim nedá dostať. */}
            <div ref={flyerBlockRef} className="relative mt-6 rounded-2xl border border-black/10 bg-[var(--surface)] px-4 py-3">
              <div className="flex flex-wrap items-center justify-end gap-3">
                <div className="flex items-center gap-3">
                  <label title="Ukáže len produkty, ktoré sú v letáku v appke, ale v databáze ich nenájdeš (napr. staršia akcia alebo iná veľkosť) – opraviť sa dajú len tu." className="flex items-center gap-2 text-xs text-[color:var(--muted)]">
                    <input
                      type="checkbox"
                      checked={flyerSearchOnlyOrphans}
                      onChange={(e) => setFlyerSearchOnlyOrphans(e.target.checked)}
                    />
                    len čo sa v databáze nedá nájsť
                  </label>
                  <button title="Načíta všetky produkty z letákov tohto obchodu, ktoré appka práve zobrazuje – dajú sa tu nájsť, opraviť aj zmazať."
                    type="button"
                    onClick={() => void loadFlyerSearch(true)}
                    disabled={!bucketPath || !shop || flyerSearchLoading}
                    className="rounded-lg border border-black/10 px-3 py-1.5 text-xs font-semibold text-[color:var(--ink)] transition hover:border-black/30 disabled:opacity-40"
                  >
                    {flyerSearchLoading ? "Načítavam…" : "Načítať letáky"}
                  </button>
                </div>
              </div>

              <input
                className="mt-3 w-full rounded-xl border border-black/10 bg-[var(--surface)] px-4 py-3 text-base text-[color:var(--ink)] outline-none transition focus:border-black/30"
                placeholder="Názov produktu v letáku…"
                value={flyerSearchTerm}
                onFocus={() => { setFlyerSearchOpen(true); void loadFlyerSearch(); }}
                onChange={(e) => {
                  setFlyerSearchTerm(e.target.value);
                  setFlyerSearchOpen(true);
                  void loadFlyerSearch();
                }}
              />

              {/* Plávajúci overlay s výsledkami — neposúva formulár pod ním. */}
              {flyerSearchOpen && (
              <div className="absolute left-0 right-0 top-full z-30 mt-2 rounded-2xl border border-black/10 bg-[var(--surface)] px-4 py-3 shadow-xl">
              {flyerSearchError && (
                <div className="mt-1 text-xs font-semibold text-[color:var(--btn-danger-outline-text)]">
                  {flyerSearchError}
                </div>
              )}

              {flyerSearchKey === flyerSearchCurrentKey && (
                <div className="mt-1 flex items-center justify-between gap-2 text-xs text-[color:var(--muted)]">
                  <span>
                    {flyerSearchItems.length} produktov v letákoch ·{" "}
                    {flyerSearchItems.filter((h) => !h.inDb).length} sa nedá nájsť v databáze
                  </span>
                  <button title="Zavrie zoznam produktov z letákov."
                    type="button"
                    onClick={() => setFlyerSearchOpen(false)}
                    className="rounded-md border border-black/10 px-2 py-1 text-[11px] font-semibold text-[color:var(--ink)] transition hover:border-black/30"
                  >
                    Zavrieť
                  </button>
                </div>
              )}

              {filteredFlyerHits.length > 0 && (
                <div className="mt-3 max-h-[320px] overflow-y-auto rounded-xl border border-black/10">
                  {filteredFlyerHits.slice(0, 200).map((hit) => {
                    const key = flyerHitKey(hit);
                    const range = formatDateRange(hit.dateFrom, hit.dateTo);
                    const editing = flyerEditKey === key && flyerEditDraft !== null;
                    const draft = flyerEditDraft;
                    const setDraft = (patch: Partial<FlyerSearchHit>) =>
                      setFlyerEditDraft((prev) => (prev ? { ...prev, ...patch } : prev));

                    if (editing && draft) {
                      return (
                        <div key={key} className="border-b border-black/5 px-4 py-3 last:border-b-0">
                          <div className="grid gap-2 sm:grid-cols-2">
                            <label className="sm:col-span-2 text-xs text-[color:var(--muted)]">
                              Názov
                              <input
                                className="mt-1 w-full rounded-lg border border-black/10 bg-[var(--surface)] px-3 py-2 text-sm text-[color:var(--ink)] outline-none focus:border-black/30"
                                value={draft.name}
                                onChange={(e) => setDraft({ name: e.target.value })}
                              />
                            </label>
                            {/* Zaradenie (kategória → podkategória → zaradenie).
                                Zmena presunie produkt v letáku. */}
                            <div className="sm:col-span-2 grid gap-2 sm:grid-cols-3">
                              <label className="text-xs text-[color:var(--muted)]">
                                Kategória
                                <select
                                  className="mt-1 w-full rounded-lg border border-black/10 bg-[var(--surface)] px-3 py-2 text-sm text-[color:var(--ink)] outline-none focus:border-black/30"
                                  value={draft.category}
                                  onChange={(e) =>
                                    setDraft({ category: e.target.value, subcategory: "", placement: "" })
                                  }
                                >
                                  <option value="">— vyber —</option>
                                  {hierarchy.map((c) => (
                                    <option key={c["Kategória"]} value={c["Kategória"]}>
                                      {locLabelFor(c["Kategória"])}
                                    </option>
                                  ))}
                                </select>
                              </label>
                              <label className="text-xs text-[color:var(--muted)]">
                                Podkategória
                                <select
                                  className="mt-1 w-full rounded-lg border border-black/10 bg-[var(--surface)] px-3 py-2 text-sm text-[color:var(--ink)] outline-none focus:border-black/30 disabled:opacity-50"
                                  value={draft.subcategory}
                                  disabled={!draft.category}
                                  onChange={(e) =>
                                    setDraft({ subcategory: e.target.value, placement: "" })
                                  }
                                >
                                  <option value="">— vyber —</option>
                                  {(hierarchy.find((c) => c["Kategória"] === draft.category)?.["Podkategórie"] ?? []).map((s) => (
                                    <option key={s["Podkategória"]} value={s["Podkategória"]}>
                                      {locLabelFor(s["Podkategória"])}
                                    </option>
                                  ))}
                                </select>
                              </label>
                              <label className="text-xs text-[color:var(--muted)]">
                                Zaradenie
                                <select
                                  className="mt-1 w-full rounded-lg border border-black/10 bg-[var(--surface)] px-3 py-2 text-sm text-[color:var(--ink)] outline-none focus:border-black/30 disabled:opacity-50"
                                  value={draft.placement}
                                  disabled={!draft.subcategory}
                                  onChange={(e) => setDraft({ placement: e.target.value })}
                                >
                                  <option value="">— vyber —</option>
                                  {(
                                    (hierarchy.find((c) => c["Kategória"] === draft.category)?.["Podkategórie"] ?? [])
                                      .find((s) => s["Podkategória"] === draft.subcategory)?.["Zaradenia"] ?? []
                                  ).map((z) => (
                                    <option key={z["Zaradenie"]} value={z["Zaradenie"]}>
                                      {locLabelFor(z["Zaradenie"])}
                                    </option>
                                  ))}
                                </select>
                              </label>
                            </div>
                            <label className="text-xs text-[color:var(--muted)]">
                              Množstvo
                              <input
                                className="mt-1 w-full rounded-lg border border-black/10 bg-[var(--surface)] px-3 py-2 text-sm text-[color:var(--ink)] outline-none focus:border-black/30"
                                value={draft.amount}
                                onChange={(e) => setDraft({ amount: e.target.value })}
                              />
                            </label>
                            <label className="text-xs text-[color:var(--muted)]">
                              Merná jednotka
                              <input
                                className="mt-1 w-full rounded-lg border border-black/10 bg-[var(--surface)] px-3 py-2 text-sm text-[color:var(--ink)] outline-none focus:border-black/30"
                                value={draft.unit}
                                onChange={(e) => setDraft({ unit: e.target.value })}
                              />
                            </label>
                            <label className="text-xs text-[color:var(--muted)]">
                              Bežná cena
                              <input
                                className="mt-1 w-full rounded-lg border border-black/10 bg-[var(--surface)] px-3 py-2 text-sm text-[color:var(--ink)] outline-none focus:border-black/30"
                                value={draft.priceRegular}
                                onChange={(e) => setDraft({ priceRegular: e.target.value })}
                              />
                            </label>
                            <label className="text-xs text-[color:var(--muted)]">
                              Akciová cena
                              <input
                                className="mt-1 w-full rounded-lg border border-black/10 bg-[var(--surface)] px-3 py-2 text-sm text-[color:var(--ink)] outline-none focus:border-black/30"
                                value={draft.priceSale}
                                onChange={(e) => setDraft({ priceSale: e.target.value })}
                              />
                            </label>
                            <label className="sm:col-span-2 text-xs text-[color:var(--muted)]">
                              Doplnková informácia
                              <input
                                className="mt-1 w-full rounded-lg border border-black/10 bg-[var(--surface)] px-3 py-2 text-sm text-[color:var(--ink)] outline-none focus:border-black/30"
                                value={draft.info}
                                onChange={(e) => setDraft({ info: e.target.value })}
                              />
                            </label>
                            <label className="sm:col-span-2 flex items-center gap-2 text-sm text-[color:var(--ink)]">
                              <input
                                type="checkbox"
                                checked={draft.requiresCard}
                                onChange={(e) => setDraft({ requiresCard: e.target.checked })}
                              />
                              💳 Len s vernostnou kartou / aplikáciou obchodu
                              <span className="text-xs text-[color:var(--muted)]">
                                (appka ukáže odznak a ponúkne kartu)
                              </span>
                            </label>
                            <label className="sm:col-span-2 flex items-center gap-2 text-sm text-[color:var(--ink)]">
                              <input
                                type="checkbox"
                                checked={draft.requiresCoupon}
                                onChange={(e) => setDraft({ requiresCoupon: e.target.checked })}
                              />
                              🎟️ Len s kupónom
                            </label>
                            <label className="text-xs text-[color:var(--muted)]">
                              Akcia od (DD.MM.RRRR)
                              <input
                                className="mt-1 w-full rounded-lg border border-black/10 bg-[var(--surface)] px-3 py-2 text-sm text-[color:var(--ink)] outline-none focus:border-black/30"
                                value={draft.dateFrom}
                                onChange={(e) => setDraft({ dateFrom: e.target.value })}
                              />
                            </label>
                            <label className="text-xs text-[color:var(--muted)]">
                              Akcia do (DD.MM.RRRR)
                              <input
                                className="mt-1 w-full rounded-lg border border-black/10 bg-[var(--surface)] px-3 py-2 text-sm text-[color:var(--ink)] outline-none focus:border-black/30"
                                value={draft.dateTo}
                                onChange={(e) => setDraft({ dateTo: e.target.value })}
                              />
                            </label>
                          </div>
                          <div className="mt-2 flex items-center gap-2">
                            <button title="Uloží opravu do letáku v appke a ak je v databáze tá istá akcia, opraví ju aj tam."
                              type="button"
                              onClick={() => void saveFlyerEdit(hit)}
                              disabled={flyerSavingKey === key}
                              className="rounded-md bg-black px-4 py-2 text-xs font-semibold text-white transition hover:bg-black/75 disabled:opacity-40"
                            >
                              {flyerSavingKey === key ? "Ukladám…" : "Uložiť do letáka"}
                            </button>
                            <button title="Zruší úpravu bez uloženia."
                              type="button"
                              onClick={cancelFlyerEdit}
                              className="rounded-md border border-black/10 px-4 py-2 text-xs font-semibold text-[color:var(--ink)] transition hover:border-black/30"
                            >
                              Zrušiť
                            </button>
                            <span className="text-xs text-[color:var(--muted)]">
                              Jednotková cena sa dopočíta sama · {hit.slot}
                            </span>
                          </div>
                        </div>
                      );
                    }

                    return (
                      <div
                        key={key}
                        className="flex items-center justify-between gap-3 border-b border-black/5 px-4 py-3 text-sm last:border-b-0"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-semibold text-[color:var(--ink)]">{hit.name}</span>
                            {!hit.inDb && (
                              <span
                                title="Presne tento záznam (názov + množstvo + cena + dátum) v databáze nie je, takže sa cez hľadanie hore nedá nájsť ani opraviť."
                                className="rounded-full bg-orange-100 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-orange-700"
                              >
                                len v letáku
                              </span>
                            )}
                            {hit.requiresCard && (
                              <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-emerald-700">
                                💳 len s kartou
                              </span>
                            )}
                            {hit.requiresCoupon && (
                              <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-800">
                                🎟️ s kupónom
                              </span>
                            )}
                          </div>
                          <div className="mt-0.5 truncate text-xs text-[color:var(--muted)]">
                            {[
                              hit.amount ? `${hit.amount} ${hit.unit}`.trim() : "",
                              hit.priceSale ? `${hit.priceSale} €` : "",
                              hit.priceSaleUnit ? `${hit.priceSaleUnit} €/j.` : "",
                              hit.info,
                              range,
                              hit.slot,
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          <button title="Otvorí úpravu tohto produktu v letáku (názov, cena, gramáž, dátumy, zaradenie)."
                            type="button"
                            onClick={() => startFlyerEdit(hit)}
                            className="rounded-md border border-black/10 px-3 py-1.5 text-xs font-semibold text-[color:var(--ink)] transition hover:border-black/30"
                          >
                            Upraviť
                          </button>
                          <button title="Zmaže produkt z letáku v appke. V databáze ostane (slúži na učenie a históriu)."
                            type="button"
                            onClick={() => void deleteFlyerHit(hit)}
                            disabled={flyerDeletingKey === key}
                            className="rounded-md border border-[color:var(--btn-danger-outline-border)] px-3 py-1.5 text-xs font-semibold text-[color:var(--btn-danger-outline-text)] transition hover:border-[color:var(--btn-danger-outline-border-hover)] disabled:opacity-40"
                          >
                            {flyerDeletingKey === key ? "Mažem…" : "Zmazať"}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {flyerSearchKey === flyerSearchCurrentKey &&
                !flyerSearchLoading &&
                filteredFlyerHits.length === 0 && (
                  <div className="mt-3 text-xs text-[color:var(--muted)]">
                    Nič nesedí.
                  </div>
                )}
              </div>
              )}
            </div>

              {/* Preview BOX pre vybraný produkt */}
              {previewProduct && (
                <div className="rounded-xl border-2 border-[color:var(--accent)]/30 bg-[color:var(--accent)]/10 p-4">
                  <div className="mb-3 max-h-[250px] space-y-2 overflow-y-auto text-sm">
                    <div className="font-semibold text-[color:var(--ink)]">
                      {previewProduct.name}
                    </div>
                    <div className="grid grid-cols-2 gap-2 text-xs text-[color:var(--muted)]">
                      <div>
                        <span className="font-medium">{t("label_category")}:</span>
                        <div className="text-[color:var(--ink)]">
                          {locLabelFor(previewProduct.categoryKey)}
                        </div>
                      </div>
                      <div>
                        <span className="font-medium">{t("label_subcategory")}:</span>
                        <div className="text-[color:var(--ink)]">
                          {locLabelFor(previewProduct.subcategoryKey)}
                        </div>
                      </div>
                      <div className="col-span-2">
                        <span className="font-medium">{t("label_placement")}:</span>
                        <div className="text-[color:var(--ink)]">
                          {locLabelFor(previewProduct.placementKey)}
                        </div>
                      </div>
                    </div>

                    <div className="border-t border-[color:var(--accent)]/20 pt-2">
                      <div className="space-y-1 text-xs">
                        {previewProduct.product["Bežná cena za bal."] && (
                          <div>
                            <span className="font-medium">{t("label_regular_price")}:</span>
                            <span className="ml-2 text-[color:var(--ink)]">
                              {previewProduct.product["Bežná cena za bal."]}
                            </span>
                          </div>
                        )}
                        {previewProduct.product["Akciová cena"] && (
                          <div>
                            <span className="font-medium">{t("label_sale_price")}:</span>
                            <span className="ml-2 text-[color:var(--ink)]">
                              {previewProduct.product["Akciová cena"]}
                            </span>
                          </div>
                        )}
                        {previewProduct.product["Doplnková Informácia"] && (
                          <div>
                            <span className="font-medium">{t("label_extra_info")}:</span>
                            <span className="ml-2 text-[color:var(--ink)]">
                              {previewProduct.product["Doplnková Informácia"]}
                            </span>
                          </div>
                        )}
                        {previewProduct.product["Dátum akcie od"] && (
                          <div>
                            <span className="font-medium">{t("label_date_from")}:</span>
                            <span className="ml-2 text-[color:var(--ink)]">
                              {previewProduct.product["Dátum akcie od"]}
                            </span>
                          </div>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="flex gap-2 pt-2">
                    <button title="Pridá produkt."
                      onClick={handleConfirmProduct}
                      className="flex-1 rounded-lg bg-[color:var(--accent)] px-3 py-2 text-sm font-medium text-white transition hover:brightness-90"
                    >
                      {t("btn_add")}
                    </button>
                    <button title="Zavrie bez zmeny."
                      onClick={handleCancelPreview}
                      className="flex-1 rounded-lg border border-[color:var(--accent)]/30 px-3 py-2 text-sm font-medium text-[color:var(--accent)] transition hover:bg-[color:var(--accent)]/10"
                    >
                      {t("btn_cancel")}
                    </button>
                  </div>
                </div>
              )}

              <div className="grid gap-6">
                <div className="grid gap-3 md:grid-cols-3">
                  <label className="grid gap-2 text-xl font-semibold text-[color:var(--ink)]">
                    {t("label_category")}
                    <select
                      className="w-full max-w-[380px] rounded-xl border border-black/10 bg-[var(--surface)] px-4 py-3 text-lg text-[color:var(--ink)] outline-none cursor-pointer focus-visible:ring-2 focus-visible:ring-orange-300 focus-visible:ring-opacity-30 focus-visible:ring-offset-1"
                      value={categoryKey}
                      onChange={(event) => setCategoryKey(event.target.value)}
                    >
                      {hierarchy.map((item) => (
                        <option key={item["Kategória"]} value={item["Kategória"]}>
                          {locLabelFor(item["Kategória"]) }
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="grid gap-2 text-xl font-semibold text-[color:var(--ink)]">
                    {t("label_subcategory")}
                    <select
                      className="rounded-xl border border-black/10 bg-[var(--surface)] px-5 py-4 text-xl text-[color:var(--ink)] outline-none cursor-pointer focus-visible:ring-2 focus-visible:ring-orange-300 focus-visible:ring-opacity-30 focus-visible:ring-offset-1"
                      value={subcategoryKey}
                      onChange={(event) => setSubcategoryKey(event.target.value)}
                    >
                      {selectedCategory?.["Podkategórie"].map((item) => (
                        <option key={item["Podkategória"]} value={item["Podkategória"]}>
                          {locLabelFor(item["Podkategória"]) }
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="grid gap-2 text-xl font-semibold text-[color:var(--ink)]">
                    {t("label_placement")}
                    <select
                      className="rounded-xl border border-black/10 bg-[var(--surface)] px-5 py-4 text-xl text-[color:var(--ink)] outline-none cursor-pointer focus-visible:ring-2 focus-visible:ring-orange-300 focus-visible:ring-opacity-30 focus-visible:ring-offset-1"
                      value={placementKey}
                      onChange={(event) => setPlacementKey(event.target.value)}
                    >
                      {sortedPlacements.map((item) => (
                        <option key={item["Zaradenie"]} value={item["Zaradenie"]}>
                          {locLabelFor(item["Zaradenie"]) }
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              </div>

              <div className="grid gap-3 md:grid-cols-2">
                <label className="grid gap-2 text-xl font-semibold text-[color:var(--ink)]">
                  {t("label_amount")}
                  <input
                    className="w-full max-w-[160px] rounded-xl border border-black/10 bg-[var(--surface)] px-5 py-4 text-xl text-[color:var(--ink)] outline-none focus-visible:ring-2 focus-visible:ring-orange-300 focus-visible:ring-opacity-30 focus-visible:ring-offset-1"
                    value={form.amount || ""}
                    onChange={(event) => {
                      const newAmount = event.target.value;
                      setForm((prev) => ({
                        ...prev,
                        amount: newAmount,
                        priceRegularUnit: calculateUnitPrice(prev.priceRegular, newAmount, prev.unit),
                        priceSaleUnit: calculateUnitPrice(prev.priceSale, newAmount, prev.unit),
                      }));
                    }}
                  />
                </label>
                <label className="grid gap-2 text-xl font-semibold text-[color:var(--ink)]">
                  {t("label_unit")}
                  <select
                    className="w-full max-w-[160px] rounded-xl border border-black/10 bg-[var(--surface)] px-5 py-4 text-xl text-[color:var(--ink)] outline-none focus-visible:ring-2 focus-visible:ring-orange-300 focus-visible:ring-opacity-30 focus-visible:ring-offset-1"
                    value={form.unit}
                    onChange={(event) => {
                      const newUnit = event.target.value;
                      setForm((prev) => ({
                        ...prev,
                        unit: newUnit,
                        priceRegularUnit: calculateUnitPrice(prev.priceRegular, prev.amount, newUnit),
                        priceSaleUnit: calculateUnitPrice(prev.priceSale, prev.amount, newUnit),
                      }));
                    }}
                  >
                    {unitOptions.map((unit) => (
                      <option key={unit} value={unit}>
                        {unit}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <div className="grid gap-3 md:grid-cols-2">
                <label className="grid gap-2 text-xl font-semibold text-[color:var(--ink)]">
                  {t("label_regular_price")}
                  <input
                    className="w-full max-w-[200px] rounded-xl border border-black/10 bg-[var(--surface)] px-5 py-4 text-xl text-[color:var(--ink)] outline-none focus-visible:ring-2 focus-visible:ring-orange-300 focus-visible:ring-opacity-30 focus-visible:ring-offset-1"
                    value={form.priceRegular || ""}
                    onChange={(event) => {
                      const newPrice = normalizePrice(event.target.value);
                      setForm((prev) => ({
                        ...prev,
                        priceRegular: newPrice,
                        priceRegularUnit: calculateUnitPrice(newPrice, prev.amount, prev.unit),
                      }));
                    }}
                  />
                </label>
                <label className="grid gap-2 text-xl font-semibold text-[color:var(--ink)]">
                  {t("label_regular_unit_price")}
                  <input
                    tabIndex={-1}
                    readOnly
                    className="w-full max-w-[200px] rounded-xl border border-black/10 bg-[var(--surface)] px-5 py-4 text-xl text-[color:var(--ink)] outline-none focus-visible:ring-2 focus-visible:ring-orange-300 focus-visible:ring-opacity-30 focus-visible:ring-offset-1"
                    value={form.priceRegularUnit}
                    onChange={(event) =>
                      setForm((prev) => ({
                        ...prev,
                        priceRegularUnit: normalizePrice(event.target.value),
                      }))
                    }
                  />
                </label>
              </div>

              <div className="grid gap-3 md:grid-cols-2">
                <label className="grid gap-2 text-xl font-semibold text-[color:var(--ink)]">
                  {t("label_sale_price")}
                  <input
                    className="w-full max-w-[200px] rounded-xl border border-black/10 bg-[var(--surface)] px-5 py-4 text-xl text-[color:var(--ink)] outline-none focus-visible:ring-2 focus-visible:ring-orange-300 focus-visible:ring-opacity-30 focus-visible:ring-offset-1"
                    value={form.priceSale || ""}
                    onChange={(event) => {
                      const newPrice = normalizePrice(event.target.value);
                      setForm((prev) => ({
                        ...prev,
                        priceSale: newPrice,
                        priceSaleUnit: calculateUnitPrice(newPrice, prev.amount, prev.unit),
                      }));
                    }}
                  />
                </label>
                <label className="grid gap-2 text-xl font-semibold text-[color:var(--ink)]">
                  {t("label_sale_unit_price")}
                  <input
                    tabIndex={-1}
                    readOnly
                    className="w-full max-w-[200px] rounded-xl border border-black/10 bg-[var(--surface)] px-5 py-4 text-xl text-[color:var(--ink)] outline-none focus-visible:ring-2 focus-visible:ring-orange-300 focus-visible:ring-opacity-30 focus-visible:ring-offset-1"
                    value={form.priceSaleUnit}
                    onChange={(event) =>
                      setForm((prev) => ({
                        ...prev,
                        priceSaleUnit: normalizePrice(event.target.value),
                      }))
                    }
                  />
                </label>
              </div>

              <div className="grid gap-3 grid-cols-[1fr_1fr_1.5fr]">
                <label className="grid gap-2 text-xl font-semibold text-[color:var(--ink)]">
                  {t("label_date_from")}
                  <div className="relative">
                    <input
                      ref={dateFromInputRef}
                      type="date"
                      className="w-full rounded-xl border border-black/10 bg-[var(--surface)] px-5 py-4 pr-10 text-xl text-[color:var(--ink)] outline-none cursor-pointer focus-visible:ring-2 focus-visible:ring-orange-300 focus-visible:ring-opacity-30 focus-visible:ring-offset-1"
                      value={form.dateFrom ? form.dateFrom.split(".").reverse().join("-") : ""}
                      onChange={(event) => {
                        if (event.target.value) {
                          const [year, month, day] = event.target.value.split("-");
                          if (year.length === 4) {
                            const newFromDate = `${day}.${month}.${year}`;
                            setForm((prev) => ({ ...prev, dateFrom: newFromDate }));
                          }
                        } else {
                          setForm((prev) => ({ ...prev, dateFrom: "" }));
                        }
                      }}
                    />
                    <button title="Otvorí kalendár na výber dátumu."
                      type="button"
                      tabIndex={-1}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        dateFromInputRef.current?.showPicker?.();
                        dateFromInputRef.current?.focus();
                      }}
                      aria-label="Otvoriť kalendár"
                      className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 transition"
                    >
                      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <rect x="3" y="4" width="18" height="18" rx="2" />
                        <path d="M16 2v4M8 2v4M3 10h18" />
                      </svg>
                    </button>
                  </div>
                </label>
                <label className="grid gap-2 text-xl font-semibold text-[color:var(--ink)]">
                  {t("label_date_to")}
                  <div className="relative">
                    <input
                      ref={dateToInputRef}
                      type="date"
                      className="w-full rounded-xl border border-black/10 bg-[var(--surface)] px-5 py-4 pr-10 text-xl text-[color:var(--ink)] outline-none cursor-pointer focus-visible:ring-2 focus-visible:ring-orange-300 focus-visible:ring-opacity-30 focus-visible:ring-offset-1"
                      value={form.dateTo ? form.dateTo.split(".").reverse().join("-") : ""}
                      onChange={(event) => {
                        if (event.target.value) {
                          const [year, month, day] = event.target.value.split("-");
                          if (year.length === 4) {
                            setForm((prev) => ({
                              ...prev,
                              dateTo: `${day}.${month}.${year}`,
                            }));
                          }
                        } else {
                          setForm((prev) => ({
                            ...prev,
                            dateTo: "",
                          }));
                        }
                      }}
                    />
                    <button title="Otvorí kalendár na výber dátumu."
                      type="button"
                      tabIndex={-1}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        dateToInputRef.current?.showPicker?.();
                        dateToInputRef.current?.focus();
                      }}
                      aria-label="Otvoriť kalendár"
                      className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 transition"
                    >
                      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <rect x="3" y="4" width="18" height="18" rx="2" />
                        <path d="M16 2v4M8 2v4M3 10h18" />
                      </svg>
                    </button>
                  </div>
                </label>
                <label className="grid gap-2 text-xl font-semibold text-[color:var(--ink)]">
                  {t("label_extra_info")}
                  <div className="relative">
                    <input
                      className="w-full rounded-xl border border-black/10 bg-[var(--surface)] px-5 py-4 pr-10 text-xl text-[color:var(--ink)] outline-none transition focus:border-black/30 focus-visible:ring-2 focus-visible:ring-orange-300 focus-visible:ring-opacity-30 focus-visible:ring-offset-1"
                      value={form.info || ""}
                      onChange={(event) => {
                        const newInfo = event.target.value;
                        setForm((prev) => ({ ...prev, info: newInfo }));
                        
                        if (newInfo.trim() && loadedFlyer) {
                          const filtered = loadedExtraInfosList.filter((info) =>
                            matchesSearch(info, newInfo)
                          );
                          setFilteredInfoSuggestions(filtered);
                          setShowInfoSuggestions(filtered.length > 0);
                          setActiveInfoSuggestionIndex(filtered.length > 0 ? 0 : -1);
                        } else {
                          setShowInfoSuggestions(false);
                          setFilteredInfoSuggestions([]);
                          setActiveInfoSuggestionIndex(-1);
                        }
                      }}
                      onFocus={() => {
                        if (form.info.trim() && filteredInfoSuggestions.length > 0) {
                          setShowInfoSuggestions(true);
                          setActiveInfoSuggestionIndex((prev) => (prev < 0 ? 0 : prev));
                        }
                      }}
                                            onKeyDown={(e) => {
                        const hasList = showInfoSuggestions && filteredInfoSuggestions.length > 0;

                        if (!hasList && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
                          if (filteredInfoSuggestions.length > 0) {
                            e.preventDefault();
                            setShowInfoSuggestions(true);
                            setActiveInfoSuggestionIndex((prev) => (prev < 0 ? 0 : prev));
                          }
                          return;
                        }

                        if (!hasList) return;

                        if (e.key === "ArrowDown") {
                          e.preventDefault();
                          setActiveInfoSuggestionIndex((prev) =>
                            Math.min(prev + 1, filteredInfoSuggestions.length - 1)
                          );
                        } else if (e.key === "ArrowUp") {
                          e.preventDefault();
                          setActiveInfoSuggestionIndex((prev) => Math.max(prev - 1, 0));
                        } else if (e.key === "Enter") {
                          e.preventDefault();
                          const picked = filteredInfoSuggestions[activeInfoSuggestionIndex];
                          if (picked) {
                            setForm((prev) => ({ ...prev, info: picked }));
                            setShowInfoSuggestions(false);
                            setFilteredInfoSuggestions([]);
                            setActiveInfoSuggestionIndex(-1);
                          }
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          setShowInfoSuggestions(false);
                          setFilteredInfoSuggestions([]);
                          setActiveInfoSuggestionIndex(-1);
                        }
                      }}
placeholder={t("placeholder_extra_info")}
                    />
                    
                    {loadedFlyer && loadedExtraInfosList.length > 0 && (
                      <button title="Zobrazí alebo skryje návrhy doplnkovej informácie."
                        type="button"
                        tabIndex={-1}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => {
                          if (showInfoSuggestions) {
                            setShowInfoSuggestions(false);
                            setFilteredInfoSuggestions([]);
                            setActiveInfoSuggestionIndex(-1);
                          } else {
                            setFilteredInfoSuggestions(loadedExtraInfosList);
                            setShowInfoSuggestions(true);
                            setActiveInfoSuggestionIndex(0);
                            focusInfoInput();
                          }
                        }}
                        className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 transition"
                      >
                        <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2">
                          <path d="M6 8l4 4 4-4" />
                        </svg>
                      </button>
                    )}
                    
                    {showInfoSuggestions && filteredInfoSuggestions.length > 0 && (
                      <div ref={infoSuggestionsBoxRef} className="absolute top-full left-0 right-0 mt-1 max-h-[300px] overflow-y-auto rounded-xl border border-black/10 bg-[var(--surface)] shadow-lg z-10">
                        {filteredInfoSuggestions.map((info, idx) => (
                          <button
                            key={idx}
                            ref={(el) => {
                              infoSuggestionItemRefs.current[idx] = el;
                            }}
                            type="button"
                            onMouseDown={(e) => {
                              e.preventDefault();
                              setForm((prev) => ({ ...prev, info }));
                              setShowInfoSuggestions(false);
                              setFilteredInfoSuggestions([]);
                              setActiveInfoSuggestionIndex(-1);
                            }}
                            onMouseEnter={() => setActiveInfoSuggestionIndex(idx)}
                            className={`w-full px-4 py-3 text-left text-sm text-[color:var(--ink)] transition border-b border-black/5 last:border-b-0 h-[2.75rem] flex items-center ${
                              idx === activeInfoSuggestionIndex
                                ? "bg-[color:var(--dropdown-highlight-bg)]"
                                : "hover:bg-[color:var(--dropdown-highlight-bg)]"
                            }`}
                          >
                            {info}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </label>
              </div>

              {error ? (
                <div className="rounded-xl border border-[color:var(--notice-error-border)] bg-[color:var(--notice-error-bg)] px-4 py-3 text-sm text-[color:var(--notice-error-text)]">
                  {error}
                </div>
              ) : null}
              {status ? (
                <div className="rounded-xl border border-[color:var(--notice-info-border)] bg-[color:var(--notice-info-bg)] px-4 py-3 text-sm text-[color:var(--notice-info-text)]">
                  {status}
                </div>
              ) : null}
              {saveNotice ? (
                <div
                  className="flex items-start gap-3 rounded-xl border-2 border-green-500 bg-green-50 px-4 py-3 text-base font-semibold text-green-800 shadow-md dark:border-green-400 dark:bg-green-950/50 dark:text-green-200"
                  role="status"
                >
                  <span className="text-2xl leading-none">✓</span>
                  <div className="flex-1">
                    <div className="text-sm uppercase tracking-wide opacity-80">
                      Uložené
                    </div>
                    <div>{saveNotice}</div>
                  </div>
                  <button title="Zavrie."
                    type="button"
                    onClick={() => setSaveNotice("")}
                    className="text-green-700 opacity-60 transition hover:opacity-100 dark:text-green-300"
                    aria-label="Zavrieť"
                  >
                    ✕
                  </button>
                </div>
              ) : null}

              {/* ── Panel viacerých akcií (2–5) jedného produktu ── */}
              {(dbEditRef || editingLoadedRef) && (
                <div className="rounded-2xl border border-[color:var(--accent)]/30 bg-[color:var(--accent)]/[0.04] p-3">
                  {!promoPanel?.open ? (
                    <button title="Načíta všetky akcie tohto produktu (až 5 naraz) zo všetkých letákov – dajú sa upraviť na jednom mieste."
                      type="button"
                      onClick={() =>
                        openPromoPanel({
                          name: form.name.trim(),
                          amount: form.amount.trim(),
                          unit: form.unit,
                          categoryKey,
                          subcategoryKey,
                          placementKey,
                        })
                      }
                      disabled={!form.name.trim()}
                      className="rounded-full bg-[color:var(--accent)] px-4 py-2 text-xs font-semibold text-white transition hover:brightness-95 disabled:opacity-50"
                    >
                      🔎 Načítať všetky akcie tohto produktu z letákov
                    </button>
                  ) : (
                    <div className="space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="text-sm font-bold text-[color:var(--ink)]">
                          Akcie: {promoPanel.name} · {promoPanel.amount}
                          {promoPanel.unit}
                        </span>
                        <button title="Zavrie panel akcií."
                          type="button"
                          onClick={() => setPromoPanel(null)}
                          className="text-xs text-[color:var(--muted)] hover:text-[color:var(--ink)]"
                        >
                          ✕ zavrieť
                        </button>
                      </div>

                      {promoPanel.loading ? (
                        <div className="py-2 text-xs text-[color:var(--muted)]">Načítavam…</div>
                      ) : (
                        <>
                          {promoPanel.promos.map((pr, i) => (
                            <div
                              key={i}
                              className="flex flex-wrap items-end gap-2 rounded-xl border border-black/10 bg-[var(--surface)] px-3 py-2"
                            >
                              <span className="text-[10px] font-bold text-[color:var(--muted)]">
                                #{i + 1}
                              </span>
                              <label className="flex flex-col text-[10px] font-semibold uppercase text-[color:var(--muted)]">
                                Od
                                <input
                                  type="date"
                                  className="rounded-md border border-black/15 bg-[var(--surface)] px-2 py-1 text-xs text-[color:var(--ink)]"
                                  value={skToIso(pr.date_from)}
                                  onChange={(e) =>
                                    setPromoPanel((prev) => {
                                      if (!prev) return prev;
                                      const next = [...prev.promos];
                                      next[i] = { ...next[i], date_from: isoToSk(e.target.value) };
                                      return { ...prev, promos: next };
                                    })
                                  }
                                />
                              </label>
                              <label className="flex flex-col text-[10px] font-semibold uppercase text-[color:var(--muted)]">
                                Do
                                <input
                                  type="date"
                                  className="rounded-md border border-black/15 bg-[var(--surface)] px-2 py-1 text-xs text-[color:var(--ink)]"
                                  value={skToIso(pr.date_to)}
                                  onChange={(e) =>
                                    setPromoPanel((prev) => {
                                      if (!prev) return prev;
                                      const next = [...prev.promos];
                                      next[i] = { ...next[i], date_to: isoToSk(e.target.value) };
                                      return { ...prev, promos: next };
                                    })
                                  }
                                />
                              </label>
                              <label className="flex flex-col text-[10px] font-semibold uppercase text-[color:var(--muted)]">
                                Akc. cena
                                <input
                                  className="w-20 rounded-md border border-black/15 bg-[var(--surface)] px-2 py-1 text-xs text-[color:var(--ink)]"
                                  value={pr.price_sale}
                                  placeholder="0,00"
                                  onChange={(e) =>
                                    setPromoPanel((prev) => {
                                      if (!prev) return prev;
                                      const next = [...prev.promos];
                                      next[i] = { ...next[i], price_sale: e.target.value };
                                      return { ...prev, promos: next };
                                    })
                                  }
                                />
                              </label>
                              <label className="flex flex-col text-[10px] font-semibold uppercase text-[color:var(--muted)]">
                                Bežná
                                <input
                                  className="w-20 rounded-md border border-black/15 bg-[var(--surface)] px-2 py-1 text-xs text-[color:var(--ink)]"
                                  value={pr.price_regular}
                                  placeholder="0,00"
                                  onChange={(e) =>
                                    setPromoPanel((prev) => {
                                      if (!prev) return prev;
                                      const next = [...prev.promos];
                                      next[i] = { ...next[i], price_regular: e.target.value };
                                      return { ...prev, promos: next };
                                    })
                                  }
                                />
                              </label>
                              <label className="flex min-w-0 flex-1 flex-col text-[10px] font-semibold uppercase text-[color:var(--muted)]">
                                Info
                                <input
                                  className="rounded-md border border-black/15 bg-[var(--surface)] px-2 py-1 text-xs text-[color:var(--ink)]"
                                  value={pr.note}
                                  onChange={(e) =>
                                    setPromoPanel((prev) => {
                                      if (!prev) return prev;
                                      const next = [...prev.promos];
                                      next[i] = { ...next[i], note: e.target.value };
                                      return { ...prev, promos: next };
                                    })
                                  }
                                />
                              </label>
                              <span className="text-[10px] text-[color:var(--muted)]">
                                {calculateUnitPrice(pr.price_sale, promoPanel.amount, promoPanel.unit) || "—"}/{promoPanel.unit === "g" || promoPanel.unit === "ml" ? (promoPanel.unit === "g" ? "kg" : "l") : promoPanel.unit}
                              </span>
                              <button
                                type="button"
                                onClick={() =>
                                  setPromoPanel((prev) =>
                                    prev
                                      ? { ...prev, promos: prev.promos.filter((_, j) => j !== i) }
                                      : prev,
                                  )
                                }
                                className="rounded-md bg-red-50 px-2 py-1 text-[11px] font-bold text-red-600 hover:bg-red-100"
                                title="Zmazať túto akciu"
                              >
                                🗑
                              </button>
                            </div>
                          ))}

                          <div className="flex flex-wrap items-center gap-2">
                            <button title="Pridá ďalšiu akciu tohto produktu (napr. iná cena v inom týždni), najviac 5."
                              type="button"
                              disabled={promoPanel.promos.length >= 5}
                              onClick={() =>
                                setPromoPanel((prev) =>
                                  prev
                                    ? {
                                        ...prev,
                                        promos: [
                                          ...prev.promos,
                                          {
                                            date_from: "",
                                            date_to: "",
                                            price_sale: "",
                                            price_regular: "",
                                            note: "",
                                            categoryKey: prev.categoryKey,
                                            subcategoryKey: prev.subcategoryKey,
                                            placementKey: prev.placementKey,
                                          },
                                        ],
                                      }
                                    : prev,
                                )
                              }
                              className="rounded-full border border-[color:var(--accent)]/40 px-3 py-1.5 text-xs font-semibold text-[color:var(--accent)] transition hover:bg-[color:var(--accent)]/10 disabled:opacity-40"
                            >
                              ＋ Ďalšia akcia {promoPanel.promos.length >= 5 ? "(max 5)" : ""}
                            </button>
                            <button title="Uloží všetky akcie tohto produktu do databázy aj letákov."
                              type="button"
                              disabled={promoPanel.saving}
                              onClick={savePromoPanel}
                              className="rounded-full bg-green-600 px-4 py-1.5 text-xs font-bold text-white transition hover:bg-green-700 disabled:opacity-50"
                            >
                              {promoPanel.saving ? "Ukladám…" : `💾 Uložiť akcie (${promoPanel.promos.length})`}
                            </button>
                            {promoPanel.msg ? (
                              <span
                                className={`text-[11px] font-semibold ${promoPanel.ok ? "text-green-700" : "text-red-600"}`}
                              >
                                {promoPanel.msg}
                              </span>
                            ) : null}
                          </div>
                          <p className="text-[10px] text-[color:var(--muted)]">
                            Uloží celú sadu akcií do letáka (nahradí staré). Appka
                            zobrazí najlacnejšiu z platných. V DB ostane 1 riadok.
                          </p>
                        </>
                      )}
                    </div>
                  )}
                </div>
              )}

              <div className="flex items-center gap-3 flex-nowrap">
                {dbEditRef ? (
                  <>
                    <button title="Uloží zmeny tohto produktu do databázy a do najnovšieho letáku, kde je."
                      className="rounded-full bg-[color:var(--btn-primary-bg)] px-6 py-3 text-sm font-semibold text-white shadow-[var(--btn-primary-shadow)] transition hover:brightness-95 hover:scale-[1.02] active:scale-[0.99] disabled:opacity-60"
                      onClick={updateProductInDb}
                      type="button"
                      disabled={isDbUpdating}
                    >
                      {isDbUpdating ? "Ukladam..." : "Ulozit zmeny do DB"}
                    </button>
                    <button title="Zruší úpravy a vráti pôvodné hodnoty z databázy."
                      className="rounded-full border border-black/10 px-6 py-3 text-sm font-semibold text-[color:var(--ink)] transition hover:border-black/30 hover:scale-[1.02] active:scale-[0.99]"
                      onClick={cancelDbEdit}
                      type="button"
                    >
                      Zrusit zmeny DB
                    </button>
                    <button title="Natrvalo zmaže tento produkt z databázy."
                      className="rounded-full bg-[color:var(--btn-danger-bg)] px-6 py-3 text-sm font-semibold text-white shadow-[var(--btn-danger-shadow)] transition hover:bg-[color:var(--btn-danger-hover)] hover:scale-[1.02] active:scale-[0.99] disabled:opacity-60"
                      onClick={() => {
                        if (!dbEditRef) return;
                        const name = form.name.trim() || dbEditEntry?.name || "produkt";
                        deleteProductFromDb(dbEditRef, name);
                      }}
                      tabIndex={-1}
                      type="button"
                      disabled={isDbUpdating}
                    >
                      Zmazat produkt z DB
                    </button>
                  </>
                ) : (
                  <>
                    <button title="Uloží produkt: pri úprave ho opraví v databáze aj v najnovšom letáku, nový produkt pridá do zoznamu nižšie."
                      className="rounded-full bg-[color:var(--btn-primary-bg)] px-6 py-3 text-sm font-semibold text-white shadow-[var(--btn-primary-shadow)] transition hover:brightness-95 hover:scale-[1.02] active:scale-[0.99] disabled:opacity-60"
                      onClick={addProduct}
                      type="button"
                      disabled={isAppending}
                    >
                      {editingId || editingLoadedRef ? t("btn_save_changes") : t("btn_add_product")}
                    </button>
                    {editingId || editingLoadedRef ? (
                      <button title="Zruší úpravu a vyčistí formulár."
                        className="rounded-full border border-[color:var(--btn-neutral-outline-border)] px-6 py-3 text-sm font-semibold text-[color:var(--ink)] transition hover:border-[color:var(--btn-neutral-outline-border-hover)] hover:scale-[1.02] active:scale-[0.99]"
                        onClick={cancelEdit}
                        type="button"
                      >
                        {t("btn_cancel_edit")}
                      </button>
                    ) : null}
                    <button title="Stiahne zoznam produktov letáku ako JSON súbor do počítača (záloha)."
                      className="rounded-full bg-[color:var(--btn-neutral-bg)] px-6 py-3 text-sm font-semibold text-white shadow-[var(--btn-neutral-shadow)] transition hover:brightness-110 hover:scale-[1.02] active:scale-[0.99]"
                      onClick={downloadJson}
                      type="button"
                    >
                      {t("btn_download_file")}
                    </button>
                    <button title="Nahrá celý zoznam „Produkty letáku“ do appky ako nový leták obchodu (nahradí najstarší slot)."
                      className="rounded-full bg-[color:var(--btn-neutral-bg)] px-6 py-3 text-sm font-semibold text-white shadow-[var(--btn-neutral-shadow)] transition hover:brightness-110 hover:scale-[1.02] active:scale-[0.99] disabled:opacity-60"
                      onClick={handleUploadClick}
                      type="button"
                      disabled={isUploading}
                    >
                      {isUploading ? "Nahrávam..." : "Nahrať na server"}
                    </button>
                    <button title="Vymaže formulár a zoznam „Produkty letáku“ v editore. Databázy ani letákov v appke sa to netýka."
                      className="ml-auto rounded-full bg-[color:var(--btn-danger-bg)] px-6 py-3 text-sm font-semibold text-white shadow-[var(--btn-danger-shadow)] transition hover:bg-[color:var(--btn-danger-hover)] hover:scale-[1.02] active:scale-[0.99]"
                      onClick={handleClearAllClick}
                      type="button"
                    >
                      {t("btn_clear_all")}
                    </button>
                  </>
                )}
              </div>
            </div>

            <div className="mt-8 border-t border-black/5 pt-6">
              <h3 className="font-[var(--font-display)] text-lg text-[color:var(--ink)]">
                Produkty letáku {displayProducts.length > 0 && <span className="text-sm font-normal text-[color:var(--muted)]">({displayProducts.length})</span>}
              </h3>
              <div className="mt-4 grid gap-3">
                <input
                  className="w-full rounded-xl border border-black/10 bg-[var(--surface)] px-4 py-3 text-sm text-[color:var(--ink)] outline-none transition focus:border-black/30"
                  value={productListQuery}
                  onChange={(event) => setProductListQuery(event.target.value)}
                  placeholder="Hľadať produkt v zozname..."
                />
              </div>
              <div className="mt-3 grid max-h-[520px] gap-3 overflow-y-auto pr-1">
                {displayProducts.length === 0 ? (
                  <div className="rounded-2xl border border-dashed border-[color:var(--box-highlight-border)] bg-[color:var(--box-highlight-bg)] px-4 py-6 text-sm text-[color:var(--muted)]">
                    {t("empty_products")}
                  </div>
                ) : filteredDisplayProducts.length === 0 ? (
                  <div className="rounded-2xl border border-dashed border-[color:var(--box-highlight-border)] bg-[color:var(--box-highlight-bg)] px-4 py-6 text-sm text-[color:var(--muted)]">
                    Žiadne výsledky.
                  </div>
                ) : (
                  filteredDisplayProducts.map((item) => (
                    <div
                      key={item.id}
                      className={`flex flex-wrap items-center justify-between gap-3 rounded-2xl border px-4 py-4 transition-all ${
                        editingId === item.id
                          ? "border-orange-400 bg-orange-50 shadow-md ring-2 ring-orange-200"
                          : "border-black/10 bg-[var(--surface)] shadow-sm hover:border-black/20"
                      }`}
                    >
                      <div>
                        <div className="text-sm font-semibold text-[color:var(--ink)]">
                          {item.product["Názov"]}
                        </div>
                        <div className="text-xs text-[color:var(--muted)]">
                          {formatCategoryPath(
                            item.product["Kategória"],
                            item.product["Podkategória"],
                            item.product["Zaradenie"]
                          )}
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <button title="Otvorí produkt vo formulári hore na úpravu."
                          className="rounded-full border border-black/10 px-3 py-1 text-xs font-semibold text-[color:var(--muted)] transition hover:border-black/30"
                          onClick={() => startEdit(item.entry)}
                          type="button"
                        >
                          {t("btn_edit")}
                        </button>
                        <button title="Odstráni produkt zo zoznamu v editore (v appke sa to prejaví až po nahratí)."
                          className="rounded-full border border-black/10 px-3 py-1 text-xs font-semibold text-[color:var(--muted)] transition hover:border-black/30"
                          onClick={() => removeProduct(item.entry.id)}
                          type="button"
                        >
                          {t("btn_remove")}
                        </button>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>



          </div>
        </section>
      </main>

      {/* Delete Confirmation Modal */}
      {dbDeleteConfirmRef && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm animate-[fade-in_0.2s_ease-out]">
          <div className="relative mx-4 w-full max-w-md rounded-3xl bg-[color:var(--modal-bg)] p-8 text-white shadow-2xl animate-[float-in_0.3s_ease-out]">
            <h3 className="font-[var(--font-display)] text-2xl font-semibold mb-3">
              Zmazať z databázy?
            </h3>
            <p className="text-sm text-white/70 mb-6">
              Naozaj chceš zmazať produkt <strong>"{dbDeleteConfirmRef.name}"</strong> z databázy?
            </p>
            <div className="flex gap-3">
              <button title="Zavrie bez zmeny."
                onClick={() => setDbDeleteConfirmRef(null)}
                type="button"
                className="flex-1 rounded-full border-2 border-[color:var(--modal-border)] px-6 py-3 text-sm font-semibold text-white hover:bg-[color:var(--modal-cancel-hover)] transition-colors"
              >
                {t("btn_cancel")}
              </button>
              <button title="Potvrdí zmazanie."
                onClick={confirmDeleteProductFromDb}
                disabled={isDbUpdating}
                type="button"
                className="flex-1 rounded-full bg-[color:var(--btn-danger-bg)] px-6 py-3 text-sm font-semibold text-white hover:bg-[color:var(--btn-danger-hover)] disabled:opacity-50 transition-colors"
              >
                {isDbUpdating ? "Mažu..." : "Zmazať"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Upload Confirmation Modal */}
      {showUploadConfirm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm animate-[fade-in_0.2s_ease-out]">
          <div className="relative mx-4 w-full max-w-md rounded-3xl bg-[color:var(--modal-bg)] p-8 text-white shadow-2xl animate-[float-in_0.3s_ease-out]">
            <h3 className="font-[var(--font-display)] text-2xl font-semibold mb-3">
              {t("confirm_upload")}
            </h3>
            <p className="text-sm text-white/70 mb-6">
              Leták bude nahraný do databázy.
            </p>
            <div className="flex gap-3">
              <button title="Zavrie bez nahratia."
                onClick={() => setShowUploadConfirm(false)}
                className="flex-1 rounded-full border-2 border-[color:var(--modal-border)] px-6 py-3 text-sm font-semibold text-white hover:bg-[color:var(--modal-cancel-hover)] transition-colors"
              >
                {t("btn_cancel")}
              </button>
              <button title="Potvrdí nahratie letáku do appky."
                onClick={uploadToSupabase}
                className="flex-1 rounded-full bg-[color:var(--btn-primary-bg)] px-6 py-3 text-sm font-semibold text-white hover:brightness-90 transition-colors"
              >
                {t("btn_confirm_upload")}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Clear All Confirmation Modal */}
      {showClearAllConfirm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm animate-[fade-in_0.2s_ease-out]">
          <div className="relative mx-4 w-full max-w-md rounded-3xl bg-[color:var(--modal-bg)] p-8 text-white shadow-2xl animate-[float-in_0.3s_ease-out]">
            <h3 className="font-[var(--font-display)] text-2xl font-semibold mb-3">
              Naozaj chceš vymazať všetko?
            </h3>
            <p className="text-sm text-white/70 mb-6">
              Týmto sa vymažú všetky produkty z aktuálneho letáku.
            </p>
            <div className="flex gap-3">
              <button title="Zavrie bez zmeny."
                onClick={() => setShowClearAllConfirm(false)}
                className="flex-1 rounded-full border-2 border-[color:var(--modal-border)] px-6 py-3 text-sm font-semibold text-white hover:bg-[color:var(--modal-cancel-hover)] transition-colors"
              >
                {t("btn_cancel")}
              </button>
              <button title="Potvrdí vymazanie formulára a zoznamu v editore."
                onClick={confirmClearAll}
                className="flex-1 rounded-full bg-[color:var(--btn-danger-bg)] px-6 py-3 text-sm font-semibold text-white hover:bg-[color:var(--btn-danger-hover)] transition-colors"
              >
                {t("btn_clear_all")}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Custom Palette Modal */}
      {showCustomPalette && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm animate-[fade-in_0.2s_ease-out]">
          <div className="relative mx-4 w-full max-w-md rounded-3xl bg-[color:var(--modal-bg)] p-8 text-white shadow-2xl animate-[float-in_0.3s_ease-out]">
            <h3 className="font-[var(--font-display)] text-2xl font-semibold mb-3">
              Vlastna paleta
            </h3>
            <div className="grid gap-4">
              <label className="flex items-center justify-between gap-3 text-sm font-semibold text-white/80">
                Pozadie
                <input
                  type="color"
                  value={customPalette.background}
                  onChange={(event) =>
                    setCustomPalette((prev) => ({
                      ...prev,
                      background: event.target.value,
                    }))
                  }
                  className="h-8 w-12 cursor-pointer"
                />
              </label>
              <label className="flex items-center justify-between gap-3 text-sm font-semibold text-white/80">
                Form
                <input
                  type="color"
                  value={customPalette.form}
                  onChange={(event) =>
                    setCustomPalette((prev) => ({
                      ...prev,
                      form: event.target.value,
                    }))
                  }
                  className="h-8 w-12 cursor-pointer"
                />
              </label>
            </div>
            <div className="mt-6 flex gap-3">
              <button title="Zavrie."
                onClick={() => setShowCustomPalette(false)}
                type="button"
                className="flex-1 rounded-full border-2 border-[color:var(--modal-border)] px-6 py-3 text-sm font-semibold text-white hover:bg-[color:var(--modal-cancel-hover)] transition-colors"
              >
                Zavriet
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  );
}
