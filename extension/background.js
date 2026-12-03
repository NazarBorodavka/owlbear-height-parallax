/* The only thing in this extension that renders continuously.
 *
 * WHY A BACKGROUND PAGE. The glow is an EFFECT item, and an effect only
 * exists for the client that created it: `OBR.scene.local` is per-client
 * and ephemeral, which is why effects are allowed at all -- they never
 * enter the scene file. So every client has to build its own, which means
 * the code that builds them cannot live in the panel. A popover that is
 * closed is not running, and the projector's lamps would go out the
 * moment the GM collapsed the panel.
 *
 * A background page runs for the whole session on every client that has
 * the extension installed, which is exactly the lifetime the glow needs.
 * This is also how the official Weather extension does it, which is where
 * the technique was found.
 *
 * It owns nothing in the scene file and writes nothing to it. If this
 * page fails, the only consequence is that the lamps do not glow.
 */
import OBR, { buildEffect } from "https://cdn.jsdelivr.net/npm/@owlbear-rodeo/sdk@3.1.0/+esm";
import {
  CONFIG_KEY, LIGHT_KEY, WALL_KEY, defaultConfig, normaliseConfig,
} from "./config.mjs";
import { activeFloorSlot, isVisionSource } from "./smoke.mjs";
import {
  GLOW_SKSL, GLOW_CHANNEL, GLOW_BLEND, AMBIENT_SKSL, AMBIENT_BLEND,
  planGlows, planAmbient, diffGlows, geometrySegments,
} from "./lightfx.mjs";

/* Above the map and below everything else, so the light pools on the
 * floor rather than washing over the minis standing in it -- and, more
 * importantly, below FOG, so a lamp in a room nobody has explored is
 * covered by the fog like everything else in that room.
 *
 * It is also what keeps the minis READABLE. The darkness is drawn here
 * too, so it dims the floor and not the tokens standing on it; a
 * physically honest version would dim both and would be worse to play
 * with on a projector. */
const GLOW_LAYER = "DRAWING";

/* The darkness first, every lamp over it. These are the two halves of
 * one effect and the order between them is the whole trick, so it is
 * pinned rather than left to the host's own stacking. */
const Z = { ambient: 0, glow: 1 };

let cfg = defaultConfig();
let items = [];
let dpi = 150;
let shown = new Map();        // marker id -> the plan it is drawn from
let effectOf = new Map();     // marker id -> the local effect's own id
let lastSig = null;

/* Re-entrancy guard. The scene emits a change for every frame of a drag,
 * and addItems/deleteItems are awaited, so without this a long drag
 * interleaves two passes and the bookkeeping maps stop matching what is
 * on screen. */
let busy = false;
let pending = false;

function build(g) {
  const ambient = g.kind === "ambient";
  return buildEffect()
    .effectType("STANDALONE")
    .sksl(ambient ? AMBIENT_SKSL : GLOW_SKSL)
    .uniforms(g.uniforms)
    .position(g.position)
    .width(g.width)
    .height(g.height)
    // MULTIPLY down, SCREEN back up. See the note in lightfx.mjs: they
    // are chosen as a pair, and neither does the job on its own.
    .blendMode(ambient ? AMBIENT_BLEND : GLOW_BLEND)
    .layer(GLOW_LAYER)
    .zIndex(ambient ? Z.ambient : Z.glow)
    .locked(true)
    .disableHit(true)
    .disableAutoZIndex(true)
    .visible(true)
    .name(ambient ? "Unlit floor" : "Lamp glow")
    .build();
}

/* The map's extent, which is what the darkness has to cover.
 *
 * Measured off the MAP-layer items rather than taken from the import,
 * because this page never sees an import -- it comes up on a scene that
 * already exists, possibly on someone else's machine. */
async function readMapRect(mapIds) {
  if (!mapIds.length) return null;
  try {
    const b = await OBR.scene.items.getItemBounds(mapIds);
    if (!b || !(b.width > 0) || !(b.height > 0)) return null;
    return { x: b.min.x, y: b.min.y, width: b.width, height: b.height };
  } catch {
    return null;
  }
}

