// ===========================================================================
// Edge Function: scheduled-push
// Odošle naplánované notifikácie, ktorých čas (send_at) už nastal.
// Beží každú minútu (pg_cron). Broadcast ide na topic `deals_<krajina>`,
// alebo — ak má riadok token — len na jedno zariadenie (test).
//
// Secrets (Supabase → Edge Functions → scheduled-push → Secrets):
//   FIREBASE_SERVICE_ACCOUNT = celý JSON service account kľúča
//   R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET
//     = úložisko letákov (naplánované zverejnenie letáku z editora)
//   (SUPABASE_URL a SUPABASE_SERVICE_ROLE_KEY sú dostupné automaticky)
//
// Deploy:  supabase functions deploy scheduled-push --no-verify-jwt
// ===========================================================================
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { AwsClient } from "https://esm.sh/aws4fetch@1.0.20";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const FIREBASE_SA = JSON.parse(Deno.env.get("FIREBASE_SERVICE_ACCOUNT")!);

const sb = createClient(SUPABASE_URL, SERVICE_ROLE);

function normalizeCountry(country: string): string {
  const c = (country || "").toLowerCase().trim();
  return c === "cz" ? "cs" : c;
}

// ---- FCM v1: OAuth access token zo service account (RS256 JWT) --------------
let cachedToken: { token: string; exp: number } | null = null;

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

async function importPrivateKey(pem: string): Promise<CryptoKey> {
  const body = pem
    .replace(/-----BEGIN PRIVATE KEY-----/, "")
    .replace(/-----END PRIVATE KEY-----/, "")
    .replace(/\s/g, "");
  const der = Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
  return crypto.subtle.importKey(
    "pkcs8",
    der,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

async function getAccessToken(): Promise<string> {
  if (cachedToken && Date.now() < cachedToken.exp - 60_000) {
    return cachedToken.token;
  }
  const now = Math.floor(Date.now() / 1000);
  const enc = (o: unknown) =>
    b64url(new TextEncoder().encode(JSON.stringify(o)));
  const unsigned =
    `${enc({ alg: "RS256", typ: "JWT" })}.${enc({
      iss: FIREBASE_SA.client_email,
      scope: "https://www.googleapis.com/auth/firebase.messaging",
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600,
    })}`;
  const key = await importPrivateKey(FIREBASE_SA.private_key);
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(unsigned),
  );
  const jwt = `${unsigned}.${b64url(new Uint8Array(sig))}`;
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body:
      `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${jwt}`,
  });
  const j = await res.json();
  cachedToken = {
    token: j.access_token,
    exp: Date.now() + (j.expires_in ?? 3600) * 1000,
  };
  return cachedToken.token;
}

// Recepty → kanál receptov, všetko ostatné → kanál oznamov (+ starý deals_X).
function audienceCondition(country: string, type?: string): string {
  const isRecipe = type === "recipe" || type === "catalog_recipe";
  const own = isRecipe ? `recipes_${country}` : `news_${country}`;
  return `'deals_${country}' in topics || '${own}' in topics`;
}

// Pošle jednu správu na topic ALEBO token. Vráti {ok, error?}.
async function sendFcm(
  target: { topic?: string; token?: string; condition?: string },
  title: string,
  body: string,
  data: Record<string, string>,
): Promise<{ ok: boolean; error?: string }> {
  const at = await getAccessToken();
  const message: Record<string, unknown> = {
    notification: { title, body },
    data,
    android: {
      priority: "HIGH",
      notification: { channel_id: "watchdog_alerts", sound: "default" },
    },
    apns: { payload: { aps: { sound: "default", badge: 1 } } },
  };
  if (target.token) message.token = target.token;
  else if (target.condition) message.condition = target.condition;
  else message.topic = target.topic;

  const res = await fetch(
    `https://fcm.googleapis.com/v1/projects/${FIREBASE_SA.project_id}/messages:send`,
    {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${at}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ message }),
    },
  );
  if (res.ok) return { ok: true };
  const txt = await res.text().catch(() => "");
  return { ok: false, error: `HTTP ${res.status}: ${txt.slice(0, 300)}` };
}

