// ===========================================================================
// Edge Function: vip-verify
// Overí predplatné „CAP bez reklám" priamo u Google Play / Apple a vráti,
// či je aktívne a do kedy. Appka si podľa toho nastaví VIP — nedá sa to
// obísť úpravou appky ani zrušeným predplatným.
//
// Volá appka (verejný kľúč). Funkcia nič neukladá, len overuje.
//
// POST { platform: "android", productId, token }        (purchaseToken)
// POST { platform: "ios",     productId, transactionId }
// → { ok: true, active: boolean, expiresAt: ms | null, productId }
// → { ok: false, error } keď overenie nie je nastavené / zlyhalo
//   (appka vtedy ostane pri doterajšom stave, nikoho nezamkne)
//
// Secrets (spoločné pre funkcie projektu):
//   FIREBASE_SERVICE_ACCOUNT  — ten istý JSON ako pre push; jeho e-mail musí
//                              byť pozvaný v Play Console (Používatelia a
//                              povolenia → „Zobraziť finančné údaje" +
//                              „Spravovať objednávky a odbery") a v jeho
//                              Google Cloud projekte zapnuté
//                              „Google Play Android Developer API".
//   APPLE_IAP_KEY_ID, APPLE_IAP_ISSUER_ID, APPLE_IAP_PRIVATE_KEY (.p8 obsah)
//                              — App Store Connect → Users and Access →
//                              Integrations → In-App Purchase.
//
// Deploy:  supabase functions deploy vip-verify
// ===========================================================================

const PACKAGE = "com.tarbaj.cap";
const BUNDLE_ID = "com.tarbaj.cap";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}
const enc = (o: unknown) => b64url(new TextEncoder().encode(JSON.stringify(o)));

function pemBody(pem: string): Uint8Array {
  const body = pem.replace(/-----[^-]+-----/g, "").replace(/\s/g, "");
  return Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
}

function decodeJwsPayload(jws: string): Record<string, unknown> {
  const part = jws.split(".")[1] ?? "";
  const json = atob(part.replace(/-/g, "+").replace(/_/g, "/"));
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(json, (c) => c.charCodeAt(0))));
}

// ---- Google Play ----------------------------------------------------------
let googleToken: { token: string; exp: number } | null = null;

async function googleAccessToken(): Promise<string> {
  if (googleToken && Date.now() < googleToken.exp - 60_000) return googleToken.token;
  const raw = Deno.env.get("FIREBASE_SERVICE_ACCOUNT");
  if (!raw) throw new Error("FIREBASE_SERVICE_ACCOUNT chýba");
  const sa = JSON.parse(raw);
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${enc({ alg: "RS256", typ: "JWT" })}.${enc({
    iss: sa.client_email,
    scope: "https://www.googleapis.com/auth/androidpublisher",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  })}`;
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemBody(sa.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned));
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${unsigned}.${b64url(new Uint8Array(sig))}`,
  });
  const j = await res.json();
  if (!j.access_token) throw new Error(`Google token: ${JSON.stringify(j).slice(0, 200)}`);
  googleToken = { token: j.access_token, exp: Date.now() + (j.expires_in ?? 3600) * 1000 };
  return googleToken.token;
}

async function verifyAndroid(productId: string, token: string) {
  const at = await googleAccessToken();
  const url =
    `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PACKAGE}` +
    `/purchases/subscriptionsv2/tokens/${encodeURIComponent(token)}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${at}` } });
  const j = await res.json();
  if (!res.ok) throw new Error(`Google ${res.status}: ${JSON.stringify(j).slice(0, 200)}`);
  // Zrušené predplatné (CANCELED) platí do konca zaplateného obdobia.
  const okStates = [
    "SUBSCRIPTION_STATE_ACTIVE",
    "SUBSCRIPTION_STATE_IN_GRACE_PERIOD",
    "SUBSCRIPTION_STATE_CANCELED",
  ];
  const items = (j.lineItems ?? []) as { productId?: string; expiryTime?: string }[];
  const item = items.find((i) => i.productId === productId) ?? items[0];
  const expiresAt = item?.expiryTime ? Date.parse(item.expiryTime) : null;
  const active = okStates.includes(j.subscriptionState) && expiresAt != null && expiresAt > Date.now();
  return { active, expiresAt, productId: item?.productId ?? productId };
}

