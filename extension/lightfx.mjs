/* The pool of light under a lamp, and the shadows the walls cast in it.
 *
 * WHY THIS EXISTS AT ALL. A map file brings its lamps along, and a fog
 * extension can light the map from them -- but only within what it can
 * see. It knows its own vision lines and nothing about floors, so what it
 * gives is a pool of light that is on or off, with no flicker and no
 * sense of being one storey of a building.
 *
 * Owlbear does have a real escape hatch for this, found by reading the
 * Weather extension: an EFFECT item carries a fragment shader (SKSL,
 * Skia's shading language) and the host feeds it a `time` uniform every
 * frame. That is a per-frame animation budget for free -- no item writes,
 * no polling -- and it is the only way to get something that flickers.
 *
 * Two things follow from owning the shader rather than borrowing a fog
 * extension's lighting:
 *
 *  1. ANIMATION. A candle is not a steady disc. The flicker here is
 *     smoothed value noise plus a faster ripple, seeded per lamp so that
 *     two sconces on the same wall do not pulse in lockstep.
 *
 *  2. SHADOWS WE CONTROL. The floor's wall segments are already kept in
 *     the save format, so they can be handed to the shader as uniforms
 *     and the light can be occluded properly -- by the same lines Smoke
 *     uses for sight, on the floor being shown and no other. That is the
 *     part a borrowed lighting system could not do.
 *
 * Nothing here imports Owlbear, so all of it is unit-testable: this
 * module decides what the glows should be, and background.js is the only
 * thing that talks to the scene.
 */
import { LIGHT_KEY } from "./config.mjs";


/* How many wall segments one lamp's glow can be occluded by.
 *
 * The shader cannot loop over a uniform ARRAY -- the SDK's Uniform value
 * is a single number, Vector2, Vector3 or Matrix, with no array form --
 * so every occluder is its own pair of uniforms and the loop is unrolled
 * into generated source. That makes this a real cost: the shader grows
 * with it, and each segment is tested three times per pixel.
 *
 * IT WAS TWELVE, and that was the bug behind "windows do not block the
 * light". Twelve was guessed at as "a room and its doorways", and when
 * more than that are within a lamp's reach the NEAREST twelve win --
 * which drops the far ones, which is exactly where the window on the
 * opposite wall of the room is. Measured against three real Dungeon
 * Alchemist floors: 13, 16 and 16 blocking segments on the whole floor,
 * with up to fifteen inside one lamp's radius. Twenty covers a floor
 * outright, so nothing is dropped and the question does not arise. */
export const MAX_OCCLUDERS = 20;

/* How the background page tells the panel whether the glow is actually
 * running. "The lamps are not glowing" has several causes that look
 * identical from the panel -- the host refusing EFFECT items, Skia
 * refusing to compile the shader, no lamps on this floor -- and a shader
 * that fails to compile draws nothing and reports nothing, so without a
 * message there is no way to tell them apart. */
export const GLOW_CHANNEL = "com.candlewickstudio.heightlayers/glow";

/* How wide the soft edge of a shadow is, as a fraction of the glow's
 * radius. Three rays are traced per pixel -- centre and one to each side
 * -- so a pixel the wall only half blocks comes out half lit. */
const PENUMBRA = 0.035;

/* How many pairs of eyes one lamp's pool can be masked by. A party of
 * seven, which is a table, and past that the nearest seven win. */
export const MAX_VIEWERS = 7;

/* A Universal VTT colour.
 *
 * Dungeon Alchemist writes AARRGGBB ("ffFFEBBF", a warm candle white),
 * but the format is used by other tools that write plain RRGGBB, and a
 * leading alpha read as red turns every lamp a dim grey-blue. Length is
 * the only thing that distinguishes them, so it is what decides.
 */
export function parseLightColour(raw) {
  if (typeof raw !== "string") return null;
  const hex = raw.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]+$/.test(hex)) return null;
  const rgb = hex.length === 8 ? hex.slice(2)
            : hex.length === 6 ? hex
            : hex.length === 3 ? hex.split("").map((c) => c + c).join("")
            : null;
  if (!rgb) return null;
  const n = parseInt(rgb, 16);
  return {
    r: ((n >> 16) & 255) / 255,
    g: ((n >> 8) & 255) / 255,
    b: (n & 255) / 255,
  };
}

const WARM = { r: 1, g: 0.92, b: 0.75 };   // when a file gave no colour

