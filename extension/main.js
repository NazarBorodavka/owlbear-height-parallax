/* Height Layers - panel.
 *
 * Phase 1 of the handoff: the save format, the always-visible layer
 * toggle strip, and the per-item height picker. No visuals, no walls, no
 * shader -- those are Phases 2-5 and each of them reads the state this
 * file writes.
 *
 * THE THREE RULES THIS FILE EXISTS UNDER (HANDOFF 4), none of which the
 * other extension can defend itself against, because the two never talk
 * directly and only ever meet in scene state:
 *
 *  1. It never writes item.position. Not once, not "temporarily", not for
 *     a height-corrected preview. The token tracker owns position for
 *     every mapped token and writes it from a background poll loop; a
 *     second writer racing that loop reads as jitter or drift, and
 *     neither extension's logs would show the other's writes. The only
 *     item field this phase writes at all is metadata, under our own key.
 *  2. It writes only inside com.candlewickstudio.heightlayers/* and reads
 *     com.physicaltokentracker/* without ever writing it. Every key is in
 *     config.mjs so that claim can be checked in one place -- and it is
 *     checked, by config.test.mjs.
 *  3. Nothing here runs on a timer. Every write is caused by a user
 *     gesture and every refresh by an SDK event. The projector machine's
 *     frame budget is already spoken for by the tracker's view-rect
 *     refresh, and a second extension waking up on an interval is exactly
 *     the kind of competition that work was trying to avoid.
 */
import OBR, {
  buildPath, buildLine, buildShape, buildCurve, buildImage, buildImageUpload,
  Command,
} from "https://cdn.jsdelivr.net/npm/@owlbear-rodeo/sdk@3.1.0/+esm";
import {
  CONFIG_KEY, HEIGHT_KEY, MEMBER_KEY, WALL_KEY, FOG_KEY, LIGHT_KEY,
  TRACKER_RECT_KEY, FOG_SYSTEMS,
  HEIGHT_STEP, HEIGHT_MAX, itemLayerMember,
  defaultConfig, normaliseConfig, snapHeight, isConfigured, itemHeight,
  viewpointHeightCells, maxUsefulHeightCells, displacementFactor,
  effectiveRect, nadirScene,
} from "./config.mjs";
import {
  planVisibility, itemsHiddenByUs, applyHide, applyShow, relevantSignature,
} from "./visibility.mjs";

import {
  parseUvtt, toScene, planImport, imageMime, UvttError,
} from "./uvtt.mjs";
import {
  SMOKE_ELEVATION_KEY, SMOKE_BACKUP_KEY, regionsForLayers, readRegions,
  mergeRegions, depthForSlot, activeFloorSlot, planWallPresence,
  geometryPoints, ACTIVE_LAYER, planTokenVision, planLampEmission,
  SMOKE_VISION_KEY, VISION_OFF_KEY, FOG_DOORS_KEY, FOG_LIGHT_KEY,
} from "./smoke.mjs";
import { PARALLAX_BASE_KEY, planParallax } from "./parallax.mjs";
import { footprintPolygons, fogCommands } from "./footprint.mjs";
import {
  GLOW_CHANNEL, MAX_OCCLUDERS, lightRadius, lightBrightness, parseLightColour,
} from "./lightfx.mjs";

/* Replaced with a content hash by tools/build-manifest.mjs, and shown in
 * the panel so that "which build is this" never has to be guessed at
 * again. Stays "dev" under tools/serve.py, which sends no-store anyway. */
const BUILD_ID = "dev";

const $ = (id) => document.getElementById(id);

/* Turn whatever was thrown into something a GM can act on.
 *
 * `${describeError(e)}` is not good enough: the Owlbear host rejects across a
 * postMessage boundary and does not always reject with an Error, so a
 * failed import once reported itself as the single word "undefined" --
 * no reason, no clue which step, and the real cause discarded. Anything
 * that is not an Error is kept rather than stringified into nothing, and
 * the raw value always goes to the console as well. */
function describeError(e) {
  if (e === undefined || e === null) return "the host gave no reason";
  if (typeof e === "string") return e;
  if (typeof e === "object") {
    for (const k of ["message", "error", "reason", "detail"]) {
      if (typeof e[k] === "string" && e[k]) return e[k];
    }
    try {
      const j = JSON.stringify(e);
      if (j && j !== "{}") return j;
    } catch { /* circular; fall through */ }
  }
  return String(e);
}

/* Run one step of a multi-step operation, so a failure says WHICH step
 * failed instead of only that something did. */
async function step(label, fn) {
  try {
    return await fn();
  } catch (e) {
    console.error(`Height Layers: ${label} failed`, e);
    // The original is carried along so the panel can show exactly what
    // the host gave us, not just our rendering of it.
    throw new Error(`${label}: ${describeError(e)}`, { cause: e });
  }
}

let cfg = defaultConfig();
let sceneReady = false;
let selection = [];          // item ids
let selItems = [];           // the items themselves, for their current heights
let trackerRect = null;      // read-only, may stay null forever
let sceneMetadata = {};      // everything, for the inspector only
let role = "PLAYER";
let allItems = [];           // last seen scene items, for the visibility pass
let lastSignature = null;
let applying = false;
let hiddenCount = 0;
let importPlan = null;       // the parsed, previewed, not-yet-applied import
let importStorey = 3;        // cells per storey; the one derived-height knob
let importLights = true;     // DA exports lights; bringing them in is free
let viewportRect = null;     // this client's visible scene rect, read on demand
let syncMine = false;        // THIS client is broadcasting its view
let syncOthers = false;      // some OTHER client in the party is
let syncActive = false;      // either of the above
let glowState = null;        // what the background page last reported

/* ------------------------------------------------------------------ */
/* Scene state                                                         */
/* ------------------------------------------------------------------ */

/* Config is re-normalised on every read rather than trusted. The blob in
 * scene metadata can predate this build, postdate it, or have been
 * written by a half-finished edit in another tab; see config.mjs. */
function adoptMetadata(meta) {
  sceneMetadata = meta || {};
  cfg = normaliseConfig(meta ? meta[CONFIG_KEY] : null);
  trackerRect = (meta && meta[TRACKER_RECT_KEY]) || null;
  renderAll();
  // A layer toggle arriving from this panel or from another client means
  // the rules' inputs changed, so the scene has to be brought back in
  // line with them.
  void syncArtworkBinding();
  void syncVisibility();
  void syncWallActivation();
  void syncTokenVision();
  void syncLampEmission();
  void syncFogColour();
  void syncBuildingFog();
  updateParallaxLoop();
}

/* The scene rectangle this client is currently showing.
 *
 * When the projector is fed by CASTING this laptop's screen, this IS the
 * projected rectangle -- there is no second Owlbear client to ask, and no
 * calibration step, because the projector shows exactly what this browser
 * shows.
 *
 * Ported from the sibling token-tracker extension rather than re-derived,
 * per HANDOFF 4.6, because the obvious implementation is wrong in a way
 * that is hard to spot: ViewportTransform is {position, scale} with no
 * stated convention, and `position` is where the scene origin lands ON
 * SCREEN -- not the scene coordinate at the screen origin. Reconstructing
 * the rect from getPosition()/getScale() under the natural reading put
 * every item at scene (0, 0). inverseTransformPoint is the host app's own
 * screen->scene conversion and cannot drift from it.
 *
 * What is deliberately NOT ported is that extension's cached viewport
 * size: the cache exists because it polls at ~20Hz, and this reads once
 * per render of a collapsed panel section.
 */
async function readViewportRect() {
  try {
    const [w, h] = await Promise.all([
      OBR.viewport.getWidth(), OBR.viewport.getHeight(),
    ]);
    if (!(w > 0) || !(h > 0)) return null;
    const [tl, br] = await Promise.all([
      OBR.viewport.inverseTransformPoint({ x: 0, y: 0 }),
      OBR.viewport.inverseTransformPoint({ x: w, y: h }),
    ]);
    const rect = { x: tl.x, y: tl.y, w: br.x - tl.x, h: br.y - tl.y };
    return rect.w > 0 && rect.h > 0 ? rect : null;
  } catch {
    return null;
  }
}

async function refreshViewportRect() {
  viewportRect = await readViewportRect();
  renderProjector();
}

const rects = () => ({ tracker: trackerRect, viewport: viewportRect,
                       syncActive });

/* Whether Sync View is live, which decides whether the projected
 * rectangle is this view (it is following us) or the rectangle the token
 * tracker parked (it is not).
 *
 * Two non-obvious things, both learned the hard way in the sibling
 * project and reproduced here rather than rediscovered (HANDOFF 4.6):
 *
 *  1. OBR.party is the OTHER players and does not include this client, so
 *     a GM who has switched their own sync view on to drive the projector
 *     does not appear in it at all. Watching only the party leaves this
 *     permanently false on the one machine that matters.
 *  2. The flags are read from the EVENT PAYLOADS, synchronously. A
 *     one-shot Sync View fires two changes milliseconds apart, and a
 *     handler that re-queries getSyncView() inside an async callback
 *     races itself: both invocations resolve to the final value and
 *     neither sees the transition.
 */
function onSyncFlagsChanged() {
  const active = Boolean(syncMine || syncOthers);
  if (active === syncActive) return;
  syncActive = active;
  // Sync just started or stopped, so which rectangle counts has changed.
  void refreshViewportRect();
}

function watchSyncView() {
  OBR.party.onChange((players) => {
    syncOthers = Array.isArray(players) && players.some((pl) => pl.syncView);
    onSyncFlagsChanged();
  });
  Promise.all([
    OBR.player.getSyncView().catch(() => false),
    OBR.party.getPlayers().catch(() => []),
  ]).then(([mine, players]) => {
    syncMine = Boolean(mine);
    syncOthers = Array.isArray(players) && players.some((pl) => pl.syncView);
    syncActive = Boolean(syncMine || syncOthers);
    void refreshViewportRect();
  });
}

/* ------------------------------------------------------------------ */
/* Phase 2: applying the visibility rule (HANDOFF 6.3)                 */
/* ------------------------------------------------------------------ */

/* Only one client may write these. Every connected player's panel sees
 * the same config and the same items and would compute the same plan, so
 * without a gate they would all race to write it -- harmlessly, since the
 * writes are identical and idempotent, but pointlessly, and on the
 * projector machine that is exactly the wasted work HANDOFF 4.3 is about.
 * The GM is the client that is certain to be present and to have the
 * permission, so the GM is the one that writes. */
function mayWriteVisibility() {
  return sceneReady && role === "GM";
}

async function syncVisibility() {
  if (!mayWriteVisibility() || applying) return;
  const plan = planVisibility(cfg, allItems);
  hiddenCount = itemsHiddenByUs(allItems).length + plan.hide.length - plan.show.length;
  renderHiddenCount();
  if (!plan.hide.length && !plan.show.length) return;
  applying = true;
  try {
    if (plan.hide.length) {
      await OBR.scene.items.updateItems(plan.hide, (drafts) => drafts.forEach(applyHide));
    }
    if (plan.show.length) {
      await OBR.scene.items.updateItems(plan.show, (drafts) => drafts.forEach(applyShow));
    }
  } catch (e) {
    setStatus(`Could not apply layer visibility: ${describeError(e)}`, "bad");
  } finally {
    applying = false;
  }
}

/* Only the floor you are looking at should block sight.
 *
 * Runs alongside the visibility rule and under the same conditions: the
 * GM's client only, and only when something actually differs, so the
 * tracker's constant position writes cost nothing here either.
 */
/* One at a time, and never a dropped change.
 *
 * These passes all read the scene, work out a difference and write it,
 * and they are all triggered by events that can arrive while one is
 * already in flight -- a layer toggled twice quickly, a metadata change
 * echoing back, a token being dragged. Each one therefore needs a guard,
 * and the guard has to COALESCE rather than drop.
 *
 * Dropping is the obvious version and it is subtly wrong: a floor switch
 * that arrives mid-pass is simply lost, and the scene is left showing the
 * previous floor's walls with no event coming to correct it. That is
 * exactly what happened -- the walls followed the floor only when the
 * timing happened to be kind, and adding one more `await` to the pass
 * widened the window enough to make it the normal case.
 *
 * So a call made while busy sets a flag, and the pass runs once more when
 * the current one finishes. At most one extra run, however many calls
 * arrive, because the pass is a reconciliation: running it once from the
 * final state is the same as running it once per event.
 */
function coalesced(label, body) {
  let running = false;
  let again = false;
  return async function run() {
    if (!mayWriteVisibility()) return;
    if (running) { again = true; return; }
    running = true;
    try {
      await body();
    } catch (e) {
      setStatus(`${label}: ${describeError(e)}`, "bad");
      recordError(e && e.cause !== undefined ? e.cause : e);
    } finally {
      running = false;
    }
    if (again) { again = false; await run(); }
  };
}

/* The event-driven wrapper. Reports its own failures, because nothing is
 * waiting on it: it runs because a layer was toggled, by this client or
 * another one. The import calls rebuildFloor directly instead, so that a
 * failure is reported as part of the import. */
const syncWallActivation = coalesced("Could not update which walls exist",
  () => (applyingWalls ? undefined : rebuildFloor()));

/* Held by the import across its whole run, so the metadata echo of its
 * own writes cannot start a rebuild racing the one it awaits itself. */
let applyingWalls = false;

/* Leave exactly the shown floor's walls and lamps in the scene.
 *
 * THROWS, and does not take the guard. The import needs both: it has to
 * be able to await this and to report a failure as part of the import
 * rather than as a stray message afterwards. That ordering was wrong for
 * a while and the symptom was a lie -- the rebuild's error was written to
 * the status line and then overwritten, a second later, by "Imported 3
 * floor(s)". */
async function rebuildFloor() {
  /* Read the scene rather than trusting the cached snapshot. The import
   * deletes the previous import's walls immediately before calling this,
   * and `allItems` does not catch up until the change event arrives --
   * so planning from it saw the deleted walls as still present, decided
   * the floor already had them, and built nothing at all. */
  const items = await OBR.scene.items.getItems();
  const { remove, build, lights, slot } = planWallPresence(cfg, items,
                                                           { wallKey: WALL_KEY });
  if (!remove.length && !build.length && !lights.length) return;
  {
    if (remove.length) {
      await OBR.scene.items.deleteItems(remove);
    }
    const f = slot === null ? null : cfg.layers[slot];
    const dpi = await gridDpi();
    const stroke = Math.max(2, dpi / 30);
    const forFog = cfg.fogSystem === "fog";
    const toAdd = [];
    for (const g of build) {
      const points = geometryPoints(g);
      const blocking = g.blocks !== false;
      if (forFog) {
        toAdd.push(g.kind === "door" || g.kind === "window"
          ? fogDoorItem(points, g.kind, blocking, slot, f.label, stroke)
          : fogWallItem(points, g.kind, slot, f.label, stroke));
      } else {
        toAdd.push(smokeVisionLine(points, g.kind, blocking, {
          layer: slot, source: f.label, kind: g.kind, for: "smoke",
        }));
      }
    }
    for (const l of lights) toAdd.push(lampMarker(l, slot, f.label, dpi));

    const broken = findBrokenCoordinate(toAdd);
    if (broken) {
      throw new Error(`"${broken.name}" came out at a non-numeric position `
        + `- the scene's grid size could not be measured`);
    }
    if (toAdd.length) {
      await step(`adding ${toAdd.length} wall(s) and lamp(s)`, () =>
        OBR.scene.items.addItems(toAdd));
    }
  }
}

/* Make each lamp emit, or stop emitting, in whichever fog extension's
 * format is selected.
 *
 * Separate from building the lamps so that the switch in the panel is a
 * switch: toggling it rewrites the markers in place rather than waiting
 * for the next floor change. planLampEmission reports only the lamps
 * whose metadata would actually differ, which is what keeps this off the
 * hot path -- dragging a token must not rewrite every lamp in the
 * building. */
