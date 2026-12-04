/* The save format, and nothing else.
 *
 * Deliberately free of any Owlbear import: this is the one part of the
 * extension that can be unit-tested without a browser, a scene or a VTT,
 * and HANDOFF 7 Phase 1 asks for exactly that ("verify: config survives a
 * reload"). main.js owns everything that touches OBR; this owns what the
 * bytes mean.
 *
 * HANDOFF 5 calls this "the actual save format - get this stable early".
 * Two consequences that are easy to miss and expensive to retrofit:
 *
 *  1. normaliseConfig() is applied on every READ, not just on write. A
 *     scene file can hold a config written by an older build, a newer
 *     build, a half-finished edit, or (once anyone hand-edits scene
 *     metadata, which is possible) outright garbage. The panel must come
 *     up in all of those cases, because a GM whose extension panel
 *     refuses to render has no way to fix the data that broke it.
 *
 *  2. Unknown keys are PRESERVED, at both the top level and per layer.
 *     A scene opened in a newer build and then saved by this one would
 *     otherwise silently delete whatever that build added. Round-tripping
 *     data you do not understand costs one spread and is the difference
 *     between a forward-compatible save format and a destructive one.
 */

export const NAMESPACE = "com.candlewickstudio.heightlayers";
export const CONFIG_KEY = `${NAMESPACE}/config`;
export const HEIGHT_KEY = `${NAMESPACE}/heightCells`;
/* Binds an item to a layer SLOT, as opposed to a height.
 *
 * Height says where something sits; membership says which floor it
 * belongs to, and therefore that it should disappear when that floor is
 * switched off. They are different questions and conflating them gets
 * both wrong: a mini standing on a roof has the roof's height but is not
 * part of the roof, and should stay visible when the roof is hidden
 * (HANDOFF 6.3). A floor's ARTWORK is part of it and should not.
 *
 * Value: the slot index, 0-4. */
export const MEMBER_KEY = `${NAMESPACE}/layerMember`;

/* Stamped on every Wall item this extension generates from an import, so
 * a re-import can replace exactly what it created last time and nothing
 * the GM drew by hand. Value: { layer: <slot index>, source: <filename> }. */
export const WALL_KEY = `${NAMESPACE}/importedWall`;
/* Stamped on fog regions this extension generates, so they can be
 * replaced or cleared without touching fog the GM drew by hand. */
export const FOG_KEY = `${NAMESPACE}/generatedFog`;
/* A lamp's own brightness, reach and colour, as the map file gave them.
 *
 * Kept on the marker rather than only in the config so that a GM who
 * drags a lamp somewhere better keeps its settings, and so the glow can
 * be drawn from the item that is actually in the scene instead of from a
 * list that may have moved on. Value:
 * { range: <cells>, intensity: <as the file gave it>, color: <hex|null> }. */
export const LIGHT_KEY = `${NAMESPACE}/light`;

/* Read-only, and only ever read: the sibling token tracker's own keys.
 * HANDOFF 4.2 allows reading them and forbids writing them. They are
 * listed here so that every reference to that extension's namespace in
 * this codebase is in one place and can be checked at a glance against
 * the "never write" rule. */
export const TRACKER_RECT_KEY = "com.physicaltokentracker/projectorRect";

export const LAYER_SLOTS = 5;          // HANDOFF 6.1: "up to 5 height layers"
export const HEIGHT_STEP = 0.5;        // HANDOFF 6.1: 0.5-cell increments
export const HEIGHT_MAX = 20;          // an absolute backstop only; the cap
                                       // that actually matters is derived per
                                       // scene from the viewpoint height --
                                       // see maxUsefulHeightCells().

/* How close a layer may get to the viewpoint before its displacement
 * stops being a parallax cue and starts being a smear. The displacement
 * factor is h/(H-h), so it passes 1.0 (a layer displaced by its own
 * distance from the nadir) at h = H/2 and runs away from there. 0.4 keeps
 * the worst layer under a 2/3 displacement, which still reads as height
 * without the far side of the map sliding out of the projected image. */
