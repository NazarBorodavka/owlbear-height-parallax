/* The pinhole geometry that the whole height illusion rests on.
 *
 * This module is deliberately tiny, dependency-free and pure: the same
 * four functions are needed in three places that cannot share a runtime
 * -- the Phase 0 WebGL spike (as GLSL), the extension's SKSL viewport
 * effect (as SKSL), and plain JS on the extension side when it has to
 * compute where a token's visual-offset child item goes (HANDOFF 6.6).
 * Keeping them here, tested, means the GLSL/SKSL transliterations have
 * something to be checked against instead of each being re-derived.
 *
 * HANDOFF 6.4 states the forward formula as
 *
 *     displacement  =  h * r / (H - h)
 *
 * for a feature of height h at horizontal distance r from the nadir (the
 * plan-view point directly below the viewpoint), with H the viewpoint's
 * height above the tabletop. That is exact pinhole/similar-triangles, and
 * it is what forwardScale() returns, as a factor on the vector (q - N)
 * rather than as a scalar distance, so callers never need the length.
 *
 * NAMING, and a correction to how the handoff frames it: the handoff
 * calls H "the projector height" throughout, because it inherited the
 * number from the sibling project's marker-OCCLUSION research, where the
 * pinhole genuinely is the projector (that work asked which real markers
 * a real projector's light could not reach). Here nothing is physically
 * occluding anything -- the table is flat and the structure is painted
 * on. What makes painted structure read as 3D is that it matches what an
 * EYE at a given point would see, so the pinhole that matters is the
 * VIEWER's eye, not the lamp. The formula is identical either way; only
 * the numbers H and N differ, and they differ a lot (a 220cm ceiling
 * projector vs a ~70cm seated eye is a ~3x difference in displacement),
 * which is exactly what Phase 0 exists to judge. Hence "eye" here.
 */

/* Factor on (q - N) giving the OUTWARD displacement of a feature of
 * height h sitting at plan position q. Add it to (q - N) -- equivalently
 * multiply (q - N) by (1 + forwardScale(...)) -- to get where the
 * feature must be DRAWN on the flat table. See forwardProject().
 *
 * h is clamped below H: a feature at or above eye height has no finite
 * drawn position (it would project to the horizon or behind the eye), and
 * a NaN leaking into an item position would be far worse than a clamp.
 */
export function forwardScale(h, H) {
  if (!(H > 0)) return 0;
  const hc = Math.min(Math.max(h, 0), H * 0.98);
  return hc / (H - hc);
}

/* Where a feature at plan point q, height h, must be drawn on the table
 * so that an eye at (N, H) sees it in the right place.
 * q, N are {x, y}; all lengths in the same unit (mm throughout this repo).
 */
export function forwardProject(q, N, h, H) {
  const s = forwardScale(h, H);
  return { x: q.x + (q.x - N.x) * s, y: q.y + (q.y - N.y) * s };
}

/* The inverse, and the one the shader actually runs: a factor t on
 * (p - N) giving which plan point a given DRAWN pixel p is showing, if
 * what it shows lives at height h.
 *
 *     t = (H - h) / H
 *
 * Note this is a plain lerp toward the nadir with no division by a
 * height-dependent term, i.e. the EXACT inverse is as cheap as the
 * approximation the handoff offers for the forward direction. So the
 * shader should never use the approximation; only the forward direction
 * (6.6's child-item offset, computed once per item in JS) has any reason
 * to, and it has no reason either, for the same cost argument. The spike
 * implements both only to measure how wrong the approximation looks --
 * see approxInverseScale().
 *
 * t doubles as the ray parameter: a ray from the eye to the table point p
 * is, in plan view, N + t * (p - N), and its height is H * (1 - t). So
 * t = 0 is the eye's nadir, t = 1 is the tabletop at p, and a SMALLER t
 * is a hit nearer the eye -- which is why the renderer keeps the minimum
 * t over all candidate surfaces.
 */
export function inverseScale(h, H) {
  if (!(H > 0)) return 1;
  return Math.min(Math.max((H - h) / H, 0), 1);
}

/* Height along that ray at plan parameter t. Inverse of inverseScale. */
export function heightAtScale(t, H) {
  return H * (1 - t);
}

/* The handoff's small-h approximation, displacement ~= h * r / H, written
 * as an inverse scale so the spike can render an entire frame under it
 * and the two can be A/B'd honestly. Inverting
 *     p = N + (q - N) * (1 + h/H)
 * gives t = H / (H + h).
 */
export function approxInverseScale(h, H) {
  if (!(H > 0)) return 1;
  return Math.min(Math.max(H / (H + h), 0), 1);
}

/* Plan-view error, in length units, between the exact mapping and the
 * small-h approximation for a pixel r away from the nadir:
 *
 *     |(H-h)/H - H/(H+h)| * r  =  r * h^2 / (H * (H + h))
 *
 * Quadratic in h, so it vanishes fast for table-scale heights; the spike
 * reports it in PIXELS, because sub-pixel is the only threshold that
 * matters when deciding whether the approximation is acceptable.
 */
export function approxErrorAt(r, h, H) {
  if (!(H > 0)) return 0;
  return Math.abs(r) * h * h / (H * (H + h));
}
