/* Tests for the Dungeon Alchemist / Universal VTT import.
 *
 * The fixture below mirrors a real export's shape exactly (checked
 * against the published schema and uvtt2fgu's sample map): coordinates in
 * grid cells in the SOURCE map's space, a non-zero map_origin that must
 * be subtracted, and AARRGGBB light colours.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  UvttError, floorIndexFromName, parseUvtt, toScene, countSegments,
  planImport, imageMime, SHADER_SEGMENT_BUDGET,
} from "./uvtt.mjs";

const sample = (over = {}) => ({
  format: 0.3,
  resolution: {
    map_origin: { x: 2, y: 1 },
    map_size: { x: 10, y: 10 },
    pixels_per_grid: 256,
  },
  line_of_sight: [
    [{ x: 7, y: 2 }, { x: 7, y: 2.5 }],
    [{ x: 7, y: 3.5 }, { x: 7, y: 8.619141 }, { x: 9, y: 8.619141 }],
  ],
  objects_line_of_sight: [[{ x: 4, y: 4 }, { x: 4.5, y: 4 }]],
  portals: [{
    position: { x: 7, y: 3 },
    bounds: [{ x: 7, y: 2.5 }, { x: 7, y: 3.5 }],
    rotation: 1.570796, closed: true, freestanding: false,
  }],
  environment: { baked_lighting: true, ambient_light: "ffffffff" },
  lights: [{
    position: { x: 8.570312, y: 9 }, range: 5, intensity: 1,
    color: "ffeccd8b", shadows: true,
  }],
  image: "iVBORw0KGgo=",
  ...over,
});

test("floor index comes from the filename, both export generations", () => {
  assert.deepEqual(floorIndexFromName("Tavern_00.dd2vtt"),
                   { base: "Tavern", index: 0, explicit: true });
  assert.deepEqual(floorIndexFromName("Tavern_02.json"),
                   { base: "Tavern", index: 2, explicit: true });
  // Older Dungeon Alchemist builds wrote MapName-_NN.
  assert.deepEqual(floorIndexFromName("Tavern-_03.webp"),
                   { base: "Tavern", index: 3, explicit: true });
  // A single-floor export has no suffix and is simply the ground floor.
  assert.deepEqual(floorIndexFromName("Tavern.dd2vtt"),
                   { base: "Tavern", index: 0, explicit: false });
  // A name that merely ends in digits is not a floor number.
  assert.equal(floorIndexFromName("Dungeon Level 3.dd2vtt").explicit, false);
});

test("a real-shaped export parses into walls, portals and lights", () => {
  const d = parseUvtt(JSON.stringify(sample()), "Tavern_00.dd2vtt");
  assert.equal(d.format, 0.3);
  assert.deepEqual(d.origin, { x: 2, y: 1 });
  assert.deepEqual(d.sizeCells, { x: 10, y: 10 });
  assert.equal(d.pixelsPerGrid, 256);
  assert.equal(d.walls.length, 2);
  assert.equal(countSegments(d.walls), 3, "a 3-point polyline is 2 segments");
  assert.equal(d.objectWalls.length, 1, "furniture occluders stay separate");
  assert.equal(d.portals.length, 1);
  assert.equal(d.lights.length, 1);
  assert.equal(d.lights[0].color, "ffeccd8b");
  assert.equal(d.image, "iVBORw0KGgo=", "the artwork is kept, not reduced to a flag");
});

test("map_origin is subtracted, which is the whole alignment question", () => {
  // The failure this prevents: every wall imported two cells right and one
  // cell down, with nothing on screen to say why.
  const d = parseUvtt(sample(), "f_00.dd2vtt");
  const s = toScene(d, { dpi: 150 });
  // Source (7, 2) with origin (2, 1) is (5, 1) cells into the image.
  assert.deepEqual(s.walls[0][0], { x: 750, y: 150 });
  assert.deepEqual(s.lights[0].position,
                   { x: (8.570312 - 2) * 150, y: (9 - 1) * 150 });
  assert.equal(s.lights[0].rangeScene, 750);
  assert.deepEqual(s.sizeScene, { x: 1500, y: 1500 });
});

test("the grid size comes from the scene, not from a hardcoded 150", () => {
  const d = parseUvtt(sample());
  assert.deepEqual(toScene(d, { dpi: 300 }).walls[0][0], { x: 1500, y: 300 });
  // And the map can be dropped anywhere the GM likes.
  assert.deepEqual(toScene(d, { dpi: 150, offset: { x: 1000, y: -500 } }).walls[0][0],
                   { x: 1750, y: -350 });
  assert.throws(() => toScene(d, { dpi: 0 }), UvttError);
});

test("y is not flipped: image and Owlbear both run y downward", () => {
  const d = parseUvtt(sample());
  const s = toScene(d, { dpi: 150 });
  // Source y 2 -> 3.5 must stay increasing in scene space.
  assert.ok(s.walls[1][0].y > s.walls[0][0].y);
});

test("bad files fail with a message a GM can act on, not a stack trace", () => {
  assert.throws(() => parseUvtt("not json", "x.dd2vtt"),
                (e) => e instanceof UvttError && /not valid JSON/.test(e.message));
  assert.throws(() => parseUvtt("{}", "x.dd2vtt"),
                (e) => /not a Universal VTT export/.test(e.message));
  assert.throws(() => parseUvtt(JSON.stringify(sample({
    resolution: { map_origin: { x: 0, y: 0 }, map_size: { x: 0, y: 5 } },
  }))), (e) => /empty map/.test(e.message));
});

test("degenerate and missing geometry is dropped, not fatal", () => {
  const d = parseUvtt(sample({
    line_of_sight: [[{ x: 1, y: 1 }], [], [{ x: 1, y: 1 }, { x: 2, y: 2 }],
                    [{ x: 1, y: "a" }, { x: 2, y: 2 }]],
    objects_line_of_sight: undefined,
    portals: undefined,
    lights: undefined,
  }));
  assert.equal(d.walls.length, 1, "only the real two-point line survives");
  assert.deepEqual(d.objectWalls, []);
  assert.deepEqual(d.portals, []);
  assert.deepEqual(d.lights, []);
  assert.ok(d.image);
});

/* ------------------------------------------------------------------ */
/* Planning a multi-floor import                                       */
/* ------------------------------------------------------------------ */
const files = (n, over = {}) => Array.from({ length: n }, (_, i) => ({
  name: `Tavern_0${i}.dd2vtt`,
  doc: parseUvtt(sample(over), `Tavern_0${i}.dd2vtt`),
}));

