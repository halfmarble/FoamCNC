# The clamping fixture

A foam sheet is cut as a blank of 354.0 x 201.6 mm. The fixture, screwed to the machine's spoilboard, puts every blank
in the same place and holds it down while the pockets are cut.

- A **fence** of 3D-printed rails surrounds the blank. It touches the blank, so there is no outer trim cut: blanks
  are knifed to size beforehand. The fence's inside is 356.5 x 204.1 mm (2.5 mm of slack), its rails are 15 mm wide
  and 6 mm tall.
- **Cam pushers** on the back and right rails press the blank into the front-left corner, the datum corner (X0 Y0 in
  the DXFs).
- **Toe clamps** swing over the blank's edge from the rails and press it down. There are ten clamp stations: four each
  on the front and back rails, one each on the left and right.
- A **zero finder** is built into the front-left corner piece.

The builder, `fixture/build_cnc_foam_fixture.py`, makes all of it; its header documents the frame and every
constant.

## What to print

The files in `fixture/stl/` are already in print pose.

| File | Count | Note |
|---|---|---|
| `Fence_corner_FL.stl` | 1 | the datum corner, with the zero finder's lug |
| `Fence_corner_FR.stl`, `Fence_corner_BL.stl`, `Fence_corner_BR.stl` | 1 each | the other corners |
| `Fence_front_1.stl`, `Fence_front_2.stl` | 1 each | front rail |
| `Fence_back_1.stl`, `Fence_back_2.stl` | 1 each | back rail |
| `Fence_left_1.stl`, `Fence_right_1.stl` | 1 each | side rails |
| `CamPusher.stl` | 3 | two on the back rail, one on the right |
| `Clamp_quarter_inch_M5x12.stl` | 10 | for the 6.35 mm sheets (E, G, I, J, K) |
| `Clamp_half_inch_M5x18.stl` | 10 | for the 12.70 mm sheets (C, D, F, H) |
| `Clamp_shoe_half_to_quarter.stl` | 10 | optional slip-on shoe that lets the half-inch clamp hold the 6.35 mm sheets |
| `Clamp_tipbolt_100mm.stl` | 8 | tip-bolt clamp for the front and back stations, with a scale for its reach; holds both sheet thicknesses (see below) |
| `Clamp_tipbolt_40mm.stl` | 2 | the same clamp, shorter, for the left and right stations |
| `Clamp_tipbolt_ball.stl` | 10 | the grip bolt's foot on the 6.35 mm sheets |
| `Clamp_tipbolt_pad.stl` | 10 | the grip bolt's loose foot on the 12.70 mm sheets |

`fixture/stl/plan.svg` is a top view to scale: the fence, clamps and cams, the zero seat, and the pockets of all 11
sheets.

**Print settings:** PETG, 4 walls, no supports. The nut traps open at the print bed and their roofs are bridged;
clamps print bar-down, shoes on their closed end and cams lever-down. Every fence piece fits in a 175 mm square, which the builder checks.

**Hardware.**