export const HEIGHT_HEADROOM = 0.4;
export const SCHEMA_VERSION = 1;

/* How the projector is fed. This is not a cosmetic preference: it decides
 * where the parallax radiates from.
 *
 *  "synced" - THE SETUP THIS PROJECT USES. The projector is a second
 *      Owlbear client joined to the room as a player, with no usable UI
 *      of its own; the laptop drives what it shows through Owlbear's Sync
 *      View. Two states follow, and both are handled here rather than
 *      made the GM's problem:
 *
 *        while Sync View is ON  - the projector shows exactly this view,
 *            so the projected rectangle IS this client's viewport, read
 *            live. No calibration, and nothing can go stale.
 *        while Sync View is OFF - the projector is parked on whatever it
 *            was last shown, and this client may have panned away. The
 *            rectangle is then the one the token tracker extension
 *            captured at that transition.
 *
 *      That split is not an optimisation, it is a correctness
 *      requirement: the tracker writes `projectorRect` to scene metadata
 *      ONLY when Sync View turns off ("persisting at poll rate would be a
 *      scene write several times a second" -- its own comment). So while
 *      sync is live the stored rect is stale by design, and reading it
 *      instead of the viewport would centre the parallax on wherever the
 *      projector happened to be the last time sync ended.
 *
 *  "viewport" - the projector shows this screen directly (HDMI, desktop
 *      mirroring) with no second Owlbear client involved. Always this
 *      client's viewport.
 *
 *  "manual" - a rectangle the GM pins once, for when neither fits.
 */
export const PROJECTOR_SOURCES = ["synced", "viewport", "manual"];

/* WHICH FOG EXTENSION RUNS THE TABLE.
 *
 * Nothing in Owlbear is natively a wall or a light. The SDK exports
 * buildWall() and buildLight() and the host refuses both, so vision and
 * lighting belong to whichever fog extension is installed -- and the two
 * common ones are not alike. They are not two spellings of the same
 * thing; they are two different division of labour:
 *
 *   "smoke"  Smoke & Spectre reads its own vision lines: a CURVE on the
 *       POINTER layer carrying com.battle-system.smoke/* flags. It has
 *       no lighting system this extension can drive, so the light, its
 *       occlusion and the question of who can see it are all ours, done
 *       in a shader.
 *   "fog"    The official Dynamic Fog derives its walls from the NATIVE
 *       Owlbear fog shapes -- a PATH on the FOG layer -- and has a real
 *       lighting system of its own, including primary and secondary
 *       lights. A secondary light "only affects fog that can be seen by
 *       a primary light", which is exactly the rule a lamp wants, done
 *       properly by the extension whose job it is. So in this mode the
 *       occlusion and the visibility are ITS work and only the flicker
 *       is ours.
 *
 * ONE OR THE OTHER, never both. There used to be a third choice that
 * produced both formats at once, and it was the worst of the three: two
 * sets of wall items created in two writes, arriving a frame or two
 * apart and sitting on the map out of step with each other, with every
 * floor switch deleting and rebuilding twice as much.
 */
export const FOG_SYSTEMS = ["smoke", "fog"];
export const FOG_FILLS = ["off", "map", "building"];