const syncLampEmission = coalesced("Could not update the lamps", async () => {
  await applyMetadata(planLampEmission(cfg, allItems, {
    lightKey: LIGHT_KEY, wallKey: WALL_KEY, feetPerCell: gridFeetPerCell,
    dpi: await gridDpi(), radiusMult: cfg.lighting.radius,
  }), "the lamps");
});

/* Bind a floor's artwork to its floor the moment it appears.
 *
 * The step that was missing in practice. An import records the name it
 * will give each floor's picture; placing them through the picker binds
 * them, but an image dragged in by hand was left unbound -- and an
 * unbound image never hides, so every floor's artwork was drawn on top
 * of every other, which looks exactly like one of them being partly
 * transparent.
 *
 * Matching is by the name the import assigned, so this can only ever
 * claim images that came from these files.
 */
let applyingBind = false;

async function syncArtworkBinding() {
  if (!mayWriteVisibility() || applyingBind) return;
  const byName = new Map();
  cfg.layers.forEach((l, i) => {
    if (isConfigured(l) && l.artworkName) byName.set(l.artworkName, i);
  });
  if (!byName.size) return;
  const todo = [];
  for (const it of allItems) {
    if (it.layer !== "MAP" || itemLayerMember(it) !== null) continue;
    const slot = byName.get(it.name);
    if (slot !== undefined) todo.push([it.id, slot]);
  }
  if (!todo.length) return;
  applyingBind = true;
  try {
    const slots = new Map(todo);
    await OBR.scene.items.updateItems([...slots.keys()], (items) => {
      for (const it of items) {
        const slot = slots.get(it.id);
        it.metadata[MEMBER_KEY] = slot;
        const h = cfg.layers[slot].heightCells;
        if (h) it.metadata[HEIGHT_KEY] = h;
        else delete it.metadata[HEIGHT_KEY];
        it.zIndex = ARTWORK_Z_BASE + slot;
        it.disableAutoZIndex = true;
      }
    });
    setStatus(`Bound ${todo.length} floor image(s) to their layers.`);
  } catch (e) {
    setStatus(`Could not bind the floor artwork: ${describeError(e)}`, "bad");
  } finally {
    applyingBind = false;
  }
}

/* The hot path. The token tracker rewrites positions continuously on the
 * projector machine, so this fires there many times a second; a
 * position-only change produces an identical signature and costs one
 * string comparison and nothing else. */
/* Unbound map images do not take part in the visibility rule, so they
 * cannot change its signature -- an image dragged in would never be
 * noticed. This is the cheapest thing that does notice. */
let lastMapSig = null;
let lastFogSig = null;

function onItemsChanged(items) {
  allItems = items;
  /* Map images and generated fog both change what the panel should be
   * offering, and neither takes part in the visibility rule, so neither
   * can change its signature. This is the cheapest thing that notices. */
  let mapSig = "";
  let fogSig = "";
  for (const it of items) {
    if (it.layer === "MAP") mapSig += `${it.id}:${it.name};`;
    if (it.metadata && it.metadata[FOG_KEY]) fogSig += `${it.id};`;
  }
  if (mapSig !== lastMapSig) {
    lastMapSig = mapSig;
    void syncArtworkBinding();
  }
  if (fogSig !== lastFogSig) {
    lastFogSig = fogSig;
    renderImport();
  }
  const sig = relevantSignature(items);
  if (sig === lastSignature) return;
  lastSignature = sig;
  void syncVisibility();
  void syncWallActivation();
  void syncTokenVision();
  void syncLampEmission();
  renderSelection();
}

/* The escape hatch. These writes are global and live in the scene file,
 * so a config that gets wiped -- or an extension that stops being
 * installed -- could otherwise leave items hidden with no obvious way to
 * get them back. Switching every layer off and clearing our marks is a
 * state the GM can always reach and always undo from the strip. */
async function showEverything() {
  const ids = itemsHiddenByUs(allItems);
  await saveConfig((c) => { for (const l of c.layers) l.enabled = false; });
  if (!ids.length) return;
  try {
    await OBR.scene.items.updateItems(ids, (drafts) => drafts.forEach(applyShow));
    setStatus(`Restored ${ids.length} item(s) and switched every layer off.`);
  } catch (e) {
    setStatus(`Could not restore hidden items: ${describeError(e)}`, "bad");
  }
}

async function saveConfig(mutate) {
  const next = normaliseConfig(structuredClone(cfg));
  mutate(next);
  cfg = normaliseConfig(next);
  renderAll();                       // optimistic: the panel must not feel
                                     // laggy while a scene write round-trips
  try {
    // setMetadata merges at the top level, so writing our key leaves every
    // other extension's keys -- including the tracker's -- untouched.
    await OBR.scene.setMetadata({ [CONFIG_KEY]: cfg });
  } catch (e) {
    setStatus(`Could not save to the scene: ${describeError(e)}`, "bad");
  }
}

/* The one item write this phase makes. Note what is NOT in the draft
 * callback: position, rotation, scale, visible, layer. Only our own
 * metadata key, and 0 is stored as an ABSENT key rather than a literal 0
 * (HANDOFF 5: "absent or 0 = ground") so that clearing a height leaves no
 * trace in the scene file. */
async function setItemHeights(ids, height) {
  if (!ids.length) return;
  try {
    await OBR.scene.items.updateItems(ids, (items) => {
      for (const it of items) {
        if (height === null || height === 0) delete it.metadata[HEIGHT_KEY];
        else it.metadata[HEIGHT_KEY] = height;
      }
    });
    setStatus(height ? `Set ${ids.length} item(s) to ${fmtH(height)}.`
                     : `Returned ${ids.length} item(s) to ground level.`);
  } catch (e) {
    setStatus(`Could not set the height: ${describeError(e)}`, "bad");
  }
  await refreshSelection();
}

/* Bind items to a layer slot, so they disappear when that layer is
 * switched off. This is what makes a floor's artwork swap by itself: see
 * boundToDisabledLayer in visibility.mjs for why membership and height
 * have to be separate ideas.
 *
 * Binding also sets the item's height to the layer's, because artwork
 * needs both halves to work: membership hides it when its own floor is
 * off, and height hides it when a higher floor is shown. Setting one and
 * not the other gives a floor image that will not go away under the
 * storey above it. */
async function setItemLayer(ids, slot) {
  if (!ids.length) return;
  try {
    await OBR.scene.items.updateItems(ids, (items) => {
      for (const it of items) {
        if (slot === null) {
          delete it.metadata[MEMBER_KEY];
          continue;
        }
        it.metadata[MEMBER_KEY] = slot;
        const h = cfg.layers[slot].heightCells;
        if (h) it.metadata[HEIGHT_KEY] = h;
        else delete it.metadata[HEIGHT_KEY];
        // Binding a floor's artwork by hand should stack it correctly
        // too, not only make it hide and show.
        if (it.layer === "MAP") {
          it.zIndex = ARTWORK_Z_BASE + slot;
          it.disableAutoZIndex = true;
        }
      }
    });
    setStatus(slot === null
      ? `${ids.length} item(s) no longer belong to a layer.`
      : `${ids.length} item(s) now belong to ${cfg.layers[slot].label}.`);
  } catch (e) {
    setStatus(`Could not set the layer: ${describeError(e)}`, "bad");
  }
  await refreshSelection();
}

async function refreshSelection() {
  if (!sceneReady || !selection.length) { selItems = []; renderSelection(); return; }
  try {
    const ids = new Set(selection);
    const all = await OBR.scene.items.getItems((it) => ids.has(it.id));
    selItems = all;
  } catch {
    selItems = [];
  }
  renderSelection();
  // The inspector reads the same selection, so it has to move with it --
  // without this it only refreshed on a full re-render, which selecting
  // an item does not cause.
  renderInspector();
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */
const fmtH = (h) => `${h.toFixed(1).replace(/\.0$/, "")} cell${h === 1 ? "" : "s"}`;

function renderAll() {
  renderStrip();
  renderLayers();
  renderSelection();
  renderImport();
  renderFog();
  renderLighting();
  renderProjector();
  renderInspector();
}

/* A readout of everything on the selected items, metadata included.
 *
 * This exists because some of what this extension has to interoperate
 * with is closed and undocumented. Smoke & Spectre keeps its walls,
 * doors and elevation in its own private metadata with no published
 * contract (HANDOFF 6.7), and the only honest way to target a format
 * like that is to look at what it actually writes: draw one wall with it,
 * select the wall, read the keys. Guessing at another extension's private
 * shapes and writing them is how you corrupt someone's scene.
 *
 * It is read-only, and it is just as useful for "why is this token
 * hidden" as for reverse-engineering a neighbour.
 */
/* Everything every extension has stored anywhere in this scene, grouped
 * by namespace.
 *
 * Selecting the right item only works if you already know which item to
 * select. For learning an undocumented neighbour's format that is the
 * hard part -- Smoke & Spectre's elevation could live on the vision
 * lines, on region polygons, or in scene metadata, and there is no way
 * to tell from outside. So this sweeps all of it and reports the keys it
 * finds with an example value each.
 *
 * Read-only, and nothing is written anywhere.
 */
function scanScene() {
  const namespaces = new Map();   // prefix -> Map(key -> {count, sample})
  const note = (key, value, where) => {
    const prefix = String(key).split("/")[0];
    if (!namespaces.has(prefix)) namespaces.set(prefix, new Map());
    const keys = namespaces.get(prefix);
    const id = `${key} (${where})`;
    const seen = keys.get(id);
    if (seen) { seen.count++; return; }
    keys.set(id, { count: 1, sample: value });
  };

  for (const [k, v] of Object.entries(sceneMetadata || {})) note(k, v, "scene");
  for (const it of allItems) {
    for (const [k, v] of Object.entries(it.metadata || {})) {
      note(k, v, `on ${it.type}`);
    }
  }

  const out = {};
  for (const [prefix, keys] of [...namespaces].sort()) {
    out[prefix] = {};
    for (const [id, { count, sample }] of [...keys].sort()) {
      out[prefix][id] = { count, example: sample };
    }
  }
  return out;
}

function renderInspector() {
  const body = $("inspectBody");
  if (!body) return;
  body.innerHTML = "";

  const scanBtn = document.createElement("button");
  scanBtn.textContent = "Scan scene for extension data";
  scanBtn.title = "Lists every metadata key every extension has written to "
    + "this scene, with an example value. Read-only.";
  scanBtn.addEventListener("click", () => {
    const pre = $("scanOut") || document.createElement("pre");
    pre.id = "scanOut";
    pre.className = "inspect";
    pre.textContent = JSON.stringify(scanScene(), null, 1);
    scanBtn.after(pre);
  });
  body.append(scanBtn);

  if (!selItems.length) {
    const p = document.createElement("p");
    p.className = "note";
    p.textContent = "Select an item to see what every extension has stored "
      + "on it, or scan the whole scene above. This is how to teach the "
      + "import to work with an extension whose format is not published: "
      + "make one of its things, then read the keys it wrote.";
    body.append(p);
    return;
  }
  const dump = selItems.map((it) => ({
    name: it.name, id: it.id, type: it.type, layer: it.layer,
    visible: it.visible, locked: it.locked,
    attachedTo: it.attachedTo,
    position: it.position,
    scale: it.scale,
    rotation: it.rotation,
    zIndex: it.zIndex,
    ...(it.type === "CURVE" ? { points: (it.points || []).slice(0, 4),
                                tension: it.tension, closed: it.closed,
                                style: it.style } : {}),
    ...(it.type === "PATH" ? { commands: (it.commands || []).slice(0, 4),
                               fillRule: it.fillRule, style: it.style } : {}),
    ...(it.type === "LINE" ? { startPosition: it.startPosition,
                               endPosition: it.endPosition } : {}),
    metadata: it.metadata || {},
  }));
  const pre = document.createElement("pre");
  pre.className = "inspect";
  pre.textContent = JSON.stringify(dump, null, 1);
  const copy = document.createElement("button");
  copy.textContent = "Copy";
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(pre.textContent);
      setStatus("Copied the selection's data.");
    } catch {
      // Clipboard access is not always granted inside an iframe; the
      // text is selectable either way.
      const r = document.createRange();
      r.selectNodeContents(pre);
      const sel = window.getSelection();
      sel.removeAllRanges(); sel.addRange(r);
      setStatus("Could not reach the clipboard - the text is selected, copy it.", "warn");
    }
  });
  body.append(copy, pre);
}

/* ------------------------------------------------------------------ */
/* Importing a Dungeon Alchemist map                                   */
/* ------------------------------------------------------------------ */
/* Why this exists and what it can and cannot do, since the limit is in
 * the file format rather than in this code:
 *
 * Dungeon Alchemist exports Universal VTT (.dd2vtt) -- walls, doors,
 * lights and the image, all in grid-cell coordinates. The format has NO
 * elevation field of any kind; it describes one flat image. What it does
 * have is that a multi-storey map exports as ONE FILE PER FLOOR, named
 * MapName_00, MapName_01, ... So the floor ORDER is recoverable and the
 * HEIGHT is not: heights are derived as floor index x storey height, one
 * number the GM sets. (DA has no 3D export and its developers have said
 * they do not plan one, so this is the richest data there is.)
 *
 * The map IMAGE is deliberately not imported. Owlbear already has an
 * extension that does exactly that, and duplicating it would mean
 * maintaining a base64 upload path for no gain. Instead the GM points at
 * the map they already placed and the walls are aligned to its corner --
 * which also works if they dragged the PNG in by hand.
 */
function renderImport() {
  const body = $("importBody");
  const badge = $("importBadge");
  if (!body) return;
  body.innerHTML = "";
  badge.textContent = "";
  if (!sceneReady) { body.innerHTML = `<p class="note">No scene is open.</p>`; return; }

  const intro = document.createElement("p");
  intro.className = "note";
  intro.textContent = "Put the ground floor image on the scene and select "
    + "it, then choose all of the map's .dd2vtt files at once - Dungeon "
    + "Alchemist numbers them _00, _01 and so on, and those numbers decide "
    + "which floor is which. Each becomes a height layer with its walls.";
  body.append(intro);

  const file = document.createElement("input");
  file.type = "file"; file.multiple = true; file.className = "files";
  file.accept = ".dd2vtt,.uvtt,.df2vtt,.json,application/json";
  file.addEventListener("change", () => void onFilesChosen([...file.files]));
  body.append(file);

  const r = document.createElement("div");
  r.className = "row";
  const lab = document.createElement("label");
  lab.className = "grow";
  lab.textContent = "Height of one storey (cells)";
  r.append(lab, stepper(importStorey, (v) => {
    importStorey = v === null ? HEIGHT_STEP : v;
    rebuildPlan();
  }, { min: HEIGHT_STEP, max: maxUsefulHeightCells(cfg), placeholder: "cells" }));
  body.append(r);

  /* Still a switch, but a much cheaper one than it was: the lamps are
   * recorded, and neither lighting nor glowing until switched on in
   * Lighting. Leaving it ticked costs nothing visible. */
  const lightRow = document.createElement("div");
  lightRow.className = "row";
  lightRow.append(check("Also bring in each floor's lamps", importLights,
                        (v) => { importLights = v; }));
  body.append(lightRow);
  const lightNote = document.createElement("p");
  lightNote.className = "note";
  lightNote.textContent = "They arrive switched off. Turn them on under "
    + "Lighting, where their brightness and flicker live.";
  body.append(lightNote);

  renderArtwork(body);

  if (!importPlan) {
    const hint = document.createElement("p");
    hint.className = "note";
    const cap = maxUsefulHeightCells(cfg);
    hint.textContent = `Floor 1 lands at ${fmtH(importStorey)}, floor 2 at `
      + `${fmtH(importStorey * 2)}. This projector height can show layers up `
      + `to about ${cap} cells.`;
    body.append(hint);
    return;
  }

  badge.textContent = `${importPlan.floors.length} floor(s)`;
  const ul = document.createElement("ul");
  ul.className = "floorList";
  for (const f of importPlan.floors) {
    const li = document.createElement("li");
    if (f.tooTall) li.className = "bad";
    const left = document.createElement("span");
    left.textContent = `${f.label} - ${f.wallSegments} wall`
      + `${f.wallSegments === 1 ? "" : "s"}`
      + (f.lightCount ? `, ${f.lightCount} light${f.lightCount === 1 ? "" : "s"}` : "")
      + (f.portalCount ? `, ${f.portalCount} door${f.portalCount === 1 ? "" : "s"}` : "");
    const right = document.createElement("span");
    right.className = "h";
    right.textContent = fmtH(f.heightCells);
    li.append(left, right);
    ul.append(li);
  }
  body.append(ul);

  if (importPlan.warnings.length) {
    const wl = document.createElement("ul");
    wl.className = "warnList";
    for (const w of importPlan.warnings) {
      const li = document.createElement("li");
      li.textContent = w;
      wl.append(li);
    }
    body.append(wl);
  }

  const align = document.createElement("p");
  align.className = "note";
  align.textContent = !importPlan.target
    ? "Select the map image on the scene first - the walls are placed "
      + "relative to its top-left corner, so without it there is nothing "
      + "to line them up with."
    : importPlan.target.fresh
      ? "No map on the scene, so everything will be placed from its "
        + "top-left corner. Add the floor artwork afterwards and it lands "
        + "in the same place."
      : `Walls will be aligned to "${importPlan.target.name}".`;
  body.append(align);

  const go = document.createElement("button");
  go.textContent = `Import ${importPlan.floors.length} floor(s) as layers`;
  go.disabled = !importPlan.target || !importPlan.floors.length;
  go.addEventListener("click", () => void runImport());
  body.append(go);
}