/* Everyone who can see.
 *
 * A viewer is a token the fog extension has given vision to -- which is
 * also, usefully, already per-floor: syncTokenVision switches `hasVision`
 * off for anything that is not on the floor being shown, so reading that
 * flag gets the floor filtering for free.
 *
 * ITS RANGE IS NOT READ. A token's vision range governs what that token
 * REVEALS in the dark; a lit area is visible from any distance as long
 * as nothing stands in the way. Reading the range meant a lamp two rooms
 * down a clear corridor went out, which is not how seeing a light works.
 *
 * LAMPS ARE EXCLUDED. With emission switched on a lamp is a light source
 * in its own right, and a lamp counted as a viewer would see itself --
 * which would quietly defeat the whole setting, every lamp lighting its
 * own room for nobody.
 *
 * ONLY NEEDED UNDER SMOKE. Dynamic Fog answers this question itself with
 * its secondary lights, so under that extension nobody is asked. */
function viewersFromItems() {
  const out = [];
  for (const it of items) {
    const md = it.metadata;
    if (!md || md[LIGHT_KEY] !== undefined) continue;   // a lamp, not a looker
    if (!isVisionSource(it, cfg.fogSystem)) continue;
    if (!it.position) continue;
    out.push({ x: it.position.x, y: it.position.y });
  }
  return out;
}

/* What the shader should be asked to do, which is not the same thing as
 * what the GM asked for.
 *
 * Under Smoke the shader is the whole lighting system: it casts the
 * walls as shadows and decides who can see the pool, because Smoke has
 * no lighting to drive.
 *
 * Under Dynamic Fog it is only the FLICKER. That extension casts the
 * shadows itself, with no cap and no approximation, and its secondary
 * lights already withhold a lamp until somebody with vision can see it
 * -- and because the glow is drawn below the FOG layer, whatever Dynamic
 * Fog has not revealed is covered by fog anyway. Doing either job twice
 * would mean two differently-shaped answers fighting over one pool.
 *
 * (The GM sees their own fog at reduced opacity, so they will see the
 * unclipped pool faintly where a player sees nothing. That is how every
 * other fogged thing looks to a GM.) */
function shaderLighting() {
  if (cfg.fogSystem !== "fog") return cfg.lighting;
  return { ...cfg.lighting, shadows: false, seenOnly: false };
}

/* The lamps this client should be drawing, the walls that shadow them,
 * and the eyes that are allowed to see them. All three come from the
 * floor being shown, so switching floors swaps them together. */
function current() {
  const slot = activeFloorSlot(cfg.layers);
  const layer = slot === null ? null : cfg.layers[slot];
  const markers = items.filter((it) => {
    const md = it.metadata;
    if (!md || !md[LIGHT_KEY]) return false;
    const st = md[WALL_KEY];
    return !!st && st.kind === "light" && st.layer === slot;
  });
  return {
    markers,
    mapIds: items.filter((it) => it.layer === "MAP" && it.visible !== false)
      .map((it) => it.id),
    /* Supplied whatever the shadow switch says: the lamp's own shadows
     * and the "only what a token can see" test are two features wanting
     * the same segments, and `castShadows` is what turns the first one
     * off. Not supplied at all under Dynamic Fog, which does its own. */
    segments: layer && cfg.fogSystem !== "fog"
      ? geometrySegments(layer.geometry,
                         { windowsBlockLight: cfg.lighting.windowsBlockLight })
      : [],
    viewers: cfg.lighting.seenOnly && cfg.fogSystem !== "fog"
      ? viewersFromItems() : [],
  };
}

/* A cheap string that changes only when something a glow depends on
 * does. The hot path is a token being dragged across the map, which
 * emits a change per frame and must not cost a replanning of every lamp
 * -- the token is not a lamp and cannot have moved one. */
function signature({ markers, segments, mapIds, viewers }) {
  let s = `${dpi}|${cfg.fogSystem}|${JSON.stringify(cfg.lighting)}`
        + `|${segments.length}`
        + `|${mapIds.join(",")}|`;
  for (const m of markers) {
    s += `${m.id}@${Math.round(m.position.x)},${Math.round(m.position.y)}`
       + `:${JSON.stringify(m.metadata[LIGHT_KEY])};`;
  }
  /* Viewer positions are quantised. They move continuously while a token
   * is dragged, and a replan per frame buys nothing visible -- a sixteenth
   * of a cell is far below what a shadow edge resolves to. */
  s += "|";
  for (const v of viewers) {
    s += `${Math.round(v.x / 10)},${Math.round(v.y / 10)};`;
  }
  return s;
}

