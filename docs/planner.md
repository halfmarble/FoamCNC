# The planner: from a DXF to a cut plan

`web/cam.js` plans the cuts for one sheet, `web/gcode.js` turns the plan into G-code, and `web/walk.js` reads a
program back to describe it. The planner needs the fixture's constants (`web/fixture.json`) because the clamps and
cams on the fixture decide what the cutter can reach.

## Input

A sheet is a DXF in `sheets/`, named `layer-<n>-<letter>-<thickness>mm.dxf`. `web/dxf.js` reads the closed
POLYLINEs of an R12 file. The first polyline is the blank's outer edge and is never cut: the fixture's fence touches
the blank, so there is no trim cut. Each later polyline is a pocket to cut out. A sheet with no pocket (A and B) is
refused with "it needs no CNC".

The frame: X0 Y0 is the fixture's datum corner (the blank's front-left corner, the DXF origin), Z0 is the top of the
spoilboard. The foam is therefore `T` thick above Z0, `T` being 6.35 or 12.70 mm.

## Settings

Every setting is in the page's Settings panel; the names below are the keys (`DEFAULTS` in `web/cam.js`).

| Key | Default | Meaning |
|---|---|---|
| `bit_d` | 3.175 | bit diameter, mm |
| `feed`, `plunge` | 1200, 300 | cutting and plunge feed, mm/min |
| `stepdown` | 3.2 | most depth per pass, mm |
| `rpm` | 10000 | spindle speed (`M3 S`) |
| `overcut` | 0.3 | how far a through cut ends below Z0, mm |
| `safe_z` | 30 | clearance height above Z0, mm |
| `tab_w`, `tab_h`, `tab_every` | 5, 2, 90 | tab length and height, and one tab per this much contour, mm |
| `stickout` | 20 | bit tip to the bottom of the collet nut, mm |
| `nut_d`, `body_d`, `body_z` | 22, 52, 12 | collet nut diameter, spindle body diameter, body bottom above the nut's bottom, mm |
| `clear`, `clear_z` | 1, 3 | least gap kept from the fixture in plan view, and in height, mm |
| `climb` | false | false: conventional (clockwise round a pocket with an M3 spindle); true: climb |
| `spinup` | 3 | dwell after `M3`, seconds |

`nut_d`, `body_d` and `body_z` are estimates; measure them on your own spindle. The settings panel also has a
"dry run" lift (see [safety.md](safety.md)) and a list of clamp stations that are not fitted.

## Pockets and passes

For each pocket the cutter's path is the pocket outline shrunk by half the bit diameter (a Clipper2 offset, then
simplified), run in one direction (clockwise unless `climb`) and started where a fixed ray from the path's centroid
last leaves it. If the bit does not fit, or a neck narrower than the bit would split the pocket, the plan is refused
with that pocket named.

Pockets are cut in nearest-neighbour order starting from the datum corner.

Passes: the depth from the top (`T`) to `-overcut` is divided into equal passes, as few as keep each within
`stepdown`. Each pass plunges at the path's start at `plunge` feed and then cuts one loop at `feed`.

## Tabs

A tab is foam left standing so the freed piece is not loose against the bit. Each pocket gets
`max(2, ceil(path length / tab_every))` tabs, evenly spaced and none at the start point. Over a tab the cutter lifts to
`tab_h` above Z0, along `tab_w + bit_d` of path (the bit's own width is added so the foam left is `tab_w`). Passes
whose floor is at or above `tab_h` are cut straight through. `tab_h = 0` turns tabs off.

If tabs on a short loop would leave under 1 mm of foam, the plan is refused and says what would help (a wider
tab, `tab_h` of 0, fewer tabs).

## Clamps: clearance, parking and stops

The fixture's toe clamps and cam levers stand above the foam. For each pocket the planner tests the cutter against
every clamp bar, bolt head and cam lever, at the heights computed for this sheet's thickness:

- the **bit** must stay `clear` (1 mm) from a clamp bar in plan view;
- the **collet nut**, whose bottom is at `-overcut + stickout`, must stay `clear_z` above anything it passes within
  `nut_d / 2 + clear` of;
- the **spindle body**, whose bottom is `body_z` above the nut's, is tested the same way with `body_d`.

When a clamp is in the way the plan **parks** it: the program stops before that pocket, lifts to `safe_z`, turns the
spindle off (`M5`) and pauses (`M0`), with a message saying which clamp to loosen and swing to lie along its rail,
and which way its toe points. The way is chosen so the swung bar clears every cam lever and every other bar by at
least 1 mm. After the pocket the program stops again so the clamp can be swung back and tightened; the spindle is turned
on again for the next pocket. The app shows each stop and waits for **C** (see the keys in the README).

A conflict that parking cannot clear, a bolt head or a cam, is refused before the run, as is a `safe_z` below the
highest thing on the fixture plus `clear_z`.

## Stick-out

The bit's stick-out below the collet nut sets how high the nut and body ride above the foam, so it decides how many
clamps must be parked or whether a sheet can be cut at all. Computed with the shipped fixture and otherwise default
settings (`node` driving `planSheet`, then counting `(@STOP` lines in the G-code):

| `stickout` | Result |
|---|---|
| 20 mm | C 10 stop lines, D 10, F 6, H 2; E, G, I none; J and K refused (the collet nut would meet the cam lever at the back at X 275) |
| 23 mm | every sheet from C to K plans with no stops |

This is the geometry of the model, not a cut. Measure your own stick-out and set it before planning.

## G-code

`gcode(plan)` writes metric, absolute, work-coordinate G-code: a header comment, `G21 G90 G17 G94 G54`, a move to
`safe_z`, `M3 S<rpm>` and a dwell, then each pocket as a rapid to its start, a rapid to `T + 2`, and one plunge and
loop per pass. It ends with `M5`, a move to the back middle of the fixture, `(@END)` and `M2`. Stops are an `(@STOP
kind: message)` comment followed by `M0`; the job streamer (`web/job.js`) reads those comments to know where it is.
`walk.js` reports the program's extent and a time estimate (from feeds and rapid rates, with no acceleration), which
the plan screen shows.