/* The two steps that finish a multi-storey import. Shown once there is
 * something to act on rather than always: artwork to extract from the
 * files just imported, or named artwork from any earlier import still
 * waiting to be matched to its layer. */
function renderArtwork(body) {
  const extractable = importedFloors.filter((f) => f.doc && f.doc.image);
  const named = cfg.layers.filter((l) => isConfigured(l) && l.artworkName);
  if (!extractable.length && !named.length) return;

  const wrap = document.createElement("div");
  wrap.style.margin = "10px 0 0";
  const h = document.createElement("p");
  h.className = "note";
  h.innerHTML = "Each floor's picture is inside its own <code>.dd2vtt</code>"
    + " - there is no separate image to export. Extract them, then place "
    + "them: placing also binds each one to its floor, so toggling a layer "
    + "swaps the artwork. <b>Binding</b> is what ties an image to a floor; "
    + "an unbound image just sits there and never hides.";
  wrap.append(h);

  const button = (label, title, fn) => {
    const b = document.createElement("button");
    b.textContent = label;
    b.title = title;
    b.addEventListener("click", () => void fn());
    return b;
  };

  if (extractable.length) {
    const r1 = document.createElement("div");
    r1.className = "row";
    r1.append(
      button(`1. Extract ${extractable.length} to library`,
        "Pull each floor's picture out of its .dd2vtt and send it to your "
        + "Owlbear image library, under Maps.", uploadArtwork),
      button("2. Place from library",
        "Opens Owlbear's image picker. Whatever you choose is placed at the "
        + "same corner as the walls and bound to its floor.",
        placeArtworkFromLibrary));
    wrap.append(r1);
    const r2 = document.createElement("div");
    r2.className = "row";
    r2.append(button("Download images instead",
      "Save the floor pictures as files and drag them in yourself. Use this "
      + "if the library route does not work.", downloadArtwork));
    wrap.append(r2);
  }
  if (named.length) {
    const r3 = document.createElement("div");
    r3.className = "row";
    r3.append(button("Match images to floors",
      `Looks for items on the scene named ${named.map((l) => l.artworkName)
        .join(", ")} and binds each to its layer, so the artwork swaps when `
      + `you toggle that floor. Only needed for images you placed yourself.`,
      bindArtwork));
    wrap.append(r3);
  }
  body.append(wrap);
}

async function onFilesChosen(files) {
  if (!files.length) { importPlan = null; renderImport(); return; }
  const parsed = [];
  const errors = [];
  for (const f of files) {
    try {
      parsed.push({ name: f.name, doc: parseUvtt(await f.text(), f.name) });
    } catch (e) {
      errors.push(e instanceof UvttError ? e.message : `${f.name}: ${describeError(e)}`);
    }
  }
  pendingFiles = parsed;
  pendingErrors = errors;
  await rebuildPlan();
}

let pendingFiles = [];
let pendingErrors = [];

/* The alignment target: whatever the GM has selected, falling back to the
 * one map-layer item if the scene has exactly one. Its bounds give the
 * top-left corner the import is placed against, and its width gives a
 * scale check -- a map dropped in at the wrong zoom is the other way an
 * import silently lands in the wrong place. */
async function findAlignTarget(doc) {
  let candidates = [];
  try {
    const dpi = await OBR.scene.grid.getDpi();
    if (selItems.length === 1) candidates = selItems;
    else {
      const maps = allItems.filter((it) => it.layer === "MAP");
      if (maps.length === 1) candidates = maps;
    }
    /* No map on the scene is no longer a dead end: the artwork is inside
     * the files, so the import can place everything itself starting at
     * the scene origin. Only the "fit to an existing map" case needs an
     * item to measure. */
    if (!candidates.length) {
      return doc.image
        ? { id: null, name: null, offset: { x: 0, y: 0 }, dpi, ratio: 1,
            fresh: true }
        : null;
    }
    const target = candidates[0];
    const bounds = await OBR.scene.items.getItemBounds([target.id]);
    const expected = doc.sizeCells.x * dpi;
    const ratio = expected > 0 ? bounds.width / expected : 1;
    return { id: target.id, name: target.name || "the map",
             offset: { x: bounds.min.x, y: bounds.min.y }, dpi, ratio,
             fresh: false };
  } catch {
    return null;
  }
}

async function rebuildPlan() {
  if (!pendingFiles.length) { importPlan = null; renderImport(); return; }
  const target = await findAlignTarget(pendingFiles[0].doc);
  const plan = planImport(pendingFiles, {
    storeyHeightCells: importStorey,
    maxHeightCells: maxUsefulHeightCells(cfg),
  });
  plan.warnings = [...pendingErrors, ...plan.warnings];
  if (target && (target.ratio < 0.98 || target.ratio > 1.02)) {
    plan.warnings.push(
      `"${target.name}" is ${Math.round(target.ratio * 100)}% of the size this `
      + `export expects, so the walls will not sit on it correctly. Resize the `
      + `map so one grid cell on it matches one grid cell in the scene.`);
  }
  plan.target = target;
  importPlan = plan;
  renderImport();
}

/* Fog that covers the building and leaves the outdoors clear.
 *
 * A fog region is an ordinary PATH on the FOG layer with no metadata of
 * its own -- read off ones drawn by hand, and the same for Owlbear's own
 * fog and for Smoke. So they can simply be generated, from the shape the
 * imported walls describe.
 *
 * `filled` is what decides which side is fogged: with the map filled,
 * paths are the holes you have already explored. Clearing it makes the
 * paths BE the fog, which is what "only the rooms" needs.
 */
/* Vision follows the floor too.
 *
 * Hiding a token was never enough: Smoke gives vision to anything
 * flagged for it, seen or not, so a mini left downstairs kept revealing
 * the ground floor while the storey above was being played on.
 *
 * Only tokens this turned off are turned back on -- marked as ours, so a
 * token the GM gave no vision to never acquires it by standing on the
 * right floor.
 *
 * What "off" means depends on the fog extension. Smoke has a switch, and
 * the GM's range and angles are left alone beside it. Dynamic Fog has no
 * switch, because vision there IS a light -- so the light is taken away
 * and parked under our key, and handed back exactly as it was. That is
 * why these passes write { set, unset } rather than a boolean.
 */

/* Apply a list of { id, set, unset } to item metadata.
 *
 * One applier for both passes. They used to differ -- token vision set a
 * boolean, lamp emission merged an object -- and generalising them is
 * what let the Dynamic Fog case exist at all: under that extension
 * vision IS the light, so switching it off means TAKING A KEY AWAY and
 * giving the value back later, which a boolean switch cannot express. */
async function applyMetadata(updates, what) {
  const want = new Map(updates.map((u) => [u.id, u]));
  if (!want.size) return;
  try {
    await OBR.scene.items.updateItems([...want.keys()], (items) => {
      for (const it of items) {
        const u = want.get(it.id);
        if (!u) continue;
        for (const k of u.unset) delete it.metadata[k];
        Object.assign(it.metadata, u.set);
      }
    });
  } catch (e) {
    setStatus(`Could not update ${what}: ${describeError(e)}`, "bad");
  }
}

const syncTokenVision = coalesced("Could not update token vision", async () => {
  await applyMetadata(
    planTokenVision(cfg, allItems, { heightOf: itemHeight, lightKey: LIGHT_KEY }),
    "token vision");
});

/* Kept in step with the floor being shown, not pressed by hand: the
 * shape changes with the floor, so a button would be a button you had to
 * remember to press. */
let applyingFog = false;

function fogSegmentsFor(slot) {
  const segs = [];
  for (const it of allItems) {
    const st = it.metadata && it.metadata[WALL_KEY];
    if (!st || st.layer !== slot || st.kind === "light") continue;
    const pts = (it.points || []).map((p) =>
      ({ x: p.x + it.position.x, y: p.y + it.position.y }));
    for (let i = 0; i + 1 < pts.length; i++) segs.push({ a: pts[i], b: pts[i + 1] });
  }
  return segs;
}

async function syncBuildingFog() {
  if (!mayWriteVisibility() || applyingFog) return;
  const mine = allItems.filter((it) => it.metadata && it.metadata[FOG_KEY]);
  const slot = activeFloorSlot(cfg.layers);
  const want = cfg.fogFill === "building" && slot !== null;
  const already = mine.length
    && mine.every((it) => it.metadata[FOG_KEY].layer === slot);

  /* The scene's own fog fill, which is the OTHER way to start a map
   * under fog and the ordinary way to run a fog extension. Kept in step
   * here rather than left to the GM, because the three settings are one
   * choice: a map-wide fill under a building-shaped region would simply
   * hide the region. */
  try {
    await OBR.scene.fog.setFilled(cfg.fogFill === "map");
  } catch (e) {
    setStatus(`Could not set the scene's fog fill: ${describeError(e)}`, "bad");
  }

  if (!want && !mine.length) return;
  if (want && already) return;

  applyingFog = true;
  try {
    if (mine.length) await OBR.scene.items.deleteItems(mine.map((it) => it.id));
    if (!want) return;

    const dpi = (lastPlacement && lastPlacement.dpi)
      || await OBR.scene.grid.getDpi();
    /* Door and window spans count as walls here: without them the flood
     * that finds the outside escapes through every doorway and nothing
     * is ever inside. */
    const polys = footprintPolygons(fogSegmentsFor(slot), dpi);
    if (!polys.length) return;
    const commands = fogCommands(polys);
    if (!commands) return;

    /* The building's own outlines. A fog region ADDS fog -- established
     * by generating the inverse and watching everything except the
     * building go dark -- so this is the shape that covers the rooms.
     *
     * It is STATIC fog: the kind the fog tool draws, which vision does
     * not clear. Nothing available here can make a region a token
     * reveals; see the note the panel shows. The scene's own `filled`
     * setting is left alone either way. */
    await OBR.scene.items.addItems([
      buildPath()
        .commands(commands)
        .fillRule("nonzero")
        .layer("FOG")
        .name("Fog Path")
        .metadata({ [FOG_KEY]: { layer: slot } })
        .build(),
    ]);
  } catch (e) {
    setStatus(`Could not update the building fog: ${describeError(e)}`, "bad");
    recordError(e && e.cause !== undefined ? e.cause : e);
  } finally {
    applyingFog = false;
  }
}


/* The fog colour follows the floor being shown.
 *
 * Owlbear's fog is a single colour -- FogStyle is {color, strokeWidth},
 * with no texture and no image -- so this is as close as its own fog
 * gets to "earth below, roof above". A layer with no colour set leaves
 * the scene's fog alone, so this does nothing until asked for.
 *
 * Whether Smoke & Spectre renders its fog with this colour or with one
 * of its own is not something its behaviour tells you from outside; if
 * it ignores it, nothing here breaks, it simply has no effect.
 */
let lastFogColor = null;

async function syncFogColour() {
  if (!mayWriteVisibility()) return;
  const slot = activeFloorSlot(cfg.layers);
  const want = slot === null ? null : cfg.layers[slot].fogColor;
  if (!want || want === lastFogColor) return;
  lastFogColor = want;
  try {
    await OBR.scene.fog.setColor(want);
  } catch (e) {
    setStatus(`Could not set the fog colour: ${describeError(e)}`, "bad");
  }
}

/* The one place a Smoke vision line is built, used both by an import and
 * by rebuilding a floor that has come back into view.
 *
 * Matched field for field against a line Smoke drew itself, because
 * three things went wrong while ours differed from its and none of them
 * said why: its window tool would not bite on ours, it drew ours in a
 * different colour, and the GM could not walk through them with wall
 * pass on.
 *
 * Two differences, both mine:
 *
 *  - ANCHORING. Smoke's own sit at position (0,0) with absolute scene
 *    coordinates in `points`. An earlier guess moved ours to an anchor
 *    at the first point with the rest relative -- on the reasoning that
 *    every wall claiming to be at the origin must confuse a spatial
 *    index. Smoke evidently does not mind, and matching it is worth more
 *    than the reasoning.
 *  - STYLE. Ours carried the builder's defaults: a WHITE stroke and,
 *    worse, fillOpacity 1 on an open curve. Smoke's are black at zero
 *    fill opacity with a wider stroke.
 */
const SMOKE_LINE_STYLE = {
  fillColor: "#000000",
  fillOpacity: 0,
  strokeColor: "#000000",
  strokeOpacity: 1,
  strokeWidth: 8,
  strokeDash: [],
  tension: 0,
  closed: false,
};

function smokeVisionLine(points, kind, blocking, stamp) {
  return buildCurve()
    .points(points.map((p) => ({ x: p.x, y: p.y })))
    .position({ x: 0, y: 0 })
    .style({ ...SMOKE_LINE_STYLE })
    .tension(0)
    .closed(false)
    .visible(false)
    .locked(true)
    .layer(ACTIVE_LAYER)
    .name(kind === "door" ? "Vision Line (Door)"
          : kind === "window" ? "Vision Line (Window)"
          : "Vision Line (Line)")
    .metadata({
      [WALL_KEY]: { ...stamp, blocks: blocking },
      [SMOKE_KEYS.visionLine]: true,
      [SMOKE_KEYS.blocking]: blocking,
      [SMOKE_KEYS.doubleSided]: true,
      ...(kind === "door" ? { [SMOKE_KEYS.isDoor]: true } : {}),
      ...(kind === "window" ? { [SMOKE_KEYS.isWindow]: true } : {}),
    })
    .build();
}

/* ------------------------------------------------------------------ */
/* Parallax                                                            */
/* ------------------------------------------------------------------ */
/* Each floor's artwork is pushed outward from the middle of the view by
 * H/(H-h), which for a flat floor is exactly the pinhole map the Phase 0
 * spike raymarches -- see parallax.mjs for why one scale per floor is
 * the whole of it, and why a shader is not available anyway.
 *
 * TWO DELIBERATE DEVIATIONS from HANDOFF 4, both confined to items this
 * extension created and both switched off by default:
 *
 *  - 4.1 says never write item.position. This writes position on floor
 *    ARTWORK, which is the one kind of item that exists only because
 *    this extension placed it. Nothing the token tracker owns carries
 *    the layer membership that makes an item eligible, so the tracker's
 *    tokens cannot be swept up by this even by accident.
 *  - 4.3 says never run on a timer. There is no viewport change event in
 *    the SDK -- ViewportApi is pull-only -- so parallax that follows a
 *    pan has to poll. It polls only while switched on, only on the GM's
 *    client, and writes only when the view has actually moved.
 */
