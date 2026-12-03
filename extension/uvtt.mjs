/* Importing Dungeon Alchemist (and Dungeondraft) maps as height layers.
 *
 * WHAT THE FORMAT ACTUALLY GIVES US, having checked rather than assumed:
 *
 *  - Dungeon Alchemist exports Universal VTT (`.dd2vtt`, also seen as
 *    `.uvtt` / `.df2vtt`): JSON with the map image inline as base64, wall
 *    polylines, doors/windows, and lights.
 *  - There is NO elevation, height, floor or level field anywhere in that
 *    format. It describes a single flat image. This was checked against
 *    the published schema and a real sample export; it is not an
 *    oversight we can work around by reading harder.
 *  - BUT a multi-storey Dungeon Alchemist map exports as ONE FILE PER
 *    FLOOR, named `MapName_00`, `MapName_01`, ... (older builds use
 *    `MapName-_00`), each with its own walls, doors and lights. The floor
 *    ORDER is therefore recoverable from the filename even though the
 *    HEIGHT is not.
 *  - Dungeon Alchemist has no 3D export and its developers have said they
 *    do not plan one, so per-floor UVTT is the richest data available.
 *
 * So heights are DERIVED, not read: floor k becomes a layer at
 * k * storeyHeight cells. That is the same thing the Foundry community's
 * multi-level importer does, and it is the honest description of what is
 * happening -- the GM sets one storey height and the stack follows.
 *
 * COORDINATES. Every coordinate in the file is in GRID CELLS, with
 * decimals, in the SOURCE map's grid space -- not relative to the
 * exported image. `resolution.map_origin` is where the exported region
 * begins in that space and must be SUBTRACTED. (Confirmed against
 * uvtt2fgu, the reference implementation: it computes
 * `(coord - origin) * pixels_per_grid`. Getting this wrong puts every
 * wall a few cells off with nothing to indicate why.) Y increases
 * downward, as in the image, which is also Owlbear's scene convention, so
 * there is no flip.
 */
import { LAYER_SLOTS, HEIGHT_STEP, snapHeight } from "./config.mjs";

export class UvttError extends Error {}

/* `MapName_00.dd2vtt` -> { base: "MapName", index: 0 }
 * `MapName-_03.json`  -> { base: "MapName", index: 3 }   (older exports)
 * A name with no numeric suffix is a single-floor export, index 0. */
export function floorIndexFromName(filename) {
  const stem = String(filename || "").replace(/\.[^.]+$/, "");
  const m = stem.match(/^(.*?)-?_(\d{1,3})$/);
  if (!m) return { base: stem, index: 0, explicit: false };
  return { base: m[1], index: parseInt(m[2], 10), explicit: true };
}

const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const isPt = (p) => !!p && typeof p === "object" && isNum(p.x) && isNum(p.y);

function polylines(raw, what) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new UvttError(`"${what}" is not a list.`);
  const out = [];
  for (const line of raw) {
    if (!Array.isArray(line)) continue;
    const pts = line.filter(isPt).map((p) => ({ x: p.x, y: p.y }));
    // A single point is not a wall. Dropping it quietly is right: these
    // files routinely contain degenerate leftovers and refusing the whole
    // import over one would be useless to the GM.
    if (pts.length >= 2) out.push(pts);
  }
  return out;
}

const midpoint = (pts) => ({
  x: (pts[0].x + pts[pts.length - 1].x) / 2,
  y: (pts[0].y + pts[pts.length - 1].y) / 2,
});

