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
 * walls and lamps in the scene.
 *
 * The LAMPS get the same treatment as the walls, and for a reason worth
 * stating: a lamp is a vision source, so a lamp left behind lights a
 * floor nobody is looking at. Switching it off per floor was not enough
 * either -- under Dynamic Fog the marker also has to stop existing,
 * because that extension reads its own walls and this one writes Smoke's,
 * so an orphaned lamp lit the whole building straight through every wall.
 * Delete and rebuild from the save format is the one approach that
 * leaves nothing behind to misbehave.
 */
export function planWallPresence(cfg, items, { wallKey }) {
  const active = activeFloorSlot(cfg.layers);
  const remove = [];
  let walls = 0;
  let lamps = 0;
  for (const it of items) {
    const stamp = it.metadata && it.metadata[wallKey];
    if (!stamp) continue;
    if (stamp.layer !== active) { remove.push(it.id); continue; }
    if (stamp.kind === "light") lamps++;
    else walls++;
  }
  const layer = active === null ? null : cfg.layers[active];
  const geometry = layer && Array.isArray(layer.geometry) ? layer.geometry : [];
  const lights = layer && Array.isArray(layer.lights) ? layer.lights : [];
  // Only build when the floor has none: rebuilding on every pass would
  // delete and recreate the same walls forever.
  return {
    remove,
    build: walls === 0 ? geometry : [],
    lights: lamps === 0 ? lights : [],
    slot: active,
  };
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
/* The rest of the shape, every value a STRING -- "30", "360". Not a
 * detail to normalise away: Smoke wrote them and Smoke parses them, and a
 * number where it expects a string is a format we invented. */
export const SMOKE_VISION_KEYS = {
  range: `${SMOKE_NS}/visionRange`,
  sourceRange: `${SMOKE_NS}/visionSourceRange`,
  fallOff: `${SMOKE_NS}/visionFallOff`,
  inAngle: `${SMOKE_NS}/visionInAngle`,
  outAngle: `${SMOKE_NS}/visionOutAngle`,
  dark: `${SMOKE_NS}/visionDark`,
};
/* The official Dynamic Fog extension's light, for a table running that
 * instead. An invisible circle carrying this key is a light source. */
export const FOG_LIGHT_KEY = "rodeo.owlbear.dynamic-fog/light";

/* Whether each lamp should currently be EMITTING, and in whose format.
 *
 * Separated from building the lamp because it has to be changeable
 * without rebuilding it. Emission is a switch in the panel, and a switch
 * whose effect only arrives on the next floor change is not a switch --
 * it reads as broken. So the marker carries only what it is (its reach,
 * brightness and colour) and this decides, every pass, what it does.
 *
 * It is also the one place that knows a lamp must stop emitting when its
 * floor is not the one being shown. The lamp is given its floor's height,
 * so planTokenVision already treats it exactly like a mini standing
 * there -- but only for Smoke. Dynamic Fog has no such switch, so for
 * that format the key is removed outright.
 */
export function planLampEmission(cfg, items, { lightKey, wallKey, dpi,
                                               feetPerCell = 5 }) {
  const active = activeFloorSlot(cfg.layers);
  const { emit } = cfg.lighting;
  const wantSmoke = cfg.fogSystem === "smoke" || cfg.fogSystem === "both";
  const wantFog = cfg.fogSystem === "fog" || cfg.fogSystem === "both";
  const updates = [];

  for (const it of items) {
    const md = it.metadata;
    if (!md || !md[lightKey]) continue;
    const st = md[wallKey];
    if (!st || st.kind !== "light") continue;

    const on = emit && st.layer === active;
    const spec = md[lightKey];
    const set = {};
    const unset = [];

    if (on && wantSmoke) {
      set[SMOKE_VISION_KEY] = true;
      set[SMOKE_VISION_KEYS.range] =
        String(Math.max(1, Math.round((spec.range || 1) * feetPerCell)));
      set[SMOKE_VISION_KEYS.sourceRange] = "0";
      set[SMOKE_VISION_KEYS.fallOff] = "0";
      set[SMOKE_VISION_KEYS.inAngle] = "360";
      set[SMOKE_VISION_KEYS.outAngle] = "360";
      set[SMOKE_VISION_KEYS.dark] = "0";
    } else {
      unset.push(SMOKE_VISION_KEY, ...Object.values(SMOKE_VISION_KEYS));
    }

    if (on && wantFog) {
      set[FOG_LIGHT_KEY] = {
        attenuationRadius: Math.max(1, (spec.range || 1) * dpi),
        sourceRadius: 0,
        falloff: 0.5,
        innerAngle: 360,
        outerAngle: 360,
        lightType: "SECONDARY",
      };
    } else {
      unset.push(FOG_LIGHT_KEY);
    }

    /* Only report a lamp whose metadata would actually change. Every
     * update is a scene write echoed to every client, and this runs on
     * the item-change path -- reporting no-ops would make dragging one
     * token rewrite every lamp in the building, forever. */
    const stale = unset.some((k) => k in md)
      || Object.entries(set).some(([k, v]) =>
           JSON.stringify(md[k]) !== JSON.stringify(v));
    if (stale) updates.push({ id: it.id, set, unset });
  }
  return updates;
}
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