// Naplánovaný NOVÝ LETÁK (editor → /api/flyer-notify so sendAt): ide len
// zariadeniam, ktoré majú obchod zaškrtnutý (`watchdog_subscriptions.shops`),
// rovnako ako okamžité upozornenie z editora.
async function tokensForShop(country: string, shop: string): Promise<string[]> {
  const tokens: string[] = [];
  const pageSize = 1000;
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await sb
      .from("watchdog_subscriptions")
      .select("token")
      .eq("country", country)
      .filter("shops", "cs", JSON.stringify([shop])) // rovnaký filter ako editor (jsonb)
      .range(from, from + pageSize - 1);
    if (error) throw new Error(error.message);
    for (const r of data ?? []) if (r.token) tokens.push(String(r.token));
    if (!data || data.length < pageSize) break;
  }
  return [...new Set(tokens)];
}

async function sendToTokens(
  tokens: string[],
  title: string,
  body: string,
  data: Record<string, string>,
): Promise<{ ok: boolean; sent: number; error?: string }> {
  let sent = 0;
  let lastError = "";
  const PAR = 20;
  for (let i = 0; i < tokens.length; i += PAR) {
    const results = await Promise.all(
      tokens.slice(i, i + PAR).map((token) => sendFcm({ token }, title, body, data)),
    );
    for (const r of results) {
      if (r.ok) sent++;
      else lastError = r.error ?? "send failed";
    }
  }
  return {
    ok: tokens.length === 0 || sent > 0,
    sent,
    error: tokens.length === 0
      ? "Nikto nemá tento obchod zaškrtnutý."
      : sent < tokens.length
      ? `Odoslané ${sent}/${tokens.length}. ${lastError}`.slice(0, 500)
      : undefined,
  };
}

// ---- Naplánované zverejnenie letáku -----------------------------------------
// Editor nahrá strany na R2 hneď, ale leták dá do `scheduled` v index.json
// (appka číta len `flyers`). V čase upozornenia ho tu presunieme do `flyers`.
const R2 = {
  account: Deno.env.get("R2_ACCOUNT_ID") ?? "",
  key: Deno.env.get("R2_ACCESS_KEY_ID") ?? "",
  secret: Deno.env.get("R2_SECRET_ACCESS_KEY") ?? "",
  bucket: Deno.env.get("R2_BUCKET") || "cap-letaky",
};
const r2 = R2.account && R2.key && R2.secret
  ? new AwsClient({ accessKeyId: R2.key, secretAccessKey: R2.secret, service: "s3", region: "auto" })
  : null;
const r2Url = (path: string) =>
  `https://${R2.account}.r2.cloudflarestorage.com/${R2.bucket}/${path}`;

/** "published" | "missing" (leták medzitým zmazaný) | vyhodí chybu (skúsi sa o minútu). */
async function publishScheduledFlyer(country: string, shop: string, flyerId: string): Promise<"published" | "missing"> {
  if (!r2) throw new Error("Chýbajú R2 kľúče v Secrets funkcie scheduled-push.");
  const path = `letaky/${country}/${shop}/index.json`;
  const res = await r2.fetch(r2Url(path));
  if (res.status === 404) return "missing";
  if (!res.ok) throw new Error(`R2 čítanie ${res.status}`);
  const index = await res.json();
  const flyers: Record<string, unknown>[] = Array.isArray(index?.flyers) ? index.flyers : [];
  const scheduled: Record<string, unknown>[] = Array.isArray(index?.scheduled) ? index.scheduled : [];
  if (flyers.some((f) => f.id === flyerId)) return "published"; // už je zverejnený
  const entry = scheduled.find((f) => f.id === flyerId);
  if (!entry) return "missing";
  const rest = scheduled.filter((f) => f.id !== flyerId);
  const { publishAt: _p, ...clean } = entry;
  const next: Record<string, unknown> = {
    ...index,
    flyers: [{ ...clean, uploadedAt: new Date().toISOString() }, ...flyers],
  };
  if (rest.length) next.scheduled = rest;
  else delete next.scheduled;
  const put = await r2.fetch(r2Url(path), {
    method: "PUT",
    headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=300" },
    body: JSON.stringify(next, null, 2),
  });
  if (!put.ok) throw new Error(`R2 zápis ${put.status}`);
  return "published";
}

// deno-lint-ignore no-explicit-any
// Kto smie funkciu spustiť: cron (hlavička x-cap-cron = tajomstvo CRON_SECRET)
// alebo editor (tá istá hlavička, CRON_SECRET v .env.local). Verejný kľúč z appky nestačí — inak by ju
// mohol ktokoľvek spúšťať dookola. Bez nastaveného CRON_SECRET sa nekontroluje.
function authorized(req: Request): boolean {
  const secret = Deno.env.get("CRON_SECRET");
  if (!secret) return true;
  if (req.headers.get("x-cap-cron") === secret) return true;
  return req.headers.get("Authorization") === `Bearer ${SERVICE_ROLE}`;
}

