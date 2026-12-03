/* Tests for the save format. `node --test extension/`
 *
 * These are mostly guards against data loss rather than against wrong
 * arithmetic: a scene's height-layer config lives in the scene file and
 * there is no undo for a bad write, so the cases that matter are the ugly
 * ones -- a partial object, a config from a newer build, a hand-edited
 * number that is not a multiple of 0.5.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  NAMESPACE, CONFIG_KEY, HEIGHT_KEY, TRACKER_RECT_KEY, LAYER_SLOTS,
  HEIGHT_MAX, SCHEMA_VERSION, defaultConfig, normaliseConfig, snapHeight,
  isConfigured, activeLayers, itemHeight, keysWritten,
} from "./config.mjs";

test("a default config is already valid and survives a round trip", () => {
  const d = defaultConfig();
  assert.deepEqual(normaliseConfig(d), d);
  assert.deepEqual(normaliseConfig(JSON.parse(JSON.stringify(d))), d);
  assert.equal(d.layers.length, LAYER_SLOTS);
  assert.equal(d.version, SCHEMA_VERSION);
});

test("garbage of every shape still yields a usable config", () => {
  for (const junk of [undefined, null, 0, "", "nope", [], true,
                      { layers: "no" }, { layers: [1, 2, 3] },
                      { projector: 7 }, { version: "x" }]) {
    const c = normaliseConfig(junk);
    assert.equal(c.layers.length, LAYER_SLOTS, `for ${JSON.stringify(junk)}`);
    assert.ok(c.projector.heightCm > 0);
    for (const l of c.layers) {
      assert.equal(typeof l.enabled, "boolean");
      assert.ok(l.heightCells === null || typeof l.heightCells === "number");
      assert.ok(Array.isArray(l.geometry));
    }
  }
});

test("heights snap to 0.5 and clamp, and 'unused' stays null", () => {
  assert.equal(snapHeight(0.26), 0.5);
  assert.equal(snapHeight(0.24), 0);
  assert.equal(snapHeight(3.2), 3);
  assert.equal(snapHeight(-5), 0);
  assert.equal(snapHeight(1e6), HEIGHT_MAX);
  assert.equal(snapHeight("2.4"), 2.5);
  for (const bad of [null, undefined, NaN, Infinity, "abc", {}, []]) {
    assert.equal(snapHeight(bad), null, `for ${String(bad)}`);
  }
});

test("snapped heights are exactly comparable, which 6.3's strict > needs", () => {
  // A token set to 2.5 by typing and a layer set to 2.5 by five clicks of
  // a +0.5 stepper must be === , or an item standing ON a roof is judged
  // to be under it and vanishes.
  let stepped = 0;
  for (let i = 0; i < 5; i++) stepped = snapHeight(stepped + 0.5);
  assert.equal(stepped, 2.5);
  assert.equal(stepped, snapHeight("2.5"));
  assert.ok(!(stepped > 2.5), "stepping must not drift above the typed value");
});

test("unknown keys are preserved, not silently deleted", () => {
  // A scene touched by a newer build must not lose that build's data just
  // because this one opened it.
  const c = normaliseConfig({
    futureTopLevel: { a: 1 },
    layers: [{ heightCells: 2, futurePerLayer: "keep me" }],
    projector: { futureProjector: true },
  });
  assert.deepEqual(c.futureTopLevel, { a: 1 });
  assert.equal(c.layers[0].futurePerLayer, "keep me");
  assert.equal(c.projector.futureProjector, true);
});

test("a config from a newer schema keeps its version number", () => {
  assert.equal(normaliseConfig({ version: 99 }).version, 99);
  assert.equal(normaliseConfig({ version: 1 }).version, SCHEMA_VERSION);
  assert.equal(normaliseConfig({}).version, SCHEMA_VERSION);
});

test("a slot is only a layer once it has a height", () => {
  const c = defaultConfig();
  assert.equal(activeLayers(c).length, 0, "empty slots are not layers");
  c.layers[0].heightCells = 3;
  c.layers[1].heightCells = 2;
  c.layers[1].enabled = false;
  assert.equal(activeLayers(c).length, 1);
  assert.ok(isConfigured(c.layers[0]));
  assert.ok(!isConfigured(c.layers[2]));
});

test("item height is keyed by value, and absent means ground", () => {
  assert.equal(itemHeight({}), 0);
  assert.equal(itemHeight({ metadata: {} }), 0);
  assert.equal(itemHeight({ metadata: { [HEIGHT_KEY]: 0 } }), 0);
  assert.equal(itemHeight({ metadata: { [HEIGHT_KEY]: 2.5 } }), 2.5);
  assert.equal(itemHeight({ metadata: { [HEIGHT_KEY]: "3" } }), 3);
  assert.equal(itemHeight({ metadata: { [HEIGHT_KEY]: "junk" } }), 0);
  assert.equal(itemHeight(null), 0);
  // Keyed by height, never by slot index: a value matching no configured
  // slot is legitimate (HANDOFF 5, the "unlabeled ledge at 1.5" case).
  assert.equal(itemHeight({ metadata: { [HEIGHT_KEY]: 1.5 } }), 1.5);
});

test("every key this extension writes is inside its own namespace", () => {
  // HANDOFF 4.2, as a test rather than as a promise in a comment.
  for (const k of keysWritten(defaultConfig())) {
    assert.ok(k.startsWith(NAMESPACE + "/"), `${k} escapes the namespace`);
    assert.ok(!k.startsWith("com.physicaltokentracker/"),
      `${k} is inside the token tracker's namespace`);
  }
  assert.ok(TRACKER_RECT_KEY.startsWith("com.physicaltokentracker/"));
  assert.notEqual(CONFIG_KEY, TRACKER_RECT_KEY);
});

/* ---------------------------------------------------------------- */
/* Derived viewpoint geometry                                        */
/* ---------------------------------------------------------------- */
import {
  viewpointHeightCells, maxUsefulHeightCells, displacementFactor,
  effectiveRect, nadirScene, HEIGHT_HEADROOM,
} from "./config.mjs";

