# Safety

A CNC router can hurt people and wreck a machine. On a real machine this software has connected, jogged, homed,
taken both zero steps (X and Y, then Z), made dry runs and run one cut. **That cut failed: the sheet lifted between the
clamps and climbed the bit.** In one dry run the bit struck a clamp that stood too far in. No cut has been finished there;
every other one has run against the simulator. Read this before you point it at a real controller, and treat every default
(feed, rpm, stick-out, nut and body sizes) as a starting guess for your own machine, not a checked value.

## The park switch

`web/config.js` exports `PARK = true`, the hosted build's setting. While it is true, and the page does not ask for the
real controller:

- `makeTransport` in `web/webserial.js`, the one place a connection is made, returns only the simulator;
- the app never reads `navigator.serial`: no `requestPort`, no `getPorts`, no connect listener, so a port the browser
  was granted earlier cannot be reached either.

The real controller is reached only from a working copy that has `web/local.js` (gitignored; it exports
`REAL_CNC_TOGGLE = true`; `web/serve-cnc.sh` checks for it, serves the app and, on macOS, opens it in Chrome). Then the header shows a "Connect CNC (over USB)" button. The page stays on the simulator
until that button is pressed and its confirmation accepted. "Disconnect CNC" reloads the page, and is refused while a job, the spindle test, a stop that the controller did not answer, a moving machine or a command still running (homing included) holds the link; the page says why. The bundle script leaves that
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
3. **Home with the area clear.** The app asks before sending `$H` (key 2); the head moves as soon as you confirm: up, then straight
   across the fixture. If the bit's tip at the top is not higher than the clamps, their bolts and the cams, take off what it could meet first.
4. **Set the zero and check it** on the fixture's zero seat before any run. To reach the sheet and the clamps, key 4 then parks the
   head at the back and key 5 brings it back to the zero corner: it moves as soon as you press. The bit goes straight
   up, then around every clamp and cam: every clamp station, at the clamps' designed sizes, square to its rail or swung
   along it, its tip slid in anywhere from 12 mm to the end of its slot. (A run's own way knows only the reach the plan gives, so set each clamp to it.)
   A part that is not to the design (a longer bolt) is not known to it, and the app cannot see tools or hands: clear the left side and the back first.
5. **Dry run with the spindle off.** On a sheet's plan screen, **D** runs its dry run: the head makes the cut's own moves
   between the pockets, as high as the machine goes and around the clamps, and traces every pocket once at that height.
   It starts and ends at the zero corner: from anywhere else the app refuses to start (key 5 brings the head there).
   There the bit first goes down to Z0 and up again: its tip must just touch the spoilboard, as when you set the zero. If it
   stops short or presses down, stop and set the zero again. At the end, as after a cut, it goes down to Z0 and stays in the zero
   seat's bore: a jog sideways would break it; key 4 lifts it first (with little room under the top, Z+ on the zero screen).
   In a cut it goes down 5 s after `M5`: check with the spindle test (**P** in the checklist) that yours stands still by then. A spindle
   with a switch of its own must be off for both ways down: on only when the bit is up again, off after the last pocket.
   The program holds no `M3` and starts with `M5`; a spindle with its own switch must be off there too. Watch the bit,
   the collet nut, the spindle and the gantry against the clamps, the cams and the clamps' tails. The head moves faster
   than in a cut. What it does not show: in the cut the nut and the spindle ride lower than here, by the travel height
   plus 0.3 mm (the end of the dry run says how much), so a near miss here can be a hit there; and the app cannot see the
   clamps, so they must be the ones set in Settings, placed as the checklist says. It needs the same Z room as the cut.
6. **The cut's own program, lifted.** The "dry run: lift all Z by, mm" value in the Settings panel raises the cut by that much, and a
   banner reads `DRY RUN: cutting N mm in the air`. The travel height comes down by as much when the sheet is picked, so the
   head still travels as high as the machine goes and no higher. The lift must clear
   the foam: more than the sheet's thickness plus the 0.3 mm overcut (6.65 mm on the 6.35 mm sheets, 13 mm on the 12.70
   mm ones), with a margin for a sheet thicker than nominal or bowed. The cutting paths keep the bit beside the clamp
   bars, with the clamps each stop names swung out or taken off (in a dry run too). The program needs at least 9.35 mm of room over the
   spoilboard (Z0) on a 6.35 mm sheet and 15.7 mm on a 12.70 mm one, plus the lift, plus the 1 mm under the switch the head stays, or the sheet
   is refused when it is picked. The room is the Z of the work offset with its sign changed: the WCO of the status report (G54 plus any G92; in the browser
   console, `foamcnc.session.g.wco`). A longer stick-out leaves less of it; if yours is too small, a shorter one gives more
   ([planner.md](planner.md)): set the zero again and enter the new stick-out (tip-bolt clamps bring stops to
   take some off under 32.8 mm on a 12.70 mm sheet, under 31 mm on a 6.35 mm one). **The spindle is still switched on** by
   the program's `M3`: keep clear, and switch it off by hand if it does not stop. After the dry run, set the lift back to 0. Only then cut real foam, starting with one of the 6.35 mm sheets.
   **Do not rely on the clamps alone to hold the sheet down:** in the one real cut it lifted between them and climbed the bit.
   Put double-sided tape under the sheet and use a downcut bit (both are advice, not yet tried in a cut).
   Keep a hand at the e-stop for the whole cut, and press it as soon as the foam humps or moves.
