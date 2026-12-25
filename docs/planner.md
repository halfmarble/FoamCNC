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
| `feed`, `plunge` | 600, 300 | cutting and plunge feed, mm/min |
| `stepdown` | 1.6 | most depth per pass, mm |
| `rpm` | 10000 | spindle speed (`M3 S`) |
| `overcut` | 0.3 | how far a through cut ends below Z0, mm |
| `tab_w`, `tab_h`, `tab_every` | 5, 2, 60 | tab length and height, and the furthest two tabs are apart along the contour, mm |
| `stickout` | 33 | bit tip to the bottom of the collet nut, mm |
| `nut_d`, `body_d`, `body_z` | 19, 52, 12 | collet nut diameter, spindle body diameter, body bottom above the nut's bottom, mm |
| `shoes` | false | the half-inch clamps carry slip-on shoes on the 6.35 mm sheets (taller clamps; see [fixture.md](fixture.md)) |
| `tipbolt` | true | tip-bolt clamps at every station, for both thicknesses; wins over `shoes`. Untick it for the quarter- and half-inch clamps (see [fixture.md](fixture.md)) |
| `tip_max` | 40 | the furthest a tip-bolt clamp's tip is slid in past its rail, mm; 12 keeps every one at 12 |
| `dry_speed` | 5 | the dry run: how many times `feed` it moves (2000 mm/min at most, or `feed` if that is higher) |
| `clear`, `clear_z` | 1, 3 | least gap kept from the fixture in plan view, and in height, mm |
| `climb` | false | false: conventional (clockwise round a pocket with an M3 spindle); true: climb |
| `spinup` | 3 | dwell after `M3`, seconds |

The page keeps these settings between visits (not the dry-run lift or the clamps not fitted) and says which ones it brought back; "back to the defaults" clears them.
`nut_d`, `body_d` and `body_z` are estimates; measure them on your own spindle. The settings panel also has a
"dry run" lift (see [safety.md](safety.md)), which raises both the cut and the dry run, and a list of clamp stations that are not fitted.

## Pockets and passes

For each pocket the cutter's path is the pocket outline shrunk by half the bit diameter (a Clipper2 offset, then
simplified), run in one direction (clockwise unless `climb`) and started where a fixed ray from the path's centroid
last leaves it (or just past a tab there). If the bit does not fit, or a neck narrower than the bit would split the pocket, the plan is refused
with that pocket named.

Pockets are cut in nearest-neighbour order starting from the datum corner.

Passes: the depth from the top (`T`) to `-overcut` is divided into equal passes, as few as keep each within
`stepdown`. Each pass plunges at the path's start at `plunge` feed and then cuts one loop at `feed`.

## Tabs

A tab is foam left standing so the freed piece is not loose against the bit. Where they go on each pocket:

- **Corners.** One tab beside every corner where the piece sticks out, on the longer of the corner's two sides, its middle 12 mm
  from the corner, or half way along a side shorter than 24 mm. It is beside the corner, not on it: a tab on a straight edge is
  easier to knife off clean. Two corners whose tabs would come within about 16 mm of each other share one, midway between them
  where both are on the same side. A corner is a turn of 45 degrees or more, sharp, or rounded to a radius of up to 10 mm
  on the path and at most 16 mm long there. Not found, so left to the even spacing: a rounded corner drawn in steps longer than
  about 2.5 mm, and a corner that runs straight into a round end or a tight arc.
- **Edges.** Between those, tabs are spread evenly, as many as keep them at most `tab_every` apart, centre to centre. One that
  would land on a corner is moved just off it where the spacing allows.
- **At least 3** per pocket, so that the piece cannot swing about two; 2 on a loop too short for three (under about 49 mm). A round
  pocket has no corners, so its tabs are evenly spaced.

