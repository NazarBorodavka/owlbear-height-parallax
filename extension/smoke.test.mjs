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
  activeFloorSlot, planWallPresence, geometryPoints,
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

test("lights are left alone: they follow the ordinary visibility rule", () => {
  const { remove } = plan(building(), [item("l", 0, "light"), item("w", 0)]);
  assert.deepEqual(remove, ["w"]);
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
