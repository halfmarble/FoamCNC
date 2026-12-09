// A job: the program for one sheet, streamed to a GRBL link, with its stops, hold and abort; preflight; the checklist.
// Job, preflight and checklist, with a guard that a controller reset ends a job. Pure ES module, no DOM. Every wait takes its time from the link's injected clock (g.clock).
//
// The link `g` is grbl.js's Grbl. Bytes arrive through its onData, so `pump` is called on data events and by a
// metronome (the page's worker); it never blocks. `resumeStop` and `abort` wait on the clock, so they are async.
//
// NOT here (session.js and the page): the hidden-page hold, the 0x9E spindle-stop override and the
// freeze/pagehide abort. They are page and session events; this file gives them `state`, `abort` and the reset guard.
import {RT_HOLD, RT_START, RT_RESET, ERRORS, ALARMS, g54} from './grbl.js';
import {f3} from './gcode.js';
import {summary} from './walk.js';
import {clampHeights} from './fixture.js';

/** Travel of the simulated and the real machine ($130-$132 when the link read them). */
export const TRAVEL = [400, 380, 55];

const ENDED = ['done', 'error', 'aborted'];

export class Job {
  /** `lines` is cam.gcode(plan); `dryLift` raises every Z (the dry run cuts in the air). */
  constructor(plan, lines, dryLift = 0.0) {
    this.plan = plan;
    this.items = [];                     // ['line', text, label] | ['stop', kind, message]
    let label = 'start';
    for (const ln of lines) {
      if (ln.startsWith('(@STOP')) {
        const body = ln.slice(7, -1), i = body.indexOf(':');
        this.items.push(['stop', body.slice(0, i).trim(), body.slice(i + 1).trim()]);
        continue;
      }
      if (ln.startsWith('(@END')) continue;
      const m = ln.match(/^\(pocket (\d+)\/(\d+)/);
      if (m) label = `pocket ${m[1]}/${m[2]}`;
      let code = ln.replace(/\(.*?\)/g, '').trim();
      if (!code) continue;
      if (dryLift) code = code.replace(/Z(-?[\d.]+)/g, (_, z) => `Z${f3(parseFloat(z) + dryLift)}`);
      this.items.push(['line', code, label]);
    }
    this.nLines = this.items.filter(it => it[0] === 'line').length;
    this.i = 0;                          // the next item to send
    this.sent = 0;
    this.ackBase = null;
    this.errBase = null;
    this.alarmBase = 0;
    this.resetBase = 0;
    this.stopSeq = 0;
    this.state = 'ready';                // ready | running | stopping | at_stop | holding | done | error | aborted
    this.stopMsg = null;                 // [kind, message] while at a stop
    this.stopsDone = 0;
    this.message = '';
    this.labels = [];
    this.label = 'start';
    this.tStart = null;
    this._abortP = null;                 // the abort under way (one at a time): pump, hold and resume leave it alone
  }

  programLines() { return this.items.filter(it => it[0] === 'line').map(it => it[1]); }

  doneLines(g) { return this.ackBase === null ? 0 : g.acked - this.ackBase; }

  start(g) {
    this.ackBase = g.acked; this.errBase = g.errors.length; this.alarmBase = g.alarms; this.resetBase = g.resetSeen;
    this.state = 'running'; this.tStart = g.clock.now();
  }

  /** Feed the controller and follow its answers. Call often; resolves once this call's work is done. */
  async pump(g) {
    if (this._abortP) return;
    g.poll();
    while (this.labels.length && this.labels.length > g.pending.length) this.label = this.labels.shift();
    if (this.state === 'ready' || ENDED.includes(this.state)) return;
    if (g.lost) { this._lost(g); return; }
    if (g.resetSeen > this.resetBase) {                 // a reset or power-up whoever caused it: the planner is empty
      this.state = 'aborted'; g.homed = false; g.pending = [];
      this.message = 'The controller reset during the run (a GRBL banner arrived): its buffer is gone and the ' +
        'position may be lost (a power-up loses it). Home before the next run.';
      return;
    }
    if (g.errors.length > this.errBase) {
      const [ln, code] = g.errors[this.errBase];
      await this.abort(g);                              // a line was refused: stop everything, spindle included
      if (g.lost) { this._lost(g); return; }            // the link went while the abort ran: it may not have got through
      this.state = 'error';
      this.message = `error:${code} (${ERRORS[code] ?? 'see GRBL docs'}) on "${ln}": stopped (feed hold, then ` +
        'reset: spindle off, position kept). L lifts Z to the top.';
      return;
    }
    if (this.state === 'running' && g.stale() > 3.0) {
      const s = g.stale();
      await this.abort(g);
      if (g.lost) { this._lost(g); return; }
      this.state = 'error';
      this.message = `no status from the controller for ${s.toFixed(0)} s: sent feed hold and reset. If the ` +
        'spindle still turns, press the machine\'s e-stop.';
      return;
    }
    if (g.alarms > this.alarmBase) {
      this.state = 'error';
      this.message = `ALARM:${g.alarm} (${ALARMS[g.alarm] ?? 'see GRBL docs'}). The run is over.`;
      return;
    }
    if (this.state === 'stopping') {
      // M0 sent. GRBL runs everything before it, then holds; its 'ok' comes only after the cycle start. So: wait
      // until M0 is the only line unanswered and a fresh status says Hold.
      if (g.pending.length === 1 && g.pending[0].tag === 'M0' && g.state.startsWith('Hold:0') &&
          g.statusSeq > this.stopSeq + 1) this.state = 'at_stop';
      return;
    }
    if (this.state === 'at_stop' || this.state === 'holding') return;
    if (this._send(g) && !g.pending.length && g.state.startsWith('Idle')) this.state = 'done';
  }

  /** Send what the controller has room for, between the simulator's slices of one page tick (app.js advanceSim).
   *  Only while running with nothing for pump to handle: errors, alarms, a reset, a lost link and the end stay pump's. */
  feed(g) {
    if (this._abortP || this.state !== 'running' || g.lost || g.resetSeen > this.resetBase ||
        g.errors.length > this.errBase || g.alarms > this.alarmBase) return;
    while (this.labels.length && this.labels.length > g.pending.length) this.label = this.labels.shift();
    this._send(g);
  }

  /** Stream lines while the buffer has room; at a stop, send its M0 and turn to 'stopping'. True once all are sent. */
  _send(g) {
    while (this.i < this.items.length) {
      const it = this.items[this.i];
      if (it[0] === 'stop') {
        if (g.pending.length) return false;             // let everything before it finish first
        this.stopMsg = [it[1], it[2]];
        this.i++;
        if (this.i < this.items.length && this.items[this.i][0] === 'line' && this.items[this.i][1] === 'M0') {
          g.send('M0', 'M0'); this.i++; this.sent++;
          this.labels.push(this.label);
          this.stopSeq = g.statusSeq;
        }
        this.state = 'stopping';
        return false;
      }
      if (!g.canSend(it[1])) return false;
      g.send(it[1], it[2]); this.labels.push(it[2]);
      this.i++; this.sent++;
    }
    return true;
  }

  async resumeStop(g) {
    if (this.state !== 'at_stop' || this._abortP) return;
    g.realtime(RT_START);
    const t0 = g.clock.now();                           // the M0 'ok' arrives once the pause is over
    while (g.pending.length && g.pending[0].tag === 'M0' && g.clock.now() - t0 < 3.0 && !g.lost) {
      g.poll(); await g.clock.sleep(0.01);
    }
    if (this.state !== 'at_stop') return;               // the job ended while we waited: keep its end state
    this.stopsDone++; this.stopMsg = null;
    this.state = 'running';
  }

  toggleHold(g) {
    if (this._abortP) return;                           // an abort is holding the machine: nothing releases it
    if (this.state === 'running') { g.realtime(RT_HOLD); this.state = 'holding'; }
    else if (this.state === 'holding') { g.realtime(RT_START); this.state = 'running'; }
  }

  /** Feed hold, wait for the motion to stop, then soft reset: spindle off, buffers cleared, position kept. One abort
   *  at a time: a second call gets the first one's promise. */
  abort(g) {
    if (!this._abortP) this._abortP = this._abort(g).finally(() => { this._abortP = null; });
    return this._abortP;
  }

  async _abort(g) {
    g.realtime(RT_HOLD);
    await g.waitStopped(5.0);                           // a fresh report with no motion, never a stale Idle
    const t0 = g.clock.now(), n = g.resetSeen;          // n read BEFORE the reset: a transport may answer inside write()
    g.realtime(RT_RESET);
    while (g.resetSeen === n && g.clock.now() - t0 < 3 && !g.lost) { g.poll(); await g.clock.sleep(0.02); }
    g.pending = [];
    g.homed = false;                                    // re-home before the next run, whether or not the banner came
    if (g.lost) { this._lost(g); return; }              // the reset may not have got out: the spindle may be on
    this.state = 'aborted';
    this.message = 'Aborted: feed hold, then reset (spindle off). Lift Z with L; home (key 2) before the next run.';
  }

  _lost(g) {
    this.state = 'error';
    this.message = `${g.lost}. The controller may still be running its buffer with the spindle on: press the ` +
      'machine\'s e-stop or switch it off.';
  }
}

/** Problems that forbid the run, as a list of strings (empty: go). `lines` and `dryLift` are the run's own. */
export async function preflight(g, plan, lines, dryLift = 0.0) {
  const probs = [];
  g.poll();
  if (!g.state.startsWith('Idle')) probs.push(`the machine is ${g.state}, not Idle (home it with key 2)`);
  if (!g.homed) {
    probs.push('the machine has not been homed in this session (key 2, $H): after a power cycle or an unlock ' +
      'the stored zero and the soft limits are not to be trusted');
  }
  if ((g.settings[20] ?? 0) !== 1) probs.push('soft limits are off ($20=0): turn them on ($20=1) after homing');
  const off = await g54(g);
  if (!off.G54) { probs.push('could not read the G54 zero ($#)'); return probs; }
  const ext = summary(plan, lines).extent;
  const travel = TRAVEL.map((t, k) => g.settings[130 + k] ?? t);
  const g92 = off.G92 ?? [0, 0, 0];
  'XYZ'.split('').forEach((ax, k) => {
    let [lo, hi] = ext[k];
    if (ax === 'Z') { lo += dryLift; hi += dryLift; }
    const base = off.G54[k] + g92[k];
    const mlo = lo + base, mhi = hi + base;
    if (mlo < -travel[k] - 1e-6 || mhi > 1e-6) {
      probs.push(`${ax} runs ${lo.toFixed(1)}..${hi.toFixed(1)} in work coordinates = ${mlo.toFixed(1)}..` +
        `${mhi.toFixed(1)} in machine coordinates, outside the travel -${+travel[k].toPrecision(6)}..0: check the zero (key 1)`);
    }
  });
  if (off.G54.every(v => Math.abs(v) < 1e-9)) probs.push('G54 is 0,0,0: the zero was never set (key 1)');
  return probs;
}

export const SPINDLE_ITEM = 'The spindle starts on M3 and stops on M5 (P here turns it on and off to test it; Y turns ' +
  'it off); stops in the program rely on it';

/** The pre-run checklist. `fx` is the fixture constants (fixture.json): the blank's size comes from it. */
export function checklist(plan, fx) {
  const {st, T} = plan;
  const kind = T < 9 ? '1/4 in (M5x12)' : '1/2 in (M5x18)';
  const [bar, head] = clampHeights(T);
  const g = v => `${+v.toPrecision(6)}`;
  return [
    `Blank for sheet ${plan.letter} (${g(T)} mm) knifed to ${g(fx.BLANK_X)} x ${g(fx.BLANK_Y)}, pushed into the ` +
      'front-left corner, cams turned to press it',
    `The ${kind} clamps swung over it, square to their rails, each bolt tightened until the bar is level`,
    `Bit: D${g(st.bit_d)} 1-flute upcut, stick-out below the collet nut at least ${g(st.stickout)} mm (as set), ` +
      `collet nut no wider than ${g(st.nut_d)} mm, spindle body no wider than ${g(st.body_d)} mm and at least ` +
      `${g(st.body_z)} mm above the nut's bottom`,
    `X/Y zero set in the corner seat (X${g(fx.ZF_AT)} Y${g(fx.ZF_AT)} with the bit in its bore)`,
    "Z zero set on the spoilboard top, down the seat's bore (the bit touched the MDF)",
    `Nothing above ${head.toFixed(0)} mm on the fixture but what the plan knows; clamp bars at ${bar.toFixed(1)} mm`,
    SPINDLE_ITEM,
    'Eyes and ears protected, dust extraction on, hands clear, the e-stop within reach',
  ];
}
