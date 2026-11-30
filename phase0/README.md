# Phase 0 — parallax shader spike

`index.html` is the HANDOFF Phase 0 spike: one file, no build step, no
server, no Owlbear. **Open it directly off the disk** (`file://`) on the
laptop that actually drives the projector — that machine's GPU is the one
whose answer counts.

It exists to answer two questions before any extension code is written:

* **(a)** does height-layer parallax look convincing at real table scale?
* **(b)** is a per-pixel analytic pass over a few dozen height primitives
  fast enough on that hardware at projector resolution?

If either answer is bad, the plan changes before Phases 1–5 are built on
top of it. That is the whole point of running it first.

---

## Getting it onto the table

The projector normally shows an Owlbear client. This spike is a
standalone page rather than an Owlbear scene, so it has to reach the
projector the same way anything non-Owlbear would: **cast this tab** (or
the whole screen) to the projector, and drive it from the laptop.

* **Everything is on a key, so `h` first.** `up`/`down` move the projector
  height 5 cm at a time — the one number this whole exercise is trying to
  settle — and `s`, `d`, `r`, `p`, `m`, `1`–`3` cover the rest. The
  readings you need are drawn into the image itself, so they are legible
  from the table rather than only in the side panel. If you cast the
  whole screen rather than a tab, press `f` for fullscreen too, which
  also keeps browser chrome off the table.
* **Judge the look on the table, but read the benchmark on the laptop.**
  A cast compresses and usually caps around 30 fps, so the frame rate you
  see on the table is the cast pipeline's, not the shader's. The
  benchmark measures the laptop's own GPU time, which is the number that
  says whether the shader is affordable. If the benchmark is comfortable
  but the table still stutters, the cast is the bottleneck — worth
  knowing, and not something the shader can fix.

Note that the real thing will not need any of this: the parallax effect
is a scene item, so it renders on the projector's own Owlbear client
without anything being cast or operated there.

## How to run it

1. Copy this folder to the projector laptop and double-click
   `index.html`. No server is needed and nothing is installed.
2. Set **Grid cell on the table** to the real projected size of one
   Owlbear grid cell in millimetres (measure it with a ruler on the
   table), and **Projected image width** to the real width of the
   projected image.
3. Press **Fullscreen**, set **Resolution** to the projector's native
   mode, and look at the table rather than at the laptop screen.
4. Work through the checklist below.

Any view can be reproduced from the query string, e.g.
`index.html?eyeH=78&eyeY=70&scene=0&roofOn=0&split=1` — every control is
settable that way, so a view worth discussing can be pasted as a link
rather than described as a list of sliders.

---

## What to look at

### Question (a) — is it convincing?

* The **Projector** presets start at the decided setup: the pinhole is
  the projector itself, at the centre of its own projected rectangle,
  50 cm above the tabletop. Sweep the height slider from there — it is
  the one number that changes how strong the effect is, and the point of
  running this is to find the value that looks right on your table.
* Turn on **Split screen vs flat** and drag the divider. The left half is
  the same scene with no parallax at all. If you cannot tell the halves
  apart from where you actually sit, the effect is not worth building.
* Tick **Auto-pan the map** and watch a roof edge cross the image. The
  handoff's phrasing is "convincingly as the map pans around"; panning
  here means map content sliding under a *fixed* projector, which is what
  auto-pan does.
* Uncheck **Roofs / upper layers enabled** to see the HANDOFF 6.3 roof
  case: the building becomes its interior.
* Try the *Forest canopy* scene for stacked slabs at 1.5 / 2.5 / 3.5
  cells, and *Dungeon* for 0.5- and 1-cell platforms — the shallow end,
  where the effect is weakest and where it most needs to survive.

### Question (b) — is it fast enough?

* Set **Resolution** to the projector's native mode, push **Extra stress
  primitives** to a realistic worst case (a hand-authored dungeon room is
  a few dozen), and press **Benchmark**.
* The benchmark deliberately does *not* use frame deltas: those are
  vsync-capped at ~16.7 ms and cannot tell a 2 ms frame from a 15 ms one.
  It draws the same frame 40 times back to back and forces the pipeline
  to drain, so the number it reports is the real per-frame GPU cost.
* Under ~8 ms/frame at native projector resolution is comfortable.
  Over ~16.7 ms will not hold 60 fps and the design needs rethinking.

**Headless runs on this machine are not an answer to (b).** The checks
run during development used SwiftShader, a CPU rasteriser, whose timings
mean nothing. They confirmed only that the shader compiles, renders and
raises no GL error at up to 80 primitives.

---

## What the spike already settles

### The viewpoint — DECIDED: the projector, centred

The pinhole is the projector, and the nadir is the centre of its own
projected rectangle. Two things follow that are worth knowing before you
look at the table:

* **The nadir needs no calibration of its own.** It is the middle of the
  projected image, which the token tracker extension already reports as
  `projectorRect`, so it moves with the projector view for free.
* **There is no parallax at the centre of the image and most at its
  edges**, because displacement is proportional to distance from the
  nadir. Structure in the middle of the projected area will look flat no
  matter how tall it is. That is inherent to the choice, not a bug.

The height is adjustable and 50 cm is a starting value. It is a much
closer pinhole than the 220 cm this document originally assumed, and the
effect scales as `h/(H−h)`, so it is dramatically stronger:

