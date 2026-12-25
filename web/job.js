// A job: the program for one sheet, streamed to a GRBL link, with its stops, hold and abort; preflight; the checklist.
// Job, preflight and checklist, with a guard that a controller reset ends a job. Pure ES module, no DOM. Every wait takes its time from the link's injected clock (g.clock).
//
// The link `g` is grbl.js's Grbl. Bytes arrive through its onData, so `pump` is called on data events and by a
// metronome (the page's worker); it never blocks. `resume`, `resumeStop` and `abort` wait on the clock, so they are async.
//
// NOT here (session.js and the page): the hidden-page hold, the 0x9E spindle-stop override and the
// freeze/pagehide abort. They are page and session events; this file gives them `state`, `abort` and the reset guard.
import {RT_HOLD, RT_START, RT_RESET, ERRORS, ALARMS, g54} from './grbl.js';
import {f3} from './gcode.js';
import {summary} from './walk.js';
import {clampHeights, clampTop, gripBolt, clampName, clampKind, clampWords, hardware, fixtureNow, tailOut} from './fixture.js';

/** Travel of the simulated and the real machine ($130-$132 when the link read them). */
export const TRAVEL = [400, 380, 55];

const ENDED = ['done', 'error', 'aborted'];
const STAND_WAIT = 5.0;                    // seconds a feed hold has to bring the machine to a stand before a resume

/** What a stop says when no banner followed its reset. */
export const NO_ANSWER = 'feed hold and reset were sent, but the controller did not answer. The machine may still be moving and the spindle may still be on: ' +
  'press the machine\'s e-stop or switch it off.';
/** Said when a run that travels around the clamps ends early: the next homing could drive a low bit into them. */
export const HOME_LOW = ' Before homing: with the head at the top, the bit\'s tip must stand higher than everything on the fixture (clamps, ' +
  'their bolts, the cams). If it does not, take off what it could meet first: homing moves the head straight across.';