Deno.serve(async (req) => {
  if (!authorized(req)) return new Response("unauthorized", { status: 401 });
  try {
    const nowIso = new Date().toISOString();
    const { data: due, error } = await sb
      .from("scheduled_notifications")
      .select("id,country,title,message,data,token,send_at")
      .eq("sent", false)
      .lte("send_at", nowIso)
      .order("send_at", { ascending: true })
      .limit(50);

    if (error) {
      return Response.json({ ok: false, error: error.message }, { status: 500 });
    }
    if (!due || due.length === 0) {
      return Response.json({ ok: true, sent: 0 });
    }

    let sent = 0;
    for (const row of due) {
      const country = normalizeCountry(row.country);
      const d = (row.data ?? {}) as Record<string, unknown>;
      const data: Record<string, string> = { country };
      for (const k of ["category", "subcategory", "placement", "product", "shop", "type", "recipeId", "msgId"]) {
        const v = d[k];
        if (v !== undefined && v !== null && String(v).trim() !== "") {
          data[k] = String(v);
        }
      }

      // Staršia appka je na `deals_X`; nová podľa prepínačov na `news_X` /
      // `recipes_X` (alebo `deals_X`, keď má zapnuté oboje). Každé zariadenie
      // je len v jednom z nich → nič nepríde dvakrát.
      const condition = audienceCondition(country, data.type);
      const target = row.token
        ? { token: String(row.token) }
        : { condition };
      const flyerShop = !row.token && data.type === "flyer" ? data.shop : "";

      // Naplánovaný leták: najprv ho zverejniť, až potom upozorniť.
      const flyerId = typeof d.flyerId === "string" ? d.flyerId : "";
      if (flyerShop && flyerId) {
        const flyerCountry = String(d.flyerCountry || (country === "cs" ? "cz" : country));
        let pub: "published" | "missing";
        try {
          pub = await publishScheduledFlyer(flyerCountry, flyerShop, flyerId);
        } catch (e) {
          // Nechá sa na ďalšiu minútu (sent ostáva false), chyba sa zapíše.
          await sb.from("scheduled_notifications").update({ error: `Zverejnenie letáku: ${String(e)}`.slice(0, 500) }).eq("id", row.id);
          continue;
        }
        if (pub === "missing") {
          await sb.from("scheduled_notifications").update({
            sent: true,
            sent_at: new Date().toISOString(),
            error: "Leták medzitým zmazaný — upozornenie sa neposlalo.",
          }).eq("id", row.id);
          continue;
        }
      }

      let result: { ok: boolean; error?: string };
      let flyerRecipients = 0;
      if (flyerShop) {
        const tokens = await tokensForShop(country, flyerShop);
        flyerRecipients = tokens.length;
        result = await sendToTokens(
          tokens,
          String(row.title ?? ""),
          String(row.message ?? ""),
          data,
        );
      } else {
        result = await sendFcm(
          target,
          String(row.title ?? ""),
          String(row.message ?? ""),
          data,
        );
      }

      await sb
        .from("scheduled_notifications")
        .update({
          sent: true,
          sent_at: new Date().toISOString(),
          error: result.ok ? null : result.error ?? "send failed",
        })
        .eq("id", row.id);

      // Záznam pre dohľadanie „prišlo/neprišlo" (7 dní; chyba záznamu nič nezhodí).
      try {
        await sb.from("push_log").insert({
          source: "scheduled",
          target: row.token
            ? "test zariadenie"
            : flyerShop
            ? `tokeny (${flyerShop}, ${flyerRecipients})`
            : condition,
          country,
          type: data.type ?? null,
          title: String(row.title ?? "").slice(0, 200),
          body: String(row.message ?? "").slice(0, 500),
          ok: result.ok,
          error: result.ok ? null : (result.error ?? "send failed").slice(0, 500),
        });
        await sb
          .from("push_log")
          .delete()
          .lt("created_at", new Date(Date.now() - 7 * 86_400_000).toISOString());
      } catch (_) {
        /* záznam je len pomôcka */
      }

      if (result.ok) sent++;
    }

    return Response.json({ ok: true, processed: due.length, sent });
  } catch (e) {
    return Response.json({ ok: false, error: String(e) }, { status: 500 });
  }
});
