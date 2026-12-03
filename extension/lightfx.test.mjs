/* The lamps, their glow, and the shadows the walls cast in it.
 *
 * The shader itself cannot be run here -- it needs Skia -- so what is
 * tested is everything that decides what the shader is handed, plus the
 * one thing about the source that can be checked without a GPU and
 * breaks silently when it is wrong: whether the uniforms it declares and
 * the uniforms we pass are the same set. Skia rejects a shader that
 * reads an undeclared uniform, and the failure surfaces as an effect
 * that simply does not draw, with nothing in the console to say which
 * name was missing.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseLightColour, lightBrightness, lightRadius, seedFrom,
  geometrySegments, occludersFor, glowFor, planGlows, diffGlows,
  GLOW_SKSL, MAX_OCCLUDERS,
  AMBIENT_SKSL, AMBIENT_BLEND, GLOW_BLEND, ambientColour, planAmbient,
} from "./lightfx.mjs";
import { LIGHT_KEY, defaultConfig, normaliseConfig } from "./config.mjs";

const lighting = (over = {}) =>
  normaliseConfig({ lighting: { glow: true, ...over } }).lighting;

const lamp = (over = {}) => ({
  id: "lamp-1",
  position: { x: 1000, y: 800 },
  metadata: { [LIGHT_KEY]: { range: 4, intensity: 3, color: "ffFFEBBF", ...over } },
});

test("a Universal VTT colour is read at either width", () => {
  // Dungeon Alchemist writes AARRGGBB; other tools write RRGGBB. Reading
  // the alpha as red turns a warm candle into a dim grey-blue.
  assert.deepEqual(parseLightColour("ffFFEBBF"), parseLightColour("FFEBBF"));
  assert.equal(parseLightColour("ffFFEBBF").r, 1);
  assert.ok(parseLightColour("ffFFEBBF").b < 0.8);
  assert.deepEqual(parseLightColour("#ffffff"), { r: 1, g: 1, b: 1 });
  assert.deepEqual(parseLightColour("f00"), { r: 1, g: 0, b: 0 });
  for (const bad of [null, undefined, 42, "", "nope", "ff00", "#12345"]) {
    assert.equal(parseLightColour(bad), null, JSON.stringify(bad));
  }
});

test("intensity maps onto a 0-1 brightness, with both ends held", () => {
  // 3 is a candle in Dungeon Alchemist's export, 6 a hearth.
  assert.equal(lightBrightness(3), 0.5);
  assert.equal(lightBrightness(6), 1);
  assert.equal(lightBrightness(60), 1, "cannot exceed full");
  assert.equal(lightBrightness(0.001), 0.08, "never fully dark");
  assert.ok(lightBrightness(undefined) > 0.08, "a missing intensity still lights");
  assert.equal(lightBrightness(3, 2), 1, "the multiplier is clamped too");
});

test("range is in grid cells, and a lamp always has some reach", () => {
  assert.equal(lightRadius(4, 150), 600);
  assert.equal(lightRadius(4, 150, 0.5), 300);
  assert.equal(lightRadius(0, 150), 150, "a zero range falls back to one cell");
  assert.equal(lightRadius(4, 150, 0.01), 150 * 0.25,
               "and a multiplier cannot shrink a lamp to nothing");
});

test("the flicker seed is stable per lamp and differs between lamps", () => {
  assert.equal(seedFrom("lamp-1"), seedFrom("lamp-1"));
  assert.notEqual(seedFrom("lamp-1"), seedFrom("lamp-2"));
  for (const id of ["a", "lamp-1", "0", "x".repeat(64)]) {
    assert.ok(Number.isFinite(seedFrom(id)) && seedFrom(id) >= 0, id);
  }
});

test("only walls that block become occluders", () => {
  const segs = geometrySegments([
    { kind: "wall", blocks: true, p: [0, 0, 100, 0, 100, 100] },
    { kind: "door", blocks: false, p: [0, 0, 50, 0] },
    { kind: "wall", blocks: true, p: [5, 5, 5, 5] },        // zero length
    { kind: "wall", blocks: true, p: [0, 0, Infinity, 0] }, // unusable
    null,
  ]);
  // Two segments from the first polyline and nothing else: an open door
  // and a window are imported with blocks false, and a shadow across a
  // doorway is exactly the artefact that gives away.
  assert.equal(segs.length, 2);
  assert.deepEqual(segs[0], [{ x: 0, y: 0 }, { x: 100, y: 0 }]);
});

test("occluders are the near ones, in the glow box's own coordinates", () => {
  const segs = [
    [{ x: 100, y: 0 }, { x: 100, y: 200 }],     // 0 away from a lamp at (100,100)
    [{ x: 5000, y: 0 }, { x: 5000, y: 200 }],   // far outside the glow
  ];
  const occ = occludersFor({ x: 100, y: 100 }, 300, segs);
  assert.equal(occ.length, 1, "the far wall is dropped");
  // The box's corner is centre - radius, so a wall at x=100 lands at 300.
  assert.deepEqual(occ[0], [{ x: 300, y: 200 }, { x: 300, y: 400 }]);
});

test("never more occluders than the shader has uniforms for", () => {
  const segs = Array.from({ length: 40 }, (_, i) =>
    [{ x: i, y: 0 }, { x: i, y: 10 }]);
  assert.equal(occludersFor({ x: 0, y: 0 }, 1e6, segs).length, MAX_OCCLUDERS);
});

test("the glow is a box with the lamp at its middle", () => {
  const g = glowFor(lamp(), { lighting: lighting(), dpi: 150, segments: [] });
  // A standalone effect draws a rectangle from its position, so the
  // position is the corner and the lamp is half a width in.
  assert.equal(g.width, 1200);
  assert.equal(g.height, 1200);
  assert.deepEqual(g.position, { x: 1000 - 600, y: 800 - 600 });
  assert.equal(g.of, "lamp-1");
});

test("a lamp with no usable position gets no glow", () => {
  const opts = { lighting: lighting(), dpi: 150, segments: [] };
  assert.equal(glowFor(null, opts), null);
  assert.equal(glowFor({ id: "x" }, opts), null);
  assert.equal(glowFor({ id: "x", position: { x: NaN, y: 0 } }, opts), null);
});

test("the file's colour is used, and a scene tint overrides it", () => {
  const tintOf = (g) => g.uniforms.find((u) => u.name === "tint").value;
  const own = tintOf(glowFor(lamp(), { lighting: lighting(), dpi: 150 }));
  assert.ok(own.z < own.x, "the file's candle white is warm");
  const forced = tintOf(glowFor(lamp(), {
    lighting: lighting({ tint: "#0000ff" }), dpi: 150,
  }));
  assert.deepEqual(forced, { x: 0, y: 0, z: 1 });
  // A lamp the file gave no colour still lights, warmly.
  const none = tintOf(glowFor(lamp({ color: null }), { lighting: lighting(), dpi: 150 }));
  assert.ok(none.x > none.z);
});

test("switching shadows off stops the walls being sent at all", () => {
  const segs = [[{ x: 1000, y: 0 }, { x: 1000, y: 2000 }]];
  const count = (sh) => glowFor(lamp(), {
    lighting: lighting({ shadows: sh }), dpi: 150, segments: segs,
  }).uniforms.find((u) => u.name === "segCount").value;
  assert.equal(count(true), 1);
  assert.equal(count(false), 0);
});

/* THE ONE THAT CATCHES A BLANK EFFECT.
 *
 * Skia compiles the shader and rejects a read of a uniform that was
 * never declared, and an EFFECT whose shader failed to compile just does
 * not draw -- no error, no warning, an invisible lamp. Both directions
 * matter: a declared uniform we never pass is an unset value, which
 * reads as zero and makes a lamp silently black. */
