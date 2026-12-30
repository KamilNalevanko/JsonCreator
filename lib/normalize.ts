// Shared normalization helpers used by both the client (app/page.tsx) and the
// API routes. Single source of truth — do not re-implement these locally.

export const pad2 = (value: string): string => value.padStart(2, "0");

export function fixFlyerYear(rawYear: string): string {
  let year = Number(rawYear.length === 2 ? `20${rawYear}` : rawYear);
  const current = new Date().getFullYear();
  // Flyers are always "now-ish". A year more than 1 off (e.g. AI hallucinating
  // 2020/2023 when no year was printed) is a misread → snap to the current year.
  // The ±1 window keeps legit year-boundary flyers (e.g. late December → January).
  if (!Number.isFinite(year) || Math.abs(year - current) > 1) year = current;
  return String(year);
}

// Canonicalize any flyer date to a single format: "DD.MM.YYYY" (zero-padded).
// The AI may return "24.6.2026", "24. 6. 2026" or "2026-06-24"; mixed formats in
// one flyer break the editor's <input type="date"> round-trip and confuse the app.
// Unknown / unparseable input is returned trimmed so we never invent a date.
export function normalizeSkDate(value: unknown): string {
  const s = (value === null || value === undefined ? "" : String(value)).trim();
  if (!s) return "";
  // ISO: YYYY-MM-DD
  const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (iso) return `${pad2(iso[3])}.${pad2(iso[2])}.${fixFlyerYear(iso[1])}`;
  // DMY: D.M.YYYY / D. M. YYYY / D.M.YY
  const dmy = s.match(/^(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{2,4})$/);
  if (dmy) return `${pad2(dmy[1])}.${pad2(dmy[2])}.${fixFlyerYear(dmy[3])}`;
  return s;
}

// Canonicalize a price to comma-decimal with 2 decimals ("0.45" → "0,45",
// "1,5" → "1,50", "3" → "3,00"). The AI output alternates between dot and comma
// per run, which left the DB with mixed decimal separators. Anything that is not
// a plain number (ranges, text) is returned trimmed and untouched.
export function normalizePrice(value: unknown): string {
  // Mena za cenou ("1,75 €", "29,90 Kč", "4,99 zł") sa zahodí — v databáze je len číslo.
  const s = (value === null || value === undefined ? "" : String(value))
    .replace(/\s*(?:€|eur|kč|czk|zł|pln)\.?\s*$/i, "")
    .trim();
  if (!s) return "";
  // Czech flat-price notation: "299,-" / "299.-" / "299,–" → "299,00"
  const flat = s.match(/^(\d+)\s*[.,]\s*[-–—]$/);
  if (flat) return `${flat[1]},00`;
  if (!/^\d+(?:[.,]\d+)?$/.test(s)) return s;
  const num = parseFloat(s.replace(",", "."));
  if (!Number.isFinite(num)) return s;
  return num.toFixed(2).replace(".", ",");
}

// Product names must start with an uppercase letter ("kurča maxi" → "Kurča maxi").
// Only the first character is touched — brand casing like "iRobot" stays intact.
export function capitalizeFirst(value: string): string {
  const s = (value || "").trim();
  if (!s) return "";
  return s.charAt(0).toLocaleUpperCase() + s.slice(1);
}

// DB identity key for a product name (diacritics-insensitive, whitespace-folded).
export const normalizeNameKey = (value: string): string =>
  (value || "")
    .toString()
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/\s+/g, " ");

// Množstvo ako číslo: „1 000" → 1000, „3 x 20" / „2× 90" / „10x 28" → 60 / 180 /
// 280 (multipack), rozsah „120-200" → 120. Predtým parseFloat zobral len prvé
// číslo („3 x 20 g" = 3 g) a cena za kg vyšla 20× vyššia (appka ju ukazuje
// a AI Katka podľa nej triedi).
export function parseAmountNumber(amount: unknown): number {
  let s = (amount === null || amount === undefined ? "" : String(amount)).trim();
  s = s.replace(/(\d)\s+(?=\d{3}(?!\d))/g, "$1"); // tisícky s medzerou
  const multi = s.match(/^(\d+)\s*[x×*]\s*(\d+(?:[.,]\d+)?)/i);
  if (multi) return Number(multi[1]) * parseFloat(multi[2].replace(",", "."));
  return parseFloat(s.replace(",", "."));
}

