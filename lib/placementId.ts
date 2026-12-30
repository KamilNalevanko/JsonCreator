import hierarchy from "../assets/hierarchia.json";

// Niektoré zaradenia sú v DVOCH podkategóriách (mozzarella v mäkkých aj tvrdých
// syroch, chlieb v čerstvom aj balenom pečive, fazuľa v strukovinách aj zelenine…).
// Samotný kľúč zaradenia ich nerozlíši → AI/história dostanú „kľúč@podkategória".
// Predtým sa vždy vybrala posledná podkategória (čerstvý chlieb skončil v balenom
// pečive, sušená fazuľa v čerstvej zelenine).
type H = { "Kategória": string; "Podkategórie": { "Podkategória": string; "Zaradenia": { "Zaradenie": string }[] }[] }[];

const subsByKey = new Map<string, string[]>();
for (const c of hierarchy as H)
  for (const s of c["Podkategórie"])
    for (const z of s["Zaradenia"]) {
      const arr = subsByKey.get(z["Zaradenie"]) || [];
      arr.push(s["Podkategória"]);
      subsByKey.set(z["Zaradenie"], arr);
    }

export const AMBIGUOUS_PLACEMENTS = new Set(
  [...subsByKey.entries()].filter(([, subs]) => subs.length > 1).map(([k]) => k),
);

/** „mozarella" + „m_kk_a_taven_syry" → „mozarella@m_kk_a_taven_syry"; ostatné bez zmeny. */
export function placementId(placement: string, subcategory?: string): string {
  const p = placement || "";
  if (p && AMBIGUOUS_PLACEMENTS.has(p) && subcategory && !p.includes("@")) return `${p}@${subcategory}`;
  return p;
}

/** „mozarella@m_kk_a_taven_syry" → { placementKey: "mozarella", subcategoryKey: "m_kk_a_taven_syry" } */
export function splitPlacementId(pid: string): { placementKey: string; subcategoryKey: string } {
  const [placementKey, subcategoryKey = ""] = (pid || "").split("@");
  return { placementKey, subcategoryKey };
}
