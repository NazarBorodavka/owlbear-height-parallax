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
  geometrySegments, occludersFor, glowsFor, planGlows, diffGlows,
  GLOW_SKSL, MAX_OCCLUDERS, MAX_VIEWERS, MAX_TILE_DEPTH,
  viewersFor, poolIsSeen, segmentsInReach, segmentsForTile, tilesFor,
  pruneShadowed,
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

/* A token with vision, standing next to the lamp.
 *
 * Supplied to almost every test here because the default is that a lamp
 * lights nothing until somebody can see it -- the same rule Dynamic Fog
 * calls a secondary light. Without a viewer the honest answer to "what
 * does this lamp draw" is "nothing", which is correct and makes a poor
 * fixture for testing everything else. No radius: a lit area is visible
 * from any distance, so line of sight is the only test. */
const SEER = { x: 1100, y: 800 };
const seen = (over = {}) => ({ lighting: lighting(), dpi: 150, segments: [],
                               viewers: [SEER], ...over });

/* A lamp's pool normally needs one box; `one` is that box. Where a test
 * is about the tiling itself it calls glowsFor directly. */
const one = (marker, opts) => {
  const all = glowsFor(marker, opts);
  assert.ok(all.length <= 1, `expected a single tile, got ${all.length}`);
  return all[0] || null;
};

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
  // Two segments from the first polyline and nothing else. The open door
  // is a gap: a shadow lying across a doorway is exactly the artefact
  // that gives the whole thing away.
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

test("the cap is big enough for a real floor, which is the point", () => {
  /* IT WAS TWELVE, and that was "windows do not block the light".
   * When more than the cap are in reach the NEAREST win, which drops the
   * far ones -- which is exactly where the window on the opposite wall
   * of the room is. Measured against three real Dungeon Alchemist floors:
   * 13, 16 and 16 blocking segments on the whole floor, with up to
   * fifteen inside one lamp's radius. */
  assert.ok(MAX_OCCLUDERS >= 20,
            `a Dungeon Alchemist floor has ~16 segments; the cap is ${MAX_OCCLUDERS}`);
});

test("the glow is a box with the lamp at its middle", () => {
  const g = one(lamp(), seen());
  // A standalone effect draws a rectangle from its position, so the
  // position is the corner and the lamp is half a width in.
  assert.equal(g.width, 1200);
  assert.equal(g.height, 1200);
  assert.deepEqual(g.position, { x: 1000 - 600, y: 800 - 600 });
  assert.equal(g.of, "lamp-1");
});

test("a lamp with no usable position gets no glow", () => {
  const opts = seen();
  assert.equal(one(null, opts), null);
  assert.equal(one({ id: "x" }, opts), null);
  assert.equal(one({ id: "x", position: { x: NaN, y: 0 } }, opts), null);
});

test("the file's colour is used, and a scene tint overrides it", () => {
  const tintOf = (g) => g.uniforms.find((u) => u.name === "tint").value;
  const own = tintOf(one(lamp(), seen()));
  assert.ok(own.z < own.x, "the file's candle white is warm");
  const forced = tintOf(one(lamp(),
    seen({ lighting: lighting({ tint: "#0000ff" }) })));
  assert.deepEqual(forced, { x: 0, y: 0, z: 1 });
  // A lamp the file gave no colour still lights, warmly.
  const none = tintOf(one(lamp({ color: null }), seen()));
  assert.ok(none.x > none.z);
});

test("switching shadows off stops the lamp casting, not the walls existing", () => {
  /* Two features want the same segments: the lamp's own shadows, and the
   * test for whether anyone can see the pixel. Switching the first off
   * used to withhold the walls, which silently blinded the second. */
  const segs = [[{ x: 1000, y: 0 }, { x: 1000, y: 2000 }]];
  const u = (sh, name) => one(lamp(),
    seen({ lighting: lighting({ shadows: sh }), segments: segs }))
    .uniforms.find((x) => x.name === name).value;
  assert.equal(u(true, "segCount"), 1);
  assert.equal(u(false, "segCount"), 1, "the walls are still sent");
  assert.equal(u(true, "castShadows"), 1);
  assert.equal(u(false, "castShadows"), 0, "the lamp just stops casting");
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
  const passed = new Set(one(lamp(), seen()).uniforms.map((u) => u.name));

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
  const g = one(lamp(), seen());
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
  assert.deepEqual(planGlows([lamp()],
    seen({ lighting: lighting({ glow: false }) })), []);
  assert.equal(planGlows([lamp()], seen()).length, 1);
  assert.equal(defaultConfig().lighting.glow, false,
               "an import must not change how the table looks unasked");
});