/* ------------------------------------------------------------------ */
/* Blending: how light gets onto the map                               */
/* ------------------------------------------------------------------ */
/* THE PAIR, and why it is a pair.
 *
 * The first attempt blended each lamp with PLUS -- straight additive,
 * which is what light physically does. It looked like a translucent
 * patch laid on top rather than a lit room, and the reason is not the
 * blend mode: Dungeon Alchemist's floor artwork is already rendered
 * fully lit, so there is no darkness for a lamp to push back. Adding
 * light to an already-bright floor can only wash it towards white, and
 * washing out the floorboards is exactly what "a translucent layer on
 * top" looks like.
 *
 * What makes a room read as lit by a lamp is the contrast with the floor
 * away from it. So there are two effects, and the modes are chosen to be
 * each other's inverse:
 *
 *   MULTIPLY   one map-wide effect, drawn first, scaling the whole floor
 *              down towards a cool shadow colour. This is the darkness.
 *   SCREEN     each lamp, drawn over it, lifting its own pool back out.
 *
 * SCREEN rather than PLUS because it saturates instead of clipping --
 * 1-(1-a)(1-b) approaches white without ever overshooting it, so the
 * centre of a bright lamp keeps some of the floor's texture where PLUS
 * flattens it to a white disc. And rather than COLOR_DODGE, which is the
 * exact arithmetic inverse of MULTIPLY and preserves texture perfectly,
 * but divides by (1 - source): with the darkening turned off it blows
 * any bright floor straight to white, and one slider at zero should not
 * be able to make the map unreadable.
 */
export const AMBIENT_BLEND = "MULTIPLY";
export const GLOW_BLEND = "SCREEN";

/* The colour the map is multiplied by where no lamp reaches.
 *
 * White at ambient 0 -- multiplying by white is the identity, so the
 * setting switches itself off cleanly rather than needing the effect to
 * be conditional somewhere else. */
export function ambientColour(lighting) {
  const t = parseLightColour(lighting.ambientTint) || { r: 0.1, g: 0.15, b: 0.26 };
  const k = Math.min(1, Math.max(0, lighting.ambient));
  return {
    r: 1 - (1 - t.r) * k,
    g: 1 - (1 - t.g) * k,
    b: 1 - (1 - t.b) * k,
  };
}

/* A flat multiply over the map.
 *
 * An EFFECT for one constant colour looks like overkill -- a SHAPE would
 * draw a rectangle too -- but a shape has no blend mode. MULTIPLY is the
 * whole point, so it has to be an effect. */
export const AMBIENT_SKSL = `
uniform vec2 size;
uniform vec3 shade;

half4 main(float2 coord) {
  // Opaque, so the blend is a plain src*dst and the alpha term drops out.
  return vec4(shade, 1.0);
}
`;

/* The darkness, or null when there is none to draw.
 *
 * `rect` is the map's extent in scene units. Null when the scene has no
 * map item to measure, in which case there is nothing to darken.
 */
export function planAmbient(rect, lighting) {
  if (!lighting.glow || !(lighting.ambient > 0)) return null;
  if (!rect || !(rect.width > 0) || !(rect.height > 0)) return null;
  if (![rect.x, rect.y].every(Number.isFinite)) return null;
  const shade = ambientColour(lighting);
  return {
    of: "ambient",
    kind: "ambient",
    position: { x: rect.x, y: rect.y },
    width: rect.width,
    height: rect.height,
    uniforms: [{ name: "shade", value: { x: shade.r, y: shade.g, z: shade.b } }],
  };
}

/* Dungeon Alchemist's intensity is on a scale of its own -- 3 for a
 * candle, 6 for a hearth, with nothing to say where the top is. Dividing
 * by 6 puts the brightest lamp it writes at full strength and a candle
 * at half, which matches how they look in its own renderer. The floor
 * keeps a lamp the file marked very dim from vanishing entirely. */
export function lightBrightness(intensity, mult = 1) {
  const i = Number.isFinite(intensity) && intensity > 0 ? intensity : 1;
  return Math.min(1, Math.max(0.08, (i / 6) * mult));
}

/* The glow's reach in scene units. `range` is in grid cells, like every
 * other length in a Universal VTT file. */
export function lightRadius(range, dpi, mult = 1) {
  const r = Number.isFinite(range) && range > 0 ? range : 1;
  return Math.max(dpi * 0.25, r * dpi * mult);
}

/* A stable per-lamp number, so the flicker of two lamps standing
 * together is decorrelated and stays decorrelated across reloads. Item
 * ids are the only thing to hand that is stable and distinct. */
export function seedFrom(id) {
  let h = 2166136261;
  for (let i = 0; i < String(id).length; i++) {
    h ^= String(id).charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 100000) / 1000;      // 0..100, a float
}

/* ------------------------------------------------------------------ */
/* Occluders                                                           */
/* ------------------------------------------------------------------ */

/* The saved geometry is [{ kind, blocks, p: [x0,y0,x1,y1,...] }] -- a
 * polyline per wall. The shader wants individual segments. */
export function geometrySegments(geometry, { windowsBlockLight = true } = {}) {
  const out = [];
  for (const g of geometry || []) {
    if (!g || !Array.isArray(g.p)) continue;
    /* Whether a window stops light is a CHOICE, so the setting decides
     * it outright rather than reading the `blocks` flag -- that flag is
     * about sight, and Smoke wants a window to block it (a window is a
     * window, not a hole). Letting it decide here meant a window always
     * blocked the glow too, with no way to say otherwise.
     *
     * An open door is different: it is a gap, light goes through it, and
     * a shadow lying across a doorway is exactly the artefact that gives
     * the whole thing away. That one follows `blocks`. */
    const blocks = g.kind === "window" ? windowsBlockLight : g.blocks !== false;
    if (!blocks) continue;
    for (let i = 0; i + 3 < g.p.length; i += 2) {
      const a = { x: g.p[i], y: g.p[i + 1] };
      const b = { x: g.p[i + 2], y: g.p[i + 3] };
      if (![a.x, a.y, b.x, b.y].every(Number.isFinite)) continue;
      if (a.x === b.x && a.y === b.y) continue;
      out.push([a, b]);
    }
  }
  return out;
}

