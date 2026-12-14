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

`fixture/stl/plan.svg` is a top view to scale: the fence, clamps and cams, the zero seat, and the pockets of all 11
sheets.

**Print settings:** PETG, 4 walls, no supports. The nut traps open at the print bed and their roofs are bridged;
clamps print bar-down and cams lever-down. Every fence piece fits in a 175 mm square, which the builder checks.

**Hardware.**

- 24 countersunk wood screws, #8 or M4, for the fence (the builder cuts 4.5 mm holes with a 90 degree countersink);
- 3 pan-head wood screws, #8 by 1-1/4 in, for the cam pivots;
- 10 M5 hex nuts, one in each nut trap under the rails;
- 10 M5x12 and 10 M5x18 socket-head bolts. The builder picks the bolt lengths so the tip stays above the spoilboard
  and checks that each bolt engages its nut by at least 2.5 mm.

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

## The zero finder

A 30 x 30 mm lug on the front-left corner piece sits outside the corner. In it is a through bore of 3.4 mm diameter
(for a 3.175 mm bit) at X-25 Y-25 from the datum corner. The bore runs straight for 2 mm above the spoilboard and
then opens as a 45 degree cone to 11.4 mm diameter at the rail top. Four sight grooves point at the bore.

The zero is set there, with the spindle off and the machine homed first (key 2): the zero steps are refused until it is homed.

1. In the app's zero screen (key 1), lower the bit into the cone, jog until it slides into the bore, and press Enter.
   The app sends `G10 L20 P1 X-25 Y-25`, so the datum corner becomes X0 Y0 for every sheet.
2. Go on down the same bore until the bit touches the spoilboard, and press Enter. The app sets Z0 there, so a
   through cut ends just below Z0, and lifts to Z10. The tip cannot be seen in the bore, so judge the touch by feel
   or sound.

If X and Y are already set, **Z** on the first zero screen goes straight to the second (after a bit change, jog back
to X-25 Y-25 first).

## What the builder checks, and what it cannot

A run checks that each piece is one valid solid, that the pieces tile the ring without overlap, that each exported
mesh is closed, that every clamp toe stays at least 2 mm from every pocket of all 11 sheets, that every cam lever
clears every clamp bar, and prints `RESULT ok` (exit 0) or `RESULT FAIL` (exit 1).

**Not checked on a real machine:** the fit clearances (0.15 mm on the dovetails, 0.3 mm on the nut traps, 0.4 mm on
the bolt holes, a 3.4 mm bore for a 3.175 mm bit), the 0.6 mm squeeze the clamps put on the foam, how square the
printed corner is, and whether clamps alone hold the foam against a 1-flute upcut bit. The program therefore
leaves tabs on every pocket. Print one corner, one cam and one clamp first.

## Regenerating

The builder needs FreeCAD and must run with FreeCAD's bundled Python (`FreeCADCmd` ignores script files). On macOS:

```sh
/Applications/FreeCAD.app/Contents/Resources/bin/python fixture/build_cnc_foam_fixture.py
```

It reads the DXFs in `sheets/` and writes, with no argument:

- one STL per piece, `plan.svg` and `preview_*.stl` renders, to `fixture/stl/`;
- the coarse meshes the 3D view draws (`fence.stl`, `clamp_half.stl`, `clamp_quarter.stl`, `cam.stl`) and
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