export function defaultLayer(i) {
  return {
    enabled: true,
    heightCells: null,          // null = this slot is unused
    hidesBelow: true,           // HANDOFF 6.3
    /* The geometry of this floor's walls, doors and windows, so they can
     * be DELETED when the floor is not being shown and rebuilt when it
     * is. Hiding them is not enough: Owlbear shows hidden items to the
     * GM at reduced opacity, so every floor's walls stayed on screen --
     * faintly, and in the wrong colour, because Smoke only draws the
     * ones it knows about. Compact on purpose: [kind, blocks, x0,y0,
     * x1,y1, ...]. A real floor is a dozen two-point segments. */
    geometry: [],
    label: `Layer ${i + 1}`,
    /* The fog colour to use while this floor is the one being shown --
     * earth for a cellar, slate for a roofed storey. Owlbear's fog is a
     * single colour with no texture (FogStyle is {color, strokeWidth}),
     * so this is as close to "the fog looks like earth" as its own fog
     * can get. Null means leave the scene's fog colour alone. */
    fogColor: null,
    /* This floor's lamps, so they can be deleted with the floor and
     * rebuilt when it comes back -- the same treatment its walls get,
     * and for the same reason. A lamp left behind lights a floor nobody
     * is looking at, and under Dynamic Fog it lit it through the walls
     * as well. [{ x, y, range, intensity, color }], in scene units
     * except `range`, which is in cells as the file gives it. */
    lights: [],
    /* Whether this floor's picture already has its lighting painted into
     * it, as the map file said. Decides whether this extension's lamps
     * are doing the lighting or fighting lighting that is already there,
     * and the import tunes itself accordingly -- see the note in
     * uvtt.mjs. null for a floor that did not come from a file that said.
     * `ambientLight` is the colour the flat render was lit with, which is
     * the right colour to dim towards. */
    bakedLighting: null,
    ambientLight: null,
    /* The name an import gave this floor's artwork, so the image can be
     * found and bound again later without the GM having to remember
     * which picture was which floor. Null for a layer that did not come
     * from an import. */
    artworkName: null,
  };
}