- 24 countersunk wood screws, #8 or M4, for the fence (the builder cuts 4.5 mm holes with a 90 degree countersink);
- 3 pan-head wood screws, #8 by 1-1/4 in, for the cam pivots;
- 10 M5 hex nuts, one in each nut trap under the rails;
- 10 M5x12 and 10 M5x18 socket-head bolts (with the tip-bolt clamps instead: 20 M5x18, 10 M5x10, and 20 more M5 nuts, 4.0 mm thick). The builder picks the bolt lengths so the tip stays above the spoilboard
  and checks that each bolt engages its nut by at least 2.5 mm (the tip-bolt clamps' fence bolts: 1.6 mm).

The builder assumes an MDF or wood spoilboard 17.5 mm thick.

## Assembly

1. Press an M5 nut into each hex trap on the underside of the fence pieces. A drop of glue keeps it from falling out
   while the piece is placed.
2. Join the ten fence pieces by their dovetails into one frame on the spoilboard. Place it so the whole pocketed
   area, from the zero seat to the far pocket edges, lies inside the machine's travel; the zero seat sits outside the
   datum corner, so this decides where the frame goes.
3. Square the front rail to the machine's X axis: lower the bit (spindle off) beside the front rail's inner face at
   one end, jog along X to the other end, and nudge the frame until the gap is the same at both ends. Screw down the
   front pieces first, then the rest.
4. Set each cam in its round notch on the back and right rails, column down, and drive its pivot screw until the cam
   still turns by hand.

To cut a sheet: turn each cam's lever along its rail, drop the knifed blank in and push it into the front-left
corner, turn the cams until each presses the blank, swing the clamps for the sheet's thickness over it square to
their rails, and tighten each bolt until the bar is level and no further. To load the next blank, loosen each bolt
about a turn and swing the clamps to lie along their rails. The cams take blanks from 1.0 mm undersize to 2.5 mm
oversize.

**Shoes (optional).** `Clamp_shoe_half_to_quarter.stl` slides over the toe of a half-inch clamp and puts a 6.35 mm pad
under its nose, so the half-inch clamp, with its M5x18 bolt unchanged, holds a 6.35 mm sheet with the same 0.6 mm
squeeze. Print one per station, standing on its closed end (the STL's print pose: no overhangs, the crush ribs
upright). Slide it on from the toe end until the toe seats against the shoe's end wall;
two 0.28 mm crush ribs (0.03 mm interference a side) are meant to hold it lightly enough to pull off by hand.
With shoes fitted the clamps stand taller than the
quarter-inch ones: bar top 19.1 mm, shoe top 20.45 mm and bolt head top 24.1 mm above the spoilboard (quarter-inch
clamps: 12.75 and 17.75), and the footprint is 8.35 mm a side instead of 7, with the toe reach 1.6 mm longer. Tick
`shoes` in Settings, and untick `tipbolt`, so the planner, simulator and 3D view use those heights; it has effect only on the 6.35 mm sheets.
With both unticked the app assumes the quarter-inch clamps and its clearance figures are wrong for shoes. A parked clamp with a
shoe overhangs the rail's inner face by 0.35 mm, 11.0 mm above the spoilboard (the shoe's sleeve).

