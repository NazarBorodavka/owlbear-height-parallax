# Owlbear Height-Layer Parallax & Lighting Extension — Handoff

**This document is authoritative.** Read it fresh each session rather than
trusting a remembered summary of its status — it will be updated as the
project moves, and a stale mental model of it is worse than re-reading it.

Status as of 2026-12-01: **Phases 0, 1, 2, 3a and 4 built.** Phase 5
(lighting) is partly done — an import creates lights, but their falloff
does not yet follow height.
`phase0/index.html` is the shader spike §7 asks for and it runs; what it
cannot do from here is answer either of its two questions, because both
need the projector laptop and the real table. See `phase0/README.md` for
the checklist and for the three things the spike settled on paper (the
viewpoint question §8, the small-h approximation §6.4, the uniform budget
§3.2). Phase 1 is built and verified (`extension/`): the save format below, the
five-slot layer strip, and height assignment from the panel and from an
item's right-click menu. `tests/run-panel-smoke.sh` drives the real panel
against a mock SDK and asserts §4.1, §4.2 and §4.3 as executable rules
rather than promises. Phase 2 is built and verified too
(`extension/visibility.mjs`), as is the Dungeon Alchemist importer
(`extension/uvtt.mjs`, §6.8). Phases 3b-5 are not started. Nothing in `tracker/` or `extension/`
of the sibling `owlbear-sync-v2` project has been touched, and nothing
here should require touching it either — see "Compatibility contract"
below, which is load-bearing, not a suggestion.

---

## 1. What this is, in one paragraph

A second, independent Owlbear Rodeo extension. The operator (GM) is
running a physical tabletop with a ceiling-mounted projector throwing
the Owlbear scene onto a real table, and a separate extension (the
sibling project, `owlbear-sync-v2`) tracks physical miniatures with a
camera and pushes their positions into the scene. This extension adds
**up to 5 height layers** (roofs, floors, canopies) to the 2D map, so
that the projected image gets a convincing illusion of 3D structure —
parallax as the view pans, tokens hidden/shown correctly depending on
which floor they're standing on, lighting that falls off correctly
across height, and fog-of-war interaction between layers — without
actually requiring a 3D engine, because Owlbear's shader hook has no
texture/heightmap input (see §3.2) and genuinely doesn't need one for
this scope.

## 2. Why this project exists (context from the sibling project)

The user plays physical miniatures on a table under a ceiling projector
(Owlbear Rodeo projected top-down), tracked by a near-IR camera running
custom ring-code markers (`owlbear-sync-v2`). That project's extension
(`extension/main.js`) already solves: calibrating what rectangle of the
scene the projector is showing (`Position Anchor` → `Projector view`,
with an auto-captured `projectorRect` in scene metadata), smooth
position reporting, and auto-zoom to a known grid size. Research during
that project (see its conversation history, "VTT with real 3D parallax"
discussion) concluded:

- A true free-roaming 3D camera is **structurally incompatible** with a
  fixed top-down projector onto a flat table: height-based parallax only
  looks correct from one viewpoint, and a 3D VTT's camera is normally
  free, which would desync the projected ground plane from the table
  the instant anyone orbits it.
- An **orthographic (or effectively fixed, near-orthographic) top-down
  camera over real geometry** is the one configuration that keeps the
  ground plane registered to the table while still allowing real
  elevation cues — parallax, lighting, hidden/shown-by-floor — which is
  exactly this request.
- Owlbear's SDK (checked against the published `.d.ts` files for SDK
  `3.1.0`, which is what the sibling extension imports — re-check
  against whatever version you actually install) has an `Effect` item
  type with a full SKSL fragment shader (`sksl: string`) and numeric/
  vector/matrix uniforms, but **no texture/sampler uniform type**. You
  cannot hand the shader a raster heightmap. You CAN hand it a short
  list of numbers (wall heights, positions) and raymarch/offset against
  those analytically. That is precisely "height layers" rather than a
  full heightfield — the user's own request ("even if just with height
  layers") already matches what the platform can actually do. This is
  not a fallback; it's the correct scope.

## 3. Verified Owlbear SDK facts (do not re-derive, re-check only if the SDK major version changes)

Checked against `https://cdn.jsdelivr.net/npm/@owlbear-rodeo/sdk@3.1.0/lib/**/*.d.ts`.
**Re-verify at build time if the installed SDK version differs** — these
are the load-bearing facts the whole design rests on, and the project
should re-fetch the `.d.ts` files for whatever version it actually pins
rather than trust this document forever.

### 3.1 Item model (`types/items/Item.d.ts`)
```ts
type Layer = "MAP" | "GRID" | "DRAWING" | "PROP" | "MOUNT" | "CHARACTER" |
             "ATTACHMENT" | "NOTE" | "TEXT" | "RULER" | "FOG" | "POINTER" |
             "POST_PROCESS" | "CONTROL" | "POPOVER";
type AttachmentBehavior = "VISIBLE" | "SCALE" | "ROTATION" | "POSITION" |
                          "DELETE" | "LOCKED" | "COPY";
interface Item {
  id, type, name, visible, locked, createdUserId, zIndex,
  position: Vector2, rotation: number, scale: Vector2,
  metadata: Metadata,           // <- the ONLY cross-extension channel
  layer: Layer,
  attachedTo?: string,          // parent item id
  disableAttachmentBehavior?: AttachmentBehavior[],
  ...
}
```
There is **no height/elevation field on Item.** Height lives entirely in
this extension's own metadata (§5). `attachedTo` + `AttachmentBehavior`
is how a Light can ride on a token (attach with `POSITION` behavior so
it follows; the token-tracker extension never has to know this extension
exists, because it only ever moves the token's own `position`, and the
attached light just comes along for free via Owlbear's own attachment
mechanics).

### 3.2 Effect item (`types/items/Effect.d.ts`) — the parallax/shader hook
```ts
type EffectType = "STANDALONE" | "ATTACHMENT" | "VIEWPORT";
interface Uniform { name: string; value: number | Vector2 | Vector3 | Matrix; }
interface Effect extends Item {
  type: "EFFECT"; width; height; effectType: EffectType;
  sksl: string; uniforms: Uniform[]; blendMode: BlendMode;
}
```
`effectType: "VIEWPORT"` covers the whole view — this is what the
parallax shader should be. **Confirmed: no sampler/texture uniform
exists.** Geometry fed to the shader must be a short array of numeric
uniforms (e.g. up to N wall segments × (x1,y1,x2,y2,height)), not an
image. This caps realistic layer-geometry complexity at "a few dozen
wall segments per layer," which is exactly what hand-authored dungeon
rooms look like, and is not a real constraint for this use case.