Over a tab the cutter lifts to `tab_h` above Z0, along `tab_w + bit_d` of path (the bit's own width is added so the foam left is
`tab_w`; less where tabs are close together). Passes whose floor is at or above `tab_h` are cut straight through. `tab_h = 0` turns
tabs off. The bit goes down clear of the tabs: if one would lie over the path's start, the start is moved just past it.

If the tabs would leave under 1 mm of foam, the plan is refused and says what would help (a wider tab, `tab_h` of 0, fewer tabs).

## Clamps: clearance, parking and stops

The fixture's toe clamps and cam levers stand above the foam. For each pocket the planner tests the cutter against
every clamp bar, bolt head and cam lever, at the heights computed for this sheet's thickness and the `shoes` setting (with shoes on a 6.35 mm sheet the bar top is
19.1 mm, the shoe top 20.45 mm and the bolt head top 24.1 mm above the spoilboard, instead of 12.75 and 17.75 mm):

- the **bit** must stay `clear` (1 mm) from a clamp bar in plan view;
- the **collet nut**, whose bottom is at `-overcut + stickout`, must stay `clear_z` above anything it passes within
  `nut_d / 2 + clear` of;
- the **spindle body**, whose bottom is `body_z` above the nut's, is tested the same way with `body_d`.

When a clamp is in the way the plan **parks** it: the program stops before that pocket, lifts to the travel height, turns the
spindle off (`M5`) and pauses (`M0`), with a message saying which clamp to loosen and swing to lie along its rail,
and which way its toe points. The way is chosen so the swung bar clears every cam lever and every other bar by at
least 1 mm. After the pocket the program stops again so the clamp can be swung back and tightened; the spindle is turned
on again for the next pocket. The app shows each stop and waits for **C** (see the keys in the README).

A tip-bolt clamp does not swing: it is parked by taking out its fence bolt and lifting it off, and the stop messages say so.
Its bar is taken as 22 mm high, its fence bolt's head as 26.1 mm (both stand a little lower, as the bar leans back) and its grip bolt's head 27.7 mm on a 6.35 mm sheet and 29.5 mm on a
12.70 mm one.

The planner slides each tip-bolt clamp in as far as it can on that sheet: up to `tip_max`, the end of its slot or its heel
meeting the fence, with at least 3 mm to every pocket and cam lever. The plan, the checklist and the view give the reach of
each.

A conflict that parking cannot clear (a cam, or the bolt head of a clamp that swings) is refused before the run, as is a collet nut
that would not pass over the fixture's highest top with `clear_z` to spare while the head travels, or one whose bottom would go below
the top of the foam at full depth: the stick-out must be at least the sheet's thickness plus `overcut` (13 mm on a 12.70 mm sheet,
6.65 mm on a 6.35 mm one, at the default `overcut`). At that stick-out the nut runs level with the foam's nominal top, with nothing to spare
for a thicker or bowed sheet: use a longer stick-out if you can.

## Stick-out

The bit's stick-out below the collet nut sets how high the nut and body ride above the foam, so it decides how many
clamps must be parked or whether a sheet can be cut at all. Computed with the shipped fixture and otherwise default
settings (`node` driving `planSheet`, then counting `(@STOP` lines in the G-code):

| `stickout` | Result |
|---|---|
| 20 mm | C 14 stop lines, D 12, E 8, F 8, G 4, H 4, I 4; J and K refused (the collet nut would meet the cam lever at the back at X 275) |
| 27.5 mm | C 12 stop lines, D 10, E 8, F 6, G 4, H 2, I 4, J 6, K 12 (with `tip_max` 12: C 8, D 8, E 6, F 6, G 4, H 2, I 2, J 2, K 6) |
| 31 mm | C 12 stop lines, D 10, F 6, H 2; the 6.35 mm sheets none |
| 32.8 mm and more (default 33) | every sheet from C to K plans with no stops |
| 20 mm, `tipbolt` off | C 8 stop lines, D 8, F 6, H 2; E, G, I none; J and K refused |
| 23 mm, `tipbolt` off | every sheet plans with no stops; with `shoes`, from 24 mm |