export function parseUvtt(text, filename = "") {
  let raw;
  try {
    raw = typeof text === "string" ? JSON.parse(text) : text;
  } catch (e) {
    throw new UvttError(`${filename || "The file"} is not valid JSON: ${e.message}`);
  }
  if (!raw || typeof raw !== "object") {
    throw new UvttError(`${filename || "The file"} does not contain a map.`);
  }
  const res = raw.resolution;
  if (!res || !isPt(res.map_origin) || !isPt(res.map_size)) {
    throw new UvttError(
      `${filename || "The file"} has no usable "resolution" block, so it is `
      + `probably not a Universal VTT export.`);
  }
  if (!(res.map_size.x > 0) || !(res.map_size.y > 0)) {
    throw new UvttError(`${filename || "The file"} reports an empty map.`);
  }
  return {
    filename,
    format: isNum(raw.format) ? raw.format : null,
    origin: { x: res.map_origin.x, y: res.map_origin.y },
    sizeCells: { x: res.map_size.x, y: res.map_size.y },
    pixelsPerGrid: isNum(res.pixels_per_grid) ? res.pixels_per_grid : null,
    walls: polylines(raw.line_of_sight, "line_of_sight"),
    // Dungeondraft and DA put furniture-shaped sight blockers (pillars,
    // rubble, crates) here rather than in line_of_sight. They are real
    // geometry for vision, but they are NOT the building's silhouette, so
    // they are kept separate -- see segmentBudget() for why that matters.
    objectWalls: polylines(raw.objects_line_of_sight, "objects_line_of_sight"),
    portals: (Array.isArray(raw.portals) ? raw.portals : [])
      .filter((p) => p && Array.isArray(p.bounds) && p.bounds.filter(isPt).length >= 2)
      .map((p) => ({
        // The door's centre. Not needed to build the wall segment, which
        // comes from `bounds`, but it is what identifies a doorway when
        // checking it against the walls around it.
        position: isPt(p.position) ? { x: p.position.x, y: p.position.y }
                                   : midpoint(p.bounds.filter(isPt)),
        bounds: p.bounds.filter(isPt).map((q) => ({ x: q.x, y: q.y })),
        closed: p.closed !== false,
        freestanding: !!p.freestanding,
        rotation: isNum(p.rotation) ? p.rotation : 0,
      })),
    lights: (Array.isArray(raw.lights) ? raw.lights : [])
      .filter((l) => l && isPt(l.position))
      .map((l) => ({
        position: { x: l.position.x, y: l.position.y },
        range: isNum(l.range) ? l.range : 0,
        intensity: isNum(l.intensity) ? l.intensity : 1,
        // UVTT colours are hex, sometimes AARRGGBB and sometimes RRGGBB.
        color: typeof l.color === "string" ? l.color : null,
        shadows: l.shadows !== false,
      })),
    /* WHETHER THE PICTURE ALREADY HAS ITS LIGHTING IN IT.
     *
     * Dungeon Alchemist can export the same floor either way, and which
     * one you chose changes what this extension's lamps can do:
     *
     *   baked_lighting: true   the artwork is rendered lit, with the
     *       lamps' own pools and soft shadows painted into the pixels.
     *       Beautiful, and nothing can be done with it afterwards -- the
     *       lamps cannot be dimmed, moved or switched off, and a glow
     *       drawn over a floor that is already lit can only wash it out.
     *   baked_lighting: false  the artwork is rendered flat, at the
     *       ambient level below, and the lamps are left to the VTT. This
     *       is the export this extension's lighting is actually for.
     *
     * `ambient_light` is the colour the flat render was lit with, which
     * is exactly the shadow colour to dim towards -- it is what Dungeon
     * Alchemist itself used for the unlit parts. */
    environment: (() => {
      const e = raw.environment;
      if (!e || typeof e !== "object") return { bakedLighting: null, ambientLight: null };
      return {
        bakedLighting: typeof e.baked_lighting === "boolean" ? e.baked_lighting : null,
        ambientLight: typeof e.ambient_light === "string" ? e.ambient_light : null,
      };
    })(),
    /* The floor's own artwork, base64, inline. Kept rather than reduced
     * to a boolean because it is the only copy that exists: Dungeon
     * Alchemist's Universal VTT export writes no separate image file, so
     * extracting this is what saves the GM a second export. Real exports
     * are JPEG at ~1.2MB a floor. */
    image: typeof raw.image === "string" && raw.image.length > 0 ? raw.image : null,
  };
}

/* Sniff the image type from its first bytes rather than trusting an
 * extension that does not exist here. Real Dungeon Alchemist exports are
 * JPEG; Dungeondraft writes PNG, and the format also permits WebP. */
export function imageMime(base64) {
  if (typeof base64 !== "string" || !base64) return null;
  const head = base64.slice(0, 16);
  if (head.startsWith("/9j/")) return "image/jpeg";
  if (head.startsWith("iVBORw0KGgo")) return "image/png";
  if (head.startsWith("UklGR")) return "image/webp";
  return "application/octet-stream";
}