7. **Measure your stick-out, collet nut and spindle body** and enter them. If the bit is too short for the stick-out in
   Settings, enter the shorter one; do not pull the bit out of the collet to reach it. They decide which clamps are parked and
   whether the nut clears the fixture and the foam ([planner.md](planner.md)).

The app also refuses to start a run unless the controller is `Idle`, was homed in this session, has soft limits on
(`$20=1`), has a G54 zero other than 0,0,0, stands at the zero corner, and the program's whole extent lies inside the travel. Before the page's
first run on a machine, the checklist asks you, one window per item, to confirm the blank, clamps, bit, zeros, the
clearance above the fixture, the spindle and protective gear, with the e-stop within reach. After the first real cut (neither
dry run counts), every later cut in the same page asks only the clamp item, and a dry run also its spindle and hands items, with the clamps that sheet moves
out at its stops lit in the 3D view. Reload the page to be asked every item again, for example after changing the bit.
During the run, each clamp stop opens a window naming its clamps, lit in the 3D view; press **C** only once you have
swung them out or taken them off (or, after the pocket, put them back square and tightened them) and your hands are clear (the app cannot see the
clamps).

## E-stop

**The STOP button and the `A` key are not an e-stop.** They send a feed hold, wait for the motion to stop, then a soft
reset, which switches the spindle off through the controller. Pressed again while it waits, STOP sends the feed hold
again, and the reset too once it has gone out. If the link has failed, or the controller does not
answer, none of that gets through. Keep the machine's own emergency stop, or its power switch, within reach for the
whole cut, and use it whenever the machine does something you did not expect. A line that the controller refuses
(`error:N`) ends the run and sends the same hold and reset; so does a controller that answers no status request for
3 seconds while running, and so does a USB read error that the port survives, running or not (home again after it). An alarm ends the run too, but the app sends nothing more then. If the spindle still turns after any of these, use the e-stop.

## A hidden tab

Browsers slow or pause the timers of a tab that is not visible, and the app depends on timers to stream the program.
So:

- **When the page is hidden while a job is running, the app sends a feed hold at once** (from the visibility event, not
  a timer). Only a running job is held; a job already finishing its moves before a clamp stop goes on to that stop.
- **If it stays hidden for 30 seconds while held, the app also sends the spindle-stop override** (`0x9E`), if the
  spindle is on and the controller is reporting. A browser may stall the page's timers, so the 30 seconds can arrive
  late by as long as the stall.
- When the page is visible again the run stays held. **Space** restarts the spindle if the app stopped it, waits for
  it to be reported turning and for the spin-up dwell, and then resumes. After any pause it resumes only once the
  controller reports that the machine has stopped; if that takes over 5 seconds the page says "still held". If it
  reports instead that it never stopped (the feed hold was lost), the run goes on after a second.
- The page asks the browser for a screen wake lock while a job is active. The browser drops it when the page is
  hidden, so do not rely on it; keep the display awake yourself (on macOS, `caffeinate -d` in a terminal), and keep
  the window in front for the whole cut.
- Closing, reloading or freezing the tab during a run or while the machine homes sends a hold and reset on a best-effort
  basis; the page asks for confirmation before leaving. If the page goes anyway the reset may not arrive, and the spindle
  may stay on or the head keep moving: use the e-stop.
- Do not run builds, test suites or other heavy work on the computer during a cut. A busy computer can pause the
  page's timers, and so can the "leave page?" question while it is open. The machine then finishes the lines it already has and
  stands with the spindle on. **The run goes on by itself, and the head moves again, as soon as the page responds again** (at once
  when you cancel that question), however long that took.

## Not checked on a real machine

No cut has been finished on a real machine. The planner's clearances in a cut, parking at the back (keys 4 and 5), the simulator's behaviour, the hidden-tab timings and the spindle-stop override have all
been exercised only in software. The printed fixture was mounted on the machine for the zero steps, the dry runs and the
one failed cut, but its fits have not been measured there ([fixture.md](fixture.md)). The simulator is written from GRBL 1.1h documentation
([simulator.md](simulator.md)). The software is provided as is, under the MIT license, with no warranty.