test("the viewpoint height converts to cells via the measured cell size", () => {
  const c = defaultConfig();
  // The decided setup: projector 50cm up, 40mm grid cell on the table.
  assert.equal(c.projector.heightCm, 50);
  assert.equal(c.projector.cellMm, 40);
  assert.equal(viewpointHeightCells(c), 12.5);

  c.projector.cellMm = 25;          // a tighter zoom: more cells to the metre
  assert.equal(viewpointHeightCells(c), 20);
  c.projector.heightCm = 220;       // and a ceiling mount for comparison
  assert.equal(viewpointHeightCells(c), 88);
});

test("a nonsensical measurement yields null rather than a divide by zero", () => {
  const c = defaultConfig();
  c.projector.cellMm = 0;
  assert.equal(viewpointHeightCells(c), null);
  assert.equal(maxUsefulHeightCells(c), HEIGHT_MAX);
  assert.equal(displacementFactor(c, 3), 0);
});

test("the usable layer ceiling follows the projector height", () => {
  const c = defaultConfig();
  // 12.5 cells up * 0.4 headroom = 5 cells.
  assert.equal(maxUsefulHeightCells(c), 5);
  assert.equal(maxUsefulHeightCells(c), snapHeight(viewpointHeightCells(c) * HEIGHT_HEADROOM));

  c.projector.heightCm = 220;       // a ceiling mount puts it out of reach
  assert.equal(maxUsefulHeightCells(c), HEIGHT_MAX);

  c.projector.heightCm = 10;        // and a very low one makes it tiny
  assert.ok(maxUsefulHeightCells(c) >= 0.5, "never proposes a zero ceiling");
});

test("displacement grows without bound as a layer nears the projector", () => {
  const c = defaultConfig();                   // 12.5 cells up
  assert.ok(Math.abs(displacementFactor(c, 3) - 3 / 9.5) < 1e-12);
  // Monotonic, and past the ceiling it exceeds 1 -- a layer displaced
  // further than it sits from the nadir, which is the practical
  // definition of "too tall for this projector".
  let prev = 0;
  for (const h of [0.5, 1, 2, 3, 5, 8]) {
    const f = displacementFactor(c, h);
    assert.ok(f > prev, `not monotonic at ${h}`);
    prev = f;
  }
  assert.ok(displacementFactor(c, maxUsefulHeightCells(c)) <= 1);
  assert.ok(displacementFactor(c, 8) > 1);
  // Even at or above the viewpoint it stays finite, so no uniform can
  // ever receive an Infinity.
  assert.ok(Number.isFinite(displacementFactor(c, 12.5)));
  assert.ok(Number.isFinite(displacementFactor(c, 99)));
});

test("while Sync View is live the projector IS this view", () => {
  // The whole point of the split: the tracker writes projectorRect to
  // scene metadata only when sync turns OFF, so while sync is on the
  // stored rect is stale by design. Reading it then would centre the
  // parallax wherever the projector was the last time sync ended.
  const c = defaultConfig();
  assert.equal(c.projector.source, "synced");
  const live = {
    viewport: { x: 100, y: 200, w: 800, h: 600 },
    tracker: { x: 0, y: 0, w: 2000, h: 2000 },   // stale
    syncActive: true,
  };
  assert.deepEqual(nadirScene(c, live), { x: 500, y: 500 });
  assert.equal(effectiveRect(c, live).source, "synced-live");
});