/* Grid cells in the source map -> Owlbear scene units.
 *
 * `dpi` is scene units per grid cell, read from OBR.scene.grid.getDpi()
 * rather than hardcoded: 150 is only Owlbear's DEFAULT, and a scene whose
 * grid has been resized would import every wall at the wrong scale. The
 * same number is what HANDOFF 3.4 says to reuse from the sibling project.
 *
 * `offset` is where the GM wants the map's top-left corner to sit.
 */
export function toScene(doc, {
  dpi, offset = { x: 0, y: 0 }, windowsFromOpen = true,
} = {}) {
  if (!(dpi > 0)) throw new UvttError("The scene's grid size could not be read.");
  const p = (q) => ({
    x: offset.x + (q.x - doc.origin.x) * dpi,
    y: offset.y + (q.y - doc.origin.y) * dpi,
  });
  return {
    walls: doc.walls.map((line) => line.map(p)),
    objectWalls: doc.objectWalls.map((line) => line.map(p)),
    portals: doc.portals.map((pt) => ({
      ...pt, position: p(pt.position), bounds: pt.bounds.map(p),
    })),
    /* Doors, ready to become wall segments.
     *
     * Dungeon Alchemist does NOT put a wall across a doorway: it leaves a
     * gap in line_of_sight and describes the gap as a portal. Verified
     * against a real three-floor export -- none of its 16 portals
     * coincided with, or even sat on, a wall segment. So a import that
     * ignores portals leaves every door permanently open, which is
     * exactly as wrong as it sounds for a vision system.
     *
     * `closed` decides whether the segment blocks. The format has no
     * window type and neither does Owlbear's Wall, so a window imports as
     * whatever its closed state says, which is the best available answer.
     */
    /* Doors AND windows. The format has no type on a portal -- checked
     * against the spec and against four real exports -- but Dungeon
     * Alchemist's `closed` turns out to separate them, which was settled
     * by marking every portal on the rendered image and looking:
     *
     *   closed: true   a door leaf set into the wall
     *   closed: false  a window sill, with light on the ground below
     *
     * Six and six across a three-storey cabin, perfectly correlated. The
     * reading that explains it is that a door has an open/closed state
     * and was exported shut, while a window is a portal that never
     * blocks. It follows that a door left OPEN in Dungeon Alchemist
     * would be indistinguishable from a window, which is why this is a
     * setting rather than a certainty.
     */
    doors: doc.portals.map((pt) => ({
      points: pt.bounds.map(p),
      blocking: pt.closed,
      closed: pt.closed,
      kind: windowsFromOpen && !pt.closed ? "window" : "door",
    })),
    lights: doc.lights.map((l) => ({ ...l, position: p(l.position),
                                    rangeScene: l.range * dpi })),
    sizeScene: { x: doc.sizeCells.x * dpi, y: doc.sizeCells.y * dpi },
  };
}

export function countSegments(lines) {
  let n = 0;
  for (const line of lines) n += Math.max(0, line.length - 1);
  return n;
}

/* The parallax shader can only be fed a few dozen primitives (HANDOFF
 * 3.2: no texture uniforms, so geometry is a short list of numbers; Phase
 * 0 measured one Owlbear Matrix uniform per primitive). A single Dungeon
 * Alchemist floor routinely has hundreds of wall segments. That is fine
 * for native Wall items, which have no such limit, and NOT fine for the
 * shader -- so the two consumers get different data and the GM is told
 * the number rather than discovering it as a silently truncated roof.
 */
export const SHADER_SEGMENT_BUDGET = 48;

/* Plan a whole import from a set of files.
 *
 * Returns floors in ascending order with derived heights, plus warnings.
 * Warnings are returned rather than thrown: every one of them describes
 * an import that will work but will not be what the GM expected, and the
 * right place to resolve that is a confirmation screen, not an exception.
 */