**Tip-bolt clamps (the app's default, an alternative to all of the above).** One kind of clamp holds both sheet thicknesses. Its heel
stands on the spoilboard outside the fence, not on the rail, and the fence bolt (M5x18) runs in a slot. The heel is 10 mm
high at its back, lower than the tip, so the bar leans back, about 3 degrees on the 100 mm clamp and 9 on the 40 mm one. A
second bolt, the grip bolt, goes through a nut in the clamp's tip and presses the sheet. Two lengths: 100 mm on the front
and back rails, 40 mm on the left and right ones, where a longer tail would stand in the way of the gantry's wheels. They
print bar-down, the ball with its nut pocket down and the pad with its recess up, all without supports. The ball has a flat face, 7.8 mm
across, for the foam, and a 5.5 mm hole right through it for the grip bolt.

| Sheet | Grip bolt | Its foot | Top of its head |
|---|---|---|---|
| 12.70 mm | M5x10 | the loose pad | 29.5 mm |
| 6.35 mm | M5x18, its end 1.6 mm out of the ball | the ball | 27.7 mm |

Use these bolt lengths, they reach. A longer grip bolt's head stands
higher than the planner knows, by as much as it is longer: an M5x16 reaches 35.4 mm with the pad,
where the spindle can hit it. With the ball it is the bolt's end that sets it: every mm it stands out less than 1.6 mm puts the head 1 mm higher.
An older ball, closed at the bottom, takes an M5x12: an M5x18 in it stands 5.9 mm higher than the planner takes.
Screw it on until the bolt touches the pocket's floor and stop (turned harder, the bolt pushes the nut out); leave out step 4's turn back down, and turn the grip bolt about one turn in all. The bar's top is
at 22 mm at most and the fence bolt's head under 26.1 mm. The M5x18 fence bolt has 1.7 mm of thread in its nut with the tip at
12 mm on a 100 mm clamp, and more further in: tighten it gently. An M5x20 would stand on the spoilboard before it clamps,
on the 40 mm clamps and from about 23 mm of reach on the others; an M5x18 would past about 59 mm. A clamp with the older
15.1 mm heel stands level and takes an M5x20.

1. Press an M5 nut 4.0 mm thick (DIN 934) into the trap under each tip and into the pocket of each ball: six small ribs
   hold it, without glue. A stiff one can be drawn into the tip with a bolt and a washer (then take the washer off, it uses
   up the grip bolt's travel), and pushed into the ball with a bolt screwed flush into the nut.
2. Put the grip bolt through the tip. For a 6.35 mm sheet screw the ball on, its nut toward the bar, until the bolt's
   end stands 1.6 mm out of the flat face, two turns past flush. Three ribs in the hole rub on the thread, so that the ball turns with the
   bolt; the first time, press the ball up against the nut while the bolt starts into them, or it pushes the nut out. For a 12.70 mm sheet lay the pad on the foam under the bolt.
3. Set the clamp square to the rail and slide its tip in past the rail's inner face by the number the plan gives for that
   station and sheet, to 1 mm. Set each again for every sheet: a tip left where another sheet had it can stand in the cut.
   It is 12 to 40 mm, never less, or the foot comes too near the rail. Further in, the foot
   holds the foam nearer the pockets, but less of the fence bolt's pull reaches it (84 % at 12 mm, 53 % at 40 mm on a
   100 mm clamp) and the bar is stressed almost twice as much and bends about 3.5 times as far (calculated, not tested): snug the bolts, do not force them.
   The scale engraved in the clamp's top gives that number. **Read it at the fence bolt's head, never at the rail:** look
   straight down, and slide the clamp until the point of the head nearest the tip, carried square across to the ticks, stands
   at the number. Read at the rail's inner face instead, the tip would stand 3.75 mm too far in, where the bit can reach it.
   There is a tick every 2 mm along the whole slot, a long one at 12 and every 10 mm with its number across the slot; an odd number is
   halfway between two ticks, and the short tick before 12 on the 100 mm clamps is 10. Only part of the scale is for use: **12 to 16 on the 40 mm clamps, 12 to 40 on the 100 mm ones.** Past 16
   the 40 mm clamp's heel meets the fence.
   The scale is for an M5 socket head 8.5 mm wide with no washer under it. The grooves are 0.4 mm deep; a marker wiped over
   them makes them easier to read. They cost the bar up to about 16 % of its strength (calculated). On a level clamp without the
   scale, measure from the tip to that same point of the bolt's head: the plan's number plus 3.75 mm.
4. Turn the grip bolt up until the ball, or the pad under it, meets the bar, and no further: the bolt would draw back into the
   ball. With the ball, turn it one turn back down and check that the bolt's end still stands 1.6 mm out. Stand the heel on
   the board and press the tip down on the foam while you start the fence bolt, or it may not reach its nut; snug it. Then
   turn the grip bolt further, about one turn with the pad, about half a turn with the ball. The gap between ball and bar is
   then about 1.2 mm, and the head of its grip bolt stands about 1.1 mm over the bar (2.2 to 2.5 mm with the pad). The middle of the flat face sinks about 0.6 mm into the foam
   and the bolt's end 2.2 mm. The ball leans with the bar: on the 40 mm clamps the side of the flat toward the rail goes in 1.1 mm and
   the far side barely touches. If the ball stays still while the bolt turns, the ribs are too loose: turn the ball with
   the bolt by hand.

To free the sheet, take the fence bolt out and lift the clamp off; it does not swing, and slid back its ball meets the
rail. Do not back the grip bolt off first: a ball stuck in the foam can unscrew from it.

The heels need spoilboard outside the fence's outer faces: 74 mm at the front and back, 15 mm at the left and right, and
nothing that moves with the gantry may come that near. They must stand at the height of the board's surface: a strip laid
under a heel lifts the clamp, which pulls the fence bolt out of its nut (it holds by 1.7 mm at the least) and uses up the grip bolt's
travel (1.05 mm with the ball). A soft board, foam for one, can dent under them: let a hard piece in flush with its
surface. **Measure the lowest fixed part under the spindle carriage** (a screw head under its bottom plate, for
one) before a run: it does not rise with the spindle, and unlike the bit it is not taken around the clamps, so it must pass over the 29.5 mm bolt heads with 3 mm to spare,
32.5 mm above the spoilboard. The app cannot check this.

The app's defaults are for these clamps: `tipbolt` ticked (it wins over `shoes`) and a stick-out of
33 mm. They stand taller than the others: under 32.8 mm of stick-out, clamps must come off at stops ([planner.md](planner.md)).
For the quarter- and half-inch clamps untick `tipbolt`; a stick-out of 27.5 mm is then enough. **A stick-out of 33 mm takes a long enough bit:** its
shank should fill the collet's bore, 18 mm in an ER11 collet, so a bit about 50 mm long; the collet's maker says how much less
it accepts. A 38 mm bit is too short, only 5 mm of it would be held and it can come out: use a shorter stick-out and take
the clamps off at the stops. No sheet has been cut with them.

## The zero finder

A 30 x 30 mm lug on the front-left corner piece sits outside the corner. In it is a through bore of 3.4 mm diameter
(for a 3.175 mm bit) at X-25 Y-25 from the datum corner. The bore runs straight for 2 mm above the spoilboard and
then opens as a 45 degree cone to 11.4 mm diameter at the rail top. Four sight grooves point at the bore.

The zero is set there, with the spindle off and the machine homed first (key 2): the zero steps are refused until it is homed.

1. In the app's zero screen (key 1), lower the bit into the cone, jog until it slides into the bore, and press Enter.
   The app sends `G10 L20 P1 X-25 Y-25`, so the datum corner becomes X0 Y0 for every sheet.
2. Go on down the same bore until the bit touches the spoilboard, and press Enter. The app sets Z0 there, so a
   through cut ends just below Z0, and lifts to the top of the travel. The tip cannot be seen in the bore, so judge the touch by feel
   or sound.

If X and Y are already set, **Z** on the first zero screen goes straight to the second (after a bit change, jog back
to X-25 Y-25 first).

## What the builder checks, and what it cannot

A run checks that each piece is one valid solid, that the pieces tile the ring without overlap, that each exported
mesh is closed, that every clamp toe stays at least 2 mm from every pocket of all 11 sheets, that every cam lever
clears every clamp bar, for the tip-bolt clamps the same two gaps, that they and their feet stand clear of the fence with
their heels on the spoilboard and that both bolts engage their nuts, that the ball is open right through, has its flat face and reaches as far as the scale takes, and, for the shoe, that without its ribs it does not overlap the half-inch clamp and has its 0.25 mm gap to it, that its pad
bottom is where a quarter-inch clamp's nose sits, that it stays 1 mm clear of the rail top over the rail, that its
footprint stays at least 2 mm from every pocket of the 6.35 mm sheets (least 3.52 mm) and clears every cam lever by at
least 2 mm (least 2.65 mm), and prints `RESULT ok` (exit 0) or `RESULT FAIL` (exit 1).

**Not checked on a real machine:** the printed fixture has been mounted on the machine for the zero steps, dry runs and one
cut, but none of these has been measured: the fit clearances (0.15 mm on the dovetails, 0.3 mm on the nut traps, 0.4 mm on
the bolt holes, a 3.4 mm bore for a 3.175 mm bit), the 0.6 mm squeeze the clamps put on the foam, how square the
printed corner is.

**Clamps alone did not hold the foam in the one cut run so far:** the sheet lifted between them and climbed the bit
([safety.md](safety.md)). That was before the tip-bolt clamps, which no cut has tried yet. Put double-sided tape under the
sheet, and use a downcut bit: it presses the foam onto the spoilboard, where an upcut one lifts it between the clamps (both
are advice, not yet tried in a cut). The program leaves tabs on every pocket.

The shoe's press fit is unchecked. In one printed clamp and one printed ball the nuts pressed in and held, and the ball
turned with its bolt; no cut has tried them. Printers differ: print one clamp and one ball and press a nut into each before printing the rest.
Look at the ledge round the hole in the ball's pocket, which is printed over air, then screw an M5x18 through: the ball must turn with
the bolt. If it will not go through, drill the ribs out a little, to 5.5 mm at most. Print one corner, one cam, one clamp and one shoe first.

## Regenerating

The builder needs FreeCAD and must run with FreeCAD's bundled Python (`FreeCADCmd` ignores script files). On macOS:

```sh
/Applications/FreeCAD.app/Contents/Resources/bin/python fixture/build_cnc_foam_fixture.py
```

It reads the DXFs in `sheets/` and writes, with no argument:

- one STL per piece, `plan.svg` and `preview_*.stl` renders, to `fixture/stl/`;
- the coarse meshes the 3D view draws (`fence.stl`, `clamp_half.stl`, `clamp_half_shoe.stl`, `clamp_quarter.stl`, `clamp_tipbolt_*.stl`, `cam.stl`) and
  `builder.sha256`, to `web/rig/`.

With a folder as the argument the files go there, and the view meshes to its `rig/` subfolder.

After the builder's source changes, regenerate the constants the app reads. The page compares `builder_sha256` in
`web/fixture.json` with the hash of the builder file it fetches, and refuses to start when they differ:

```sh
python3 fixture/fixture_constants.py --json web/fixture.json
python3 fixture/fixture_constants.py --check web/fixture.json   # exit 1 if the JSON differs from the builder
```

`fixture_constants.py` uses only the Python standard library; it reads the builder's constants from its source and
does not run it.