export function defaultConfig() {
  return {
    version: SCHEMA_VERSION,
    /* Off by default: it moves items continuously and polls the
     * viewport to do it, which is the one thing HANDOFF 4.3 asks this
     * extension not to do unasked. */
    parallax: false,
    /* Dungeon Alchemist's `closed` separates doors from windows -- a
     * closed portal renders as a door leaf, an open one as a window sill
     * -- but a door left open in Dungeon Alchemist would look the same
     * as a window from the file. Switch this off and every portal is
     * imported as a door, which is the old behaviour. */
    windowsFromOpenPortals: true,
    /* Reveals everything outside the shown floor's walls, so only the
     * rooms are left under fog for tokens to explore. Regenerated
     * whenever the floor changes. The scene's own `filled` setting is
     * never touched. */
    /* HOW MUCH OF THE MAP STARTS UNDER FOG.
     *
     *   "off"       none of it, and the scene's own fill is left off.
     *   "map"       all of it, through the scene's own fog fill, which
     *               is the ordinary way to run a fog extension.
     *   "building"  only the rooms. The shape is worked out from the
     *               shown floor's own walls and follows it as floors are
     *               switched, so the outdoors stays clear.
     *
     * Whether a token can then CLEAR it depends entirely on the fog
     * extension, and this is the one place the two differ in what is
     * possible rather than in how it is spelled. Dynamic Fog cuts fog
     * that comes into view, including a region drawn like this -- it is
     * its own documented workflow, since its walls come from fog shapes.
     * Smoke only clears the fog IT filled, so a region drawn here stays
     * put under Smoke and is a way to black out rooms deliberately
     * rather than fog of war. */
    fogFill: "off",
    fogSystem: "smoke",
    /* The lamps.
     *
     * Two separate things, because they fail in different ways and the
     * GM needs to be able to switch off either one:
     *
     *  `emit`  makes each lamp a vision source in whichever fog
     *      extension is selected, so it lights the map for real and is
     *      blocked by that extension's walls.
     *  `glow`  draws the warm flickering pool of light, as an EFFECT
     *      item with a shader. This one is ours end to end -- it casts
     *      the floor's own wall segments as shadows, so it is occluded
     *      correctly whatever the fog extension does with it.
     *
     * Both default off: an import should not change how the table looks
     * until it is asked to.
     */
    lighting: {
      emit: false,
      glow: false,
      /* Multipliers on what the map file said, so a whole scene can be
       * taken up or down without re-importing. Dungeon Alchemist writes
       * range in cells (2-4 is typical) and intensity on a scale of its
       * own (3-6 is typical). */
      brightness: 1,
      radius: 1,
      /* 0 is a steady lamp, 1 is a guttering candle. */
      flicker: 0.45,
      speed: 1,
      /* HOW DARK THE UNLIT FLOOR IS, and the single most important
       * setting here.
       *
       * A lamp drawn onto the map cannot make a room look lit, whatever
       * it is blended with: Dungeon Alchemist's artwork is already
       * rendered fully lit, so adding light to it only washes it towards
       * white. What reads as "lit by that lamp" is the CONTRAST -- the
       * floor away from it being dark.
       *
       * So the map is darkened first, and the lamps brighten their own
       * pools back out of it. 0 switches the darkening off and leaves
       * just a glow, which is what this looked like before. */
      ambient: 0.55,
      /* The colour the unlit floor takes. Cool, because warm lamplight
       * against a cool shadow is what makes either read as a colour at
       * all; a neutral grey shadow under a warm lamp just looks
       * underexposed. */
      ambientTint: "#1d2742",
      /* null means every lamp keeps the colour the file gave it, which
       * for Dungeon Alchemist is a warm candle white. */
      tint: null,
      /* Shadow-cast the shown floor's walls inside the glow. Off is
       * cheaper and still looks like light, just light that leaks. */
      shadows: true,
      /* Whether a window stops light the way it stops a thrown rock.
       *
       * It is a choice, not a fact. A window stops a person and does not
       * stop light, so a physically honest window would let the glow
       * through -- but a lamp indoors then spills its pool out across the
       * grass, which reads as a mistake rather than as light coming
       * through a window. Blocking is the default for that reason, and
       * it is a toggle because a lit window seen from outside at night is
       * worth having when that is the shot you want. */
      windowsBlockLight: true,
      /* Only light what somebody can actually see.
       *
       * Without this a lamp lights its room whether or not any token has
       * ever been in it, so an unexplored building glows room by room
       * through the fog and gives away its own floor plan. With it on, a
       * lamp waits until a token with vision has line of sight to it --
       * which is what Dynamic Fog calls a secondary light.
       *
       * LINE OF SIGHT ONLY, not range. A token's vision range governs
       * what that token reveals in the dark; a lit area is visible from
       * any distance as long as nothing stands in the way. You can see a
       * lit window from across a field. */
      seenOnly: true,
    },
    projector: {
      // A projector client following this view through Sync View is the
      // arrangement this project actually uses.
      source: "synced",
      manualRect: null,
      /* The pinhole the illusion is drawn for. DECIDED: the projector
       * itself, at the centre of its own projected rectangle -- so the
       * image is equally slightly wrong for everyone around the table
       * rather than right for one chair. HANDOFF 8 flags this number as
       * having no automatic source: unlike the tracker's play-area size
       * it cannot be derived from anything, so it is measured once with a
       * tape measure and typed in. */
      heightCm: 50,

      /* The physical size of one grid cell on the tabletop, in mm.
       *
       * This is the only way to put heightCm and a layer's height in the
       * same unit: a layer is "3 cells" tall and the projector is "50 cm"
       * up, and the ratio between them is what the whole parallax
       * calculation turns on. HANDOFF 4.4 says to take the cell size from
       * OBR.scene.grid and not to import the tracker project's "40mm
       * token base = 1 cell" -- but the grid API only knows the
       * IN-FICTION scale (a cell is 5 ft of dungeon), which says nothing
       * about how many millimetres of real table that cell covers once
       * the projector is zoomed. That number exists only as a measurement
       * of this table, so it is asked for here. 40 is a starting value to
       * be checked with a ruler, not a constant to trust. */
      cellMm: 40,
    },
    layers: Array.from({ length: LAYER_SLOTS }, (_, i) => defaultLayer(i)),
  };
}

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const bool = (v, d) => (typeof v === "boolean" ? v : d);

/* Snap to the nearest HEIGHT_STEP and clamp. HANDOFF 6.1: "validate input
 * to the nearest 0.5 in the UI layer; don't rely on users typing exact
 * multiples". Doing it here rather than in the UI means it also holds for
 * values that arrive from another client, an older build, or a hand edit.
 * Returns null for anything that is not a usable height, which is the
 * representation of "this slot is unused". */
