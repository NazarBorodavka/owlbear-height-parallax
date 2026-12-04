/* Smoke & Spectre's elevation mapping, as read out of a live scene.
 * The fixture below is its real shape, capitalisation included.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultConfig } from "./config.mjs";
import {
  SMOKE_ELEVATION_KEY, SMOKE_BACKUP_KEY, depthForSlot,
  regionsForLayers, readRegions, mergeRegions,
} from "./smoke.mjs";

const real = [
  { Points: [{ x: 1086.6, y: 580.4 }, { x: 1625.1, y: 600 },
             { x: 1695.2, y: 450 }, { x: 1086.6, y: 580.4 }], Depth: 1 },
  { Points: [{ x: 1868.5, y: 600 }, { x: 1650, y: 385.5 },
             { x: 1512.8, y: 550.8 }, { x: 1868.5, y: 600 }], Depth: 2 },
];
const layersAt = (...heights) => {
  const c = defaultConfig();
  heights.forEach((h, i) => { c.layers[i].heightCells = h; });
  return c.layers;
};
const RECT = { x: 0, y: 0, w: 3150, h: 2100 };

test("Smoke numbers elevations from 1, this extension numbers slots from 0", () => {
  // HANDOFF 6.7.1's "keep a parallel numbering", made mechanical.
  assert.equal(depthForSlot(0), 1);
  assert.equal(depthForSlot(4), 5);
});

test("a region is produced per configured layer, and only those", () => {
  const regions = regionsForLayers(layersAt(0, 2.5, 5), RECT);
  assert.equal(regions.length, 3, "two empty slots produce nothing");
  assert.deepEqual(regions.map((r) => r.Depth), [1, 2, 3]);
  assert.equal(regionsForLayers(defaultConfig().layers, RECT).length, 0);
});

test("the polygon is closed and covers the map, as Smoke's own are", () => {
  const [r] = regionsForLayers(layersAt(0), RECT);
  assert.equal(r.Points.length, 5, "four corners plus the repeated first");
  assert.deepEqual(r.Points[0], r.Points[4]);
  assert.deepEqual(r.Points[0], { x: 0, y: 0 });
  assert.deepEqual(r.Points[2], { x: 3150, y: 2100 });
  // Capitalised, because that is what Smoke writes.
  assert.ok("Points" in r && "Depth" in r);
});

test("a map with no size produces nothing rather than a degenerate region", () => {
  for (const bad of [null, undefined, { x: 0, y: 0, w: 0, h: 10 }, {}]) {
    assert.deepEqual(regionsForLayers(layersAt(0), bad), []);
  }
});

test("reading tolerates anything that is not a region", () => {
  assert.deepEqual(readRegions({ [SMOKE_ELEVATION_KEY]: real }), real);
  assert.deepEqual(readRegions({}), []);
  assert.deepEqual(readRegions(null), []);
  assert.deepEqual(readRegions({ [SMOKE_ELEVATION_KEY]: "nope" }), []);
  assert.deepEqual(readRegions({ [SMOKE_ELEVATION_KEY]:
    [{ Points: [{ x: 1, y: 1 }], Depth: 1 }, { Depth: 2 }, null] }), [],
    "a two-point or pointless region is not a region");
});

test("writing never destroys what the GM drew in Smoke", () => {
  // The rule this whole module exists under: it is the one place that
  // writes another extension's key, so it may only ever add.
  const added = regionsForLayers(layersAt(0, 2.5), RECT);
  const merged = mergeRegions(real, added);
  assert.equal(merged.length, real.length + added.length);
  assert.deepEqual(merged.slice(0, 2), real, "the GM's regions come first, intact");
});

test("writing twice does not pile up duplicates", () => {
  const added = regionsForLayers(layersAt(0, 2.5, 5), RECT);
  const once = mergeRegions(real, added);
  const twice = mergeRegions(once, added);
  assert.deepEqual(twice, once);
});

test("the backup lives in this extension's namespace, not Smoke's", () => {
  assert.ok(SMOKE_BACKUP_KEY.startsWith("com.candlewickstudio.heightlayers/"));
  assert.notEqual(SMOKE_BACKUP_KEY, SMOKE_ELEVATION_KEY);
});

/* ------------------------------------------------------------------ */
/* Which floor's walls exist                                           */
/* ------------------------------------------------------------------ */
import {
  activeFloorSlot, planWallPresence, geometryPoints, planLampEmission,
  SMOKE_VISION_KEYS, FOG_LIGHT_KEY, isVisionSource, fogLightFor,
} from "./smoke.mjs";