test("an unchanged scene is an empty diff", () => {
  const opts = seen();
  const plan = planGlows([lamp()], opts);
  const first = diffGlows(plan, new Map());
  assert.deepEqual(first.add.map((g) => g.of), ["lamp-1"]);
  assert.deepEqual(first.remove, []);
  assert.deepEqual(first.update, []);

  // The hot path: the scene emits a change for every token drag, and a
  // lamp that did not move must cost nothing.
  const again = diffGlows(planGlows([lamp()], opts), first.next);
  assert.deepEqual(again.add, []);
  assert.deepEqual(again.remove, []);
  assert.deepEqual(again.update, []);
});

test("a lamp that moved is rebuilt, and one that left is removed", () => {
  const opts = seen();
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
  // the geometry, and the shadows have to follow it. The box does not
  // move, so it is an in-place update rather than a rebuild.
  const open = diffGlows(planGlows([lamp()], seen()), new Map());
  const walled = diffGlows(planGlows([lamp()], seen({
    segments: [[{ x: 1000, y: 700 }, { x: 1400, y: 700 }]],
  })), open.next);
  assert.deepEqual(walled.update.map((g) => g.of), ["lamp-1"]);
  assert.deepEqual(walled.add, []);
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
  const opts = seen();
  const plan = [planAmbient(RECT, opts.lighting), ...planGlows([lamp()], opts)];
  const first = diffGlows(plan, new Map());
  assert.deepEqual(first.add.map((g) => g.of), ["ambient", "lamp-1"]);

  const off = diffGlows([], first.next);
  assert.deepEqual(off.remove.sort(), ["ambient", "lamp-1"]);
});

/* ------------------------------------------------------------------ */
/* Only light what somebody can see                                    */
/* ------------------------------------------------------------------ */
/* The complaint: "the lights also light up stuff that isnt viewed by the
 * player even if its in fog". A lamp lit its room whether or not any
 * token had ever been there, so an unexplored building glowed room by
 * room through the fog and gave away its own floor plan. */

test("a lamp nobody can see is not drawn at all", () => {
  // Not drawn and masked to nothing -- not drawn. An unexplored building
  // costs no shader time, which is what makes the per-pixel masking
  // affordable in the rooms that are lit.
  assert.equal(one(lamp(), seen({ viewers: [] })), null);
  // A wall right across the lamp, with the only viewer behind it.
  assert.equal(one(lamp(), seen({
    viewers: [{ x: 1000, y: 3000 }],
    segments: [[{ x: -5000, y: 1500 }, { x: 5000, y: 1500 }]],
  })), null, "a wall between them is a lamp nobody can see");
});

test("distance is not a reason to go out", () => {
  /* The correction. A token's vision range governs what it REVEALS in
   * the dark; a lit area is visible from any distance as long as nothing
   * stands in the way. Reading the range meant a lamp two rooms down a
   * clear corridor went out, which is not how seeing a light works. */
  assert.ok(one(lamp(), seen({ viewers: [{ x: 90000, y: 800 }] })),
            "a viewer right across the map still sees it");
  assert.equal(viewersFor({ x: 0, y: 0 }, 100,
    [{ x: 1e6, y: 0 }]).length, 1, "and is kept, not filtered out");
});

test("a pool is seen if ANY of it is, not only its centre", () => {
  /* A sconce round the corner of a doorway lights the corridor you are
   * standing in. Gating on the lamp itself would switch that off. */
  const centre = { x: 1000, y: 800 };
  const looker = [{ x: 1000, y: 3000 }];
  // A short wall between the two: the rays to the sides of the pool go
  // around it, so part of the light is in view and the lamp is drawn.
  const partial = [[{ x: 950, y: 2000 }, { x: 1050, y: 2000 }]];
  assert.equal(poolIsSeen(centre, 600, looker, partial), true);
  // A wall right across, with the whole pool behind it.
  const full = [[{ x: -5000, y: 2000 }, { x: 5000, y: 2000 }]];
  assert.equal(poolIsSeen(centre, 600, looker, full), false);
  assert.equal(poolIsSeen(centre, 600, [], []), false, "nobody looking");
});

