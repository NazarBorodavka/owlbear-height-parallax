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
| `extension/` | the extension itself: panel, save format, context menu, visibility rule, DA import |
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
4. **Import a Dungeon Alchemist map**: export your map as Universal VTT
   with *every floor*, drop the image on the scene, select it, then choose
   all the `.dd2vtt` files at once. Each floor becomes a layer with its
   walls.
5. **Viewpoint & projector**: leave it on *"A projector client following
   this view (Sync View)"*. With Sync View on, the projected area is
   simply this view and there is nothing to calibrate; with it off, the
   panel says so and falls back to where the projector was parked. Set
   the projector height and your measured grid cell size, which together
   decide how tall a layer can usefully be.

Everything is operated from the laptop — the projector client has no
usable UI, and it does not need one: layer visibility and (later) the
parallax effect are scene state, so they reach the table on their own.

**What is deliberately not there yet:** no parallax. The 3D effect lives
only in the Phase 0 spike until Phase 0 has been validated on real
hardware — see below. Lights are parsed from a DA import but not created
yet (Phase 5). Walls are native Owlbear walls, so they do something only
for a vision system that reads those.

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