const WALL_KEY = "com.candlewickstudio.heightlayers/importedWall";
const item = (id, slot, kind = "wall") =>
  ({ id, metadata: { [WALL_KEY]: { layer: slot, kind } } });
const building = (...enabled) => {
  const c = defaultConfig();
  [0, 2.5, 5].forEach((h, i) => {
    c.layers[i].heightCells = h;
    c.layers[i].enabled = enabled[i] !== false;
    c.layers[i].geometry = [
      { kind: "wall", blocks: true, p: [i * 10, 0, i * 10, 100] },
      { kind: "door", blocks: false, p: [i * 10, 100, i * 10, 150] },
    ];
    c.layers[i].lights = [{ x: i * 10, y: 50, range: 4, intensity: 3,
                            color: "ffFFEBBF" }];
  });
  return c;
};
const plan = (cfg, items) => planWallPresence(cfg, items, { wallKey: WALL_KEY });

test("the floor being shown is the tallest one switched on", () => {
  assert.equal(activeFloorSlot(building().layers), 2);
  assert.equal(activeFloorSlot(building(true, true, false).layers), 1);
  assert.equal(activeFloorSlot(building(true, false, false).layers), 0);
  assert.equal(activeFloorSlot(building(false, false, false).layers), null);
  assert.equal(activeFloorSlot(defaultConfig().layers), null, "no layers at all");
});

test("floors that are not being shown have their walls deleted", () => {
  /* Hiding them was not enough and neither was stripping Smoke's
   * metadata: Owlbear shows hidden items to the GM at reduced opacity,
   * so every floor's wall lines stayed on screen whatever we did. */
  const items = [item("g", 0), item("f1", 1), item("f2", 2)];
  const { remove, build } = plan(building(), items);
  assert.deepEqual(remove, ["g", "f1"]);
  assert.deepEqual(build, [], "the shown floor already has its walls");
});

test("a floor that comes back is rebuilt from the stored geometry", () => {
  const cfg = building(true, false, false);     // the ground floor is shown
  const { remove, build, slot } = plan(cfg, [item("f1", 1), item("f2", 2)]);
  assert.deepEqual(remove, ["f1", "f2"]);
  assert.equal(slot, 0);
  assert.equal(build.length, 2, "its wall and its door");
  assert.deepEqual(geometryPoints(build[0]), [{ x: 0, y: 0 }, { x: 0, y: 100 }]);
  assert.equal(build[1].kind, "door");
  assert.equal(build[1].blocks, false, "a door imported open stays open");
});

test("nothing is rebuilt while the floor already has its walls", () => {
  // Otherwise every pass would delete and recreate the same walls.
  const { remove, build } = plan(building(), [item("f2", 2)]);
  assert.deepEqual(remove, []);
  assert.deepEqual(build, []);
});

test("a lamp on another floor is deleted, like that floor's walls", () => {
  /* A lamp is a vision source, so one left behind lights a floor nobody
   * is looking at -- and under Dynamic Fog, which reads its own walls and
   * not the ones this extension writes, it lit that floor straight
   * through them. */
  const { remove } = plan(building(), [item("l", 0, "light"), item("w", 0)]);
  assert.deepEqual(remove, ["l", "w"]);
});

test("the shown floor's lamps are rebuilt with its walls", () => {
  const cfg = building(true, false, false);        // the ground floor
  const { lights, slot } = plan(cfg, [item("f1", 1)]);
  assert.equal(slot, 0);
  assert.deepEqual(lights, [{ x: 0, y: 50, range: 4, intensity: 3,
                              color: "ffFFEBBF" }]);
});

