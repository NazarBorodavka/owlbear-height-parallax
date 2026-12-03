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

/* Which floors' walls should EXIST.
 *
 * Hiding them was not enough and neither was stripping Smoke's metadata.
 * Owlbear shows hidden items to the GM at reduced opacity, so every
 * floor's wall lines stayed on screen whatever the metadata said --
 * faintly, and in a different colour from Smoke's own, because Smoke
 * draws the ones it knows about and the rest were just ghosted curves.
 * The door markers DID follow the metadata, which is why doors looked
 * fixed and walls did not.
 *
 * So a floor that is not being shown has its walls deleted outright, and
 * they are rebuilt from the geometry kept in the save format when it
 * comes back. Nothing to cache, nothing to ghost.
 */
export const ACTIVE_LAYER = "POINTER";

/* What to delete and what to build, to leave exactly the shown floor's
 * walls in the scene. */
export function planWallPresence(cfg, items, { wallKey }) {
  const active = activeFloorSlot(cfg.layers);
  const remove = [];
  let present = 0;
  for (const it of items) {
    const stamp = it.metadata && it.metadata[wallKey];
    if (!stamp || stamp.kind === "light") continue;
    if (stamp.layer === active) present++;
    else remove.push(it.id);
  }
  const layer = active === null ? null : cfg.layers[active];
  const geometry = layer && Array.isArray(layer.geometry) ? layer.geometry : [];
  // Only build when the floor has none: rebuilding on every pass would
  // delete and recreate the same walls forever.
  const build = present === 0 ? geometry : [];
  return { remove, build, slot: active };
}

/* [x0,y0,x1,y1,...] back to points. */
export const geometryPoints = (g) => {
  const out = [];
  for (let i = 0; i + 1 < g.p.length; i += 2) out.push({ x: g.p[i], y: g.p[i + 1] });
  return out;
};

/* ------------------------------------------------------------------ */
/* Token vision                                                        */
/* ------------------------------------------------------------------ */
/* A token on another floor still lit the map through it. Hiding the
 * token is not enough -- Smoke gives vision to anything flagged for it,
 * seen or not -- so a mini left on the ground floor kept revealing the
 * ground floor while the storey above was being played on.
 *
 * Smoke's own switch, read off a token it had vision enabled for:
 *
 *   com.battle-system.smoke/hasVision        true
 *   com.battle-system.smoke/visionRange      "30"   (strings, not numbers)
 *   com.battle-system.smoke/visionSourceRange, visionFallOff,
 *   visionInAngle, visionOutAngle, visionDark
 *
 * Only `hasVision` is touched. The range and the angles are the GM's
 * settings and are left exactly as they are, so nothing has to be put
 * back except the switch itself.
 */
export const SMOKE_VISION_KEY = `${SMOKE_NS}/hasVision`;
/* Our own mark, so only vision THIS turned off is turned back on. A
 * token the GM gave no vision to must not acquire it by standing on the
 * right floor. */
export const VISION_OFF_KEY = "com.candlewickstudio.heightlayers/visionOffByFloor";

export function planTokenVision(cfg, items, { heightOf }) {
  const slot = activeFloorSlot(cfg.layers);
  const activeHeight = slot === null ? null : cfg.layers[slot].heightCells;
  const updates = [];
  for (const it of items) {
    const md = it.metadata;
    if (!md) continue;
    const ours = md[VISION_OFF_KEY] === true;
    const has = md[SMOKE_VISION_KEY];
    if (has === undefined && !ours) continue;        // not a vision token
    // A floor's own height is what puts a token on it; a token above the
    // floor being shown is not hidden by 6.3's strict >, but it should
    // not be lighting the map either.
    const onFloor = activeHeight !== null && heightOf(it) === activeHeight;
    if (onFloor && ours) {
      updates.push({ id: it.id, hasVision: true, restoring: true });
    } else if (!onFloor && has === true && !ours) {
      updates.push({ id: it.id, hasVision: false, restoring: false });
    }
  }
  return updates;
}
