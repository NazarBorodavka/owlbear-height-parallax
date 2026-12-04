# Owlbear Height Layers

A second, independent Owlbear Rodeo extension that adds up to five height
layers to a 2D map, for a physical table under a ceiling projector. It
coexists with the `owlbear-sync-v2` token tracker and never writes
anything that extension owns.

**`HANDOFF.md` is the authoritative design document.** Read it fresh
rather than trusting a summary; this file only says where things are and
how to run them.

## Layout

| path | what |
|---|---|
| `extension/` | the extension itself: panel, background page, save format, context menu, visibility rule, DA import |
| `lib/` | the pinhole parallax formulas, shared with the spike and (later) the shader |
| `phase0/` | the throwaway parallax spike — see `phase0/README.md` |
| `tests/` | the panel smoke test and its mock of the Owlbear SDK |
| `tools/serve.py` | local dev server for loading the extension into Owlbear |

## Status

* **Phase 0** (shader spike) — built. Runs, but neither of its two
  questions can be answered without the projector laptop and the real
  table. `phase0/README.md` has the checklist and the three things it
  settled on paper.
* **Phase 1** (save format + UI) — built: the scene-metadata schema, the
  always-visible five-slot layer strip, per-layer height/visibility
  settings, and height assignment from both the panel and an item's
  right-click menu.
* **Phase 2** (visibility rule engine) — built: §6.3's predicate, applied
  only by the GM's client, reversible, and careful never to reveal an
  item the GM hid themselves.
* **Phase 3a** (Dungeon Alchemist import) — built: a multi-floor Universal
  VTT export becomes one height layer per floor, with native `Wall` items
  generated for each. Heights are derived from the floor number in the
  filename, because no VTT format carries elevation — see HANDOFF §6.8.
* **Phases 3b–5** — not started.

## Running the tests

```sh
bash tools/test.sh               # pure logic: the formulas, the save format,
                                 # the visibility rule, the DA import
bash tests/run-panel-smoke.sh    # the real panel against a mock SDK, in headless Chrome
```

It also builds the deployable copy and checks how it loads. `index.html`
must load `main.js` plainly, with no stamp and no inline script — three
attempts to be cleverer each failed silently, and the tests exist to stop
a fourth:

* an **inline** module bootstrap is blocked by the Content-Security-Policy
  on Owlbear's extension iframe: the panel renders and no script runs;
* a **build-time stamp on `index.html`** does nothing, because that file
  is itself cached under a query-less URL and so only ever hands out
  stale stamps;
* a **dynamic import** from a bootstrap file stopped the SDK receiving
  Owlbear's one-shot `OBR_READY`, leaving the panel waiting forever.

GitHub Pages caches `index.html` and `main.js` for ten minutes. That is
the cost of loading plainly, and the **build id in the panel's corner**
is what makes it visible — which was the only part of this actually worth
solving. Modules below `main.js` still carry content hashes. That stamping is why a pushed fix is a fix you
are actually running: GitHub Pages serves with `cache-control:
max-age=600`, and a browser will happily keep executing a ten-minute-old
`main.js` inside Owlbear's extension iframe — a hard reload of the
Owlbear tab does not reliably revalidate a cross-origin iframe's
subresources. A changed file is now a changed URL, which cannot be served
from cache. The build id is shown in the bottom corner of the panel, so
"which build am I looking at" never needs guessing.

The suite also validates `extension/manifest.json` against Owlbear's own
limits (name 45 characters, description 128, version 16) and against its
path rule. Those are enforced by the host at the moment someone pastes
the URL into "Add a custom extension", so without that check a manifest
can deploy green and still refuse to install.

`tools/test.sh` is what CI runs too, so the two cannot drift. It passes
globs rather than directories: `node --test lib/ extension/` works on
recent Node and fails on Node 22, which treats the directory as a module
to execute.

The project targets **Node 22 and above**. If you have a newer Node
locally, that is fine — but it is worth knowing that the test runner's
handling of directory arguments is one of the things that changed.

The smoke test loads `extension/main.js` unmodified — an import map swaps
only its SDK import — and asserts the rules from HANDOFF §4 that no unit
test can see: that nothing is ever written to `item.position`, that every
scene-metadata write stays inside this extension's namespace, that the
token tracker's own keys survive, and that nothing is written without a
user gesture.

## Testing it yourself

### The extension, in a real Owlbear scene

```sh
python3 tools/serve.py          # leave it running
```

Then in Owlbear Rodeo: the **plug icon → Add Custom Extension →**