test("switching the rule off lights every lamp again", () => {
  const g = one(lamp(), seen({
    lighting: lighting({ seenOnly: false }), viewers: [],
  }));
  assert.ok(g, "no viewer is needed");
  // The shader reads zero viewers as "fully seen", so turning the setting
  // off needs no second code path anywhere.
  assert.equal(g.uniforms.find((u) => u.name === "viewerCount").value, 0);
});

test("viewers arrive in the box's coordinates, nearest first", () => {
  const near = { x: 1000, y: 800 };
  const far = { x: 1300, y: 800 };
  const v = viewersFor({ x: 1000, y: 800 }, 600, [far, near]);
  assert.equal(v[0].x, 600, "the lamp's own position, box-local");
  assert.ok(v[0].x < v[1].x, "nearest first");
});

test("a whole party fits, and every slot is passed", () => {
  // Seven is a table. Past that the nearest seven win.
  assert.equal(MAX_VIEWERS, 7);
  const many = Array.from({ length: 12 }, (_, i) => ({ x: 1000 + i, y: 800 }));
  assert.equal(viewersFor({ x: 1000, y: 800 }, 600, many).length, MAX_VIEWERS);
  // Every slot is still passed, used or not, or the shader reads an
  // unset uniform and the lamp silently goes black.
  const g = one(lamp(), seen({ viewers: many }));
  for (let i = 0; i < MAX_VIEWERS; i++) {
    assert.ok(g.uniforms.find((u) => u.name === `viewer${i}`), `viewer${i}`);
  }
  assert.equal(g.uniforms.find((u) => u.name === "viewerCount").value, 7);
});

test("a viewer with no usable position is ignored, not treated as blind", () => {
  for (const bad of [NaN, undefined, null]) {
    assert.deepEqual(viewersFor({ x: 0, y: 0 }, 100,
      [{ x: bad, y: 0 }]), [], JSON.stringify(bad));
  }
});

test("a token walking past a lamp is an update, not a rebuild", () => {
  /* The hot path, and the reason diffGlows separates the two. A drag
   * emits a change per frame; the lamp has not moved, so its box has
   * not, and only the viewer numbers have. Tearing down and rebuilding a
   * dozen shaders to express that would be absurd. */
  const first = diffGlows(planGlows([lamp()], seen()), new Map());
  const moved = diffGlows(planGlows([lamp()], seen({
    viewers: [{ x: SEER.x + 40, y: SEER.y }],
  })), first.next);
  assert.deepEqual(moved.update.map((g) => g.of), ["lamp-1"]);
  assert.deepEqual(moved.add, []);
  assert.deepEqual(moved.remove, []);
});

test("a token walking out of range removes the glow", () => {
  const first = diffGlows(planGlows([lamp()], seen()), new Map());
  const gone = diffGlows(planGlows([lamp()], seen({ viewers: [] })), first.next);
  assert.deepEqual(gone.remove, ["lamp-1"]);
  assert.deepEqual(gone.add, []);
});

/* ------------------------------------------------------------------ */
/* Windows                                                             */
/* ------------------------------------------------------------------ */

test("a window stops light by default, and lets it through when told", () => {
  /* Whether a window stops light is a CHOICE, not a fact, so the setting
   * decides it outright rather than reading the `blocks` flag -- that
   * flag is about SIGHT, and Smoke wants a window to block sight, which
   * meant a window always blocked the glow with no way to say otherwise. */
  const geo = [{ kind: "window", blocks: true, p: [0, 0, 100, 0] }];
  assert.equal(geometrySegments(geo).length, 1, "blocking is the default");
  assert.equal(geometrySegments(geo, { windowsBlockLight: false }).length, 0);
  // Even a window an older import recorded as non-blocking obeys the
  // setting, so the toggle is the whole answer rather than half of it.
  const old = [{ kind: "window", blocks: false, p: [0, 0, 100, 0] }];
  assert.equal(geometrySegments(old, { windowsBlockLight: true }).length, 1);
});

