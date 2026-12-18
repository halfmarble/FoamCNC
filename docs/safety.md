# Safety

A CNC router can hurt people and wreck a machine. This software has only ever run against its simulator. Read this
before you point it at a real controller, and treat every default (feed, rpm, stick-out, nut and body sizes) as a
starting guess for your own machine, not a checked value.

## The park switch

`web/config.js` exports `PARK = true`, the hosted build's setting. While it is true, and the page does not ask for the
real controller:

- `makeTransport` in `web/webserial.js`, the one place a connection is made, returns only the simulator;
- the app never reads `navigator.serial`: no `requestPort`, no `getPorts`, no connect listener, so a port the browser
  was granted earlier cannot be reached either.

The real controller is reached only from a working copy that has `web/local.js` (gitignored; it exports
`REAL_CNC_TOGGLE = true`; `web/serve-cnc.sh` checks for it, serves the app and, on macOS, opens it in Chrome). Then the header shows a "Connect CNC (over USB)" button. The page stays on the simulator
until that button is pressed and its confirmation accepted. "Disconnect CNC" reloads the page, and is refused while a job, the spindle test, a moving machine or a command still running (homing included) holds the link; the page says why. The bundle script leaves that
file out, and aborts if it finds it. The page asks the browser for a serial port and offers only
devices with the USB vendor and product IDs of a CH340 USB-serial bridge (1A86:7523), common on GRBL boards; for
another bridge, change `CH340` in `web/webserial.js`. The link runs at 115200 baud.

## Before a first real cut

Do these in order, and stop at the first thing that does not look right.

1. **Read the controller only.** Connect and look; do not home, jog or run. The app reads `$I`, `$$` and the status
   report on connecting. In the browser console, `foamcnc.session.g.settings` holds the `$` settings it read
   (`$20`, `$110`-`$112`, `$130`-`$132`), `foamcnc.session.g.info` the other lines, and the header shows the state.
   Check that the version, the travel, the soft-limit setting (`$20=1`) and the homing settings are what you expect.
   "Show the machine's travel" in the Settings panel draws the travel box the controller reported.
2. **Close other senders.** Only one program may hold the serial port, and opening it can reset the controller. The
   app also takes a lock so only one tab of itself holds the connection.
3. **Home with the area clear.** The app asks before sending `$H` (key 2); the head moves as soon as you confirm.
4. **Set the zero and check it** on the fixture's zero seat before any run.
5. **Dry run in the air.** In the Settings panel, set "dry run: lift all Z by, mm" to a height that clears the foam
   and the fixture (clamp bars stand about 12.8 mm above Z0 on the 6.35 mm sheets and 19.1 mm on the 12.70 mm
   ones, bolt heads 5 mm higher, cam levers 17 mm), then run a small sheet. Every Z word in the program is raised by that amount, and a banner reads `DRY RUN: cutting N mm in the
   air`. **The spindle is still switched on** by the program's `M3`: keep clear, and switch it off by hand if it
   does not stop. Only then cut real foam, starting with one of the 6.35 mm sheets.
6. **Measure your stick-out, collet nut and spindle body** and enter them. They decide which clamps are parked and
   whether the nut clears the fixture ([planner.md](planner.md)).

The app also refuses to start a run unless the controller is `Idle`, was homed in this session, has soft limits on
(`$20=1`), has a G54 zero other than 0,0,0, and the program's whole extent lies inside the travel. The checklist asks
you to confirm the clamps, bit, zeros, spindle and protective gear, with the e-stop within reach.

## E-stop

**The STOP button and the `A` key are not an e-stop.** They send a feed hold, wait for the motion to stop, then a soft
reset, which switches the spindle off through the controller. If the link has failed, or the controller does not
answer, none of that gets through. Keep the machine's own emergency stop, or its power switch, within reach for the
whole cut, and use it whenever the machine does something you did not expect. A line that the controller refuses
(`error:N`) ends the run and sends the same hold and reset; so does 3 seconds without a status report while
running. An alarm ends the run too, but the app sends nothing more then. If the spindle still turns after any of these, use the e-stop.

## A hidden tab

Browsers slow or pause the timers of a tab that is not visible, and the app depends on timers to stream the program.
So:

- **When the page is hidden while a job is running, the app sends a feed hold at once** (from the visibility event, not
  a timer). Only a running job is held; a job already finishing its moves before a clamp stop goes on to that stop.
- **If it stays hidden for 30 seconds while held, the app also sends the spindle-stop override** (`0x9E`), if the
  spindle is on and the controller is reporting. A browser may stall the page's timers, so the 30 seconds can arrive
  late by as long as the stall.
- When the page is visible again the run stays held. **Space** restarts the spindle if the app stopped it, waits for
  it to be reported turning and for the spin-up dwell, and then resumes.
- The page asks the browser for a screen wake lock while a job is active. The browser drops it when the page is
  hidden, so do not rely on it; keep the display awake yourself (on macOS, `caffeinate -d` in a terminal), and keep
  the window in front for the whole cut.
- Closing, reloading or freezing the tab during a run sends a hold and reset on a best-effort basis; the page asks
  for confirmation before leaving. If the page goes anyway the reset may not arrive and the spindle may stay on:
  use the e-stop.
- Do not run builds, test suites or other heavy work on the computer during a cut. A busy computer can pause the
  page's timers.

## Not checked on a real machine

The planner's clearances, the fixture's fits, the simulator's behaviour, the hidden-tab timings and the spindle-stop
override have all been exercised only in software. The simulator is written from GRBL 1.1h documentation
([simulator.md](simulator.md)). The software is provided as is, under the MIT license, with no warranty.