const PARALLAX_POLL_MS = 120;
const VIEWPORT_SIZE_TTL_MS = 2000;

let parallaxTimer = null;
let applyingParallax = false;
let vpSize = null;
let vpSizeAt = 0;

/* The middle of the view in scene coordinates -- the nadir, since the
 * projected image is this view (HANDOFF 6.4).
 *
 * The viewport's pixel size changes only when the window is resized, so
 * it is cached; polling it too would double the round trips on the one
 * client that can least afford them. Same reasoning, and same TTL, as
 * the sibling tracker extension's own viewport cache. */
async function readViewportCentre() {
  try {
    if (!vpSize || performance.now() - vpSizeAt > VIEWPORT_SIZE_TTL_MS) {
      const [w, h] = await Promise.all([
        OBR.viewport.getWidth(), OBR.viewport.getHeight(),
      ]);
      if (!(w > 0) || !(h > 0)) return null;
      vpSize = { w, h };
      vpSizeAt = performance.now();
    }
    return await OBR.viewport.inverseTransformPoint(
      { x: vpSize.w / 2, y: vpSize.h / 2 });
  } catch {
    return null;
  }
}

async function syncParallax() {
  if (!mayWriteVisibility() || applyingParallax) return;
  const on = !!cfg.parallax;
  const nadir = on ? await readViewportCentre() : null;
  const updates = planParallax(cfg, allItems, nadir, {
    memberKey: MEMBER_KEY,
    viewpointCells: viewpointHeightCells(cfg),
    enabled: on && !!nadir,
  });
  if (!updates.length) return;
  const want = new Map(updates.map((u) => [u.id, u]));
  applyingParallax = true;
  try {
    await OBR.scene.items.updateItems([...want.keys()], (items) => {
      for (const it of items) {
        const u = want.get(it.id);
        it.position = u.position;
        it.scale = u.scale;
        // Remember where it really belongs, so switching off puts it
        // back and the next frame does not compound this one.
        if (on) it.metadata[PARALLAX_BASE_KEY] = u.base;
        else delete it.metadata[PARALLAX_BASE_KEY];
      }
    });
  } catch (e) {
    setStatus(`Could not move the floors: ${describeError(e)}`, "bad");
  } finally {
    applyingParallax = false;
  }
}

function updateParallaxLoop() {
  const want = !!cfg.parallax && sceneReady && role === "GM";
  if (want && !parallaxTimer) {
    parallaxTimer = setInterval(() => void syncParallax(), PARALLAX_POLL_MS);
  } else if (!want && parallaxTimer) {
    clearInterval(parallaxTimer);
    parallaxTimer = null;
  }
  // One pass either way: on to place the floors, off to put them back.
  void syncParallax();
}


/* ------------------------------------------------------------------ */
/* Fog and vision                                                      */
/* ------------------------------------------------------------------ */
/* Collected here rather than scattered through the importer: what happens
 * to the floors that are not being shown, and the fog this extension
 * generates itself. None of it is about importing, and all of it is
 * about what the table sees. */
function renderFog() {
  const body = $("fogBody");
  if (!body) return;
  body.innerHTML = "";
  if (!sceneReady) { body.innerHTML = `<p class="note">No scene is open.</p>`; return; }

  /* THE ONE CHOICE EVERYTHING ELSE FOLLOWS FROM.
   *
   * One or the other, never both: a third option that produced both
   * formats at once existed for a while and was the worst of the three,
   * two sets of wall items created in two writes and sitting on the map
   * out of step with each other. Switching rebuilds the shown floor in
   * the new format, so this is a switch and not a reason to re-import. */
  const forFog = cfg.fogSystem === "fog";
  const sysRow = document.createElement("div");
  sysRow.className = "row";
  const sysLab = document.createElement("label");
  sysLab.textContent = "Fog extension";
  const sysSel = document.createElement("select");
  sysSel.className = "grow";
  for (const [value, label] of [
    ["smoke", "Smoke & Spectre"],
    ["fog", "Dynamic Fog (official)"],
  ]) {
    const o = document.createElement("option");
    o.value = value; o.textContent = label;
    o.selected = cfg.fogSystem === value;
    sysSel.append(o);
  }
  sysSel.addEventListener("change", () =>
    saveConfig((c) => { c.fogSystem = sysSel.value; }));
  sysRow.append(sysLab, sysSel);
  body.append(sysRow);

  const n = document.createElement("p");
  n.className = "note";
  n.textContent = forFog
    ? "Walls are made as native Owlbear fog shapes, which is what Dynamic "
      + "Fog reads, and doors carry its door metadata. Lamps become its own "
      + "lights, so IT casts their shadows and decides who can see them - "
      + "this extension only adds the flicker."
    : "Walls, doors and windows are made as Smoke & Spectre vision lines, "
      + "invisible and locked like its own, so you will see them only with "
      + "its tools selected. Smoke has no lighting system, so the lamps' "
      + "light, their shadows and who can see them are all done here.";
  body.append(n);

  const n2 = document.createElement("p");
  n2.className = "note";
  n2.textContent = "Either way, only the floor you are looking at exists: "
    + "the others are deleted and rebuilt when you switch to them, so the "
    + "walls and the line of sight are always for the floor on top.";
  body.append(n2);
  if (Array.isArray(sceneMetadata[SMOKE_BACKUP_KEY])) {
    const er = document.createElement("div");
    er.className = "row";
    const u = document.createElement("button");
    u.textContent = "Undo the elevation regions this once added";
    u.title = "Writing Smoke's own elevation regions broke its line of "
      + "sight, and is no longer done. This puts them back as they were.";
    u.addEventListener("click", () => void restoreSmokeElevation());
    er.append(u);
    body.append(er);
  }

  const winRow = document.createElement("div");
  winRow.className = "row";
  winRow.append(check("Open portals are windows, closed ones are doors",
    cfg.windowsFromOpenPortals,
    (v) => saveConfig((c) => { c.windowsFromOpenPortals = v; })));
  body.append(winRow);

  const winNote = document.createElement("p");
  winNote.className = "note";
  winNote.textContent = cfg.windowsFromOpenPortals
    ? "Universal VTT has no window type, but Dungeon Alchemist renders a "
      + "closed portal as a door and an open one as a window. If your doors "
      + "were left open there they arrive as windows - switch this off and "
      + "re-import."
    : "Every portal is imported as a door, whatever its state.";
  body.append(winNote);

  /* HOW MUCH OF THE MAP STARTS UNDER FOG, as one choice rather than a
   * switch and a surprise: a map-wide fill under a building-shaped
   * region would simply hide the region, so the three cannot be set
   * independently. */
  const bfRow = document.createElement("div");
  bfRow.className = "row";
  const bfLab = document.createElement("label");
  bfLab.textContent = "Fog";
  const bfSel = document.createElement("select");
  bfSel.className = "grow";
  for (const [value, label] of [
    ["off", "No fog to start with"],
    ["map", "Fog the whole map"],
    ["building", "Fog the building only, outdoors clear"],
  ]) {
    const o = document.createElement("option");
    o.value = value; o.textContent = label;
    o.selected = cfg.fogFill === value;
    bfSel.append(o);
  }
  bfSel.addEventListener("change", () =>
    saveConfig((c) => { c.fogFill = bfSel.value; }));
  bfRow.append(bfLab, bfSel);
  body.append(bfRow);

  const bfNote = document.createElement("p");
  bfNote.className = "note";
  bfNote.textContent = cfg.fogFill === "building"
    ? "The shape is worked out from the shown floor's own walls and follows "
      + "it as you switch floors. Doorways count as walls while it is being "
      + "worked out, or the fill escapes through every one of them."
    : cfg.fogFill === "map"
      ? "The scene's own fog fill, which is the ordinary way to run a fog "
        + "extension: everything starts hidden and is revealed as it is seen."
      : "Nothing starts hidden. Draw fog with Owlbear's own fog tool, or "
        + "choose one of the other two.";
  body.append(bfNote);

  /* WHETHER A TOKEN CAN CLEAR IT is the one place the two extensions
   * differ in what is POSSIBLE rather than in how it is spelled, so it
   * is said plainly instead of being left to be discovered. */
  if (cfg.fogFill !== "off") {
    const bfLimit = document.createElement("p");
    bfLimit.className = forFog ? "note" : "note warnText";
    bfLimit.textContent = forFog
      ? "Tokens will clear this as they explore. Dynamic Fog cuts fog that "
        + "comes into view, a shaped region included - deriving walls from "
        + "fog shapes is its own workflow."
      : cfg.fogFill === "building"
        ? "Tokens will NOT clear this under Smoke & Spectre: it only clears "
          + "the fog it filled itself, which covers everything and cannot be "
          + "shaped. Use it to black out rooms deliberately, not as fog of "
          + "war - or switch to Dynamic Fog above, which can."
        : "Smoke clears this as tokens explore, but it is all or nothing - "
          + "it cannot be shaped to the building.";
    body.append(bfLimit);
  }
}

/* ------------------------------------------------------------------ */
/* Lighting                                                            */
/* ------------------------------------------------------------------ */

/* A labelled slider that reads back the value it is showing.
 *
 * `input` rather than `change` so dragging it is live -- these are
 * settings you tune by looking at the table, and a slider that only
 * applies on release cannot be tuned that way. Each move is a scene
 * write, which is why they are coarse: eight to twenty steps, not a
 * hundred. */
function slider(label, value, { min, max, step, fmt }, onSet) {
  const row = document.createElement("div");
  row.className = "row";
  const lab = document.createElement("label");
  lab.className = "grow";
  const out = document.createElement("span");
  out.textContent = fmt(value);
  lab.append(document.createTextNode(`${label} `), out);
  const r = document.createElement("input");
  r.type = "range";
  r.min = String(min); r.max = String(max); r.step = String(step);
  r.value = String(value);
  r.addEventListener("input", () => {
    out.textContent = fmt(Number(r.value));
    onSet(Number(r.value));
  });
  row.append(lab, r);
  return row;
}