export function snapHeight(v) {
  const n = num(typeof v === "string" ? parseFloat(v) : v);
  if (n === null) return null;
  const s = Math.round(n / HEIGHT_STEP) * HEIGHT_STEP;
  if (s < 0) return 0;
  if (s > HEIGHT_MAX) return HEIGHT_MAX;
  // Round-trip through a fixed number of decimals: 0.1 + 0.2 arithmetic
  // leaves heights like 2.5000000000000004, which compare unequal to a
  // typed 2.5 and would make the 6.3 predicate's strict > behave
  // differently for two heights a user considers identical.
  return Number(s.toFixed(1));
}

const HEX = /^#[0-9a-fA-F]{6}$/;

function normaliseRect(r) {
  if (!r || typeof r !== "object") return null;
  const x = num(r.x), y = num(r.y), w = num(r.w), h = num(r.h);
  if (x === null || y === null || w === null || h === null) return null;
  if (!(w > 0) || !(h > 0)) return null;
  return { x, y, w, h };
}

/* Clamped rather than rejected: a slider that arrives out of range
 * should land at the end of its travel, not reset the whole section. */
function normaliseLighting(raw, d) {
  const r = (raw && typeof raw === "object") ? raw : {};
  const { emit, glow, brightness, radius, flicker, speed, tint, shadows,
          ambient, ambientTint, windowsBlockLight, seenOnly, ...rest } = r;
  const span = (v, lo, hi, dflt) => {
    const n = num(v);
    if (n === null) return dflt;
    return Math.min(hi, Math.max(lo, Number(n.toFixed(3))));
  };
  return {
    ...rest,
    emit: bool(emit, d.emit),
    glow: bool(glow, d.glow),
    brightness: span(brightness, 0, 3, d.brightness),
    radius: span(radius, 0.1, 4, d.radius),
    flicker: span(flicker, 0, 1, d.flicker),
    speed: span(speed, 0.1, 5, d.speed),
    tint: typeof tint === "string" && HEX.test(tint) ? tint : null,
    shadows: bool(shadows, d.shadows),
    windowsBlockLight: bool(windowsBlockLight, d.windowsBlockLight),
    seenOnly: bool(seenOnly, d.seenOnly),
    ambient: span(ambient, 0, 0.9, d.ambient),
    ambientTint: typeof ambientTint === "string" && HEX.test(ambientTint)
      ? ambientTint : d.ambientTint,
  };
}

function normaliseLayer(raw, i) {
  const d = defaultLayer(i);
  if (!raw || typeof raw !== "object") return d;
  const { enabled, heightCells, hidesBelow, geometry, label, artworkName,
          fogColor, lights, bakedLighting, ambientLight, ...rest } = raw;
  return {
    ...rest,                                   // forward compatibility
    enabled: bool(enabled, d.enabled),
    heightCells: snapHeight(heightCells),
    hidesBelow: bool(hidesBelow, d.hidesBelow),
    geometry: Array.isArray(geometry)
      ? geometry.filter((g) => g && typeof g.kind === "string"
          && Array.isArray(g.p) && g.p.length >= 4
          && g.p.every((n) => Number.isFinite(n)))
      : [],
    lights: Array.isArray(lights)
      ? lights.filter((l) => l && Number.isFinite(l.x) && Number.isFinite(l.y))
          .map((l) => ({
            x: l.x, y: l.y,
            range: num(l.range) > 0 ? l.range : 1,
            intensity: num(l.intensity) > 0 ? l.intensity : 1,
            color: typeof l.color === "string" && l.color ? l.color : null,
          }))
      : [],
    bakedLighting: typeof bakedLighting === "boolean" ? bakedLighting : null,
    ambientLight: typeof ambientLight === "string" && /^[0-9a-fA-F]{6,8}$/.test(ambientLight)
      ? ambientLight : null,
    label: typeof label === "string" && label.trim() ? label : d.label,
    fogColor: typeof fogColor === "string" && HEX.test(fogColor) ? fogColor : null,
    artworkName: typeof artworkName === "string" && artworkName ? artworkName : null,
  };
}

