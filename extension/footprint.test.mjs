/* The built area, from wall segments.
 *
 * Wanted so fog can cover a building's inside and leave the outdoors
 * clear. The shape is not in the file: Universal VTT gives wall
 * SEGMENTS with gaps where the doors and windows are, so the rooms are
 * not closed loops and cannot be traced directly.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseUvtt, toScene } from "./uvtt.mjs";
import { builtArea, footprintPolygons } from "./footprint.mjs";

const FIX = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const seg = (ax, ay, bx, by) => ({ a: { x: ax, y: ay }, b: { x: bx, y: by } });
const box = (x0, y0, x1, y1) => [
  seg(x0, y0, x1, y0), seg(x1, y0, x1, y1),
  seg(x1, y1, x0, y1), seg(x0, y1, x0, y0),
];

test("a closed box encloses its inside and nothing else", () => {
  const polys = footprintPolygons(box(300, 300, 900, 900), 150);
  assert.equal(polys.length, 1);
  const xs = polys[0].map((p) => p.x), ys = polys[0].map((p) => p.y);
  assert.ok(Math.min(...xs) <= 300 && Math.max(...xs) >= 900, JSON.stringify(polys[0]));
  assert.ok(Math.min(...ys) <= 300 && Math.max(...ys) >= 900);
  assert.equal(polys[0].length, 4, "a rectangle has four corners");
});

test("the corner the loop started at is not lost", () => {
  /* It was: the repeated closing point is its own predecessor, the turn
   * there measures zero, and the corner was simplified away -- a
   * rectangle came out with three corners. */
  const [poly] = footprintPolygons(box(0, 0, 600, 600), 150);
  const corners = new Set(poly.map((p) => `${Math.round(p.x)},${Math.round(p.y)}`));
  assert.equal(corners.size, 4, [...corners].join(" "));
});

test("an L-shaped building is not squared off into its bounding box", () => {
  // A bounding box would claim the notch; a real footprint does not.
  const L = [
    seg(0, 0, 900, 0), seg(900, 0, 900, 450), seg(900, 450, 450, 450),
    seg(450, 450, 450, 900), seg(450, 900, 0, 900), seg(0, 900, 0, 0),
  ];
  const area = builtArea(L, 150);
  const at = (x, y) => area.inside(Math.round((x - area.minX) / area.res),
                                   Math.round((y - area.minY) / area.res));
  assert.ok(at(200, 200), "inside the arm of the L");
  assert.ok(at(700, 200), "inside the other arm");
  assert.ok(!at(700, 700), "the notch is outdoors and must stay clear");
});

test("a doorway does not leak the outside in", () => {
  /* The reason door and window spans are drawn in as walls before the
   * flood: without them it escapes through every doorway and nothing is
   * ever inside. */
  const withGap = [
    seg(0, 0, 900, 0), seg(900, 0, 900, 900), seg(900, 900, 0, 900),
    seg(0, 900, 0, 600), seg(0, 300, 0, 0),           // a gap from 300 to 600
  ];
  const leaky = builtArea(withGap, 150);
  const sealed = builtArea([...withGap, seg(0, 300, 0, 600)], 150);
  const count = (a) => {
    let n = 0;
    for (let y = 0; y < a.h; y++) for (let x = 0; x < a.w; x++) if (a.inside(x, y)) n++;
    return n;
  };
  assert.ok(count(leaky) < count(sealed) / 2, "the gap must leak when unsealed");
  assert.ok(count(sealed) > 0);
});

test("the real cabin comes out as one building", () => {
  const doc = parseUvtt(
    readFileSync(join(FIX, "da-doors-and-windows_01.dd2vtt"), "utf8"));
  const s = toScene(doc, { dpi: 150 });
  const segs = [];
  for (const line of [...s.walls, ...s.objectWalls]) {
    for (let i = 0; i + 1 < line.length; i++) segs.push({ a: line[i], b: line[i + 1] });
  }
  for (const d of s.doors) segs.push({ a: d.points[0], b: d.points[d.points.length - 1] });
  const polys = footprintPolygons(segs, 150);
  assert.equal(polys.length, 1, "one cabin, one outline");
  assert.equal(polys[0].length, 4);
});

test("nothing to work from yields nothing, not a crash", () => {
  assert.deepEqual(footprintPolygons([], 150), []);
  assert.equal(builtArea([], 150), null);
  assert.equal(builtArea(box(0, 0, 100, 100), 0), null);
});

test("the outline is centred on the walls, not half a sample off them", () => {
  /* A sample at index x is CENTRED on minX + x*res, so tracing its
   * corners as x..x+1 drew every outline half a sample right and down --
   * visible on the map as fog offset from the building. */
  const [poly] = footprintPolygons(box(600, 600, 1200, 1200), 150);
  const xs = poly.map((p) => p.x), ys = poly.map((p) => p.y);
  const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
  const cy = (Math.min(...ys) + Math.max(...ys)) / 2;
  assert.ok(Math.abs(cx - 900) < 1, `centre x ${cx}, walls centre 900`);
  assert.ok(Math.abs(cy - 900) < 1, `centre y ${cy}, walls centre 900`);
});

/* ------------------------------------------------------------------ */
/* The outdoors                                                        */
/* ------------------------------------------------------------------ */
import { outdoorsPath } from "./footprint.mjs";

test("the outdoors is the map with the buildings as holes", () => {
  /* The shape that matters, and the one this got backwards at first.
   * With the scene's fog filled, a fog region is an area that has been
   * REVEALED -- the map starts covered and vision uncovers it. Fogging
   * the building fogs what is already fogged and reveals nothing;
   * revealing the outdoors leaves the rooms under dynamic fog for
   * tokens to explore. */
  const polys = footprintPolygons(box(600, 600, 1200, 1200), 150);
  const cmds = outdoorsPath(polys, { x: 0, y: 0, w: 3000, h: 2000 });
  assert.equal(cmds[0][0], 0, "starts with a move");
  assert.deepEqual(cmds[0].slice(1), [0, 0], "at the map's corner");
  // Two rings: the map's four corners, then the building's.
  const moves = cmds.filter((c) => c[0] === 0);
  assert.equal(moves.length, 2, "one ring for the map, one per building");
  assert.equal(cmds.length, 8, "four corners each");
});

test("more than one building each becomes its own hole", () => {
  const polys = [...footprintPolygons(box(300, 300, 600, 600), 150),
                 ...footprintPolygons(box(1500, 300, 1800, 600), 150)];
  const cmds = outdoorsPath(polys, { x: 0, y: 0, w: 3000, h: 2000 });
  assert.equal(cmds.filter((c) => c[0] === 0).length, 3);
});

test("nothing to reveal yields nothing, not a broken path", () => {
  assert.equal(outdoorsPath([], { x: 0, y: 0, w: 100, h: 100 }), null);
  const polys = footprintPolygons(box(0, 0, 300, 300), 150);
  assert.equal(outdoorsPath(polys, null), null);
  assert.equal(outdoorsPath(polys, { x: 0, y: 0, w: 0, h: 100 }), null);
});
