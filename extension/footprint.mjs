/* The outline of the built area, from the wall segments.
 *
 * Wanted so that fog can cover the inside of a building and leave the
 * outdoors clear. The shape is not in the file -- Universal VTT gives
 * wall SEGMENTS, with gaps where the doors and windows are -- so the
 * rooms are not closed loops and cannot simply be traced.
 *
 * Rasterise instead: mark every cell a wall crosses, flood the outside
 * from the border, and whatever the flood did not reach is inside. Door
 * and window spans are drawn in as walls first, or the flood leaks
 * through every doorway and nothing is ever inside. The result is traced
 * back into polygons.
 *
 * Grid-aligned and therefore a little blocky, which is unimportant for
 * fog and keeps the whole thing exact, cheap and testable: no
 * floating-point polygon union, no winding rules, no degenerate cases.
 */

/* One sample per quarter cell. Finer than a wall is thick, coarse enough
 * that a whole map is thousands of samples rather than millions. */
export const SAMPLES_PER_CELL = 4;

function markSegment(mask, w, h, ax, ay, bx, by) {
  // Integer-ish line walk, sampling densely enough never to skip a cell.
  const steps = Math.max(Math.abs(bx - ax), Math.abs(by - ay)) * 2 + 1;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const x = Math.round(ax + (bx - ax) * t);
    const y = Math.round(ay + (by - ay) * t);
    if (x >= 0 && y >= 0 && x < w && y < h) mask[y * w + x] = 1;
  }
}

/* segments: [{ a: {x,y}, b: {x,y} }, ...] in scene units.
 * dpi: scene units per grid cell.
 */
export function builtArea(segments, dpi) {
  if (!segments.length || !(dpi > 0)) return null;
  const res = dpi / SAMPLES_PER_CELL;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const s of segments) {
    minX = Math.min(minX, s.a.x, s.b.x); maxX = Math.max(maxX, s.a.x, s.b.x);
    minY = Math.min(minY, s.a.y, s.b.y); maxY = Math.max(maxY, s.a.y, s.b.y);
  }
  // A one-cell margin all round, so the flood always has somewhere
  // outside the building to start from.
  const pad = dpi;
  minX -= pad; minY -= pad; maxX += pad; maxY += pad;
  const w = Math.ceil((maxX - minX) / res) + 1;
  const h = Math.ceil((maxY - minY) / res) + 1;
  if (!(w > 2) || !(h > 2) || w * h > 4e6) return null;

  const mask = new Uint8Array(w * h);
  for (const s of segments) {
    markSegment(mask, w, h,
      (s.a.x - minX) / res, (s.a.y - minY) / res,
      (s.b.x - minX) / res, (s.b.y - minY) / res);
  }

  /* Flood the outside from the border. Four-connected on purpose: an
   * eight-connected flood squeezes through a diagonal join between two
   * wall samples and leaks into the building. */
  const outside = new Uint8Array(w * h);
  const stack = [];
  for (let x = 0; x < w; x++) { stack.push(x, 0, x, h - 1); }
  for (let y = 0; y < h; y++) { stack.push(0, y, w - 1, y); }
  while (stack.length) {
    const y = stack.pop(), x = stack.pop();
    if (x < 0 || y < 0 || x >= w || y >= h) continue;
    const i = y * w + x;
    if (outside[i] || mask[i]) continue;
    outside[i] = 1;
    stack.push(x + 1, y, x - 1, y, x, y + 1, x, y - 1);
  }

  return { w, h, res, minX, minY, mask, outside,
           inside: (x, y) => !outside[y * w + x] };
}

/* Trace the boundary of the built area as axis-aligned polygons, one per
 * connected piece, in scene units.
 *
 * Every sample that is inside contributes its four edges; edges shared by
 * two inside samples cancel, leaving exactly the boundary. The surviving
 * edges are then chained into loops. Simple, and it cannot produce a
 * self-intersecting result the way marching squares can at a saddle.
 */