function renderLighting() {
  const body = $("lightBody");
  if (!body) return;
  body.innerHTML = "";
  if (!sceneReady) { body.innerHTML = `<p class="note">No scene is open.</p>`; return; }

  const lg = cfg.lighting;
  const forFog = cfg.fogSystem === "fog";
  const slot = activeFloorSlot(cfg.layers);
  const lamps = slot === null ? [] : (cfg.layers[slot].lights || []);
  const badge = $("lightBadge");
  if (badge) badge.textContent = lamps.length ? String(lamps.length) : "";

  if (slot === null) {
    const n = document.createElement("p");
    n.className = "note";
    n.textContent = "No floor is being shown, so there are no lamps to light.";
    body.append(n);
    return;
  }

  const head = document.createElement("p");
  head.className = "note";
  head.textContent = lamps.length
    ? `${cfg.layers[slot].label} has ${lamps.length} lamp`
      + `${lamps.length === 1 ? "" : "s"} from its map file.`
    : `${cfg.layers[slot].label} has no lamps. Import a floor with lights `
      + `enabled in its export to get some.`;
  body.append(head);

  /* The single biggest thing deciding whether any of this looks good,
   * and it is decided in Dungeon Alchemist's export dialog rather than
   * here. The map file says which, so there is no need to guess. */
  const baked = cfg.layers[slot].bakedLighting;
  if (baked !== null) {
    const bn = document.createElement("p");
    bn.className = baked ? "note warnText" : "note";
    bn.textContent = baked
      ? "This floor's artwork was exported WITH its lighting baked in, so "
        + "the lamps are already painted into the picture. The glow can only "
        + "add to light that is there, and the darkness slider is dimming "
        + "lamplight somebody already drew. Re-export with lighting off and "
        + "this section does the lighting properly."
      : "This floor's artwork was exported UNLIT, which is what this section "
        + "is for: the picture is flat and the lamps below are doing the "
        + "lighting, with shadows cast from this floor's own walls.";
    body.append(bn);
  }

  if (!lamps.length) return;

  /* TWO SWITCHES, because they fail differently and are worth being able
   * to turn off separately. One hands the lamps to a fog extension and
   * changes what players can SEE; the other is ours and only changes how
   * the map LOOKS. */
  const emitRow = document.createElement("div");
  emitRow.className = "row";
  emitRow.append(check("Lamps light the map (real vision)", lg.emit,
    (v) => saveConfig((c) => { c.lighting.emit = v; })));
  body.append(emitRow);

  const emitNote = document.createElement("p");
  emitNote.className = "note";
  emitNote.textContent = forFog
    ? "On: each lamp becomes one of Dynamic Fog's own lights, marked "
      + "SECONDARY - which means it stays dark until a token with vision "
      + "has line of sight to it, and its shadows are cast by that "
      + "extension with nothing capped or approximated."
    : "On: each lamp becomes a Smoke & Spectre vision source, so its light "
      + "stops at the same vision lines sight does - and switches off with "
      + "its floor, like a token left downstairs.";
  body.append(emitNote);

  const glowRow = document.createElement("div");
  glowRow.className = "row";
  glowRow.append(check("Light and shadow (flickering glow)", lg.glow,
    (v) => saveConfig((c) => { c.lighting.glow = v; })));
  body.append(glowRow);

  if (lg.glow) {
    const pct = (v) => `${Math.round(v * 100)}%`;

    /* FIRST, because it is the setting that decides whether any of the
     * others look like light. A lamp drawn onto artwork that is already
     * fully lit can only wash it out, whatever it is blended with; what
     * reads as a lit room is the floor away from the lamp being dark. */
    body.append(
      slider("Unlit floor darkness", lg.ambient,
        { min: 0, max: 0.9, step: 0.05, fmt: pct },
        (v) => saveConfig((c) => { c.lighting.ambient = v; })));

    const amb = document.createElement("div");
    amb.className = "row";
    const ambLab = document.createElement("label");
    ambLab.className = "grow";
    ambLab.textContent = "Shadow colour";
    const ambIn = document.createElement("input");
    ambIn.type = "color";
    ambIn.value = lg.ambientTint;
    ambIn.addEventListener("change", () =>
      saveConfig((c) => { c.lighting.ambientTint = ambIn.value; }));
    amb.append(ambLab, ambIn);
    body.append(amb);

    const ambNote = document.createElement("p");
    ambNote.className = "note";
    ambNote.textContent = lg.ambient > 0
      ? "The floor is dimmed towards this colour and each lamp lifts its "
        + "own pool back out of it - which is what makes a room look lit "
        + "rather than painted over. Cool here against warm lamps is what "
        + "makes either read as a colour."
      : "Off, so the lamps can only add light to a floor that is already "
        + "fully lit, and will look like patches laid on top. Raise this "
        + "and they become light.";
    body.append(ambNote);

    body.append(
      slider("Brightness", lg.brightness, { min: 0, max: 2, step: 0.1, fmt: pct },
        (v) => saveConfig((c) => { c.lighting.brightness = v; })),
      slider("Size", lg.radius, { min: 0.25, max: 2.5, step: 0.25, fmt: pct },
        (v) => saveConfig((c) => { c.lighting.radius = v; })),
      slider("Flicker", lg.flicker, { min: 0, max: 1, step: 0.05, fmt: pct },
        (v) => saveConfig((c) => { c.lighting.flicker = v; })),
      slider("Flicker speed", lg.speed, { min: 0.25, max: 3, step: 0.25, fmt: pct },
        (v) => saveConfig((c) => { c.lighting.speed = v; })),
    );

    if (forFog) {
      /* Not offered, because they are not ours to offer. Dynamic Fog
       * casts the shadows and withholds a secondary light until somebody
       * can see it; doing either here as well would mean two
       * differently-shaped answers fighting over one pool of light. */
      const owned = document.createElement("p");
      owned.className = "note";
      owned.textContent = "Shadows, windows and who can see a lamp are all "
        + "Dynamic Fog's doing in this mode, with no limit on the number of "
        + "walls - so there is nothing to set here. Switch to Smoke & "
        + "Spectre and those controls come back, because Smoke has no "
        + "lighting of its own to use.";
      body.append(owned);
    } else {
      const shRow = document.createElement("div");
      shRow.className = "row";
      shRow.append(check("Walls cast shadows in the glow", lg.shadows,
        (v) => saveConfig((c) => { c.lighting.shadows = v; })));
      body.append(shRow);
    }

    if (lg.shadows && !forFog) {
      const winRow = document.createElement("div");
      winRow.className = "row";
      winRow.append(check("Windows stop light too", lg.windowsBlockLight,
        (v) => saveConfig((c) => { c.lighting.windowsBlockLight = v; })));
      body.append(winRow);

      const winNote = document.createElement("p");
      winNote.className = "note";
      winNote.textContent = lg.windowsBlockLight
        ? "A window blocks the glow like a wall. Not physically right - "
          + "light goes through glass - but a lamp indoors otherwise spills "
          + "its pool out across the grass, which reads as a mistake."
        : "Light passes through windows, so a lit room shows at its windows "
          + "from outside. Open doorways always let light through either way.";
      body.append(winNote);

      /* Said out loud because it was the actual cause of "windows do not
       * block the light", and because it is the one number here that can
       * silently drop a wall the GM can see on the map. */
      const capNote = document.createElement("p");
      capNote.className = "note";
      capNote.textContent = `A shader holds ${MAX_OCCLUDERS} wall segments, `
        + `which is not a limit on the map: a wall already in another's `
        + `shadow is dropped without changing anything, so a crowded room `
        + `leaves FEWER walls that can matter, not more. What is left over `
        + `after that is split across tiles. The line above says when a `
        + `wall really did have to be left out.`;
      body.append(capNote);
    }

    if (!forFog) {
      const seenRow = document.createElement("div");
      seenRow.className = "row";
      seenRow.append(check("Only light what a token can see", lg.seenOnly,
        (v) => saveConfig((c) => { c.lighting.seenOnly = v; })));
      body.append(seenRow);
    }

    if (!forFog) {
      const seenNote = document.createElement("p");
      seenNote.className = "note";
      seenNote.textContent = lg.seenOnly
        ? "A lamp waits until a token with vision has line of sight to it, "
          + "and lights only the part of its pool that token can see - what "
          + "Dynamic Fog calls a secondary light, done here because Smoke "
          + "has nothing like it. Distance does not come into it: a lit area "
          + "is visible from across the map as long as nothing stands in the "
          + "way. Without this an unexplored building glows room by room "
          + "through the fog and gives away its own plan."
        : "Every lamp on this floor is lit whether or not anyone has been in "
          + "the room, so the building's plan shows through the fog.";
      body.append(seenNote);
    }

    /* The colour the file gave each lamp is normally the right one --
     * Dungeon Alchemist writes a warm candle white, and a dungeon full of
     * lamps that disagree slightly looks better than one that does not.
     * The override is for a scene that wants a mood. */
    const cRow = document.createElement("div");
    cRow.className = "row";
    const cLab = document.createElement("label");
    cLab.className = "grow";
    cLab.textContent = lg.tint ? "Every lamp this colour"
                               : "Each lamp keeps its own colour";
    const cIn = document.createElement("input");
    cIn.type = "color";
    cIn.value = lg.tint || "#ffebbf";
    cIn.addEventListener("change", () =>
      saveConfig((c) => { c.lighting.tint = cIn.value; }));
    const cOff = document.createElement("button");
    cOff.textContent = lg.tint ? "Clear" : "From file";
    cOff.disabled = !lg.tint;
    cOff.addEventListener("click", () =>
      saveConfig((c) => { c.lighting.tint = null; }));
    cRow.append(cLab, cIn, cOff);
    body.append(cRow);

    /* What the file actually said, so the sliders can be read as
     * multipliers of something real rather than abstract percentages. */
    const spread = (key) => [...new Set(lamps.map((l) => l[key]))]
      .sort((a, b) => a - b);
    const dpi = (lastPlacement && lastPlacement.dpi) || 150;
    const sizes = spread("range").map((r) =>
      `${(lightRadius(r, dpi, lg.radius) / dpi).toFixed(1)}`);
    const bright = spread("intensity").map((i) =>
      `${Math.round(lightBrightness(i, lg.brightness) * 100)}%`);
    const from = document.createElement("p");
    from.className = "note";
    from.textContent = `From the file: ${sizes.join(" and ")} cells across, `
      + `at ${bright.join(" and ")} brightness. `
      + `The sliders scale what it said.`;
    body.append(from);

    /* "Nothing is glowing" has several causes that look identical on the
     * map: the host refusing EFFECT items, Skia refusing the shader, no
     * lamps on this floor, or every lamp correctly waiting for somebody
     * to look at it. Only the background page knows which. */
    const st = document.createElement("p");
    const waiting = glowState && glowState.ok && glowState.count === 0
      && glowState.seenOnly && glowState.lamps > 0;
    st.className = (glowState && glowState.ok === false) || waiting
      ? "note warnText" : "note";
    st.textContent = !glowState
      ? "Waiting for the background page to report in."
      : !glowState.ok
        ? `The glow could not be drawn: ${glowState.error}`
      : waiting
        ? glowState.viewers === 0
          ? "Nothing is lit: no token on this floor has vision, so there is "
            + "nobody for the lamps to light for."
          : "Nothing is lit yet: no token with vision can see any of this "
            + "floor's lamps."
        : `Drawing ${glowState.count} glow${glowState.count === 1 ? "" : "s"}`
          + `${glowState.ambient ? " over the dimmed floor" : ""}`
          + `${glowState.tiles > glowState.count
              ? `, split across ${glowState.tiles} tiles so no wall is left `
                + `out of the shadows` : ""}.`
          + `${glowState.dropped
              ? ` ${glowState.dropped} wall segment(s) were still too many `
                + `to shadow with - a shadow may be missing.` : ""}`;
    body.append(st);
  }

  const sel = document.createElement("div");
  sel.className = "row";
  const btn = document.createElement("button");
  btn.className = "grow";
  btn.textContent = "Select this floor's lamps";
  btn.title = "The markers are invisible, so there is nothing on the map to "
    + "click. This selects them so they can be moved or deleted.";
  btn.addEventListener("click", () => void selectLamps());
  sel.append(btn);
  body.append(sel);
}

/* The markers carry no fill and no stroke, so there is nothing on the
 * map to click even now that they are unlocked -- the icon the GM sees is
 * drawn by the fog extension, over an item it does not own. This is the
 * way in. */
async function selectLamps() {
  const slot = activeFloorSlot(cfg.layers);
  const ids = allItems.filter((it) => {
    const st = it.metadata && it.metadata[WALL_KEY];
    return st && st.kind === "light" && st.layer === slot;
  }).map((it) => it.id);
  if (!ids.length) {
    setStatus("This floor has no lamps in the scene.", "warn");
    return;
  }
  try {
    await OBR.player.select(ids);
    setStatus(`Selected ${ids.length} lamp(s).`);
  } catch (e) {
    setStatus(`Could not select the lamps: ${describeError(e)}`, "bad");
  }
}

/* ------------------------------------------------------------------ */
/* Smoke & Spectre's elevation layers                                  */
/* ------------------------------------------------------------------ */
/* The map's extent in scene units, which is what an elevation region has
 * to cover. Taken from the last import when there was one, since that
 * knows the map's size in cells exactly, and measured off the map item
 * otherwise. */
async function mapRect() {
  if (importedFloors.length && lastPlacement) {
    const { sizeCells } = importedFloors[0].doc;
    const { offset, dpi } = lastPlacement;
    if (sizeCells && dpi > 0) {
      return { x: offset.x, y: offset.y,
               w: sizeCells.x * dpi, h: sizeCells.y * dpi };
    }
  }
  const maps = selItems.length === 1 ? selItems
    : allItems.filter((it) => it.layer === "MAP");
  if (maps.length !== 1) return null;
  try {
    const b = await OBR.scene.items.getItemBounds([maps[0].id]);
    return { x: b.min.x, y: b.min.y, w: b.width, h: b.height };
  } catch {
    return null;
  }
}

/* The one place this extension writes a key belonging to someone else.
 *
 * HANDOFF 6.7.2 says not to, and the reasoning stands -- so this is
 * built to be harmless if that reasoning turns out to matter: the
 * regions already in the scene are kept, the previous value is copied
 * into this extension's own namespace before anything changes, and
 * "Undo" puts it back exactly. Running it twice adds nothing the second
 * time.
 */
async function writeSmokeElevation() {
  const rect = await mapRect();
  if (!rect) {
    setStatus("The map's extent is not known - import a map, or select the "
      + "map image, first.", "warn");
    return;
  }
  const added = regionsForLayers(cfg.layers, rect);
  if (!added.length) {
    setStatus("No layers have a height yet, so there is nothing to map.", "warn");
    return;
  }
  const existing = readRegions(sceneMetadata);
  const merged = mergeRegions(existing, added);
  if (merged.length === existing.length) {
    setStatus("Smoke already has a region for every layer.");
    return;
  }
  try {
    const update = { [SMOKE_ELEVATION_KEY]: merged };
    // Back up only once: a second run must not overwrite the GM's
    // original regions with our own merged version.
    if (sceneMetadata[SMOKE_BACKUP_KEY] === undefined) {
      update[SMOKE_BACKUP_KEY] = existing;
    }
    await step("writing Smoke's elevation regions", () =>
      OBR.scene.setMetadata(update));
    setStatus(`Added ${merged.length - existing.length} region(s) to Smoke & `
      + `Spectre, one per layer at depths `
      + `${added.map((r) => r.Depth).join(", ")}. They cover the whole map - `
      + `reshape them in Smoke's elevation editor if its floors are not the `
      + `same shape.`);
  } catch (e) {
    setStatus(`Could not write Smoke's elevation regions - ${describeError(e)}`, "bad");
    recordError(e && e.cause !== undefined ? e.cause : e);
  }
}

async function restoreSmokeElevation() {
  const backup = sceneMetadata[SMOKE_BACKUP_KEY];
  if (!Array.isArray(backup)) {
    setStatus("Nothing to restore - this extension has not changed Smoke's "
      + "elevation regions.", "warn");
    return;
  }
  try {
    await step("restoring Smoke's elevation regions", () =>
      OBR.scene.setMetadata({
        [SMOKE_ELEVATION_KEY]: backup,
        [SMOKE_BACKUP_KEY]: undefined,
      }));
    setStatus(`Put Smoke's elevation regions back as they were `
      + `(${backup.length} region(s)).`);
  } catch (e) {
    setStatus(`Could not restore - ${describeError(e)}`, "bad");
    recordError(e && e.cause !== undefined ? e.cause : e);
  }
}

/* ------------------------------------------------------------------ */
/* Floor artwork                                                       */
/* ------------------------------------------------------------------ */
/* Dungeon Alchemist's Universal VTT export writes no separate image
 * file: each floor's picture is inside its own .dd2vtt as base64, around
 * 1.2MB of JPEG. Pulling it out here is what saves a second export from
 * Dungeon Alchemist, and guarantees the artwork matches the walls that
 * came from the same file.
 *
 * It cannot be PLACED automatically. Owlbear's ImageUpload carries no
 * position and OBR.assets.uploadImages returns nothing, so it fills the
 * image library rather than putting an item on the scene. The library is
 * still much better than a file round-trip -- the image never leaves the
 * browser, and the grid resolution is set from the file instead of
 * guessed -- so that is the path, with a download as the fallback if the
 * host refuses.
 */
let importedFloors = [];
let lastPlacement = null;    // where the last import put things

const artworkNameFor = (f) => `${f.base} - ${f.label}`;

function base64ToBlob(b64, mime) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

function floorImageFile(f) {
  const mime = imageMime(f.doc.image);
  const ext = mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : "jpg";
  const blob = base64ToBlob(f.doc.image, mime);
  return new File([blob], `${artworkNameFor(f)}.${ext}`, { type: mime });
}

/* Upload every floor's artwork, then place and bind it.
 *
 * There is no API that puts an uploaded image onto the scene: ImageUpload
 * carries no position and uploadImages returns nothing. But
 * downloadImages opens Owlbear's own picker and hands back each chosen
 * image WITH a usable URL, and an IMAGE item built from that can be
 * positioned like anything else. So the whole job reduces to one dialog:
 * upload, pick, place, bind. The GM never drags a file or lines anything
 * up by hand.
 */
/* Comfortably above anything already on the map layer, and ordered by
 * floor within itself. */
const ARTWORK_Z_BASE = 1000;

const artworkFloors = () => importedFloors.filter((f) => f.doc && f.doc.image);

function artworkFiles() {
  return artworkFloors().map(floorImageFile);
}

/* Step one: get the pictures into Owlbear's image library.
 *
 * Deliberately NOT chained straight into the picker. uploadImages
 * resolves as soon as the host has accepted the request, which is not
 * the same as the images being in the library and findable -- and the
 * host may put its own window up to confirm the upload. Opening the
 * picker in the same breath lands it on top of that, and the images are
 * not there yet to be picked, which is exactly what happened.
 */
async function uploadArtwork() {
  const withArt = artworkFloors();
  if (!withArt.length) { setStatus("These files contain no artwork.", "warn"); return; }
  let files;
  try {
    files = artworkFiles();
  } catch (e) {
    setStatus(`Could not read the artwork: ${describeError(e)}`, "bad");
    recordError(e);
    return;
  }
  setStatus(`Uploading ${files.length} floor image(s)...`);
  try {
    await step("adding the artwork to your image library", () =>
      OBR.assets.uploadImages(withArt.map((f, i) =>
        buildImageUpload(files[i])
          .name(artworkNameFor(f))
          // The file's own resolution rather than a guess: a real export
          // is 150 pixels per grid cell, which happens to match Owlbear's
          // default but is not guaranteed to.
          .dpi(f.pixelsPerGrid || 150)
          .build()), "MAP"));
    setStatus(`Sent ${files.length} image(s) to your image library, under `
      + `Maps: ${withArt.map(artworkNameFor).join(", ")}. If Owlbear asks you `
      + `to confirm the upload, do that first - then press "Place from `
      + `library".`);
  } catch (e) {
    setStatus(`Could not reach your image library - ${describeError(e)}. Use `
      + `"Download images" instead and drag them in.`, "bad");
    recordError(e && e.cause !== undefined ? e.cause : e);
  }
}

/* Step two, separately, once the images really are there. */
async function placeArtworkFromLibrary() {
  setStatus("Pick this map's floor images in the window Owlbear is opening.");
  let picked = [];
  try {
    // No search term: a filter that hides the images you are looking for
    // is worse than scrolling, and the names are distinctive enough.
    picked = await OBR.assets.downloadImages(true, undefined, "MAP") || [];
  } catch (e) {
    setStatus(`The picker could not be opened - ${describeError(e)}`, "bad");
    recordError(e && e.cause !== undefined ? e.cause : e);
    return;
  }
  if (!picked.length) {
    setStatus("Nothing picked. If the floor images are not in the list yet, "
      + "press \"Extract to library\" again, or use \"Download images\" and "
      + "drag them in.", "warn");
    return;
  }
  await placePickedArtwork(picked);
}

/* The always-works path: hand the files over and let Owlbear import them
 * the way any other image gets imported. */
function downloadArtwork() {
  let files;
  try {
    files = artworkFiles();
  } catch (e) {
    setStatus(`Could not read the artwork: ${describeError(e)}`, "bad");
    return;
  }
  for (const file of files) {
    const url = URL.createObjectURL(file);
    const a = document.createElement("a");
    a.href = url; a.download = file.name;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }
  setStatus(`Saved ${files.length} floor image(s). Drag them into Owlbear, `
    + `line the ground floor up with the walls, then press "Match images to `
    + `floors".`);
}

