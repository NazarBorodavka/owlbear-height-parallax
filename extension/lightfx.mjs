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
 * into generated source. That makes this a real cost: the generated
 * shader grows with it, and each segment is tested three times per pixel
 * for the penumbra. Twelve covers a room and its doorways, which is what
 * a lamp's reach actually contains. */
export const MAX_OCCLUDERS = 12;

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

/* How many pairs of eyes one lamp's pool can be masked by.
 *
 * Same constraint as the occluders -- no uniform arrays, so each viewer
 * is a uniform and the test is unrolled -- but a tighter budget, because
 * every viewer costs another ray through every occluder. Three is a party
 * split across one lamp's reach, which is already an unusual amount of
 * light to be standing in. Beyond that the nearest three win, and a
 * fourth standing with them changes nothing anybody can see. */
export const MAX_VIEWERS = 3;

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

/* The segments that can shadow a glow at `centre` of radius `radius`,
 * nearest first, in the glow box's own coordinates.
 *
 * Box-local rather than scene coordinates because that is the space the
 * shader works in: an EFFECT's shader is handed coordinates from 0 to
 * `size`, so handing it scene coordinates would mean passing the box's
 * origin too and subtracting it per pixel, for nothing. */
export function occludersFor(centre, radius, segments, max = MAX_OCCLUDERS) {
  const near = [];
  for (const [a, b] of segments) {
    const d = distToSegment(centre, a, b);
    if (d > radius) continue;
    near.push({ d, a, b });
  }
  near.sort((x, y) => x.d - y.d);
  const ox = centre.x - radius, oy = centre.y - radius;
  return near.slice(0, max).map(({ a, b }) => [
    { x: a.x - ox, y: a.y - oy },
    { x: b.x - ox, y: b.y - oy },
  ]);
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
  // xy is where the eyes are, z is how far they see -- packed into one
  // vec3 because every uniform is a separate declaration and a separate
  // line of generated shader.
  const views = [];
  for (let i = 0; i < MAX_VIEWERS; i++) views.push(`uniform vec3 viewer${i};`);
  return `
uniform vec2 size;
uniform float time;

uniform vec3 tint;
uniform float brightness;
uniform float flicker;
uniform float rate;
uniform float seed;
uniform float segCount;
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
  vec2 c = size * 0.5;
  float R = min(c.x, c.y);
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
   * shadow's edge without tracing a fan of them. */
  float lit = 1.0;
  if (segCount > 0.5) {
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

  float x = brightness * fall * max(f, 0.0) * lit * seenBy(coord);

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
    tests.push(`  if (viewerCount > ${i}.5) `
      + `seen = max(seen, viewerSees(viewer${i}, p));`);
  }
  return `
float viewerSees(vec3 v, vec2 p) {
  float dv = distance(p, v.xy);
  if (dv > v.z) return 0.0;
  /* Faded at the limit of sight rather than cut off there. A hard cut
   * draws a crisp circle of lamplight centred on the TOKEN, which looks
   * like a bug in a way that a soft one does not. */
  float edge = 1.0 - smoothstep(v.z * 0.8, v.z, dv);
  if (edge <= 0.0) return 0.0;
  return edge * (1.0 - rayBlocked(v.xy, p));
}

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
/* The eyes that can reach into this lamp's pool, nearest first, in the
 * glow box's own coordinates -- the same space the occluders are in, and
 * the space the shader works in.
 *
 * `viewers` are in scene units: { x, y, radius }, one per token the fog
 * extension gives vision to. A viewer standing well outside the box can
 * still see into it, so the filter is on whether its SIGHT reaches the
 * box rather than on whether it stands in it. */
export function viewersFor(centre, radius, viewers, max = MAX_VIEWERS) {
  const near = [];
  for (const v of viewers || []) {
    if (![v.x, v.y, v.radius].every(Number.isFinite) || !(v.radius > 0)) continue;
    const d = Math.hypot(v.x - centre.x, v.y - centre.y);
    if (d > v.radius + radius) continue;      // its sight cannot reach
    near.push({ d, v });
  }
  near.sort((a, b) => a.d - b.d);
  const ox = centre.x - radius, oy = centre.y - radius;
  return near.slice(0, max)
    .map(({ v }) => ({ x: v.x - ox, y: v.y - oy, radius: v.radius }));
}

export function glowFor(marker, { lighting, dpi, segments = [], viewers = [] }) {
  if (!marker || !marker.position) return null;
  const spec = (marker.metadata || {})[LIGHT_KEY] || {};
  const radius = lightRadius(spec.range, dpi, lighting.radius);
  if (!(radius > 0) || !Number.isFinite(marker.position.x)
      || !Number.isFinite(marker.position.y)) return null;

  const centre = { x: marker.position.x, y: marker.position.y };

  /* THE PRE-GATE. When the lamp is only to show where somebody can see,
   * and nobody's sight reaches it at all, there is nothing to draw --
   * so the effect is not created rather than created and masked to
   * nothing. An unexplored building costs no shader time at all, which
   * is the common case and the whole reason this is affordable. */
  const seen = lighting.seenOnly
    ? viewersFor(centre, radius, viewers) : [];
  if (lighting.seenOnly && !seen.length) return null;

  const rgb = (lighting.tint ? parseLightColour(lighting.tint) : null)
    || parseLightColour(spec.color) || WARM;
  const occ = lighting.shadows
    ? occludersFor(centre, radius, segments) : [];

  const uniforms = [
    { name: "tint", value: { x: rgb.r, y: rgb.g, z: rgb.b } },
    { name: "brightness", value: lightBrightness(spec.intensity, lighting.brightness) },
    { name: "flicker", value: lighting.flicker },
    // A touch over two cycles a second at the default speed: slow enough
    // to read as a flame rather than a fault, fast enough to be alive.
    { name: "rate", value: 2.2 * lighting.speed },
    { name: "seed", value: seedFrom(marker.id) },
    { name: "segCount", value: occ.length },
    // Zero means "nobody is masking this", which the shader reads as
    // fully seen -- so switching the setting off needs no other change.
    { name: "viewerCount", value: seen.length },
  ];
  for (let i = 0; i < MAX_OCCLUDERS; i++) {
    const s = occ[i];
    uniforms.push({ name: `segA${i}`, value: s ? { x: s[0].x, y: s[0].y } : { x: 0, y: 0 } });
    uniforms.push({ name: `segB${i}`, value: s ? { x: s[1].x, y: s[1].y } : { x: 0, y: 0 } });
  }
  for (let i = 0; i < MAX_VIEWERS; i++) {
    const v = seen[i];
    uniforms.push({ name: `viewer${i}`,
                    value: v ? { x: v.x, y: v.y, z: v.radius }
                             : { x: 0, y: 0, z: 0 } });
  }

  return {
    of: marker.id,
    kind: "glow",
    // A standalone effect "takes the width, height and position values of
    // the item and draws a rectangle", so position is the rectangle's
    // corner and the lamp is at its middle.
    position: { x: centre.x - radius, y: centre.y - radius },
    width: radius * 2,
    height: radius * 2,
    uniforms,
  };
}

/* Every glow the scene should currently have.
 *
 * `markers` is already filtered to the floor being shown by the caller,
 * because which floor that is belongs to the floor logic and not here.
 */
export function planGlows(markers, opts) {
  if (!opts.lighting.glow) return [];
  const out = [];
  for (const m of markers) {
    const g = glowFor(m, opts);
    if (g) out.push(g);
  }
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
