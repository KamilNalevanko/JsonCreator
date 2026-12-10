import { NextResponse } from "next/server";
import crypto from "crypto";
import zlib from "zlib";

// ---------------------------------------------------------------------------
// Prehľad appky — čísla z troch zdrojov na jednom mieste, spojené podľa dátumu.
//
//   GA4        → aktívni a noví používatelia (kto appku reálne používa)
//   Appodeal   → impresie, príjem, eCPM, CTR (čo zarábajú reklamy)
//   Play       → inštalácie a odinštalovania (zatiaľ chýba, viď nižšie)
//
// Zdroje sa NEZLUČUJÚ do jedného čísla — merajú rôzne veci a nič ich na úrovni
// používateľa nespája. Spájajú sa len podľa dňa, aby sa dali porovnať vedľa
// seba a dopočítať ARPDAU (príjem na denného používateľa).
// ---------------------------------------------------------------------------

const GA4_PROPERTY_ID = "549702626";

type Day = {
  date: string;
  activeUsers: number;
  newUsers: number;
  /** Vracajúci sa = aktívni mínus noví. GA4 tie dve skupiny definuje tak,
   *  že sa nekryjú, takže sa to dá odčítať. */
  returningUsers: number;
  /** Priemerný čas v appke na jedného aktívneho používateľa, v sekundách. */
  avgSeconds: number;
  impressions: number;
  revenue: number;
  ecpm: number;
  ctr: number;
  arpdau: number | null;
};

const b64url = (value: unknown) =>
  Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString(
    "base64url",
  );

/** Prístupový token pre Google API zo servisného účtu (Firebase Admin SDK). */
async function googleToken(scope: string): Promise<string | null> {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) return null;
  let sa: { client_email: string; private_key: string };
  try {
    sa = JSON.parse(raw);
  } catch {
    return null;
  }

  const now = Math.floor(Date.now() / 1000);
  const unsigned =
    `${b64url({ alg: "RS256", typ: "JWT" })}.` +
    b64url({
      iss: sa.client_email,
      scope,
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600,
    });
  const signature = crypto
    .createSign("RSA-SHA256")
    .update(unsigned)
    .sign(sa.private_key)
    .toString("base64url");

  try {
    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: `${unsigned}.${signature}`,
      }),
    });
    const data = await res.json();
    return data.access_token ?? null;
  } catch {
    return null;
  }
}

/** Aktívni a noví používatelia po dňoch. */
type Ga4Row = { activeUsers: number; newUsers: number; engagementSeconds: number };

async function loadGa4(from: string, to: string, warnings: string[]) {
  const token = await googleToken(
    "https://www.googleapis.com/auth/analytics.readonly",
  );
  if (!token) {
    warnings.push("GA4: chýba alebo je neplatný servisný účet.");
    return new Map<string, Ga4Row>();
  }

  try {
    const res = await fetch(
      `https://analyticsdata.googleapis.com/v1beta/properties/${GA4_PROPERTY_ID}:runReport`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          dateRanges: [{ startDate: from, endDate: to }],
          dimensions: [{ name: "date" }],
          metrics: [
            { name: "activeUsers" },
            { name: "newUsers" },
            // Celkový čas strávený v appke za deň — vydelený aktívnymi dá
            // priemer na jedného človeka.
            { name: "userEngagementDuration" },
          ],
          orderBys: [{ dimension: { dimensionName: "date" } }],
        }),
      },
    );
    const data = await res.json();
    if (data.error) {
      warnings.push(`GA4: ${data.error.message}`);
      return new Map<string, Ga4Row>();
    }
    const out = new Map<string, Ga4Row>();
    for (const row of data.rows ?? []) {
      // GA4 vracia dátum ako „20260916" — prepíšeme na „2026-09-16".
      const raw = row.dimensionValues[0].value as string;
      const date = `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`;
      out.set(date, {
        activeUsers: Number(row.metricValues[0].value) || 0,
        newUsers: Number(row.metricValues[1].value) || 0,
        engagementSeconds: Number(row.metricValues[2].value) || 0,
      });
    }
    return out;
  } catch (e) {
    warnings.push(`GA4: ${e instanceof Error ? e.message : "chyba"}`);
    return new Map<string, Ga4Row>();
  }
}