/* Shortest distance from a point to a segment. Used to decide which
 * segments are close enough to matter, which is what keeps the count
 * inside MAX_OCCLUDERS without dropping a wall that was going to cast. */
function distToSegment(p, a, b) {
  const vx = b.x - a.x, vy = b.y - a.y;
  const len2 = vx * vx + vy * vy;
  let t = len2 === 0 ? 0 : ((p.x - a.x) * vx + (p.y - a.y) * vy) / len2;
  t = Math.min(1, Math.max(0, t));
  const dx = p.x - (a.x + t * vx), dy = p.y - (a.y + t * vy);
  return Math.hypot(dx, dy);
}

/* ------------------------------------------------------------------ */
/* Tiling: why the occluder cap stops mattering                        */
/* ------------------------------------------------------------------ */
/* THE CAP IS NOT A LIMIT ON THE MAP, and it is no longer really a limit
 * on the room either.
 *
 * It cannot be removed outright. The SDK's Uniform value is a number, a
 * Vector2, a Vector3 or a Matrix -- there is no array form -- so the
 * occluders cannot be a list the shader loops over; each one is its own
 * uniform and the loop is unrolled into generated source. And even if
 * arrays existed it would not help, because the binding constraint is
 * not how many segments can be PASSED but how many can be TESTED per
 * pixel per frame. An unbounded loop is an unbounded frame time.
 *
 * What can be done is to stop one shader having to carry every wall in
 * the room. A wall can only shadow a pixel if it stands between the lamp
 * and that pixel -- so if the pool is covered by four boxes instead of
 * one, each box only needs the walls inside the wedge from the lamp to
 * its own corner of the light. Four tiles, a quarter of the wedge each,
 * roughly a quarter of the walls. Sixteen tiles, a sixteenth.
 *
 * So a lamp with more walls in reach than one shader can hold is split
 * until each piece fits. The per-pixel cost stays at the cap whatever
 * the map does, the total shaded area is unchanged (the tiles tile the
 * same disc), and the only price is more local items -- which are free
 * of the scene file and cheap to build.
 *
 * The cull per tile is CONSERVATIVE: a segment is kept if it touches the
 * convex hull of the lamp and the tile, which is every segment that
 * could possibly block a ray between them. That matters for more than
 * correctness -- a cull that was merely nearly right would show as a
 * shadow stepping across a tile boundary.
 */
export const MAX_TILE_DEPTH = 2;        // 1, 4 or 16 tiles

/* Does this segment cross that one? The same arithmetic as the shader's
 * `crosses`, used here to decide what the shader needs to be told. */
function segmentsCross(a, b, p, q) {
  const rx = b.x - a.x, ry = b.y - a.y;
  const sx = q.x - p.x, sy = q.y - p.y;
  const denom = rx * sy - ry * sx;
  if (Math.abs(denom) < 1e-9) return false;
  const dx = p.x - a.x, dy = p.y - a.y;
  const t = (dx * sy - dy * sx) / denom;
  const u = (dx * ry - dy * rx) / denom;
  return t > 0 && t < 1 && u > 0 && u < 1;
}

/* The convex hull of a point and a rectangle: four or five vertices,
 * counter-clockwise. Monotone chain, which is more machinery than five
 * points need but is the version that cannot be got subtly wrong. */
