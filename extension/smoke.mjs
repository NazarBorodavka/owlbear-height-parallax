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
    if (stamp.kind === "light") { lamps++; continue; }
    /* A wall built for the OTHER fog extension is as useless as a wall
     * on the wrong floor, so it goes the same way: deleted, and rebuilt
     * from the stored geometry in the format now wanted. This is what
     * makes the dropdown a switch rather than a reason to re-import.
     * An item from before the stamp carried a format is a Smoke one,
     * because that is all there was. */
    if ((stamp.for || "smoke") !== cfg.fogSystem) { remove.push(it.id); continue; }
    walls++;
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
/* ------------------------------------------------------------------ */
/* The official Dynamic Fog                                            */
/* ------------------------------------------------------------------ */
/* A different division of labour from Smoke's, not a different spelling
 * of it. Dynamic Fog derives its WALLS from the native Owlbear fog
 * shapes -- a PATH on the FOG layer, which is what the fog tool draws --
 * and it has a real lighting system of its own:
 *
 *   attenuationRadius  the reach, in scene units
 *   sourceRadius       how big the flame is, which softens its shadows
 *   falloff            0 a hard edge, 1 a blurred one
 *   inner/outerAngle   360/360 for a lamp, less for a cone
 *   lightType          PRIMARY or SECONDARY
 *
 * PRIMARY and SECONDARY are the reason this mode is worth having. From
 * its own documentation: "A primary light is a regular shadow casting
 * light that when visible will always cut away from the fog. A secondary
 * light however only affects fog that can be seen by a primary light."
 *
 * A token's vision is a primary light. A lamp is a secondary one. Which
 * means the rule this extension spent a shader implementing -- a lamp
 * lights its room only once somebody with vision can see it -- is a
 * single field here, done by the extension whose job it is, with no
 * occluder budget and no ray tracing. In this mode the light and its
 * occlusion are Dynamic Fog's work and only the flicker is ours.
 */
export const FOG_LIGHT_KEY = "rodeo.owlbear.dynamic-fog/light";
export const FOG_DOORS_KEY = "rodeo.owlbear.dynamic-fog/doors";

/* What marks an item as able to SEE, in each system. Smoke has a switch;
 * Dynamic Fog has a primary light. */
export function isVisionSource(item, fogSystem) {
  const md = (item && item.metadata) || {};
  if (fogSystem === "fog") {
    const l = md[FOG_LIGHT_KEY];
    return !!l && l.lightType !== "SECONDARY";
  }
  return md[SMOKE_VISION_KEY] === true;
}

/* The light a lamp should carry under Dynamic Fog. SECONDARY on purpose:
 * that is the field that makes it wait for somebody to be able to see
 * it. */
export function fogLightFor(spec, dpi, radiusMult = 1) {
  const cells = Number.isFinite(spec.range) && spec.range > 0 ? spec.range : 1;
  return {
    attenuationRadius: Math.max(1, cells * dpi * radiusMult),
    /* Not a point light. Read off a light Dynamic Fog's own panel made:
     * sourceRadius 25 on a 162-unit grid, which is about a sixth of a
     * cell. A flame with some size to it casts a soft-edged shadow
     * instead of a stencil. */
    sourceRadius: Math.max(1, dpi * 0.15),
    // Blurred rather than hard: a lamp with a crisp edge reads as a
    // painted circle, which is the same mistake the shader's falloff
    // made before it was smoothed.
    falloff: 0.5,
    innerAngle: 360,
    outerAngle: 360,
    /* THE FIELD THAT MAKES THIS MODE WORTH HAVING. "A secondary light
     * only effects fog that can be seen by a primary light" -- so the
     * lamp waits for somebody with vision to see it, decided by the
     * extension whose job it is.
     *
     * A token's own vision, as Dynamic Fog writes it, carries no
     * lightType at all, so absent is primary and this has to be stated
     * for a lamp. */
    lightType: "SECONDARY",
  };
}

export function planLampEmission(cfg, items, { lightKey, wallKey, dpi = 150,
                                               feetPerCell = 5,
                                               radiusMult = 1 }) {
  const active = activeFloorSlot(cfg.layers);
  const { emit } = cfg.lighting;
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
    const smoke = cfg.fogSystem !== "fog";

    if (on && smoke) {
      /* Smoke has no lamps, only vision -- so a lamp becomes a vision
       * source, in the shape read off a token Smoke had vision enabled
       * for. Every value a string, as Smoke writes them. */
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

    if (on && !smoke) {
      /* Dynamic Fog HAS lamps, so it gets a lamp: its own light, marked
       * secondary, which is the field that makes it wait until a token
       * with vision can see it. No shader of ours is involved in that
       * decision, and nothing is capped or approximated. */
      set[FOG_LIGHT_KEY] = fogLightFor(spec, dpi, radiusMult);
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

export function planTokenVision(cfg, items, { heightOf, lightKey }) {
  const slot = activeFloorSlot(cfg.layers);
  const activeHeight = slot === null ? null : cfg.layers[slot].heightCells;
  const smoke = cfg.fogSystem !== "fog";
  const updates = [];
  for (const it of items) {
    const md = it.metadata;
    if (!md) continue;
    /* A lamp is not a token, and planLampEmission already owns whether
     * it emits. Without this the two passes fight over the same keys. */
    if (lightKey && md[lightKey] !== undefined) continue;

    /* A floor's own height is what puts a token on it; a token above the
     * floor being shown is not hidden by 6.3's strict >, but it should
     * not be lighting the map either. */
    const onFloor = activeHeight !== null && heightOf(it) === activeHeight;
    const parked = md[VISION_OFF_KEY];
    const ours = parked !== undefined;

    if (smoke) {
      const has = md[SMOKE_VISION_KEY];
      if (has === undefined && !ours) continue;      // not a vision token
      if (onFloor && ours) {
        updates.push({ id: it.id, set: { [SMOKE_VISION_KEY]: true },
                       unset: [VISION_OFF_KEY] });
      } else if (!onFloor && has === true && !ours) {
        updates.push({ id: it.id,
                       set: { [SMOKE_VISION_KEY]: false, [VISION_OFF_KEY]: true },
                       unset: [] });
      }
      continue;
    }

    /* Dynamic Fog has no switch -- vision IS the light -- so the light
     * is taken away and PARKED under our own key, and handed back when
     * its floor comes up. Parking the value rather than reconstructing
     * one matters: the GM's range, angle and edge settings are in there
     * and must come back exactly as they were. */
    const light = md[FOG_LIGHT_KEY];
    if (light === undefined && !ours) continue;
    if (onFloor && ours) {
      updates.push({ id: it.id, set: { [FOG_LIGHT_KEY]: parked },
                     unset: [VISION_OFF_KEY] });
    } else if (!onFloor && light !== undefined && !ours) {
      updates.push({ id: it.id, set: { [VISION_OFF_KEY]: light },
                     unset: [FOG_LIGHT_KEY] });
    }
  }
  return updates;
}
