/* Guards on lib/parallax.mjs, in the same plain `node --test` style the
 * sibling project's extension tests use (node:test + node:assert, no
 * dependencies, runnable with `node --test lib/`).
 *
 * Two of these are about more than arithmetic:
 *
 *  - the round-trip test is the only thing that catches a sign or
 *    off-by-one between the forward map (used in JS, to place a token's
 *    visual-offset child item) and the inverse map (used in the shader,
 *    to decide what a pixel shows). Those two live in different languages
 *    and cannot share code, so if they ever disagree the symptom is a
 *    token that sits next to the roof it is supposed to be standing on,
 *    with nothing in either implementation looking wrong on its own.
 *
 *  - the "spike copy matches" test checks that the GLSL transliteration
 *    inlined in phase0/index.html is still the same formula. The spike is
 *    a standalone file:// page by design (no server, so it can be opened
 *    from a USB stick on the projector laptop), which means it cannot
 *    import this module, which means the formulas are duplicated. This
 *    test is what stops the duplicate from silently drifting.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  forwardScale, forwardProject, inverseScale, heightAtScale,
  approxInverseScale, approxErrorAt,
} from "./parallax.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const near = (a, b, eps = 1e-9) =>
  assert.ok(Math.abs(a - b) <= eps, `${a} != ${b} (within ${eps})`);

test("ground level is never displaced and never remapped", () => {
  near(forwardScale(0, 2200), 0);
  near(inverseScale(0, 2200), 1);
  const q = { x: 123, y: -456 };
  const p = forwardProject(q, { x: 10, y: 20 }, 0, 2200);
  near(p.x, q.x); near(p.y, q.y);
});

test("forward displacement matches the handoff formula h*r/(H-h)", () => {
  // HANDOFF 6.4. 3 grid cells at 40mm/cell = 120mm of table-scale height,
  // 600mm out from the nadir, under a 2200mm ceiling projector.
  const N = { x: 0, y: 0 }, H = 2200, h = 120, r = 600;
  const p = forwardProject({ x: r, y: 0 }, N, h, H);
  near(p.x - r, h * r / (H - h), 1e-9);
  near(p.x - r, 34.6153846153846, 1e-12);
});

test("displacement is radially outward in both axes, not per-axis", () => {
  // A diagonal feature must move along its own radius from the nadir,
  // otherwise structure shears instead of lifting.
  const N = { x: 100, y: 100 }, H = 1000, h = 100;
  const q = { x: 400, y: 500 };
  const p = forwardProject(q, N, h, H);
  const before = Math.hypot(q.x - N.x, q.y - N.y);
  const after = Math.hypot(p.x - N.x, p.y - N.y);
  near(after / before, H / (H - h), 1e-12);
  // same direction
  near((p.x - N.x) * (q.y - N.y) - (p.y - N.y) * (q.x - N.x), 0, 1e-9);
});

test("inverse undoes forward for every height, distance and eye height", () => {
  for (const H of [500, 700, 1200, 2200, 5000]) {
    for (const h of [0, 12.5, 40, 120, 300]) {
      for (const r of [0, 1, 250, 900, 4000]) {
        const q = { x: r, y: r * 0.37 };
        const N = { x: -30, y: 15 };
        const p = forwardProject(q, N, h, H);
        const t = inverseScale(h, H);
        const back = { x: N.x + (p.x - N.x) * t, y: N.y + (p.y - N.y) * t };
        near(back.x, q.x, 1e-9);
        near(back.y, q.y, 1e-9);
      }
    }
  }
});

test("the ray parameter and the height it is at are consistent", () => {
  const H = 2200;
  for (const h of [0, 50, 120, 400]) near(heightAtScale(inverseScale(h, H), H), h, 1e-9);
  near(inverseScale(H, H), 0);          // eye height maps to the nadir
  near(heightAtScale(1, H), 0);         // t = 1 is the tabletop
});

test("a feature at or above eye height is clamped, not NaN or Infinity", () => {
  for (const h of [2200, 3000, 1e9]) {
    const p = forwardProject({ x: 500, y: 0 }, { x: 0, y: 0 }, h, 2200);
    assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y), `not finite for h=${h}`);
  }
  assert.ok(Number.isFinite(forwardScale(100, 0)));   // degenerate eye height
  near(inverseScale(100, 0), 1);
});

test("the small-h approximation errs by r*h^2/(H*(H+h))", () => {
  const H = 2200, h = 120, r = 600;
  near(Math.abs(inverseScale(h, H) - approxInverseScale(h, H)) * r,
       approxErrorAt(r, h, H), 1e-12);
  // Order of magnitude worth knowing before trusting it: under a ceiling
  // projector it is well under 2mm half a metre out...
  assert.ok(approxErrorAt(600, 120, 2200) < 2);
  // ...but the error grows ~quadratically as the pinhole drops toward a
  // real seated eye, which is the case that actually drives the look.
  assert.ok(approxErrorAt(600, 120, 700) > 12);
});

test("phase0's inlined GLSL copy of the formulas has not drifted", () => {
  const html = readFileSync(join(HERE, "..", "phase0", "index.html"), "utf8");
  const m = html.match(/\/\/ <<<PARALLAX-MATH>>>([\s\S]*?)\/\/ <<<\/PARALLAX-MATH>>>/);
  assert.ok(m, "phase0/index.html is missing its PARALLAX-MATH marker block");
  const glsl = m[1];
  // The three mappings, as they must appear in the shader. Whitespace is
  // normalised; the expressions are not.
  const norm = (s) => s.replace(/\s+/g, "");
  for (const expr of [
    "return(H-h)/H;",            // inverseScale
    "returnH*(1.0-t);",          // heightAtScale
    "returnH/(H+h);",            // approxInverseScale
  ]) {
    assert.ok(norm(glsl).includes(norm(expr)),
      `phase0 shader no longer contains ${expr.trim()}`);
  }
});