type Ga4Period = {
  /** Unikátni ľudia za celé obdobie — NIE súčet denných hodnôt. */
  users: number;
  newUsers: number;
  engagementSeconds: number;
  platforms: { platform: string; users: number; newUsers: number }[];
  timeZone: string | null;
};

/**
 * Súhrn za celé obdobie jedným dotazom.
 *
 * Toto sa nedá dopočítať zo súčtu dní: kto appku otvorí desať dní po sebe,
 * v súčte po dňoch figuruje desaťkrát, ale je to jeden človek. Za 28 dní to
 * robilo 700 „aktívnych" oproti 429 skutočným ľuďom — a z toho plynul úplne
 * mylný počet vracajúcich sa (305 namiesto 34).
 */
async function loadGa4Period(
  from: string,
  to: string,
  warnings: string[],
): Promise<Ga4Period | null> {
  const token = await googleToken(
    "https://www.googleapis.com/auth/analytics.readonly",
  );
  if (!token) return null;

  const run = async (body: unknown) =>
    (
      await fetch(
        `https://analyticsdata.googleapis.com/v1beta/properties/${GA4_PROPERTY_ID}:runReport`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        },
      )
    ).json();

  try {
    const range = [{ startDate: from, endDate: to }];
    const [whole, byPlatform] = await Promise.all([
      run({
        dateRanges: range,
        metrics: [
          { name: "activeUsers" },
          { name: "newUsers" },
          { name: "userEngagementDuration" },
        ],
      }),
      run({
        dateRanges: range,
        dimensions: [{ name: "platform" }],
        metrics: [{ name: "activeUsers" }, { name: "newUsers" }],
      }),
    ]);
    if (whole.error) {
      warnings.push(`GA4 súhrn: ${whole.error.message}`);
      return null;
    }

    // GA4 niekedy čísla zaokrúhli alebo zatají kvôli ochrane súkromia
    // (pri malom počte ľudí v kombinácii s Google Signals). Keď sa to stane,
    // nech to je napísané — inak by sme verili podhodnoteným číslam.
    if (whole.metadata?.subjectToThresholding) {
      warnings.push(
        "GA4 uplatnil prahovanie — pri malých číslach môžu byť niektoré hodnoty nižšie, než v skutočnosti sú.",
      );
    }

    const v = whole.rows?.[0]?.metricValues ?? [];
    return {
      users: Number(v[0]?.value) || 0,
      newUsers: Number(v[1]?.value) || 0,
      engagementSeconds: Number(v[2]?.value) || 0,
      platforms: (byPlatform.rows ?? [])
        .map((r: { dimensionValues: { value: string }[]; metricValues: { value: string }[] }) => ({
          platform: r.dimensionValues[0].value,
          users: Number(r.metricValues[0].value) || 0,
          newUsers: Number(r.metricValues[1].value) || 0,
        }))
        .sort((a: { users: number }, b: { users: number }) => b.users - a.users),
      timeZone: whole.metadata?.timeZone ?? null,
    };
  } catch (e) {
    warnings.push(`GA4 súhrn: ${e instanceof Error ? e.message : "chyba"}`);
    return null;
  }
}