export function normaliseConfig(raw) {
  const d = defaultConfig();
  if (!raw || typeof raw !== "object") return d;
  const { version, projector, layers, parallax,
          windowsFromOpenPortals, buildingFog, fogFill, lighting, fogSystem,
          ...rest } = raw;
  const p = (projector && typeof projector === "object") ? projector : {};
  const { source, useTrackerExtensionRect, manualRect, heightCm, cellMm,
          ...prest } = p;
  const hCm = num(heightCm);
  const cMm = num(cellMm);
  /* A config written before `source` existed only knew the tracker/manual
   * distinction, so it is read out of the old boolean rather than reset
   * to the new default -- otherwise opening an old scene would silently
   * move its nadir. */
  const src = PROJECTOR_SOURCES.includes(source)
    ? source
    // "tracker" was an earlier name for what is now "synced": the same
    // arrangement, before it was understood that the stored rect is only
    // correct while Sync View is off.
    : source === "tracker" ? "synced"
    : (useTrackerExtensionRect === false ? "manual"
       : useTrackerExtensionRect === true ? "synced"
       : d.projector.source);
  const list = Array.isArray(layers) ? layers : [];
  return {
    ...rest,
    // A version from the future is kept as-is rather than stamped down to
    // ours: this build has no idea what that scene means and must not
    // claim to have migrated it.
    version: num(version) !== null && version > SCHEMA_VERSION
      ? version : SCHEMA_VERSION,
    parallax: bool(parallax, d.parallax),
    windowsFromOpenPortals: bool(windowsFromOpenPortals, d.windowsFromOpenPortals),
    /* `buildingFog` was the boolean this replaces, and it meant exactly
     * what "building" now means -- so a scene written by that build is
     * read straight across rather than being reset to off. */
    fogFill: FOG_FILLS.includes(fogFill) ? fogFill
      : buildingFog === true ? "building"
      : d.fogFill,
    /* "both" was a real value once and is no longer; a scene carrying it
     * lands on Smoke, which is what it was doing most of anyway. */
    fogSystem: FOG_SYSTEMS.includes(fogSystem) ? fogSystem : d.fogSystem,
    lighting: normaliseLighting(lighting, d.lighting),
    projector: {
      ...prest,
      source: src,
      manualRect: normaliseRect(manualRect),
      heightCm: hCm !== null && hCm > 0 ? hCm : d.projector.heightCm,
      cellMm: cMm !== null && cMm > 0 ? cMm : d.projector.cellMm,
    },
    // Always exactly LAYER_SLOTS, whatever arrived. A missing slot gets a
    // default; extra slots are dropped, because the UI is a fixed strip
    // of five and a sixth would simply never be reachable.
    layers: Array.from({ length: LAYER_SLOTS },
                       (_, i) => normaliseLayer(list[i], i)),
  };
}

/* A slot counts as configured once it has a height. An enabled slot with
 * no height is not a layer, it is an empty row in the UI, and it must not
 * take part in any of the rules in 6.3 / 6.7. */
export function isConfigured(layer) {
  return !!layer && layer.heightCells !== null;
}

export function activeLayers(cfg) {
  return cfg.layers.filter((l) => isConfigured(l) && l.enabled);
}

/* ------------------------------------------------------------------ */
/* Derived viewpoint geometry                                          */
/* ------------------------------------------------------------------ */

/* The viewpoint height expressed in GRID CELLS, which is the unit every
 * layer height is in and therefore the only form in which the two can be
 * compared. Everything downstream -- the warning in the panel, the cap on
 * a layer height, the shader's H uniform -- wants this rather than the
 * centimetres the GM typed. */