### 3.3 Light and Wall items (`types/items/Light.d.ts`, `Wall.d.ts`)
**CORRECTION (2026-11-30): these two types exist in the SDK and the host
refuses to create them.** `addItems` rejected a `WALL` item outright:

```
"items[0].type" must be [CURVE] / [IMAGE] / [LABEL] / [LINE] /
[POINTER] / [RULER] / [SHAPE] / [TEXT] / [PATH]      ... value "WALL"
```

So the claim below — "you are not building a lighting engine from
scratch, you are creating/updating `Light` and `Wall` items" — is wrong
in practice, and the paragraph it leads to about §6.7 interop is wrong
with it. `buildWall()` and `buildLight()` are exported by the SDK and
their output cannot be added to a scene.

**What actually supplies vision and lighting is the official Dynamic Fog
extension**, and it reads ordinary drawable items:

| what | item | layer | metadata |
|---|---|---|---|
| wall | `PATH` (polyline, no fill) | `FOG` | none needed |
| door | `LINE` | `FOG` | `rodeo.owlbear.dynamic-fog/doors`: `[{open, start:{index,distance}, end:{index,distance}}]` |
| light | `SHAPE` circle, invisible | `PROP` | `rodeo.owlbear.dynamic-fog/light`: `{attenuationRadius, sourceRadius, falloff, innerAngle, outerAngle, lightType}` |

Those key names and value shapes are mirrored from a working public
importer, not guessed. §6.7's "guaranteed, native-standards baseline"
should be read as "whatever Dynamic Fog reads" rather than "native `Wall`
items" — the practical effect is the same, but the thing to generate is
different. The mock in `tests/panel-smoke/` reproduces the host's type
check, so a return to `WALL` items fails in the test suite rather than in
a scene.

```ts
type LightType = "PRIMARY" | "SECONDARY" | "AUXILIARY";
interface Light extends Item {
  type: "LIGHT"; attenuationRadius; sourceRadius; falloff;
  innerAngle; outerAngle; lightType: LightType;
}
interface Wall extends Item {
  type: "WALL"; points: Vector2[]; doubleSided: boolean; blocking: boolean;
}
```
Dynamic lighting (cones, radius, falloff) and vision-blocking walls are
**native Owlbear item types** — you are not building a lighting engine
from scratch, you are creating/updating `Light` and `Wall` items driven
by this extension's own height-layer config. This directly satisfies
"dynamic lighting elements that light convincingly depending on what
height the light is on" (§6.5) and gives a baseline, standards-based
answer to the fog/wall interop ask (§6.7) — **if** whatever fog/vision
consumer is active on the table actually reads native `Wall`/`Light`
items. That "if" is UNVERIFIED for Smoke & Spectre specifically — see
§7.

### 3.4 Fog, Grid (`types/Fog.d.ts`, `types/Grid.d.ts`)
```ts
interface Fog { filled: boolean; style: { color, strokeWidth? }; }
interface Grid { dpi; style; type: "SQUARE"|"HEX_VERTICAL"|"HEX_HORIZONTAL"
                  |"DIMETRIC"|"ISOMETRIC"; measurement; scale: string; }
```
Owlbear's **native** fog is a single global on/off layer with no
elevation concept — all of the "layers of fog" behaviour the user wants
is either (a) built here from `Wall` items + whatever reads them, or (b)
delegated to a dedicated fog extension (§7). `Grid.dpi` + `Grid.scale`
is the existing, already-proven way to convert "N grid cells" to scene
units — **reuse the sibling extension's own `mmPerUnit()` /
`OBR.scene.grid.getDpi()+getScale()` pattern verbatim**, don't
re-derive it. Note `GridType` already includes `"ISOMETRIC"` and
`"DIMETRIC"` — irrelevant to this project's SQUARE-grid table, but worth
knowing Owlbear's grid model already anticipates non-square cases if
that's ever relevant later.

## 4. Compatibility contract with `owlbear-sync-v2` (non-negotiable)

The user asked explicitly to keep the token-tracking extension working.
These are hard rules, not preferences — violating any of them risks
silently corrupting the other extension's behaviour in a way that is
hard to debug because the two extensions never talk to each other
directly, only through scene state.

1. **Never write `item.position`, ever, for any item, from this
   extension.** Not even for "height-corrected" display — see §6.6 for
   how to fake a height offset visually (attached child item or shader
   offset) without moving the authoritative item. The tracker extension
   owns position for every token it maps, writing it from a background
   poll loop; a second writer racing it will look like jitter or drift
   that is extremely hard to diagnose later, because neither extension's
   logs will show the other's writes.
2. **Own a distinct metadata namespace and never write into
   `com.physicaltokentracker/*`.** Suggested namespace for this
   extension: `com.candlewickstudio.heightlayers` (confirm/change at
   build time, just keep it a single stable prefix used everywhere — see
   §5 for the exact keys). Reading the tracker's own keys (e.g. its
   `com.physicaltokentracker/mapping` or `projectorRect`) is fine and
   encouraged where useful (§6.4) — **read-only, and must degrade
   gracefully (not crash, not block) if that extension isn't installed
   or hasn't written those keys yet.**