```
http://localhost:5174/manifest.json
```

Plain http is fine *because it is localhost* — browsers treat that as a
trustworthy origin, so it is exempt from the mixed-content rule that
would otherwise block it. No tunnel and no certificates. (`tools/serve.py`
exists rather than `python3 -m http.server` because Owlbear fetches the
manifest cross-origin and needs CORS headers, because a cached `main.js`
wastes a lot of time while iterating, and because the manifest's absolute
paths only resolve if `extension/` is the web root.)

Open a scene, then the **Height Layers** panel. Worth trying, in order:

1. **Layer settings** → give slot 1 a height of 3 and call it "Roof".
   Everything on the map at ground level disappears: that is §6.3's rule.
   Click the slot in the strip at the top to toggle it back.
2. Select a token → **Set a height** → "Roof". It reappears, because it is
   now standing *on* the roof rather than under it. Right-clicking an item
   offers the same thing.
3. Hide a token yourself, then toggle the roof off and on. It stays
   hidden — the extension only ever reveals what it hid.
4. **Import a Dungeon Alchemist map** — see the next section; it is the
   one step with real setup to it.
5. **Viewpoint & projector**: leave it on *"A projector client following
   this view (Sync View)"*. With Sync View on, the projected area is
   simply this view and there is nothing to calibrate; with it off, the
   panel says so and falls back to where the projector was parked. Set
   the projector height and your measured grid cell size, which together
   decide how tall a layer can usefully be.

Everything is operated from the laptop — the projector client has no
usable UI, and it does not need one: layer visibility and (later) the
parallax effect are scene state, so they reach the table on their own.

**Parallax** is a switch in *Viewpoint & projector*, off by default.
With it on, each floor above the ground is pushed outward from the
middle of the view by `H/(H−h)`, so the storeys slide against each other
as you pan. See "Parallax" below for what it does and does not do. Lights are parsed from a DA import but not created
yet (Phase 5). Walls are native Owlbear walls, so they do something only
for a vision system that reads those.

### Importing a Dungeon Alchemist map

A multi-storey Dungeon Alchemist map becomes one height layer per floor,
with that floor's walls. Heights are **derived from the floor number in
the filename**, not read from the file — no VTT format carries elevation
(HANDOFF §6.8 has the research).

**In Dungeon Alchemist**

1. Export the map as **Universal VTT**, with the export set to produce
   **every floor** rather than only the ground floor.

   *How to tell it worked:* you should get one `.dd2vtt` per storey, with
   a number on the end — `Tavern_00.dd2vtt`, `Tavern_01.dd2vtt`, … If you
   get a single file with no number, only one floor was exported, and the
   import will treat it as the ground floor on its own. (Older Dungeon
   Alchemist builds write `Tavern-_00`; both are understood.)

   That is the only export you need — each floor's picture is **inside**
   its own `.dd2vtt`, and the extension pulls it out for you.

**In Owlbear**