test("floors become layers at derived heights, in order", () => {
  const { floors, warnings } = planImport(files(3), { storeyHeightCells: 3 });
  assert.deepEqual(floors.map((f) => f.index), [0, 1, 2]);
  assert.deepEqual(floors.map((f) => f.heightCells), [0, 3, 6]);
  assert.deepEqual(floors.map((f) => f.label),
                   ["Ground floor", "Floor 1", "Floor 2"]);
  assert.deepEqual(warnings, []);
});

test("files arrive in any order and still stack correctly", () => {
  const shuffled = [files(3)[2], files(3)[0], files(3)[1]];
  assert.deepEqual(planImport(shuffled).floors.map((f) => f.index), [0, 1, 2]);
});

test("the storey height is the one knob, and it snaps to 0.5", () => {
  assert.deepEqual(planImport(files(3), { storeyHeightCells: 1.5 })
                   .floors.map((f) => f.heightCells), [0, 1.5, 3]);
  assert.deepEqual(planImport(files(3), { storeyHeightCells: 0.5 })
                   .floors.map((f) => f.heightCells), [0, 0.5, 1]);
});

test("more floors than slots is reported, not silently truncated", () => {
  const { floors, skipped, warnings } = planImport(files(7), { slots: 5 });
  assert.equal(floors.length, 5);
  assert.equal(skipped.length, 2);
  assert.ok(warnings.some((w) => /only 5 layer slots/.test(w)));
});

