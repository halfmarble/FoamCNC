// SimGrbl: a simulated GRBL 1.1h on a virtual clock, Pure ES module, no
// DOM: runs in node, deno and the page.
//
// Transport shape (what grbl.js sees): write(bytes) takes a Uint8Array, an array of byte values or a string; output
// comes back as Uint8Array through the `onData` callback, or, while onData is null, from readNowait().
// Time never passes by itself: advance(dtSeconds) moves it (the page calls it from a timer with a speed multiplier;
// tests call clock.sleep(seconds), which advances the simulator). clock.now() is in seconds.
//
// Behaviour: 254-byte RX buffer and a line parsed only while the 35-block planner has
// room, status <State|MPos|Bf|FS|WCO|Ov>, ok / error:N / ALARM:N replies, banner on reset (ALARM:3 when the reset hit
// motion), $H, $X, $J= and its cancel 0x85, G10 L20 P1, $#, $$, $I with [OPT:], $SLP, M0 (answered ok on cycle start),
// ! and ~, 0x18, feed overrides 0x90/0x91/0x92, soft limits, G4 dwell, and `overflow` (set when a byte arrives with the
// RX buffer full: the real board would drop it silently). An M3 or M5 that changes the spindle stays in the RX buffer,
// no ok and no spindle change, until the motion before it has finished; its line's F and S are taken at once (GRBL
// 1.1h spindle_sync, from the source, not measured on a controller).
// Also: 0x9E in Hold (spindle stop override, restored by a second 0x9E or by cycle start); the Ov: block, with
// the A:S accessory field after it, printed only on GRBL's schedule (first report after a change, then every 10 busy
// / 20 busy reports), so a report may carry no Ov:; `injectBanner()` (a reset the app did not send); `hardLimit()`
// (ALARM:1); `failHoming(code)` (ALARM:8 or 9); `setSilent(on)` (the link stops answering); `opts.ignore9E`;
// `$N=value` settings.
// A reset in Hold:0 or M0 raises no ALARM:3 (position is kept: the abort path), a reset during homing ends the homing instead of letting it finish later, and a sleeping controller
// ignores every line, `$` ones too.
// Three behaviours below follow the GRBL 1.1h docs and source, not a measurement on a controller:
//  1. ALARM:1 (hard limit) and ALARM:2 (soft limit) are critical events (protocol.c): GRBL prints
//     [MSG:Reset to continue] and then answers NOTHING, `?` included, until the reset 0x18 (every other byte and
//     line is dropped).
//  2. A reset during homing raises ALARM:6 (homing fail, reset), not ALARM:3, and the ALARM line comes BEFORE the
//     banner (the alarm block runs before the reset abort; the banner comes at re-init). injectBanner() (a
//     power-up style reset) prints no ALARM:6.
//  3. `!` executes in Idle, Run or Jog and is ignored in Alarm, Home and Sleep. In Idle it enters Hold:0: lines
//     sent meanwhile sit in the RX buffer, unparsed (no ok), until `~` returns to Idle and they run.
//
// `opts.realistic` (default off: everything above is unchanged) behaves more like one real controller. Its
// settings are the ones read from it ($110-$112 2000/2000/1200, $24 25, $25 1000, $27 1), but for $120-$122, which are
// GRBL's defaults (10 mm/s2). Acceleration is modelled in a feed hold only, the $26 switch debounce delay not at all, and
// `homeSeconds` is not used.
//  - Motion: no axis exceeds its $110-$112 rate, and a rapid runs at the fastest rate that allows.
//  - A `!` in a move slows it down along the path at $120-$122 and reports Hold:1 until it stands, then Hold:0. Until then `~`
//    is dropped, as GRBL 1.1h does (protocol.c), and a reset raises ALARM:3. From the source, not measured. (GRBL carries out
//    a 0x9E sent in Hold:1 once the head stands; here it acts at once.)
//  - Homing moves: Z, then X and Y together, each: seek to the switch at $25, pull off $27 at $25, locate at $24,
//    pull off again. Switches: X and Y at their min ends (-$130, -$131), Z at the top (0). It starts from `mpos`,
//    which the simulator takes as where the head really is (at power-up too).
//  - From the GRBL 1.1h source, not measured: `?` is not answered while homing; if any came, ONE
//    report (state Home, homed position) is printed before the `ok`. A reset during homing drops it, raises
//    ALARM:6 and leaves the head where it was; the real controller's MPos is then meaningless.
//  - A $H that fails or is reset mid-homing also gets an `ok`, between the ALARM line and the banner: upstream
//    gnea/grbl system.c's $H branch falls through to STATUS_OK after an aborted cycle and protocol.c reports it.
//    Source reading, not checked on a vendor build. injectBanner() sends no `ok`.
//  - WCO is only in the first report after it changes, the first after a reset, and every 10th report (GRBL 1.1h
//    uses 30 while busy). Ov: due in a report that carries WCO waits for the next one.
//  - The spindle on after M3 is reported A:C, not A:S, as one real controller does.