| projector height | 3-cell layer, 10 cells out | 0.5-cell layer, 10 cells out |
|---|---|---|
| 50 cm | 3.2 cells | 0.42 cells |
| 80 cm | 1.8 cells | 0.26 cells |
| 150 cm | 0.9 cells | 0.14 cells |
| 220 cm | 0.6 cells | 0.09 cells |

(40 mm per grid cell.) The flip side is a ceiling on layer height: at
50 cm the projector is only 12.5 cells above the map, and a layer
approaching that displaces without bound. The extension derives a usable
ceiling from the projector height — about **5 cells at 50 cm** — and warns
on any layer above it. Raising the projector height in the panel raises
the ceiling with it.

### The small-h approximation is not worth using

HANDOFF 6.4 offers `h·r/H` as a cheaper substitute for the exact
`h·r/(H−h)`. Two findings:

1. **In the shader it saves nothing.** The shader needs the *inverse*
   map — "what does this pixel show?" — and the exact inverse is
   `t = (H−h)/H`, a subtract and a divide. The approximation's inverse is
   `H/(H+h)`: an add and a divide. Identical cost. There is no reason to
   take the inaccurate one.
2. **It is visible at projector resolution.** At 1920 px across a 90 cm
   image, a 3-cell feature 45 cm from the nadir is misplaced by 2.7 px
   under the projector pinhole and **20 px** under a seated-eye pinhole.
   Toggle **False-colour the approximation error** to see the map of it.

So: use the exact form everywhere, in the shader and in the JS that
computes the token child-item offset (HANDOFF 6.6). `lib/parallax.mjs`
implements both and `lib/parallax.test.mjs` pins the difference.

### The uniform budget: one `Matrix` per primitive

Re-verified against the SDK at the time of writing (`@owlbear-rodeo/sdk`
**3.1.0** is still the published latest, so HANDOFF §3's facts stand):

* `Uniform.value` is `number | Vector2 | Vector3 | Matrix`, with no
  array and no sampler form — confirmed from `lib/types/items/Effect.d.ts`.
* `Matrix` is a **9-number tuple** (`lib/types/Matrix.d.ts`), i.e. a 3×3.

A height primitive as this spike models it needs nine floats — centre x,
centre y, half-extent x, half-extent y, cos, sin, height, slab thickness,
tint — so **one primitive packs into exactly one `Matrix` uniform**. A few
dozen primitives is a few dozen matrix uniforms, which is in budget.

The unresolved part is *naming*, and it is a Phase 4 risk worth spiking
early: SKSL cannot index a set of individually named uniforms, so either
Owlbear's uniform binding accepts indexed names for a declared SKSL array
(`uniform float3x3 segs[48]` fed as `segs[0]`…), or the shader source has
to be generated with the loop unrolled over N named uniforms and
regenerated whenever N changes. The second always works and costs only
shader source size; the first is nicer and is one experiment away.

The spike's own ceiling comes from the GPU instead: it reads
`MAX_FRAGMENT_UNIFORM_VECTORS` and sizes its arrays from it (3 `vec4` per
primitive). The number is shown in the readout — if the projector laptop
reports something small, that is itself a finding.

### Things the spike renders honestly that will need a decision

* **A token on a layer that is switched off has nowhere to stand.**
  Settled in Phase 2: the extension keeps it visible, which is what
  HANDOFF 6.3's predicate says and the right answer for a VTT — the mini
  is still there, you have just stopped drawing the roof under it. The
  spike still hides it, because that is a *rendering* question: a disc
  floating in mid-air over 3D geometry reads as a bug.
* **Tall vertical geometry eats the map from a low eye.** At a seated
  78 cm eye, a 2.6-cell interior wall paints a band across the floor
  behind it that is several cells deep. It is geometrically correct and
  it is what makes the illusion work, but it also hides map the GM may
  need. Capping usable layer heights, or rendering walls as translucent
  above some height, is worth considering in Phase 4.
* **No shadows.** A cast shadow is a strong height cue and this has none,
  so the spike is, if anything, *under*-selling the effect. A shadow pass
  is another ray per pixel against the same primitives — roughly double
  the cost, measurable with the stress slider before committing.

---

## What is in here

| file | what it is |
|---|---|
| `index.html` | the spike: UI, scenes, the fragment shader, benchmark |
| `../lib/parallax.mjs` | the pinhole formulas, the one thing meant to outlive Phase 0 |
| `../lib/parallax.test.mjs` | `node --test lib/` — includes a check that the shader's inlined copy of the formulas has not drifted |

The geometry primitive is an **oriented box** (centre, half-extents,
rotation, height, slab thickness) rather than the handoff's bare wall
segment. A long thin box *is* a wall segment at the same cost, and a box
additionally has a top face — which is most of what you see of a roof
from overhead — and a solid interior, so one primitive occludes the
ground behind it without needing a separate footprint polygon.
`slab > 0` makes it a floating plate (a canopy, a balcony, a roof on
posts) with visible ground underneath; `slab == 0` is a solid block.

Rendering is exact, not raymarched: a pixel's ray from the eye is, in
plan view, the segment from the nadir to that pixel's table point, with
height falling linearly along it, so each primitive contributes a closed
-form hit and the visible surface is the one with the smallest ray
parameter. There is no step count to tune and no stepping artefacts.
