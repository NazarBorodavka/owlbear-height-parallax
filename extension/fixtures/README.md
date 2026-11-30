Trimmed copies of a real three-storey Dungeon Alchemist Universal VTT
export, kept as a regression fixture: the structure is byte-for-byte what
Dungeon Alchemist actually writes, with only the embedded artwork
replaced by a 1x1 JPEG so the files stay a few kilobytes instead of
1.5 MB each.

What they pinned down, all of which was guessed at before:

* `format` is **0.2**, not the 0.3 the published samples show.
* There is **no `objects_line_of_sight` key at all** - that is a
  Dungeondraft thing.
* `map_origin` is `{0, 0}` and `pixels_per_grid` is **150**, which
  happens to match Owlbear's default grid DPI.
* Every `line_of_sight` entry is a **two-point segment**, not a polyline,
  and a whole floor has 15-17 of them - comfortably inside the parallax
  shader's budget, which had been assumed to be the binding constraint.
* **Portals never coincide with a wall segment.** Dungeon Alchemist
  leaves a gap in the walls where a door goes, so an import that ignores
  portals leaves every doorway permanently open.
* Light colours are `AARRGGBB` with mixed case (`ffFFEBBF`).
* The top storey has **no walls, doors or lights at all** - a roof is
  artwork only, and must not be treated as a failed export.