const WORD_RE = /([A-Z])\s*(-?\d+(?:\.\d*)?)/g;
const BANNER = "\r\nGrbl 1.1h ['$' for help]\r\n";
const RX_SIZE = 254, PLANNER = 35;
const OVR_BUSY_COUNT = 20, OVR_IDLE_COUNT = 10;
const WCO_EVERY = 10;                               // opts.realistic: reports from one WCO to the next
const TICK = 0.005;                                 // virtual seconds per internal step

const enc = new TextEncoder();
const f3 = v => v.toFixed(3);
const fmt = v => v.map(f3).join(',');

export class SimGrbl {
  constructor(opts = {}) {
    this.homeSeconds = opts.homeSeconds ?? 1.0;
    this.ignore9E = !!opts.ignore9E;                // a controller that ignores the spindle-stop override
    this.realistic = !!opts.realistic;
    this.onData = null;
    this.t = 0;                                     // virtual seconds
    this.out = '';
    this.rx = '';                                   // ASCII; every byte below 0x80 that is not realtime
    this.log = [];                                  // every line received, in order
    this.overflow = false;
    this.silent = false;
    this.settings = {20: '1', 21: '1', 22: '1', 30: '10000', 110: '2000.000', 111: '2000.000', 112: '1200.000',
      130: '400.000', 131: '380.000', 132: '55.000'};
    if (this.realistic) Object.assign(this.settings, {24: '25.000', 25: '1000.000', 27: '1.000', 120: '10.000', 121: '10.000', 122: '10.000'});
    this.mpos = [0, 0, 0];
    this.wco = [0, 0, 0];
    this.state = 'Alarm';
    this.held = false;
    this.slowing = null;                            // realistic, after `!` in a move: {left, total} seconds until it stands
    this.m0 = false;
    this.spindleStopped = false;                    // 0x9E stop override active
    this.queue = [];                                // ('move', target, mm/min, rapid) | ('dwell', s)
    this.cur = null;
    this.feed = 0; this.rpm = 0; this.spindle = 0;
    this.ovr = 100;
    this.absolute = true;
    this.modal = 0;
    this.homingUntil = null;                        // not null while homing (realistic: Infinity, homePlan decides)
    this.homePlan = null;                           // realistic homing: the phases still to run
    this.statusAsked = false;                       // a `?` came while homing
    this.homeFail = null;                           // failHoming(): the alarm code the next $H ends with
    this.wcoSent = null; this.wcoCounter = 0;       // realistic WCO schedule
    this.deafUntil = 0;                             // for 0.5 s after a critical alarm the reset is dropped too
    this.locked = false;                            // critical alarm (ALARM:1): only ? and 0x18 are heard
    this.ovCounter = 0; this.ovForce = true; this.lastAccessory = false;
    this.clock = {now: () => this.t, sleep: s => { this.advance(s); return Promise.resolve(); }};
    this._say(BANNER.slice(0, -2) + "\r\n[MSG:'$H'|'$X' to unlock]\r\n");
  }

  get travel() { return [400, 380, 55].map((d, i) => parseFloat(this.settings[130 + i] ?? d)); }
  get maxRate() { return [110, 111, 112].map(k => parseFloat(this.settings[k])); }
  get softLimits() { return this.settings[20] !== '0'; }
  get accessory() { return this.spindle > 0 && !this.spindleStopped; }   // hardware spindle on (what A: reports)

