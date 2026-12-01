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
const KEYS = {
  visionLine: "com.battle-system.smoke/isVisionLine",
  blocking: "com.battle-system.smoke/blocking",
  doubleSided: "com.battle-system.smoke/doubleSided",
  isDoor: "com.battle-system.smoke/isDoor",
};
/* `known` is whether Smoke can see this line at all; `blocks` is the
 * recorded intent on our own stamp. */
const line = (id, slot, kind, known, blocks) => ({
  id, layer: known ? "POINTER" : "DRAWING", metadata: {
    [WALL_KEY]: { layer: slot, kind, ...(blocks === undefined ? {} : { blocks }) },
    ...(known ? { [KEYS.visionLine]: true, [KEYS.blocking]: blocks !== false,
                  [KEYS.doubleSided]: true } : {}),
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
const plan = (cfg, items) => planWallActivation(cfg, items, { wallKey: WALL_KEY, keys: KEYS });

test("the floor being shown is the tallest one switched on", () => {
  assert.equal(activeFloorSlot(building().layers), 2);
  assert.equal(activeFloorSlot(building(true, true, false).layers), 1);
  assert.equal(activeFloorSlot(building(true, false, false).layers), 0);
  assert.equal(activeFloorSlot(building(false, false, false).layers), null);
  assert.equal(activeFloorSlot(defaultConfig().layers), null, "no layers at all");
});

test("floors that are not being shown are taken out of Smoke entirely", () => {
  /* Switching `blocking` off was not enough: Smoke draws a marker for
   * every door it knows about whatever that flag says, so every floor's
   * doors were drawn over each other at once. A floor that is not being
   * shown has to be invisible to it. */
  const items = [line("g", 0, "wall", true, true), line("f1", 1, "wall", true, true),
                 line("f2", 2, "wall", true, true)];
  assert.deepEqual(plan(building(), items).map((u) => [u.id, u.active]),
                   [["g", false], ["f1", false]],
                   "the top floor is already right, the two below are not");
});

test("bringing a floor back restores what was taken from it", () => {
  const items = [line("g", 0, "wall", false, true)];
  const [u] = plan(building(true, false, false), items);
  assert.equal(u.active, true);
  assert.equal(u.intent, true, "and with the blocking it was imported with");
});

test("a door imported open comes back open, not as a wall", () => {
  const items = [line("door", 0, "door", false, false)];
  const [u] = plan(building(true, false, false), items);
  assert.equal(u.active, true);
  assert.equal(u.intent, false, "an open door must not come back blocking");
  assert.equal(u.isDoor, true);
});

test("an import made before `blocks` existed records its intent once", () => {
  // Nothing has toggled it yet, so its current state IS its intent.
  const open = { id: "old", metadata: {
    [WALL_KEY]: { layer: 2, kind: "door" },
    [KEYS.visionLine]: true, [KEYS.blocking]: false } };
  const [u] = plan(building(), [open]);
  assert.equal(u.intent, false, "an open door is remembered as not blocking");
  assert.equal(u.active, true, "floor 2 is the one being shown");
});

test("lights and foreign items are left alone", () => {
  const items = [
    line("light", 0, "light", true, true),
    { id: "someone-elses", metadata: { [KEYS.visionLine]: true } },
  ];
  assert.deepEqual(plan(building(), items), [],
                   "lights follow the ordinary visibility rule, not this one");
});

test("nothing is written when the scene already matches", () => {
  const items = [line("g", 0, "wall", false, true), line("f2", 2, "wall", true, true)];
  assert.deepEqual(plan(building(), items), []);
});

test("an inactive floor is moved off the layer Smoke draws from", () => {
  /* Taking its metadata away stopped the door markers and not the white
   * wall lines, so its wall drawing evidently keys off the layer. */
  const items = [line("g", 0, "wall", true, true)];
  const [u] = plan(building(), items);
  assert.equal(u.layer, "DRAWING");
  const [back] = plan(building(true, false, false), [line("g", 0, "wall", false, true)]);
  assert.equal(back.layer, "POINTER", "and put back when its floor comes up");
});

test("a wall already parked on the right layer is left alone", () => {
  const parked = { ...line("g", 0, "wall", false, true), layer: "DRAWING" };
  assert.deepEqual(plan(building(), [parked]), []);
});

test("a window is restored as a window, not as a door", () => {
  /* Read off one Smoke's own tool made: a window is isVisionLine +
   * blocking + doubleSided + isWindow. It blocks -- it is a window, not
   * a hole in the wall. */
  const win = { id: "w", layer: "DRAWING", metadata: {
    [WALL_KEY]: { layer: 0, kind: "window", blocks: true } } };
  const [u] = plan(building(true, false, false), [win]);
  assert.equal(u.isWindow, true);
  assert.equal(u.isDoor, false);
  assert.equal(u.intent, true, "a Smoke window blocks");
});
