/* HANDOFF 7 Phase 2: "This is pure logic and unit-testable without any
 * Owlbear rendering -- test it with synthetic items before wiring it to
 * real OBR.scene.items.onChange."
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultConfig, HEIGHT_KEY } from "./config.mjs";
import {
  HIDDEN_KEY, PARTICIPATING_LAYERS, participates, isHiddenByLayers,
  planVisibility, itemsHiddenByUs, applyHide, applyShow, relevantSignature,
} from "./visibility.mjs";

/* A scene shaped like the handoff's own example: a roof at 3 and a tree
 * canopy at 2, both of which hide what is below them. */
function scene() {
  const c = defaultConfig();
  c.layers[0] = { ...c.layers[0], label: "Roof", heightCells: 3, enabled: true, hidesBelow: true };
  c.layers[1] = { ...c.layers[1], label: "Canopy", heightCells: 2, enabled: true, hidesBelow: true };
  return c;
}
const item = (id, h, over = {}) => ({
  id, name: id, layer: "CHARACTER", visible: true,
  position: { x: 1, y: 2 }, rotation: 0, scale: { x: 1, y: 1 },
  metadata: h === null ? {} : { [HEIGHT_KEY]: h },
  ...over,
});

test("the predicate is a strict >, so standing ON a roof is not hidden", () => {
  const c = scene();
  assert.equal(isHiddenByLayers(c, 3), false, "on the roof");
  assert.equal(isHiddenByLayers(c, 2.5), true, "between canopy and roof");
  assert.equal(isHiddenByLayers(c, 0), true, "on the ground, under both");
  assert.equal(isHiddenByLayers(c, 4), false, "above everything");
});

test("several enabled layers compose without special cases", () => {
  const c = scene();
  // An item at 2.5 is above the canopy but below the roof: either one
  // being taller is enough to hide it.
  assert.equal(isHiddenByLayers(c, 2.5), true);
  c.layers[0].enabled = false;                 // roof off
  assert.equal(isHiddenByLayers(c, 2.5), false, "now above the only live layer");
  assert.equal(isHiddenByLayers(c, 1), true, "still under the canopy");
  c.layers[1].enabled = false;                 // canopy off too
  assert.equal(isHiddenByLayers(c, 0), false, "nothing left to hide behind");
});

test("a layer that does not hide below it takes no part", () => {
  const c = scene();
  c.layers[0].hidesBelow = false;
  assert.equal(isHiddenByLayers(c, 2.5), false);
  assert.equal(isHiddenByLayers(c, 1), true, "the canopy still hides");
});

test("an unconfigured slot is not a layer, however it is flagged", () => {
  const c = defaultConfig();                   // all five slots empty
  for (const l of c.layers) { l.enabled = true; l.hidesBelow = true; }
  assert.equal(isHiddenByLayers(c, 0), false);
});

test("toggling a layer off reverses exactly what it hid", () => {
  const c = scene();
  const items = [item("ground", null), item("balcony", 2), item("onRoof", 3)];
  let plan = planVisibility(c, items);
  assert.deepEqual(plan.hide, ["ground", "balcony"]);
  assert.deepEqual(plan.show, []);

  // Apply, as the scene would.
  for (const it of items) if (plan.hide.includes(it.id)) applyHide(it);
  assert.equal(items[0].visible, false);
  assert.equal(items[2].visible, true, "the one standing on the roof is untouched");

  c.layers[0].enabled = false;
  c.layers[1].enabled = false;
  plan = planVisibility(c, items);
  assert.deepEqual(plan.show.sort(), ["balcony", "ground"]);
  for (const it of items) if (plan.show.includes(it.id)) applyShow(it);
  assert.ok(items.every((it) => it.visible));
  assert.ok(items.every((it) => !(HIDDEN_KEY in it.metadata)), "the mark is cleaned up");
});

