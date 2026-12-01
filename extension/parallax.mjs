/* Parallax, without a shader.
 *
 * HANDOFF 3.2 planned this as an SKSL `EFFECT` item: a viewport-wide
 * fragment shader displacing each pixel by h*r/(H-h). That is closed
 * off. The host's addItems accepts only
 *
 *   CURVE, IMAGE, LABEL, LINE, POINTER, RULER, SHAPE, TEXT, PATH
 *
 * -- the same list that already refused WALL and LIGHT. EFFECT is not on
 * it, so an extension cannot put a shader in a scene at all.
 *
 * It turns out not to matter, because a floor is FLAT. The exact pinhole
 * map for a point at plan position q and height h, seen from a viewpoint
 * H above the nadir N, is
 *
 *     p = N + (q - N) * H / (H - h)
 *
 * and when every point of a thing shares one h -- which is precisely
 * what a floor's artwork is -- that is a uniform scale about N by
 * k = H/(H-h). No per-pixel work, no shader: an image item's own
 * position and scale express it exactly.
 *
 *     position' = N + (position - N) * k
 *     scale'    = scale * k
 *
 * Those two together map every point of the image through the same
 * transform, whatever the image is anchored by: a point d from the
 * anchor lands at N + (q-N)k + dk = N + (q+d-N)k.
 *
 * The nadir is the middle of the projected image, which is the middle of
 * the view (HANDOFF 6.4), so it moves as the map is panned -- and the
 * floors sliding against each other as it moves is the parallax.
 *
 * What this cannot do is show the SIDE of anything: walls have no
 * thickness here, only floors are drawn. That is the real cost of losing
 * the shader, and it is worth knowing before judging the result.
 */

export const PARALLAX_BASE_KEY = "com.candlewickstudio.heightlayers/parallaxBase";

/* k = H/(H-h), with both in the same unit. Clamped well below the
 * viewpoint: a floor at eye height would scale to infinity, and a NaN
 * reaching an item's position is far worse than a cap. */
export function parallaxScale(heightCells, viewpointCells) {
  if (!(viewpointCells > 0)) return 1;
  const h = Math.min(Math.max(heightCells || 0, 0), viewpointCells * 0.8);
  return viewpointCells / (viewpointCells - h);
}

export function parallaxPlace(base, nadir, k) {
  return {
    position: {
      x: nadir.x + (base.position.x - nadir.x) * k,
      y: nadir.y + (base.position.y - nadir.y) * k,
    },
    scale: { x: base.scale.x * k, y: base.scale.y * k },
  };
}

/* The untouched position and scale, remembered on the item itself the
 * first time it is moved. Without it there is no way back: the second
 * frame would otherwise take the first frame's output as its input and
 * the floor would fly off the map. */
export function baseOf(item) {
  const saved = item.metadata && item.metadata[PARALLAX_BASE_KEY];
  if (saved && saved.position && saved.scale
      && Number.isFinite(saved.position.x) && Number.isFinite(saved.scale.x)) {
    return saved;
  }
  return { position: { ...item.position }, scale: { ...item.scale } };
}

const near = (a, b) => Math.abs(a - b) < 0.5;

/* What each parallaxed item should look like now.
 *
 * Only items bound to a layer take part, which means only things this
 * extension placed and the GM pointed at a floor. Nothing the token
 * tracker owns is ever touched -- HANDOFF 4.1 -- because nothing it owns
 * is bound to a layer.
 */
export function planParallax(cfg, items, nadir, {
  memberKey, viewpointCells, enabled,
}) {
  const updates = [];
  for (const it of items) {
    const slot = it.metadata && it.metadata[memberKey];
    if (typeof slot !== "number") continue;
    const base = baseOf(it);
    const layer = cfg.layers[slot];
    const h = (enabled && layer && layer.heightCells) || 0;
    const want = (enabled && nadir)
      ? parallaxPlace(base, nadir, parallaxScale(h, viewpointCells))
      : base;
    if (near(it.position.x, want.position.x) && near(it.position.y, want.position.y)
        && Math.abs(it.scale.x - want.scale.x) < 1e-4) {
      continue;
    }
    updates.push({ id: it.id, ...want, base });
  }
  return updates;
}