  // ---- interface -----------------------------------------------------------------------------------------
  write(data) {
    const bytes = typeof data === 'string' ? enc.encode(data) : data;
    for (const b of bytes) {
      if (this.locked && (b !== 0x18 || this.t < this.deafUntil)) continue;                  // critical alarm: only the reset is heard (not checked)
      if (b === 0x3F) {                                                          // ?
        if (this.homePlan) this.statusAsked = true;                 // answered once, when the cycle ends
        else this._say(this._status() + '\r\n');
      }
      else if (b === 0x21) {                                                     // !
        if (this.state === 'Jog') { this._flushMotion(); this.state = 'Idle'; }
        else if ((this.state === 'Run' || this.state === 'Idle') && !this.held) {   // Idle -> Hold:0 (not checked)
          this.held = true;
          if (this.realistic && !this.m0) this.slowing = this._slowDown();
        }
        // Alarm, Home, Sleep: ignored
      } else if (b === 0x7E) {                                                   // ~
        if (this.m0) this._say('ok\r\n');           // GRBL answers M0 only once the pause is resumed
        if ((this.held || this.m0) && !this.slowing) { this.held = this.m0 = false; this.spindleStopped = false; }
      } else if (b === 0x18) this._reset();
      else if (b === 0x85) { if (this.state === 'Jog') { this._flushMotion(); this.state = 'Idle'; } }
      else if (b === 0x90) { this.ovr = 100; this.ovForce = true; }
      else if (b === 0x91 || b === 0x92) {
        this.ovr = Math.max(10, Math.min(200, this.ovr + (b === 0x91 ? 10 : -10))); this.ovForce = true;
      } else if (b === 0x9E) {
        if (this._inHold() && !this.ignore9E) this.spindleStopped = !this.spindleStopped;   // honoured only in Hold
      } else if (b >= 0x80) { /* other realtime bytes: ignored */ }
      else if (this.rx.length >= RX_SIZE) this.overflow = true;
      else this.rx += String.fromCharCode(b);
    }
    this._flushOut();
  }

  readNowait() {
    const d = enc.encode(this.out); this.out = '';
    return d;
  }

  close() {}

  // Move virtual time forward; the simulated machine parses, moves and answers meanwhile.
  advance(dt) {
    let left = Math.max(0, dt);
    do {
      const h = Math.min(left, TICK);
      this.t += h; left -= h;
      this._parseLines();
      this._move(h);
    } while (left > 1e-12);
    this._flushOut();
  }

  // ---- faults --------------------------------------------------------------------------------------------
  setSilent(on) { this.silent = !!on; if (on) this.out = ''; }          // the link stops answering; the machine runs on
  injectBanner() { this._reset(true); this._flushOut(); }                   // a reset the app did not send (power blip, e-stop)
  hardLimit() {                                                         // ALARM:1
    this._flushMotion(); this.held = this.m0 = false; this.spindle = 0; this.state = 'Alarm';
    this._endHoming(); this.rx = ''; this.locked = true; this.deafUntil = this.t + 0.5;   // lock-out until reset (not checked)
    this._say('ALARM:1\r\n[MSG:Reset to continue]\r\n'); this._flushOut();
  }

  // The homing in progress fails here and now; with none in progress, the next $H fails partway.
  failHoming(code = 9) {
    this.homeFail = code;
    if (this.homingUntil !== null) this._homingFailed();
    this._flushOut();
  }

  // ---- internals -----------------------------------------------------------------------------------------
  _say(s) { if (!this.silent) this.out += s; }
  _flushOut() {
    if (this.onData && this.out) { const d = this.readNowait(); this.onData(d); }
  }
  _inHold() { return this.m0 || (this.held && (this.state === 'Run' || this.state === 'Idle')); }

  _reset(powerUp = false) {
    const homing = this.state === 'Home';
    const moving = ['Run', 'Jog'].includes(this.state) && (!this.held || this.slowing !== null) && !this.m0;
    this._flushMotion(); this.rx = ''; this.locked = false;
    this.held = this.m0 = false; this.spindle = 0; this.spindleStopped = false; this._endHoming();
    this.wcoSent = null;
    this.state = (moving || homing || this.state === 'Alarm' || this.state === 'Sleep') ? 'Alarm' : 'Idle';
    this.ovForce = true; this.ovCounter = 0;
    if (homing && !powerUp) this._say('ALARM:6\r\n');   // homing fail, reset: BEFORE the banner (not checked)
    if (homing && !powerUp && this.realistic) this._say('ok\r\n');        // the aborted $H's own answer (see the header)
    this._say(BANNER);
    if (moving) this._say('ALARM:3\r\n');
  }