3. **This extension's own background work must not compete for CPU on
   the one client that matters most: the projector machine.** The
   tracker extension spent significant effort this session getting the
   projector-view rect refresh to keep up with a live pan — adding a
   second extension doing expensive per-frame shader-uniform recompute
   on that same client defeats that work. Recompute parallax/lighting
   uniforms only on actual state changes (projector rect changed, layer
   config changed, a token's height-layer assignment changed) — never
   on a timer, and never inside the tracker's own poll cadence. See
   §6.4 for the exact event to hook.
4. **Height units are the MAP's grid cells, not the physical token
   base.** The tracker project's "40mm token base = 1 grid cell" is a
   coincidence of that specific physical setup, not a transferable
   constant — don't import it. Get grid cell size from
   `OBR.scene.grid` only.
5. Both extensions get their own manifest/panel and coexist fine in
   Owlbear's side panel (confirmed general SDK behaviour, nothing
   special required) — just keep this extension's panel visually light
   when idle (collapsed detail sections, same pattern the tracker
   extension's UI redesign used this session) so running both doesn't
   turn the GM's screen into two walls of text.
6. **Reuse the tracker extension's sync-view detection code rather than
   re-deriving it.** That code went through two real, non-obvious bugs
   this session: (a) `OBR.party` is *other* players and excludes the
   local client, so a GM broadcasting their own sync view needs
   `OBR.player.getSyncView()` checked too; (b) a one-shot "Sync View"
   click fires two change events milliseconds apart, so a handler that
   re-queries state asynchronously races itself and misses the
   transition — the fix is reading the transition from the event
   payload synchronously, never re-querying. If this extension needs to
   know when the projected view has settled (it does, for parallax
   recompute, §6.4), copy that logic (or better: ask whoever maintains
   `owlbear-sync-v2` to factor it into a tiny shared snippet) rather than
   rediscovering both bugs independently.

## 5. Scene/item metadata schema (the actual save format — get this stable early)

All under scene metadata key `com.candlewickstudio.heightlayers/config`
(adjust the namespace string if you pick a different one, but pick once
and don't churn it — it's a save format):

```jsonc
{
  "version": 1,
  "projector": {
    // How the projector is fed. "synced" (the default) means a second
    // Owlbear client on the projector follows this one through Sync
    // View: the rectangle is this client's live viewport while sync is
    // on, and the tracker's captured rect while it is off. "viewport"
    // means the projector shows this screen directly with no second
    // client. "manual" is a rectangle pinned once. See §6.4.
    "source": "viewport",
    // Only consulted when source is "tracker".
    // Prefer reading the tracker extension's own calibration if present
    // (its scene metadata key is "com.physicaltokentracker/projectorRect",
    // a {x,y,w,h} scene-space rect it keeps current while Sync View is
    // on — see that project's extension/main.js, captureProjectorRect()).
    // This field just says which source of truth to use:
    "useTrackerExtensionRect": true,
    // Fallback / override rect if the tracker extension is absent or the
    // GM wants an independent calibration:
    "manualRect": null,          // {x, y, w, h} in scene units, or null
    // The NADIR -- the point the parallax radiates from -- is not stored:
    // it is derived as the CENTRE of whichever rect above is in use, so
    // it tracks the projector view with no calibration of its own.
    // NOT derivable from the tracker extension (it only ever needed the
    // ground plane, never camera height) -- must be entered once by the
    // GM, e.g. "projector is 50cm above the tabletop":
    "heightCm": 50,
    // The physical size of one grid cell ON THE TABLE, in mm. This is the
    // only way to put heightCm and a layer's height into the same unit,
    // and §4.4 notwithstanding it CANNOT come from OBR.scene.grid: that
    // API knows the in-fiction scale (a cell is 5ft of dungeon) and says
    // nothing about how many millimetres of real table a cell covers at
    // the current zoom. §4.4's real instruction still holds -- do not
    // import the tracker project's "40mm base = 1 cell" as a constant --
    // so this is asked for as a measurement of THIS table instead.
    "cellMm": 40
  },
  // Exactly 5 slots. A layer with heightCells === null is "unused".
  "layers": [
    {
      "enabled": true,           // the per-layer visibility toggle (req. 2)
      "heightCells": 3.0,        // multiples of 0.5, in MAP grid cells (req. 1)
      "hidesBelow": true,        // req. 3: when enabled, hides items whose
                                  // own heightCells is LESS than this layer's
                                  // -- see the exact predicate in §6.3
      "blocksVisionBelow": true, // req. 7: this layer's geometry blocks
                                  // fog/vision for the layer immediately
                                  // below it when enabled (see §6.7 for
                                  // what this can and can't guarantee)
      "wallItemIds": ["..."],    // native Wall items authored for this
                                  // layer's footprint (§3.3), kept in sync
                                  // with "enabled"
      "label": "Roof",
      "tint": "#8899aa", "opacity": 0.0   // optional visual treatment
    }
    // ... up to 5 entries total
  ]
}
```

Per-item metadata key (on any token or prop the GM wants to place on a
floor other than ground level — req. 6):
```jsonc
// item.metadata["com.candlewickstudio.heightlayers/heightCells"] = 3.0
// item.metadata["com.candlewickstudio.heightlayers/layerMember"] = 1
```
The second key is the layer SLOT an item belongs to, which is not the
same question as its height — see §7's Phase 2 notes.
A number, same units as `layers[].heightCells`, **absent or 0 = ground**.
Do not key this by "layer index" (0-4) — key it by the actual height
value. Layer *slots* in the config are just the UI's way of letting the
GM define up to 5 named height thresholds (e.g. "ground=0, table=0.5,
balcony=2, roof=3"); an item's own height is compared numerically
against those thresholds (§6.3), so a token can legitimately sit at a
height that matches no configured layer (e.g. standing on an unlabeled
ledge at 1.5) and the hide/show logic still works correctly without
needing a 6th slot.

## 6. Feature-by-feature build notes

### 6.1 Up to 5 height layers, 0.5-cell increments
Pure data + UI, §5 covers the schema. Validate input to the nearest 0.5
in the UI layer; don't rely on users typing exact multiples.

### 6.2 Per-layer visibility toggle, in an easily accessible tab
A tab/segmented-control row at the top of the panel, one toggle per
configured layer slot, always visible without scrolling — this was
explicitly called out as a UX requirement (contrast with how the sibling
extension's panel grew to 7 sections and had to be fixed with collapsible
`<details>` after the fact; design this one with a persistent, compact
layer-toggle strip from day one rather than retrofitting it later).

### 6.3 Per-layer "what's visible over/under it" (the roof example)
This is the one place a precise algorithm matters more than a vibe.
**Exact predicate**, evaluated per item on every visibility recompute:

```
item is hidden  ⟺  ∃ layer L : L.enabled ∧ L.hidesBelow
                                ∧ L.heightCells > item.heightCells
```

i.e. an item is hidden if *any* currently-enabled, hides-below layer has
a greater height than the item itself. A token standing ON the roof
(`item.heightCells == roof.heightCells`) is NOT hidden, because the
comparison is strict `>`. A token under the roof (`item.heightCells <
roof.heightCells`) IS hidden while the roof layer is enabled. Toggling
the roof layer off removes it from the `∃` and everything reappears.
This also composes correctly with multiple enabled layers (e.g. a roof
AND a tree canopy both enabled: an item is hidden if either one's height
exceeds its own) without needing special-case logic — implement it as a
simple loop over `layers`, not as a lookup table.

Apply this as `item.visible = !hidden` for the relevant items on config
change — but respect the Owlbear rule from §4.1: this is the ONE item
field other than metadata that is safe for this extension to write
(`visible` is a presentation flag, not spatial truth, and the tracker
extension never touches it), so writing `item.visible` here does not
violate the position rule.

### 6.4 Parallax from the projector
**Geometry** (reuse directly — this was already derived and validated
in the sibling project's own marker-occlusion research this session):
for a point at horizontal distance `r` from the table point directly
below the projector (the "nadir"), a feature of height `h` appears
displaced radially **outward** from the nadir, in the projected image,
by
```
displacement ≈ h · r / (H − h)        (exact, pinhole/similar-triangles)
            ≈ h · r / H                (good approximation since
                                         table-scale h << projector H)
```
where `H` = `projector.heightCm` (§5). This is a per-pixel radial
displacement in the `VIEWPORT` effect's SKSL (§3.2), fed the nadir point
and `H` as uniforms, plus one (x,y,height) tuple per wall/layer-edge
segment (or per enabled layer's aggregate silhouette, whichever renders
acceptably — resolve this empirically in Phase 0, §9).

**How the projector is actually fed (confirmed 2026-11-30).** The
projector is a **second Owlbear client, joined to the room as a player**,
reached by casting from the GM's laptop, and its viewport is driven from
the laptop through Owlbear's **Sync View**. It has no usable UI of its
own — nothing can be clicked there — so every extension panel is operated
on the laptop and only the rendered scene reaches the table.

That is the arrangement §4.6 and the sibling project's `projectorRect`
were written for, and it stands. Four consequences:

- **While Sync View is ON, the projected rectangle is this client's
  viewport**, read live, with no calibration. While it is OFF, the
  projector is parked on whatever it was last shown and the rectangle is
  the one the tracker captured at that transition. The extension carries
  `projector.source = "synced"` and resolves those two halves itself.
- **The stored rect is stale while sync is live, by design.** The tracker
  extension keeps `projectorRect` current in memory the whole time sync
  is on but writes it to scene metadata **only at the sync-off
  transition** — "persisting at poll rate would be a scene write several
  times a second", its own comment. So anything reading that metadata key
  while sync is live is reading wherever the projector was the last time
  sync ended. **Read the viewport instead whenever sync is active.** This
  is the single easiest thing to get wrong here and it fails silently:
  the parallax simply centres on the wrong part of the map.
- **The parallax Effect item is a scene item, so it renders on the
  projector client itself.** Nothing needs to run there, which is just as
  well because nothing can be operated there. And while sync is live the
  projector's viewport equals the laptop's, so a `VIEWPORT` effect
  evaluated on the projector centres on its own screen.
- **Phase 4 problem, flagged early: `OBR.viewport` has no change event.**
  Checked against the SDK — `ViewportApi` is pull-only (`getPosition`,
  `getScale`, `inverseTransformPoint`, …) with no `onChange`. The shader
  needs the scene↔screen relationship and one side of it moves on every
  pan with no event to hang the update on. Three options, in the order
  worth trying: (a) find that a `VIEWPORT` effect's SKSL already receives
  viewport-relative coordinates, in which case the nadir is a literal
  constant in the shader and nothing needs updating at all; (b) debounce
  to "the view has settled", accepting stale parallax mid-pan, which is
  unobjectionable because the image is moving anyway; (c) poll, which
  competes with the tracker's own polling and is the last resort.
  **Spike (a) first — it either removes the problem or rules it out in
  one experiment.**

**Two corrections from Phase 0, both load-bearing:**

- **`H` and the nadir are a VIEWER'S EYE, not the projector's.** This
  document inherited them from the sibling project's marker-occlusion
  research, where the pinhole genuinely is the projector because that
  work asked what the projector's *light* could physically reach. Here
  nothing occludes anything — the table is flat and the structure is
  painted on — so the pinhole that must match is the eye the illusion is
  rendered for. Same formula, very different numbers: a 3-cell feature
  45cm from the nadir shifts 26mm under a 220cm projector and 82mm under
  a 78cm seated eye. Which eye to use is now an open decision, §8.
- **Do not use the `h·r/H` approximation.** In the shader the needed
  direction is the inverse map, whose exact form `t = (H−h)/H` costs
  exactly the same as the approximation's `H/(H+h)` — so the
  approximation buys nothing and, at projector resolution, misplaces a
  3-cell feature by 2.7px (projector eye) to 20px (seated eye). Use the
  exact form in both directions. `lib/parallax.mjs` implements it, is
  unit-tested, and is the single source the SKSL should be transliterated
  from.

**"Convincingly as the map pans around":** for this physical setup,
panning does **not** mean a free 3D camera (ruled out in §2) — it means
the GM scrolls which part of the authored map is currently under the
*fixed* physical projector. The nadir point and `H` are constants of the
room, not of the view. What changes on a pan is which map content sits
under that fixed nadir — i.e., this recomputes from the **projector
rect** (§3.4, read from the tracker extension or the manual fallback),
not from `OBR.viewport.*`. Recompute only when that rect changes — which
is exactly the event the tracker extension's `watchSyncView()` fires on
(§4.6) — never per animation frame, never per token poll.

### 6.5 Height-aware dynamic lighting
Use native `Light` items (§3.3), `attachedTo` a token/prop with
`POSITION` in its attachment behaviours so it rides along for free.
Vary `attenuationRadius`/`falloff` as a function of the light's own
`heightCells` metadata (§5) — a light mounted higher should plausibly
throw a wider, softer pool; a light sitting on a lower floor shouldn't
illuminate the floor above it at all. Exact curve is a visual-tuning
task, not a derivation — get something native-and-working first (Phase
5), then tune by eye against a real projected table.

Before building a lighting system from scratch: **check whether an
existing Owlbear extension already does height/elevation-aware dynamic
lighting well enough to drive instead** (the user explicitly said to
reuse existing extensions where reasonable). This needs a fresh look at
the extension store at build time — don't assume today's landscape.

### 6.6 Setting a token/prop's height level
A context-menu entry (Owlbear supports per-item context menu
contributions from extensions) or a simple picker in this extension's
panel: "set height" → writes
`item.metadata["com.candlewickstudio.heightlayers/heightCells"]`. This
is metadata-only, never touches `position`, so it's always safe
regardless of whether the tracker extension also maps that item.

For the **visual** effect of standing on an upper floor (the token's
on-screen position should itself shift outward by the same parallax
displacement as the floor it's standing on, so it doesn't look like it's
floating over the wrong spot) — do this as a **visual-only offset**: an
attached child image/billboard (`attachedTo` the real token, with
`POSITION` *disabled* in its own attachment behaviour so it does NOT
simply copy the parent's position 1:1, and instead this extension
explicitly sets the child's own `position` to
`parent.position + displacement`) rather than ever moving the parent
token's own `position`. The parent stays the ground-truth physical
location the tracker extension owns and writes; the child is a pure
display decoration this extension owns and writes. This is the concrete
mechanism that satisfies §4.1 while still achieving the visual ask.

### 6.7 Fog of war interop, per layer blocking the layer below
Be honest about what's guaranteed vs. aspirational here, and say so to
the user rather than quietly scoping it down:

- **Guaranteed, native-standards baseline:** maintain a set of native
  `Wall` items (§3.3) per enabled layer representing that layer's
  footprint, with `blocking: true`. This participates correctly in
  *any* vision/fog system that consumes Owlbear's native walls — if one
  exists/ships natively or via some other extension, this "just works"
  with zero bespoke integration.
- **Smoke & Spectre specifically — unverified, likely needs its own
  system:** Smoke & Spectre (listed on the Owlbear extension store,
  author "Battle-System") already has its **own** "elevation mapping
  across 6 layers" feature and its own obstruction-geometry tools
  (lines/polygons/paintbrush) that, based on the public product
  description, sound like a private data model rather than a consumer
  of the SDK's generic `Wall` item. It is closed-source with no public
  API or documented metadata contract (checked its store page and
  general web presence this session — no repo, no dev docs). **Do not
  assume this extension's native Walls feed Smoke's vision calc.**
  Two honest paths, not mutually exclusive:
  1. **Manual parallel numbering (reliable, zero risk):** the GM keeps
     Smoke's own elevation-layer assignment numbered the same as this
     extension's layer slots, and toggles both when changing floors.
     Document this plainly in the UI ("this does not automatically
     control Smoke & Spectre's elevation layers — set the matching
     layer there too") rather than implying automatic cooperation that
     isn't real.
  **UPDATE 2026-11-30 — Smoke & Spectre's format is now known, and
  targeted.** Not reverse-engineered from their code (there is none to
  read) but read off items the extension itself created, through this
  extension's own Inspect pane. A vision line is:

  ```jsonc
  { "type": "CURVE", "layer": "POINTER", "visible": false, "locked": true,
    "metadata": {
      "com.battle-system.smoke/isVisionLine": true,
      "com.battle-system.smoke/blocking": true,
      "com.battle-system.smoke/doubleSided": true,
      "com.battle-system.smoke/isDoor": true   // doors only
    } }
  ```

  `blocking` is what decides passage, so an open door imports with it
  false. Note it is a `CURVE`, not the `PATH` Dynamic Fog uses, and it
  sits on `POINTER` rather than `FOG`. `config.fogSystem` selects
  `"smoke" | "fog" | "both"`, defaulting to Smoke.

  This is READ-only interop in the sense §6.7.2 meant — nothing here
  reads or writes Smoke's own items. It creates new items in the shape
  Smoke recognises, which is the same thing any map importer does, and
  carries this extension's own stamp so a re-import replaces only what it
  made. If Smoke changes its format, imported walls stop being seen by
  it; they do not corrupt anything.

  **Per-floor vision (2026-12-01).** An import creates every floor's
  walls at once, and they all blocked at once — so on the ground floor
  you were blocked by the storey above as well as your own. They cannot
  be switched with `visible`, because Smoke creates its own vision lines
  invisible, so visibility is plainly not what it reads. The flag that
  decides is its own `blocking`, set on items this extension created, and
  `extension/smoke.mjs` now drives it from the layer strip: the tallest
  enabled layer is the floor being shown, and only its walls block. The
  wall's *intent* (a wall blocks; a door imported open does not) is kept
  separately in this extension's own stamp, so toggling is reversible and
  an open door never becomes a wall.

  **Owlbear shows hidden items to the GM at reduced opacity.** This is
  the thing that made three rounds of fog debugging confusing, and it is
  worth stating plainly because it defeats every obvious approach: an
  item with `visible: false` is gone for players and GHOSTED for the GM.
  So a floor's walls could be stripped of Smoke's metadata, moved off its
  layer, and still sit on the GM's screen -- faintly, and in a different
  colour from Smoke's own, since Smoke draws what it knows and the rest
  render as plain curves. The same applies to floor artwork: a hidden
  floor is still faintly visible to the GM, which reads as the top floor
  being semi-transparent.

  Where it matters, the answer is for the item not to exist: each floor's
  wall geometry is kept in the save format (`layers[].geometry`) and the
  items are created only for the floor being shown. Floor artwork is not
  handled this way -- recreating an uploaded image is far more expensive
  than recreating a dozen line segments -- so hidden floors still ghost
  for the GM. On a player's screen, and therefore on the projector, they
  are simply absent.

  **Fog regions are shared, and the direction is the thing (2026-12-03).**
  Smoke writes no fog geometry under its own namespace — a scan of a
  scene with its fog fully set up shows only vision lines, vision flags
  on tokens, a `USER-<id>` per player and a `sceneId` — but that does
  NOT mean it keeps no fog. Its fog is ordinary `FOG`-layer items, the
  same ones Owlbear's own fog panel edits, carrying no metadata at all.
  An intermediate version concluded the opposite from the absence and
  withdrew the feature from Smoke; that was wrong.

  A fog region **ADDS** fog. Established by generating the inverse — the
  map with the building as an even-odd hole — and watching everything
  except the building go dark. The original direction was right.

  **What a fog region cannot be is revealed by vision.** It is static
  fog, the kind the fog tool draws. The only fog a token clears is the
  fog the fog extension fills the map with, and that covers everything
  and cannot be shaped. So "rooms under fog of war, outdoors permanently
  clear" is not expressible with the items available, and the feature is
  labelled as the deliberate blackout it actually is. Three attempts
  went into this: fog the building (works, not revealable), withdraw it
  under Smoke (wrong — its fog is ordinary FOG-layer items), reveal the
  outdoors (inverted). The scene's own `filled` is never touched.

  **Token vision (2026-12-03).** Smoke flags a token's vision on the
  token itself:

  ```jsonc
  "com.battle-system.smoke/hasVision": true,
  "com.battle-system.smoke/visionRange": "30",      // strings, not numbers
  "com.battle-system.smoke/visionSourceRange": "0",
  "com.battle-system.smoke/visionFallOff": "0",
  "com.battle-system.smoke/visionInAngle": "360",
  "com.battle-system.smoke/visionOutAngle": "360",
  "com.battle-system.smoke/visionDark": "0"
  ```

  Hiding a token does not stop it: Smoke gives vision to anything flagged
  for it, seen or not, so a mini left on a floor that is not being shown
  keeps revealing that floor. `hasVision` is switched off for tokens
  whose height is not the shown floor's, and back on when it is. Only
  that key is touched — the ranges and angles are the GM's — and only on
  tokens this extension switched off, marked with its own key, so a token
  the GM gave no vision to never acquires it.

  **Windows (2026-12-01).** Smoke's window is the same CURVE with one
  more flag:

  ```jsonc
  "com.battle-system.smoke/isVisionLine": true,
  "com.battle-system.smoke/blocking":     true,
  "com.battle-system.smoke/doubleSided":  true,
  "com.battle-system.smoke/isWindow":     true
  ```

  It BLOCKS — a window, not a hole in the wall; Smoke decides for itself
  what sight does with one.

  Universal VTT carries no window type and four real Dungeon Alchemist
  exports have no portal field that distinguishes one. What does is
  `closed`, settled by marking every portal on the rendered image and
  looking: a closed portal renders as a door leaf set into the wall, an
  open one as a window sill with light on the ground below — six and six
  across a three-storey cabin. A door left OPEN in Dungeon Alchemist
  would be indistinguishable from a window, so it is a setting
  (`config.windowsFromOpenPortals`), not a certainty.

  **Vision lines must not be attached to the map.** Everything else an
  import creates is `attachedTo` the map image so it travels with it;
  Smoke's own vision lines carry no `attachedTo`, and ours being children
  of the map was the one structural difference left between them — the
  likeliest reason its window tool would not bite on them.

  **Writing its elevation regions BROKE its line of sight (2026-12-01),
  and is no longer offered.** §6.7.2's advice not to write another
  extension's keys was right, and the undo it was built with is what made
  that recoverable. What replaced it touches nothing of Smoke's: a floor
  that is not being shown has Smoke's keys removed from ITS OWN walls, so
  Smoke simply has nothing there -- no door marker, no vision line, no
  sight blocking. Switching Smoke's `blocking` flag was never enough,
  because it draws a marker for every door it knows about whatever that
  flag says. Only the undo remains, for scenes where regions were already
  written.

  The format is recorded below anyway, since it cost real effort to find.

  **Its elevation system, also read rather than guessed.** It is NOT on
  the vision lines — those carry only the four flags above, on all 48 of
  them. It is a single key in SCENE metadata:

  ```jsonc
  "com.battle-system.smoke/elevationMapping": [
    { "Points": [ {"x":…,"y":…}, … , {"x":…,"y":…} ], "Depth": 1 },
    …
  ]
  ```

  Capitalised field names, a closed polygon (first point repeated last),
  `Depth` 1–5 matching its five toolbar buttons, and regions at different
  depths may overlap — a real scene had two doing exactly that.

  The consequence worth stating: **a floor's walls cannot be tagged with
  a floor.** Elevation is purely spatial, so the only mapping available
  is one region per layer. `extension/smoke.mjs` writes one covering the
  map per configured layer, at `Depth = slot + 1`, which finally makes
  §6.7.1's "parallel numbering" mechanical instead of a note.

  **This is the one place this extension writes a key it does not own,
  against §6.7.2's advice.** It is built so that advice costs nothing if
  it turns out to matter: regions already in the scene are kept, the
  previous value is copied into this extension's own namespace first,
  running it twice adds nothing, and Undo restores the original exactly.
  Whether Smoke reads five identical full-map regions as "the map exists
  at five depths" or as "the last one wins" is not observable from
  outside — which is why it is an explicit button with an undo, not part
  of the import.

  2. **Best-effort metadata read, as a boxed spike (Phase 3b, optional,
     time-boxed, not a blocker):** `item.metadata` is visible to every
     extension in the scene (it's the one cross-extension channel that
     needs no permission beyond being installed). Open a scene with
     Smoke & Spectre active, inspect what metadata keys it actually
     writes onto its own items at runtime, and see if anything legible
     (an elevation index, an obstruction polygon) is exposed. If yes,
     a read-only (never write) best-effort bridge is reasonable. If
     Smoke's data is opaque/minified/clearly private, stop — fall back
     to 6.7.1 and move on. **Never reverse-engineer their format well
     enough to write into their items** — that's a correctness and
     goodwill risk for no real benefit, since reading is enough to
     bridge, and writing into another extension's private items on a
     commercial-ish product crosses from interop into unsupported
     coupling that will break on their next update with no way for you
     to know.

### 6.8 Importing Dungeon Alchemist maps (researched 2026-11-29; built)

The GM authors maps in Dungeon Alchemist, so the question of whether a DA
export can create height layers automatically was worth settling before
anyone hand-authored a single wall. **It can, with one honest caveat.**

**What was checked, so nobody re-derives it:**

- DA exports **Universal VTT** (`.dd2vtt`; also seen as `.uvtt` /
  `.df2vtt`): JSON with the map image inline as base64, wall polylines
  (`line_of_sight`), furniture sight-blockers (`objects_line_of_sight`),
  doors and windows (`portals`), and `lights` with position, range,
  intensity and colour. Walls, doors and lights are exported
  automatically; DA has a setting for whether lights go to the image, the
  VTT file, or both.
- **The format has no elevation, height, floor or level field of any
  kind.** Verified against the published schema and a real sample export.
  It describes a single flat image. This is not something to work around
  by parsing harder.
- **But a multi-storey map exports as one file pair per floor**, named
  `MapName_00`, `MapName_01`, … (older builds wrote `MapName-_00`), each
  with its own walls, doors and lights. So the floor ORDER survives the
  export even though the HEIGHT does not.
- **DA has no 3D export and its developers have said they do not plan
  one.** (It *imports* FBX/glTF/STL for custom assets — the opposite
  direction.) So per-floor UVTT is the richest data available; there is
  no mesh to pull real heights from.
- Coordinates are in **grid cells with decimals, in the source map's grid
  space**, and `resolution.map_origin` must be **subtracted** — confirmed
  against `uvtt2fgu`, the reference implementation. Getting this wrong
  puts every wall a few cells off with nothing on screen to say why.
  Y increases downward, matching Owlbear, so there is no flip.
- An Owlbear extension for importing `.dd2vtt` **already exists**
  (`FlamexShadows/dd2vtt-importer`): it creates the map image, fog walls,
  doors and lights, but has no concept of elevation or multiple floors.

**So: heights are DERIVED, not read.** Floor *k* becomes a layer at
`k × storeyHeight` cells, with the storey height a single setting. That is
the same approach the Foundry community's multi-level DA importer takes,
and it is the honest description of what is happening.

**Why this matters more than it first looks:** a DA import delivers most
of §6.7's native `Wall` items and §6.5's light data for free, for every
floor at once. The tedious part of Phases 3 and 5 was always going to be
authoring that geometry by hand.

**Corrected against a real export (2026-11-30).** A trimmed copy of a
real three-storey Dungeon Alchemist export now lives in
`extension/fixtures/`, and it contradicted several assumptions above:

- `format` is **0.2**, not 0.3.
- There is **no `objects_line_of_sight` key at all** — that is a
  Dungeondraft feature.
- `map_origin` is `{0,0}` and `pixels_per_grid` is **150**, the same as
  Owlbear's default grid DPI. The origin subtraction is still right, it
  is just a no-op for DA.
- Every `line_of_sight` entry is a **two-point segment**, and a whole
  storey has **15–17** of them. The fear above — "hundreds of wall
  segments", needing a simplified silhouette for the shader — **was
  wrong**. A real floor fits inside the shader budget several times over,
  and the simplification Phase 4 was supposed to solve first is not
  needed for DA maps. The warning stays for maps from elsewhere.
- **Portals never coincide with a wall segment.** DA leaves a gap in the
  walls where a door goes. An import that ignores portals therefore
  leaves every doorway permanently open — a correctness bug, now fixed:
  each portal becomes a `Wall` whose `blocking` follows its `closed`.
- The top storey has **no walls, doors or lights at all**. A roof is
  artwork only and must not read as a failed export.
- Each floor's artwork is **inside its own file** as base64 JPEG (~1.2MB).
  Extracting it removes the separate image export entirely. It can be put
  in the image library (`buildImageUpload` + `OBR.assets.uploadImages`)
  but **not placed**: `ImageUpload` has no position and `uploadImages`
  returns nothing, so the drag onto the scene stays manual.

**Deliberately not imported: the map image.** The existing extension above
already does that well, and duplicating a base64 upload path buys
nothing. Instead the GM selects the map they have already placed and the
walls are aligned to its top-left corner, with a scale check that catches
a map dropped in at the wrong zoom.

## 7. Phased build plan (derisk the unknowns before investing in the whole)

The user's own stated working style on the sibling project this session
was "tackle tasks in order of importance, test and verify between every
one." Apply the same discipline here — this is a bigger unknown than any
single task in that project.

**Phase 0 — throwaway shader spike, no Owlbear involved. BUILT; needs a
run on the real hardware.** `phase0/index.html` — open it from disk on the
projector laptop, no server. `phase0/README.md` lists exactly what to look
at for each of the two questions below. What it already settled without
the hardware is in that README; what it cannot settle without it is both
of the questions this phase exists for.
 A bare
HTML+canvas page with a hand-authored fake "room" (a handful of wall
segments with heights) and the `displacement ≈ h·r/H` formula from §6.4,
rendered as a WebGL/Canvas2D shader-equivalent. Run it on the actual
projector/laptop hardware that will run this in production. Answers two
things before any extension code is written: (a) does the parallax
actually look convincing at real table scale, or does the small-`h`
approximation look wrong at the heights/distances this table actually
has; (b) is a per-pixel raymarch/offset over N wall segments fast enough
on that hardware at whatever resolution the projector drives. If either
answer is bad, the whole approach needs rethinking **before** Phase 1-5
are built on top of it — this is the one phase that can invalidate the
plan, so do it first and cheaply.

**Phase 1 — data model + UI, no visuals. BUILT.** `extension/config.mjs`
is the save format (normalised on every read, unknown keys preserved);
`extension/main.js` is the panel; `extension/height-menu.js` is the
right-click embed. Verified by `node --test extension/` and
`tests/run-panel-smoke.sh`. Original brief, for reference:
 Scene metadata schema (§5),
the layer-tab UI (§6.2), height-cell input, token/prop height picker
(§6.6, metadata write only). Verify: config survives a reload, two
browser tabs see each other's edits (scene metadata is shared), and
nothing written collides with `com.physicaltokentracker/*` keys (open
both extensions in the same scene and confirm the tracker extension's
own tests/behaviour from `owlbear-sync-v2` are unaffected).

**Phase 2 — visibility rule engine. BUILT.** `extension/visibility.mjs`,
pure and tested against synthetic items (`extension/visibility.test.mjs`),
then wired in `main.js` and exercised end to end by the smoke test. Three
things the implementation had to settle that §6.3 does not state:

- **`visible` is not ours to set freely.** A GM may hide an item by hand
  for reasons unrelated to height, so every item this engine hides is
  marked with `…/hiddenByLayer` and it only ever reveals items carrying
  that mark. An item hidden by anyone else is never marked and therefore
  never resurrected by a layer toggle.
- **MAP and GRID never participate.** The base map sits at ground level,
  so a literal reading of the predicate would hide the entire map behind
  any enabled roof. Participating layers are CHARACTER, MOUNT, PROP,
  ATTACHMENT, NOTE, TEXT and DRAWING.
- **A token standing on a layer that is then switched off stays
  visible** — the predicate's own answer, and the right one: the mini is
  still there at the right map position, you have simply stopped drawing
  the roof under it.
- **Layer MEMBERSHIP is a second, separate idea** (`…/layerMember`, a
  slot index): an item bound to a layer is hidden when that layer is
  switched off. Height says where something sits; membership says which
  floor it is part of. A floor's artwork is part of its floor; a mini
  standing on that floor is not. Together with the height predicate this
  makes a multi-storey map's artwork swap by itself — the lower floor's
  image is hidden because something taller is shown, the upper floor's
  because its own layer is off — with no "which is the topmost enabled
  layer" special case anywhere. Map-layer items participate only when
  bound, so an ordinary backdrop keeps its immunity. (The Phase 0 spike hides it, because a disc floating
  over rendered 3D geometry looks broken; that is a rendering question,
  not a visibility one.)

Original brief:

Implement §6.3's exact predicate,
driven by layer-config and per-item height metadata changes. This is
pure logic and unit-testable without any Owlbear rendering — test it
with synthetic items before wiring it to real `OBR.scene.items.onChange`.

**Phase 3a — Dungeon Alchemist import. BUILT.** `extension/uvtt.mjs`
parses Universal VTT exports, derives a layer per floor from the filename,
and generates native `Wall` items for each (§6.8). This covers most of
Phase 3's wall authoring for anyone whose maps come from DA.

**Phase 3 — native Wall generation + Smoke numbering guidance (§6.7.1),
with 3b (Smoke metadata spike) boxed and optional.** Wall generation and
the §6.7.1 guidance are DONE: the panel shows each layer's slot number so
it can be mirrored, and states plainly that it does not control Smoke &
Spectre's own elevation layers. Hand-authoring walls for a map that did
not come from Dungeon Alchemist is still unbuilt — the DA import covers
that path for now. 3b remains optional and needs a scene with Smoke
actually installed.

**Phase 4 — parallax. BUILT (2026-12-01), and not as an Effect item.**

The gate below was lifted deliberately: the GM casts from the laptop, so
testing the extension on the laptop IS the hardware test, and a separate
spike validation adds nothing.

It is not a shader, because it cannot be. `addItems` accepts only
`CURVE, IMAGE, LABEL, LINE, POINTER, RULER, SHAPE, TEXT, PATH` — the same
list that refused `WALL` and `LIGHT` — so `EFFECT` cannot be created by
an extension at all, and §3.2's whole premise is void.

It does not need to be. A floor is FLAT, so every point of it shares one
height, and the exact pinhole map `p = N + (q−N)·H/(H−h)` collapses to a
uniform scale about the nadir. An image item's own `position` and `scale`
express that exactly — `extension/parallax.mjs`, with a test asserting it
agrees with `lib/parallax.mjs` point for point.

What is lost with the shader is the SIDE of things: only floors are
drawn, and a floor has no thickness. Storeys slide against each other;
walls do not show their faces.

Two rules in §4 are deliberately broken, both only for items this
extension placed and both off by default: §4.1 (writes `item.position`,
on floor artwork alone — nothing the tracker owns carries the layer
membership that makes an item eligible) and §4.3 (polls the viewport,
because `ViewportApi` has no change event). Switching it off restores
every floor exactly.

Original brief:

**Phase 4 — the parallax Effect item**, using whatever Phase 0 validated,
wired to the projector rect per §6.4, recomputed only on the events
listed there.

**Phase 5 — height-aware lighting (§6.5)**, after checking the current
extension store for a better existing option first.

Do not attempt Phases 4-5 before Phase 0 has actually validated the
shader approach on real hardware — that is the one step most likely to
force a design change, and it is also the cheapest one to run first.

## 8. Open decisions for the project owner (not yet made — ask before building, don't guess)

- **Which viewpoint the illusion is rendered for — ANSWERED: the
  projector, at the centre of its own projected rectangle, ~50cm above
  the tabletop, with the height adjustable in the panel.** The parallax
  is only correct from one point, and this is the "equally slightly wrong
  for everyone" choice rather than one that is right for a single chair.
  Two consequences are now built in: the nadir needs no calibration of
  its own (it is the centre of the tracker's `projectorRect`), and there
  is no parallax at the centre of the projected image and most at its
  edges. A third consequence is new work — see `projector.cellMm` in §5.
- **Projector height measurement.** §5's `heightCm` has no automatic
  source (unlike the tracker extension's play-area size, which comes
  from camera calibration). Confirm how the GM will actually measure
  and enter it — a tape measure to the tabletop is probably sufficient,
  but confirm before assuming.
- **Hosting — ANSWERED: fully static.** Phase 1 needs no backend; scene
  metadata covers everything in §5, exactly as predicted below. The
  extension is plain static files and `README.md` says how to serve them.
  Original note:
- **Hosting.** The sibling extension is served from the tracker's own
  Flask app (`/extension/<path:filename>`) so it shares an origin with
  its own API. This extension has no equivalent backend — decide
  whether it's a fully static extension (simplest, no server needed:
  Owlbear extensions can be plain static files) or whether it needs
  config persistence beyond scene metadata (it shouldn't — scene
  metadata is sufficient for everything in §5).
- **Whether the Phase 3b Smoke spike is worth the time** given it's
  explicitly best-effort against an undocumented, closed system — get
  Phase 0-2 working and useful standalone first, then decide.
- **Which existing lighting extension (if any) to evaluate for §6.5**
  before building bespoke height-scaled lighting — check the current
  extension store at build time, the landscape moves faster than this
  document can track.

## 9. What "done" looks like

A GM can: define up to 5 height layers with 0.5-cell heights in a
persistent, reload-proof config; toggle each layer's visibility from an
always-visible tab without hunting through menus; assign any token or
prop to a height and have it correctly appear/disappear relative to
enabled layers per the §6.3 predicate; see a parallax effect on the
projected table that visibly responds to which part of the map is
currently projected (not to any single player's screen); attach a light
to a token whose thrown radius/falloff plausibly reflects its height;
and have at least native-`Wall`-item-level fog/vision interoperability,
with Smoke & Spectre cooperation either genuinely working (if Phase 3b's
spike pans out) or clearly documented as "set it there too" (if it
doesn't) — never silently half-working with no explanation. Throughout
all of it, `owlbear-sync-v2`'s token tracking extension runs completely
unaware this extension exists, because nothing here ever writes
`item.position` or touches its metadata namespace.