test("the shader declares exactly the uniforms a glow passes", () => {
  const declared = new Set(
    [...GLOW_SKSL.matchAll(/uniform\s+\w+\s+(\w+)\s*;/g)].map((m) => m[1]));
  const passed = new Set(glowFor(lamp(), {
    lighting: lighting(), dpi: 150, segments: [],
  }).uniforms.map((u) => u.name));

  // `size` and `time` are the host's: declared, never passed. They are
  // also the whole reason an animated effect is possible.
  assert.ok(declared.has("size") && declared.has("time"));
  declared.delete("size"); declared.delete("time");

  assert.deepEqual([...declared].sort(), [...passed].sort());
});

test("every occluder slot is filled, used or not", () => {
  // The shader's loop is unrolled over all MAX_OCCLUDERS slots because
  // uniforms cannot be indexed, so a slot left unpassed is an unset
  // uniform in a shader that still reads it.
  const g = glowFor(lamp(), { lighting: lighting(), dpi: 150, segments: [] });
  for (let i = 0; i < MAX_OCCLUDERS; i++) {
    for (const n of [`segA${i}`, `segB${i}`]) {
      const u = g.uniforms.find((x) => x.name === n);
      assert.ok(u, `${n} was not passed`);
      assert.deepEqual(u.value, { x: 0, y: 0 });
    }
    assert.match(GLOW_SKSL, new RegExp(`segCount > ${i}\\.5`),
                 `slot ${i} is not gated by segCount`);
  }
});