  _status() {
    let st = this.state;
    if (this._inHold()) st = this.slowing ? 'Hold:1' : 'Hold:0';
    const acc = this.accessory;
    let wco = `|WCO:${fmt(this.wco)}`;
    if (this.realistic) {
      if (wco !== this.wcoSent || this.wcoCounter <= 0) { this.wcoSent = wco; this.wcoCounter = WCO_EVERY - 1; }
      else { this.wcoCounter--; wco = ''; }
    }
    let ov = '';
    if (this.ovForce || acc !== this.lastAccessory || this.ovCounter <= 0) {
      if (this.realistic && wco) this.ovForce = true;       // not beside WCO: in the next report
      else {
        ov = `|Ov:${this.ovr},100,100` + (acc ? (this.realistic ? '|A:C' : '|A:S') : '');
        this.ovForce = false;
        this.ovCounter = (st === 'Idle') ? OVR_IDLE_COUNT : OVR_BUSY_COUNT;
      }
    } else this.ovCounter--;
    this.lastAccessory = acc;
    return `<${st}|MPos:${fmt(this.mpos)}|Bf:${PLANNER - this.queue.length},${RX_SIZE - this.rx.length}` +
      `|FS:${this.cur ? this.feed.toFixed(0) : 0},${acc ? this.spindle : 0}${wco}${ov}>`;
  }

  _flushMotion() { this.queue = []; this.cur = null; this.slowing = null; }
  _busy() { return this.queue.length > 0 || this.cur !== null; }

  _parseLines() {
    for (;;) {
      const i = this.rx.indexOf('\n');
      if (i < 0) return;
      if (this.queue.length >= PLANNER) return;
      if (this.m0 || this.homingUntil !== null) return;
      if (this.held && this.state === 'Idle') return;           // Hold:0 from Idle: lines wait in the buffer
      const raw = this.rx.slice(0, i + 1);
      const line = raw.trim();
      this.rx = this.rx.slice(i + 1);
      this.log.push(line);
      const reply = this._exec(line);
      if (reply === 'wait') { this.rx = raw + this.rx; this.log.pop(); return; }   // not done yet: try again next tick
      if (reply) this._say(reply + '\r\n');
    }
  }

  _limitsOk(m) {
    const tr = this.travel;
    return m.every((v, k) => -tr[k] - 1e-6 <= v && v <= 1e-6);
  }

  _lastTarget() {
    const q = this.queue[this.queue.length - 1];
    if (q && q[0] === 'move') return q[1];
    return this.cur && this.cur[0] === 'move' ? this.cur[1] : this.mpos;
  }

  _exec(line) {
    const u = line.replace(/\(.*?\)/g, '').toUpperCase().replace(/\s/g, '');
    if (!u) return 'ok';
    if (this.state === 'Sleep') return null;
    if (u === '$I') return '[VER:1.1h.20201218:SIM]\r\n[OPT:V,35,254]\r\nok';
    if (u === '$$') {
      return Object.keys(this.settings).map(Number).sort((a, b) => a - b).map(k => `$${k}=${this.settings[k]}`)
        .join('\r\n') + '\r\nok';
    }
    if (u === '$#') return `[G54:${fmt(this.wco)}]\r\n[G92:0.000,0.000,0.000]\r\nok`;
    if (u === '$X') {
      if (this.state === 'Alarm') this.state = 'Idle';
      return '[MSG:Caution: Unlocked]\r\nok';
    }
    if (u === '$H') {
      if (this._busy()) return 'wait';
      this.state = 'Home';
      if (this.realistic) { this.homePlan = this._homingPhases(); this.homingUntil = Infinity; }
      else this.homingUntil = this.t + this.homeSeconds * (this.homeFail === null ? 1 : 0.5);
      return null;
    }
    if (u === '$SLP') {
      this._flushMotion(); this.spindle = 0; this.spindleStopped = false; this.state = 'Sleep';
      return 'ok\r\n[MSG:Sleeping]';
    }
    if (u.startsWith('$J=')) {
      if (this.state !== 'Idle' && this.state !== 'Jog') return 'error:8';
      const w = Object.fromEntries([...u.slice(3).matchAll(WORD_RE)].map(m => [m[1], m[2]]));
      const inc = u.includes('G91');
      const last = this._lastTarget();
      const tgt = last.slice();                      // GRBL: an incremental jog starts where the queued motion ends
      'XYZ'.split('').forEach((ax, k) => {
        if (ax in w) { const v = parseFloat(w[ax]); tgt[k] = inc ? last[k] + v : v + this.wco[k]; }
      });
      if (this.softLimits && !this._limitsOk(tgt)) return 'error:15';
      this.queue.push(['move', tgt, parseFloat(w.F ?? 500), false]);
      this.state = 'Jog';
      return 'ok';
    }
    if (u.startsWith('$')) {
      const m = u.match(/^\$(\d+)=(.+)$/);
      if (m) {
        if (!Number.isFinite(parseFloat(m[2])) || !(m[1] in this.settings)) return 'error:3';
        this.settings[m[1]] = m[2];
      }
      return 'ok';
    }
    if (this.state === 'Alarm') return 'error:9';
    return this._gcode(u);
  }

