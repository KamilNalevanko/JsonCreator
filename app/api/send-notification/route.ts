import { NextResponse } from "next/server";
import { cert, getApps, initializeApp, type App } from "firebase-admin/app";
import { getMessaging } from "firebase-admin/messaging";
import { logPush } from "../_lib/push-log";

// ---------------------------------------------------------------------------
// Push notifikácie zákazníkom (broadcast) cez Firebase Cloud Messaging.
//
// Appka sa prihlasuje na topic `deals_<krajina>`, kde krajina = normalizeCountryCode
// v appke (sk / cs / pl). Editor používa pre Česko kód "cz" → mapujeme na "cs",
// aby topic sedel s tým, na ktorý je appka prihlásená.
//
// Potrebné: v `.env.local` nastav FIREBASE_SERVICE_ACCOUNT = celý JSON service
// account kľúča (Firebase konzola → Project settings → Service accounts →
// Generate new private key). Kľúč zostáva LEN lokálne (editor sa nenasadzuje).
// ---------------------------------------------------------------------------

function getAdminApp(): App {
  const existing = getApps();
  if (existing.length) return existing[0];
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) {
    throw new Error(
      "Chýba FIREBASE_SERVICE_ACCOUNT v .env.local (JSON service account kľúča).",
    );
  }
  const serviceAccount = JSON.parse(raw);
  return initializeApp({ credential: cert(serviceAccount) });
}

function normalizeCountry(country: string): string {
  const c = country.toLowerCase().trim();
  return c === "cz" ? "cs" : c;
}

export async function POST(req: Request) {
  // Pre záznam aj pri chybe.
  let logInfo: { target: string; country: string; type?: string; title: string; body: string } | null = null;
  try {
    const body = await req.json().catch(() => ({}));
    const country = (body?.country || "").toString().toLowerCase().trim();
    const title = (body?.title || "").toString().trim();
    const message = (body?.message || body?.body || "").toString().trim();
    // Testovací režim: ak je zadaný device token, notifikácia ide LEN na toto
    // jedno zariadenie (napr. tvoj telefón), nie na broadcast topic všetkým.
    const deviceToken = (body?.token || "").toString().trim();

    if (!country || !["sk", "cz", "pl", "cs"].includes(country)) {
      return NextResponse.json(
        { ok: false, error: "Neplatná krajina. Použi sk/cz/pl." },
        { status: 400 },
      );
    }
    if (!title && !message) {
      return NextResponse.json(
        { ok: false, error: "Chýba titul aj text správy." },
        { status: 400 },
      );
    }

    // Voliteľné data: deep-link cieľ (category/subcategory/placement/product/shop)
    // ALEBO recept (type=recipe, recipe=celý text, recipeId). Appka podľa `type`
    // rozpozná recept a uloží ho do obálky.
    const data: Record<string, string> = { country: normalizeCountry(country) };
    for (const k of [
      "category",
      "subcategory",
      "placement",
      "product",
      "shop",
      "type",
      "recipe",
      "recipeId",
    ]) {
      const v = body?.[k];
      if (v !== undefined && v !== null && v.toString().trim() !== "") {
        data[k] = v.toString();
      }
    }

    // Staršia appka je na `deals_X`; nová podľa prepínačov v Nastaveniach na
    // `news_X` / `recipes_X` (alebo `deals_X`, keď má zapnuté oboje).
    // Každé zariadenie je len v jednom z nich → nič nepríde dvakrát.
    const cc = normalizeCountry(country);
    const isRecipe = data.type === "recipe" || data.type === "catalog_recipe";
    const topic = `'deals_${cc}' in topics || '${isRecipe ? "recipes" : "news"}_${cc}' in topics`;
    logInfo = {
      target: deviceToken ? "test zariadenie" : topic,
      country: normalizeCountry(country),
      type: data.type,
      title,
      body: message,
    };
    const messaging = getMessaging(getAdminApp());

    // Spoločná časť správy; cieľ (token vs topic) sa líši.
    const common = {
      notification: { title, body: message },
      data,
      android: {
        priority: "high" as const,
        notification: { channelId: "watchdog_alerts", sound: "default" },
      },
      apns: {
        payload: { aps: { sound: "default", badge: 1 } },
      },
    };

    if (deviceToken) {
      // TEST: len na jedno zariadenie.
      const id = await messaging.send({ token: deviceToken, ...common });
      await logPush({ source: "editor", ...logInfo, ok: true, message_id: id });
      return NextResponse.json({ ok: true, target: "device", test: true, id });
    }

    // OSTRO: broadcast na topic všetkým používateľom danej krajiny.
    const id = await messaging.send({ condition: topic, ...common });
    await logPush({ source: "editor", ...logInfo, ok: true, message_id: id });
    return NextResponse.json({ ok: true, target: "topic", topic, id });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : "Neznáma chyba";
    if (logInfo) await logPush({ source: "editor", ...logInfo, ok: false, error: msg });
    return NextResponse.json({ ok: false, error: msg }, { status: 500 });
  }
}
