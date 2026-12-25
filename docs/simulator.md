# The simulated GRBL controller

`web/sim.js` (`SimGrbl`) is a simulated GRBL 1.1h controller. While `PARK` is true (`web/config.js`) it is the only
controller the page can reach. It speaks the same serial protocol as a real board, so the sender (`web/grbl.js`),
the session and the job code run against it unchanged.

It is a model written from the GRBL 1.1h documentation and source. Realistic mode adds a few behaviours seen on one
real controller (the spindle reported as `A:C`, `$X` accepted after `ALARM:8`); the model as a whole has not been
compared with a physical controller. The places where its behaviour is reasoned rather than known are listed at the end.

## What it models

- **Protocol.** A 254-byte receive buffer and a 35-block planner: a line is parsed only while the planner has room.
  Replies are `ok`, `error:N` and `ALARM:N`. The power-up banner is printed on a reset. A byte that arrives with the
  receive buffer full sets an `overflow` flag (the real board would drop it silently).
- **Status reports** (`?`): `<State|MPos|Bf|FS|WCO|Ov>` with the accessory field `A:` after `Ov:`. `Ov:` and `A:` are
  printed on GRBL's schedule (the first report after a change, then every 10 idle or 20 busy reports), so a report may
  carry none.
- **Commands.** `$I` (with `[OPT:]`), `$$`, `$#`, `$H`, `$X`, `$SLP`, `$N=value`, `$J=` jogging, `G10 L20 P1`, `G4`
  dwell, `M0`, `M3`/`M5`, and the G0/G1 moves of the generated programs.
- **Real-time bytes.** `!` feed hold and `~` cycle start, `0x18` soft reset, `0x85` jog cancel, `0x90`/`0x91`/`0x92`
  feed override (100%, +10%, -10%), and `0x9E`, the spindle-stop override, honoured in Hold only.
- **Settings.** `$20=1` (soft limits on), `$30=10000`, `$110`/`$111`/`$112` = 2000/2000/1200 mm/min, and the travel
  `$130`/`$131`/`$132` = 400/380/55 mm. Machine coordinates run from `-travel` to 0 on each axis.
- **Soft limits.** A move whose target is outside the travel raises `ALARM:2`.
- **Time.** Virtual: it passes only when `advance(seconds)` is called. The page calls it from a timer, scaled by the
  sim speed. Acceleration is modelled in a feed hold only (realistic mode, below); a move runs at its feed (a rapid at the axes' maximum rates).

## Homing

The simulator starts in the `Alarm` state, as a controller with homing enabled does after power-up, so the first
thing to do is home (key 2, or key 3 for home and set the zero).

In the default mode `$H` takes a fixed time (`homeSeconds`, 1 s). In realistic mode homing is a sequence of real
moves: Z first, then X and Y together, each as seek to the switch at `$25`, pull off by `$27` at `$25`, locate at
`$24`, pull off again. The switches are at the minimum ends of X and Y (`-$130`, `-$131`) and at the top of Z (0).
Homing starts from wherever the simulated head is, so it takes longer from far away.

While homing in realistic mode the simulator does not answer `?`; if one arrived, a single report (state `Home`,
homed position) is printed before the `ok`. A `$H` that fails or is reset part-way is answered with its alarm, then
`ok`, then the banner.

## Alarms

- `ALARM:1` (hard limit) and `ALARM:2` (soft limit) are critical: the simulator prints `[MSG:Reset to continue]` and
  then ignores every byte except the reset `0x18`, and for the first half second that one too, as the public GRBL
  source does. The app sends the reset again until the banner comes.
- `ALARM:3`: a reset while the head was moving. A reset in `Hold:0` or at an `M0` raises none and keeps the position.
- `ALARM:6`: a reset during homing, printed before the banner.
- `ALARM:8` and `ALARM:9`: homing failures (`failHoming(code)` makes the next `$H` end with one). Unlike the critical
  alarms, `$X` and `$H` are heard afterwards.
- `$X` clears an alarm for jogging only. The app still refuses to run a job until the machine has been homed in this
  session.

`web/grbl.js` has the text the app shows for each alarm and error code.

## Realistic mode

`new SimGrbl({realistic: true})`; the page always uses it. It differs from the default in:

- **Motion rates.** No axis exceeds its `$110`-`$112` rate; a rapid runs at the fastest rate the axes allow.
- **A feed hold** in a run slows the head down along its path at `$120`-`$122` (10 mm/s2, GRBL's default) and reports `Hold:1` until
  it stands, then `Hold:0`. Until then `~` is dropped and a reset raises `ALARM:3`. In the default mode the head stands at once.
- **Homing** as above, with `$24` = 25, `$25` = 1000 and `$27` = 1 added to the settings.
- **WCO** is sent only in the first report after it changes, the first after a reset and every 10th report, as
  GRBL 1.1h does. An `Ov:` that falls due in a report with WCO waits for the next.
- **The spindle** is reported as `A:C` (spindle on, clockwise); the default mode reports `A:S`.

Not modelled in either mode: acceleration outside a feed hold (a jog stops at once), and the `$26` switch debounce delay.
Once the head stands in a hold that began in a move, the simulator still reads and answers lines while its planner has room;
GRBL reads none until `~`.

## Sim speed

The header's "sim speed" list (1x, 5x, 10x, 20x, 50x; 5x at the start; shown only on the simulator) multiplies the rate at which
virtual time advances against wall-clock time. The link's own timers do not speed up: waits, the 3 s watchdog for
a silent controller and the 30 s hidden-tab spindle stop (see [safety.md](safety.md)) take real time.

## Behaviour that is reasoned, not checked on a controller

- ALARM:1 and ALARM:2 lock the controller until a reset.
- A reset during homing raises ALARM:6 before the banner.
- `!` is honoured in Idle, Run and Jog and ignored in Alarm, Home and Sleep; in Idle it enters `Hold:0`, and lines
  sent meanwhile wait unparsed until `~`.
- `?` is not answered while homing, and the `ok` an aborted `$H` gets.
- The slowing down of a feed hold, and the `~` dropped until it is over.
- The `0x9E` override in Hold, and the exact schedule of `Ov:` and `WCO:` fields.

## Hooks used by the tests

`injectBanner()` (a reset the app did not send), `hardLimit()`, `failHoming(code)`, `setSilent(on)` (the link stops
answering) and the option `ignore9E` let the tests exercise the app's handling of a controller that misbehaves.