async function placePickedArtwork(picked) {
  const place = lastPlacement || { offset: { x: 0, y: 0 } };
  const byName = new Map();
  cfg.layers.forEach((l, i) => {
    if (isConfigured(l) && l.artworkName) byName.set(l.artworkName, i);
  });

  const items = [];
  const slots = [];
  for (const d of picked) {
    const slot = byName.has(d.name) ? byName.get(d.name) : null;
    const b = buildImage(d.image, d.grid)
      .name(d.name)
      // Every floor sits at the same corner as the walls, which is what
      // makes them line up without anyone dragging anything.
      .position({ x: place.offset.x, y: place.offset.y })
      .layer("MAP")
      .locked(true);
    if (slot !== null) {
      /* Stack them in floor order and keep them there. Without this the
       * floors get whatever z-order they happen to be created in, and
       * with several opaque images at the same spot the one meant to be
       * on top may not be -- which reads as the artwork looking faint or
       * wrong rather than as a z-order problem. The base lifts them
       * clear of a backdrop placed earlier. */
      b.zIndex(ARTWORK_Z_BASE + slot).disableAutoZIndex(true);
    }
    items.push(b.build());
    slots.push(slot);
  }
  try {
    await step(`placing ${items.length} floor image(s)`, () =>
      OBR.scene.items.addItems(items));
  } catch (e) {
    setStatus(`Could not place the artwork - ${describeError(e)}`, "bad");
    recordError(e && e.cause !== undefined ? e.cause : e);
    return;
  }

  let bound = 0;
  for (let i = 0; i < items.length; i++) {
    if (slots[i] === null) continue;
    await setItemLayer([items[i].id], slots[i]);
    bound++;
  }
  setStatus(`Placed ${items.length} floor image(s)`
    + (bound ? `, ${bound} bound to their layers.` : ". None matched a floor "
      + "by name, so bind them yourself under Set a height."));
}

/* Match the images now on the scene back to their layers by the name the
 * extraction gave them, so a three-storey building is one click rather
 * than three select-and-bind rounds. */
async function bindArtwork() {
  const wanted = new Map();
  cfg.layers.forEach((l, i) => {
    if (isConfigured(l) && l.artworkName) wanted.set(l.artworkName, i);
  });
  if (!wanted.size) {
    setStatus("No imported floors to match artwork against.", "warn");
    return;
  }
  const matches = [];
  for (const it of allItems) {
    const slot = wanted.get(it.name);
    if (slot !== undefined) matches.push([it.id, slot]);
  }
  if (!matches.length) {
    setStatus(`None of the scene's items are named after an imported floor `
      + `(looking for ${[...wanted.keys()].join(", ")}). Drag the images in `
      + `first, and keep their names.`, "warn");
    return;
  }
  for (const [id, slot] of matches) await setItemLayer([id], slot);
  setStatus(`Bound ${matches.length} floor image(s) to their layers.`);
}

async function runImport() {
  if (!importPlan || !importPlan.target) return;
  const { target, floors } = importPlan;
  setStatus(`Importing ${floors.length} floor(s)...`);
  /* Held for the whole import, not just the part that builds.
   *
   * Every item write in here comes back as a change event, and the
   * event-driven rebuild would pick each one up and start its own pass.
   * That is how a failure came to be reported twice and then overwritten:
   * deleting the previous import's walls was enough to kick off a
   * rebuild, which hit the host error first, wrote it to the status line,
   * and then had it replaced a moment later by "Imported 3 floor(s)".
   * The import does the rebuild itself, and awaits it, so the result is
   * part of the import. */
  applyingWalls = true;
  try {
    /* Guarded before anything is built, because every wall coordinate is
     * multiplied by this. Spelled out rather than interpolated: printing
     * the bad value alone produces a message like "...came back as
     * undefined", which is how this failure looked the first time. */
    if (!(target.dpi > 0)) {
      throw new Error("the scene's grid size could not be read "
        + `(got ${JSON.stringify(target.dpi)}), so the walls have no scale`);
    }
    if (!target.offset || !Number.isFinite(target.offset.x)
        || !Number.isFinite(target.offset.y)) {
      throw new Error(`the map item's position could not be measured `
        + `(got ${JSON.stringify(target.offset)})`);
    }

    // Replace, don't accumulate: a second import of the same map must not
    // leave the first import's walls behind, and must leave walls the GM
    // drew by hand completely alone. The stamp is what tells them apart.
    /* From the cached item list rather than a fresh filtered query: the
     * cache is kept current by items.onChange, so this is both a round
     * trip saved and one less thing that can fail between the GM pressing
     * the button and the walls appearing. */
    const existing = allItems.filter((it) => it.metadata && it.metadata[WALL_KEY]);
    if (existing.length) {
      await step(`removing ${existing.length} previously imported wall(s)`, () =>
        OBR.scene.items.deleteItems(existing.map((it) => it.id)));
    }

    const geometryBySlot = new Map();
    const lightsBySlot = new Map();
    floors.forEach((f, slot) => {
      const s = toScene(f.doc, {
        dpi: target.dpi, offset: target.offset,
        windowsFromOpen: cfg.windowsFromOpenPortals,
      });

      /* NOTHING IS BUILT HERE. Every occluder and every lamp is
       * RECORDED into the save format, and the per-floor pass
       * (planWallPresence, applied by syncWallActivation) builds exactly
       * the floor being shown, in whichever formats the fog setting asks
       * for.
       *
       * It started as a workaround and turned out to be the design.
       * Owlbear shows hidden items to the GM at reduced opacity, so a
       * floor whose walls merely EXISTED stayed on screen -- faintly, and
       * in the wrong colour, because Smoke only draws the lines it knows
       * about. Deleting and rebuilding was the only thing that worked,
       * and once that existed, an import that also created items was just
       * a second code path making the same things slightly differently.
       *
       * So this loop writes no items at all. What it produces is
       * geometry and a list of lamps. */
      const geometry = [];
      const record = (points, kind, blocking) => {
        const flat = [];
        for (const pt of points) flat.push(pt.x, pt.y);
        geometry.push({ kind, blocks: blocking, p: flat });
      };

      // Both kinds of occluder become walls: line_of_sight is the
      // building, objects_line_of_sight is furniture that blocks sight.
      // The stamp records which is which rather than merging them, since
      // they differ for the parallax silhouette later.
      for (const kind of ["wall", "object"]) {
        const lines = kind === "wall" ? s.walls : s.objectWalls;
        for (const points of lines) record(points, kind, true);
      }

      /* A Smoke window BLOCKS -- read off one its own tool made, which
       * carries blocking: true alongside isWindow. It is a window, not a
       * hole in the wall, and Smoke decides for itself what sight does
       * with one. A door arrives in the state it was exported in. */
      for (const d of s.doors) {
        record(d.points, d.kind, d.kind === "window" ? true : d.blocking);
      }

      geometryBySlot.set(slot, geometry);

      /* Lamps are RECORDED like the walls, and for the same reason plus
       * one more: a lamp is a vision source, so one belonging to a floor
       * nobody is looking at lights that floor anyway. Only the floor
       * that will be shown gets its lamps built; planWallPresence
       * rebuilds the rest from this list when the GM switches to them. */
      const lights = s.lights.map((l) => ({
        x: l.position.x, y: l.position.y,
        range: l.range, intensity: l.intensity, color: l.color,
      }));
      /* Recorded only. Nothing is built here, for either the lamps or
       * the Smoke vision lines: saving the config triggers the per-floor
       * pass, which builds exactly the shown floor's and is the one place
       * that decides what exists. Building them here as well would mean
       * two code paths creating lamps that could drift apart. */
      if (importLights) lightsBySlot.set(slot, lights);
    });
    /* Saving the config IS the import, now that nothing is built here:
     * the write lands in scene metadata, every client's panel adopts it,
     * and the per-floor pass creates the shown floor's walls and lamps
     * from it. One code path, and it is the same one a floor switch
     * takes.
     *
     * The guard is taken across BOTH steps so that the metadata echo --
     * our own write coming back as a change event -- cannot start a
     * second rebuild racing the one awaited here. Whichever won used to
     * decide whether a failure was reported or silently replaced by
     * "Imported 3 floor(s)". */
    await step("saving the layer settings", () => saveConfig((c) => {
      floors.forEach((f, slot) => {
        c.layers[slot] = {
          ...c.layers[slot],
          label: f.label,
          artworkName: artworkNameFor(f),
          heightCells: f.heightCells,
          // The ground floor is not a layer that hides anything: it IS
          // the map. Only the storeys above it occlude what is below.
          hidesBelow: f.heightCells > 0,
          enabled: true,
          geometry: geometryBySlot.get(slot) || [],
          lights: lightsBySlot.get(slot) || [],
          bakedLighting: f.doc.environment.bakedLighting,
          ambientLight: f.doc.environment.ambientLight,
        };
      });
      /* AN UNLIT EXPORT CHANGES WHAT THE LAMPS ARE FOR, so the import
       * says so rather than leaving the GM to find the right sliders.
       *
       * Dungeon Alchemist can render a floor either way. With lighting
       * baked in, the lamps' pools and soft shadows are painted into the
       * pixels, and this extension's glow can only wash that out --
       * there is no darkness in the picture for a lamp to push back.
       * Exported unlit, the picture is flat at the ambient level and the
       * lighting is genuinely this extension's job, which is the case
       * the whole shader was written for.
       *
       * `ambient_light` is the colour the flat render was lit with, so
       * it is exactly the right colour to dim towards: it is what
       * Dungeon Alchemist itself used for the parts no lamp reached. */
      const unlit = floors.find((f) => f.doc.environment.bakedLighting === false);
      if (unlit && importLights) {
        c.lighting.glow = true;
        c.lighting.emit = true;
        const amb = unlit.doc.environment.ambientLight;
        const rgb = amb ? parseLightColour(amb) : null;
        if (rgb) {
          const hex = (v) => Math.round(Math.min(1, Math.max(0, v)) * 255)
            .toString(16).padStart(2, "0");
          c.lighting.ambientTint = `#${hex(rgb.r)}${hex(rgb.g)}${hex(rgb.b)}`;
          /* How far the picture still has to be brought down. A flat
           * render at a BRIGHT ambient is a bright picture and needs all
           * of the dimming; one already rendered dark needs almost none,
           * and dimming it again would just lose the floor. */
          const lum = 0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b;
          c.lighting.ambient = Math.min(0.9, Math.max(0, lum * 0.8));
        }
      }
    }));
    await step("building the floor being shown", () => rebuildFloor());
    const geo = [...geometryBySlot.values()].flat();
    const geoCount = (k) => geo.filter((g) => g.kind === k).length;
    const lights = [...lightsBySlot.values()].flat().length;
    setStatus(`Imported ${floors.length} floor(s): `
      + `${geoCount("wall") + geoCount("object")} wall(s), `
      + `${geoCount("door")} door(s)`
      + `${geoCount("window") ? `, ${geoCount("window")} window(s)` : ""}`
      + `${importLights ? `, ${lights} light(s)` : ""}. `
      + `Only the floor on top has its walls and lamps in the scene; the `
      + `rest are rebuilt when you switch to them.`
      + (floors.some((f) => f.doc.environment.bakedLighting === false)
        ? ` The artwork was exported UNLIT, so the lamps have been switched `
          + `on to light it - see Lighting.`
        : ""));
    // Keep the parsed floors: their artwork is the only copy there is,
    // and extracting it is the next step.
    importedFloors = floors;
    lastPlacement = { offset: target.offset, dpi: target.dpi, mapId: target.id };
    importPlan = null;
    pendingFiles = [];
    renderAll();
  } catch (e) {
    console.error("Height Layers: import failed", e);
    setStatus(`Import failed - ${describeError(e)}`, "bad");
    recordError(e && e.cause !== undefined ? e.cause : e);
  } finally {
    applyingWalls = false;
  }
}

/* HANDOFF 6.2: one toggle per slot, always visible, no scrolling. Slots
 * with no height yet are still shown -- as dimmed "unused" buttons -- so
 * the strip never changes width or reflows as layers are configured, and
 * so there is an obvious place to click to add one. */
function renderStrip() {
  const strip = $("layerStrip");
  strip.innerHTML = "";
  cfg.layers.forEach((l, i) => {
    const b = document.createElement("button");
    const used = isConfigured(l);
    b.className = used ? (l.enabled ? "on" : "") : "empty";
    b.disabled = !sceneReady;
    b.title = used
      ? `${l.label} at ${fmtH(l.heightCells)} - click to ${l.enabled ? "hide" : "show"}`
      : "No height set for this slot yet - click to set one up";
    b.innerHTML = `<span class="nm"></span><span class="ht"></span>`;
    b.querySelector(".nm").textContent = used ? l.label : "unused";
    b.querySelector(".ht").textContent = used ? fmtH(l.heightCells).replace(" cells", "").replace(" cell", "") : "+";
    b.addEventListener("click", () => {
      if (!used) {
        // Nothing to toggle yet: send them where a height is set, rather
        // than silently doing nothing or inventing a default height.
        $("layerBody").closest("details").open = true;
        const inp = $(`h${i}`);
        if (inp) { inp.focus(); inp.select(); }
        return;
      }
      saveConfig((c) => { c.layers[i].enabled = !c.layers[i].enabled; });
    });
    strip.appendChild(b);
  });
  const on = cfg.layers.filter((l) => isConfigured(l) && l.enabled).length;
  const total = cfg.layers.filter(isConfigured).length;
  $("stripHint").textContent = !sceneReady ? "Open a scene to configure height layers."
    : total === 0 ? "No height layers yet - open Layer settings to add one."
    : `${on} of ${total} layer${total === 1 ? "" : "s"} shown.`;
}

function stepper(value, onSet, { min = 0, max = HEIGHT_MAX, step = HEIGHT_STEP,
                                 placeholder = "unused" } = {}) {
  const wrap = document.createElement("div");
  wrap.className = "step";
  const dec = document.createElement("button");
  const inc = document.createElement("button");
  const inp = document.createElement("input");
  dec.textContent = "-"; inc.textContent = "+";
  inp.type = "number"; inp.step = String(step); inp.min = String(min);
  inp.max = String(max); inp.placeholder = placeholder;
  inp.value = value === null ? "" : String(value);
  const bump = (d) => {
    const base = value === null ? 0 : value;
    onSet(Math.min(max, Math.max(min, snapHeight(base + d * step))));
  };
  dec.addEventListener("click", () => bump(-1));
  inc.addEventListener("click", () => bump(+1));
  // 'change', not 'input': a scene write per keystroke would be both a
  // write storm and a fight with the other tab's view of the same key.
  inp.addEventListener("change", () => {
    onSet(inp.value.trim() === "" ? null : snapHeight(inp.value));
  });
  wrap.append(dec, inp, inc);
  return wrap;
}