test("while Sync View is off the projector is parked where it was left", () => {
  const c = defaultConfig();
  const parked = {
    viewport: { x: 100, y: 200, w: 800, h: 600 },   // we have panned away
    tracker: { x: 0, y: 0, w: 2000, h: 2000 },
    syncActive: false,
  };
  assert.deepEqual(nadirScene(c, parked), { x: 1000, y: 1000 });
  assert.equal(effectiveRect(c, parked).source, "synced-parked");
});

test("sources never silently fall back to one another", () => {
  // If the projector is following this view and the view cannot be
  // measured, the honest answer is "not known yet". Substituting the
  // tracker's parked rectangle would put the parallax centre somewhere
  // real and wrong, which is the worst of the three outcomes.
  const c = defaultConfig();
  const rects = { tracker: { x: 0, y: 0, w: 100, h: 100 }, syncActive: true };
  assert.equal(effectiveRect(c, rects), null, "synced and live, but no view");
  assert.equal(nadirScene(c, rects), null);

  c.projector.source = "viewport";
  assert.equal(effectiveRect(c, rects), null, "direct screen, but no view");

  c.projector.source = "manual";
  assert.equal(effectiveRect(c, rects), null, "manual source, nothing pinned");
  c.projector.manualRect = { x: 0, y: 0, w: 1000, h: 1000 };
  assert.deepEqual(nadirScene(c, rects), { x: 500, y: 500 });
  assert.equal(effectiveRect(c, rects).source, "manual");
});

test("a malformed rect is ignored, not propagated", () => {
  // HANDOFF 4.2: reading the other extension's keys must degrade
  // gracefully. A zero-width rect would put the nadir somewhere real and
  // silently wrong, which is worse than having no nadir.
  const c = defaultConfig();
  for (const bad of [{ x: 0, y: 0, w: 0, h: 10 }, { x: "a", y: 0, w: 1, h: 1 },
                     {}, null, "rect", { w: 10, h: 10 }]) {
    assert.equal(nadirScene(c, { tracker: bad, syncActive: false }), null,
                 `for ${JSON.stringify(bad)}`);
  }
});

test("an older config keeps the arrangement it already had", () => {
  // `useTrackerExtensionRect` was how this was expressed before `source`
  // existed. It is no longer written, only read, so an old scene still
  // opens with the arrangement it had.
  // Opening a scene written before `source` existed must not move its
  // parallax centre.
  assert.equal(normaliseConfig({ projector: { useTrackerExtensionRect: true } })
               .projector.source, "synced");
  assert.equal(normaliseConfig({ projector: { useTrackerExtensionRect: false } })
               .projector.source, "manual");
  // "tracker" was this arrangement's earlier name.
  assert.equal(normaliseConfig({ projector: { source: "tracker" } })
               .projector.source, "synced");
  // An explicit source always wins over the legacy boolean.
  assert.equal(normaliseConfig({ projector: { source: "viewport",
               useTrackerExtensionRect: true } }).projector.source, "viewport");
  // Garbage falls back to the default rather than throwing.
  assert.equal(normaliseConfig({ projector: { source: "nonsense" } })
               .projector.source, "synced");
});

test("the fog extension is a global choice, one or the other", () => {
  /* It is a choice and not a detection: nothing in Owlbear is natively a
   * wall or a light, so vision belongs to whichever fog extension is
   * installed, and the two common ones are not two spellings of the same
   * thing. Smoke reads its own vision lines and has no lighting to
   * drive; Dynamic Fog derives walls from the native fog shapes and has
   * a real lighting system, including the primary/secondary distinction
   * a lamp wants.
   *
   * "both" was a third value once, and it was the worst of the three --
   * two sets of wall items created in two writes, arriving a frame apart
   * and sitting on the map out of step with each other. A scene carrying
   * it lands on Smoke, which is most of what it was doing anyway. */
  const c = defaultConfig();
  assert.equal(c.fogSystem, "smoke");
  assert.deepEqual(normaliseConfig(c), c);
  for (const v of ["smoke", "fog"]) {
    assert.equal(normaliseConfig({ fogSystem: v }).fogSystem, v);
  }
  for (const bad of ["both", "dynamic", "", null, 7, {}]) {
    assert.equal(normaliseConfig({ fogSystem: bad }).fogSystem, "smoke",
                 `for ${JSON.stringify(bad)}`);
  }
});

test("parallax is a saved switch, and off unless asked for", () => {
  // It moves items and polls the viewport to do it, which is the one
  // thing HANDOFF 4.3 asks this extension not to do unasked.
  assert.equal(defaultConfig().parallax, false);
  assert.equal(normaliseConfig({ parallax: true }).parallax, true);
  for (const bad of ["yes", 1, null, {}]) {
    assert.equal(normaliseConfig({ parallax: bad }).parallax, false,
                 `for ${JSON.stringify(bad)}`);
  }
});