function hullOf(points) {
  const pts = [...points].sort((p, q) => p.x - q.x || p.y - q.y);
  const cross = (o, a, b) =>
    (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const half = (list) => {
    const out = [];
    for (const p of list) {
      while (out.length >= 2
             && cross(out[out.length - 2], out[out.length - 1], p) <= 0) out.pop();
      out.push(p);
    }
    return out;
  };
  const lower = half(pts);
  const upper = half([...pts].reverse());
  return lower.slice(0, -1).concat(upper.slice(0, -1));
}

const pointInHull = (p, hull) => hull.every((v, i) => {
  const w = hull[(i + 1) % hull.length];
  return (w.x - v.x) * (p.y - v.y) - (w.y - v.y) * (p.x - v.x) >= -1e-9;
});

/* Every segment that could block a ray from the lamp to any point in the
 * tile. Kept deliberately generous: the tile is grown by a margin first,
 * because the penumbra traces its outer rays slightly to the side of the
 * line it is shading. */
export function segmentsForTile(lamp, tile, segments, margin = 0) {
  const m = margin;
  const corners = [
    { x: tile.x - m, y: tile.y - m },
    { x: tile.x + tile.width + m, y: tile.y - m },
    { x: tile.x + tile.width + m, y: tile.y + tile.height + m },
    { x: tile.x - m, y: tile.y + tile.height + m },
  ];
  const hull = hullOf([lamp, ...corners]);
  return segments.filter(([a, b]) =>
    pointInHull(a, hull) || pointInHull(b, hull)
    || hull.some((v, i) =>
         segmentsCross(a, b, v, hull[(i + 1) % hull.length])));
}

/* DROP THE WALLS THAT ARE ALREADY IN SHADOW.
 *
 * The exact cull, and the one that does most of the work. Shadow is
 * idempotent: once a direction out of the lamp is blocked, another wall
 * further along the same direction changes nothing. So a segment whose
 * whole angular span, seen from the lamp, is already covered by nearer
 * segments can be discarded with no error at all -- not approximated,
 * discarded.
 *
 * That is what makes a crowded room cheap rather than merely tiled. The
 * number of walls that can MATTER to a lamp is not the number in the
 * room, it is the number of distinct directions they block, and the far
 * side of a cluttered hall is all one direction.
 *
 * Nearest first, because a nearer wall is the one that does the
 * blocking. Angles wrap, so a span crossing the back of the circle is
 * split in two before being compared.
 */
export function pruneShadowed(lamp, segments) {
  const spans = [];
  for (const [a, b] of segments) {
    const a0 = Math.atan2(a.y - lamp.y, a.x - lamp.x);
    const a1 = Math.atan2(b.y - lamp.y, b.x - lamp.x);
    let lo = Math.min(a0, a1), hi = Math.max(a0, a1);
    // A span wider than half a turn is the short way round the back.
    if (hi - lo > Math.PI) { const t = lo; lo = hi; hi = t + Math.PI * 2; }
    spans.push({ seg: [a, b], lo, hi, d: distToSegment(lamp, a, b) });
  }
  spans.sort((p, q) => p.d - q.d);

  const covered = [];                       // merged, sorted, in [-PI, 3PI)
  const inside = (lo, hi) =>
    covered.some((c) => c.lo <= lo + 1e-9 && c.hi >= hi - 1e-9);
  const add = (lo, hi) => {
    covered.push({ lo, hi });
    covered.sort((p, q) => p.lo - q.lo);
    const merged = [];
    for (const c of covered) {
      const last = merged[merged.length - 1];
      if (last && c.lo <= last.hi + 1e-9) last.hi = Math.max(last.hi, c.hi);
      else merged.push({ ...c });
    }
    covered.length = 0;
    covered.push(...merged);
  };

  const kept = [];
  for (const s of spans) {
    /* Compared in both windings, because the merged set lives on a line
     * and the angles live on a circle: a span at -3.1 and a covering
     * span at +3.1 are neighbours that the numbers do not show. */
    if (inside(s.lo, s.hi)
        || inside(s.lo + Math.PI * 2, s.hi + Math.PI * 2)) continue;
    kept.push(s.seg);
    add(s.lo, s.hi);
    add(s.lo + Math.PI * 2, s.hi + Math.PI * 2);
  }
  return kept;
}

/* Split the lamp's box until every piece carries a workable number of
 * walls. Returns [{ rect, segments }].
 *
 * Depth-limited rather than recursive-until-it-fits: a lamp standing in
 * a forest of furniture occluders could otherwise subdivide forever. At
 * the floor of the recursion the nearest `max` win, which is the old
 * behaviour and the only case where a wall is still dropped -- and the
 * caller is told, because a dropped wall is a shadow that should be
 * there and is not. */
export function tilesFor(lamp, box, segments, max = MAX_OCCLUDERS,
                         depth = MAX_TILE_DEPTH, margin = 0) {
  const here = pruneShadowed(lamp, segmentsForTile(lamp, box, segments, margin));
  if (here.length <= max || depth <= 0) {
    return [{ rect: box, segments: here, dropped: Math.max(0, here.length - max) }];
  }
  const hw = box.width / 2, hh = box.height / 2;
  const out = [];
  for (const [ox, oy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
    out.push(...tilesFor(lamp, {
      x: box.x + ox * hw, y: box.y + oy * hh, width: hw, height: hh,
    }, here, max, depth - 1, margin));
  }
  return out;
}

/* The segments that can shadow a glow at `centre` of radius `radius`,
 * nearest first, in the glow box's own coordinates.
 *
 * Box-local rather than scene coordinates because that is the space the
 * shader works in: an EFFECT's shader is handed coordinates from 0 to
 * `size`, so handing it scene coordinates would mean passing the box's
 * origin too and subtracting it per pixel, for nothing. */
/* In scene coordinates, nearest first, and UNCAPPED -- the cap belongs
 * to a tile, not to a lamp. */
export function segmentsInReach(centre, radius, segments) {
  const near = [];
  for (const [a, b] of segments) {
    const d = distToSegment(centre, a, b);
    if (d > radius) continue;
    near.push({ d, a, b });
  }
  near.sort((x, y) => x.d - y.d);
  return near.map(({ a, b }) => [a, b]);
}

/* Into one box's own coordinates, nearest the lamp first, capped. Only
 * at the floor of the tiling recursion does the cap actually discard
 * anything. */
function localise(segments, origin, centre, max) {
  return [...segments]
    .sort((p, q) => distToSegment(centre, p[0], p[1])
                  - distToSegment(centre, q[0], q[1]))
    .slice(0, max)
    .map(([a, b]) => [
      { x: a.x - origin.x, y: a.y - origin.y },
      { x: b.x - origin.x, y: b.y - origin.y },
    ]);
}

export function occludersFor(centre, radius, segments, max = MAX_OCCLUDERS) {
  return localise(segmentsInReach(centre, radius, segments),
                  { x: centre.x - radius, y: centre.y - radius }, centre, max);
}

/* ------------------------------------------------------------------ */
/* The shader                                                          */
/* ------------------------------------------------------------------ */

/* `size` and `time` are declared but never passed: the host supplies
 * them, which is the whole reason an animated effect is possible at all.
 * `size` is the item's extent in pixels and `time` advances in seconds. */
function uniformBlock() {
  const segs = [];
  for (let i = 0; i < MAX_OCCLUDERS; i++) {
    segs.push(`uniform vec2 segA${i};\nuniform vec2 segB${i};`);
  }
  // Just where the eyes are. Range used to be packed in alongside and
  // is gone: a lit area is visible from any distance, so the only test
  // is line of sight.
  const views = [];
  for (let i = 0; i < MAX_VIEWERS; i++) views.push(`uniform vec2 viewer${i};`);
  return `
uniform vec2 size;
uniform float time;

uniform vec2 lamp;
uniform float reach;
uniform vec3 tint;
uniform float brightness;
uniform float flicker;
uniform float rate;
uniform float seed;
uniform float segCount;
uniform float castShadows;
uniform float viewerCount;
${segs.join("\n")}
${views.join("\n")}
`;
}

/* Does the wall (a,b) stand between the lamp at p0 and the pixel at p1?
 *
 * The standard 2D segment-segment crossing, solved for both parameters:
 * t along the light ray and u along the wall, both of which have to land
 * strictly inside their segment for the wall to be in the way. The
 * near-zero denominator case is a wall exactly parallel to the ray,
 * which blocks nothing of measurable width. */
const CROSS_FN = `
float crosses(vec2 a, vec2 b, vec2 p0, vec2 p1) {
  vec2 r = p1 - p0;
  vec2 s = b - a;
  float denom = r.x * s.y - r.y * s.x;
  if (abs(denom) < 0.0001) return 0.0;
  vec2 d = a - p0;
  float t = (d.x * s.y - d.y * s.x) / denom;
  float u = (d.x * r.y - d.y * r.x) / denom;
  if (t > 0.0 && t < 1.0 && u > 0.0 && u < 1.0) return 1.0;
  return 0.0;
}
`;

/* One ray's worth of occlusion, unrolled because the uniforms cannot be
 * indexed. `segCount` gates the tail so a lamp with three walls near it
 * does not pay for twelve -- the comparisons still run, but the
 * intersection arithmetic does not. */
function shadowFn() {
  const tests = [];
  for (let i = 0; i < MAX_OCCLUDERS; i++) {
    tests.push(`  if (segCount > ${i}.5 && hit < 0.5) `
      + `hit = crosses(segA${i}, segB${i}, p0, p1);`);
  }
  return `
float rayBlocked(vec2 p0, vec2 p1) {
  float hit = 0.0;
${tests.join("\n")}
  return hit;
}
`;
}

/* Smoothed value noise in one dimension.
 *
 * A candle does not strobe, it wanders, so the flicker has to be
 * correlated between frames -- plain per-frame randomness reads as
 * television static. Interpolating between hashed integers with a
 * smoothstep gives a wander; the faster sine added on top in main() is
 * the flame's edge moving, which keeps it from looking like breathing.
 */
const NOISE_FN = `
float hash11(float n) {
  return fract(sin(n * 127.1) * 43758.5453123);
}
float wobble(float t) {
  float i = floor(t);
  float f = fract(t);
  f = f * f * (3.0 - 2.0 * f);
  return mix(hash11(i), hash11(i + 1.0), f);
}
`;

const MAIN = `
half4 main(float2 coord) {
  /* WHERE THE FLAME IS, as a uniform rather than the middle of the box.
   *
   * It used to be size*0.5, with the reach taken from the box's own
   * half-width, which forced one effect per lamp -- and therefore forced
   * every wall that could shadow any part of the pool into one shader,
   * which is what the occluder cap was rationing. Letting the lamp sit
   * anywhere relative to its box means a pool can be covered by SEVERAL
   * boxes, each carrying only the walls that can shadow its own corner
   * of the light, and the cap stops being a budget for the room and
   * becomes a budget per tile. See tilesFor. */
  vec2 c = lamp;
  float R = reach;
  vec2 v = coord - c;
  float dist = length(v);
  float d = dist / max(R, 1.0);
  if (d > 1.0) return vec4(0.0);

  /* FALLOFF, and the two things that used to make it read as an edge
   * rather than as light falling off.
   *
   * It was a smoothstep, which is flat at BOTH ends -- so the middle of
   * the pool was a plateau at full brightness and the gradient was
   * squeezed into a ring around it. That ring is the "sudden" part. A
   * plain squared falloff has its steepest part near the lamp and a long
   * tail, which is roughly what light does and has no plateau anywhere.
   *
   * It still reaches exactly zero at the rim, with zero slope -- both
   * matter, or the pool ends in a visible circle, which on a projector
   * reads as a grey disc painted on the table. */
  float fall = 1.0 - d;
  fall = fall * fall;

  /* Three rays for a penumbra: a pixel only one of them reaches comes
   * out a third lit, which is enough to take the staircase off a
   * shadow's edge without tracing a fan of them.
   *
   * Gated on its OWN flag rather than on whether there are walls to
   * test. The walls are supplied either way, because switching the
   * lamp's shadows off should not also blind the visibility test below
   * -- those are two different features that happen to want the same
   * dozen line segments. */
  float lit = 1.0;
  if (castShadows > 0.5 && segCount > 0.5) {
    vec2 dir = dist > 0.001 ? v / dist : vec2(1.0, 0.0);
    vec2 perp = vec2(-dir.y, dir.x) * R * ${PENUMBRA};
    /* The ray starts just off the flame. A sconce sits ON the wall it is
     * mounted to, so a ray starting exactly at the lamp crosses that
     * wall immediately and the lamp blacks itself out. */
    vec2 p0 = c + dir * min(R * 0.06, dist);
    float blocked = rayBlocked(p0, coord)
                  + rayBlocked(p0 + perp, coord + perp)
                  + rayBlocked(p0 - perp, coord - perp);
    lit = 1.0 - blocked / 3.0;
  }

  float f = 1.0
    + flicker * (wobble(time * rate + seed) - 0.5) * 1.1
    + flicker * 0.18 * sin(time * rate * 6.7 + seed * 11.0);

  /* EVERYTHING THE LAMP ITSELF DECIDES, FIRST, and give up here if it
   * comes to nothing. Most of a glow's box is outer tail or the lamp's
   * own shadow, and a pixel the lamp does not light cannot be made
   * brighter by somebody looking at it -- so asking seven viewers about
   * it is seven rays through twenty walls for a guaranteed zero. This
   * one line is what pays for the viewer budget. */
  float own = brightness * fall * max(f, 0.0) * lit;
  if (own < 0.003) return vec4(0.0);

  float x = own * seenBy(coord);

  /* A SOFT KNEE, not a clamp. The other half of the hard edge: a bright
   * lamp spent its whole centre pinned at 1.0 by the clamp, so the pool
   * had a flat white disc in it with a visible rim where it came off the
   * limit -- and the flicker made that rim breathe. This approaches full
   * brightness without ever arriving, so there is nowhere for an edge to
   * be. */
  float a = 1.0 - exp(-1.6 * x);
  /* Premultiplied -- rgb already scaled by the coverage -- which is what
   * a Skia runtime shader returns. Declared half4 and returned as vec4,
   * which is the form a working Owlbear effect uses; SkSL narrows it.
   * Blended SCREEN over the dimmed floor; see the note on the pair. */
  return vec4(tint * a, a);
}
`;

/* Can anybody actually see this pixel?
 *
 * The complaint: a lamp lit its room whether or not any token had been
 * there, so an unexplored building glowed room by room through the fog
 * and gave away its own floor plan. Dynamic Fog calls the fix a
 * SECONDARY light -- one that only shows where a player's own vision
 * reaches -- and this is that, done per pixel.
 *
 * A viewer is a token the fog extension gives vision to: xy where it
 * stands, z how far it sees. A pixel counts as seen if any one of them
 * is in range of it AND has an unobstructed line to it, through the same
 * wall segments the lamp is shadowed by.
 *
 * The distance test comes first and returns early, which matters: it is
 * a subtract and a dot where the ray test is twelve line intersections,
 * and most of a lamp's pool is outside anybody's vision most of the
 * time.
 */
function seenFn() {
  const tests = [];
  for (let i = 0; i < MAX_VIEWERS; i++) {
    /* Gated on `seen` as well as on the count, so that the moment one
     * pair of eyes has the pixel the rest are not asked. One viewer is
     * the common case and seven is the budget, and in a lit room the
     * first one usually answers -- which is what keeps seven affordable
     * when each one costs a ray through every occluder. */
    tests.push(`  if (seen < 0.5 && viewerCount > ${i}.5) `
      + `seen = 1.0 - rayBlocked(viewer${i}, p);`);
  }
  return `
float seenBy(vec2 p) {
  if (viewerCount < 0.5) return 1.0;
  float seen = 0.0;
${tests.join("\n")}
  return seen;
}
`;
}

export const GLOW_SKSL =
  uniformBlock() + NOISE_FN + CROSS_FN + shadowFn() + seenFn() + MAIN;

/* ------------------------------------------------------------------ */
/* Planning                                                            */
/* ------------------------------------------------------------------ */

/* What the glow for one lamp should be, or null if it should not exist.
 *
 * `marker` is the live scene item, so a lamp the GM dragged somewhere
 * better glows where it now is rather than where the file put it.
 */
/* The eyes that could see into this lamp's pool, nearest first, in the
 * glow box's own coordinates -- the same space the occluders are in, and
 * the space the shader works in.
 *
 * RANGE DOES NOT COME INTO IT. It used to: a viewer had to be within its
 * own vision radius of the pool, and its sight faded out at that radius.
 * That is wrong, and wrong in a way that matters at a table -- you can
 * see a lit window from across a field. A token's vision range governs
 * what that token REVEALS in the dark; a lit area is visible from any
 * distance as long as nothing stands in the way. So the only test is
 * line of sight, which is also what Dynamic Fog does with a secondary
 * light.
 *
 * Dropping it makes a viewer a plain position rather than a position and
 * a radius, which is a vec2 in the shader instead of a vec3 and one
 * fewer thing to get the units of wrong.
 */
export function viewersFor(centre, radius, viewers, max = MAX_VIEWERS) {
  const near = [];
  for (const v of viewers || []) {
    if (![v.x, v.y].every(Number.isFinite)) continue;
    near.push({ d: Math.hypot(v.x - centre.x, v.y - centre.y), v });
  }
  near.sort((a, b) => a.d - b.d);
  const ox = centre.x - radius, oy = centre.y - radius;
  return near.slice(0, max).map(({ v }) => ({ x: v.x - ox, y: v.y - oy }));
}

/* Does anything stand between these two points? The same segment
 * crossing the shader does, in JavaScript, so a lamp nobody can see at
 * all can be skipped before a shader is ever built for it. */
function blocked(p0, p1, segments) {
  const rx = p1.x - p0.x, ry = p1.y - p0.y;
  for (const [a, b] of segments) {
    const sx = b.x - a.x, sy = b.y - a.y;
    const denom = rx * sy - ry * sx;
    if (Math.abs(denom) < 1e-9) continue;
    const dx = a.x - p0.x, dy = a.y - p0.y;
    const t = (dx * sy - dy * sx) / denom;
    const u = (dx * ry - dy * rx) / denom;
    if (t > 0 && t < 1 && u > 0 && u < 1) return true;
  }
  return false;
}

/* Can any of them see any part of this pool?
 *
 * Sampled rather than tested at the lamp's centre alone, because a lamp
 * can be out of sight while its light is not: a sconce round the corner
 * of a doorway lights the corridor you are standing in, and gating on
 * the lamp itself would switch that off. The ring is at six tenths of
 * the radius, where there is still light worth seeing. */
export function poolIsSeen(centre, radius, viewers, segments) {
  if (!viewers.length) return false;
  const points = [centre];
  for (let i = 0; i < 8; i++) {
    const th = (i / 8) * Math.PI * 2;
    points.push({ x: centre.x + Math.cos(th) * radius * 0.6,
                  y: centre.y + Math.sin(th) * radius * 0.6 });
  }
  for (const v of viewers) {
    for (const p of points) if (!blocked(v, p, segments)) return true;
  }
  return false;
}

/* Every glow this lamp needs: one spec per tile, or an empty list if it
 * should not be lit at all. */
export function glowsFor(marker, { lighting, dpi, segments = [], viewers = [] }) {
  if (!marker || !marker.position) return [];
  const spec = (marker.metadata || {})[LIGHT_KEY] || {};
  const radius = lightRadius(spec.range, dpi, lighting.radius);
  if (!(radius > 0) || !Number.isFinite(marker.position.x)
      || !Number.isFinite(marker.position.y)) return [];

  const centre = { x: marker.position.x, y: marker.position.y };
  const inReach = segmentsInReach(centre, radius, segments);

  /* THE PRE-GATE. When the lamp is only to show where somebody can see,
   * and no part of its pool is in anybody's line of sight, there is
   * nothing to draw -- so no effect is created, rather than one created
   * and then masked to nothing. An unexplored building costs no shader
   * time at all, which is the common case and most of why seven viewers
   * per lamp is affordable. */
  /* Against EVERY wall on the floor, not just the ones near the lamp.
   * A wall that hides a lamp from somebody across the room is nowhere
   * near the lamp -- it is next to the viewer, or halfway between -- and
   * testing only the lamp's own neighbourhood declared it visible.
   *
   * This is also the division of labour that makes the per-pixel mask
   * affordable. The ray from a distant viewer to a pixel can be blocked
   * anywhere along its length, which is unbounded geometry; the shader
   * only carries the walls near its own tile. So the exact question --
   * can anyone see this lamp at all -- is answered here, in JavaScript,
   * where the whole floor is available and nine rays per viewer is
   * nothing. The shader then refines WHICH PART of a lamp that somebody
   * can see is lit, using local walls, which is the case that actually
   * comes up: seeing into a room through its doorway. */
  if (lighting.seenOnly && !poolIsSeen(centre, radius, viewers, segments)) {
    return [];
  }

  const rgb = (lighting.tint ? parseLightColour(lighting.tint) : null)
    || parseLightColour(spec.color) || WARM;
  const seen = lighting.seenOnly ? viewersFor(centre, radius, viewers) : [];
  const brightness = lightBrightness(spec.intensity, lighting.brightness);
  const flameSeed = seedFrom(marker.id);

  /* Split until each piece carries a workable number of walls. The
   * margin is the penumbra's outermost ray plus a little: those rays run
   * slightly to the side of the line being shaded, so a wall just
   * outside the tile can still matter to it. */
  const box = { x: centre.x - radius, y: centre.y - radius,
                width: radius * 2, height: radius * 2 };
  const tiles = tilesFor(centre, box, inReach, MAX_OCCLUDERS,
                         MAX_TILE_DEPTH, radius * (PENUMBRA + 0.03));

  return tiles.map((tile, i) => {
    const origin = { x: tile.rect.x, y: tile.rect.y };
    const occ = localise(tile.segments, origin, centre, MAX_OCCLUDERS);
    const uniforms = [
      // The lamp is no longer the middle of its box, so it is passed.
      { name: "lamp", value: { x: centre.x - origin.x, y: centre.y - origin.y } },
      { name: "reach", value: radius },
      { name: "tint", value: { x: rgb.r, y: rgb.g, z: rgb.b } },
      { name: "brightness", value: brightness },
      { name: "flicker", value: lighting.flicker },
      // A touch over two cycles a second at the default speed: slow
      // enough to read as a flame rather than a fault, fast enough to be
      // alive. Seeded per LAMP, not per tile, or a split pool would
      // flicker out of step with itself.
      { name: "rate", value: 2.2 * lighting.speed },
      { name: "seed", value: flameSeed },
      { name: "segCount", value: occ.length },
      { name: "castShadows", value: lighting.shadows ? 1 : 0 },
      // Zero means "nobody is masking this", which the shader reads as
      // fully seen -- so switching the setting off needs no other change.
      { name: "viewerCount", value: seen.length },
    ];
    for (let j = 0; j < MAX_OCCLUDERS; j++) {
      const sg = occ[j];
      uniforms.push({ name: `segA${j}`,
                      value: sg ? { x: sg[0].x, y: sg[0].y } : { x: 0, y: 0 } });
      uniforms.push({ name: `segB${j}`,
                      value: sg ? { x: sg[1].x, y: sg[1].y } : { x: 0, y: 0 } });
    }
    for (let j = 0; j < MAX_VIEWERS; j++) {
      const v = seen[j];
      uniforms.push({ name: `viewer${j}`,
                      value: v ? { x: v.x - (origin.x - box.x),
                                   y: v.y - (origin.y - box.y) }
                               : { x: 0, y: 0 } });
    }

    return {
      // One key per tile, so tiles are added, updated and removed on
      // their own -- a token walking past only changes the tiles it can
      // newly see into.
      of: tiles.length === 1 ? marker.id : `${marker.id}#${i}`,
      lamp: marker.id,
      kind: "glow",
      dropped: tile.dropped,
      // A standalone effect "takes the width, height and position values
      // of the item and draws a rectangle", so position is the corner.
      position: origin,
      width: tile.rect.width,
      height: tile.rect.height,
      uniforms,
    };
  });
}

export function planGlows(markers, opts) {
  if (!opts.lighting.glow) return [];
  const out = [];
  for (const m of markers) out.push(...glowsFor(m, opts));
  return out;
}

/* What changed since last time.
 *
 * Local items are cheap but not free, and the scene emits a change for
 * every token drag, so rebuilding every glow on every event would mean
 * tearing down and recreating a dozen shaders several times a second.
 * Comparing the plans means a token walking past a lamp costs one string
 * compare. The flicker survives a rebuild regardless -- `time` is the
 * host's clock, not an item's -- but the churn is not worth paying.
 */
/* What changed, split by whether it can be changed in place.
 *
 * An effect's UNIFORMS can be updated; its position and size cannot --
 * or rather they can, but a standalone effect's box is what the shader's
 * coordinate space is built from, so moving it means the occluders and
 * viewers inside it are all in the wrong place and have to be recomputed
 * anyway. So the two are separated:
 *
 *   update   same box, different numbers. This is the hot path, and the
 *            reason it exists: a token walking past a lamp changes the
 *            viewer uniforms on every frame of the drag, and tearing
 *            down and rebuilding a dozen shaders sixty times a second to
 *            express that would be absurd.
 *   add/remove   a new lamp, a lamp that left, or a box that resized.
 */
export function diffGlows(plan, previous) {
  const shapeKey = (g) =>
    `${g.kind}|${g.position.x},${g.position.y}|${g.width}x${g.height}`;
  const entry = (g) => ({ shape: shapeKey(g), uniforms: JSON.stringify(g.uniforms) });
  const now = new Map(plan.map((g) => [g.of, entry(g)]));
  const was = previous instanceof Map ? previous : new Map();

  const add = [];
  const update = [];
  const remove = [];
  for (const g of plan) {
    const before = was.get(g.of);
    if (!before) { add.push(g); continue; }
    if (before.shape !== entry(g).shape) { remove.push(g.of); add.push(g); continue; }
    if (before.uniforms !== entry(g).uniforms) update.push(g);
  }
  for (const id of was.keys()) if (!now.has(id)) remove.push(id);
  return { add, update, remove, next: now };
}