/** Štatistiky reklám. Appodeal pracuje na úlohy — požiadavka, čakanie, výsledok. */
async function loadAppodeal(from: string, to: string, warnings: string[]) {
  const key = process.env.APPODEAL_API_KEY;
  const user = process.env.APPODEAL_USER_ID;
  const empty = new Map<
    string,
    { impressions: number; revenue: number; ecpm: number; ctr: number }
  >();
  if (!key || !user) {
    warnings.push("Appodeal: chýba API kľúč alebo user ID.");
    return empty;
  }

  const base = "https://api-services.appodeal.com/api/v2";
  const auth = `api_key=${encodeURIComponent(key)}&user_id=${encodeURIComponent(user)}`;

  try {
    const params = new URLSearchParams({ date_from: from, date_to: to });
    params.append("detalisation[]", "date");
    const started = await (
      await fetch(`${base}/stats_api?${auth}&${params}`)
    ).json();
    if (!started.task_id) {
      warnings.push(`Appodeal: ${started.message ?? "úlohu sa nepodarilo zadať"}`);
      return empty;
    }

    // Čakáme na spracovanie. `task_status` 1 znamená hotovo.
    let ready = false;
    for (let i = 0; i < 15; i++) {
      const status = await (
        await fetch(`${base}/check_status?${auth}&task_id=${started.task_id}`)
      ).json();
      if (String(status.task_status) === "1") {
        ready = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
    if (!ready) {
      warnings.push("Appodeal: štatistiky sa nestihli pripraviť.");
      return empty;
    }

    const result = await (
      await fetch(`${base}/output_result?${auth}&task_id=${started.task_id}`)
    ).json();
    for (const row of result.data ?? []) {
      empty.set(String(row.date), {
        impressions: Number(row.impressions) || 0,
        revenue: Number(row.revenue) || 0,
        ecpm: Number(row.ecpm) || 0,
        ctr: Number(row.ctr) || 0,
      });
    }
    return empty;
  } catch (e) {
    warnings.push(`Appodeal: ${e instanceof Error ? e.message : "chyba"}`);
    return empty;
  }
}

/** Výnos z LevelPlay (Unity Ads, Meta, InMobi, ironSource… v jednom).
 *  Potrebuje LEVELPLAY_SECRET_KEY a LEVELPLAY_REFRESH_TOKEN (LevelPlay →
 *  My Account → API). Bez nich len varovanie. */
type LevelPlayResult = {
  byDate: Map<string, { impressions: number; revenue: number }>;
  networks: { name: string; revenue: number; impressions: number }[];
};

async function loadLevelPlay(
  from: string,
  to: string,
  warnings: string[],
): Promise<LevelPlayResult> {
  const out: LevelPlayResult = { byDate: new Map(), networks: [] };
  const secret = process.env.LEVELPLAY_SECRET_KEY;
  const refresh = process.env.LEVELPLAY_REFRESH_TOKEN;
  if (!secret || !refresh) {
    warnings.push(
      "LevelPlay (Unity, Meta, InMobi): chýba LEVELPLAY_SECRET_KEY / LEVELPLAY_REFRESH_TOKEN v .env.local.",
    );
    return out;
  }
  try {
    const authRes = await fetch("https://platform.ironsrc.com/partners/publisher/auth", {
      headers: { secretkey: secret, refreshToken: refresh },
      cache: "no-store",
    });
    const tokenText = (await authRes.text()).trim().replace(/^"|"$/g, "");
    if (!authRes.ok || !tokenText) {
      warnings.push(`LevelPlay: prihlásenie zlyhalo (HTTP ${authRes.status}).`);
      return out;
    }
    const get = async (breakdowns: string) => {
      const params = new URLSearchParams({
        startDate: from,
        endDate: to,
        metrics: "revenue,impressions",
        breakdowns,
      });
      const r = await fetch(`https://platform.ironsrc.com/levelPlay/reporting/v1?${params}`, {
        headers: { Authorization: `Bearer ${tokenText}` },
        cache: "no-store",
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      return (Array.isArray(j?.data) ? j.data : []) as Record<string, unknown>[];
    };
    const [byDay, byNet] = await Promise.all([get("date"), get("adNetwork")]);
    for (const row of byDay) {
      const date = String(row.date ?? "").slice(0, 10);
      if (!date) continue;
      const prev = out.byDate.get(date) ?? { impressions: 0, revenue: 0 };
      out.byDate.set(date, {
        impressions: prev.impressions + (Number(row.impressions) || 0),
        revenue: prev.revenue + (Number(row.revenue) || 0),
      });
    }
    out.networks = byNet
      .map((row) => ({
        name: String(row.networkName ?? row.adNetwork ?? "?"),
        revenue: Number(row.revenue) || 0,
        impressions: Number(row.impressions) || 0,
      }))
      .filter((n) => n.revenue > 0 || n.impressions > 0)
      .sort((a, b) => b.revenue - a.revenue);
    return out;
  } catch (e) {
    warnings.push(`LevelPlay: ${e instanceof Error ? e.message : "chyba"}`);
    return out;
  }
}

// ---------------------------------------------------------------------------
// Predplatné a dary z Google Play.
//
// Google každý deň dopĺňa predajný prehľad sales/salesreport_YYYYMM.zip do
// úložiska vývojárskeho účtu (to isté, kde sú štatistiky inštalácií). Servisný
// účet tam má prístup cez právo „Zobraziť finančné údaje" v Play Console.
// Súbor vznikne až pri prvom predaji v mesiaci — kým nie je, je to 0.
//
// Suma = čo zaplatil zákazník (s DPH, pred poplatkom Google 15 %). CZK a PLN
// sa prepočítavajú pevným približným kurzom — na prehľad to stačí.
// ---------------------------------------------------------------------------

const PLAY_BUCKET = "pubsite_prod_5045207006246124506";
const EUR_RATE: Record<string, number> = { EUR: 1, CZK: 1 / 25, PLN: 1 / 4.3, USD: 1 / 1.08 };

type Purchases = {
  count: number;
  refunds: number;
  revenueEur: number;
  byKind: { name: string; count: number; revenueEur: number }[];
  byDate: Map<string, number>;
};

/** Rozbalí prvý súbor zo ZIPu (Google tam dáva jeden CSV). */
function unzipFirst(buf: Buffer): string {
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("neplatný ZIP");
  const cd = buf.readUInt32LE(eocd + 16);
  const method = buf.readUInt16LE(cd + 10);
  const compSize = buf.readUInt32LE(cd + 20);
  const local = buf.readUInt32LE(cd + 42);
  const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
  const data = buf.subarray(start, start + compSize);
  const raw = method === 0 ? data : zlib.inflateRawSync(data);
  // Google CSV býva v UTF-16 alebo UTF-8 s BOM.
  if (raw[0] === 0xff && raw[1] === 0xfe) return raw.toString("utf16le").slice(1);
  return raw.toString("utf8").replace(/^﻿/, "");
}

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ",") {
      row.push(cell);
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      if (row.some((x) => x !== "")) rows.push(row);
      row = [];
      cell = "";
    } else cell += c;
  }
  row.push(cell);
  if (row.some((x) => x !== "")) rows.push(row);
  return rows;
}

async function loadPlaySales(from: string, to: string, warnings: string[]): Promise<Purchases> {
  const out: Purchases = { count: 0, refunds: 0, revenueEur: 0, byKind: [], byDate: new Map() };
  const token = await googleToken("https://www.googleapis.com/auth/devstorage.read_only");
  if (!token) return out;

  const months: string[] = [];
  const d = new Date(`${from.slice(0, 7)}-01T00:00:00Z`);
  while (d.toISOString().slice(0, 7) <= to.slice(0, 7)) {
    months.push(d.toISOString().slice(0, 7).replace("-", ""));
    d.setUTCMonth(d.getUTCMonth() + 1);
  }

  const kinds = new Map<string, { count: number; revenueEur: number }>();
  const unknownCur = new Set<string>();
  for (const m of months) {
    try {
      const res = await fetch(
        `https://storage.googleapis.com/storage/v1/b/${PLAY_BUCKET}/o/${encodeURIComponent(`sales/salesreport_${m}.zip`)}?alt=media`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      if (res.status === 404) continue; // v tom mesiaci ešte nebol predaj
      if (!res.ok) {
        warnings.push(`Play predaje ${m}: HTTP ${res.status}`);
        continue;
      }
      const rows = parseCsv(unzipFirst(Buffer.from(await res.arrayBuffer())));
      const head = rows[0] ?? [];
      const col = (name: string) => head.findIndex((h) => h.trim().toLowerCase() === name);
      const iDate = col("order charged date");
      const iStatus = col("financial status");
      const iSku = col("sku id");
      const iCur = col("currency of sale");
      const iAmount = col("charged amount");
      if ([iDate, iStatus, iSku, iCur, iAmount].some((i) => i < 0)) {
        warnings.push(`Play predaje ${m}: neznámy formát prehľadu.`);
        continue;
      }
      for (const r of rows.slice(1)) {
        const date = r[iDate];
        if (!date || date < from || date > to) continue;
        const status = (r[iStatus] ?? "").toLowerCase();
        const refund = status.includes("refund");
        if (!refund && !status.includes("charged")) continue;
        const cur = r[iCur];
        const rate = EUR_RATE[cur];
        if (rate === undefined) unknownCur.add(cur);
        const eur = Math.abs(Number(String(r[iAmount]).replace(/,/g, "")) || 0) * (rate ?? 0);
        const sku = r[iSku] ?? "";
        const kind = sku.startsWith("cap_vip_") ? "Predplatné" : sku.startsWith("cap_dar_") ? "Dary" : sku;
        const k = kinds.get(kind) ?? { count: 0, revenueEur: 0 };
        if (refund) {
          out.refunds++;
          k.revenueEur -= eur;
          out.revenueEur -= eur;
          out.byDate.set(date, (out.byDate.get(date) ?? 0) - eur);
        } else {
          out.count++;
          k.count++;
          k.revenueEur += eur;
          out.revenueEur += eur;
          out.byDate.set(date, (out.byDate.get(date) ?? 0) + eur);
        }
        kinds.set(kind, k);
      }
    } catch (e) {
      warnings.push(`Play predaje ${m}: ${e instanceof Error ? e.message : "chyba"}`);
    }
  }
  if (unknownCur.size) warnings.push(`Play predaje: neznáma mena ${[...unknownCur].join(", ")} (nepočíta sa).`);
  out.byKind = [...kinds.entries()].map(([name, v]) => ({ name, ...v }));
  return out;
}

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  // Dátum bez času a v miestnom čase. `toISOString()` prepína do UTC a pri
  // večerných hodinách by posunul deň — z 14.–16. potom vyšli 4 dni.
  const iso = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
      d.getDate(),
    ).padStart(2, "0")}`;
  const atMidnight = (d: Date) =>
    new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const isDate = (v: string | null): v is string =>
    !!v && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v));

  // Buď vlastné obdobie (od–do), alebo počet dní dozadu.
  const rawFrom = searchParams.get("from");
  const rawTo = searchParams.get("to");

  let from: Date;
  let to: Date;

  if (isDate(rawFrom) && isDate(rawTo)) {
    const parse = (v: string) => {
      const [y, m, d] = v.split("-").map(Number);
      return new Date(y, m - 1, d);
    };
    from = parse(rawFrom);
    to = parse(rawTo);
    if (from > to) [from, to] = [to, from];
    // Dnešok ešte nie je uzavretý — GA4 by zaň vrátila neúplné čísla.
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    if (to > yesterday) to = yesterday;
    // Strop na rok, nech to Appodealu netrvá večnosť.
    const maxSpan = 365 * 24 * 3600 * 1000;
    if (to.getTime() - from.getTime() > maxSpan) {
      from = new Date(to.getTime() - maxSpan);
    }
  } else {
    const span = Math.min(Math.max(Number(searchParams.get("days")) || 28, 1), 90);
    to = new Date();
    to.setDate(to.getDate() - 1);
    from = new Date(to);
    from.setDate(from.getDate() - span + 1);
  }

  from = atMidnight(from);
  to = atMidnight(to);
  const days =
    Math.round((to.getTime() - from.getTime()) / (24 * 3600 * 1000)) + 1;

  const warnings: string[] = [];
  const [ga4, period, ads, lp, play] = await Promise.all([
    loadGa4(iso(from), iso(to), warnings),
    loadGa4Period(iso(from), iso(to), warnings),
    loadAppodeal(iso(from), iso(to), warnings),
    loadLevelPlay(iso(from), iso(to), warnings),
    loadPlaySales(iso(from), iso(to), warnings),
  ]);
  // App Store predaje cez API potrebujú kľúč App Store Connect s rolou Finance
  // (kľúč na overovanie nákupov na to nestačí).
  warnings.push("App Store: predplatné a dary z iPhonu zatiaľ nie sú napojené.");

  // „Etc/GMT-2" je pevný posun UTC+2 — nepreskakuje na zimný čas. Od konca
  // októbra by GA4 dni končili o hodinu inak než slovenské. Nech to vidno.
  if (period?.timeZone && !/Europe\//.test(period.timeZone)) {
    warnings.push(
      `GA4 počíta dni v pásme ${period.timeZone} (pevný posun, bez zimného času). V GA4 → Správa → Podrobnosti o vlastníctve sa dá prepnúť na Europe/Bratislava.`,
    );
  }

  // Play inštalácie sa neťahajú cez API — Google ich dáva ako mesačné CSV do
  // svojho úložiska a prístup k nemu sa po pridaní práva prepína s oneskorením.
  warnings.push("Play: inštalácie a odinštalovania zatiaľ nie sú napojené.");

  const dayList: Day[] = [];
  for (let i = 0; i < days; i++) {
    const d = new Date(from);
    d.setDate(d.getDate() + i);
    const date = iso(d);
    const g = ga4.get(date) ?? { activeUsers: 0, newUsers: 0, engagementSeconds: 0 };
    const ap = ads.get(date) ?? { impressions: 0, revenue: 0, ecpm: 0, ctr: 0 };
    const l = lp.byDate.get(date) ?? { impressions: 0, revenue: 0 };
    // Spolu = Appodeal + LevelPlay. eCPM/CTR ostávajú z Appodealu.
    const a = {
      ...ap,
      impressions: ap.impressions + l.impressions,
      revenue: ap.revenue + l.revenue,
      appodealRevenue: ap.revenue,
      levelplayRevenue: l.revenue,
    };
    dayList.push({
      date,
      activeUsers: g.activeUsers,
      newUsers: g.newUsers,
      returningUsers: Math.max(0, g.activeUsers - g.newUsers),
      avgSeconds: g.activeUsers > 0 ? g.engagementSeconds / g.activeUsers : 0,
      ...a,
      // Príjem na denného aktívneho používateľa — jediné číslo, ktoré spája
      // Appodeal s GA4. Bez aktívnych používateľov nemá zmysel.
      arpdau: g.activeUsers > 0 ? a.revenue / g.activeUsers : null,
    });
  }

  const sum = (pick: (d: Day) => number) =>
    dayList.reduce((acc, d) => acc + pick(d), 0);

  // Ľudia za obdobie berieme z celoobdobného dotazu (unikátni). Keby zlyhal,
  // radšej nič než súčet dní, ktorý by sa tváril ako počet ľudí.
  const users = period?.users ?? null;
  const newUsers = period?.newUsers ?? null;

  return NextResponse.json({
    ok: true,
    from: iso(from),
    to: iso(to),
    days: dayList,
    totals: {
      users,
      newUsers,
      // Kto bol aktívny v tomto období, ale appku používal už predtým.
      returningUsers:
        users !== null && newUsers !== null ? Math.max(0, users - newUsers) : null,
      // Priemer za deň — tu súčet dní dáva zmysel, lebo ho delíme počtom dní.
      avgActiveUsers: Math.round(sum((d) => d.activeUsers) / dayList.length),
      // Čas na jedného človeka ZA DEŇ. Za celé obdobie by rástol s dĺžkou
      // obdobia (90 dní by ukázalo trikrát viac než 28) a čísla by sa nedali
      // porovnať. Vážené počtom ľudí, nie priemer denných priemerov — inak by
      // jeden slabý deň s jedným dlho sediacim človekom pokrivil výsledok.
      avgSeconds:
        sum((d) => d.avgSeconds * d.activeUsers) /
        Math.max(1, sum((d) => d.activeUsers)),
      impressions: sum((d) => d.impressions),
      revenue: sum((d) => d.revenue),
      platforms: period?.platforms ?? [],
      // Výnos podľa zdroja: Appodeal + siete v LevelPlay (Unity, Meta, InMobi…).
      sources: [
        {
          name: "Appodeal",
          revenue: [...ads.values()].reduce((s, x) => s + x.revenue, 0),
          impressions: [...ads.values()].reduce((s, x) => s + x.impressions, 0),
        },
        ...lp.networks.map((n) => ({ ...n, name: `LevelPlay · ${n.name}` })),
      ],
      // Predplatné a dary (Google Play) — v eurách, s DPH, pred poplatkom Google.
      purchases: {
        count: play.count,
        refunds: play.refunds,
        revenueEur: play.revenueEur,
        byKind: play.byKind,
      },
    },
    warnings,
  });
}