export function viewpointHeightCells(cfg) {
  const { heightCm, cellMm } = cfg.projector;
  if (!(cellMm > 0) || !(heightCm > 0)) return null;
  return (heightCm * 10) / cellMm;
}

/* The tallest layer worth allowing in this scene. At a ceiling mount this
 * is far above anything anyone would build; at the 50cm pinhole this
 * project actually uses it lands around 5 cells, which is a real
 * constraint the GM needs to see rather than discover as a smeared roof. */
export function maxUsefulHeightCells(cfg) {
  const H = viewpointHeightCells(cfg);
  if (H === null) return HEIGHT_MAX;
  return Math.min(HEIGHT_MAX, Math.max(HEIGHT_STEP, snapHeight(H * HEIGHT_HEADROOM)));
}

/* How far a feature at this height is pushed outward, as a fraction of
 * its distance from the nadir: the h/(H-h) of HANDOFF 6.4, in cells.
 * Returns null when it cannot be computed, and Infinity is impossible --
 * forwardScale clamps -- but a value over ~1 means the layer is displaced
 * further than it is from the nadir, which is the practical definition of
 * "too tall for this projector height". */
export function displacementFactor(cfg, heightCells) {
  const H = viewpointHeightCells(cfg);
  if (H === null || !(heightCells > 0)) return 0;
  const h = Math.min(heightCells, H * 0.98);
  return h / (H - h);
}

/* The nadir: the point on the map directly below the projector.
 *
 * DECIDED: the centre of the projector's own viewport, so it moves with
 * the projected rectangle and needs no separate calibration of its own.
 * The rect comes from the token tracker extension when that is present
 * and has captured one, and from this extension's manual override
 * otherwise. Returns null when neither exists, which is a normal state --
 * the panel says so and nothing downstream may assume a nadir exists.
 */
/* `rects` is { viewport, tracker, syncActive } -- what this client can
 * currently see, measured elsewhere. Returns the rectangle with a
 * `source` saying which rule produced it, because the panel has to be
 * able to explain itself: "live, following this view" and "parked where
 * the projector was left" are very different situations to be in without
 * knowing it.
 */
export function effectiveRect(cfg, rects = {}) {
  const want = cfg.projector.source;
  const pick = (r, source) => {
    const n = normaliseRect(r);
    return n ? { ...n, source } : null;
  };
  if (want === "viewport") return pick(rects.viewport, "viewport");
  if (want === "synced") {
    // While sync is live the projector is this view, and the stored rect
    // is stale by design -- so the live reading wins, and there is no
    // fallback to the stale one if it cannot be measured.
    if (rects.syncActive) return pick(rects.viewport, "synced-live");
    return pick(rects.tracker, "synced-parked");
  }
  return pick(cfg.projector.manualRect, "manual");
}

export function nadirScene(cfg, rects = {}) {
  const r = effectiveRect(cfg, rects);
  return r ? { x: r.x + r.w / 2, y: r.y + r.h / 2 } : null;
}

/* An item's own height. HANDOFF 5: "absent or 0 = ground", and it is keyed
 * by the height VALUE, never by a layer index, so an item may legitimately
 * sit at a height that matches no configured slot. */
export function itemHeight(item) {
  const m = item && item.metadata ? item.metadata[HEIGHT_KEY] : undefined;
  const h = snapHeight(m);
  return h === null ? 0 : h;
}

/* True when this config and this item's metadata would both be written
 * entirely inside our own namespace. Used by the test suite as an
 * executable form of HANDOFF 4.2 rather than a promise in a comment. */
export function keysWritten(cfg) {
  return [CONFIG_KEY, HEIGHT_KEY, MEMBER_KEY, WALL_KEY, FOG_KEY, LIGHT_KEY];
}

/* Which layer slot an item is bound to, or null. */
export function itemLayerMember(item) {
  const m = item && item.metadata ? item.metadata[MEMBER_KEY] : undefined;
  if (typeof m !== "number" || !Number.isInteger(m)) return null;
  return m >= 0 && m < LAYER_SLOTS ? m : null;
}
