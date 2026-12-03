/* Phase 2: the visibility rule engine (HANDOFF 6.3).
 *
 * The rule itself is one line. Everything else in this file is about not
 * doing damage with it.
 *
 * THE PREDICATE, exactly as the handoff states it:
 *
 *     item is hidden  <=>  E layer L : L.enabled & L.hidesBelow
 *                                      & L.heightCells > item.heightCells
 *
 * Note the STRICT >. A token standing ON a roof has the roof's own height
 * and is not hidden by it; a token under the roof has a smaller height and
 * is. That one character is the whole feature, which is why it has a test
 * of its own rather than being left implicit in a bigger one.
 *
 * WHY THIS IS NOT JUST A map() OVER ITEMS:
 *
 *  1. `visible` is not ours. A GM can hide a token by hand, for reasons
 *     that have nothing to do with height. If this engine simply wrote
 *     `visible = !hidden` it would un-hide that token the moment any
 *     layer was toggled, silently undoing a deliberate act with no trace.
 *     So every item this engine hides is MARKED, and it only ever reveals
 *     items carrying its own mark. An item hidden by anyone else stays
 *     hidden and never acquires the mark, so it is never revealed either.
 *
 *  2. It must be cheap to run and produce nothing when nothing changed.
 *     The token tracker writes positions continuously on the projector
 *     machine, so OBR.scene.items.onChange fires constantly there. A plan
 *     is computed in memory from those events, and a scene write only
 *     happens when the plan is non-empty -- which, for a position-only
 *     change, it never is. HANDOFF 4.3 is about exactly this.
 */
import {
  HEIGHT_KEY, MEMBER_KEY, NAMESPACE, isConfigured, itemHeight, itemLayerMember,
} from "./config.mjs";

/* The mark. Our namespace, so it falls under the same guarantee as
 * everything else this extension writes (HANDOFF 4.2). */
export const HIDDEN_KEY = `${NAMESPACE}/hiddenByLayer`;

/* Which item layers take part.
 *
 * A judgement call, and the dangerous one is MAP: the base map image sits
 * at ground level, so a literal reading of the predicate would hide the
 * entire map behind any enabled roof. GRID, FOG and the transient layers
 * are excluded for the same kind of reason -- hiding them would be
 * meaningless at best. DRAWING is included deliberately: furniture drawn
 * inside a building should disappear with the building's interior, which
 * is the whole point of the roof case.
 */
export const PARTICIPATING_LAYERS = new Set([
  "CHARACTER", "MOUNT", "PROP", "ATTACHMENT", "NOTE", "TEXT", "DRAWING",
]);

export function participates(item) {
  if (!item) return false;
  // A map-layer item is excluded by default, for the reason above -- but
  // not when the GM has explicitly bound it to a floor. That binding is
  // the statement "this image IS that floor", and acting on it is the
  // whole point of having made it. Without this exception a floor's
  // artwork could never be swapped, which is the one thing floor artwork
  // needs to do.
  if (itemLayerMember(item) !== null) return true;
  return PARTICIPATING_LAYERS.has(item.layer);
}

/* An item bound to a layer disappears with that layer.
 *
 * This is what makes a floor's artwork swap on its own: the ground floor
 * image is hidden by the height rule as soon as an upper floor is shown
 * (its height is below that floor's), and the upper floor's image is
 * hidden by THIS rule as soon as that floor is switched off. Between the
 * two, exactly one floor's artwork is visible at a time, with no
 * special-casing of "which is the topmost enabled layer".
 *
 * A binding to a slot with no height set is dormant rather than
 * hiding: clearing a slot's height should not make artwork vanish with
 * no obvious cause.
 */
export function boundToDisabledLayer(cfg, item) {
  const slot = itemLayerMember(item);
  if (slot === null) return false;
  const layer = cfg.layers[slot];
  return isConfigured(layer) && !layer.enabled;
}

/* HANDOFF 6.3's predicate. A plain loop over the five slots rather than a
 * lookup table, exactly as the handoff asks, because that is what makes
 * several enabled layers compose without special cases: a roof and a tree
 * canopy both enabled hide an item if EITHER is taller than it. */
export function isHiddenByLayers(cfg, heightCells) {
  for (const l of cfg.layers) {
    if (!isConfigured(l)) continue;
    if (!l.enabled || !l.hidesBelow) continue;
    if (l.heightCells > heightCells) return true;
  }
  return false;
}

export function markedByUs(item) {
  return !!(item && item.metadata && item.metadata[HIDDEN_KEY] === true);
}

/* What would have to change in the scene for it to match the config.
 * Pure: takes items, returns ids. Nothing here touches the SDK, which is
 * what lets the whole rule be tested against synthetic items before it is
 * ever wired to a real scene (HANDOFF 7, Phase 2).
 */
export function planVisibility(cfg, items) {
  const hide = [];
  const show = [];
  for (const item of items) {
    if (!participates(item)) continue;
    const hidden = boundToDisabledLayer(cfg, item)
      || isHiddenByLayers(cfg, itemHeight(item));
    if (hidden) {
      // Already invisible? Then either we hid it (nothing to do) or the
      // GM did (leave it alone, and do NOT mark it -- marking it would
      // make us reveal it later, which is the GM's decision to reverse).
      if (item.visible) hide.push(item.id);
    } else if (!item.visible && markedByUs(item)) {
      show.push(item.id);
    }
  }
  return { hide, show };
}

/* Every item this engine is currently hiding, for the panel's readout and
 * for the "show everything again" escape hatch. That escape hatch is not
 * a nicety: these writes are global and persist in the scene file, so
 * without it an uninstalled or broken extension could leave tokens hidden
 * with no obvious way to get them back. */
export function itemsHiddenByUs(items) {
  return items.filter((it) => markedByUs(it) && !it.visible).map((it) => it.id);
}

/* The two mutations, as draft callbacks, kept here so that the only code
 * that ever writes `visible` sits next to the rule that justifies it.
 * Note what neither of them touches: position. */
export function applyHide(draft) {
  draft.visible = false;
  draft.metadata[HIDDEN_KEY] = true;
}
export function applyShow(draft) {
  draft.visible = true;
  delete draft.metadata[HIDDEN_KEY];
}

/* A compact signature of everything the plan depends on, used to skip
 * recomputation when an item event carried no relevant change. The
 * tracker's position writes land here as an identical signature, so they
 * cost one string comparison and no scene write. */
export function relevantSignature(items) {
  let s = "";
  for (const it of items) {
    if (!participates(it)) continue;
    const md = it.metadata || {};
    const h = md[HEIGHT_KEY];
    const m = md[MEMBER_KEY];
    /* Smoke's vision switch is in here because the pass that drives it
     * runs off this signature: a floor change that altered nothing else
     * would otherwise never trigger it again. */
    const v = md["com.battle-system.smoke/hasVision"];
    s += `${it.id}:${h === undefined ? "" : h}:${m === undefined ? "" : m}`
       + `:${v === undefined ? "" : (v ? 1 : 0)}`
       + `:${it.visible ? 1 : 0}:${markedByUs(it) ? 1 : 0};`;
  }
  return s;
}