export function planImport(files, {
  storeyHeightCells = 3,
  maxHeightCells = Infinity,
  slots = LAYER_SLOTS,
} = {}) {
  const warnings = [];
  const parsed = files.map((f) => ({
    ...floorIndexFromName(f.name),
    name: f.name,
    doc: f.doc,
  }));
  parsed.sort((a, b) => a.index - b.index);

  if (parsed.some((f) => !f.explicit) && parsed.length > 1) {
    warnings.push(
      "Some files have no floor number in their name, so the floor order is "
      + "a guess. Dungeon Alchemist names multi-storey exports MapName_00, "
      + "MapName_01 and so on - re-export rather than rename, so the walls "
      + "and the images stay paired.");
  }
  const bases = new Set(parsed.map((f) => f.base));
  if (bases.size > 1) {
    warnings.push(`These files come from ${bases.size} different maps `
      + `(${[...bases].join(", ")}). Importing them as floors of one building `
      + `will stack maps that were never aligned to each other.`);
  }

  // Every floor must share a grid origin and cell size or the storeys will
  // not sit above each other. This is the check that catches a GM mixing
  // one export's ground floor with another export's upper floor.
  const ref = parsed[0] && parsed[0].doc;
  for (const f of parsed.slice(1)) {
    const d = f.doc;
    if (d.origin.x !== ref.origin.x || d.origin.y !== ref.origin.y) {
      warnings.push(`"${f.name}" starts at a different point on the map than `
        + `"${parsed[0].name}", so its walls will not line up with the floor below.`);
    }
    if (d.sizeCells.x !== ref.sizeCells.x || d.sizeCells.y !== ref.sizeCells.y) {
      warnings.push(`"${f.name}" is a different size (${d.sizeCells.x} x `
        + `${d.sizeCells.y} cells) from "${parsed[0].name}" (${ref.sizeCells.x} x `
        + `${ref.sizeCells.y}).`);
    }
  }

  const floors = [];
  for (const f of parsed) {
    const height = snapHeight(f.index * storeyHeightCells);
    const segs = countSegments(f.doc.walls);
    const objSegs = countSegments(f.doc.objectWalls);
    floors.push({
      index: f.index,
      name: f.name,
      base: f.base,
      label: f.index === 0 ? "Ground floor" : `Floor ${f.index}`,
      heightCells: height,
      doc: f.doc,
      wallSegments: segs,
      objectSegments: objSegs,
      pixelsPerGrid: f.doc.pixelsPerGrid,
      hasImage: !!f.doc.image,
      lightCount: f.doc.lights.length,
      portalCount: f.doc.portals.length,
      overBudget: segs > SHADER_SEGMENT_BUDGET,
      tooTall: height > maxHeightCells,
    });
  }

  if (floors.length > slots) {
    warnings.push(`${floors.length} floors were found but only ${slots} layer `
      + `slots exist, so the highest ${floors.length - slots} will be skipped.`);
  }
  const tall = floors.filter((f) => f.tooTall);
  if (tall.length) {
    warnings.push(`${tall.length} floor(s) would sit above ${maxHeightCells} `
      + `cells, which is higher than this projector height can show without `
      + `smearing. Lower the storey height, or raise the projector height.`);
  }
  const big = floors.filter((f) => f.overBudget);
  if (big.length) {
    warnings.push(`${big.map((f) => f.label).join(", ")} ${big.length === 1 ? "has" : "have"} `
      + `more wall segments than the parallax shader can take `
      + `(${SHADER_SEGMENT_BUDGET}). Vision-blocking walls import in full; the `
      + `3D effect will need a simplified outline, which is not built yet.`);
  }
  if (floors.every((f) => f.wallSegments === 0 && f.portalCount === 0)) {
    warnings.push("No walls or doors were found in any of these files. Check "
      + "that Dungeon Alchemist's export had walls and lights enabled.");
  }
  // A roof storey legitimately has no geometry at all -- it is artwork.
  // Worth saying so, because a floor showing "0 walls" otherwise looks
  // like a failed export.
  const empty = floors.filter((f) => f.wallSegments === 0 && f.portalCount === 0
                                     && f.hasImage);
  if (empty.length && empty.length < floors.length) {
    warnings.push(`${empty.map((f) => f.label).join(", ")} ${empty.length === 1
      ? "has" : "have"} no walls or doors, only artwork. That is normal for a `
      + `roof storey.`);
  }
  const missingImage = floors.filter((f) => !f.hasImage);
  if (missingImage.length) {
    warnings.push(`${missingImage.map((f) => f.label).join(", ")} ${
      missingImage.length === 1 ? "has" : "have"} no image inside the file, so `
      + `that floor's artwork cannot be extracted.`);
  }

  return { floors: floors.slice(0, slots), skipped: floors.slice(slots), warnings };
}
