/* Smoke & Spectre's elevation mapping.
 *
 * WHAT IT ACTUALLY IS, read out of a live scene rather than guessed:
 *
 *   scene metadata
 *     "com.battle-system.smoke/elevationMapping": [
 *       { "Points": [ {x,y}, {x,y}, ..., {x,y} ], "Depth": 1 },
 *       ...
 *     ]
 *
 * Capitalised field names, a closed polygon (the first point repeated at
 * the end), and a Depth of 1-5 matching the five buttons in its toolbar.
 * Regions at different depths may overlap -- a real scene had two doing
 * exactly that.
 *
 * THE THING THAT SHAPES EVERYTHING ELSE: vision lines carry no elevation
 * of their own. A wall is `isVisionLine` + `blocking` + `doubleSided`
 * and nothing more, across all 48 of them. So a floor's walls cannot be
 * tagged with a floor; elevation is purely these regions, and whatever
 * Smoke does with them it does geometrically.
 *
 * AND A WARNING THIS MODULE EXISTS TO HONOUR: this is the one place
 * where this extension writes a key belonging to another extension,
 * which HANDOFF 6.7.2 says not to do. The mitigation is that it never
 * destroys: whatever is already there is kept, the previous value is
 * copied into this extension's own namespace first, and a restore puts
 * it back exactly.
 */
export const SMOKE_NS = "com.battle-system.smoke";
export const SMOKE_ELEVATION_KEY = `${SMOKE_NS}/elevationMapping`;
export const SMOKE_BACKUP_KEY = "com.candlewickstudio.heightlayers/smokeElevationBackup";

/* Smoke numbers its elevation layers from 1; this extension numbers its
 * slots from 0. That off-by-one is the whole of HANDOFF 6.7.1's "keep a
 * parallel numbering", finally made mechanical. */
export const depthForSlot = (slot) => slot + 1;

const closed = (pts) => {
  const first = pts[0];
  const last = pts[pts.length - 1];
  return (first.x === last.x && first.y === last.y) ? pts : [...pts, { ...first }];
};

/* A rectangular region per configured layer, covering the map.
 *
 * Dungeon Alchemist's floors all occupy the same footprint -- they are
 * storeys of one building, not different areas of one map -- so every
 * region is the same rectangle at a different depth. Whether Smoke reads
 * that as "the whole map exists at five depths" or as "the last one
 * wins" is not something its behaviour tells you from outside, which is
 * why this is offered as an explicit action rather than done during an
 * import, and why the regions are left reshapeable in Smoke's own editor.
 */
export function regionsForLayers(layers, rect) {
  if (!rect || !(rect.w > 0) || !(rect.h > 0)) return [];
  const out = [];
  layers.forEach((l, slot) => {
    if (!l || l.heightCells === null) return;
    out.push({
      Points: closed([
        { x: rect.x, y: rect.y },
        { x: rect.x + rect.w, y: rect.y },
        { x: rect.x + rect.w, y: rect.y + rect.h },
        { x: rect.x, y: rect.y + rect.h },
      ]),
      Depth: depthForSlot(slot),
    });
  });
  return out;
}

const isRegion = (r) => !!r && Array.isArray(r.Points) && r.Points.length >= 3
  && typeof r.Depth === "number";

export function readRegions(sceneMetadata) {
  const raw = sceneMetadata ? sceneMetadata[SMOKE_ELEVATION_KEY] : null;
  return Array.isArray(raw) ? raw.filter(isRegion) : [];
}

/* Added to what is already there, never over it. Two regions with the
 * same depth and the same outline are the same region, so re-running is
 * idempotent instead of piling up duplicates. */
export function mergeRegions(existing, added) {
  const key = (r) => `${r.Depth}:${r.Points.map((p) =>
    `${Math.round(p.x)},${Math.round(p.y)}`).join(" ")}`;
  const seen = new Set(existing.map(key));
  return [...existing, ...added.filter((r) => !seen.has(key(r)))];
}
