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

/* ------------------------------------------------------------------ */
/* Which floor's walls are live                                        */
/* ------------------------------------------------------------------ */
/* An import creates every floor's walls at once, and they all block
 * sight at once -- so standing on the ground floor you are blocked by
 * the walls of the storey above as well as your own. Nothing was
 * switching them, because Smoke's vision lines sit on the POINTER layer
 * and the visibility rule in visibility.mjs deliberately leaves that
 * alone.
 *
 * They cannot be switched with `visible` either: Smoke's own lines are
 * created invisible, so visibility is plainly not how it decides what
 * blocks. The flag that decides is its own `blocking`, and these are our
 * items, so setting it on them is ordinary housekeeping rather than
 * reaching into someone else's data.
 */

/* The floor being shown: the tallest layer that is switched on. That is
 * the same rule that decides which floor's ARTWORK is visible, so the
 * walls that block are always the walls of the floor you can see. */
export function activeFloorSlot(layers) {
  let best = null;
  layers.forEach((l, slot) => {
    if (!l || l.heightCells === null || !l.enabled) return;
    if (best === null || l.heightCells > layers[best].heightCells) best = slot;
  });
  return best;
}

/* Which floors' walls Smoke should be able to see AT ALL.
 *
 * Toggling `blocking` was not enough. Smoke draws a marker for every
 * door it knows about and a line for every vision line, whatever that
 * flag says -- so with three floors imported you get every floor's doors
 * and walls drawn over each other at once, which is what the GM was
 * looking at. Blocking controls passage, not whether Smoke considers the
 * thing to exist.
 *
 * So an inactive floor's walls have Smoke's keys REMOVED entirely. Smoke
 * then has nothing there: no marker, no line, no sight blocking. Our own
 * stamp stays on the item, carrying the intent, so turning the floor
 * back on restores exactly what was taken away.
 *
 * `blocks` is the wall's intent -- true for a wall, false for a door
 * imported open -- as opposed to whether it is live now. An import
 * written before that field existed has no intent recorded, so the first
 * pass takes the wall's current state as its intent and writes it down;
 * that is correct precisely because nothing has toggled it yet.
 */
/* Smoke's own vision lines live on the POINTER layer, and taking its
 * metadata off an item was not enough to stop it drawing one: the DOOR
 * markers went away, the white wall lines did not. The remaining
 * explanation that fits is that its wall drawing keys off the layer an
 * item sits on rather than off the metadata, so an inactive floor is
 * moved off POINTER as well. Both are our own items, and both are put
 * back exactly when the floor comes up again.
 */
export const ACTIVE_LAYER = "POINTER";
export const PARKED_LAYER = "DRAWING";

export function planWallActivation(cfg, items, { wallKey, keys }) {
  const active = activeFloorSlot(cfg.layers);
  const updates = [];
  for (const it of items) {
    const stamp = it.metadata && it.metadata[wallKey];
    if (!stamp || stamp.kind === "light") continue;   // lights follow the
    const md = it.metadata;                            // ordinary rule
    const known = md[keys.visionLine] === true;
    const want = stamp.layer === active;
    const intent = typeof stamp.blocks === "boolean"
      ? stamp.blocks
      : (typeof md[keys.blocking] === "boolean" ? md[keys.blocking] : true);
    const needsIntent = typeof stamp.blocks !== "boolean";
    const blockingWrong = want && md[keys.blocking] !== intent;
    const layerWrong = it.layer !== (want ? ACTIVE_LAYER : PARKED_LAYER);
    if (known === want && !needsIntent && !blockingWrong && !layerWrong) continue;
    updates.push({
      id: it.id, active: want, intent,
      isDoor: stamp.kind === "door", isWindow: stamp.kind === "window",
      layer: want ? ACTIVE_LAYER : PARKED_LAYER,
    });
  }
  return updates;
}