test("an open doorway always lets light through", () => {
  // A shadow lying across a doorway is the artefact that gives the whole
  // thing away, and a door standing open is a gap.
  const door = [{ kind: "door", blocks: false, p: [0, 0, 100, 0] }];
  for (const w of [true, false]) {
    assert.equal(geometrySegments(door, { windowsBlockLight: w }).length, 0, `${w}`);
  }
  // A closed one is a wall.
  assert.equal(geometrySegments(
    [{ kind: "door", blocks: true, p: [0, 0, 100, 0] }]).length, 1);
});

/* ------------------------------------------------------------------ */
/* The falloff                                                         */
/* ------------------------------------------------------------------ */

test("the falloff has no plateau and no clamp", () => {
  /* Both of those read as an edge rather than as light falling off. The
   * falloff was a smoothstep, which is flat at BOTH ends, so the middle
   * of the pool sat at full brightness and the whole gradient was
   * squeezed into a ring around it; and the result was then hard-clamped
   * at 1.0, so a bright lamp had a flat white disc in it with a visible
   * rim where it came off the limit -- which the flicker made breathe. */
  assert.doesNotMatch(GLOW_SKSL, /fall \* \(3\.0 - 2\.0 \* fall\)/,
                      "the smoothstep plateau is gone");
  assert.match(GLOW_SKSL, /fall = fall \* fall;/);
  assert.doesNotMatch(GLOW_SKSL, /clamp\(brightness/, "the hard clamp is gone");
  assert.match(GLOW_SKSL, /1\.0 - exp\(-1\.6 \* x\)/, "a soft knee instead");
});

test("the shader still declares exactly what a glow passes, viewers included", () => {
  const declared = new Set(
    [...GLOW_SKSL.matchAll(/uniform\s+\w+\s+(\w+)\s*;/g)].map((m) => m[1]));
  declared.delete("size"); declared.delete("time");
  const passed = new Set(one(lamp(), seen()).uniforms.map((u) => u.name));
  assert.deepEqual([...declared].sort(), [...passed].sort());
});

/* ------------------------------------------------------------------ */
/* Tiling: why the occluder cap stops being a limit                    */
/* ------------------------------------------------------------------ */
/* The cap cannot be removed. The SDK's Uniform value is a number, a
 * Vector2, a Vector3 or a Matrix -- no array form -- so the occluders
 * cannot be a list the shader loops over, and even if they could, the
 * binding constraint is how many are TESTED per pixel per frame, not how
 * many can be passed.
 *
 * What can be done is to stop one shader carrying every wall in the
 * room. A wall only shadows a pixel if it stands between the lamp and
 * that pixel, so a pool covered by four boxes needs only a quarter of
 * the walls in each. */

const ring = (n, r0 = 300, r1 = 420, cx = 1000, cy = 800) =>
  Array.from({ length: n }, (_, i) => {
    const a = (i / n) * Math.PI * 2;
    return [{ x: cx + Math.cos(a) * r0, y: cy + Math.sin(a) * r0 },
            { x: cx + Math.cos(a) * r1, y: cy + Math.sin(a) * r1 }];
  });

test("a lamp with few walls round it is still one box", () => {
  // The common case must not pay for the uncommon one.
  const g = glowsFor(lamp(), seen({ segments: ring(6) }));
  assert.equal(g.length, 1);
  assert.equal(g[0].of, "lamp-1", "and keeps the plain key");
});

test("a lamp with more walls than a shader holds is split, losing none", () => {
  const g = glowsFor(lamp(), seen({ segments: ring(40) }));
  assert.ok(g.length > 1, `expected tiles, got ${g.length}`);
  assert.equal(g.reduce((n, t) => n + t.dropped, 0), 0, "nothing dropped");
  for (const t of g) {
    const n = t.uniforms.find((u) => u.name === "segCount").value;
    assert.ok(n <= MAX_OCCLUDERS, `a tile carries ${n}`);
  }
  // Tiles are keyed separately, so each is added and updated on its own.
  assert.equal(new Set(g.map((t) => t.of)).size, g.length);
  assert.ok(g.every((t) => t.lamp === "lamp-1"), "but all report one lamp");
});

test("the tiles cover the pool exactly once", () => {
  // A gap would be an unlit wedge; an overlap would be double-bright,
  // since each tile SCREENs its own contribution onto the floor.
  const g = glowsFor(lamp(), seen({ segments: ring(40) }));
  const area = g.reduce((n, t) => n + t.width * t.height, 0);
  assert.equal(area, 1200 * 1200, "the whole box, no more and no less");
  const xs = new Set(g.map((t) => t.position.x));
  const ys = new Set(g.map((t) => t.position.y));
  assert.equal(xs.size * ys.size, g.length, "a clean grid");
});

test("every tile knows where the flame is relative to itself", () => {
  /* The uniform that makes tiling possible at all. It used to be
   * size*0.5 -- the middle of the box -- which forced one box per lamp
   * and therefore forced every wall in the room into one shader. */
  const g = glowsFor(lamp(), seen({ segments: ring(40) }));
  for (const t of g) {
    const l = t.uniforms.find((u) => u.name === "lamp").value;
    assert.equal(t.position.x + l.x, 1000, JSON.stringify(t.position));
    assert.equal(t.position.y + l.y, 800);
    // The reach is the LAMP's, not the tile's: the falloff has to be
    // continuous across a boundary.
    assert.equal(t.uniforms.find((u) => u.name === "reach").value, 600);
  }
  assert.match(GLOW_SKSL, /vec2 c = lamp;/);
  assert.match(GLOW_SKSL, /float R = reach;/);
});

test("a split pool flickers as one flame", () => {
  // Seeded per lamp, not per tile, or the halves of one pool would
  // breathe out of step and the seam would show.
  const g = glowsFor(lamp(), seen({ segments: ring(40) }));
  const seeds = new Set(g.map((t) =>
    t.uniforms.find((u) => u.name === "seed").value));
  assert.equal(seeds.size, 1);
});

test("viewers are moved into each tile's own coordinates", () => {
  const g = glowsFor(lamp(), seen({ segments: ring(40) }));
  for (const t of g) {
    const v = t.uniforms.find((u) => u.name === "viewer0").value;
    assert.equal(t.position.x + v.x, SEER.x, JSON.stringify(t.position));
    assert.equal(t.position.y + v.y, SEER.y);
  }
});

test("a tile keeps every wall that could shadow it, and no more", () => {
  /* Conservative on purpose. A cull that was merely nearly right would
   * show as a shadow stepping across a tile boundary. */
  const lampAt = { x: 0, y: 0 };
  const tile = { x: 100, y: 100, width: 100, height: 100 };
  // Between the lamp and the tile.
  const between = [{ x: 50, y: 50 }, { x: 60, y: 60 }];
  // Off to one side, outside the wedge entirely.
  const aside = [{ x: 150, y: 50 }, { x: 150, y: 60 }];
  const kept = segmentsForTile(lampAt, tile, [between, aside], 0);
  assert.equal(kept.length, 1);
  assert.deepEqual(kept[0], between);
});

test("subdivision stops rather than running away", () => {
  /* A lamp standing in a forest of furniture occluders would otherwise
   * split forever. At the floor of the recursion the nearest win, which
   * is the old behaviour -- and the count is reported, because a dropped
   * wall is a shadow that should be there and is not. */
  const dense = ring(400, 10, 600);
  const tiles = tilesFor({ x: 1000, y: 800 },
    { x: 400, y: 200, width: 1200, height: 1200 }, dense);
  assert.ok(tiles.length <= 4 ** MAX_TILE_DEPTH, `${tiles.length} tiles`);
  assert.ok(tiles.some((t) => t.dropped > 0), "and says so when it gives up");

  const g = glowsFor(lamp(), seen({ segments: dense }));
  assert.ok(g.every((t) =>
    t.uniforms.find((u) => u.name === "segCount").value <= MAX_OCCLUDERS),
    "the per-pixel cost is bounded whatever the map does");
});

test("segmentsInReach is uncapped, because the cap belongs to a tile", () => {
  const many = ring(40);
  assert.equal(segmentsInReach({ x: 1000, y: 800 }, 600, many).length, 40);
  // ...and is still a reach filter: a wall across the map is not in it.
  assert.equal(segmentsInReach({ x: 1000, y: 800 }, 600,
    [[{ x: 90000, y: 0 }, { x: 90000, y: 10 }]]).length, 0);
});

/* ------------------------------------------------------------------ */
/* Why a crowded room is cheap                                         */
/* ------------------------------------------------------------------ */
/* The question that prompted this: twenty walls is fine for a test map,
 * but what about a big one, and is there no way to do it without a limit?
 *
 * The limit cannot go -- no array uniforms, and per-pixel work has to be
 * bounded whatever the map does. But it stops mattering, because the
 * number of walls that can AFFECT a lamp is not the number in the room,
 * it is the number of distinct directions out of the lamp they block.
 * Shadow is idempotent: once a direction is blocked, a wall further
 * along it changes nothing. */

test("a wall already in another's shadow is dropped, exactly", () => {
  const lampAt = { x: 0, y: 0 };
  const near = [{ x: 100, y: -100 }, { x: 100, y: 100 }];
  // Directly behind it, subtending a narrower angle: it can never cast.
  const behind = [{ x: 400, y: -50 }, { x: 400, y: 50 }];
  assert.deepEqual(pruneShadowed(lampAt, [near, behind]), [near]);
  // Nearest first, whichever order they arrive in.
  assert.deepEqual(pruneShadowed(lampAt, [behind, near]), [near]);
});

test("a wall off to one side is kept, however far away", () => {
  const lampAt = { x: 0, y: 0 };
  const near = [{ x: 100, y: -100 }, { x: 100, y: 100 }];
  const aside = [{ x: -400, y: -50 }, { x: -400, y: 50 }];   // behind us
  assert.equal(pruneShadowed(lampAt, [near, aside]).length, 2);
});

test("a span across the back of the circle is not mistaken for a wide one", () => {
  /* atan2 wraps at the back, so a wall straddling it reads as spanning
   * almost the whole circle unless that is handled -- and a wall that
   * appears to block every direction would prune the entire room. */
  const lampAt = { x: 0, y: 0 };
  const straddle = [{ x: -100, y: -10 }, { x: -100, y: 10 }];
  const elsewhere = [{ x: 100, y: -10 }, { x: 100, y: 10 }];
  assert.equal(pruneShadowed(lampAt, [straddle, elsewhere]).length, 2,
               "one behind must not swallow one in front");
});

test("density makes a lamp CHEAPER, which is the whole answer", () => {
  /* Not a performance micro-benchmark -- a statement about the geometry.
   * A thousand segments scattered round a lamp block only a handful of
   * distinct directions, because they are all behind each other. */
  let seed = 1;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const scatter = (n) => Array.from({ length: n }, () => {
    const a = rnd() * Math.PI * 2, r = rnd() * 1400;
    const x = 2000 + Math.cos(a) * r, y = 2000 + Math.sin(a) * r;
    return [{ x, y }, { x: x + rnd() * 120 - 60, y: y + rnd() * 120 - 60 }];
  });
  const at = { x: 2000, y: 2000 };
  const mattering = (n) => pruneShadowed(at, scatter(n)).length;
  const dense = mattering(1000);
  assert.ok(dense <= MAX_OCCLUDERS,
            `1000 segments left ${dense} that can matter`);
  // And a lamp in that mess needs no tiling and drops nothing.
  const g = glowsFor(lamp(), seen({
    viewers: [], lighting: lighting({ seenOnly: false }),
    segments: scatter(1000).map(([a, b]) => [
      { x: a.x - 1000, y: a.y - 1200 }, { x: b.x - 1000, y: b.y - 1200 }]),
  }));
  assert.equal(g.reduce((n, t) => n + t.dropped, 0), 0);
  assert.ok(g.every((t) =>
    t.uniforms.find((u) => u.name === "segCount").value <= MAX_OCCLUDERS));
});

test("pruning does not change what a sparse room looks like", () => {
  // The cull is exact, so a room with room to spare is untouched by it.
  const sparse = ring(8);
  assert.equal(pruneShadowed({ x: 1000, y: 800 }, sparse).length, 8);
});
