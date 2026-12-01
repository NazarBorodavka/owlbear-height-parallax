/* Parallax as a per-floor transform.
 *
 * The maths it has to agree with is lib/parallax.mjs, which the Phase 0
 * spike renders per pixel. These tests check that the cheap version --
 * one uniform scale per floor -- really is the same map, for the case it
 * claims: a flat floor, every point of it at one height.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { forwardProject } from "../lib/parallax.mjs";
import { defaultConfig } from "./config.mjs";
import {
  PARALLAX_BASE_KEY, parallaxScale, parallaxPlace, baseOf, planParallax,
} from "./parallax.mjs";

const MEMBER = "com.candlewickstudio.heightlayers/layerMember";
const near = (a, b, eps = 1e-9) =>
  assert.ok(Math.abs(a - b) <= eps, `${a} != ${b}`);

test("a uniform scale about the nadir IS the pinhole map, for a flat floor", () => {
  /* The claim the whole approach rests on. forwardProject is the exact
   * per-point formula the spike raymarches; for points sharing one
   * height it has to come out as one scale about the nadir. */
  const N = { x: 1200, y: 800 }, H = 12.5, h = 2.5;
  const k = parallaxScale(h, H);
  for (const q of [{ x: 0, y: 0 }, { x: 2000, y: 300 }, { x: 1200, y: 800 },
                   { x: -500, y: 2500 }]) {
    const exact = forwardProject(q, N, h, H);
    near(N.x + (q.x - N.x) * k, exact.x, 1e-9);
    near(N.y + (q.y - N.y) * k, exact.y, 1e-9);
  }
});

test("the scale factor is H/(H-h), and ground does not move", () => {
  assert.equal(parallaxScale(0, 12.5), 1);
  near(parallaxScale(2.5, 12.5), 1.25);
  near(parallaxScale(5, 12.5), 12.5 / 7.5);
  // A floor at or above the viewpoint is capped rather than infinite.
  assert.ok(Number.isFinite(parallaxScale(12.5, 12.5)));
  assert.ok(Number.isFinite(parallaxScale(1e6, 12.5)));
  assert.equal(parallaxScale(3, 0), 1, "no viewpoint, no parallax");
});

test("position and scale together move every point of the image", () => {
  // Whatever the image is anchored by: a point d from the anchor must
  // land where the pinhole map says it should.
  const base = { position: { x: 400, y: 400 }, scale: { x: 2, y: 2 } };
  const N = { x: 1000, y: 1000 };
  const k = 1.25;
  const out = parallaxPlace(base, N, k);
  const d = { x: 160, y: -80 };                 // a point inside the image
  const before = { x: base.position.x + d.x * base.scale.x,
                   y: base.position.y + d.y * base.scale.y };
  const after = { x: out.position.x + d.x * out.scale.x,
                  y: out.position.y + d.y * out.scale.y };
  near(after.x, N.x + (before.x - N.x) * k);
  near(after.y, N.y + (before.y - N.y) * k);
});

/* ------------------------------------------------------------------ */
const floors = () => {
  const c = defaultConfig();
  [0, 2.5, 5].forEach((h, i) => { c.layers[i].heightCells = h; });
  return c;
};
const art = (id, slot, over = {}) => ({
  id, layer: "MAP",
  position: { x: 0, y: 0 }, scale: { x: 1, y: 1 },
  metadata: { [MEMBER]: slot }, ...over,
});
const N = { x: 1000, y: 1000 };
const OPTS = { memberKey: MEMBER, viewpointCells: 12.5, enabled: true };

test("only items bound to a floor are moved", () => {
  const items = [art("f1", 1), { id: "token", position: { x: 5, y: 5 },
    scale: { x: 1, y: 1 }, metadata: {} }];
  const u = planParallax(floors(), items, N, OPTS);
  assert.deepEqual(u.map((x) => x.id), ["f1"]);
});

test("nothing the token tracker owns can ever be touched", () => {
  // HANDOFF 4.1. Membership is only ever set by this extension, on items
  // it placed, so a tracked token cannot be swept up by this.
  const tracked = { id: "goblin", position: { x: 700, y: 700 },
                    scale: { x: 1, y: 1 }, metadata: {
                      "com.physicaltokentracker/mapping": "ring-7" } };
  assert.deepEqual(planParallax(floors(), [tracked], N, OPTS), []);
});

test("the ground floor stays exactly where it is", () => {
  assert.deepEqual(planParallax(floors(), [art("g", 0)], N, OPTS), []);
});

test("an upper floor is pushed outward from the middle of the view", () => {
  const [u] = planParallax(floors(), [art("f1", 1)], N, OPTS);
  near(u.position.x, 1000 + (0 - 1000) * 1.25);
  near(u.scale.x, 1.25);
});

test("the untouched position is remembered, and reused thereafter", () => {
  /* Without this the next frame takes this frame's output as its input
   * and the floor walks off the map. */
  const moved = art("f1", 1, {
    position: { x: -250, y: -250 }, scale: { x: 1.25, y: 1.25 },
    metadata: { [MEMBER]: 1, [PARALLAX_BASE_KEY]:
      { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 } } },
  });
  assert.deepEqual(baseOf(moved).position, { x: 0, y: 0 });
  // Already in the right place for this nadir: nothing to do.
  assert.deepEqual(planParallax(floors(), [moved], N, OPTS), []);
  // Move the view and it follows, still from the original base.
  const [u] = planParallax(floors(), [moved], { x: 0, y: 0 }, OPTS);
  near(u.position.x, 0);
  assert.deepEqual(u.base.position, { x: 0, y: 0 });
});

test("switching it off puts every floor back exactly", () => {
  const moved = art("f1", 1, {
    position: { x: -250, y: -250 }, scale: { x: 1.25, y: 1.25 },
    metadata: { [MEMBER]: 1, [PARALLAX_BASE_KEY]:
      { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 } } },
  });
  const [u] = planParallax(floors(), [moved], N, { ...OPTS, enabled: false });
  assert.deepEqual(u.position, { x: 0, y: 0 });
  assert.deepEqual(u.scale, { x: 1, y: 1 });
});

test("a corrupt remembered base is ignored rather than propagated", () => {
  for (const bad of [null, {}, { position: { x: NaN, y: 0 }, scale: { x: 1, y: 1 } },
                     "nope", { position: { x: 1, y: 1 } }]) {
    const it = art("f1", 1, { metadata: { [MEMBER]: 1, [PARALLAX_BASE_KEY]: bad } });
    assert.deepEqual(baseOf(it).position, { x: 0, y: 0 }, JSON.stringify(bad));
  }
});
