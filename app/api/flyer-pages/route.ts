import { NextResponse } from "next/server";
import {
  deleteFlyerObjects,
  listFlyerObjects,
  putFlyerObject,
  readFlyerText,
  usingR2,
} from "../_lib/flyer-storage";
import {
  annotateKeepUntil,
  isFlyerDone,
  type FlyerEntry,
} from "../_lib/flyer-keep";

// ---------------------------------------------------------------------------
// Nahratie letáka na PREZERANIE v appke.
//
// PDF z tlačiarne má často ~100 MB (300 DPI, CMYK) — to sa na mobil sťahovať
// nedá. Preto tu PDF rozrežeme na JEDNOTLIVÉ STRANY ako JPEG v mobilnom
// rozlíšení (~1200 px), takže jedna strana má ~300 KB a appka sťahuje len tie
// strany, ktoré si používateľ naozaj pozrie.
//
// Uloženie (bucket cap-data, ten istý ako letákové JSON-y):
//   letaky/{krajina}/{obchod}/{flyerId}/p1.jpg, p2.jpg, ...
//   letaky/{krajina}/{obchod}/index.json   ← čo má appka zobraziť
//
// Endpoint je ÚPLNE oddelený od AI spracovania letáka — nič v ňom nemení.
// ---------------------------------------------------------------------------

export const maxDuration = 300;

// Šírka strany v pixeloch. 1600 px + kvalita 80 znesie poriadne priblíženie
// (drobné popisy pri cenách sú čitateľné) za cenu ~500 KB na stranu. Miesto
// aj prenos rieši Cloudflare R2, kde je prenos dát zadarmo.
const TARGET_WIDTH = 1600;
const JPEG_QUALITY = 80;
// Koľko letákov na obchod držíme (najnovší + staršie).
const MAX_FLYERS_PER_SHOP = 3;