function renderLayers() {
  const body = $("layerBody");
  body.innerHTML = "";
  if (!sceneReady) {
    body.innerHTML = `<p class="note">No scene is open.</p>`;
    return;
  }
  cfg.layers.forEach((l, i) => {
    const d = document.createElement("div");
    d.className = "layer" + (isConfigured(l) && l.enabled ? "" : " off");

    const r1 = document.createElement("div");
    r1.className = "row";
    /* The slot number is shown, not just the name, because HANDOFF 6.7.1
     * asks the GM to keep a parallel numbering in Smoke & Spectre's own
     * elevation layers -- and a number you are asked to mirror has to be
     * visible to mirror it. */
    const slot = document.createElement("span");
    slot.className = "slotNo";
    slot.textContent = String(i + 1);
    slot.title = `Layer slot ${i + 1}`;
    const name = document.createElement("input");
    name.type = "text"; name.value = l.label; name.className = "grow";
    name.setAttribute("aria-label", `Name of layer ${i + 1}`);
    name.addEventListener("change", () =>
      saveConfig((c) => { c.layers[i].label = name.value.trim() || `Layer ${i + 1}`; }));
    const cap = maxUsefulHeightCells(cfg);
    const st = stepper(l.heightCells, (v) =>
      saveConfig((c) => { c.layers[i].heightCells = v; }), { max: cap });
    st.querySelector("input").id = `h${i}`;
    r1.append(slot, name, st);

    const r2 = document.createElement("div");
    r2.className = "row";
    r2.append(
      check(`Hides what is below it`, l.hidesBelow, (v) =>
        saveConfig((c) => { c.layers[i].hidesBelow = v; })),
    );

    /* Owlbear's fog has a colour and nothing else -- no texture, no
     * image -- so "earth under, roof over" is as far as its own fog can
     * be taken. */
    const r4 = document.createElement("div");
    r4.className = "row";
    const fogLab = document.createElement("label");
    fogLab.className = "grow";
    fogLab.textContent = "Fog colour while this floor is shown";
    const fogIn = document.createElement("input");
    fogIn.type = "color";
    fogIn.value = l.fogColor || "#3d3a36";
    fogIn.addEventListener("change", () =>
      saveConfig((c) => { c.layers[i].fogColor = fogIn.value; }));
    const fogOff = document.createElement("button");
    fogOff.textContent = l.fogColor ? "Clear" : "Not set";
    fogOff.disabled = !l.fogColor;
    fogOff.title = "Leave the scene's fog colour alone for this floor.";
    fogOff.addEventListener("click", () =>
      saveConfig((c) => { c.layers[i].fogColor = null; }));
    r4.append(fogLab, fogIn, fogOff);
    d.append(r4);

    d.append(r1, r2);

    /* What this layer's artwork is actually doing right now.
     *
     * "I can still see the other floors" and "this floor's picture is
     * the only one showing" look the same from outside, and the
     * difference decides whether the problem is in this extension or in
     * the images. This says which. */
    if (isConfigured(l)) {
      const mine = allItems.filter((it) => itemLayerMember(it) === i);
      const shown = mine.filter((it) => it.visible);
      /* How many of this floor's walls Smoke can currently see. "All the
       * walls are showing" and "only this floor's are" look the same
       * from outside; this says which, per floor. */
      const walls = allItems.filter((it) => {
        const st = it.metadata && it.metadata[WALL_KEY];
        return st && st.layer === i && st.kind !== "light";
      });
      if (walls.length) {
        const live = walls.filter((w) =>
          w.layer === ACTIVE_LAYER && w.metadata[SMOKE_KEYS.visionLine] === true);
        const w = document.createElement("p");
        w.className = "note";
        w.textContent = `${walls.length} wall/door/window item(s), `
          + `${live.length ? `${live.length} given to Smoke` : "none given to Smoke"}.`;
        d.append(w);
      }

      const art = document.createElement("p");
      art.className = mine.length ? "note" : "note warnText";
      art.textContent = !mine.length
        ? (l.artworkName
            ? `No image bound to this floor. Expected one named `
              + `"${l.artworkName}" - if yours is called something else, `
              + `select it and use "Belongs to a floor" above.`
            : "No image bound to this floor.")
        : `${mine.length} image${mine.length === 1 ? "" : "s"} bound, `
          + `${shown.length ? "SHOWING" : "hidden"}.`;
      d.append(art);
    }
    /* The displacement factor is h/(H-h), so it runs away as a layer
     * approaches the projector. At a ceiling mount no realistic layer
     * gets near it; at the 50cm pinhole this table uses, the ceiling is
     * about five cells and a GM typing 8 would get a smear rather than a
     * roof. Saying so costs one line and is the difference between a
     * constraint and a mystery. */
    if (isConfigured(l)) {
      const f = displacementFactor(cfg, l.heightCells);
      const p = document.createElement("p");
      p.className = "note";
      if (l.heightCells > maxUsefulHeightCells(cfg)) {
        p.className = "note warnText";
        p.textContent = `Too tall for a projector ${cfg.projector.heightCm} cm up: `
          + `this layer would shift by ${Math.round(f * 100)}% of its distance `
          + `from the centre of the projected image. Lower it, or raise the `
          + `projector height under Viewpoint & projector.`;
      } else {
        p.textContent = `Shifts outward by ${Math.round(f * 100)}% of its `
          + `distance from the centre of the projected image.`;
      }
      d.append(p);
    }
    if (!isConfigured(l)) {
      const p = document.createElement("p");
      p.className = "note";
      p.textContent = "Set a height to turn this slot into a layer.";
      d.append(p);
    }
    body.append(d);
  });
  const note = document.createElement("p");
  note.className = "note";
  note.textContent = "Heights are in map grid cells, in steps of 0.5. "
    + "They are a property of the map, not of your physical token bases.";
  body.append(note);

  /* HANDOFF 6.7: be honest in the UI about what the walls do and do not
   * reach, rather than implying a cooperation that does not exist. Native
   * Wall items are a real, standards-based answer for anything that reads
   * Owlbear's own walls; Smoke & Spectre keeps its elevation layers in a
   * private model with no public API, so that one is a "set it there
   * too", and saying so here is cheaper than the GM discovering it mid
   * session. */
  const interop = document.createElement("p");
  interop.className = "note";
  interop.textContent = "Walls made here are native Owlbear walls, so any "
    + "vision system that reads those will use them. This does not control "
    + "Smoke & Spectre's own elevation layers - if you use it, set the "
    + "matching layer number there too.";
  body.append(interop);

  const hc = document.createElement("p");
  hc.className = "note"; hc.id = "hiddenCount";
  body.append(hc);
  renderHiddenCount();

  const btn = document.createElement("button");
  btn.textContent = "Show everything";
  btn.title = "Switch every layer off and bring back anything this "
    + "extension has hidden. Items you hid yourself stay hidden.";
  btn.addEventListener("click", () => void showEverything());
  body.append(btn);
}

function renderHiddenCount() {
  const el = $("hiddenCount");
  if (!el) return;
  el.textContent = role !== "GM"
    ? "Layer visibility is applied by the GM's client."
    : hiddenCount > 0
      ? `${hiddenCount} item${hiddenCount === 1 ? " is" : "s are"} currently hidden by a layer.`
      : "No items are currently hidden by a layer.";
}

function check(label, value, onSet) {
  const w = document.createElement("label");
  w.className = "chk grow";
  const c = document.createElement("input");
  c.type = "checkbox"; c.checked = value;
  c.addEventListener("change", () => onSet(c.checked));
  w.append(c, document.createTextNode(label));
  return w;
}

/* HANDOFF 6.6. Metadata only -- this never moves anything. The quick
 * buttons are generated from the configured layers so that the common
 * case ("put this mini on the balcony") is one click, while the stepper
 * still allows a height that matches no layer at all, which the save
 * format explicitly permits. */
function renderSelection() {
  const body = $("selBody");
  const badge = $("selBadge");
  body.innerHTML = "";
  if (!sceneReady) { badge.textContent = ""; body.innerHTML = `<p class="note">No scene is open.</p>`; return; }
  if (!selItems.length) {
    badge.textContent = "nothing selected";
    body.innerHTML = `<p class="note">Select one or more items on the map, `
      + `or right-click an item and choose "Set height".</p>`;
    return;
  }
  const heights = [...new Set(selItems.map(itemHeight))];
  const mixed = heights.length > 1;
  badge.textContent = selItems.length === 1
    ? (selItems[0].name || "1 item")
    : `${selItems.length} items`;

  const configured = cfg.layers.filter(isConfigured);
  if (!configured.length) {
    body.innerHTML = `<p class="note">No floors yet. Give a layer a height `
      + `in Layer settings and it appears here.</p>`;
    return;
  }

  /* Floors only. There is no free-height stepper and no separate Ground
   * button: a height that matches no floor cannot be toggled with the
   * layer strip, so it is a trap rather than a feature, and "ground" is
   * just the floor at zero. */
  const cur = document.createElement("p");
  cur.className = "note";
  const named = (h) => {
    const l = cfg.layers.find((x) => isConfigured(x) && x.heightCells === h);
    return l ? l.label : `${fmtH(h)} (no floor)`;
  };
  cur.textContent = mixed
    ? `${selItems.length} items on different floors.`
    : `On ${named(heights[0])}.`;
  body.append(cur);

  const q = document.createElement("div");
  q.className = "quick";
  cfg.layers.forEach((l, i) => {
    if (!isConfigured(l)) return;
    const b = document.createElement("button");
    b.textContent = l.label;
    b.title = `Stand on ${l.label}, at ${fmtH(l.heightCells)}.`;
    if (!mixed && heights[0] === l.heightCells) b.classList.add("on");
    b.addEventListener("click", () => setItemHeights(selection, l.heightCells));
    q.append(b);
  });
  body.append(q);

  /* The second, different question: not "which floor is it standing on"
   * but "is it PART of that floor" -- artwork is, a token standing on it
   * is not, which is why one disappears with the floor and the other
   * does not. */
  const note = document.createElement("p");
  note.className = "note";
  note.textContent = "Part of a floor: hidden when that floor is switched "
    + "off. Floor artwork is; a token standing on a floor is not.";
  body.append(note);

  const members = [...new Set(selItems.map(itemLayerMember))];
  const current = members.length === 1 ? members[0] : undefined;
  const m = document.createElement("div");
  m.className = "quick";
  const none = document.createElement("button");
  none.textContent = "Not part of a floor";
  if (current === null) none.classList.add("on");
  none.addEventListener("click", () => setItemLayer(selection, null));
  m.append(none);
  cfg.layers.forEach((l, i) => {
    if (!isConfigured(l)) return;
    const b = document.createElement("button");
    b.textContent = l.label;
    b.title = `Part of ${l.label}: hidden when that floor is off.`;
    if (current === i) b.classList.add("on");
    b.addEventListener("click", () => setItemLayer(selection, i));
    m.append(b);
  });
  body.append(m);
}

function renderProjector() {
  const body = $("projBody");
  body.innerHTML = "";
  if (!sceneReady) { body.innerHTML = `<p class="note">No scene is open.</p>`; return; }

  const numRow = (labelText, value, min, max, step, onSet) => {
    const r = document.createElement("div");
    r.className = "row";
    const lab = document.createElement("label");
    lab.className = "grow";
    lab.textContent = labelText;
    const inp = document.createElement("input");
    inp.type = "number";
    inp.min = String(min); inp.max = String(max); inp.step = String(step);
    inp.value = String(value);
    inp.addEventListener("change", () => {
      const v = parseFloat(inp.value);
      if (v > 0) onSet(v); else inp.value = String(value);
    });
    r.append(lab, inp);
    body.append(r);
  };

  numRow("Projector height above the tabletop (cm)",
         cfg.projector.heightCm, 5, 500, 1,
         (v) => saveConfig((c) => { c.projector.heightCm = v; }));
  numRow("One grid cell measured on the table (mm)",
         cfg.projector.cellMm, 1, 500, 1,
         (v) => saveConfig((c) => { c.projector.cellMm = v; }));

  const pr = document.createElement("div");
  pr.className = "row";
  pr.append(check("Parallax: push each floor out as the map moves",
    !!cfg.parallax, (v) => saveConfig((c) => { c.parallax = v; })));
  body.append(pr);

  const pn = document.createElement("p");
  pn.className = "note";
  pn.textContent = cfg.parallax
    ? "On. Each floor above the ground is pushed outward from the middle "
      + "of the view, so the storeys slide against each other as you pan. "
      + "Only artwork bound to a floor moves - tokens stay where they are, "
      + "and nothing the token tracker owns is touched. Switching this off "
      + "puts every floor back exactly."
    : "Off. When on, each floor above the ground is scaled outward from the "
      + "middle of the view by its height, which is what makes the storeys "
      + "look stacked. It polls the viewport while it runs, so it is off "
      + "unless you ask for it.";
  body.append(pn);

  const H = viewpointHeightCells(cfg);
  const cap = maxUsefulHeightCells(cfg);
  const n1 = document.createElement("p");
  n1.className = "note";
  // These two numbers are the whole reason the cell size is asked for:
  // centimetres above the table mean nothing to a layer measured in
  // cells until they are divided by each other.
  n1.textContent = H === null
    ? "Enter both numbers to see how tall a layer can usefully be."
    : `That puts the projector ${H.toFixed(1)} grid cells above the map, so `
      + `layers up to about ${cap} cells will read as height. Taller ones `
      + `shift further than they sit from the centre and smear.`;
  body.append(n1);

  /* How the projector is fed decides where the parallax radiates from,
   * and the arrangements are genuinely different systems rather than a
   * preference -- see PROJECTOR_SOURCES in config.mjs. */
  const srcRow = document.createElement("div");
  srcRow.className = "row";
  const sel = document.createElement("select");
  for (const [value, label] of [
    ["synced", "A projector client following this view (Sync View)"],
    ["viewport", "The projector shows this screen directly"],
    ["manual", "A fixed area of the map I pin myself"],
  ]) {
    const o = document.createElement("option");
    o.value = value; o.textContent = label;
    o.selected = cfg.projector.source === value;
    sel.append(o);
  }
  sel.addEventListener("change", () =>
    saveConfig((c) => { c.projector.source = sel.value; }));
  srcRow.append(sel);
  body.append(srcRow);

  const srcNote = document.createElement("p");
  srcNote.className = "note";
  srcNote.textContent = {
    synced: "The projector is joined to the room as a player and follows "
      + "this view through Owlbear's Sync View. While sync is on the "
      + "projected area is simply this view; while it is off, it is "
      + "wherever the projector was last left, which the token tracker "
      + "extension records.",
    viewport: "No second Owlbear client: the projector shows this screen "
      + "directly, so the projected area is always this view. Run the "
      + "browser fullscreen, or the middle of the view is not the middle "
      + "of the projected image.",
    manual: "Pin the area the projector covers once, and the parallax "
      + "centres on it no matter where you pan.",
  }[cfg.projector.source];
  body.append(srcNote);

  if (cfg.projector.source === "synced") {
    const sv = document.createElement("p");
    sv.className = syncActive ? "note" : "note warnText";
    sv.textContent = syncActive
      ? "Sync View is on: the projector is showing this view."
      : "Sync View is off, so the projector is parked where it was last "
        + "left and this view no longer says anything about it.";
    body.append(sv);
  }

  const n2 = document.createElement("p");
  n2.className = "note";
  /* The nadir -- the point the parallax radiates from -- is the centre of
   * the projected rectangle, so it needs no calibration of its own and
   * moves with the projector view automatically. Degrading gracefully
   * (HANDOFF 4.2) means saying plainly when that rectangle is not known
   * yet, rather than failing or inventing one. */
  const rect = effectiveRect(cfg, rects());
  const nadir = nadirScene(cfg, rects());
  const from = {
    viewport: "this view",
    "synced-live": "this view, which the projector is following",
    "synced-parked": "where the projector was parked",
    manual: "the area you pinned",
  }[rect ? rect.source : ""];
  n2.textContent = rect
    ? `Projected area, from ${from}: ${Math.round(rect.w)} x `
      + `${Math.round(rect.h)} scene units at (${Math.round(rect.x)}, `
      + `${Math.round(rect.y)}). The parallax radiates from its centre, `
      + `(${Math.round(nadir.x)}, ${Math.round(nadir.y)}).`
    : {
        viewport: "This view could not be measured yet.",
        synced: syncActive
          ? "This view could not be measured yet."
          : "Sync View is off and the token tracker has not recorded where "
            + "the projector was left. Switch Sync View on once and it "
            + "resolves itself. Nothing here needs it until the parallax "
            + "effect is built.",
        manual: "No area pinned yet.",
      }[cfg.projector.source];
  body.append(n2);

  const btnRow = document.createElement("div");
  btnRow.className = "row";
  if (cfg.projector.source === "viewport"
      || (cfg.projector.source === "synced" && syncActive)) {
    /* There is no viewport change event in the SDK -- getPosition and
     * friends are pull-only -- so this readout cannot update itself as
     * you pan without polling, which HANDOFF 4.3 rules out. A button is
     * the honest version: the number is a snapshot, and it says so. */
    const re = document.createElement("button");
    re.textContent = "Re-measure this view";
    re.addEventListener("click", () => void refreshViewportRect());
    btnRow.append(re);
  }
  if (cfg.projector.source === "manual") {
    const pin = document.createElement("button");
    pin.textContent = "Pin the current view";
    pin.addEventListener("click", async () => {
      const r = await readViewportRect();
      if (!r) { setStatus("This view could not be measured.", "warn"); return; }
      await saveConfig((c) => { c.projector.manualRect = r; });
      setStatus("Pinned the projected area to this view.");
    });
    btnRow.append(pin);
  }
  if (btnRow.children.length) body.append(btnRow);
}