  _gcode(u) {
    const words = [...u.matchAll(WORD_RE)].map(m => [m[1], m[2]]);
    if (words.map(([k, v]) => k + v).join('') !== u) return 'error:20';
    const gs = words.filter(([k]) => k === 'G').map(([, v]) => v);
    const ms = words.filter(([k]) => k === 'M').map(([, v]) => v);
    const w = {};
    for (const [k, v] of words) if (k !== 'G' && k !== 'M') w[k] = v;
    let motion = null, g53 = false;
    for (const g of gs) {
      const gi = parseFloat(g);
      if (gi === 0 || gi === 1) motion = gi;
      else if (gi === 90) this.absolute = true;
      else if (gi === 91) this.absolute = false;
      else if (gi === 53) g53 = true;
      else if (gi === 4) { this.queue.push(['dwell', parseFloat(w.P ?? 0)]); return 'ok'; }
      else if (gi === 10) {
        if (w.L !== '20' || w.P !== '1') return 'error:20';
        if (this._busy()) return 'wait';
        'XYZ'.split('').forEach((ax, k) => { if (ax in w) this.wco[k] = this.mpos[k] - parseFloat(w[ax]); });
        return 'ok';
      } else if (![17, 21, 94, 54].includes(gi)) return 'error:20';
    }
    if ('F' in w) this.feed = parseFloat(w.F);
    if ('S' in w) this.rpm = Math.trunc(parseFloat(w.S));
    for (const m of ms) {
      const mi = Math.trunc(parseFloat(m));
      if (mi === 3 || mi === 5) {
        const want = mi === 3 ? this.rpm : 0;
        if (want !== this.spindle && this._busy()) return 'wait';   // GRBL changes the spindle once the planner is empty
        this.spindle = want;
      }
      else if (mi === 0) {
        if (this._busy()) return 'wait';
        this.m0 = true;
        return null;                                 // the 'ok' is sent on the cycle start (gcode.c, program pause)
      } else if (mi === 2 || mi === 30) {
        if (this._busy()) return 'wait';
        this.spindle = 0;
        return 'ok';
      } else return 'error:20';
    }
    if ('XYZ'.split('').some(ax => ax in w)) {
      if (motion === null) motion = this.modal;
      this.modal = motion;
      if (motion === 1 && this.feed <= 0) return 'error:22';
      const tgt = this._lastTarget().slice();
      'XYZ'.split('').forEach((ax, k) => {
        if (ax in w) {
          const v = parseFloat(w[ax]);
          tgt[k] = g53 ? v : (this.absolute ? v + this.wco[k] : tgt[k] + v);
        }
      });
      if (this.softLimits && !this._limitsOk(tgt)) {
        this._flushMotion(); this.state = 'Alarm'; this.spindle = 0;
        this.rx = ''; this.locked = true; this.deafUntil = this.t + 0.5;   // critical event: locked until reset (not checked)
        return 'ALARM:2\r\n[MSG:Reset to continue]';
      }
      this.queue.push(['move', tgt, motion === 0 ? 2000 : this.feed, motion === 0]);
    } else if (motion !== null) this.modal = motion;
    return 'ok';
  }

  // Z first, then X and Y together; in each: seek, pull off, locate, pull off. `speed` is mm/s per axis.
  _homingPhases() {
    const [tx, ty] = this.travel, off = parseFloat(this.settings[27]);
    const seek = parseFloat(this.settings[25]), locate = parseFloat(this.settings[24]);
    const atSwitch = [-tx, -ty, 0], pulledOff = [-tx + off, -ty + off, -off];
    const phases = [[2], [0, 1]].flatMap(axes =>
      [[atSwitch, seek], [pulledOff, seek], [atSwitch, locate], [pulledOff, seek]].map(([to, rate]) =>
        ({axes, to, speed: this.maxRate.map(max => Math.min(rate, max) / 60)})));
    if (this.homeFail === null) return phases;
    const halfway = atSwitch.map((v, k) => (this.mpos[k] + v) / 2);       // to fail: Z homes, X and Y get halfway
    return [...phases.slice(0, 4), {...phases[4], to: halfway}];
  }