// ---- Apple App Store Server API -------------------------------------------
async function appleJwt(): Promise<string> {
  const kid = Deno.env.get("APPLE_IAP_KEY_ID");
  const iss = Deno.env.get("APPLE_IAP_ISSUER_ID");
  const pem = Deno.env.get("APPLE_IAP_PRIVATE_KEY");
  if (!kid || !iss || !pem) throw new Error("APPLE_IAP_* secrets chýbajú");
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${enc({ alg: "ES256", kid, typ: "JWT" })}.${enc({
    iss,
    iat: now,
    exp: now + 1200,
    aud: "appstoreconnect-v1",
    bid: BUNDLE_ID,
  })}`;
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemBody(pem),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(unsigned));
  return `${unsigned}.${b64url(new Uint8Array(sig))}`;
}

async function verifyIos(productId: string, transactionId: string) {
  const jwt = await appleJwt();
  // Najprv ostrý server, pri neznámej transakcii testovací (sandbox/TestFlight).
  for (const host of ["api.storekit.itunes.apple.com", "api.storekit-sandbox.itunes.apple.com"]) {
    const res = await fetch(`https://${host}/inApps/v1/subscriptions/${encodeURIComponent(transactionId)}`, {
      headers: { Authorization: `Bearer ${jwt}` },
    });
    if (res.status === 404) continue;
    const j = await res.json();
    if (!res.ok) throw new Error(`Apple ${res.status}: ${JSON.stringify(j).slice(0, 200)}`);
    let best: { active: boolean; expiresAt: number | null; productId: string } = {
      active: false,
      expiresAt: null,
      productId,
    };
    for (const group of j.data ?? []) {
      for (const t of group.lastTransactions ?? []) {
        // 1 = aktívne, 4 = ochranná lehota (platba sa ešte skúša)
        const info = decodeJwsPayload(String(t.signedTransactionInfo ?? ""));
        const exp = Number(info.expiresDate ?? 0) || null;
        const active = (t.status === 1 || t.status === 4) && !info.revocationDate;
        if (active && (!best.active || (exp ?? 0) > (best.expiresAt ?? 0))) {
          best = { active, expiresAt: exp, productId: String(info.productId ?? productId) };
        } else if (!best.active && exp && exp > (best.expiresAt ?? 0)) {
          best = { active: false, expiresAt: exp, productId: String(info.productId ?? productId) };
        }
      }
    }
    return best;
  }
  return { active: false, expiresAt: null, productId };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") {
    return Response.json({ ok: false, error: "POST" }, { status: 405, headers: cors });
  }
  try {
    const body = await req.json().catch(() => ({}));
    const platform = String(body.platform ?? "");
    const productId = String(body.productId ?? "");
    if (!productId.startsWith("cap_vip_")) {
      return Response.json({ ok: false, error: "Neznámy produkt" }, { status: 400, headers: cors });
    }
    let result;
    if (platform === "android" && body.token) {
      result = await verifyAndroid(productId, String(body.token));
    } else if (platform === "ios" && body.transactionId) {
      result = await verifyIos(productId, String(body.transactionId));
    } else {
      return Response.json({ ok: false, error: "Chýba platform/token" }, { status: 400, headers: cors });
    }
    return Response.json({ ok: true, ...result }, { headers: cors });
  } catch (e) {
    // Nenastavené kľúče / výpadok obchodu → appka ostane pri svojom stave.
    return Response.json(
      { ok: false, error: e instanceof Error ? e.message : String(e) },
      { status: 503, headers: cors },
    );
  }
});