test("an item the GM hid by hand is never revealed by a layer toggle", () => {
  // The failure this prevents: GM hides a token deliberately, later
  // toggles the roof off, and the token reappears with no explanation.
  const c = scene();
  const manual = item("manuallyHidden", null, { visible: false });
  let plan = planVisibility(c, [manual]);
  assert.deepEqual(plan.hide, [], "already invisible: nothing to do");
  assert.deepEqual(plan.show, []);
  assert.ok(!(HIDDEN_KEY in manual.metadata), "and it must not acquire our mark");

  c.layers[0].enabled = false;
  c.layers[1].enabled = false;
  plan = planVisibility(c, [manual]);
  assert.deepEqual(plan.show, [], "still not ours to reveal");
});

test("only items carrying our mark are revealed", () => {
  const c = defaultConfig();                   // nothing hides anything
  const ours = item("ours", null, { visible: false, metadata: { [HIDDEN_KEY]: true } });
  const theirs = item("theirs", null, { visible: false });
  const plan = planVisibility(c, [ours, theirs]);
  assert.deepEqual(plan.show, ["ours"]);
  assert.deepEqual(itemsHiddenByUs([ours, theirs]), ["ours"]);
});

test("the map, the grid and the fog never take part", () => {
  const c = scene();
  for (const layer of ["MAP", "GRID", "FOG", "POINTER", "RULER", "POST_PROCESS",
                       "CONTROL", "POPOVER"]) {
    assert.equal(participates(item("x", null, { layer })), false, layer);
  }
  // Hiding the MAP layer would hide the entire map behind any roof.
  const withMap = [item("backdrop", null, { layer: "MAP" }), item("gob", null)];
  assert.deepEqual(planVisibility(c, withMap).hide, ["gob"]);
});

test("every participating layer is a real Owlbear layer name", () => {
  // Guards against a typo silently excluding a whole class of items.
  const SDK_LAYERS = new Set(["MAP", "GRID", "DRAWING", "PROP", "MOUNT",
    "CHARACTER", "ATTACHMENT", "NOTE", "TEXT", "RULER", "FOG", "POINTER",
    "POST_PROCESS", "CONTROL", "POPOVER"]);
  for (const l of PARTICIPATING_LAYERS) assert.ok(SDK_LAYERS.has(l), l);
});

test("the plan is empty when the scene already matches, so nothing is written", () => {
  const c = scene();
  const items = [item("a", null), item("b", 3)];
  const plan1 = planVisibility(c, items);
  for (const it of items) if (plan1.hide.includes(it.id)) applyHide(it);
  const plan2 = planVisibility(c, items);
  assert.deepEqual(plan2, { hide: [], show: [] }, "converges in one pass");
});

test("a position-only change produces an identical signature", () => {
  // The tracker writes positions continuously on the projector machine.
  // If those events changed the signature, every one of them would cost a
  // full recompute -- HANDOFF 4.3's exact concern.
  const items = [item("a", null), item("b", 3)];
  const before = relevantSignature(items);
  items[0].position = { x: 999, y: -42 };
  items[1].rotation = 90;
  items[0].scale = { x: 2, y: 2 };
  assert.equal(relevantSignature(items), before);

  items[0].metadata[HEIGHT_KEY] = 2;
  assert.notEqual(relevantSignature(items), before, "a height change does show up");
});

test("applying the rule never touches position", () => {
  const it = item("a", null);
  const before = JSON.stringify(it.position);
  applyHide(it);
  applyShow(it);
  assert.equal(JSON.stringify(it.position), before);
});

/* ------------------------------------------------------------------ */
/* Layer membership: a floor's artwork swapping with the floor          */
/* ------------------------------------------------------------------ */
import { MEMBER_KEY } from "./config.mjs";
import { boundToDisabledLayer } from "./visibility.mjs";

/* A building as the Dungeon Alchemist import leaves it: a ground floor
 * that hides nothing because it IS the map, and storeys above it that
 * do. Each floor's artwork is a map-layer image bound to its slot. */