test("floors too tall for the projector height are flagged", () => {
  // The Phase 0 finding, applied: at a 50cm projector the usable ceiling
  // is about 5 cells, so a third storey at 3 cells each cannot be shown.
  const { warnings } = planImport(files(3), { storeyHeightCells: 3, maxHeightCells: 5 });
  assert.ok(warnings.some((w) => /higher than this projector height/.test(w)));
  assert.deepEqual(planImport(files(3), { storeyHeightCells: 3, maxHeightCells: 5 })
                   .floors.map((f) => f.tooTall), [false, false, true]);
});

test("misaligned floors are caught before they are stacked", () => {
  const a = { name: "A_00.dd2vtt", doc: parseUvtt(sample()) };
  const b = {
    name: "A_01.dd2vtt",
    doc: parseUvtt(sample({
      resolution: { map_origin: { x: 5, y: 5 }, map_size: { x: 10, y: 10 },
                    pixels_per_grid: 256 },
    })),
  };
  const { warnings } = planImport([a, b]);
  assert.ok(warnings.some((w) => /will not line up/.test(w)));
});

test("files from two different maps are caught", () => {
  const { warnings } = planImport([
    { name: "Tavern_00.dd2vtt", doc: parseUvtt(sample()) },
    { name: "Keep_01.dd2vtt", doc: parseUvtt(sample()) },
  ]);
  assert.ok(warnings.some((w) => /2 different maps/.test(w)));
});

test("a floor with more walls than the shader can take is flagged", () => {
  const many = Array.from({ length: SHADER_SEGMENT_BUDGET + 10 },
                          (_, i) => [{ x: i, y: 0 }, { x: i, y: 1 }]);
  const { floors, warnings } = planImport([{
    name: "Big_00.dd2vtt", doc: parseUvtt(sample({ line_of_sight: many })),
  }]);
  assert.equal(floors[0].overBudget, true);
  assert.equal(floors[0].wallSegments, SHADER_SEGMENT_BUDGET + 10);
  assert.ok(warnings.some((w) => /parallax shader can take/.test(w)));
});

test("an export made with walls turned off says so", () => {
  const { warnings } = planImport([{
    name: "Empty_00.dd2vtt",
    doc: parseUvtt(sample({ line_of_sight: [], objects_line_of_sight: [],
                            portals: [] })),
  }]);
  assert.ok(warnings.some((w) => /No walls or doors were found/.test(w)),
            warnings.join(" | "));
});

/* ------------------------------------------------------------------ */
/* Doors, and the artwork inside the file                              */
/* ------------------------------------------------------------------ */

test("portals become door segments, blocking only when closed", () => {
  /* Dungeon Alchemist does not wall a doorway: it leaves a GAP in
   * line_of_sight and describes the gap as a portal. Verified against a
   * real three-floor export, where not one of the 16 portals coincided
   * with or sat on a wall segment. So ignoring portals leaves every door
   * permanently open. */
  const d = parseUvtt(sample({
    portals: [
      { bounds: [{ x: 7, y: 2.5 }, { x: 7, y: 3.5 }], closed: true },
      { bounds: [{ x: 9, y: 2.5 }, { x: 9, y: 3.5 }], closed: false },
    ],
  }));
  const s = toScene(d, { dpi: 150 });
  assert.equal(s.doors.length, 2);
  assert.equal(s.doors[0].blocking, true, "a closed door blocks sight");
  assert.equal(s.doors[1].blocking, false, "an open one does not");
  // And they are placed by the same map_origin rule as the walls.
  assert.deepEqual(s.doors[0].points[0], { x: 750, y: 225 });
});

