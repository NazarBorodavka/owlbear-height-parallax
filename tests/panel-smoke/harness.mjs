/* Drives the real panel against the mock SDK and checks the things
 * HANDOFF 7 Phase 1 says to verify:
 *
 *   "Verify: config survives a reload, two browser tabs see each other's
 *    edits (scene metadata is shared), and nothing written collides with
 *    com.physicaltokentracker/* keys"
 *
 * plus the rule that outranks all of them -- that this extension never
 * writes item.position (HANDOFF 4.1).
 *
 * Run it with tests/run-panel-smoke.sh, which serves the project over
 * http (ES modules will not load from file://) and reads the result out
 * of the DOM.
 */
import OBR, { mock, spy } from "./obr-mock.mjs";
import {
  CONFIG_KEY, HEIGHT_KEY, TRACKER_RECT_KEY, normaliseConfig,
} from "../../extension/config.mjs";
import { HIDDEN_KEY } from "../../extension/visibility.mjs";
import { WALL_KEY, LIGHT_KEY } from "../../extension/config.mjs";

const out = [];
let failures = 0;

/* An uncaught error inside the panel would otherwise show up only as a
 * run of checks that all fail for no visible reason -- which is exactly
 * what it did the first time this file drove the importer. */
for (const [ev, pick] of [["error", (e) => `${e.message} @ ${e.filename}:${e.lineno}`],
                          ["unhandledrejection", (e) => `unhandled: ${e.reason && (e.reason.stack || e.reason.message || e.reason)}`]]) {
  window.addEventListener(ev, (e) => { failures++; out.push(`FAIL  ${pick(e)}`); flush(); });
}
function check(name, cond, detail = "") {
  if (!cond) failures++;
  out.push(`${cond ? "PASS" : "FAIL"}  ${name}${detail && !cond ? `\n        ${detail}` : ""}`);
  flush();
}
function flush() {
  const el = document.getElementById("results");
  el.innerHTML = out.map((l) => `<span class="${l.startsWith("PASS") ? "pass" : "fail"}">${l}</span>`).join("\n")
    + `\n\n${failures === 0 ? '<span class="pass">ALL PASS</span>' : `<span class="fail">${failures} FAILURE(S)</span>`}`;
}
const tick = () => new Promise((r) => setTimeout(r, 25));

/* Wait for a condition rather than for a duration. Reading a file,
 * planning an import and measuring the alignment target are all async, so
 * any fixed sleep is either slow or flaky -- and it was flaky: one run in
 * four looked for the Import button before the preview had rendered it. */
