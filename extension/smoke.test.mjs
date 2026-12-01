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
/* Which floor's walls are live                                        */
/* ------------------------------------------------------------------ */
import { activeFloorSlot, planWallActivation } from "./smoke.mjs";

const WALL_KEY = "com.candlewickstudio.heightlayers/importedWall";
const BLOCK = "com.battle-system.smoke/blocking";
const line = (id, slot, kind, blocking, blocks) => ({
  id, metadata: {
    [WALL_KEY]: { layer: slot, kind, ...(blocks === undefined ? {} : { blocks }) },
    [BLOCK]: blocking,
  },
});
const building = (...enabled) => {
  const c = defaultConfig();
  [0, 2.5, 5].forEach((h, i) => {
    c.layers[i].heightCells = h;
    c.layers[i].enabled = enabled[i] !== false;
  });
  return c;
};

test("the floor being shown is the tallest one switched on", () => {
  assert.equal(activeFloorSlot(building().layers), 2);
  assert.equal(activeFloorSlot(building(true, true, false).layers), 1);
  assert.equal(activeFloorSlot(building(true, false, false).layers), 0);
  assert.equal(activeFloorSlot(building(false, false, false).layers), null);
  assert.equal(activeFloorSlot(defaultConfig().layers), null, "no layers at all");
});

test("only the visible floor's walls block sight", () => {
  /* The bug this fixes: an import creates every floor's walls at once
   * and they all blocked at once, so on the ground floor you were
   * blocked by the storey above as well as your own. */
  const items = [line("g", 0, "wall", true, true), line("f1", 1, "wall", true, true),
                 line("f2", 2, "wall", true, true)];
  const u = planWallActivation(building(), items, { wallKey: WALL_KEY, blockingKey: BLOCK });
  assert.deepEqual(u.map((x) => [x.id, x.blocking]), [["g", false], ["f1", false]],
                   "the top floor is already right, the two below are not");
});

test("a door imported open stays open when its floor comes up", () => {
  const items = [line("door", 2, "door", false, false),
                 line("wall", 2, "wall", true, true)];
  assert.deepEqual(
    planWallActivation(building(), items, { wallKey: WALL_KEY, blockingKey: BLOCK }),
    [], "floor 2 is showing and both are already correct");
  // And when it is not showing, the open door does not suddenly block.
  const u = planWallActivation(building(true, true, false), items,
                               { wallKey: WALL_KEY, blockingKey: BLOCK });
  assert.deepEqual(u.filter((x) => x.id === "door").map((x) => x.blocking), []);
});

test("an import made before `blocks` existed records its intent once", () => {
  // Nothing has toggled it yet, so its current state IS its intent.
  const items = [line("old", 2, "door", false, undefined)];
  const [u] = planWallActivation(building(), items,
                                 { wallKey: WALL_KEY, blockingKey: BLOCK });
  assert.equal(u.intent, false, "an open door is remembered as not blocking");
  assert.equal(u.blocking, false);
});

test("lights and foreign items are left alone", () => {
  const items = [
    line("light", 0, "light", true, true),
    { id: "someone-elses", metadata: { [BLOCK]: true } },
    { id: "ours-but-not-smoke", metadata: { [WALL_KEY]: { layer: 0, kind: "wall" } } },
  ];
  assert.deepEqual(
    planWallActivation(building(), items, { wallKey: WALL_KEY, blockingKey: BLOCK }),
    [], "lights follow the ordinary visibility rule, not this one");
});

test("nothing is written when the scene already matches", () => {
  const items = [line("g", 0, "wall", false, true), line("f2", 2, "wall", true, true)];
  assert.deepEqual(
    planWallActivation(building(), items, { wallKey: WALL_KEY, blockingKey: BLOCK }),
    []);
});