test("a floor with artwork but no geometry is normal, not a failure", () => {
  // The top storey of a real export is exactly this: a roof, with no
  // walls, doors or lights at all.
  const roof = parseUvtt(sample({ line_of_sight: [], objects_line_of_sight: [],
                                  portals: [], lights: [] }));
  const ground = parseUvtt(sample());
  const { floors, warnings } = planImport([
    { name: "M_00.dd2vtt", doc: ground },
    { name: "M_01.dd2vtt", doc: roof },
  ]);
  assert.equal(floors[1].wallSegments, 0);
  assert.equal(floors[1].hasImage, true);
  assert.ok(warnings.some((w) => /normal for a roof storey/.test(w)),
            warnings.join(" | "));
  assert.ok(!warnings.some((w) => /No walls or doors were found/.test(w)));
});

test("the image type is sniffed from its bytes, not assumed", () => {
  // Real Dungeon Alchemist exports are JPEG; Dungeondraft writes PNG.
  assert.equal(imageMime("/9j/4AAQSkZJRgAB"), "image/jpeg");
  assert.equal(imageMime("iVBORw0KGgoAAAANS"), "image/png");
  assert.equal(imageMime("UklGRiQAAABXRUJQ"), "image/webp");
  assert.equal(imageMime(""), null);
  assert.equal(imageMime(null), null);
});

test("the resolution of the embedded image is carried through", () => {
  // It decides the dpi the artwork is uploaded at. Real exports are 150
  // pixels per cell, which matches Owlbear's default but is not
  // guaranteed to.
  const { floors } = planImport([
    { name: "M_00.dd2vtt", doc: parseUvtt(sample()) },
  ]);
  assert.equal(floors[0].pixelsPerGrid, 256);
});

/* ------------------------------------------------------------------ */
/* A real Dungeon Alchemist export                                     */
/* ------------------------------------------------------------------ */
/* extension/fixtures holds a trimmed copy of a real three-storey export
 * (see its README). Everything above this point tests the format as
 * documented; this tests the format as Dungeon Alchemist actually
 * writes it, which differed in several ways that mattered.
 */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const FIX = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const real = () => readdirSync(FIX).filter((f) => f.startsWith("da-export_")).sort()
  .map((name) => ({ name, doc: parseUvtt(readFileSync(join(FIX, name), "utf8"), name) }));

test("a real three-storey export becomes three stacked layers", () => {
  const { floors, warnings } = planImport(real(),
    { storeyHeightCells: 3, maxHeightCells: 5 });
  assert.deepEqual(floors.map((f) => f.label),
                   ["Ground floor", "Floor 1", "Floor 2"]);
  assert.deepEqual(floors.map((f) => f.heightCells), [0, 3, 6]);
  assert.ok(floors.every((f) => f.hasImage), "every floor carries its artwork");
  // The third storey is a roof: artwork only, and that must not read as
  // a failed export.
  assert.equal(floors[2].wallSegments, 0);
  assert.equal(floors[2].portalCount, 0);
  assert.ok(warnings.some((w) => /normal for a roof storey/.test(w)));
  assert.ok(!warnings.some((w) => /No walls or doors were found/.test(w)));
});

test("the real file's quirks are all handled", () => {
  const [ground] = real();
  const d = ground.doc;
  assert.equal(d.format, 0.2, "0.2, not the 0.3 the published samples show");
  assert.deepEqual(d.origin, { x: 0, y: 0 });
  assert.equal(d.pixelsPerGrid, 150, "matches Owlbear's default grid DPI");
  assert.deepEqual(d.objectWalls, [], "no objects_line_of_sight key at all");
  assert.ok(d.walls.every((w) => w.length === 2),
            "every wall is a two-point segment, not a polyline");
  assert.ok(d.lights.length > 0 && /^[0-9a-fA-F]{8}$/.test(d.lights[0].color),
            "light colours are AARRGGBB, mixed case");
});