async function waitFor(what, cond, ms = 4000) {
  const t0 = Date.now();
  for (;;) {
    let v;
    try { v = cond(); } catch { v = null; }
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
/* Write a config the way another client would, rather than by driving
 * the whole UI for setup that is not what is being tested. */
async function saveCfg(mutate) {
  const cur = normaliseConfig(mock.store.metadata[CONFIG_KEY]);
  mutate(cur);
  await OBR.scene.setMetadata({ [CONFIG_KEY]: cur });
  await tick();
}
const itemById = (id) => mock.store.items.get(id);
// Clear the status so a stale message cannot satisfy the next wait.
const setStatusForTest = () => { $("#status").textContent = "(waiting)"; };
const importBody = () => document.getElementById("importBody");
const placedBoundSlot = () => {
  const it = [...mock.store.items.values()]
    .find((i) => i.name === "Tavern - Ground floor");
  return it && it.metadata["com.candlewickstudio.heightlayers/layerMember"];
};
const importButton = () => [...importBody().querySelectorAll("button")]
  .find((b) => /^Import /.test(b.textContent));
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

/* The panel's own markup, fetched rather than duplicated, so this test
 * breaks if index.html and main.js stop agreeing about element ids. */
const html = await (await fetch("../../extension/index.html")).text();
const doc = new DOMParser().parseFromString(html, "text/html");
for (const node of [...doc.body.children]) {
  if (node.tagName === "SCRIPT") continue;
  document.body.insertBefore(node, document.getElementById("results"));
}

// A scene that already contains the sibling extension's key, so any
// clobbering of it is visible.
mock.seedMetadata({
  [TRACKER_RECT_KEY]: { x: 10, y: 20, w: 1000, h: 700 },
  "com.physicaltokentracker/mapping": { "ring-7": "item-a" },
});
const mkItem = (id, name, over = {}) => ({
  id, name, type: "IMAGE", layer: "CHARACTER",
  position: { x: 123, y: 456 }, rotation: 0, scale: { x: 1, y: 1 },
  visible: true, locked: false, zIndex: 3, metadata: {}, ...over,
});
mock.seedItem(mkItem("item-a", "Goblin"));
// Hidden by the GM before this extension ever ran: the engine must leave
// it alone in both directions.
mock.seedItem(mkItem("item-manual", "Secret door", { visible: false }));
// The base map, at ground level: a literal reading of 6.3's predicate
// would hide the whole map behind any roof.
mock.seedItem(mkItem("item-map", "Backdrop", { layer: "MAP" }));

let otherTabSaw = 0;
mock.watchAsOtherTab(() => { otherTabSaw++; });

await import("../../extension/main.js");
await tick();

/* --- the layer strip (HANDOFF 6.2) ------------------------------- */
const strip = () => $$("#layerStrip button");
check("the strip shows five slots without scrolling", strip().length === 5,
      `saw ${strip().length}`);
check("unconfigured slots render as unused", strip().every((b) => b.classList.contains("empty")));
check("a context menu entry was registered", spy.contextMenus.length === 1);

/* --- configuring a layer ----------------------------------------- */
const h0 = $("#h0");
check("layer settings expose a height input", !!h0);
h0.value = "3.2";                        // deliberately not a multiple of 0.5
h0.dispatchEvent(new Event("change"));
await tick();

const saved = () => normaliseConfig(mock.store.metadata[CONFIG_KEY]);
check("a typed height snaps to 0.5", saved().layers[0].heightCells === 3,
      `got ${saved().layers[0].heightCells}`);
check("the strip picks the layer up", !strip()[0].classList.contains("empty"));
check("a configured layer starts shown", strip()[0].classList.contains("on"));

/* --- toggling (the one-click requirement) ------------------------- */
strip()[0].click();
await tick();
check("clicking the strip hides the layer", saved().layers[0].enabled === false);
check("and the button reflects it", !strip()[0].classList.contains("on"));
strip()[0].click();
await tick();
check("clicking again shows it", saved().layers[0].enabled === true);

/* --- HANDOFF 7: survives a reload --------------------------------- */
const roundTrip = JSON.parse(JSON.stringify(mock.store.metadata[CONFIG_KEY]));
check("config survives a reload unchanged",
      JSON.stringify(normaliseConfig(roundTrip)) === JSON.stringify(saved()));
check("it is a plain JSON value, as scene metadata must be",
      typeof roundTrip === "object" && roundTrip !== null);

/* --- HANDOFF 7: two tabs see each other's edits ------------------- */
check("another tab is notified of every edit", otherTabSaw >= 3,
      `other tab saw ${otherTabSaw} change(s)`);

/* --- HANDOFF 4.2: namespace isolation ----------------------------- */
const stray = [...new Set(spy.metadataWrites)]
  .filter((k) => !k.startsWith("com.candlewickstudio.heightlayers/"));
check("every scene-metadata write stays in our namespace", stray.length === 0,
      `wrote ${stray.join(", ")}`);
check("the token tracker's keys are still intact",
      mock.store.metadata["com.physicaltokentracker/mapping"]["ring-7"] === "item-a"
      && mock.store.metadata[TRACKER_RECT_KEY].w === 1000);

/* --- HANDOFF 6.6 / 4.1: item heights, and nothing else ------------ */
mock.setSelection(["item-a"]);
await tick();
/* Floors only: no free-height stepper and no separate "Ground" button.
 * A height matching no floor cannot be toggled with the layer strip, so
 * it is a trap rather than a feature, and "ground" is the floor at
 * zero. The first row is which floor the item STANDS on; the second is
 * which floor it is PART of. */
const rows = $$("#selBody .quick");
check("the selection offers a button per configured floor, and no Ground",
      rows.length === 2 && rows[0].querySelectorAll("button").length === 1
      && !$$("#selBody button").some((b) => b.textContent === "Ground"),
      $$("#selBody button").map((b) => b.textContent).join(" | "));
check("and no free-height stepper",
      $$("#selBody input[type=number]").length === 0);
rows[0].querySelector("button").click();   // the configured 3-cell floor
await tick();
const item = mock.store.items.get("item-a");
check("the item's height is stored under our key", item.metadata[HEIGHT_KEY] === 3,
      JSON.stringify(item.metadata));
check("item.position was never written", !spy.itemFieldWrites.has("position"),
      `fields written: ${[...spy.itemFieldWrites].join(", ")}`);
/* The allowlist, not a count: metadata is ours by HANDOFF 4.2 and
 * `visible` is explicitly permitted by 6.3 ("a presentation flag, not
 * spatial truth"). Everything else -- position above all, but also
 * rotation, scale, layer, locked, zIndex -- belongs to the GM or to the
 * token tracker. */
const ALLOWED = new Set(["metadata", "visible"]);
const escaped = [...spy.itemFieldWrites].filter((f) => !ALLOWED.has(f));
check("no item field outside {metadata, visible} is ever written",
      escaped.length === 0, `also wrote: ${escaped.join(", ")}`);
check("the token tracker's own item fields are untouched",
      item.position.x === 123 && item.position.y === 456);

check("an item at the layer's own height is visible, not hidden by it",
      item.visible === true, "6.3's strict > : standing ON the roof");



/* --- Phase 2: the visibility rule in a live scene ------------------ */
const it = (id) => mock.store.items.get(id);
/* item-a now stands ON the floor, so it is not hidden BY it -- 6.3's
 * strict >. A token at ground level is what the rule hides. */
mock.seedItem(mkItem("ground-token", "Goblin on the ground"));
await OBR.scene.items.updateItems([], () => {});
await waitFor("the ground-level token to be hidden",
  () => it("ground-token").visible === false);
check("an item below an enabled layer is hidden", it("ground-token").visible === false);
check("and it is marked as ours, so it can be given back",
      it("ground-token").metadata[HIDDEN_KEY] === true);
check("while one standing ON that floor is not hidden by it",
      it("item-a").visible === true, "6.3's strict >");
check("the base map is never hidden by a roof", it("item-map").visible === true);
check("an item the GM hid is left alone and never marked",
      it("item-manual").visible === false && !(HIDDEN_KEY in it("item-manual").metadata));

strip()[0].click();                     // switch the layer off
await waitFor("the hidden token to come back",
  () => it("ground-token").visible === true);
check("switching the layer off gives the item back",
      it("ground-token").visible === true);
check("and clears the mark", !(HIDDEN_KEY in it("ground-token").metadata));
check("the GM's own hidden item stays hidden through all of it",
      it("item-manual").visible === false);

strip()[0].click();                     // and on again
await waitFor("it to be hidden again",
  () => it("ground-token").visible === false);
check("switching it back on hides the item again",
      it("ground-token").visible === false);

/* A position write, exactly as the token tracker would make it: it must
 * cost nothing. HANDOFF 4.3. */
const writesBeforeMove = spy.metadataWrites.length;
const moved = JSON.parse(JSON.stringify(it("ground-token")));
moved.position = { x: 777, y: 888 };
mock.store.items.set("ground-token", moved);
await OBR.scene.items.updateItems([], () => {});   // fire onChange with no diff
await tick();
check("a position change triggers no scene write",
      spy.metadataWrites.length === writesBeforeMove);
check("and does not disturb the item's visibility",
      it("ground-token").visible === false);

/* The escape hatch. */
[...document.querySelectorAll("#layerBody button")]
  .find((b) => b.textContent === "Show everything").click();
await tick();
check("'Show everything' restores what we hid",
      it("ground-token").visible === true);
check("'Show everything' switches every layer off",
      normaliseConfig(mock.store.metadata[CONFIG_KEY]).layers.every((l) => !l.enabled));
check("'Show everything' still leaves the GM's own hidden item alone",
      it("item-manual").visible === false);

/* --- floor artwork swapping with the active layer ------------------ */
/* The thing a multi-storey map needs: bind each floor's image to its
 * layer and exactly one floor's artwork is visible at a time, with no
 * further input. Two rules produce that between them -- the ground
 * floor's image goes because a taller floor is shown, the upper floor's
 * because its own layer was switched off -- so both directions are
 * driven here. */
await saveCfg((c) => {
  c.layers[0] = { ...c.layers[0], label: "Ground floor", heightCells: 0,
                  hidesBelow: false, enabled: true };
  c.layers[1] = { ...c.layers[1], label: "Floor 1", heightCells: 3,
                  hidesBelow: true, enabled: true };
});
mock.seedItem(mkItem("art-ground", "Ground floor art", { layer: "MAP" }));
mock.seedItem(mkItem("art-upper", "Floor 1 art", { layer: "MAP" }));

for (const [id, slot] of [["art-ground", 0], ["art-upper", 1]]) {
  mock.setSelection([id]);
  await waitFor(`${id} selected`,
    () => $("#selBadge").textContent.includes(id === "art-ground" ? "Ground floor art" : "Floor 1 art"));
  // Two .quick rows: heights first, then membership. The membership one
  // is what binds the artwork to the floor.
  const target = await waitFor(`the bind button for ${id}`, () => {
    const r = [...document.querySelectorAll("#selBody .quick")];
    if (r.length < 2) return null;
    return [...r[1].querySelectorAll("button")]
      .find((b) => b.textContent === (slot === 0 ? "Ground floor" : "Floor 1"));
  });
  target.click();
  await waitFor(`${id} bound`,
    () => mock.store.items.get(id).metadata["com.candlewickstudio.heightlayers/layerMember"] === slot);
}
mock.setSelection([]);

const visibleArt = () => ["art-ground", "art-upper"]
  .filter((id) => mock.store.items.get(id).visible);

await waitFor("the upper floor's art to take over",
  () => visibleArt().length === 1);
check("with the upper floor on, only its artwork shows",
      visibleArt().join() === "art-upper", visibleArt().join());

// Switch Floor 1 off from the strip, exactly as a GM would.
strip()[1].click();
await waitFor("the ground floor art to come back",
  () => mock.store.items.get("art-ground").visible);
check("switching that floor off brings the ground floor's artwork back",
      visibleArt().join() === "art-ground", visibleArt().join());

strip()[1].click();
await waitFor("the upper art again", () => mock.store.items.get("art-upper").visible);
check("and switching it on swaps back, with no further input",
      visibleArt().join() === "art-upper", visibleArt().join());

check("binding also set the artwork's height, which the swap needs",
      mock.store.items.get("art-upper")
        .metadata["com.candlewickstudio.heightlayers/heightCells"] === 3);

/* An unbound map image keeps its immunity: without this, any enabled
 * roof would hide the whole map. */
mock.seedItem(mkItem("plain-backdrop", "Backdrop", { layer: "MAP" }));
await OBR.scene.items.updateItems([], () => {});
await tick();
check("an unbound map image is never hidden",
      mock.store.items.get("plain-backdrop").visible === true);

/* --- parallax ------------------------------------------------------ */
/* Each floor above the ground is scaled outward from the middle of the
 * view, which for a flat floor is exactly the pinhole map the spike
 * raymarches. The mock's view is 1600x900 at scale 2 from scene
 * (400,300), so its middle is scene (2000,1200). */
const PBASE = "com.candlewickstudio.heightlayers/parallaxBase";
const restingUpper = { ...itemById("art-upper").position };
const restingGround = { ...itemById("art-ground").position };

await saveCfg((c) => { c.parallax = true; });
await waitFor("the upper floor to be pushed out",
  () => itemById("art-upper").position.x !== restingUpper.x);

const upper = itemById("art-upper");
const nadir = { x: 2000, y: 1200 };
const k = 12.5 / (12.5 - 3);                 // viewpoint 12.5 cells, floor at 3
check("an upper floor is pushed outward from the middle of the view",
      Math.abs(upper.position.x - (nadir.x + (restingUpper.x - nadir.x) * k)) < 0.5
      && Math.abs(upper.scale.x - k) < 1e-6,
      JSON.stringify({ pos: upper.position, scale: upper.scale }));
check("the ground floor does not move",
      itemById("art-ground").position.x === restingGround.x,
      JSON.stringify(itemById("art-ground").position));
check("where it really belongs is remembered on the item",
      JSON.stringify(upper.metadata[PBASE].position) === JSON.stringify(restingUpper),
      JSON.stringify(upper.metadata[PBASE]));

/* HANDOFF 4.1: this is the only thing in the extension that writes
 * item.position, and it may only ever touch artwork it placed itself. */
check("nothing the token tracker owns is moved",
      itemById("ground-token").position.x === 777
      && itemById("ground-token").position.y === 888,
      JSON.stringify(itemById("ground-token").position));

// Panning moves the nadir, so the floors move against each other.
const wasX = upper.position.x;
mock.setViewport({ x: 1400 });
await waitFor("the floors to follow the view",
  () => itemById("art-upper").position.x !== wasX);
check("panning the view slides the storeys against each other",
      itemById("art-upper").position.x !== wasX
      && itemById("art-ground").position.x === restingGround.x,
      `${wasX} -> ${itemById("art-upper").position.x}`);
check("and it is still measured from where the floor really belongs",
      JSON.stringify(itemById("art-upper").metadata[PBASE].position)
        === JSON.stringify(restingUpper),
      "the base must not compound frame to frame");

await saveCfg((c) => { c.parallax = false; });
await waitFor("the floors to be put back",
  () => itemById("art-upper").position.x === restingUpper.x);
check("switching it off puts every floor back exactly",
      JSON.stringify(itemById("art-upper").position) === JSON.stringify(restingUpper)
      && itemById("art-upper").scale.x === 1
      && !(PBASE in itemById("art-upper").metadata),
      JSON.stringify(itemById("art-upper")));
mock.setViewport({ x: 400 });
await tick();

/* --- no timers (HANDOFF 4.3) -------------------------------------- */
const writesBefore = spy.metadataWrites.length;
await new Promise((r) => setTimeout(r, 400));
check("nothing is written without a user gesture",
      spy.metadataWrites.length === writesBefore,
      `${spy.metadataWrites.length - writesBefore} write(s) appeared on their own`);

/* --- the decided viewpoint: projector, centred -------------------- */
const projBody = () => document.getElementById("projBody");
const projText = projBody().textContent;
const projInputs = [...projBody().querySelectorAll("input[type=number]")];
check("the viewpoint section asks for the projector height and the cell size",
      projInputs.length === 2, `saw ${projInputs.length} number inputs`);
check("it defaults to the decided 50 cm projector height",
      projInputs[0].value === "50", projInputs[0].value);
check("it derives the projector height in grid cells",
      projText.includes("12.5 grid cells"), projText);
check("it derives a usable layer ceiling from that",
      /layers up to about 5 cells/.test(projText), projText);
/* The arrangement this project uses: the projector is a second Owlbear
 * client joined as a player, following this view through Sync View.
 *
 * The case that matters is that the two halves do not get mixed up. The
 * token tracker writes projectorRect to scene metadata only when Sync
 * View turns OFF, so while sync is live that stored rectangle is stale by
 * design -- here it says (510, 370), deliberately nowhere near the live
 * view, so using the wrong one is unmissable. The live view is 1600x900
 * px at scale 2 from scene (400, 300): 3200x1800 units, centred on
 * (2000, 1200). */
check("the projector defaults to a client following this view",
      projBody().querySelector("select").value === "synced");
check("with Sync View off it warns that the projector is parked",
      /Sync View is off/.test(projText), projText);
check("and uses the rectangle the tracker recorded",
      projText.includes("where the projector was parked")
      && projText.includes("(510, 370)"), projText);

mock.setSyncView({ mine: true });
await waitFor("Sync View to go live",
  () => projBody().textContent.includes("Sync View is on"));
check("with Sync View on it follows this view live",
      projBody().textContent.includes("which the projector is following"),
      projBody().textContent);
check("and the nadir is the centre of the live view, not the stale rect",
      projBody().textContent.includes("(2000, 1200)")
      && !projBody().textContent.includes("(510, 370)"),
      projBody().textContent);
check("it offers a re-measure button, since the SDK has no viewport event",
      [...projBody().querySelectorAll("button")]
        .some((b) => /Re-measure/.test(b.textContent)));

/* OBR.party excludes the local client, so a projector broadcasting on its
 * own must be seen through the party and not only through this player --
 * HANDOFF 4.6's first bug. */
mock.setSyncView({ mine: false, others: true });
await waitFor("sync seen via the party",
  () => projBody().textContent.includes("Sync View is on"));
check("sync driven by another client is still seen",
      projBody().textContent.includes("which the projector is following"));

mock.setSyncView({ mine: false, others: false });
await waitFor("sync to end",
  () => projBody().textContent.includes("Sync View is off"));
check("ending sync falls back to where the projector was parked",
      projBody().textContent.includes("(510, 370)"), projBody().textContent);

const layerText = document.getElementById("layerBody").textContent;
check("a configured layer shows how far it will shift",
      /Shifts outward by 32% of its distance/.test(layerText), layerText);

// A layer taller than the projector allows must say so rather than be
// silently accepted and smeared.
$("#h0").value = "9";
$("#h0").dispatchEvent(new Event("change"));
await tick();
check("a layer too tall for the projector height is flagged",
      /Too tall for a projector 50 cm up/.test(
        document.getElementById("layerBody").textContent));
check("and the warning is attached to the layer, not the status line",
      !!document.querySelector("#layerBody .warnText"));

/* --- importing a Dungeon Alchemist multi-floor export -------------- */
/* Driven through the real <input type=file>, with real File objects, so
 * the whole path is exercised: read -> parse -> plan -> align -> create
 * Wall items -> write the layer config. */
/* `env` is Dungeon Alchemist's environment block. Its default here is a
 * floor exported WITH lighting baked into the picture, which is what its
 * export dialog does unless told otherwise -- and the case where this
 * extension's lamps are fighting light somebody already painted. */
const uvtt = (floor, env = { baked_lighting: true, ambient_light: "ffffffff" }) =>
  JSON.stringify({
  format: 0.3,
  environment: env,
  resolution: { map_origin: { x: 2, y: 1 }, map_size: { x: 10, y: 10 },
                pixels_per_grid: 256 },
  line_of_sight: [[{ x: 7, y: 2 }, { x: 7, y: 2.5 }],
                  [{ x: 7, y: 3.5 }, { x: 9, y: 3.5 }]],
  objects_line_of_sight: [[{ x: 4, y: 4 }, { x: 4.5, y: 4 }]],
  portals: [{ position: { x: 7, y: 3 }, bounds: [{ x: 7, y: 2.5 }, { x: 7, y: 3.5 }],
              rotation: 0, closed: true, freestanding: false }],
  lights: [{ position: { x: 8, y: 9 }, range: 5, intensity: 1,
             color: "ffeccd8b", shadows: true }],
  image: "iVBORw0KGgo=",
});

// The map the GM has already placed, correctly scaled: 10 cells at 150
// scene units per cell is 1500 wide.
mock.seedItem({ ...mkItem("item-map2", "Tavern map", { layer: "MAP" }),
  _bounds: { min: { x: 1000, y: 500 }, max: { x: 2500, y: 2000 },
             width: 1500, height: 1500, center: { x: 1750, y: 1250 } } });
// The realistic flow: the GM selects the map they placed, so the import
// knows which corner to align to. (With two map items on the scene and
// nothing selected, the panel correctly refuses to guess.)
mock.setSelection(["item-map2"]);
await waitFor("the panel to notice the selected map",
              () => $("#selBadge").textContent.includes("Tavern map"));

document.getElementById("importDetails").open = true;
const fileInput = await waitFor("the file picker",
  () => document.querySelector("#importBody input[type=file]"));
check("the import section offers a file picker", !!fileInput);

const dt = new DataTransfer();
for (let i = 0; i < 3; i++) {
  dt.items.add(new File([uvtt(i)], `Tavern_0${i}.dd2vtt`, { type: "application/json" }));
}
fileInput.files = dt.files;
fileInput.dispatchEvent(new Event("change"));
await waitFor("the import preview", () => importBody().textContent.includes("Floor 2"));

const importText = importBody().textContent;
check("all three floors are detected", /3 wall|Ground floor/.test(importText)
      && /Floor 1/.test(importText) && /Floor 2/.test(importText), importText);
check("heights are derived from the floor number, not read from the file",
      /0 cells/.test(importText) && /3 cells/.test(importText)
      && /6 cells/.test(importText), importText);
check("a floor above the projector's usable height is flagged",
      /higher than this projector height/.test(importText), importText);
check("it aligns to the map the GM already placed",
      /aligned to "Tavern map"/.test(importText), importText);

const importBtn = importButton();
check("the import button is offered", !!importBtn && !importBtn.disabled);
importBtn.click();
/* Wait for the whole import, not just the walls: the layer settings are
 * written after them, so checking the config as soon as the walls appear
 * reads whatever was there before. */
await waitFor("the import to finish",
  () => /Imported 3 floor\(s\)/.test($("#status").textContent));

const imported = [...mock.store.items.values()].filter((i) => i.metadata[WALL_KEY]);
const ofKind = (k) => imported.filter((i) => i.metadata[WALL_KEY].kind === k);
/* Only the floor being shown exists in the scene -- its walls AND its
 * lamps. The rest are recorded in the save format and rebuilt when
 * switched to. For the walls that is because Owlbear shows hidden items
 * to the GM at reduced opacity, so a floor whose walls merely existed
 * stayed on screen. For the lamps it is worse than cosmetic: a lamp is a
 * vision source, so one belonging to a floor nobody is looking at lights
 * that floor anyway, and under Dynamic Fog -- which reads its own walls
 * and not the ones written here -- it lit it through every wall. */
check("only the shown floor's walls and lamps exist",
      imported.length === 5, `created ${imported.length} (expected 4 + 1)`);
// The shown floor: 2 wall polylines, 1 furniture occluder, 1 door, 1 lamp.
check("the four kinds are kept distinguishable",
      ofKind("wall").length === 2 && ofKind("object").length === 1
      && ofKind("door").length === 1 && ofKind("light").length === 1,
      imported.map((w) => w.metadata[WALL_KEY].kind).join(","));
check("and every floor's lamps are recorded, shown or not",
      normaliseConfig(mock.store.metadata[CONFIG_KEY])
        .layers.slice(0, 3).map((l) => l.lights.length).join(",") === "1,1,1",
      JSON.stringify(normaliseConfig(mock.store.metadata[CONFIG_KEY])
        .layers.map((l) => l.lights.length)));

/* The host rejects WALL and LIGHT items outright, whatever the SDK's
 * builders suggest, so vision is whatever a fog extension reads. The
 * default is Smoke & Spectre: an invisible, locked CURVE on the POINTER
 * layer carrying com.battle-system.smoke flags -- a format read off
 * items Smoke itself made, since it publishes no contract. */
const SMOKE = "com.battle-system.smoke";
check("walls are Smoke vision lines by default",
      ofKind("wall").every((w) => w.type === "CURVE"),
      ofKind("wall").map((w) => w.type).join(","));
/* Only the floor being shown sits on the layer Smoke draws from. Taking
 * its metadata away stopped the door markers but not the white wall
 * lines, so its wall drawing evidently keys off the layer. */
check("every wall in the scene belongs to the floor being shown",
      ofKind("wall").every((w) => w.metadata[WALL_KEY].layer === 2
                                  && w.layer === "POINTER"),
      ofKind("wall").map((w) => `${w.metadata[WALL_KEY].layer}:${w.layer}`).join(","));
/* Whether Smoke can currently SEE a wall depends on which floor is being
 * shown -- the others are taken out of it entirely -- so the flags are
 * checked on the floor on top. */
check("and the floor on top is handed to Smoke with all its flags",
      ofKind("wall").every((w) => w.metadata[`${SMOKE}/isVisionLine`] === true
          && typeof w.metadata[`${SMOKE}/blocking`] === "boolean"
          && w.metadata[`${SMOKE}/doubleSided`] === true),
      JSON.stringify(ofKind("wall")[0]));
/* `blocks` is the wall's intent; the live `blocking` flag follows
 * whichever floor is currently being shown, so only the intent is fixed
 * at import time. */
check("and each records that it is meant to block",
      ofKind("wall").every((w) => w.metadata[WALL_KEY].blocks === true),
      ofKind("wall").map((w) => w.metadata[WALL_KEY].blocks).join(","));
check("and they are invisible and locked, as Smoke's own lines are",
      ofKind("wall").every((w) => w.visible === false && w.locked === true));
check("their segments are straight, not smoothed",
      ofKind("wall").every((w) => w.tension === 0 && w.closed === false));
check("doors on the floor being shown are flagged as doors",
      ofKind("door").every((d) => d.type === "CURVE"
                                  && d.metadata[`${SMOKE}/isDoor`] === true),
      JSON.stringify(ofKind("door")[0]));
/* Universal VTT has no window type; Dungeon Alchemist's `closed`
 * separates them, which was settled by marking every portal on the
 * rendered image and looking. The fixture's portal is closed, so it is
 * a door -- the window path is covered in the unit tests. */
check("a door gets the door flag and not the window one",
      ofKind("door").every((d) => !(`${SMOKE}/isWindow` in d.metadata)),
      "a door must not arrive flagged as a window");
check("and no other floor has a door in the scene at all",
      ofKind("door").every((d) => d.metadata[WALL_KEY].layer === 2),
      "a door marker from another floor must not exist");
check("a closed door is imported meaning to block",
      ofKind("door").every((d) => d.metadata[WALL_KEY].blocks === true),
      ofKind("door").map((d) => d.metadata[WALL_KEY].blocks).join(","));
/* A lamp is an invisible circle that carries what the file said about
 * it. NOT locked: they were, and the consequence was a light the GM
 * could see the fog extension's icon for and could not click, so its
 * brightness could not be changed and it could not be moved. */
check("a lamp keeps the reach, brightness and colour the file gave it",
      ofKind("light").every((l) => l.type === "SHAPE" && l.fillOpacity === 0
        && l.locked !== true
        && l.metadata[LIGHT_KEY].range > 0
        && l.metadata[LIGHT_KEY].intensity > 0
        && typeof l.metadata[LIGHT_KEY].color === "string"),
      JSON.stringify(ofKind("light")[0] && ofKind("light")[0].metadata));
/* Emission is a switch, and off by default: an import must not change
 * what players can see until it is asked to. */
check("and emits nothing until it is switched on",
      ofKind("light").every((l) =>
        !("rodeo.owlbear.dynamic-fog/light" in l.metadata)
        && !(`${SMOKE}/hasVision` in l.metadata)),
      JSON.stringify(ofKind("light")[0] && ofKind("light")[0].metadata));
/* There is one wall format and it is Smoke's. Producing Dynamic Fog's as
 * well used to be a setting, and "both" meant two sets of wall items
 * created in two writes -- which arrived a frame apart and sat on the map
 * out of step with each other. */
check("nothing is made for any other fog extension",
      imported.every((i) => !Object.keys(i.metadata)
        .some((k) => k.startsWith("rodeo.owlbear.dynamic-fog"))),
      JSON.stringify(imported.map((i) => Object.keys(i.metadata)).flat()));
check("and every wall is one of Smoke's own curves",
      ofKind("wall").concat(ofKind("object"), ofKind("door"))
        .every((i) => i.type === "CURVE" && i.layer === "POINTER"),
      imported.map((i) => `${i.metadata[WALL_KEY].kind}:${i.type}`).join(","));

/* Smoke's vision lines are deliberately NOT attached: the ones its own
 * tools create carry no attachedTo, and ours being children of the map
 * was the one structural difference left between them -- the likeliest
 * reason its window tool would not bite on them. Lights still travel
 * with the map, which has no such constraint. */
check("Smoke's vision lines are free-standing, as its own are",
      imported.filter((i) => i.type === "CURVE")
        .every((i) => i.attachedTo === undefined),
      imported.filter((i) => i.type === "CURVE").map((i) => i.attachedTo).join(","));
check("and so are the lamps, which are rebuilt from the same save format",
      ofKind("light").every((i) => i.attachedTo === undefined),
      ofKind("light").map((i) => i.attachedTo).join(","));

/* The alignment arithmetic, end to end: source cell (7,2), map_origin
 * (2,1), dpi 150, map corner at (1000,500) -> 1000 + 5*150 = 1750,
 * 500 + 1*150 = 650. This is the number that silently goes wrong if
 * map_origin is not subtracted. */
const firstWall = ofKind("wall").find((w) => w.points);
/* A curve renders at position + point, so where that split falls is a
 * free choice -- but not one we get to make. A vision line drawn with
 * Smoke's own tool sits at position (0,0) and carries absolute
 * coordinates, and Smoke's window tool would not bite on ours while
 * they were anchored at their first point instead. Match it exactly. */
check("vision lines sit at the origin, as Smoke's own do",
      firstWall.position.x === 0 && firstWall.position.y === 0,
      JSON.stringify(firstWall.position));
check("so the points themselves land where the map actually is",
      firstWall.points[0].x === 1750 && firstWall.points[0].y === 650,
      JSON.stringify(firstWall.points[0]));
/* The style was the other half of it: a curve's defaults are a white
 * 5px stroke over an opaque fill, which drew a filled white blob over
 * the map instead of Smoke's hairline. */
check("and they are styled as Smoke styles its own",
      firstWall.style.strokeColor === "#000000" && firstWall.style.fillOpacity === 0
      && firstWall.style.strokeWidth === 8 && firstWall.style.strokeOpacity === 1,
      JSON.stringify(firstWall.style));

const after = normaliseConfig(mock.store.metadata[CONFIG_KEY]);
check("three layers were configured automatically",
      after.layers.slice(0, 3).map((l) => l.heightCells).join(",") === "0,3,6",
      after.layers.map((l) => l.heightCells).join(","));
check("the layers are named after their floors",
      after.layers[0].label === "Ground floor" && after.layers[1].label === "Floor 1");
check("the ground floor does not hide anything, the storeys above do",
      after.layers[0].hidesBelow === false && after.layers[1].hidesBelow === true);
check("every layer remembers its geometry, so it can be rebuilt",
      after.layers.slice(0, 3).every((l) => l.geometry.length === 4),
      after.layers.map((l) => l.geometry.length).join(","));
check("and the name its artwork will be given",
      after.layers[1].artworkName === "Tavern - Floor 1",
      after.layers.map((l) => l.artworkName).join(" | "));

/* Re-importing must replace, not accumulate -- and must not touch walls
 * the GM drew by hand. */
mock.seedItem({ ...mkItem("hand-drawn", "My own wall", { layer: "FOG" }), type: "PATH" });
document.getElementById("importDetails").open = true;
const input2 = await waitFor("the file picker again",
  () => document.querySelector("#importBody input[type=file]"));
const dt2 = new DataTransfer();
dt2.items.add(new File([uvtt(0)], "Tavern_00.dd2vtt", { type: "application/json" }));
input2.files = dt2.files;
input2.dispatchEvent(new Event("change"));
const btn2 = await waitFor("the re-import button",
  () => { const b = importButton(); return b && !b.disabled ? b : null; });
btn2.click();
await waitFor("the re-import to finish",
  () => /Imported 1 floor\(s\)/.test($("#status").textContent));
const walls2 = [...mock.store.items.values()].filter((i) => i.metadata[WALL_KEY]);
check("a re-import replaces the previous import rather than stacking it",
      walls2.length === 5, `${walls2.length} imported items remain`);
check("and leaves walls the GM drew by hand alone",
      !!mock.store.items.get("hand-drawn"));

/* --- a failed import has to say why ------------------------------- */
/* The Owlbear host rejects across a postMessage boundary and does not
 * always reject with an Error, so `${e.message}` produced the single
 * word "undefined" -- no reason, no step, cause discarded. */
for (const [reason, expect] of [
  [undefined, /gave no reason/],
  ["the scene is read only", /read only/],
  [{ error: "permission denied" }, /permission denied/],
  [new Error("boom"), /boom/],
]) {
  const input3 = await waitFor("the file picker",
    () => document.querySelector("#importBody input[type=file]"));
  const dt3 = new DataTransfer();
  dt3.items.add(new File([uvtt(0)], "Tavern_00.dd2vtt", { type: "application/json" }));
  input3.files = dt3.files;
  input3.dispatchEvent(new Event("change"));
  const b3 = await waitFor("the import button",
    () => { const b = importButton(); return b && !b.disabled ? b : null; });
  // Armed immediately before the click: anything else touching the scene
  // in between would otherwise swallow the one-shot rejection.
  setStatusForTest();
  /* Any addItems the import causes will do. There used to be a filter
   * here picking out the batch carrying the lights, from when the import
   * created them itself; it now records them and the per-floor pass
   * builds them, so the two writes are no longer told apart by their item
   * types -- and the point was never which write failed. */
  mock.failNextAddItems(reason);
  b3.click();
  /* The import itself now writes no items at all -- it records geometry
   * and lamps into the save format, and the per-floor pass builds the
   * shown floor's from it -- so the write the host gets to reject is that
   * pass's, and its message is the one that has to be legible. */
  await waitFor("the failure to be reported",
    () => /Import failed/.test($("#status").textContent));
  const msg = $("#status").textContent;
  check(`a rejection of ${JSON.stringify(reason && reason.message || reason)} is explained`,
        expect.test(msg) && !/undefined/.test(msg), msg);
  check("and it names the step that failed",
        /adding \d+ wall\(s\) and lamp\(s\)/.test(msg), msg);
  const detail = document.getElementById("errorDetail");
  check("and the raw value is shown in the panel, not only the console",
        !!detail && detail.textContent.includes("type:"),
        detail ? detail.textContent.slice(0, 80) : "(no detail block)");
}

// Leave the scene in a good state for the checks that follow.
{
  const input4 = document.querySelector("#importBody input[type=file]");
  const dt4 = new DataTransfer();
  dt4.items.add(new File([uvtt(0)], "Tavern_00.dd2vtt", { type: "application/json" }));
  input4.files = dt4.files;
  input4.dispatchEvent(new Event("change"));
  const b4 = await waitFor("the import button again",
    () => { const b = importButton(); return b && !b.disabled ? b : null; });
  b4.click();
  await waitFor("the recovery import",
    () => /Imported 1 floor/.test($("#status").textContent));
}

/* --- extracting floor artwork out of the .dd2vtt ------------------- */
/* Dungeon Alchemist's Universal VTT export writes no separate image
 * file: the picture is inside each .dd2vtt as base64. Pulling it out is
 * what saves a second export, so the whole path is driven here --
 * base64 to a File, to an asset upload with the file's own resolution. */
const importButtons = () => [...importBody().querySelectorAll("button")];
const extractBtn = await waitFor("the extract button",
  () => importButtons().find((b) => /^1\. Extract /.test(b.textContent)));
check("extracting and placing are separate steps",
      /Extract 1 to library/.test(extractBtn.textContent)
      && importButtons().some((b) => /^2\. Place from library/.test(b.textContent)),
      importButtons().map((b) => b.textContent).join(" | "));

/* Uploading and picking are deliberately not chained: uploadImages
 * resolves when the host has accepted the request, not when the images
 * are in the library and findable, and the host may put its own confirm
 * window up. Opening the picker in the same breath landed it on top of
 * that, with nothing yet to pick. */
extractBtn.click();
await waitFor("the artwork to be uploaded", () => spy.uploads.length > 0);
check("extracting does not open the picker",
      spy.pickerCalls.length === 0, JSON.stringify(spy.pickerCalls));
await waitFor("the upload to report back",
  () => /Sent 1 image/.test($("#status").textContent));
check("and it says where the images went, by name",
      /Tavern - Ground floor/.test($("#status").textContent),
      $("#status").textContent);

/* What the GM picks once the library window is open. The name is what
 * ties each image back to its floor. */
mock.queuePickedImages([{
  name: "Tavern - Ground floor",
  image: { url: "https://example/ground.png", mime: "image/png",
           width: 2560, height: 2560 },
  grid: { offset: { x: 0, y: 0 }, dpi: 256 },
}]);
importButtons().find((b) => /^2\. Place from library/.test(b.textContent)).click();
check("the floor image is extracted and uploaded as a map asset",
      spy.uploads[0].typeHint === "MAP", JSON.stringify(spy.uploads[0]));
check("it is named after its floor, so it can be matched back later",
      spy.uploads[0].name === "Tavern - Ground floor", spy.uploads[0].name);
check("it carries the resolution from the file, not a guess",
      spy.uploads[0].dpi === 256, String(spy.uploads[0].dpi));
check("and the base64 really decoded to image bytes",
      spy.uploads[0].bytes > 0 && spy.uploads[0].mime === "image/png",
      `${spy.uploads[0].bytes} bytes, ${spy.uploads[0].mime}`);

/* The step that removes the manual work: Owlbear's own picker hands back
 * a usable url, which uploadImages cannot, so the image can be placed and
 * bound without the GM dragging or aligning anything. */
await waitFor("the picker to be opened", () => spy.pickerCalls.length > 0);
check("the picker asks for maps, and does not pre-filter the list",
      spy.pickerCalls[0].multiple === true
      && spy.pickerCalls[0].defaultSearch === undefined
      && spy.pickerCalls[0].typeHint === "MAP",
      JSON.stringify(spy.pickerCalls[0]));

const placed = await waitFor("the artwork to be placed",
  () => [...mock.store.items.values()].find((i) => i.name === "Tavern - Ground floor"));
check("the picked image is placed as a map item", placed.type === "IMAGE"
      && placed.layer === "MAP", `${placed.type}/${placed.layer}`);
check("at the same corner the walls were put at",
      placed.position.x === 1000 && placed.position.y === 500,
      JSON.stringify(placed.position));
await waitFor("the artwork to be bound to its floor",
  () => placedBoundSlot() === 0);
check("and bound to its floor automatically, with no dragging",
      placedBoundSlot() === 0, String(placedBoundSlot()));

/* --- the inspector, which is how an undocumented neighbour gets read -- */
mock.setSelection([placed.id]);
// Wait for the CONTENT, not the element: the pane is already there from
// the previous selection and would satisfy a existence check instantly.
const inspected = await waitFor("the inspector to show this selection", () => {
  const pre = document.querySelector("#inspectBody pre");
  return pre && pre.textContent.includes(placed.id) ? pre.textContent : null;
});
check("the inspector dumps every metadata key on the selection",
      inspected.includes("com.candlewickstudio.heightlayers/layerMember")
      && inspected.includes('"type": "IMAGE"'), inspected.slice(0, 120));
mock.setSelection([]);


/* --- only the visible floor's walls block sight -------------------- */
/* An import creates every floor's walls at once. Nothing was switching
 * them, so on the ground floor you were blocked by the storey above as
 * well as your own -- Smoke's vision lines live on the POINTER layer,
 * which the visibility rule deliberately leaves alone, and they cannot
 * be switched with `visible` because Smoke makes its own invisible. */
const SEEN = "com.battle-system.smoke/isVisionLine";
const wallsOf = (slot) => [...mock.store.items.values()].filter((i) =>
  i.metadata[WALL_KEY] && i.metadata[WALL_KEY].layer === slot
  && i.metadata[WALL_KEY].kind !== "light");

await saveCfg((c) => {
  [0, 2.5, 5].forEach((h, i) => { c.layers[i].heightCells = h; c.layers[i].enabled = true; });
});
await waitFor("the top floor to hold the only walls",
  () => wallsOf(2).length > 0 && wallsOf(0).length === 0 && wallsOf(1).length === 0);
/* Hiding them was not enough, and neither was stripping Smoke's
 * metadata: Owlbear shows hidden items to the GM at reduced opacity, so
 * every floor's wall lines stayed on screen whatever we did -- faintly,
 * and in the wrong colour, because Smoke only draws the ones it knows
 * about. They have to not exist. */
check("a floor that is not being shown has no walls in the scene at all",
      wallsOf(0).length === 0 && wallsOf(1).length === 0,
      `${wallsOf(0).length} + ${wallsOf(1).length} still there`);
check("and the floor being shown has its own, handed to Smoke",
      wallsOf(2).length > 0 && wallsOf(2).every((w) => w.metadata[SEEN] === true),
      `${wallsOf(2).length} walls`);

// Switch the top two floors off: the ground floor becomes the one shown.
await saveCfg((c) => { c.layers[1].enabled = false; c.layers[2].enabled = false; });
await waitFor("the ground floor's walls to be rebuilt",
  () => wallsOf(0).length > 0);
check("switching floors rebuilds the new one's walls from the saved geometry",
      wallsOf(0).length === 4 && wallsOf(2).length === 0,
      `ground ${wallsOf(0).length}, top ${wallsOf(2).length}`);
check("rebuilt walls carry Smoke's flags, and doors stay doors",
      wallsOf(0).every((w) => w.metadata[SEEN] === true)
      && wallsOf(0).some((w) => w.metadata[WALL_KEY].kind === "door"),
      wallsOf(0).map((w) => w.metadata[WALL_KEY].kind).join(","));
check("and a door imported open comes back open, not as a wall",
      wallsOf(0).filter((w) => w.metadata[WALL_KEY].kind === "door")
        .every((w) => w.metadata["com.battle-system.smoke/blocking"]
                      === w.metadata[WALL_KEY].blocks),
      "an open door must not come back blocking");
await saveCfg((c) => { c.layers[1].enabled = true; c.layers[2].enabled = true; });
await tick();

/* --- fog the building, clear the outdoors -------------------------- */
/* A fog region is an ordinary PATH on the FOG layer with no metadata of
 * its own -- read off ones drawn by hand, and the same for Owlbear's own
 * fog and for Smoke -- so they can simply be generated from the shape
 * the imported walls describe. */
const FOG_GEN = "com.candlewickstudio.heightlayers/generatedFog";
const fogPaths = () => [...mock.store.items.values()]
  .filter((i) => i.metadata[FOG_GEN]);

/* Fog is a switch, not a button: the shape changes with the floor, so a
 * button would be one you had to remember to press. */
/* A fog region ADDS fog, so the shape generated is the building's own
 * outline. An intermediate version generated the inverse and everything
 * EXCEPT the building went dark. It is STATIC fog either way -- vision
 * does not clear it -- which is a limit of what fog items can express,
 * not of the shape. */
/* One choice of three, not a switch and a surprise: a map-wide fill
 * under a building-shaped region would simply hide the region, so the
 * scene's own fill has to move with this. */
const fogFillSelect = () => {
  // Re-queried each time: the section re-renders on every change, so a
  // node held across one is detached and setting it does nothing.
  const fb = document.getElementById("fogBody");
  return fb && [...fb.querySelectorAll("select")]
    .find((sel) => [...sel.options].some((o) => o.value === "building"));
};
const setFog = async (value) => {
  const sel = await waitFor(`the fog choice (${value})`, fogFillSelect);
  sel.value = value;
  sel.dispatchEvent(new Event("change"));
};
check("fog is one choice of three",
      [...(await waitFor("the fog choice", fogFillSelect)).options]
        .map((o) => o.value).join(",") === "off,map,building");

await setFog("map");
await waitFor("the scene's own fog fill to come on",
  () => mock.store.fogFilled === true);
check("'the whole map' is the scene's own fill, which vision clears",
      mock.store.fogFilled === true && fogPaths().length === 0,
      `filled=${mock.store.fogFilled}, ${fogPaths().length} generated`);

await setFog("building");
await waitFor("the fog region to be generated", () => fogPaths().length > 0);
check("and choosing the building turns that fill back off, or it would hide it",
      mock.store.fogFilled === false, String(mock.store.fogFilled));
const fp = fogPaths()[0];
check("fog is generated as a plain path on the fog layer",
      fp.type === "PATH" && fp.layer === "FOG" && fp.name === "Fog Path",
      `${fp.type}/${fp.layer}/${fp.name}`);
check("it traces the building, one ring per enclosed area",
      fp.commands.filter((c) => c[0] === 0).length >= 1
      && fp.fillRule === "nonzero",
      `${fp.commands.filter((c) => c[0] === 0).length} rings, ${fp.fillRule}`);
const handDrawn = { ...mkItem("my-fog", "Fog Path", { layer: "FOG" }), type: "PATH" };
mock.seedItem(handDrawn);
await OBR.scene.items.updateItems([], () => {});
await tick();
await setFog("off");
await waitFor("the generated region to be removed", () => fogPaths().length === 0);
check("and 'none' leaves the scene's fill off too",
      mock.store.fogFilled === false, String(mock.store.fogFilled));
check("switching it off removes what it made and leaves hand-drawn fog alone",
      !!itemById("my-fog"), "hand-drawn fog must survive");

/* --- the fog colour follows the floor ------------------------------ */
/* Owlbear's fog is a single colour -- FogStyle is {color, strokeWidth},
 * no texture and no image -- so "earth below, roof above" is as far as
 * its own fog can be taken. */
await saveCfg((c) => {
  c.layers[0].fogColor = "#4a3b2a";          // earth, for the ground floor
  c.layers[1].enabled = false;
  c.layers[2].enabled = false;
});
await waitFor("the fog to follow the ground floor",
  () => mock.store.fogColor === "#4a3b2a");
check("the fog takes the colour of the floor being shown",
      mock.store.fogColor === "#4a3b2a", mock.store.fogColor);

const fogWrites = spy.fogColors.length;
await saveCfg((c) => { c.layers[1].enabled = true; c.layers[2].enabled = true; });
await tick();
check("a floor with no colour set leaves the fog alone",
      spy.fogColors.length === fogWrites, spy.fogColors.join(","));

/* --- vision follows the floor -------------------------------------- */
/* Hiding a token was never enough: Smoke gives vision to anything
 * flagged for it, seen or not, so a mini left downstairs kept revealing
 * the ground floor while the storey above was being played on. */
const VISION = "com.battle-system.smoke/hasVision";
const VISION_OFF = "com.candlewickstudio.heightlayers/visionOffByFloor";
mock.seedItem({ ...mkItem("seer", "Jimothy"),
  metadata: { [VISION]: true, "com.battle-system.smoke/visionRange": "30" } });
mock.seedItem({ ...mkItem("blind", "No vision"), metadata: { [VISION]: false } });
await OBR.scene.items.updateItems([], () => {});

await saveCfg((c) => {
  [0, 2.5, 5].forEach((h, i) => { c.layers[i].heightCells = h; c.layers[i].enabled = true; });
});
await waitFor("the downstairs token to go dark",
  () => itemById("seer").metadata[VISION] === false);
check("a token on another floor stops lighting the map",
      itemById("seer").metadata[VISION] === false
      && itemById("seer").metadata[VISION_OFF] === true);
check("its range and angles are left alone",
      itemById("seer").metadata["com.battle-system.smoke/visionRange"] === "30",
      "only the switch is this extension's business");
check("a token the GM gave no vision is not touched",
      itemById("blind").metadata[VISION] === false
      && !(VISION_OFF in itemById("blind").metadata),
      "it must not acquire vision by standing on the right floor");

// Bring the ground floor up: the token that was darkened lights again.
await saveCfg((c) => { c.layers[1].enabled = false; c.layers[2].enabled = false; });
await waitFor("vision to come back",
  () => itemById("seer").metadata[VISION] === true);
check("vision comes back when its own floor does",
      itemById("seer").metadata[VISION] === true
      && !(VISION_OFF in itemById("seer").metadata));
check("and the one with none still has none",
      itemById("blind").metadata[VISION] === false);
await saveCfg((c) => { c.layers[1].enabled = true; c.layers[2].enabled = true; });
await waitFor("it to go dark again",
  () => itemById("seer").metadata[VISION] === false);

/* --- artwork binds itself ----------------------------------------- */
/* The step that was missing in practice: an image dragged in by hand was
 * left unbound, and an unbound image never hides -- so every floor's
 * artwork was drawn over every other, which looks exactly like one of
 * them being partly transparent. */
const cfgNow = normaliseConfig(mock.store.metadata[CONFIG_KEY]);
mock.seedItem({ ...mkItem("dragged-in", cfgNow.layers[1].artworkName,
                          { layer: "MAP" }) });
await OBR.scene.items.updateItems([], () => {});
await waitFor("the dragged-in image to bind itself",
  () => itemById("dragged-in").metadata["com.candlewickstudio.heightlayers/layerMember"] === 1);
document.querySelector("#layerBody").closest("details").open = true;
await waitFor("the layer settings to report on the artwork",
  () => /image.* bound/.test(document.querySelector("#layerBody").textContent));
check("each layer says how many of its walls Smoke can currently see",
      /\d+ wall\/door\/window item\(s\), (\d+ given to Smoke|none given to Smoke)/
        .test(document.querySelector("#layerBody").textContent),
      document.querySelector("#layerBody").textContent.slice(0, 240));

check("each layer says whether its artwork is showing or hidden",
      /SHOWING/.test(document.querySelector("#layerBody").textContent)
      && /hidden/.test(document.querySelector("#layerBody").textContent),
      document.querySelector("#layerBody").textContent.slice(0, 200));

check("an image named after a floor binds itself, with no button pressed",
      itemById("dragged-in").metadata["com.candlewickstudio.heightlayers/layerMember"] === 1);
check("and is stacked in floor order so it cannot sit under the floor below",
      itemById("dragged-in").zIndex === 1000 + 1
      && itemById("dragged-in").disableAutoZIndex === true,
      `z=${itemById("dragged-in").zIndex}`);

/* --- Smoke's own elevation regions are no longer written ---------- */
/* Writing them broke Smoke's line of sight. What replaced it does not
 * touch Smoke's data at all: floors that are not being shown are removed
 * from it, so it only ever has one floor's walls to reason about. */
check("the extension no longer offers to write Smoke's elevation regions",
      !importButtons().some((b) => /Map layers to Smoke/.test(b.textContent)),
      importButtons().map((b) => b.textContent).join(" | "));
check("and never wrote that key in this run",
      mock.store.metadata["com.battle-system.smoke/elevationMapping"] === undefined,
      JSON.stringify(mock.store.metadata["com.battle-system.smoke/elevationMapping"]));

/* --- the scene scan, which is how an undocumented format gets read --- */
/* Selecting the right item only helps if you know which item to select,
 * and for learning a neighbour's format that is the hard part. The scan
 * sweeps every item and the scene itself. */
mock.seedItem({ ...mkItem("smoke-line", "Vision Line (Line)", { layer: "POINTER" }),
  type: "CURVE", visible: false, locked: true,
  metadata: { "com.battle-system.smoke/isVisionLine": true,
              "com.battle-system.smoke/elevationLayer": 2 } });
await OBR.scene.items.updateItems([], () => {});
await tick();
document.getElementById("inspectDetails").open = true;
const scanBtn = await waitFor("the scan button",
  () => [...document.querySelectorAll("#inspectBody button")]
    .find((b) => /Scan scene/.test(b.textContent)));
scanBtn.click();
const scan = await waitFor("the scan output",
  () => { const p = document.getElementById("scanOut"); return p && p.textContent; });
check("the scan finds another extension's keys and an example value",
      scan.includes("com.battle-system.smoke")
      && scan.includes("elevationLayer") && scan.includes('"example": 2'),
      scan.slice(0, 200));
check("it groups by namespace, so a neighbour's data is legible at a glance",
      JSON.parse(scan)["com.battle-system.smoke"] !== undefined);
check("and it reports where each key lives",
      scan.includes("on CURVE"), scan.slice(0, 200));

/* --- the lamps ----------------------------------------------------- */
/* The whole point of the section, in the GM's words: the lamps worked but
 * "they ignore the walls and layer hierarchy since they are working
 * through fog rather than smoke and spectre". Driven through the real UI
 * rather than by writing config, because "the switch does nothing until
 * you change floors" was exactly the bug. */
await saveCfg((c) => {
  c.lighting.emit = false;
  c.lighting.glow = false;
});
await tick();
document.querySelector("#lightBody") && (() => {
  const d = [...document.querySelectorAll("details")]
    .find((x) => /Lighting/.test(x.querySelector("summary").textContent));
  if (d) d.open = true;
})();
await tick();

const lampsInScene = () => [...mock.store.items.values()].filter((i) =>
  i.metadata && i.metadata[WALL_KEY] && i.metadata[WALL_KEY].kind === "light");
const wallsInScene = () => [...mock.store.items.values()].filter((i) =>
  i.metadata && i.metadata[WALL_KEY] && i.metadata[WALL_KEY].kind !== "light");
check("the shown floor's lamps are in the scene",
      lampsInScene().length === 1,
      `${lampsInScene().length} lamp(s)`);

/* Re-queried on every use, never held. renderLighting replaces the whole
 * section body, so a reference taken before a re-render is a detached
 * node: clicking it does nothing the panel can see. */
const lightCheck = (re) => [...document.querySelectorAll("#lightBody .chk")]
  .find((l) => re.test(l.textContent));
const emitSwitch = () => {
  const l = lightCheck(/light the map/i);
  return l && l.querySelector("input");
};
await waitFor("the emission switch", emitSwitch);
check("and they emit nothing until the switch is thrown",
      lampsInScene().every((l) =>
        !(SMOKE + "/hasVision" in l.metadata)
        && !("rodeo.owlbear.dynamic-fog/light" in l.metadata)));

emitSwitch().click();
await waitFor("the lamps to start emitting",
  () => lampsInScene().some((l) => l.metadata[`${SMOKE}/hasVision`] === true));
const emitting = lampsInScene()[0];
check("throwing it makes them Smoke vision sources, in Smoke's own shape",
      emitting.metadata[`${SMOKE}/hasVision`] === true
      && typeof emitting.metadata[`${SMOKE}/visionRange`] === "string"
      && emitting.metadata[`${SMOKE}/visionOutAngle`] === "360",
      JSON.stringify(emitting.metadata));
check("and NOT in the format that ignored the walls",
      !("rodeo.owlbear.dynamic-fog/light" in emitting.metadata),
      JSON.stringify(Object.keys(emitting.metadata)));

/* Switching floors has to take the lamps with it. A lamp left behind
 * lights a floor nobody is looking at -- and through its walls, since the
 * fog extension reading it knows nothing about floors. */
/* Toggled twice in quick succession on purpose. Each of these passes
 * reconciles the scene against the config, and an event arriving while
 * one is in flight used to be DROPPED -- so a floor switch at the wrong
 * moment left the previous floor's walls and lamps in the scene with no
 * event coming to correct it. */
await saveCfg((c) => { c.layers[2].enabled = false; });
await saveCfg((c) => { c.layers[1].enabled = false; });
await saveCfg((c) => { c.layers[1].enabled = true; });
await waitFor("the lamp to follow its floor",
  () => lampsInScene().length === 1
        && lampsInScene()[0].metadata[WALL_KEY].layer === 1);
check("switching floors swaps which floor's lamps exist",
      lampsInScene()[0].metadata[WALL_KEY].layer === 1,
      JSON.stringify(lampsInScene().map((l) => l.metadata[WALL_KEY].layer)));
check("and the one now showing is the one emitting",
      lampsInScene()[0].metadata[`${SMOKE}/hasVision`] === true,
      JSON.stringify(lampsInScene()[0].metadata));

await saveCfg((c) => { c.layers[2].enabled = true; });
await tick();

/* Turning emission off again has to strip the keys back out, or a lamp
 * keeps lighting the map after being told to stop. */
emitSwitch().click();
await waitFor("the lamps to stop emitting",
  () => lampsInScene().every((l) => !(`${SMOKE}/hasVision` in l.metadata)));
check("switching it off strips the vision keys back out",
      lampsInScene().every((l) =>
        !Object.keys(l.metadata).some((k) => k.startsWith(`${SMOKE}/vision`))),
      JSON.stringify(lampsInScene().map((l) => Object.keys(l.metadata))));

/* The glow is a shader, so nothing about it can be seen from here -- the
 * EFFECT items live in scene.local on each client and are built by the
 * background page, which this harness does not run. What IS worth
 * checking is that the controls exist and write what they claim to. */
lightCheck(/light and shadow/i).querySelector("input").click();
await waitFor("the glow settings to appear",
  () => document.querySelectorAll('#lightBody input[type=range]').length >= 4);
check("the glow has darkness, brightness, size, flicker and speed",
      document.querySelectorAll("#lightBody input[type=range]").length === 5,
      `${document.querySelectorAll("#lightBody input[type=range]").length} sliders`);
const slid = (label) => [...document.querySelectorAll("#lightBody .row")]
  .find((r) => r.querySelector("input[type=range]")
               && label.test(r.textContent))
  .querySelector("input[type=range]");
const drag = async (label, value, read) => {
  const r = slid(label);
  r.value = String(value);
  r.dispatchEvent(new Event("input"));
  await waitFor(`${label} to be saved`,
    () => read(normaliseConfig(mock.store.metadata[CONFIG_KEY]).lighting) === value);
};
await drag(/Brightness/, 1.5, (l) => l.brightness);
check("and dragging one saves it, so it can be tuned while watching the table",
      normaliseConfig(mock.store.metadata[CONFIG_KEY]).lighting.brightness === 1.5);

/* The setting the rest of them depend on. A lamp drawn onto artwork that
 * is already fully lit can only wash it out; what makes a room read as
 * lit is the floor away from the lamp being dark. */
await drag(/Unlit floor darkness/, 0, (l) => l.ambient);
check("turning the darkness off says so, rather than looking broken",
      /will look like patches laid on top/.test($("#lightBody").textContent),
      $("#lightBody").textContent.slice(-240));
await drag(/Unlit floor darkness/, 0.7, (l) => l.ambient);
check("and turning it up explains what it is doing instead",
      /lifts its own pool back out of it/.test($("#lightBody").textContent),
      $("#lightBody").textContent.slice(-240));
check("the lamps are selectable, since there is nothing on the map to click",
      [...document.querySelectorAll("#lightBody button")]
        .some((b) => /Select this floor's lamps/.test(b.textContent)));

/* --- windows, and who gets to see the light ------------------------ */
check("a window can be told to stop light, or not",
      /Windows stop light too/.test($("#lightBody").textContent),
      $("#lightBody").textContent.slice(0, 200));
const winSwitch = () => {
  const l = lightCheck(/windows stop light/i);
  return l && l.querySelector("input");
};
check("and it starts out blocking, because a lamp otherwise spills outdoors",
      winSwitch().checked === true);
winSwitch().click();
await waitFor("the window setting to be saved",
  () => normaliseConfig(mock.store.metadata[CONFIG_KEY])
          .lighting.windowsBlockLight === false);
check("switching it off says what that means",
      /shows at its windows/.test($("#lightBody").textContent),
      $("#lightBody").textContent.slice(-240));
winSwitch().click();
await waitFor("it to go back",
  () => normaliseConfig(mock.store.metadata[CONFIG_KEY])
          .lighting.windowsBlockLight === true);

/* The complaint: lamps lit rooms nobody had been in, so an unexplored
 * building glowed room by room through the fog. */
const seenSwitch = () => {
  const l = lightCheck(/only light what a token can see/i);
  return l && l.querySelector("input");
};
check("lamps wait to be seen, by default",
      seenSwitch().checked === true
      && normaliseConfig(mock.store.metadata[CONFIG_KEY]).lighting.seenOnly === true);
seenSwitch().click();
await waitFor("the rule to be switched off",
  () => normaliseConfig(mock.store.metadata[CONFIG_KEY]).lighting.seenOnly === false);
check("and turning it off warns that the plan will show through the fog",
      /shows through the fog/.test($("#lightBody").textContent),
      $("#lightBody").textContent.slice(-240));
seenSwitch().click();
await waitFor("the rule to come back",
  () => normaliseConfig(mock.store.metadata[CONFIG_KEY]).lighting.seenOnly === true);

/* --- what the export dialog decided -------------------------------- */
/* Whether the artwork already has its lighting painted in is the single
 * biggest thing deciding whether any of this looks right, and it is
 * decided in Dungeon Alchemist rather than here. The file says which. */
check("a baked-in export is called out, because the glow cannot win against it",
      /exported WITH its lighting baked in/.test($("#lightBody").textContent),
      $("#lightBody").textContent.slice(0, 300));

// Re-import the same floor, this time exported unlit.
await saveCfg((c) => { c.lighting.glow = false; c.lighting.emit = false; });
/* The map has to be selected again: "Select this floor's lamps" above
 * moved the selection onto the lamps, and an import with no map selected
 * correctly refuses to guess which corner to align to. */
mock.setSelection(["item-map2"]);
await waitFor("the panel to notice the map again",
              () => $("#selBadge").textContent.includes("Tavern map"));
document.getElementById("importDetails").open = true;
/* The previous plan is cleared FIRST, by choosing no files at all, and
 * the wait below is on the Import button coming back. Without that the
 * button was already enabled from a file left pending by an earlier
 * import, so waiting on it returned at once and imported the stale plan
 * -- the config came back saying the artwork was baked, which was the
 * previous file talking. */
const filePicker = () => document.querySelector("#importBody input[type=file]");
filePicker().files = new DataTransfer().files;
filePicker().dispatchEvent(new Event("change"));
await waitFor("the previous plan to clear", () => !importButton());

const dtU = new DataTransfer();
dtU.items.add(new File([uvtt(0, { baked_lighting: false, ambient_light: "ff404a6e" })],
                       "Unlit_00.dd2vtt", { type: "application/json" }));
filePicker().files = dtU.files;
filePicker().dispatchEvent(new Event("change"));
const unlitBtn = await waitFor("the unlit file to be planned",
  () => { const b = importButton(); return b && !b.disabled ? b : null; });
unlitBtn.click();
await waitFor("the unlit import to finish",
  () => /exported UNLIT/.test($("#status").textContent));

const after2 = normaliseConfig(mock.store.metadata[CONFIG_KEY]);
check("an unlit export switches the lighting on by itself",
      after2.lighting.glow === true && after2.lighting.emit === true,
      JSON.stringify(after2.lighting));
check("and takes its shadow colour from the file's own ambient light",
      after2.lighting.ambientTint === "#404a6e",
      after2.lighting.ambientTint);
/* How far the picture still has to be brought down. A flat render at a
 * dark ambient is already dark; dimming it again by the amount a bright
 * one needs would just lose the floor. */
check("and dims by less than it would for a bright one",
      after2.lighting.ambient > 0 && after2.lighting.ambient < 0.55,
      String(after2.lighting.ambient));
check("the floor records what the file said, so the panel can explain itself",
      after2.layers[0].bakedLighting === false
      && after2.layers[0].ambientLight === "ff404a6e",
      JSON.stringify([after2.layers[0].bakedLighting, after2.layers[0].ambientLight]));

/* --- one dropdown, two fog extensions ------------------------------ */
/* Nothing in Owlbear is natively a wall or a light, so vision belongs to
 * whichever fog extension is installed -- and the two are not two
 * spellings of one thing. Smoke reads its own vision lines and has no
 * lighting to drive; Dynamic Fog derives walls from the native fog
 * shapes and has a lighting system of its own, including the secondary
 * lights that already do "only light what a token can see". */
await saveCfg((c) => { c.fogSystem = "smoke"; c.lighting.emit = true; });
await waitFor("the walls to settle as Smoke's",
  () => wallsInScene().length > 0
        && wallsInScene().every((w) => w.type === "CURVE"));
check("Smoke's walls are invisible locked curves on the pointer layer",
      wallsInScene().every((w) => w.layer === "POINTER" && w.visible === false),
      wallsInScene().map((w) => `${w.type}/${w.layer}`).join(","));

const fogSelect = () => [...document.querySelectorAll("#fogBody select")]
  .find((sel) => [...sel.options].some((o) => o.value === "fog"));
check("the choice is one dropdown, not a setting per feature",
      !!fogSelect() && fogSelect().options.length === 2,
      fogSelect() ? [...fogSelect().options].map((o) => o.value).join(",") : "(none)");
check("and 'both' is not offered, because it was the worst of the three",
      ![...fogSelect().options].some((o) => o.value === "both"));

/* Switching has to REBUILD, not leave two formats in one scene: a Smoke
 * curve is invisible to Dynamic Fog and vice versa. */
fogSelect().value = "fog";
fogSelect().dispatchEvent(new Event("change"));
await waitFor("the walls to be rebuilt for Dynamic Fog",
  () => wallsInScene().length > 0
        && wallsInScene().every((w) => w.type !== "CURVE"));
check("switching rebuilds the floor in the other format",
      wallsInScene().every((w) => w.layer === "FOG"),
      wallsInScene().map((w) => `${w.type}/${w.layer}`).join(","));
check("its walls are the native fog shapes, which is what it reads",
      wallsInScene().some((w) => w.type === "PATH"
        && w.metadata[WALL_KEY].kind === "wall"),
      wallsInScene().map((w) => `${w.metadata[WALL_KEY].kind}:${w.type}`).join(","));
/* A PORTAL IS ITS OWN ITEM carrying the door span. This was briefly
 * rewritten to put portals on the wall PATHs, reasoning from the
 * metadata -- `start`/`end` are an index and a distance ALONG A PATH,
 * which reads like a position inside a parent shape. The inference was
 * wrong and the doors had been working all along: a LINE has one
 * segment, so `index: 0` is the line itself. Dynamic Fog's own doors are
 * separate items too -- "represented by a path showing the extent of the
 * door as well as a door icon". */
const doorsOf = (w) => w.metadata["rodeo.owlbear.dynamic-fog/doors"];
const portals = () => wallsInScene()
  .filter((w) => ["door", "window"].includes(w.metadata[WALL_KEY].kind));
check("a portal is its own item, carrying its span",
      portals().length > 0 && portals().every((w) =>
        Array.isArray(doorsOf(w)) && doorsOf(w)[0].start.index === 0
        && doorsOf(w)[0].end.distance > 0),
      JSON.stringify(portals().map(doorsOf)));
check("a window is a door that is shut, since Dynamic Fog has no window",
      portals().filter((w) => w.metadata[WALL_KEY].kind === "window")
        .every((w) => doorsOf(w)[0].open === false),
      JSON.stringify(portals()
        .filter((w) => w.metadata[WALL_KEY].kind === "window").map(doorsOf)));
check("no Smoke vision line is left behind",
      !wallsInScene().some((w) => w.metadata["com.battle-system.smoke/isVisionLine"]),
      "a wall in the unused format is as useless as one on the wrong floor");

/* The lamps go through the other extension too -- as its OWN lights,
 * marked secondary, which is the field that makes one wait until
 * somebody with vision can see it. */
await waitFor("the lamps to emit as Dynamic Fog lights",
  () => lampsInScene().some((l) => l.metadata["rodeo.owlbear.dynamic-fog/light"]));
const dfLamp = lampsInScene()[0];
check("a lamp becomes one of Dynamic Fog's lights, marked secondary",
      dfLamp.metadata["rodeo.owlbear.dynamic-fog/light"].lightType === "SECONDARY",
      JSON.stringify(dfLamp.metadata["rodeo.owlbear.dynamic-fog/light"]));
check("with the reach the map file gave it",
      dfLamp.metadata["rodeo.owlbear.dynamic-fog/light"].attenuationRadius > 0);
check("and Smoke's vision keys are gone from it",
      !Object.keys(dfLamp.metadata).some((k) => k.startsWith(`${SMOKE}/vision`))
      && !(`${SMOKE}/hasVision` in dfLamp.metadata),
      JSON.stringify(Object.keys(dfLamp.metadata)));

/* The controls that are Dynamic Fog's job stop being offered, rather
 * than being offered and quietly doing nothing. */
await saveCfg((c) => { c.lighting.glow = true; });
await tick(); await tick();
check("the shadow and visibility controls are not offered in this mode",
      !lightCheck(/windows stop light/i) && !lightCheck(/only light what a token/i),
      $("#lightBody").textContent.slice(0, 160));
check("and the panel says whose job they now are",
      /Dynamic Fog's doing in this mode/.test($("#lightBody").textContent),
      $("#lightBody").textContent.slice(-260));
check("while the flicker, which is ours either way, stays",
      !!lightCheck(/light and shadow/i)
      && document.querySelectorAll("#lightBody input[type=range]").length === 5);

// ...and back, with the walls rebuilt again.
fogSelect().value = "smoke";
fogSelect().dispatchEvent(new Event("change"));
await waitFor("the walls to come back as Smoke's",
  () => wallsInScene().length > 0
        && wallsInScene().every((w) => w.type === "CURVE"));
check("switching back rebuilds them again, so neither way is one-directional",
      wallsInScene().every((w) => w.layer === "POINTER"));
check("and the lamp drops Dynamic Fog's light for Smoke's vision",
      lampsInScene().every((l) =>
        !("rodeo.owlbear.dynamic-fog/light" in l.metadata))
      && lampsInScene().some((l) => l.metadata[`${SMOKE}/hasVision`] === true),
      JSON.stringify(lampsInScene().map((l) => Object.keys(l.metadata))));

document.title = failures === 0 ? "SMOKE_PASS" : `SMOKE_FAIL_${failures}`;
flush();
