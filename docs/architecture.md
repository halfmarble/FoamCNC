# Architecture

FoamCNC is static files: `web/index.html`, ES modules, an import map for `three`, and two vendored libraries in
`web/vendor/`. There is no bundler and no server code. All modules except `view3d.js` and `machine3d.js` (which need
three.js) are plain JavaScript with no DOM, so the tests run them under node.

## Module map

**Link to the controller**

- `config.js`: the park switch, `PARK`.
- `webserial.js`: `makeTransport`, the one place a connection is made. It returns the simulator while `PARK` is true,
  otherwise a Web Serial transport (`WebSerialTransport`) for a CH340-bridge port.
- `sim.js`: `SimGrbl`, the simulated GRBL 1.1h controller (see [simulator.md](simulator.md)).
- `grbl.js`: `Grbl`, the link to any transport. Character-counting send against the controller's buffer, status
  parsing, `command()` with its wait for `ok` or an error, `connect()` (reads `$I` and `$$`), and `g54()`. Observers
  (`observe`) let other code watch status reports and sent and received lines without being able to write.

**Planning**

- `dxf.js`: reads the closed polylines of an R12 DXF and parses sheet file names.
- `geom.js`: planar geometry: polygon offset (through Clipper2, with a fix for an offset bug in clipper2-js 1.2.4
  applied at import time), simplification, path length and distance, circle polygons.
- `fixture.js`: the fixture's geometry from `fixture.json`: rail points, clamp bars, bolt heads, cam sweeps, the
  heights of each above Z0, and which way a clamp can be swung aside.
- `cam.js`: the planner (see [planner.md](planner.md)): `DEFAULTS`, `planSheet`, pass depths, tabs, clamp conflicts.
- `route.js`: the ways round the clamps and cams, at the top of the travel.
- `gcode.js`: number formatting and `gcode(plan)`, the program for one sheet.
- `walk.js`: walks a program into positions and times, and writes the plan screen's description.
- `heightmap.js`: a 2.5D model of the blank's height, cut by a walked program.

**Running a job**

- `job.js`: `Job` streams a program to the link with its stops, hold and abort; `preflight` lists what forbids a
  run; `checklist` is the pre-run list.
- `session.js`: `Session`, the app's state machine (screens menu, home, zero, plan, check, run, end). Buttons and keys
  become actions; the session guards each against the controller's state, owns the settings, and handles the page
  being hidden, frozen or closed.

**The 3D picture**

- `twin.js`: the twin, what the view draws, built from what the link reports and what the app does. It never writes
  to the link. It tracks the head, zeros, the fixture's clamp poses, the blank's cuts and warnings.
- `viewmodel.js`: what the view shows, without three.js: the program cursor that cuts the height map, fixture solids,
  toolpath by pass, the red route (a tube over the foam, a band on it), how much of both the bit has run, stop points, the travel box.
- `machine.js`: the machine as a list of simple, approximate solids.
- `rig.js`: which mesh in `web/rig/` goes where, from `fixture.json`.
- `view3d.js`: the three.js scene. `machine3d.js` turns `machine.js`'s solids into three.js objects.

**The page**

- `app.js`: the page. It loads `fixture.json`, the sheet list and the DXFs, checks that the fixture JSON matches the
  builder, builds the `Session`, the `Twin` and the view, maps keys and buttons to actions, and runs the clock.
- `index.html`, `app.css`: the markup and styles.

Data files: `fixture.json` (the fixture's constants and the builder's hash), `sheets.json` (the sheet file list),
`rig/*.stl` (the view meshes). Development pages `dev/machine.html`, `dev/twin.html` and `dev/view.html` show the
machine drawing, the twin and the view on their own.

## Data flow

```
 DXF text --dxf.js--> polylines --cam.js (geom.js, fixture.js)--> plan --gcode.js--> program lines
                                                                       |
 keys, buttons --app.js--> session.js ---- job.js streams lines -------+
                               |                  |
                               |           grbl.js (the link)
                               |                  |
                               |      webserial.js: SimGrbl, or a serial port
                               |                  |
                               +-- events --> twin.js <-- observers: status reports, lines sent and received
                                                  |
                                    viewmodel.js, heightmap.js
                                                  |
                                  view3d.js (with machine.js, rig.js, machine3d.js)
```

The session tells the twin what it did (a sheet was planned, a job started, a stop was confirmed); the link tells the
twin what the machine reported. The twin draws the head from the controller's reports; while homing, when no reports
arrive, it draws an estimate and marks it as one.

## The clock

The link's clock is a wall clock whose sleeps are woken by ticks (every 20 ms) from a dedicated Worker, because a
page's own timers slow down when it is in the background. The simulator is advanced from the same ticks, by wall time
multiplied by the sim speed. Each tick also drives `session.tick()`, which feeds the job and polls the controller.
The page's drawing runs on animation frames; the twin's queue is also emptied from the tick, so it does not grow
while the page is hidden.