  _endHoming() {
    if (this.homingUntil !== null) this.homeFail = null;    // that $H is over, however it ended
    this.homingUntil = this.homePlan = null; this.statusAsked = false;
  }

  // GRBL 1.1h: the alarm, then it resets itself. Alarm state, but no [MSG:Reset to continue] lock-out:
  // $X and $H are heard (one real controller accepted $X after ALARM:8).
  _homingFailed() {
    this._say(`ALARM:${this.homeFail}\r\n`);
    if (this.realistic) this._say('ok\r\n');               // the aborted $H's own answer (see the header)
    this._reset(true);                                      // true: no ALARM:6 of its own
    this._say("[MSG:'$H'|'$X' to unlock]\r\n");
  }

  // Each axis of a phase moves at its own speed and stops at its own target, as at its own switch.
  _home(dt) {
    this.mpos = this.mpos.slice();
    while (dt > 1e-12 && this.homePlan.length) {
      const {axes, to, speed} = this.homePlan[0];
      const need = Math.max(...axes.map(k => Math.abs(to[k] - this.mpos[k]) / speed[k]));
      const use = Math.min(dt, need);
      for (const k of axes) {
        const d = to[k] - this.mpos[k], step = speed[k] * use;
        this.mpos[k] = Math.abs(d) <= step + 1e-9 ? to[k] : this.mpos[k] + Math.sign(d) * step;
      }
      dt -= use;
      if (use >= need) this.homePlan.shift();
    }
    if (this.homePlan.length) return;
    if (this.homeFail !== null) { this._homingFailed(); return; }
    if (this.statusAsked) this._say(this._status() + '\r\n');    // still Home: it comes before the ok
    this._endHoming();
    this.state = 'Idle';
    this._say('ok\r\n');
  }

  // The move under way: mm left and mm/s.
  _speed() {
    const [, tgt, f, rapid] = this.cur;
    const d = Math.hypot(...tgt.map((a, k) => a - this.mpos[k]));
    let mmMin = rapid ? f : f * this.ovr / 100;
    if (this.realistic) {
      const cap = Math.min(...this.maxRate.map((max, k) => max * d / Math.abs(tgt[k] - this.mpos[k]) || Infinity));
      mmMin = rapid ? cap : Math.min(mmMin, cap);
    }
    return {d, rate: mmMin / 60};
  }

  // The time the move under way needs to stand, at the hardest braking no axis of it exceeds; null with nothing to slow down.
  _slowDown() {
    if (this.cur?.[0] !== 'move') return null;
    const {d, rate} = this._speed();
    const brake = Math.min(...[120, 121, 122].map((n, k) => parseFloat(this.settings[n]) * d / Math.abs(this.cur[1][k] - this.mpos[k]) || Infinity));
    const total = rate / brake;
    return total > 0 ? {left: total, total} : null;
  }

  _move(dt) {
    if (this.homePlan) { this._home(dt); return; }
    if (this.homingUntil !== null) {
      if (this.t >= this.homingUntil) {
        if (this.homeFail !== null) { this._homingFailed(); return; }
        this.homingUntil = null;
        this.mpos = [-399, -379, -1];
        this.state = 'Idle';
        this._say('ok\r\n');
      }
      return;
    }
    if (this.slowing) {                              // the speed falls evenly to 0: this step's share of the full speed
      const s = this.slowing, use = Math.min(dt, s.left);
      dt = use * (s.left - use / 2) / s.total;
      s.left -= use;
      if (s.left <= 1e-9) this.slowing = null;
    } else if (this.held || this.m0) return;
    while (dt > 1e-12) {
      if (this.cur === null) {
        if (!this.queue.length) {
          if (this.state === 'Run' || this.state === 'Jog') this.state = 'Idle';
          this.slowing = null;                       // the program ended while it slowed down
          return;
        }
        this.cur = this.queue.shift().slice();
        if (this.state !== 'Jog') this.state = 'Run';
      }
      if (this.cur[0] === 'dwell') {
        if (this.held) { this.slowing = null; return; }          // it stands already
        const use = Math.min(dt, this.cur[1]);
        this.cur[1] -= use; dt -= use;
        if (this.cur[1] <= 1e-9) this.cur = null;
        continue;
      }
      const tgt = this.cur[1], {d, rate} = this._speed();
      const step = rate * dt;
      if (step >= d) { this.mpos = tgt.slice(); dt -= rate ? d / rate : dt; this.cur = null; }
      else { this.mpos = this.mpos.map((m, k) => m + (tgt[k] - m) * step / d); dt = 0; }
    }
  }
}