test("lamps already on the shown floor are not built again", () => {
  // Walls and lamps are counted separately: a floor can legitimately
  // have walls and no lamps, and rebuilding either forever is the bug
  // this guards.
  const { build, lights } = plan(building(), [item("w", 2), item("l", 2, "light")]);
  assert.deepEqual(build, []);
  assert.deepEqual(lights, []);

  const noLamp = plan(building(), [item("w", 2)]);
  assert.deepEqual(noLamp.build, [], "its walls are there");
  assert.equal(noLamp.lights.length, 1, "its lamp is not");
});

test("with no floor shown, every wall is removed and none built", () => {
  const { remove, build } = plan(building(false, false, false),
                                 [item("g", 0), item("f1", 1)]);
  assert.deepEqual(remove, ["g", "f1"]);
  assert.deepEqual(build, []);
});

test("flat geometry round-trips to points", () => {
  assert.deepEqual(geometryPoints({ p: [1, 2, 3, 4, 5, 6] }),
                   [{ x: 1, y: 2 }, { x: 3, y: 4 }, { x: 5, y: 6 }]);
  assert.deepEqual(geometryPoints({ p: [1, 2, 3] }), [{ x: 1, y: 2 }],
                   "an odd trailing number is ignored, not turned into NaN");
});

/* ------------------------------------------------------------------ */
/* Token vision                                                        */
/* ------------------------------------------------------------------ */
import {
  planTokenVision, SMOKE_VISION_KEY, VISION_OFF_KEY,
} from "./smoke.mjs";
import { HEIGHT_KEY, itemHeight } from "./config.mjs";

const tok = (id, height, vision, ours) => ({
  id, metadata: {
    ...(height === null ? {} : { [HEIGHT_KEY]: height }),
    ...(vision === undefined ? {} : { [SMOKE_VISION_KEY]: vision }),
    ...(ours ? { [VISION_OFF_KEY]: true } : {}),
  },
});
const visionPlan = (cfg, items) =>
  planTokenVision(cfg, items, { heightOf: itemHeight });

test("a token on another floor stops lighting the map", () => {
  /* Hiding it was never enough: Smoke gives vision to anything flagged
   * for it, seen or not, so a mini left downstairs kept revealing the
   * ground floor while the storey above was being played on. */
  const cfg = building();                     // floor 2 at 5 is on top
  const plan = visionPlan(cfg, [
    tok("upstairs", 5, true), tok("downstairs", 0, true),
  ]);
  assert.deepEqual(plan.map((u) => [u.id, u.set[SMOKE_VISION_KEY]]),
                   [["downstairs", false]]);
});

test("a token above the floor being shown is dark too", () => {
  // It is not hidden -- 6.3's strict > -- but it must not light the map.
  const cfg = building(true, true, false);    // floor 1 at 2.5 is on top
  const plan = visionPlan(cfg, [tok("roof", 5, true)]);
  assert.deepEqual(plan.map((u) => u.id), ["roof"]);
});

test("vision comes back when its own floor does", () => {
  const cfg = building(true, false, false);   // the ground floor
  const [u] = visionPlan(cfg, [tok("downstairs", 0, false, true)]);
  assert.equal(u.set[SMOKE_VISION_KEY], true);
  assert.deepEqual(u.unset, [VISION_OFF_KEY], "and the mark is cleared");
});

test("only vision this turned off is ever turned back on", () => {
  /* A token the GM gave no vision to must not acquire it by standing on
   * the right floor. */
  const cfg = building(true, false, false);
  assert.deepEqual(visionPlan(cfg, [tok("dark", 0, false)]), []);
  assert.deepEqual(visionPlan(cfg, [tok("none", 0, undefined)]), [],
                   "a token with no vision settings is not a vision token");
});

test("nothing is written when the scene already matches", () => {
  const cfg = building();
  assert.deepEqual(visionPlan(cfg, [
    tok("upstairs", 5, true), tok("downstairs", 0, false, true),
  ]), []);
});

test("with no floor shown, every vision token goes dark", () => {
  const cfg = building(false, false, false);
  const plan = visionPlan(cfg, [tok("a", 0, true), tok("b", 5, true)]);
  assert.deepEqual(plan.map((u) => u.set[SMOKE_VISION_KEY]), [false, false]);
});