3. *(Optional)* If you already have the ground floor image on the scene,
   make sure one square of it lines up with one square of the scene grid
   — the import warns if it is more than 2% off, because walls aligned to
   a mis-scaled map land in visibly wrong places. **Click it to select
   it** so the import knows what to align to. (With exactly one map-layer
   item it will find it on its own; with none, it places everything from
   the scene's top-left corner instead.)
5. Open **Import a Dungeon Alchemist map** in the panel and set **Height
   of one storey** — how many grid cells tall each floor is. Floor *k*
   ends up at *k* × that.
6. Choose **all the `.dd2vtt` files at once** in the file picker. Order
   does not matter; the floor numbers in the names decide the stacking.
7. Check the preview. It lists every floor with its derived height and
   its wall, light and door counts, and warns about anything that will
   not do what you expect. Then press **Import**.

**Picking a storey height.** It interacts with the projector settings: at
a 50 cm projector and a 40 mm grid cell, layers stop being usable above
about 5 cells. So 3 cells per storey gives you a ground floor and a first
floor comfortably, and a second floor at 6 cells will be flagged as too
tall to show without smearing. Lower the storey height or raise the
projector height — the panel recalculates the ceiling either way.

**What you get:** layers named *Ground floor*, *Floor 1*, … at the
derived heights, each enabled, each with its walls, its furniture
sight-blockers, its **doors** and (optionally) its **lamps** — all
recorded in the save format, with the floor being shown built out as
Smoke & Spectre vision lines.

Doors matter: Dungeon Alchemist leaves a *gap* in the walls where a door
goes and describes it separately, so without importing those every
doorway would be permanently open. A closed door imports closed. Re-importing replaces
what a previous import created and leaves walls you drew by hand alone.

### Making the artwork swap with the floor

Each floor's picture is inside its own `.dd2vtt`. Two steps, deliberately
separate:

8. **1. Extract N to library** — pulls the pictures out and sends them to
   your Owlbear image library, under **Maps**, named after their floors.
   If Owlbear asks you to confirm the upload, do that before step 9.
9. **2. Place from library** — opens Owlbear's image picker. Whatever you
   choose is placed at the same corner as the walls *and bound to its
   floor*.

After that, toggling a layer in the strip swaps the picture. Exactly one
floor's artwork is ever visible.

**What "binding" means.** Binding is what ties an image to a floor. A
bound image disappears when its floor is switched off, and when a higher
floor is shown; an unbound image just sits there and never hides. Step 9
binds automatically. The **Match images to floors** button is only for
images *you* placed yourself — it finds scene items named after the
imported floors and binds them in one go. You can also bind one at a
time: select an image and use the *"Belongs to a floor"* buttons in **Set
a height**.

**If the images are not in the picker**, the upload has not landed yet —
check for a confirmation window from Owlbear, then press *Place from
library* again. **Download images instead** always works: it saves the
pictures as files, and you drag them in and press *Match images to
floors*.

You do not need a map on the scene first — with no map, everything is
placed from the scene's top-left corner and the artwork lands on it.

Two different rules produce that between them, which is why binding is a
separate action from setting a height:

* the ground floor's image disappears because something **taller** is
  being shown — the ordinary height rule;
* the upper floor's image disappears because **its own layer** was
  switched off — which no height comparison could express, since it sits
  at exactly the height of the layer hiding it.

A mini standing on a roof is deliberately *not* a member of it: it keeps
the roof's height and stays visible when the roof is hidden, because it
is still standing there. Artwork is part of its floor; a token is not.

**Why the picker appears at all.** Owlbear's `ImageUpload` carries no
position and `OBR.assets.uploadImages` returns nothing, so an extension
can fill your image library but cannot place what it put there.
`downloadImages` — the picker — is the one call that hands back an image
*with a usable URL*, and an item built from that can be positioned like
anything else. So the picker is not a step you are being asked to do by
hand; it is the only way to get the URL back.

**Still rough:** lights import with a flat falloff and a fixed type.
Making those follow the layer's height is Phase 5, and wants tuning by
eye on the real table. Untick *"Also import each floor's lights"* if you
would rather light the scene yourself.

**If the walls land in the wrong place**, it is almost always one of
three things: the wrong item was selected, the map is not scaled so one
map square equals one grid square, or the files came from two different
Dungeon Alchemist maps. The preview warns about the second and third.

### Parallax

Switch it on in **Viewpoint & projector**. Each floor above the ground is
scaled outward from the middle of the view by `H/(H−h)` — `H` being the
projector height in grid cells, `h` the floor's height — which for a
*flat* floor is exactly the pinhole map the Phase 0 spike raymarches per
pixel. One scale per floor is the whole of it; there is no shader.

There is no shader because there cannot be: the handoff planned this as
an SKSL `EFFECT` item, and the host's `addItems` accepts only `CURVE,
IMAGE, LABEL, LINE, POINTER, RULER, SHAPE, TEXT, PATH` — the same list
that already refused `WALL` and `LIGHT`. An extension cannot put a shader
in a scene.

**What it does not do:** show the side of anything. Only floors are
drawn, and a floor has no thickness, so you get storeys sliding against
each other rather than walls you can see the sides of. That is the real
cost of losing the shader, and it is worth knowing before judging the
result.

**What it moves:** only artwork bound to a floor. Tokens stay where they
are — which means a mini on an upper floor will drift against the floor
it is standing on. Nothing the token tracker owns is touched, because
nothing it owns carries the layer membership that makes an item
eligible.

**Two deliberate deviations from the handoff's own rules**, both confined
to items this extension placed and both off by default: it writes
`item.position` (§4.1), on floor artwork only; and it polls the viewport
while running (§4.3), because the SDK has no viewport change event, so
parallax that follows a pan has no other way to know. Switching it off
puts every floor back exactly where it was.

### Fog

Each layer can set a **fog colour** used while that floor is the one
being shown — earth for a cellar, slate for a roofed storey. Set it in
**Layer settings**; a layer with none set leaves the scene's fog alone.

That is as far as Owlbear's own fog can be taken, and it is worth being
precise about why: its fog is a single colour and a global *filled*
flag. `FogStyle` is `{color, strokeWidth}` — **no texture, no image** —
and there is no fog item type in the SDK at all. So "the fog looks like
the roof" is not something an extension can ask Owlbear for.

**Fog** is one choice of three in *Fog & vision* — no fog, the whole map,
or the building only. It is one dropdown rather than a switch and a
surprise, because a map-wide fill under a building-shaped region would
simply hide the region: choosing the building turns the scene's own fill
off, and choosing the map turns it on.

Whether a token can then *clear* a building-shaped region is the one
place the two fog extensions differ in what is **possible** rather than
in how it is spelled:

* **Dynamic Fog** cuts fog that comes into view, a shaped region
  included — deriving walls from fog shapes is its own documented
  workflow. So "fog the building, leave the outdoors clear" is real fog
  of war there.
* **Smoke & Spectre** only clears the fog it filled itself, which covers
  everything and cannot be shaped. A region drawn under Smoke stays put;
  it is a way to black out rooms deliberately, not fog of war. The panel
  says so rather than leaving it to be discovered.

The building shape covers the shown floor's rooms, leaves the outdoors
clear, and follows the floor as you switch.

**"Tokens do not reveal it" used to be stated here flatly**, and it was
only ever true of Smoke. The reasoning was that a shaped region is
*static* fog and only an extension's own map-wide fill is revealable —
which holds for Smoke and is exactly backwards for Dynamic Fog, whose
walls come from fog shapes and which therefore cuts them as they come
into view.

A fog region is an ordinary `PATH` on the `FOG` layer with no metadata
of its own — the same for Owlbear's fog and for Smoke, which is why this
works under either. The shape comes from the imported walls:
rasterise them, flood the outside in from the border, and whatever the
flood did not reach is inside. Door and window spans are drawn in as
walls first, or the flood escapes through every doorway and nothing is
ever inside. An L-shaped building comes out L-shaped, not as its
bounding box.

**A roof or earth image instead of a colour is still not possible.** Not
as *fog*: Owlbear's fog has a colour and nothing else. The nearest thing
that works is what this extension already does — the floor above drawn
as an opaque image over the one below. Making that reveal progressively
would mean cutting holes in an image item, which Owlbear does not offer.

### Working with a fog extension

Nothing in Owlbear is natively a wall or a light. The SDK exports
`buildWall()` and `buildLight()`, but the host refuses to create those
item types — vision is supplied by an extension reading ordinary
drawables, so walls and lamps are whatever a fog extension reads, and the
two common ones read entirely different things.

**One dropdown, at the top of *Fog & vision*:** Smoke & Spectre, or the
official Dynamic Fog. Everything else follows from it, and switching
rebuilds the shown floor in the new format — it is a switch, not a reason
to re-import. What makes that possible is that the save format keeps
*geometry*, not items: a kind, a blocking flag and a flat list of
coordinates, which either extension's shapes can be built from.

**One or the other, never both.** There was a third option once that
produced both formats at the same time, and it was the worst of the
three: two sets of wall items created in two writes, so on load they
appeared a frame or two apart and sat on the map out of step with each
other, and every floor switch deleted and rebuilt twice as much.

The two are not two spellings of the same thing — they divide the work
differently, and that is why the panel changes shape with the choice:

| | Smoke & Spectre | Dynamic Fog |
|---|---|---|
| a wall is | a `CURVE` on `POINTER` with its flags | a native Owlbear fog shape (`PATH` on `FOG`) |
| a door is | the same, with `isDoor` | its own item carrying the door span |
| a window is | the same, with `isWindow` | a door that is shut — it has no window |
| a lamp is | a vision source, because it has no lamps | one of its own lights, marked **secondary** |
| who casts the lamp's shadows | us, in a shader | it does |
| who decides a lamp is visible | us, in a shader | it does |
| the flicker | ours | ours |

The second half of that table is the reason to prefer Dynamic Fog. Its
own documentation: *"A primary light is a regular shadow casting light
that when visible will always cut away from the fog. A secondary light
however only effects fog that can be seen by a primary light."* A token's
vision is a primary light and a lamp is a secondary one — so the rule
this extension spent a shader implementing is a single field there, done
by the extension whose job it is, with no occluder budget and nothing
approximated. In that mode our shader does **only** the flicker, and the
controls that would duplicate Dynamic Fog's work are not offered rather
than offered and quietly ignored.

It works the other way because Smoke has no lighting system at all to
drive, so under Smoke the light, its occlusion and its visibility have to
be ours.

Smoke's format is not published, so it was not guessed at: it was read
off vision lines Smoke itself created, using the panel's **Inspect
selection** pane. A vision line is an invisible, locked `CURVE` on the
`POINTER` layer carrying `com.battle-system.smoke/*` flags, with
`blocking` deciding passage — so an open door imports open.

**Only the floor you are looking at has walls in the scene at all.** The
tallest layer switched on is the floor being shown; every other floor's
walls, doors and windows are **deleted**, and rebuilt from geometry kept
in the save format when you switch back. A door imported open comes back
open.

Deleting them is not overkill — it is the only thing that works.
**Owlbear shows hidden items to the GM at reduced opacity**, so a floor
whose walls merely existed stayed on your screen however they were
flagged: faintly, and in a different colour from Smoke's, because Smoke
draws the ones it knows about and the rest were just ghosted curves. The
door *markers* did follow the metadata, which is why doors looked fixed
and walls did not.

**Vision follows the floor.** A token — or a lamp — that is not on the
floor being shown stops lighting the map, and starts again when its own
floor comes up. How depends on the extension: Smoke has a switch, so
`hasVision` is set false beside the GM's untouched range and angles.
Dynamic Fog has no switch, because vision *is* a light there — so the
light is taken away and **parked** under our own key, and handed back
exactly as it was, since the GM's range, angle and edge are inside it.
That is why both passes write `{ set, unset }` rather than a boolean.

Under Smoke, `hasVision` is switched off, and switched back on when its
own floor comes up — otherwise a mini left downstairs keeps revealing the
ground floor while you play on the storey above. Hiding it is not enough:
Smoke gives vision to anything flagged for it, seen or not.

Only the switch is touched — range, angles and falloff are your settings
and are left alone — and only on tokens this turned off, so a token you
gave no vision to never acquires it by standing on the right floor.

**Doors and windows are told apart.** Universal VTT has no window type,
but Dungeon Alchemist renders a *closed* portal as a door and an *open*
one as a window — confirmed by marking every portal on the rendered image
and looking. Doors import as doors, windows as Smoke windows
(`isWindow`), so you do not get a door marker on every window.

If your doors were left open in Dungeon Alchemist they will arrive as
windows, because the file cannot tell them apart. Untick **"Open portals
are windows, closed ones are doors"** and re-import.

Also worth knowing:

* Imported walls are **invisible and locked**, exactly like the ones
  Smoke makes, so you will only see them with Smoke's own tools selected.
  They are also **free-standing**, not attached to the map — Smoke's own
  are, and ours being children of the map image stopped its window tool
  biting on them. The trade is that they no longer move if you move the
  map; re-import if you do.
* **Writing Smoke's own elevation regions is no longer offered.** It
  broke Smoke's line of sight in testing. If a scene still carries
  regions from when it was, the import section offers **Undo the
  elevation regions this added**, which restores exactly what was there.
  Removing inactive floors reaches the same end without touching any of
  Smoke's data.
* **If something looks wrong, Layer settings now says what is actually
  happening**, per floor: how many of its wall/door/window items exist
  and how many Smoke can currently see, and whether its artwork is bound
  and *showing* or *hidden*. "All the walls are showing" and "only this
  floor's are" look identical from outside; those lines say which it is.

If anything stops working after a Smoke update — or to teach this
extension a format it does not know yet — the **Inspect selection**
section has two tools, both read-only:

* select an item to see everything every extension has stored on it;
* **Scan scene for extension data** lists every metadata key written
  anywhere in the scene, grouped by namespace, with an example value and
  where it lives. That is how to find a format when you do not already
  know which item is carrying it.

### Lighting

A Dungeon Alchemist export brings its lamps along: a position, a reach in
cells, an intensity and a colour (`ffFFEBBF`, a warm candle white, for
most of them). The **Lighting** section does two separate things with
them, and they are separate switches because they fail differently.

**Lamps light the map** hands each lamp to whichever fog extension is
selected. Under Dynamic Fog it becomes one of that extension's lights,
marked secondary. Under Smoke it becomes a vision source carrying Smoke's
own vision settings — read off a token Smoke had vision enabled for,
every value a string as Smoke writes them — so its light stops at the
same vision lines sight does.

This is the part that was wrong at first. The lamps were given *Dynamic
Fog's* light metadata while the walls were written in *Smoke's* format,
and Dynamic Fog reads its own walls — of which there were none. The light
poured through every wall, on every floor at once. A lamp imported by one
of those builds still carries that key; it is stripped whenever the lamps
are reconciled, and never written again.

Lamps also get the same per-floor treatment the walls do: the floor being
shown has its lamps in the scene and no other floor does.

**Light and shadow** is the atmospheric half, and it is this extension's
own rather than a fog extension's. Each lamp gets an `EFFECT` item
carrying a fragment shader (SKSL, Skia's shading language), which Owlbear
re-renders every frame with an advancing `time` uniform — so it can
animate with no item writes and no polling. The flicker is smoothed value
noise plus a faster ripple, seeded per lamp so two sconces on one wall do
not pulse in lockstep.

**It is two effects, and that is the point.** The first version blended
each lamp additively and looked like a translucent patch laid on the map
rather than a lit room — and the blend mode was not the problem. Dungeon
Alchemist's floor artwork is already rendered fully lit, so there is no
darkness for a lamp to push back, and adding light to a bright floor can
only wash it towards white. What reads as *lit by that lamp* is the
contrast with the floor away from it.

So the floor is dimmed first — one map-wide effect, blended `MULTIPLY`
towards a cool shadow colour — and each lamp is blended `SCREEN` over it,
lifting its own pool back out. The two modes are chosen as a pair:
`SCREEN` rather than `PLUS` because it saturates instead of clipping, so
a bright lamp's centre keeps some floorboard texture; and rather than
`COLOR_DODGE`, which is `MULTIPLY`'s exact inverse and preserves texture
perfectly, but divides by `1 − source` and would blow a bright floor
straight to white the moment the darkness slider reached zero.

**Unlit floor darkness** is therefore the setting the others depend on,
and it is first in the section. At zero the lamps are back to being
patches on a lit floor, and the panel says so. The dimming is on the
`DRAWING` layer, so it covers the floor and not the minis standing on it
— a physically honest version would dim both and would be worse to play
with on a projector.

#### Export the artwork unlit

Dungeon Alchemist can render a floor either way, and which you chose is
the single biggest thing deciding whether any of this looks right. The
map file says which, in `environment.baked_lighting`, so there is nothing
to configure — the import reads it and the panel says what it found.

| | baked in | unlit |
|---|---|---|
| the picture | lamp pools and soft shadows painted into the pixels | flat, at the ambient level |
| our lamps | can only add to light that is already there | *are* the lighting |
| shadows | Dungeon Alchemist's, beautiful, permanent | ours, cast live from the floor's walls |
| can be dimmed, moved, switched off | no | yes |

Exported unlit, the import switches the lamps on by itself and takes the
shadow colour straight from the file's own `ambient_light` — the colour
Dungeon Alchemist used for the parts no lamp reached, which is by
definition the right one to dim towards. It also scales the darkness by
how bright that ambient was: a flat render at a dark ambient is already
dark, and dimming it again by what a bright one needs would just lose the
floor.

You do not lose shadows by exporting unlit — you trade Dungeon
Alchemist's baked ones for ours, which move. What you actually give up is
its indirect shading, the soft darkening under and around furniture,
which no amount of 2D wall geometry can reconstruct.

#### Only light what somebody can see

A lamp waits until a token with vision has line of sight to it, and then
lights only the part of its pool that token can see. Without it an
unexplored building glows room by room through the fog and gives away its
own floor plan.

**Under Dynamic Fog none of what follows applies**, because that is what
a secondary light already is — the section says so and stops offering the
controls. The rest of this is how it is done under Smoke, which has
nothing of the kind.

**Distance does not come into it.** A token's vision range governs what
that token *reveals* in the dark; a lit area is visible from any distance
as long as nothing stands in the way — you can see a lit window from
across a field. An earlier version did read the range, and the result was
a lamp two rooms down a clear corridor going out, which is not how seeing
a light works. The only test is line of sight, which is also what Dynamic
Fog does with a secondary light. Up to seven viewers, which is a table.

It is done in two stages, because the cheap one handles the common case:

* **In JavaScript**, a lamp with no part of its pool in anybody's line of
  sight is not drawn at all — no effect is created, so an unexplored
  building costs nothing. Sampled at the lamp and on a ring around it,
  not at the lamp alone: a sconce round the corner of a doorway lights
  the corridor you are standing in, and gating on the lamp itself would
  switch that off.
* **In the shader**, for a lamp that *is* visible, each pixel is tested
  against each viewer in turn, stopping at the first that has it. One
  viewer is the common case and seven is the budget, and in a lit room
  the first usually answers.

What pays for seven viewers is one line before them: everything the lamp
itself decides — falloff, flicker, its own wall shadows — is computed
first, and a pixel the lamp does not light returns immediately. Most of a
glow's box is outer tail or shadow, and asking seven viewers about a
guaranteed zero is seven rays through twenty walls for nothing.

Switching it off lights every lamp on the floor regardless. The panel
distinguishes "nothing is lit" from "nothing is lit *yet*", because from
the map those look identical.

#### A note on reading an undocumented format

Dynamic Fog's door metadata is

```
{ open, start: { index, distance }, end: { index, distance } }
```

An index and a distance *along a path*, which reads like a position
inside some parent shape — so one version moved the doors onto the wall
paths on that reasoning. The inference was wrong and the doors had been
working all along: a `LINE` has one segment, so `index: 0` is the line
itself and the format is self-contained. Which is also what Dynamic Fog's
own doors look like — "represented by a path showing the extent of the
door as well as a door icon" — separate items.

Worth recording because the reasoning was plausible and still wrong. The
scene scan says what the keys *are*; it does not say what reads them.

#### Moving tokens through walls

Smoke & Spectre enforces its walls against token movement and has a
`passWallsGM` setting to let the GM through. **Dynamic Fog has no
equivalent, because it never blocks movement at all** — it only computes
vision and fog, so there is nothing to switch off and tokens drag freely
through everything. If you want walls that stop tokens, that is a reason
to stay on Smoke rather than a setting to find.

Nothing in this extension can block movement either way: it never writes
`item.position`.

#### Windows

**Windows stop light too**, by default. That is not physically right —
light goes through glass — but a lamp indoors otherwise spills its pool
out across the grass, which reads as a mistake rather than as light
coming through a window. Switch it off for a lit window seen from
outside at night.

It is deliberately *not* read off the wall's blocking flag. That flag is
about sight, and Smoke wants a window to block sight — a window is a
window, not a hole — which meant a window always blocked the glow with no
way to say otherwise. An open doorway is different and always lets light
through either way: it is a gap, and a shadow lying across a doorway is
exactly the artefact that gives the whole thing away.

**The toggle was not enough on its own**, and the reason is worth
recording. Light went through windows anyway, because at most twelve wall
segments were handed to each lamp's shader and when more than that are
within reach the *nearest* win — dropping the far ones, which is exactly
where the window on the opposite wall of the room is. Twelve had been
guessed at as "a room and its doorways". Measured against three real
Dungeon Alchemist floors it is wrong: they carry 13, 16 and 16 blocking
segments *in total*, with up to fifteen inside one lamp's radius.

#### How many walls can shadow one lamp

Twenty, per shader — and that is not a limit on the map. It cannot be
removed outright: the SDK's `Uniform` value is a number, a `Vector2`, a
`Vector3` or a `Matrix` with no array form, so the occluders cannot be a
list the shader loops over; each is its own uniform and the loop is
unrolled into generated source. And even with arrays it would not help,
because the binding constraint is how many segments are *tested* per
pixel per frame. An unbounded loop is an unbounded frame time.

Two things make the number stop mattering.

**A wall already in another's shadow is dropped, exactly.** Shadow is
idempotent — once a direction out of the lamp is blocked, a wall further
along the same direction changes nothing — so a segment whose whole
angular span as seen from the lamp is already covered by nearer segments
is *discarded*, not approximated. The count that matters is not how many
walls are in the room but how many distinct directions they block, and
the far side of a cluttered hall is all one direction. Measured on
random scatter around one lamp:

| segments in reach | can affect the lamp at all |
|---|---|
| 40 | 32 |
| 300 | 12 |
| 1000 | 4 |

Density makes a lamp *cheaper*. That is the whole answer.

**What is left over is tiled.** A wall only shadows a pixel if it stands
between the lamp and that pixel, so if the pool is covered by four boxes
instead of one, each box needs only the walls inside the wedge from the
lamp to its own corner. The lamp's position within its box is a shader
uniform rather than assumed to be the middle, which is what allows this
at all; the per-tile cull keeps every segment touching the convex hull of
the lamp and the tile, which is conservative on purpose, because a cull
that was merely nearly right would show as a shadow stepping across a
tile boundary. The reach passed to each tile is the lamp's, and the
flicker seed is per lamp, so a split pool falls off and flickers as one
flame.

On the three real floors every lamp needs exactly one tile and the worst
lamp carries ten segments. If a wall ever does have to be left out, the
panel says so — it is the one place here where something you can see on
the map can quietly fail to cast.

A related confusion, also fixed: switching the lamp's own shadows off used
to withhold the wall segments entirely, which silently blinded the
visibility test above. The walls are now always supplied and a separate
flag tells the lamp whether to cast.

Owning the shader also means owning the occlusion. The floor's wall
segments are already kept in the save format, so the nearest twelve are
handed to the shader as uniforms and shadow-cast with three rays per
pixel — enough for a soft edge. The glow sits on the `DRAWING` layer:
above the map, below the minis standing in the light, and below fog, so a
lamp in a room nobody has explored stays covered like everything else in
it.

Below the darkness, four sliders scale what the file said rather than
replacing it: brightness, size, flicker and flicker speed, with the reach
and brightness the file gave shown underneath so they read as multipliers
of something real.

The falloff is a plain squared curve, steepest near the flame with a long
tail, and the result goes through a soft knee rather than a clamp. Both
of those are corrections: it used to be a smoothstep, which is flat at
*both* ends, so the middle of the pool sat at full brightness and the
whole gradient was squeezed into a ring around it — and the clamp gave a
bright lamp a flat white disc with a visible rim where it came off the
limit, which the flicker then made breathe. The colour picker overrides every lamp's own colour for a
scene that wants a mood; **From file** gives them back.

Worth knowing:

* The glow is drawn by a **background page**, one per client, because an
  `EFFECT` lives in `scene.local` — per client, never in the scene file,
  which is why effects are allowed at all. Drawing them from the panel
  would mean the lamps went out whenever you collapsed it. The section
  reports what that page is actually doing, because a shader Skia refuses
  to compile draws nothing and says nothing.
* The markers are **invisible and unlocked**. Unlocked because they used
  to be locked, and the result was a light you could see the fog
  extension's icon for and could not click — so you could not move it or
  change it. Invisible because they must not show on the projector, which
  leaves nothing to click; **Select this floor's lamps** is the way in.
* Both switches are **off after an import**. Bringing in a map should not
  change what players can see, or how the table looks, until asked.

### The parallax spike, on the real table

This is the one that needs your projector and cannot be answered here.
The spike is a standalone page, not an Owlbear scene, so it reaches the
projector the same way anything else does: open `phase0/index.html` from
disk on the laptop — no server, no install — and cast that tab (or the
screen) to the projector. Drive it from the laptop keyboard: `h` lists
the keys, `up`/`down` change the projector height 5 cm at a time, and the
readings you need are drawn into the projected image itself. Then work
through the checklist in `phase0/README.md`. It answers two questions, and until
it has, Phases 4 and 5 stay blocked:

* does height-layer parallax look convincing at real table scale?
* is the shader fast enough at projector resolution?

### Putting it on GitHub Pages

Owlbear needs https for anything that is not localhost, so the quickest
real host is GitHub Pages. `.github/workflows/pages.yml` runs the tests
and publishes on every push to `main`.

1. Create an empty repository on GitHub — **public**, since Pages on a
   private repository needs a paid plan. Do not add a README, licence or
   `.gitignore`; this repository already has its own history.
2. Point this repository at it and push:

   ```sh
   git remote add origin git@github.com:<you>/<repo>.git
   git push -u origin main
   ```

3. In the repository: **Settings → Pages → Build and deployment →
   Source: GitHub Actions**. This step cannot be automated from the
   workflow — enabling Pages needs a personal access token rather than
   the one Actions provides.
4. Push again (or **Actions → Deploy extension to Pages → Run
   workflow**). When it finishes, the run's summary prints the URL to
   paste into Owlbear. It will be:

   ```
   https://<you>.github.io/<repo>/manifest.json
   ```

5. In Owlbear Rodeo: **plug icon → Add Custom Extension →** that URL.

**Why the manifest is rewritten at build time.** Owlbear joins a
manifest's `icon` and `popover` to the *origin* it fetched the manifest
from, not to the folder the manifest sits in. On a project site
(`https://<you>.github.io/<repo>/`) an entry of `icon.svg` or `/icon.svg`
therefore resolves to `https://<you>.github.io/icon.svg` — a 404, and the
extension appears broken with nothing to say why. `tools/build-manifest.mjs`
rewrites those entries to full absolute URLs using the base URL that
`actions/configure-pages` reports, so nothing is hardcoded and it works
under any account or repository name. The committed manifest keeps the
short root paths because that is what `tools/serve.py` needs, where the
extension directory *is* the web root.

To host it anywhere else, the same applies: serve `extension/` as static
files and make sure the manifest's paths carry whatever prefix the
extension sits under.