test("a real floor fits inside the parallax shader's budget", () => {
  // This had been assumed to be the binding constraint -- "a single floor
  // routinely has hundreds of wall segments". It does not: a whole storey
  // of a real map is 15-17 segments.
  const { floors } = planImport(real());
  for (const f of floors) {
    assert.ok(f.wallSegments <= SHADER_SEGMENT_BUDGET,
              `${f.label} has ${f.wallSegments} segments`);
    assert.equal(f.overBudget, false);
  }
});

test("every doorway in a real export is a gap that needs a door", () => {
  /* The correctness bug this caught: Dungeon Alchemist does not wall a
   * doorway, it leaves a hole in line_of_sight and describes the hole as
   * a portal. Not one of this export's portals touches a wall segment,
   * so ignoring portals leaves every door permanently open. */
  const [ground] = real();
  const s = toScene(ground.doc, { dpi: 150 });
  assert.ok(s.doors.length > 0);
  assert.equal(s.doors.length, ground.doc.portals.length);

  const onSegment = (pt, [a, b]) => {
    const cross = (b.x - a.x) * (pt.y - a.y) - (b.y - a.y) * (pt.x - a.x);
    if (Math.abs(cross) > 1e-3) return false;
    const dot = (pt.x - a.x) * (b.x - a.x) + (pt.y - a.y) * (b.y - a.y);
    return dot >= -1e-3 && dot <= (b.x - a.x) ** 2 + (b.y - a.y) ** 2 + 1e-3;
  };
  for (const p of ground.doc.portals) {
    assert.ok(!ground.doc.walls.some((w) => onSegment(p.position, w)),
              "a portal sat on a wall; the gap assumption would be wrong");
  }
  // Mixed open and closed in a real map, and only the closed ones block.
  assert.ok(s.doors.some((d) => d.blocking) && s.doors.some((d) => !d.blocking));
});

/* ------------------------------------------------------------------ */
/* Doors and windows                                                   */
/* ------------------------------------------------------------------ */
/* Universal VTT has no window type, and four real exports confirmed no
 * portal field distinguishes one -- only `closed` varies. What settled
 * it was marking every portal on the rendered image and looking: a
 * closed portal is a door leaf set into the wall, an open one is a
 * window sill with light on the ground below. Six and six across a
 * three-storey cabin, perfectly correlated.
 *
 * The fixture is that export's upper floor, with the artwork replaced by
 * a 1x1 JPEG.
 */
test("a closed portal is a door and an open one is a window", () => {
  const doc = parseUvtt(
    readFileSync(join(FIX, "da-doors-and-windows_01.dd2vtt"), "utf8"),
    "da-doors-and-windows_01.dd2vtt");
  const s = toScene(doc, { dpi: 150 });
  assert.equal(s.doors.length, 6);
  const doors = s.doors.filter((d) => d.kind === "door");
  const windows = s.doors.filter((d) => d.kind === "window");
  assert.equal(doors.length, 2, "the two closed portals");
  assert.equal(windows.length, 4, "the four open ones");
  assert.ok(doors.every((d) => d.closed && d.blocking), "a door arrives shut");
  // A Smoke window blocks: read off one its own tool made, which carries
  // blocking: true alongside isWindow. It is a window, not a hole.
  assert.ok(windows.every((w) => !w.closed), "a window is not a shut door");
});

test("the classification can be switched off, because it is a reading", () => {
  /* A door left OPEN in Dungeon Alchemist is indistinguishable from a
   * window in the file, so this has to be reversible. */
  const doc = parseUvtt(
    readFileSync(join(FIX, "da-doors-and-windows_01.dd2vtt"), "utf8"));
  const s = toScene(doc, { dpi: 150, windowsFromOpen: false });
  assert.ok(s.doors.every((d) => d.kind === "door"));
  assert.equal(s.doors.filter((d) => d.blocking).length, 2,
               "and the open ones are still open doors");
});