/* ------------------------------------------------------------------ */
/* What a lamp emits                                                   */
/* ------------------------------------------------------------------ */
/* The complaint this answers, in the GM's own words: the lamps work, but
 * "they ignore the walls and layer hierarchy since they are working
 * through fog rather than smoke and spectre". They carried Dynamic Fog's
 * light metadata, and Dynamic Fog reads Dynamic Fog's walls -- of which
 * there were none, because the import writes Smoke's. So the light went
 * through every wall, on every floor at once. */
const LIGHT_KEY = "com.candlewickstudio.heightlayers/light";
const lamp = (id, slot, md = {}) => ({
  id,
  metadata: {
    [WALL_KEY]: { layer: slot, kind: "light" },
    [LIGHT_KEY]: { range: 4, intensity: 3, color: "ffFFEBBF" },
    ...md,
  },
});
const emission = (cfg, items) =>
  planLampEmission(cfg, items, { lightKey: LIGHT_KEY, wallKey: WALL_KEY,
                                 dpi: 150, feetPerCell: 5 });
const lit = (...enabled) => {
  const c = building(...enabled);
  c.lighting.emit = true;
  return c;
};

test("a lamp emits in Smoke's format, every value a string", () => {
  const [u] = emission(lit(), [lamp("l", 2)]);
  assert.equal(u.set[SMOKE_VISION_KEY], true, "the switch itself is a boolean");
  // Four cells at five feet a cell. Universal VTT states a lamp's reach
  // in cells and Smoke states a range in feet; not reconciling them makes
  // a four-cell lamp a four-FOOT lamp, which lights nothing.
  assert.equal(u.set[SMOKE_VISION_KEYS.range], "20");
  for (const k of Object.values(SMOKE_VISION_KEYS)) {
    assert.equal(typeof u.set[k], "string", k);
  }
  assert.ok(u.unset.includes(FOG_LIGHT_KEY),
            "and not in the format that ignored the walls");
});

test("a lamp on another floor emits nothing", () => {
  // The whole "layer hierarchy" half of it. The lamp also carries its
  // floor's height, so planTokenVision switches it off for the same
  // reason a mini left downstairs is switched off.
  const [u] = emission(lit(), [lamp("down", 0, { [SMOKE_VISION_KEY]: true })]);
  assert.deepEqual(u.set, {});
  assert.ok(u.unset.includes(SMOKE_VISION_KEY));
});

test("switching emission off strips the keys back out", () => {
  const off = building();                       // lighting.emit defaults off
  const [u] = emission(off, [lamp("l", 2, { [SMOKE_VISION_KEY]: true })]);
  assert.deepEqual(u.set, {});
  assert.ok(u.unset.includes(SMOKE_VISION_KEY));
});

test("Dynamic Fog's light is stripped, never written", () => {
  /* A lamp imported by an earlier build carries it, and leaving it there
   * is the bug: Dynamic Fog reads Dynamic Fog's walls, of which this
   * extension writes none, so the lamp lit the whole building through
   * them. There is no setting that puts it back. */
  const stale = lamp("old", 2, { [FOG_LIGHT_KEY]: { attenuationRadius: 600 } });
  const [u] = emission(lit(), [stale]);
  assert.ok(u.unset.includes(FOG_LIGHT_KEY));
  assert.equal(JSON.stringify(u.set).includes("dynamic-fog"), false);

  // Including when emission is off, which is the state an old scene
  // opens in.
  const [off] = emission(building(), [stale]);
  assert.ok(off.unset.includes(FOG_LIGHT_KEY));
});

test("a lamp already in the right state is not rewritten", () => {
  /* The hot path. This runs whenever the scene's items change, which is
   * every frame of a token drag, and every update is a scene write echoed
   * to every client. Reporting no-ops would have one mini being dragged
   * rewrite every lamp in the building, forever. */
  const cfg = lit();
  const [u] = emission(cfg, [lamp("l", 2)]);
  const settled = lamp("l", 2, u.set);
  assert.deepEqual(emission(cfg, [settled]), [],
                   "a settled lamp produces no update at all");
});