The planner draws the bit `bit_d` wide all the way up to the nut. A bit with a thicker shank is wider above its cutting
length: a 3.175 mm bit with a 6.35 mm shank and 28.6 mm of cutting length still clears every clamp here, because at full
depth its shank starts 28.3 mm above the spoilboard, over every bar and beside the bolt heads that are higher.

This is the geometry of the model, not a cut. Measure your own stick-out and set it before planning.

A longer stick-out also sets the zero higher in the machine's Z travel, leaving less room above it.

## Travel: at the top, around everything

Every move that is not the cut is made as high as the machine goes, 1 mm under the top of the travel, and goes around every
clamp, bolt and cam, also where the bit is high enough to pass over them. No setting changes either. (Homing is the controller's own
move, straight across, and jogging is yours.) That holds for the
way from the zero corner (X-25 Y-25) to the first pocket, between pockets, and back to that corner at the end, in the cut and in the dry
run. The app reads the zero when a sheet is picked and works out the height from it, rounded down to 0.1 mm (with a lift, the lifted program's top is
the top of the travel). It is never less than 3 mm (`clear_z`) over the foam or the fence rails, whichever is higher: Z9.35 on a 6.35 mm sheet, Z15.7 on a
12.70 mm one. Each way keeps the bit the widest of 9, 7, 5 or 3 mm (or `clear`, if that is more) from the clamps, bolts and cams in plan that fits all along it, while the nut passes over them
(`web/route.js`: the shortest way over the corners of their boxes). A sheet picked before the zero is set is planned at Z32.5, and cannot be run.

A sheet needs that least height between the zero and the top of the travel, 1 mm under where homing finds its switch; with less it is refused. Three things follow:

- The cut and the dry run start and end at the zero corner, where the zero steps leave the head. There the bit goes straight down to Z0,
  at the `plunge` feed and with the spindle off: first for a second, to show that the zero is right, and last, where it stays. It is the one
  move besides the cut below the travel height. A bit too thick for the zero seat's bore (3.4 mm) stays up. The app refuses to start a run from
  anywhere else, as a first move from there could meet a clamp.
- A sheet that needs a clamp taken off at a stop is refused where the bit cannot be lifted over the clamps. At a stick-out of 32.8 mm or more
  no sheet does.
- **Home before the clamps are on, and after a run that was stopped take them off before homing again.** With little room the bit's
  tip can be lower than the clamps' bars and bolt heads (up to 29.5 mm) even at the top of the travel, and homing moves the head
  straight across the fixture. Under 20 mm it can meet the cams and their screws too, which stay on: look at the tip with the head at the top before every homing.

The moves between the pockets are rapids: the feed buttons do not slow them, **Space** stops them.

## G-code

`gcode(plan)` writes metric, absolute, work-coordinate G-code: a header comment, `G21 G90 G17 G94 G54`, a move to
the travel height, down to Z0 over the zero seat and up again, `M3 S<rpm>` and a dwell, then each pocket as a rapid to its start, a rapid to `T + 2`, and one plunge and
loop per pass. It ends with `M5`, the way back to the zero corner, 5 s for the
spindle to stop, the way down to Z0, `(@END)` and `M2`. Stops are an `(@STOP
kind: message)` comment followed by `M0`; the job streamer (`web/job.js`) reads those comments to know where it is.
`dryGcode(plan)` writes the dry run: the same ways at the travel height and the same clamp stops, but `M5` first
and no `M3`, and one loop per pocket at the travel height in place of the passes, at `dry_speed` times `feed` but no more than
2000 mm/min: a 2000 mm/min machine (`$110`, `$111`) would run no faster, and its feed override would seem dead.

`walk.js` reports the program's extent and a time estimate (from feeds and rapid rates, with no acceleration), which
the plan screen shows.