export class Job {
  /** `lines` is cam.gcode(plan); `dryLift` raises every Z (the dry run cuts in the air). */
  constructor(plan, lines, dryLift = 0.0) {
    this.plan = plan;
    this.homeNote = plan?.tall ? HOME_LOW : '';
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
    this.unanswered = false;             // the last abort's reset got no banner on a link that is still open: the spindle may be on
    this._abortP = null;                 // the abort under way (one at a time): pump, hold and resume leave it alone
    this._resetSent = false;             // whether that abort has sent its reset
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
    if (g.readError) {                                  // an ok may be lost: the count of what the controller holds is wrong
      const why = g.readError, n = g.resetSeen, restarted = n > this.resetBase;     // by itself, with the error: a brown-out
      await this.abort(g);
      if (g.lost) { this._lost(g); return; }
      this.state = 'error';
      this.message = `USB ${why}. Bytes from the controller were lost, so the run was stopped: ` + (g.resetSeen > n
        ? 'feed hold, then reset (spindle off). L lifts Z to the top; home (key 2) before the next run.'
        : 'feed hold and reset were sent, but the controller did not answer. Press the e-stop if it still moves or the spindle turns.') +
        (restarted ? ' The controller had also restarted by itself: the position may be lost.' : '') + this.homeNote;
      return;
    }
    if (g.resetSeen > this.resetBase) {                 // a reset or power-up whoever caused it: the planner is empty
      this.state = 'aborted'; g.homed = false; g.pending = [];
      this.message = 'The controller reset during the run (a GRBL banner arrived): its buffer is gone and the ' +
        'position may be lost (a power-up loses it). Home before the next run.' + this.homeNote;
      return;
    }
    if (g.errors.length > this.errBase) {
      const [ln, code] = g.errors[this.errBase];
      const ok = await this.abort(g);                   // a line was refused: stop everything, spindle included
      if (g.lost) { this._lost(g); return; }            // the link went while the abort ran: it may not have got through
      this.state = 'error';
      this.message = `error:${code} (${ERRORS[code] ?? 'see GRBL docs'}) on "${ln}": ` + (ok
        ? 'stopped (feed hold, then reset: spindle off, position kept). L lifts Z to the top.' : NO_ANSWER) + this.homeNote;
      return;
    }
    if (this.state === 'running' && g.silent()) {
      const s = g.stale();
      await this.abort(g);
      if (g.lost) { this._lost(g); return; }
      this.state = 'error';
      this.message = `no status from the controller for ${s.toFixed(0)} s: sent feed hold and reset. If the ` +
        'spindle still turns, press the machine\'s e-stop.' + this.homeNote;
      return;
    }
    if (g.alarms > this.alarmBase) {
      this.state = 'error';
      this.message = `ALARM:${g.alarm} (${ALARMS[g.alarm] ?? 'see GRBL docs'}). The run is over.${this.homeNote}`;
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
    if (this._abortP || this.state !== 'running' || g.lost || g.readError || g.resetSeen > this.resetBase ||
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
    if (this.state !== 'at_stop' || this._abortP || g.readError) return;
    g.realtime(RT_START);
    const t0 = g.clock.now();                           // the M0 'ok' arrives once the pause is over
    while (g.pending.length && g.pending[0].tag === 'M0' && g.clock.now() - t0 < 3.0 && !g.lost) {
      g.poll(); await g.clock.sleep(0.01);
    }
    if (this.state !== 'at_stop') return;               // the job ended while we waited: keep its end state
    this.stopsDone++; this.stopMsg = null;
    this.state = 'running';
  }

  /** Feed hold: only a running job. */
  hold(g) {
    if (this._abortP || g.readError || this.state !== 'running') return;
    g.realtime(RT_HOLD); this.state = 'holding';
  }

  /** Release the hold once the machine stands: GRBL drops a cycle start until the hold is complete, so it waits for a report,
   *  sent after this call, that says Hold:0. Resolves to whether the job runs again; false leaves it held. An abort, or the hold
   *  after a read error, is never released, nor a hold that `still()` no longer lets go. */
  async resume(g, still = () => true) {
    const seq = g.statusSeq, t0 = g.clock.now();
    const mine = () => this.state === 'holding' && !this._abortP && !g.readError && !g.lost && still();
    while (mine() && g.clock.now() - t0 < STAND_WAIT) {
      g.poll();
      const fresh = g.statusSeq > seq + 1;              // skip a report that may have been in flight
      // Run or Idle a second on: the feed hold never arrived, and there is nothing to wait for
      if (fresh && (g.state.startsWith('Hold:0') || (/^(Run|Idle)/.test(g.state) && g.stale() < 0.5 && g.clock.now() - t0 > 1))) {
        g.realtime(RT_START); this.state = 'running';
        return true;
      }
      await g.clock.sleep(0.01);
    }
    return false;
  }

  /** Feed hold, wait for the motion to stop, then soft reset: spindle off, buffers cleared, position kept. One abort
   *  at a time: a call during it gets the first one's promise, and sends again what that one has sent so far, as those bytes
   *  may be lost. Resolves to whether the controller answered the reset. */
  abort(g) {
    if (this._abortP) {
      g.realtime(RT_HOLD);
      if (this._resetSent) g.realtime(RT_RESET);
    } else this._abortP = this._abort(g).finally(() => { this._abortP = null; });
    return this._abortP;
  }

  async _abort(g) {
    this._resetSent = false;
    g.realtime(RT_HOLD);
    await g.waitStopped(5.0);                           // a fresh report with no motion, never a stale Idle
    this._resetSent = true;
    const ok = await g.reset();
    this.unanswered = !ok && !g.lost;
    g.pending = [];
    g.homed = false;                                    // re-home before the next run, whether or not the banner came
    if (g.lost) { this._lost(g); return false; }        // the reset may not have got out: the spindle may be on
    this.state = 'aborted';
    this.message = 'Aborted: ' + (ok ? 'feed hold, then reset (spindle off). Lift Z with L; home (key 2) before the next run.' : NO_ANSWER) +
      this.homeNote;
    return ok;
  }

  _lost(g) {
    this.state = 'error';
    this.message = `${g.lost}. The controller may still be running its buffer with the spindle on: press the ` +
      'machine\'s e-stop or switch it off.' + this.homeNote;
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
  // the ways around the clamps start at the zero seat: from anywhere else the first move could meet one
  const at = fixtureNow().ZF_AT, w = g.mpos?.map((m, k) => m - off.G54[k] - g92[k]);      // not g.wpos(): its offset can be older than this $#
  if (!w || Math.hypot(w[0] - at, w[1] - at) > 1) {
    probs.push(`travel around the clamps starts at the zero corner (X${at} Y${at}), and the head is ` +
      `${w ? `at X${w[0].toFixed(1)} Y${w[1].toFixed(1)}` : 'at an unknown place'}: press 5 (back to the zero corner), or on the zero screen (key 1) jog it there, keeping the bit clear of the clamps, then Esc. ` +
      'Enter there sets the zero again: only with the bit in the bore');
  }
  if (off.G54.every(v => Math.abs(v) < 1e-9)) probs.push('G54 is 0,0,0: the zero was never set (key 1)');
  return probs;
}

// The checklist's items, the stop window's text and walk.js's plan text carry the marks app.js textBlocks() lays out: "# " a heading,
// "- " a list item, "! " a warning, "| a | b |" a table's row (the first its head), ": name | value" a named value, **bold**.
export const SPINDLE_ITEM = '# The spindle starts and stops on command\n- **P** lifts the bit to the top and turns the spindle on (M3) and off (M5), to test it\n' +
  '- **Y** turns it off\n! The program relies on M5 at its stops and at its end, where the bit goes down into the zero seat.';

export const DRY_SPINDLE_ITEM = '# The spindle is off and stays off\n- A dry run never sends M3\n- If the spindle has a switch of its own, it is off there too';

/** The dry run's checklist: checklist()'s items, the spindle's and the last one in the dry run's own words. */
export function dryChecklist(plan, fx, absent = []) {
  return [...checklist(plan, fx, absent).slice(0, -2), DRY_SPINDLE_ITEM,
    '# Ready\n- Hands clear\n- The e-stop within reach\n! The head moves faster than in a cut.'];
}

/** The clamp stations in use: every one of fixture.json's CLAMPS not marked absent, by clampName. */
export function clampsIn(fx, absent = []) {
  return fx.CLAMPS.map(([rail, s]) => clampName(rail, s)).filter(n => !absent.includes(n));
}

/** The clamps the plan swings out of the cutter's way at its stops (each pocket's `clamps`), in fixture order. */
export function swungOut(plan, fx, absent = []) {
  const out = new Set(plan.pockets?.flatMap(p => p.clamps) ?? []);
  return clampsIn(fx, absent).filter(n => out.has(n));
}

/** The clamps a stop names: its pocket's `clamps`, from the stop message's leading "pocket <n>" (gcode() writes it at
 *  both the park and the unpark stop); [] if the message names no pocket. */
export function stopClamps(plan, msg) {
  const n = /^pocket (\d+)/.exec(msg ?? '');
  return n ? [...(plan.pockets?.[Number(n[1]) - 1]?.clamps ?? [])] : [];
}

/** A stop's message as steps, one a line, with the settings of the clamps a tip-bolt stop puts back. */
export function stopSteps(plan, msg, out) {
  const [, where, what] = /^(pocket \S+(?: done)?): (.*)$/s.exec(msg) ?? [null, '', msg];
  const verb = /^loosen and swing clamp /.exec(what)?.[0] ?? '';                           // said once in the message, for every clamp
  const steps = what.split(/; |, (?=lift the|tip |a scale|the loose|heel|fence bolt|then )/).map((s, i) => `- ${i ? verb : ''}${s}`);
  const table = plan.st?.tipbolt && !out ? ['| Clamp | Scale, mm |', ...stopClamps(plan, msg).map(n => `| ${n} | ${plan.reach?.[n] ?? '?'} |`)] : [];
  return [...(where ? [`# ${where[0].toUpperCase()}${where.slice(1)}`] : []), ...table, ...steps].join('\n');
}

/** The clamps marked as not fitted, as a warning line: the plan steers round the others only. '' if every station has its clamp. */
function notFitted(fx, absent) {
  const off = clampsIn(fx).filter(n => absent.includes(n));
  return off.length ? `! **Not fitted: ${off.join(', ')}**, as ticked under "Clamps NOT fitted" in Settings. The bit is not steered round a clamp there. ` +
    `If ${off.length > 1 ? 'one of them' : 'it'} is on the fixture, take it off, or press N and untick it.\n` : '';
}

/** The checklist's clamp item: asked before every run (the others only before the page's first). It names the clamps
 *  the plan swings out at its stops, one per line; the page lights those in the view while it is asked. */
export function clampItem(plan, fx, absent = []) {
  const kind = clampWords(plan.T, clampKind(plan.st));
  const out = swungOut(plan, fx, absent), used = clampsIn(fx, absent).length;
  const names = clampsIn(fx, absent), away = out.map(n => `- ${n}`).join('\n');
  if (!used) return `# No clamp is fitted: nothing holds the sheet\n${notFitted(fx, absent)}`.trimEnd();
  if (plan.st?.tipbolt) {
    const reach = n => plan.reach?.[n] ?? fx.TIP_TOE;
    return `# Set ${absent.length ? `the ${used} fitted clamp${used > 1 ? 's' : ''}` : `all ${used} clamps`} again for this sheet, to 1 mm\n| Clamp | Scale, mm | Ruler, mm |\n` +
      clampsIn(fx).map(n => names.includes(n) ? `| ${n} | ${reach(n)} | ${tailOut(n, reach(n), plan.T).toFixed(0)} |` : `| ${n} | not fitted | - |`).join('\n') + '\n' + notFitted(fx, absent) +
      (out.length ? `# Taken off at this sheet's stops, lit in the view (${out.length})\n${away}\n` : 'No clamp has to come off during this sheet: none is lit.\n') + '# How to read them\n' +
      "- **Scale:** how far the tip is slid in past its rail's inner face. Read it at the edge of the fence bolt's head nearer the tip, not at the rail\n" +
      '- **Ruler:** from the middle of the fence bolt out to the heel\n' +
      "! A ruler reading much shorter than this: the clamp stands too far over the foam, in the bit's way. So can a tip left where another sheet had it.\n" +
      '# Fit each one\n- Over the blank, square to its rail\n- Heel on the board, bar leaning back\n- Tip pressed down while its fence bolt is started\n- Fence bolt snug, grip bolt tight\n' +
      (plan.T < 9 ? `- Grip bolt's end ${fx.BALL_PROUD} mm out of its ball, two turns past flush: less, and its head stands higher than planned (an older ball with no hole takes an M5x12)\n` : '') +
      `# Parts\n${kind[0].toUpperCase()}${kind.slice(1)}`;
  }
  return `# The ${kind} clamps, ${used} in use\n- Swung over the blank, square to their rails\n- Each bolt tightened until the bar is level\n` + notFitted(fx, absent) + (out.length
      ? `# Swung out at this sheet's stops, lit in the view (${out.length})\n${away}`
      : '# Swung out at a stop\nNone for this sheet: none is lit.');
}

/** The pre-run checklist. `fx` is the fixture constants (fixture.json): the blank's size comes from it; `absent` the
 *  clamp stations left out (settings). The second item is clampItem(). */
export function checklist(plan, fx, absent = []) {
  const {st, T} = plan;
  const on = hardware(T, clampKind(st));
  const head = Math.max(clampHeights(T, on)[1], on === 'tipbolt' ? gripBolt(T).top : 0);
  const bar = clampTop(T, on);
  const g = v => `${+v.toPrecision(6)}`;
  return [
    `# Blank for sheet ${plan.letter}, ${g(T)} mm thick\n- Knifed to ${g(fx.BLANK_X)} x ${g(fx.BLANK_Y)} mm\n- Pushed into the front-left corner\n- Cams turned to press it`,
    clampItem(plan, fx, absent),
    `# Bit, collet nut and spindle\n: Bit | D${g(st.bit_d)} mm, downcut\n: Stick-out below the collet nut | at least ${g(st.stickout)} mm (as set)\n` +
      `: Collet nut | no wider than ${g(st.nut_d)} mm\n: Spindle body | no wider than ${g(st.body_d)} mm, at least ${g(st.body_z)} mm above the nut's bottom\n` +
      '- A downcut bit presses the foam down; an upcut bit lifts it\n! A bit too short for that stick-out: enter its real one, never pull it out of the collet.',
    `# X/Y zero set in the corner seat\n- At X${g(fx.ZF_AT)} Y${g(fx.ZF_AT)}, with the bit in the seat's bore`,
    "# Z zero set on the spoilboard top\n- Down the seat's bore: the bit touched the MDF",
    `# Nothing on the fixture but what the plan knows\n: Highest part allowed | ${head.toFixed(0)} mm\n: Clamp ${on === true ? 'tops' : 'bars'} | ${bar.toFixed(1)} mm`,
    SPINDLE_ITEM,
    '# Ready\n- Eyes and ears protected\n- Dust extraction on\n- Hands clear\n- The e-stop within reach',
  ];
}