test("nothing that is not a lamp is touched", () => {
  assert.deepEqual(emission(lit(), [
    item("w", 2),                                    // a wall
    { id: "mini", metadata: { [SMOKE_VISION_KEY]: true } },   // a token
    { id: "bare" },
  ]), []);
});

/* ------------------------------------------------------------------ */
/* Parity: the same features, through the other extension              */
/* ------------------------------------------------------------------ */
/* Not two spellings of one thing. Smoke reads its own vision lines and
 * has no lighting system to drive, so the light, its occlusion and the
 * question of who can see it are all ours. Dynamic Fog derives walls
 * from the native fog shapes and HAS a lighting system -- including the
 * primary/secondary distinction, where "a secondary light only affects
 * fog that can be seen by a primary light", which is exactly the rule a
 * lamp wants. So in that mode the occlusion and the visibility are its
 * work and only the flicker is ours. */

const underFog = (c) => { c.fogSystem = "fog"; return c; };

test("under Dynamic Fog a lamp gets a light, marked secondary", () => {
  /* SECONDARY is the whole reason this mode is worth having: it is the
   * field that makes a lamp wait until somebody with vision can see it,
   * with no occluder budget and no ray tracing of ours. */
  const [u] = emission(underFog(lit()), [lamp("l", 2)]);
  const light = u.set[FOG_LIGHT_KEY];
  assert.equal(light.lightType, "SECONDARY");
  assert.equal(light.attenuationRadius, 600, "4 cells at dpi 150");
  assert.equal(light.outerAngle, 360);
  /* Not a point light. Read off one Dynamic Fog's own panel made:
   * sourceRadius 25 on a 162-unit grid, about a sixth of a cell. A flame
   * with some size casts a soft-edged shadow rather than a stencil. */
  assert.ok(light.sourceRadius > 0, JSON.stringify(light));
  // And NOT Smoke's vision, which would be a second light nobody asked for.
  assert.equal(u.set[SMOKE_VISION_KEY], undefined);
  assert.ok(u.unset.includes(SMOKE_VISION_KEY));
});

test("switching system moves the lamp from one format to the other", () => {
  // The dropdown has to be a switch, not a reason to re-import.
  const asSmoke = emission(lit(), [lamp("l", 2)])[0];
  const settled = lamp("l", 2, asSmoke.set);
  const [moved] = emission(underFog(lit()), [settled]);
  assert.ok(moved.set[FOG_LIGHT_KEY], "the new format arrives");
  assert.ok(moved.unset.includes(SMOKE_VISION_KEY), "the old one leaves");
});

test("a lamp on another floor emits nothing under either system", () => {
  for (const cfg of [lit(), underFog(lit())]) {
    const [u] = emission(cfg, [lamp("down", 0, { [FOG_LIGHT_KEY]: {} })]);
    assert.deepEqual(u.set, {}, cfg.fogSystem);
    assert.ok(u.unset.includes(FOG_LIGHT_KEY), cfg.fogSystem);
  }
});

test("a settled lamp is not rewritten under either system", () => {
  // The hot path: this runs on every item change, and reporting no-ops
  // would have one mini being dragged rewrite every lamp forever.
  for (const cfg of [lit(), underFog(lit())]) {
    const [u] = emission(cfg, [lamp("l", 2)]);
    assert.deepEqual(emission(cfg, [lamp("l", 2, u.set)]), [], cfg.fogSystem);
  }
});

test("what counts as able to see differs, and is asked for by name", () => {
  const smokeSeer = { metadata: { [SMOKE_VISION_KEY]: true } };
  const fogSeer = { metadata: { [FOG_LIGHT_KEY]: { lightType: "PRIMARY" } } };
  const aLamp = { metadata: { [FOG_LIGHT_KEY]: { lightType: "SECONDARY" } } };
  assert.equal(isVisionSource(smokeSeer, "smoke"), true);
  assert.equal(isVisionSource(smokeSeer, "fog"), false);
  assert.equal(isVisionSource(fogSeer, "fog"), true);
  assert.equal(isVisionSource(fogSeer, "smoke"), false);
  // A secondary light is a lamp, not a pair of eyes. Counting one as a
  // viewer would have every lamp light its own room for nobody.
  assert.equal(isVisionSource(aLamp, "fog"), false);
  assert.equal(isVisionSource({}, "fog"), false);
  assert.equal(isVisionSource(null, "smoke"), false);
});