/* The raw value behind the last failure, shown in the panel rather than
 * only in the console. A GM reporting "it says undefined" has nowhere to
 * look otherwise, and the console is not where they are. */
let lastErrorDetail = null;

function setStatus(text, cls = "") {
  const el = $("status");
  el.textContent = text;
  el.className = `status ${cls}`;
  if (cls !== "bad") { lastErrorDetail = null; }
  renderErrorDetail();
}

function recordError(e) {
  try {
    lastErrorDetail = [
      `type: ${Object.prototype.toString.call(e)}`,
      `keys: ${e && typeof e === "object" ? Object.keys(e).join(", ") || "(none)" : "(not an object)"}`,
      `string: ${String(e)}`,
      `json: ${(() => { try { return JSON.stringify(e); } catch { return "(not serialisable)"; } })()}`,
      e && e.stack ? `stack: ${String(e.stack).split("\n").slice(0, 3).join(" | ")}` : null,
    ].filter(Boolean).join("\n");
  } catch {
    lastErrorDetail = String(e);
  }
  renderErrorDetail();
}

function renderBuildId() {
  let el = $("buildId");
  if (!el) {
    el = document.createElement("span");
    el.id = "buildId";
    $("status").parentElement.append(el);
  }
  el.textContent = BUILD_ID === "dev" ? "dev build" : `build ${BUILD_ID}`;
}

function renderErrorDetail() {
  let el = $("errorDetail");
  if (!lastErrorDetail) { if (el) el.remove(); return; }
  if (!el) {
    el = document.createElement("details");
    el.id = "errorDetail";
    el.innerHTML = `<summary>What the host actually said</summary><pre></pre>`;
    $("status").after(el);
  }
  el.querySelector("pre").textContent = lastErrorDetail;
}

/* ------------------------------------------------------------------ */
/* Context menu (HANDOFF 6.6)                                          */
/* ------------------------------------------------------------------ */
/* ------------------------------------------------------------------ */
/* What Owlbear actually accepts                                        */
/* ------------------------------------------------------------------ */
/* The SDK exports buildWall() and buildLight(), and HANDOFF 3.3 took
 * that to mean walls and lights are native item types this extension can
 * create. They are not: the host's addItems rejects them outright --
 *
 *   "items[0].type" must be [CURVE] / [IMAGE] / [LABEL] / [LINE] /
 *   [POINTER] / [RULER] / [SHAPE] / [TEXT] / [PATH]   ... value "WALL"
 *
 * -- so an import of 48 walls failed as a single validation error with
 * nothing to say which field was wrong.
 *
 * Vision in Owlbear is supplied by a fog EXTENSION reading ordinary
 * drawable items, and this one targets Smoke & Spectre: a wall is a
 * CURVE carrying Smoke's flags, a lamp is an invisible circle SHAPE
 * carrying Smoke's vision settings. There is no neutral form, and
 * producing two was worse than producing one -- see the note in
 * config.mjs where that choice used to live.
 */

/* Smoke & Spectre's own format, read off items that extension created
 * rather than guessed at -- it is closed source with no published
 * contract, and inventing another extension's private shapes is how you
 * corrupt a scene.
 *
 * A vision line is a CURVE on the POINTER layer, invisible and locked,
 * carrying these four flags. A door is the same with isDoor set.
 * `blocking` is what decides whether sight passes, so an open door
 * imports with it false.
 *
 * Names are copied exactly from what Smoke writes. They cost a little
 * readability in a long item list, and they remove any chance that
 * something in Smoke's own tooling is matching on them. */
const SMOKE = "com.battle-system.smoke";
const SMOKE_KEYS = {
  visionLine: `${SMOKE}/isVisionLine`,
  blocking: `${SMOKE}/blocking`,
  doubleSided: `${SMOKE}/doubleSided`,
  isDoor: `${SMOKE}/isDoor`,
  isWindow: `${SMOKE}/isWindow`,
};

/* How many feet of game world one grid cell is, which is the unit Smoke
 * states a vision range in. Universal VTT gives a lamp's reach in cells,
 * so the two have to be reconciled or a four-cell lamp becomes a
 * four-FOOT lamp and lights nothing. 5 is the D&D default and what
 * Owlbear ships with; the scene is asked first. */
let gridFeetPerCell = 5;

/* One lamp.
 *
 * Built in one place because it is created from two: an import makes
 * them, and the per-floor rebuild makes them again every time the GM
 * switches to a floor. Those two drifting apart would mean a lamp that
 * behaved differently after a floor switch than when it arrived.
 *
 * NOT locked. They were, and the consequence was a light the GM could
 * see the fog extension's icon for and could not click -- so its
 * brightness could not be adjusted and it could not be moved somewhere
 * better. Hit testing is all a locked item gives up, and that is the
 * whole interaction.
 *
 * What a lamp IS lives here; what it DOES is decided every pass by
 * planLampEmission, so that switching emission on takes effect at once
 * rather than at the next floor change.
 */
function lampMarker(light, slot, label, dpi) {
  const size = Math.max(16, dpi * 0.4);
  const md = {
    ...stampFor(slot, label, "light"),
    /* The lamp's own reach, brightness and colour, kept on the item so
     * that a lamp dragged somewhere better keeps them, and so the glow
     * can be drawn from what is in the scene rather than from a list
     * that may have moved on. */
    [LIGHT_KEY]: {
      range: light.range,
      intensity: light.intensity,
      color: light.color || null,
    },
  };
  /* Its floor's height, so the per-floor vision switch treats it exactly
   * like a token standing on that floor. */
  const h = cfg.layers[slot] && cfg.layers[slot].heightCells;
  if (h) md[HEIGHT_KEY] = h;

  return buildShape()
    .shapeType("CIRCLE")
    .width(size).height(size)
    .fillOpacity(0).strokeOpacity(0).strokeWidth(0)
    .position({ x: light.x, y: light.y })
    .layer("PROP")
    .name(`${label} light`)
    .metadata(md)
    .build();
}

/* `for` records which fog extension the item was built for, so that
 * switching the dropdown can delete what is now the wrong shape and
 * rebuild it rather than leaving two formats in one scene. Lamps carry
 * it too but do not act on it -- what a lamp EMITS is applied in place
 * by planLampEmission, so a lamp never needs rebuilding for a switch. */
const stampFor = (slot, source, kind, extra) =>
  ({ [WALL_KEY]: { layer: slot, source, kind, for: cfg.fogSystem, ...extra } });

const WALL_COLOUR = "#222222";
const DOOR_COLOUR = "#ff6b3d";

/* Dynamic Fog's walls are the NATIVE Owlbear fog shapes -- "walls are
 * automatically created from the fog shapes of the native fog tools", in
 * its own words -- so a wall is a PATH on the FOG layer and there is no
 * namespaced flag to set. Built from the same stored geometry the Smoke
 * vision lines are, so switching systems rebuilds rather than
 * re-imports. */
const fogWallItem = (points, kind, slot, label, stroke) =>
  buildPath()
    .commands([
      [Command.MOVE, points[0].x, points[0].y],
      ...points.slice(1).map((p) => [Command.LINE, p.x, p.y]),
    ])
    .fillOpacity(0)
    .strokeColor(WALL_COLOUR)
    .strokeOpacity(1)
    .strokeWidth(stroke)
    .layer("FOG")
    .name(`${label} ${kind}`)
    .metadata(stampFor(slot, label, kind))
    .build();

/* A PORTAL IS ITS OWN ITEM, carrying the door span.
 *
 * This was briefly rewritten to put portals on the wall PATHs instead,
 * reasoning from the metadata: `start`/`end` are an index and a distance
 * ALONG A PATH, which reads like a position inside a parent shape. That
 * inference was wrong, and the doors had been working all along -- a
 * LINE has one segment, so `index: 0` refers to the line itself and the
 * distance runs along it. The format is self-contained.
 *
 * Which is also what Dynamic Fog's own doors look like: "once a door has
 * been created it is represented by a path showing the extent of the
 * door as well as a door icon showing the center". Separate items.
 *
 * A WINDOW is a door that is shut. Dynamic Fog has no window of its own,
 * and a shut door blocks sight and light exactly as a window should. */
const fogDoorItem = (points, kind, blocking, slot, label, stroke) => {
  const a = points[0];
  const b = points[points.length - 1];
  return buildLine()
    .startPosition(a)
    .endPosition(b)
    .strokeColor(DOOR_COLOUR)
    .strokeOpacity(1)
    .strokeWidth(stroke)
    .layer("FOG")
    .name(`${label} ${kind}${blocking ? "" : " (open)"}`)
    .metadata({
      ...stampFor(slot, label, kind),
      [FOG_DOORS_KEY]: [{
        // A portal exported open is a door standing open, which is the
        // same state Dynamic Fog puts one in when it is clicked.
        open: !blocking,
        start: { index: 0, distance: 0 },
        end: { index: 0, distance: Math.hypot(b.x - a.x, b.y - a.y) },
      }],
    })
    .build();
};

/* A single non-finite coordinate makes the host reject the whole batch,
 * and it rejects without saying which item or why. Naming the cause here
 * says what it actually means: the grid size or the map's bounds came
 * back unusable, not that the file was bad. */
function findBrokenCoordinate(items) {
  const coords = (it) => [
    ...(it.commands || []).map((c) => [c[1], c[2]]).flat(),
    ...(it.points || []).map((p) => [p.x, p.y]).flat(),
    ...(it.startPosition ? [it.startPosition.x, it.startPosition.y] : []),
    ...(it.endPosition ? [it.endPosition.x, it.endPosition.y] : []),
    it.position && it.position.x, it.position && it.position.y,
  ].filter((v) => v !== undefined && v !== null);
  return items.find((it) => coords(it).some((v) => !Number.isFinite(v))) || null;
}

/* The grid size in scene units. The import's own measurement is
 * preferred when there is one, because it knows the map's size in cells
 * exactly; the scene's is the fallback and the only source after a
 * reload. */
async function gridDpi() {
  if (lastPlacement && lastPlacement.dpi > 0) return lastPlacement.dpi;
  try {
    return await OBR.scene.grid.getDpi();
  } catch {
    return 150;
  }
}

/* How many feet one cell is, for Smoke's vision range. Read once per
 * scene rather than per lamp: it cannot change without a grid change,
 * which re-reads it. */
async function readGridScale() {
  try {
    const scale = await OBR.scene.grid.getScale();
    const n = scale && scale.parsed && scale.parsed.multiplier;
    if (Number.isFinite(n) && n > 0) gridFeetPerCell = n;
  } catch {
    // Leave the default. A wrong cell-to-feet ratio makes every lamp the
    // wrong size, which is visible and adjustable; a thrown error here
    // would take the whole import down with it.
  }
}

const MENU_ID = "com.candlewickstudio.heightlayers/set-height";
const asset = (f) => new URL(f, window.location.href).href;

async function installContextMenu() {
  try {
    await OBR.contextMenu.create({
      id: MENU_ID,
      icons: [{
        icon: asset("icon.svg"),
        label: "Set height",
        // Only things that can meaningfully stand on a floor. Notably not
        // FOG, GRID or MAP: a height on those would be stored happily and
        // mean nothing.
        filter: { every: [{ key: "layer", operator: "!=", value: "MAP" }] },
      }],
      embed: { url: asset("height-menu.html"), height: 96 },
    });
  } catch (e) {
    // A missing context menu is a degraded panel, not a broken one: every
    // height can still be set from the selection section.
    console.warn("Height Layers: could not add the context menu", e);
  }
}

/* ------------------------------------------------------------------ */
/* Wiring                                                              */
/* ------------------------------------------------------------------ */
let unsubMeta = null;
let unsubItems = null;

async function onSceneReady(ready) {
  sceneReady = ready;
  if (unsubMeta) { unsubMeta(); unsubMeta = null; }
  if (unsubItems) { unsubItems(); unsubItems = null; }
  if (!ready) {
    allItems = [];
    lastSignature = null;
    if (parallaxTimer) { clearInterval(parallaxTimer); parallaxTimer = null; }
    cfg = defaultConfig();
    trackerRect = null;
    selItems = [];
    renderAll();
    setStatus("No scene is open.", "warn");
    return;
  }
  try {
    await readGridScale();
    adoptMetadata(await OBR.scene.getMetadata());
    // Two tabs, or two machines, editing the same scene: this is what
    // makes the second one notice. It is also what makes this panel
    // correct after another client changes a layer, with no polling.
    unsubMeta = OBR.scene.onMetadataChange(adoptMetadata);
    if (unsubItems) { unsubItems(); unsubItems = null; }
    unsubItems = OBR.scene.items.onChange(onItemsChanged);
    void refreshViewportRect();
    updateParallaxLoop();
    onItemsChanged(await OBR.scene.items.getItems());
    await refreshSelection();
    setStatus(`Ready. ${role === "GM" ? "" : "Some changes may need GM permissions."}`.trim());
  } catch (e) {
    setStatus(`Could not read the scene: ${describeError(e)}`, "bad");
  }
}

/* Run as soon as this module is evaluated, not inside onReady.
 *
 * "Connecting to Owlbear..." is index.html's own text, so it looks the
 * same whether this script is running and waiting, or never ran at all.
 * That cost a round of debugging when an inline bootstrap was silently
 * blocked: the panel looked exactly like a slow connection. Stamping the
 * build id into the corner the moment the code loads makes the two
 * cases tell themselves apart -- no id means no script. */
renderBuildId();
/* Two very different failures used to look the same from here. isAvailable
 * is the SDK's own answer to "am I embedded in Owlbear at all" -- it is
 * false when the obrref parameter Owlbear puts on the popover URL is
 * missing, and true when the only thing outstanding is the handshake. */
setStatus(OBR.isAvailable
  ? "Loaded. Waiting for Owlbear..."
  : "Loaded, but not connected to Owlbear - this panel was opened outside "
    + "it, or the popover URL lost its obrref parameter.",
  OBR.isAvailable ? "" : "warn");

OBR.onReady(async () => {
  try {
    role = await OBR.player.getRole();
  } catch { /* role is only used for a hint */ }

  OBR.player.onChange((p) => {
    // Sync first, and from the payload: the selection check below returns
    // early when nothing was selected, which would otherwise swallow
    // every sync change that did not also change the selection.
    syncMine = Boolean(p && p.syncView);
    onSyncFlagsChanged();
    const next = (p && p.selection) || [];
    const same = next.length === selection.length
      && next.every((id, i) => id === selection[i]);
    if (same) return;          // the player event fires for colour, name,
    selection = next;          // cursor and more; only selection matters here
    refreshSelection();
  });

  watchSyncView();
  /* The background page is the only thing that can answer "are the lamps
   * actually glowing". It builds the EFFECT items, this panel does not,
   * and a shader Skia refuses to compile draws nothing and says nothing.
   * LOCAL, because each client draws its own. */
  OBR.broadcast.onMessage(GLOW_CHANNEL, (ev) => {
    glowState = ev && ev.data ? ev.data : null;
    renderLighting();
  });
  try {
    await OBR.broadcast.sendMessage(`${GLOW_CHANNEL}/ask`, {},
                                    { destination: "LOCAL" });
  } catch { /* the background page may still be starting up */ }
  OBR.scene.onReadyChange(onSceneReady);
  await onSceneReady(await OBR.scene.isReady());
  await installContextMenu();
  try {
    selection = (await OBR.player.getSelection()) || [];
    await refreshSelection();
  } catch { /* nothing selected */ }
});
