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
import { activeFloorSlot } from "./smoke.mjs";
import {
  GLOW_SKSL, GLOW_CHANNEL, planGlows, diffGlows, geometrySegments,
} from "./lightfx.mjs";

/* Above the map and below everything else, so the light pools on the
 * floor rather than washing over the minis standing in it -- and, more
 * importantly, below FOG, so a lamp in a room nobody has explored is
 * covered by the fog like everything else in that room. */
const GLOW_LAYER = "DRAWING";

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
  return buildEffect()
    .effectType("STANDALONE")
    .sksl(GLOW_SKSL)
    .uniforms(g.uniforms)
    .position(g.position)
    .width(g.width)
    .height(g.height)
    /* Additive: a lamp brightens the floorboards under it. Drawn over
     * normally it would instead tint them towards the flame's colour,
     * which looks like a sheet of orange cellophane rather than light. */
    .blendMode("PLUS")
    .layer(GLOW_LAYER)
    .locked(true)
    .disableHit(true)
    .disableAutoZIndex(true)
    .visible(true)
    .name("Lamp glow")
    .build();
}

/* The lamps this client should be drawing, and the walls that shadow
 * them. Both come from the floor being shown, so switching floors swaps
 * the lamps and their shadows together. */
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
    segments: layer && cfg.lighting.shadows
      ? geometrySegments(layer.geometry) : [],
  };
}

/* A cheap string that changes only when something a glow depends on
 * does. The hot path is a token being dragged across the map, which
 * emits a change per frame and must not cost a replanning of every lamp
 * -- the token is not a lamp and cannot have moved one. */
function signature({ markers, segments }) {
  let s = `${dpi}|${JSON.stringify(cfg.lighting)}|${segments.length}|`;
  for (const m of markers) {
    s += `${m.id}@${Math.round(m.position.x)},${Math.round(m.position.y)}`
       + `:${JSON.stringify(m.metadata[LIGHT_KEY])};`;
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
      const plan = planGlows(now.markers,
        { lighting: cfg.lighting, dpi, segments: now.segments });
      const { add, remove, next } = diffGlows(plan, shown);

      const stale = remove.map((id) => effectOf.get(id)).filter(Boolean);
      if (stale.length) await OBR.scene.local.deleteItems(stale);
      for (const id of remove) effectOf.delete(id);

      if (add.length) {
        const built = add.map(build);
        await OBR.scene.local.addItems(built);
        add.forEach((g, i) => effectOf.set(g.of, built[i].id));
      }
      shown = next;
      report({ ok: true, count: shown.size });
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