test("under Dynamic Fog, vision is parked rather than switched off", () => {
  /* There is no switch -- vision IS the light -- so it has to be taken
   * away and given back. Parking the value rather than rebuilding one
   * matters: the GM's range, angle and edge are in there. */
  const cfg = underFog(building());                 // floor 2 is on top
  const light = { attenuationRadius: 900, lightType: "PRIMARY", falloff: 0.2 };
  const token = { id: "downstairs",
                  metadata: { [HEIGHT_KEY]: 0, [FOG_LIGHT_KEY]: light } };
  const [off] = visionPlan(cfg, [token]);
  assert.deepEqual(off.unset, [FOG_LIGHT_KEY]);
  assert.deepEqual(off.set[VISION_OFF_KEY], light, "kept exactly as it was");

  // ...and handed back when its floor comes up, settings intact.
  const parked = { id: "downstairs",
                   metadata: { [HEIGHT_KEY]: 0, [VISION_OFF_KEY]: light } };
  const [on] = visionPlan(underFog(building(true, false, false)), [parked]);
  assert.deepEqual(on.set[FOG_LIGHT_KEY], light);
  assert.deepEqual(on.unset, [VISION_OFF_KEY]);
});

test("a token Dynamic Fog never lit is not lit by standing somewhere", () => {
  const cfg = underFog(building(true, false, false));
  assert.deepEqual(visionPlan(cfg, [{ id: "dark", metadata: { [HEIGHT_KEY]: 0 } }]), []);
});

test("the vision pass leaves lamps to the lamp pass", () => {
  /* They would otherwise fight over the same key, one parking the light
   * and the other writing it back, on every pass, forever. */
  const cfg = underFog(building());
  const aLamp = { id: "l", metadata: {
    [HEIGHT_KEY]: 0,
    [LIGHT_KEY]: { range: 4, intensity: 3 },
    [FOG_LIGHT_KEY]: { lightType: "SECONDARY" },
  } };
  assert.deepEqual(planTokenVision(cfg, [aLamp],
    { heightOf: itemHeight, lightKey: LIGHT_KEY }), []);
});

test("a wall built for the other extension is rebuilt, not left behind", () => {
  /* What makes the dropdown a switch. A Smoke curve is invisible to
   * Dynamic Fog and vice versa, so one in the wrong format is as useless
   * as one on the wrong floor and goes the same way. */
  const stamped = (id, slot, system) =>
    ({ id, metadata: { [WALL_KEY]: { layer: slot, kind: "wall", for: system } } });
  const cfg = underFog(building());                 // floor 2 is on top
  const { remove, build } = plan(cfg, [stamped("old", 2, "smoke")]);
  assert.deepEqual(remove, ["old"]);
  assert.ok(build.length > 0, "and the floor is rebuilt in the new format");

  // One already in the right format is left alone.
  const matching = plan(cfg, [stamped("new", 2, "fog")]);
  assert.deepEqual(matching.remove, []);
  assert.deepEqual(matching.build, []);

  // An item from before the stamp carried a format is a Smoke one,
  // because that is all there was.
  const legacy = { id: "old2",
                   metadata: { [WALL_KEY]: { layer: 2, kind: "wall" } } };
  assert.deepEqual(plan(building(), [legacy]).remove, [], "kept under Smoke");
  assert.deepEqual(plan(underFog(building()), [legacy]).remove, ["old2"]);
});

test("a lamp is never rebuilt for a system switch", () => {
  // What it EMITS is applied in place, so there is nothing to rebuild --
  // and rebuilding would throw away a lamp the GM had moved.
  const aLamp = { id: "l",
                  metadata: { [WALL_KEY]: { layer: 2, kind: "light", for: "smoke" } } };
  assert.deepEqual(plan(underFog(building()), [aLamp]).remove, []);
});