// Unit price per kg/l (g/ml × 1000) formatted with a comma. Returns "" when the
// price or amount is missing or not a plain number.
export function calculateUnitPrice(
  price: unknown,
  amount: unknown,
  unit: unknown,
): string {
  const priceText = (price === null || price === undefined ? "" : String(price)).trim();
  const amountText = (amount === null || amount === undefined ? "" : String(amount)).trim();
  const unitText = (unit === null || unit === undefined ? "" : String(unit)).trim();
  if (!priceText || !amountText) return "";
  const priceNum = parseFloat(priceText.replace(",", "."));
  const amountNum = parseAmountNumber(amountText);
  if (isNaN(priceNum) || isNaN(amountNum) || amountNum === 0) return "";
  let multiplier = 1;
  if (unitText === "g" || unitText === "ml") multiplier = 1000;
  return ((priceNum / amountNum) * multiplier).toFixed(2).replace(".", ",");
}

// Oprava roka pri akcii cez prelom rokov. Leták „od 28.12. do 3.1. 2027"
// dával obom dátumom rok 2027 (28.12.2027 → appka produkt skryla ako budúci),
// leták bez roka dával „30.12.2026 – 02.01.2026" (hneď expirovaný). Keď je
// „do" pred „od" (alebo je rok úplne mimo), vyskúšajú sa susedné roky a vyberie
// sa variant s najmenej zmenami a rozumnou dĺžkou akcie (≤ 120 dní); pri
// remíze ten bližší k dnešku. Inak sa dátumy nechajú tak, ako prišli.
export function repairDateRange(
  from: string,
  to: string,
  today: Date = new Date(),
): { date_from: string; date_to: string; changed: boolean } {
  const re = /^(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{1,4})$/;
  const a = String(from || "").trim().match(re);
  const b = String(to || "").trim().match(re);
  const same = { date_from: from, date_to: to, changed: false };
  if (!a || !b) return same;
  const [, d1, m1, y1s] = a;
  const [, d2, m2, y2s] = b;
  const y1 = Number(y1s);
  const y2 = Number(y2s);
  const mk = (d: string, m: string, y: number) => Date.UTC(y, Number(m) - 1, Number(d));
  const DAY = 864e5;
  const span = (mk(d2, m2, y2) - mk(d1, m1, y1)) / DAY;
  const cy = today.getFullYear();
  // Spúšťač: obrátené poradie, nezmyselne dlhá akcia alebo preklep v roku
  // (0206, 2202, 2062). Starý, ale správne zadaný rok (2023) sa nemení.
  const absurd = (y: number) => y < 2000 || y > cy + 2;
  if (span >= 0 && span <= 200 && !absurd(y1) && !absurd(y2)) return same;
  const yearOk = (y: number) => y >= 2020 && y <= cy + 1;
  const t = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
  const years = [...new Set([y1 - 1, y1, y1 + 1, y2 - 1, y2, y2 + 1, cy - 1, cy, cy + 1])].filter(yearOk);
  let best: { f: number; tt: number; score: number; dist: number } | null = null;
  for (const f of years)
    for (const tt of years) {
      const s = (mk(d2, m2, tt) - mk(d1, m1, f)) / DAY;
      if (s < 0 || s > 120) continue;
      const score = Number(f !== y1) + Number(tt !== y2);
      const lo = mk(d1, m1, f);
      const hi = mk(d2, m2, tt);
      const dist = t < lo ? lo - t : t > hi ? t - hi : 0;
      if (!best || score < best.score || (score === best.score && dist < best.dist))
        best = { f, tt, score, dist };
    }
  if (!best || best.score === 0) return same;
  return {
    date_from: `${pad2(d1)}.${pad2(m1)}.${best.f}`,
    date_to: `${pad2(d2)}.${pad2(m2)}.${best.tt}`,
    changed: true,
  };
}
