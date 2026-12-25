# FoamCNC

A browser CAM planner, GRBL sender and 3D simulator for cutting pocketed foam sheets on a desktop CNC router, with a
3D-printable clamping fixture that holds each sheet in the same place.

**Try it in your browser: <https://halfmarble.github.io/FoamCNC/web/>** (the simulator; use Chrome or Edge). Press
**3** to home and set the zero, **E** to plan sheet E, then **R** and answer the checklist with **Y**. At the default
sim speed of 5x that cut takes about 3 minutes; pick 20x or 50x in the sim speed list in the header.
With a shorter bit stick-out, set under Settings (below 32.8 mm with the default tip-bolt clamps), some sheets stop to take clamps off or refuse to plan; the page says which.

![A tour of the app in the simulator: the sheet list while it homes, the plan for sheet E, the pre-run checklist, then the 3D run of the sheet's seven pockets at 50x to the done message](docs/images/demo.gif)

It reads a DXF of pockets, plans the cuts (passes, tabs, which clamps have to be swung aside), writes the G-code,
and sends it to a GRBL 1.1 controller with a pre-run checklist, pause, feed override and abort. A 3D view shows the
machine, the fixture, the toolpath and the foam being cut; the gantry and spindle turn see-through while they stand
between you and the board. No build step and no server code: static files, ES modules and two vendored libraries.

## Simulator only

`web/config.js` sets `PARK = true`. While it is true the hosted app builds only the simulated controller (`web/sim.js`) and
never reads or touches Web Serial: no port is requested, listed or opened. The sender for a real GRBL controller is in the
same code and is covered by tests against stubs. It reaches a real machine only from a working copy that adds `web/local.js`
(see [docs/safety.md](docs/safety.md)), which shows a "Connect CNC (over USB)" button in the header. Read that file before connecting.
The real-controller path has been run on a machine by the maintainers; the simulator is the default.

## Run it locally

```sh
web/serve.sh            # then open http://localhost:8765/web/ in Chrome
web/serve.sh 9000       # another port
web/serve-cnc.sh        # for a real controller: checks web/local.js, serves, opens Chrome (macOS)
```

It needs `python3`. Use Chrome or Edge: Web Serial exists only in those, and the page uses ES modules and an import
map, so a `file://` page cannot load it.

Do not use `python3 -m http.server`. It listens with a queue of 5 pending connections, a cold load of the page asks for
about 30 files at once, and some of those connections were reset, so the page never started. `web/serve.sh` serves the
repo root with a threaded server and a longer queue, binds to 127.0.0.1, and sends `Cache-Control: no-cache` so a
changed module is never run beside an old cached one.

## A 60-second tour

1. Open the page. It connects to the simulator by itself; the header reads `SIMULATOR`. If the link
   is lost, the Connect button comes back.
2. Press **3**. The simulator homes, places the fixture and sets both zeros, as you would by hand with keys 2 and 1
   (the button is offered only on the simulator).
3. Pick a sheet with its letter key, for example **E** (6.35 mm, 7 pockets). The plan screen lists the passes, tabs,
   clamp stops and the time estimate; the 3D view shows the sheet's name in its bottom right corner and, always, over each tip-bolt
   clamp, the number to slide it to (with no sheet loaded, the last sheet's, or 12 mm, the least, before the first). (At the default bit stick-out of 33 mm no sheet stops; at 20 mm, set as
   `stickout` in the Settings panel, sheets C to I stop to take clamps off and J and K are refused.)
4. Press **D** for a dry run: spindle off, the bit goes down to Z0 in the zero corner, then the head traces every pocket as high as the machine goes, along the red tube the view draws around the clamps, so you can watch
   it move past the clamps (in the cut the nut and the spindle ride lower than that). Or press **R** to cut: then the view draws the path as the bit goes. The app checks the controller (idle, homed, soft limits on, the zero inside the travel, the head at the zero corner), then asks an
   8-item checklist, one window per item; answer each with **Y**. The spindle item has **P** to test the spindle. After
   the first real cut (not a dry run), cuts in the same page ask only the clamp item (a dry run also asks that the
   spindle is off and hands are clear), with the clamps the sheet moves
   out lit in the 3D view.
5. The run starts. The progress bar, the 3D view and the readout follow the simulated machine. **Space** pauses and
   resumes, **+** and **-** change the feed override, **A** or the STOP button aborts. The "sim speed" list in the
   header runs the simulator at 1x to 50x. At each clamp stop a window names the clamps, lit in the 3D view: swing them
   out of the cutter's way or take them off, as it says (or, after the pocket, put them back square and tightened), then press **C**.
6. A run ends with the bit down at Z0 in the zero corner. **Esc** goes back to the menu. The cuts stay on the blank in the 3D view; after a whole
   cut the next run starts on a new blank, and so does another sheet.

## Keys

Every key the page handles, by screen. A button on the page exists for each. Keys with Ctrl, Cmd or Alt are ignored,
keys typed into a number field are not taken as commands, and a held key repeats only when jogging.

| Screen | Key | Action |
|---|---|---|
| Menu | 1 | set the zero (two guided steps; home first, key 2: the steps are refused until then) |
| Menu | 2 | home (`$H`); asks first |
| Menu | 3 | simulator only: home and set the zero |
| Any screen | u | unlock (`$X`, after a reset if a limit alarm locked the controller), in Alarm only: jogging needs it (the header's Clear (unlock) button does the same) |
| Menu, Plan | 4 | park the head at the back, 5 mm short of the end of the Y travel, out of the way: straight up first, then around the clamps (homed and zeroed only) |
| Menu, Plan | 5 | bring the head back to the zero corner the same way, at the top of the travel |
| Menu | B to K | pick that sheet (A and B have no pockets and need no CNC) |
| Menu | A, Esc | abort |
| Home question | Y / N | home now / cancel |
| Home question | Esc, A | back, abort |
| Zero | arrow keys | jog X and Y (left and right: X; up and down: Y) |
| Zero | PgUp or ], PgDn or [ | jog Z up, down |
| Zero | 1, 2, 3 | jog step 0.1, 1, 10 mm |
| Zero | Enter | confirm: step 1 sets X and Y at the zero seat, step 2 sets Z0 and lifts to the top of the travel. Ignored for 0.4 s after step 2 comes up, so a double press sets X and Y only |
| Zero | Z | after X and Y are set, go straight to setting Z0 only |
| Zero | Esc, A | back, abort |
| Plan | R | run the checks, then the checklist |
| Plan | D | dry run: the same checks and checklist, then the pockets traced in the air with the spindle off |
| Plan | Esc, A | back, abort |
| Checklist | Y | the item is true; the last Y starts the run. Ignored for 0.4 s after an item comes up, so a double press answers one item |
| Checklist | N, Esc | stop the checklist |
| Checklist | P | spindle test on or off (offered at the spindle item) |
| Checklist | A | abort |
| Run and end | Space | pause (feed hold) and resume |
| Run and end | C | continue after a clamp stop |
| Run | + or =, -, 0 | feed override +10%, -10%, 100%; every run starts at 100% |
| Run and end | A | abort |
| Run and end | L | after an error or abort, lift Z to the top of travel |
| Run and end | Esc | back to the menu once the job is over |

The STOP button in the header is a feed hold followed by a reset. It is not an e-stop.

## The sheets

`sheets/` holds 11 shipping-box insert layouts for the SteadyHandTool kit, one DXF each (R12 format). In every file
the first polyline is the blank's outer edge; each further closed polyline is a pocket. The file name carries the
layer number, the letter and the foam thickness: `layer-<n>-<letter>-<thickness>.dxf`.

| Letter | File | Thickness | Pockets |
|---|---|---|---|
| A | `layer-1-A-12.70mm.dxf` | 12.70 mm | none (no CNC) |
| B | `layer-2-B-12.70mm.dxf` | 12.70 mm | none (no CNC) |
| C | `layer-3-C-12.70mm.dxf` | 12.70 mm | 9 |
| D | `layer-4-D-12.70mm.dxf` | 12.70 mm | 8 |
| E | `layer-5-E-6.35mm.dxf` | 6.35 mm | 7 |
| F | `layer-6-F-12.70mm.dxf` | 12.70 mm | 6 |
| G | `layer-7-G-6.35mm.dxf` | 6.35 mm | 5 |
| H | `layer-8-H-12.70mm.dxf` | 12.70 mm | 3 |
| I | `layer-9-I-6.35mm.dxf` | 6.35 mm | 3 |
| J | `layer-10-J-6.35mm.dxf` | 6.35 mm | 3 |
| K | `layer-11-K-6.35mm.dxf` | 6.35 mm | 7 |

The pocket counts are the number of polylines in each file after the first. The sheets are cut from a blank of
354.0 x 201.6 mm pushed into the fixture's front-left corner.

## The fixture

`fixture/` holds the printable clamping fixture: a fence ring in ten pieces, three cam pushers and toe clamps in two
heights (ten of each), an optional slip-on shoe that lets the taller clamp hold the thin sheets, and tip-bolt clamps that hold both
thicknesses (the app's default), with a zero finder built into the front-left corner. See [docs/fixture.md](docs/fixture.md).

## Tests

```sh
node web/test/run.mjs         # from the repo root; add -v to list every check
```

It needs `node`. One check runs `python3 fixture/fixture_constants.py --check` and is reported as SKIP when `python3`
is not installed. Every other check runs without a browser, a controller or a network.

## Documentation

- [docs/simulator.md](docs/simulator.md): the simulated GRBL controller.
- [docs/planner.md](docs/planner.md): how a sheet becomes a cut plan.
- [docs/fixture.md](docs/fixture.md): the printed fixture, assembly and regenerating it.
- [docs/architecture.md](docs/architecture.md): module map and data flow.
- [docs/safety.md](docs/safety.md): before the first real cut.

## License

MIT, Copyright (c) 2026 Halfmarble LLC. See `LICENSE`. Third-party code is listed in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