function building(floors = 2) {
  const c = defaultConfig();
  for (let i = 0; i < floors; i++) {
    c.layers[i] = {
      ...c.layers[i],
      label: i === 0 ? "Ground floor" : `Floor ${i}`,
      heightCells: i * 3,
      hidesBelow: i > 0,
      enabled: true,
    };
  }
  return c;
}
const art = (slot, height) => ({
  id: `art${slot}`, name: `Floor ${slot} art`, layer: "MAP", visible: true,
  position: { x: 0, y: 0 }, rotation: 0, scale: { x: 1, y: 1 },
  metadata: { [HEIGHT_KEY]: height, [MEMBER_KEY]: slot },
});

test("exactly one floor's artwork is visible at a time", () => {
  const c = building(3);
  const items = [art(0, 0), art(1, 3), art(2, 6)];
  const show = (cfg) => {
    const { hide, show } = planVisibility(cfg, items);
    for (const it of items) {
      if (hide.includes(it.id)) applyHide(it);
      if (show.includes(it.id)) applyShow(it);
    }
    return items.filter((i) => i.visible).map((i) => i.id);
  };
  assert.deepEqual(show(c), ["art2"], "all floors on: the top one shows");
  c.layers[2].enabled = false;
  assert.deepEqual(show(c), ["art1"], "top floor off: the one below shows");
  c.layers[1].enabled = false;
  assert.deepEqual(show(c), ["art0"], "both off: the ground floor shows");
  c.layers[2].enabled = true;
  assert.deepEqual(show(c), ["art2"], "and back again");
});

test("the two rules that produce that are genuinely different", () => {
  const c = building(2);
  // The ground floor's art goes because something taller is shown...
  assert.equal(isHiddenByLayers(c, 0), true);
  assert.equal(boundToDisabledLayer(c, art(0, 0)), false);
  // ...and the upper floor's art goes because its own floor is off,
  // which no height comparison could express: it sits at the same height
  // as the layer hiding it, and a strict > never hides that.
  c.layers[1].enabled = false;
  assert.equal(isHiddenByLayers(c, 3), false);
  assert.equal(boundToDisabledLayer(c, art(1, 3)), true);
});

test("a map image the GM never bound is still never touched", () => {
  // The exception is for bound items only. An ordinary backdrop must
  // keep its old immunity, or any enabled roof hides the whole map.
  const c = building(2);
  const backdrop = { id: "bd", layer: "MAP", visible: true, metadata: {} };
  assert.equal(participates(backdrop), false);
  assert.deepEqual(planVisibility(c, [backdrop]), { hide: [], show: [] });
});

test("a binding to an empty slot is dormant, not destructive", () => {
  // Clearing a slot's height must not make its artwork vanish with no
  // visible cause.
  const c = defaultConfig();
  c.layers[1].enabled = false;              // configured? no: no height
  assert.equal(boundToDisabledLayer(c, art(1, 3)), false);
  c.layers[1].heightCells = 3;
  assert.equal(boundToDisabledLayer(c, art(1, 3)), true);
});

test("a binding to a nonsense slot is ignored", () => {
  const c = building(2);
  for (const bad of [-1, 99, 1.5, "1", null, {}]) {
    const it = { ...art(1, 3), metadata: { [MEMBER_KEY]: bad } };
    assert.equal(boundToDisabledLayer(c, it), false, `for ${JSON.stringify(bad)}`);
  }
});

test("membership changes show up in the signature", () => {
  const items = [art(1, 3)];
  const before = relevantSignature(items);
  items[0].metadata[MEMBER_KEY] = 2;
  assert.notEqual(relevantSignature(items), before);
});

test("a mini on a roof is not a member of it", () => {
  // The distinction that justifies having two concepts: the token keeps
  // the roof's height and stays visible when the roof is switched off,
  // while the roof's own artwork does not.
  const c = building(2);
  const mini = item("mini", 3);
  c.layers[1].enabled = false;
  const plan = planVisibility(c, [mini, art(1, 3)]);
  assert.deepEqual(plan.hide, ["art1"]);
});