const sanitize = (v: string) =>
  (v || "").toLowerCase().replace(/[^a-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");

export async function POST(req: Request) {
  try {
    const form = await req.formData();
    const file = form.get("file");
    const country = sanitize((form.get("country") || "").toString());
    const shop = sanitize((form.get("shop") || "").toString());
    const dateFrom = (form.get("date_from") || "").toString().trim();
    const dateTo = (form.get("date_to") || "").toString().trim();
    // Naplánované zverejnenie: strany sa nahrajú hneď, ale do appky (pole
    // `flyers` v indexe) leták pridá až Supabase funkcia scheduled-push v
    // zadaný čas. Dovtedy leží v `scheduled` — staršie appky ho nevidia.
    const publishAtRaw = (form.get("publish_at") || "").toString().trim();
    const publishAtDate = publishAtRaw ? new Date(publishAtRaw) : null;
    if (publishAtDate && Number.isNaN(publishAtDate.getTime())) {
      return NextResponse.json({ ok: false, error: "Neplatný čas nahratia letáka." }, { status: 400 });
    }
    const publishAt =
      publishAtDate && publishAtDate.getTime() > Date.now() + 60_000
        ? publishAtDate.toISOString()
        : null;

    if (!(file instanceof Blob)) {
      return NextResponse.json(
        { ok: false, error: "Chýba PDF súbor." },
        { status: 400 },
      );
    }
    if (!country || !["sk", "cz", "pl"].includes(country)) {
      return NextResponse.json(
        { ok: false, error: "Neplatná krajina (sk/cz/pl)." },
        { status: 400 },
      );
    }
    if (!shop) {
      return NextResponse.json(
        { ok: false, error: "Chýba obchod." },
        { status: 400 },
      );
    }
    // Dátumy sú povinné — appka podľa nich rozlišuje aktuálny a budúci leták
    // a po skončení akcie ho prestane zobrazovať.
    const isDate = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v);
    if (!isDate(dateFrom) || !isDate(dateTo)) {
      return NextResponse.json(
        { ok: false, error: "Zadaj platnosť letáka (od aj do)." },
        { status: 400 },
      );
    }
    if (dateTo < dateFrom) {
      return NextResponse.json(
        { ok: false, error: "Dátum „do\" je skôr ako „od\"." },
        { status: 400 },
      );
    }

    const base = `letaky/${country}/${shop}`;

    // Doterajší index načítame HNEĎ — kvôli kontrole duplicity a preto, aby
    // sme zbytočne nerenderovali 70 strán a až potom zistili problém.
    let existing: FlyerEntry[] = [];
    let scheduled: FlyerEntry[] = [];
    let oldText: string | null;
    try {
      oldText = await readFlyerText(`${base}/index.json`);
    } catch (err) {
      // Index sa nedá prečítať — NEpokračovať, inak by sme ho prepísali len
      // novým letákom a ostatné by z appky zmizli.
      const msg = err instanceof Error ? err.message : String(err);
      return NextResponse.json(
        { ok: false, error: `Zoznam letákov sa nedá načítať: ${msg}` },
        { status: 503 },
      );
    }
    try {
      if (oldText) {
        const parsed = JSON.parse(oldText);
        if (Array.isArray(parsed?.scheduled)) {
          scheduled = parsed.scheduled as FlyerEntry[];
        }
        if (Array.isArray(parsed?.flyers)) {
          existing = parsed.flyers as FlyerEntry[];
        } else if (parsed?.flyerId) {
          // starý formát (jeden leták) — prenesieme ho
          existing = [
            {
              id: String(parsed.flyerId),
              pages: Number(parsed.pages) || 0,
              dateFrom: parsed.dateFrom ?? null,
              dateTo: parsed.dateTo ?? null,
              uploadedAt: parsed.uploadedAt ?? "",
            },
          ];
        }
      }
    } catch {
      /* prvý leták pre tento obchod */
    }

    const duplicate = [...existing, ...scheduled].find(
      (f) => f.dateFrom === dateFrom && f.dateTo === dateTo,
    );
    if (duplicate) {
      return NextResponse.json(
        {
          ok: false,
          error:
            `Tento obchod už má leták s platnosťou ${dateFrom} – ${dateTo}. ` +
            `Zmaž ho alebo zadaj iné dátumy.`,
        },
        { status: 409 },
      );
    }

    const buffer = new Uint8Array(await file.arrayBuffer());
    const mupdf = (await import("mupdf")).default;
    const doc = mupdf.Document.openDocument(buffer, "application/pdf");
    const pageCount = doc.countPages();
    if (!pageCount) {
      return NextResponse.json(
        { ok: false, error: "PDF nemá žiadne strany." },
        { status: 400 },
      );
    }

    const flyerId = `${Date.now()}`;

    // Vyrenderuj a nahraj stranu po strane (nedržíme celé PDF v pamäti naraz).
    const uploaded: string[] = [];
    for (let i = 0; i < pageCount; i++) {
      const page = doc.loadPage(i);
      const bounds = page.getBounds();
      const widthPt = Math.abs(bounds[2] - bounds[0]) || 595;
      const scale = TARGET_WIDTH / widthPt;
      const pixmap = page.toPixmap(
        mupdf.Matrix.scale(scale, scale),
        mupdf.ColorSpace.DeviceRGB,
        false, // bez alfa (JPEG)
        true, // aj anotácie
      );
      const jpeg = pixmap.asJPEG(JPEG_QUALITY, false);
      pixmap.destroy();

      const path = `${base}/${flyerId}/p${i + 1}.jpg`;
      try {
        await putFlyerObject(path, Buffer.from(jpeg), "image/jpeg");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return NextResponse.json(
          { ok: false, error: `Strana ${i + 1}: ${msg}` },
          { status: 500 },
        );
      }
      uploaded.push(path);
    }

    const newEntry: FlyerEntry = {
      id: flyerId,
      pages: pageCount,
      dateFrom: dateFrom || null,
      dateTo: dateTo || null,
      uploadedAt: publishAt || new Date().toISOString(),
      ...(publishAt ? { publishAt } : {}),
    };
    if (publishAt) scheduled = [...scheduled.filter((f) => f.id !== flyerId), newEntry];
    const flyers: FlyerEntry[] = publishAt
      ? existing.filter((f) => f.id !== flyerId)
      : [newEntry, ...existing.filter((f) => f.id !== flyerId)];

    // Čo vyhodiť, keď je letákov priveľa.
    //
    // Predtým rozhodovalo POŘADIE NAHRATIA — vypadol ten najdlhšie nahratý.
    // Lenže letáky sa nahrávajú dopredu, takže „najdlhšie nahratý" býva práve
    // ten, ktorý dnes platí. Presne tak zmizol z Lidl CZ leták 17.–20. 9.:
    // nahratý skôr než neplatný 10.–13. 9., a pri pridaní dvoch nových
    // vypadol on, zatiaľ čo neplatný ostal.
    //
    // Teraz:
    //   1. platné a budúce letáky sa NIKDY automaticky nemažú
    //   2. vyhadzujú sa len neplatné, od najstaršieho konca platnosti
    //   3. ak je platných a budúcich viac než limit, nechajú sa všetky —
    //      radšej jeden leták navyše, než zmazať taký, čo ľudia práve čítajú
    //   4. neplatný leták, na ktorý ešte odkazuje produkt v akcii (keepUntil),
    //      sa berie ako platný — inak by zmizol preklik „Zobraziť v letáku"
    let keepWarning: string | null = null;
    try {
      await annotateKeepUntil(country, shop, flyers);
    } catch (err) {
      // Bez prehľadu o produktoch radšej nič neplatné nemažeme.
      keepWarning = err instanceof Error ? err.message : String(err);
      for (const f of flyers) {
        if (!f.keepUntil && f.dateTo) f.keepUntil = "9999-12-31";
      }
    }
    // Leták bez dátumu nevieme posúdiť — radšej ho berieme ako platný.
    const isExpired = (f: FlyerEntry) => isFlyerDone(f);

    const alive = flyers.filter((f) => !isExpired(f));
    const expired = flyers
      .filter(isExpired)
      // Najčerstvejšie neplatné dopredu — tie sa nechajú, ak ostane miesto.
      .sort((a, b) => (b.dateTo ?? "").localeCompare(a.dateTo ?? ""));

    const room = Math.max(0, MAX_FLYERS_PER_SHOP - alive.length);
    const keepExpired = expired.slice(0, room);
    const drop = expired.slice(room);

    // Zoradené pre index rovnako ako doteraz (najnovší nahratý prvý), nech sa
    // appke nič nemení.
    const keepIds = new Set([...alive, ...keepExpired].map((f) => f.id));
    const keep = flyers.filter((f) => keepIds.has(f.id));

    // Index — appka číta tento drobný súbor a podľa neho vie, čo zobraziť.
    const index = {
      // Dočasná poistka (9999) sa do indexu neukladá.
      flyers: keep.map((f) =>
        f.keepUntil === "9999-12-31" ? { ...f, keepUntil: undefined } : f,
      ),
      width: TARGET_WIDTH,
      ...(scheduled.length ? { scheduled } : {}),
    };
    try {
      await putFlyerObject(
        `${base}/index.json`,
        JSON.stringify(index, null, 2),
        "application/json",
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return NextResponse.json(
        { ok: false, error: `Index: ${msg}` },
        { status: 500 },
      );
    }

    // Prebytočné letáky zmaž až TERAZ — kým sa nový nenahral celý, staré
    // necháme na mieste, aby appka nikdy neostala bez letáka.
    let removed = 0;
    for (const f of drop) {
      const paths = await listFlyerObjects(`${base}/${f.id}`);
      removed += await deleteFlyerObjects(paths);
    }

    return NextResponse.json({
      ok: true,
      flyerId,
      publishAt,
      pages: pageCount,
      uploaded: uploaded.length,
      removedOldPages: removed,
      ...(keepWarning ? { warning: `Staré letáky neupratané: ${keepWarning}` } : {}),
      storage: usingR2 ? "r2" : "supabase",
    });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : "Neznáma chyba";
    return NextResponse.json({ ok: false, error: msg }, { status: 500 });
  }
}