async function apply() {
  if (busy) { pending = true; return; }
  busy = true;
  try {
    const now = current();
    const sig = signature(now);
    if (sig !== lastSig) {
      lastSig = sig;
      /* The darkness is planned from the map's bounds, which is one more
       * round trip -- so it is only measured once the signature says
       * something changed, not on every item event. */
      const ambient = cfg.lighting.glow && cfg.lighting.ambient > 0
        ? planAmbient(await readMapRect(now.mapIds), cfg.lighting) : null;
      const plan = [
        ...(ambient ? [ambient] : []),
        ...planGlows(now.markers, {
          lighting: shaderLighting(), dpi,
          segments: now.segments, viewers: now.viewers,
        }),
      ];
      const { add, update, remove, next } = diffGlows(plan, shown);

      const stale = remove.map((id) => effectOf.get(id)).filter(Boolean);
      if (stale.length) await OBR.scene.local.deleteItems(stale);
      for (const id of remove) effectOf.delete(id);

      if (add.length) {
        const built = add.map(build);
        await OBR.scene.local.addItems(built);
        add.forEach((g, i) => effectOf.set(g.of, built[i].id));
      }
      /* Changed in place. This is the path a token being dragged takes:
       * the boxes stay put and only the viewer uniforms move, so the
       * shaders are left alone and handed new numbers. */
      if (update.length) {
        const byId = new Map();
        for (const g of update) {
          const id = effectOf.get(g.of);
          if (id) byId.set(id, g.uniforms);
        }
        if (byId.size) {
          await OBR.scene.local.updateItems([...byId.keys()], (drafts) => {
            for (const d of drafts) {
              const u = byId.get(d.id);
              if (u) d.uniforms = u;
            }
          });
        }
      }
      shown = next;
      /* Lamps, not effects: one lamp whose pool is split across four
       * tiles is still one lamp, and "drawing 4 glows" for it would be
       * a number about the implementation rather than about the map. */
      const glows = plan.filter((g) => g.kind === "glow");
      report({
        ok: true,
        count: new Set(glows.map((g) => g.lamp)).size,
        tiles: glows.length,
        dropped: glows.reduce((n, g) => n + (g.dropped || 0), 0),
        ambient: !!ambient,
        /* So the panel can tell the difference between "the lamps are
         * off" and "the lamps are waiting for somebody to look at them",
         * which from the map look identical. */
        lamps: now.markers.length,
        viewers: now.viewers.length,
        seenOnly: cfg.lighting.seenOnly && cfg.fogSystem !== "fog",
        fogSystem: cfg.fogSystem,
      });
    }
  } catch (e) {
    /* Reported rather than only logged. "The lamps are not glowing" has
     * several causes that look the same from the panel -- the host
     * refusing EFFECT items, Skia refusing to compile the shader, no
     * lamps on this floor -- and the GM has no way to tell them apart
     * without the message. */
    const msg = (e && e.message) || String(e);
    console.warn("Height Layers: the lamp glow could not be drawn", e);
    report({ ok: false, error: msg });
  }
  busy = false;
  if (pending) { pending = false; void apply(); }
}

let lastReport = null;
function report(state) {
  const s = JSON.stringify(state);
  if (s === lastReport) return;          // once per change, not per pass
  lastReport = s;
  try {
    OBR.broadcast.sendMessage(GLOW_CHANNEL, state, { destination: "LOCAL" });
  } catch {
    // A panel that is not open has nobody to tell, which is fine.
  }
}

/* Local items do not survive a scene change, so the bookkeeping has to be
 * dropped with them or it would claim to have drawn effects that no
 * longer exist and never rebuild them. */
function forget() {
  shown = new Map();
  effectOf = new Map();
  lastSig = null;
  lastReport = null;
}

async function load() {
  try {
    dpi = await OBR.scene.grid.getDpi();
    cfg = normaliseConfig((await OBR.scene.getMetadata())[CONFIG_KEY]);
    items = await OBR.scene.items.getItems();
  } catch {
    return;                               // the scene went away mid-read
  }
  void apply();
}

OBR.onReady(async () => {
  OBR.scene.onReadyChange((ready) => {
    forget();
    if (ready) void load();
    else { items = []; }
  });
  OBR.scene.items.onChange((next) => { items = next; void apply(); });
  OBR.scene.onMetadataChange((md) => {
    cfg = normaliseConfig(md[CONFIG_KEY]);
    void apply();
  });
  OBR.scene.grid.onChange((grid) => {
    if (grid && Number.isFinite(grid.dpi)) { dpi = grid.dpi; void apply(); }
  });
  // The panel may open after this page has already settled, with nothing
  // left to report; this lets it ask.
  OBR.broadcast.onMessage(`${GLOW_CHANNEL}/ask`, () => {
    lastReport = null;
    report({ ok: true, count: shown.size });
  });
  if (await OBR.scene.isReady()) void load();
});