test("no glows at all while the glow is switched off", () => {
  assert.deepEqual(planGlows([lamp()], {
    lighting: lighting({ glow: false }), dpi: 150,
  }), []);
  assert.equal(planGlows([lamp()], { lighting: lighting(), dpi: 150 }).length, 1);
  assert.equal(defaultConfig().lighting.glow, false,
               "an import must not change how the table looks unasked");
});

test("an unchanged scene is an empty diff", () => {
  const opts = { lighting: lighting(), dpi: 150, segments: [] };
  const plan = planGlows([lamp()], opts);
  const first = diffGlows(plan, new Map());
  assert.deepEqual(first.add.map((g) => g.of), ["lamp-1"]);
  assert.deepEqual(first.remove, []);

  // The hot path: the scene emits a change for every token drag, and a
  // lamp that did not move must cost nothing.
  const again = diffGlows(planGlows([lamp()], opts), first.next);
  assert.deepEqual(again.add, []);
  assert.deepEqual(again.remove, []);
});

test("a lamp that moved is rebuilt, and one that left is removed", () => {
  const opts = { lighting: lighting(), dpi: 150, segments: [] };
  const before = diffGlows(planGlows([lamp()], opts), new Map());

  const moved = lamp();
  moved.position = { x: 1200, y: 800 };
  const after = diffGlows(planGlows([moved], opts), before.next);
  // Removed and re-added rather than updated: an effect's uniforms can be
  // changed in place but its position and size cannot.
  assert.deepEqual(after.remove, ["lamp-1"]);
  assert.deepEqual(after.add.map((g) => g.of), ["lamp-1"]);

  const gone = diffGlows([], after.next);
  assert.deepEqual(gone.remove, ["lamp-1"]);
  assert.deepEqual(gone.add, []);
  assert.equal(gone.next.size, 0);
});

test("a wall moving into reach changes the plan", () => {
  // This is what makes the glow follow the floor: switching floors swaps
  // the geometry, and the shadows have to follow it.
  const base = { lighting: lighting(), dpi: 150 };
  const open = diffGlows(planGlows([lamp()], { ...base, segments: [] }), new Map());
  const walled = diffGlows(planGlows([lamp()], {
    ...base, segments: [[{ x: 1000, y: 700 }, { x: 1400, y: 700 }]],
  }), open.next);
  assert.deepEqual(walled.add.map((g) => g.of), ["lamp-1"]);
});

/* ------------------------------------------------------------------ */
/* The darkness, which is what makes the lamps read as light            */
/* ------------------------------------------------------------------ */
/* The first version blended each lamp additively onto the map and looked
 * like a translucent patch laid on top. The blend mode was not the
 * problem: Dungeon Alchemist's floor artwork is already rendered fully
 * lit, so there is no darkness for a lamp to push back, and adding light
 * to a bright floor can only wash it towards white. */
