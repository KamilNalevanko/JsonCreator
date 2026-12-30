import { NextResponse, type NextRequest } from "next/server";

// Bezpečnosť lokálneho editora (API beží so service_role bez prihlásenia):
// 1) Odpovedá len na adresu localhost — nie z Wi-Fi siete (http://192.168…)
//    ani cez podvrhnutú doménu (DNS rebinding).
// 2) Zápis (POST/PATCH/DELETE…) len z vlastnej stránky editora — cudzia
//    webstránka otvorená v prehliadači nesmie potajomky poslať príkaz (CSRF).
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

export function proxy(req: NextRequest) {
  const host = req.headers.get("host") || "";
  if (!LOCAL_HOST.test(host)) {
    return new NextResponse("Editor je dostupný len na tomto počítači (http://localhost).", { status: 403 });
  }
  const method = req.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
    const site = req.headers.get("sec-fetch-site");
    if (site && site !== "same-origin" && site !== "none") {
      return NextResponse.json({ ok: false, error: "Požiadavka z cudzej stránky bola zablokovaná." }, { status: 403 });
    }
    const origin = req.headers.get("origin");
    if (origin) {
      let oh = "";
      try {
        oh = new URL(origin).host;
      } catch {
        oh = "";
      }
      if (!LOCAL_HOST.test(oh)) {
        return NextResponse.json({ ok: false, error: "Požiadavka z cudzej stránky bola zablokovaná." }, { status: 403 });
      }
    }
  }
  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