export function footprintPolygons(segments, dpi) {
  const area = builtArea(segments, dpi);
  if (!area) return [];
  const { w, h, res, minX, minY, inside } = area;
  const edges = new Map();            // "x,y|x,y" -> [from, to]
  const key = (x, y) => `${x},${y}`;
  const add = (ax, ay, bx, by) => {
    const back = `${key(bx, by)}|${key(ax, ay)}`;
    if (edges.has(back)) { edges.delete(back); return; }   // shared: cancel
    edges.set(`${key(ax, ay)}|${key(bx, by)}`, [ax, ay, bx, by]);
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!inside(x, y)) continue;
      add(x, y, x + 1, y);                 // clockwise around the sample
      add(x + 1, y, x + 1, y + 1);
      add(x + 1, y + 1, x, y + 1);
      add(x, y + 1, x, y);
    }
  }
  // Chain the surviving edges into loops.
  const from = new Map();
  for (const [, e] of edges) {
    const k = key(e[0], e[1]);
    if (!from.has(k)) from.set(k, []);
    from.get(k).push(e);
  }
  const polys = [];
  for (const [, list] of from) {
    while (list.length) {
      let e = list.pop();
      const loop = [[e[0], e[1]]];
      let guard = 0;
      while (guard++ < 1e6) {
        loop.push([e[2], e[3]]);
        const next = from.get(key(e[2], e[3]));
        if (!next || !next.length) break;
        e = next.pop();
        if (e[2] === loop[0][0] && e[3] === loop[0][1]) { loop.push([e[2], e[3]]); break; }
      }
      /* Drop the repeated closing point before simplifying. Left in, it
       * is its own predecessor, the turn there measures zero, and the
       * corner the loop started at is thrown away -- a rectangle comes
       * out with three corners. */
      const first = loop[0], last = loop[loop.length - 1];
      if (loop.length > 1 && first[0] === last[0] && first[1] === last[1]) loop.pop();
      if (loop.length >= 4) {
        /* Half a sample back. A sample at index x is CENTRED on
         * minX + x*res, so the square it occupies runs from x-0.5 to
         * x+0.5; tracing its corners as x..x+1 draws the whole outline
         * half a sample to the right and down, which is exactly how it
         * looked on the map. */
        polys.push(simplify(loop).map(([x, y]) =>
          ({ x: minX + (x - 0.5) * res, y: minY + (y - 0.5) * res })));
      }
    }
  }
  return polys;
}

/* Drop points that lie on a straight run: a rasterised wall is hundreds
 * of collinear samples, and fog does not need them. */
function simplify(loop) {
  const out = [];
  for (let i = 0; i < loop.length; i++) {
    const p = loop[(i + loop.length - 1) % loop.length];
    const c = loop[i];
    const n = loop[(i + 1) % loop.length];
    const cross = (c[0] - p[0]) * (n[1] - c[1]) - (c[1] - p[1]) * (n[0] - c[0]);
    if (cross !== 0) out.push(c);
  }
  return out.length >= 3 ? out : loop;
}

/* The outdoors: everything on the map EXCEPT the built area.
 *
 * Expressed as one path -- the map's rectangle, then each building
 * outline as a hole -- so an even-odd fill leaves exactly the outside.
 *
 * This is the shape that matters, not the building's. With the scene's
 * fog filled, a fog region is an area that has been REVEALED: the map
 * starts covered and vision uncovers it. So fogging the building would
 * fog what is already fogged and reveal nothing, while revealing the
 * outdoors leaves the rooms under dynamic fog for tokens to explore --
 * which is the thing actually wanted.
 */
export function outdoorsPath(polys, mapRect) {
  if (!polys.length || !mapRect || !(mapRect.w > 0) || !(mapRect.h > 0)) return null;
  const ring = (pts) => pts.map((p, i) => [i === 0 ? 0 : 1, p.x, p.y]);
  return [
    ...ring([
      { x: mapRect.x, y: mapRect.y },
      { x: mapRect.x + mapRect.w, y: mapRect.y },
      { x: mapRect.x + mapRect.w, y: mapRect.y + mapRect.h },
      { x: mapRect.x, y: mapRect.y + mapRect.h },
    ]),
    ...polys.flatMap(ring),
  ];
}