const RECT = { x: 100, y: 200, width: 3000, height: 2000 };

test("the two blend modes are each other's inverse", () => {
  // MULTIPLY scales the floor down, SCREEN lifts each lamp's pool back
  // out of it. Either alone is the thing that looked wrong.
  assert.equal(AMBIENT_BLEND, "MULTIPLY");
  assert.equal(GLOW_BLEND, "SCREEN");
});

test("no darkening is multiplying by white, exactly", () => {
  /* The setting has to switch itself off cleanly: multiplying by white is
   * the identity, so nothing downstream needs a special case for zero.
   * Anything less than white would tint the whole map at the bottom of
   * the slider's travel. */
  const c = ambientColour(lighting({ ambient: 0 }));
  assert.deepEqual(c, { r: 1, g: 1, b: 1 });
});

test("darkening dims towards the shadow colour, and stays cool", () => {
  const c = ambientColour(lighting({ ambient: 0.55 }));
  assert.ok(c.r < 1 && c.r > 0, JSON.stringify(c));
  // Cool: the floor keeps more blue than red, so warm lamps read as warm
  // against it. A neutral grey shadow under a warm lamp just looks
  // underexposed.
  assert.ok(c.b > c.r, JSON.stringify(c));
  // Fully dark is still not black -- the map has to stay legible to the
  // GM, who is looking at rooms no token has lit.
  assert.ok(ambientColour(lighting({ ambient: 0.9 })).r > 0, "never truly black");
});

test("the darkness covers the map and nothing else", () => {
  const a = planAmbient(RECT, lighting());
  assert.equal(a.kind, "ambient");
  assert.deepEqual(a.position, { x: 100, y: 200 });
  assert.equal(a.width, 3000);
  assert.equal(a.height, 2000);
});

test("no map to measure, or no darkening asked for, means none drawn", () => {
  assert.equal(planAmbient(null, lighting()), null);
  assert.equal(planAmbient({ x: 0, y: 0, width: 0, height: 10 }, lighting()), null);
  assert.equal(planAmbient({ x: NaN, y: 0, width: 10, height: 10 }, lighting()), null);
  assert.equal(planAmbient(RECT, lighting({ ambient: 0 })), null);
  // And not while the whole thing is switched off.
  assert.equal(planAmbient(RECT, lighting({ glow: false })), null);
});

test("the ambient shader declares exactly what it is passed", () => {
  // Same trap as the glow's: Skia rejects a read of an undeclared
  // uniform, and the effect then silently does not draw.
  const declared = new Set(
    [...AMBIENT_SKSL.matchAll(/uniform\s+\w+\s+(\w+)\s*;/g)].map((m) => m[1]));
  declared.delete("size");                       // the host's own
  assert.deepEqual([...declared],
                   planAmbient(RECT, lighting()).uniforms.map((u) => u.name));
});

test("the darkness is opaque, so the blend is a plain multiply", () => {
  /* MULTIPLY with a translucent source is src*dst + src*(1-dst.a) +
   * dst*(1-src.a) -- the extra terms lighten it back towards the
   * original and the slider stops meaning anything. */
  assert.match(AMBIENT_SKSL, /return vec4\(shade, 1\.0\);/);
});

test("the darkness and the lamps diff together", () => {
  // They are two halves of one effect, so they have to be added and
  // removed as one -- a floor dimmed with the lamps missing is a black
  // map, which is worse than no lighting at all.
  const opts = { lighting: lighting(), dpi: 150, segments: [] };
  const plan = [planAmbient(RECT, opts.lighting), ...planGlows([lamp()], opts)];
  const first = diffGlows(plan, new Map());
  assert.deepEqual(first.add.map((g) => g.of), ["ambient", "lamp-1"]);

  const off = diffGlows([], first.next);
  assert.deepEqual(off.remove.sort(), ["ambient", "lamp-1"]);
});
