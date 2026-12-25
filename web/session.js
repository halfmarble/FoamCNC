// The app's state machine: the screens (menu, home, zero1, zero2, plan, check, run, end), every guard on keys and jogs,
// the settings, and the page events (hidden, visible, freeze/pagehide). Pure ES module, no DOM: the page maps buttons and keys to actions and draws the fields.
//
// Input: `await s.dispatch(action)` (a name, or {type, ...}); `s.hidden()`, `s.visible()`, `s.freeze()`;
// `s.setSettings(patch)`. `await s.tick()` is called on serial data and by the metronome.
// Output: the fields below, `runText()` and `messages`. dispatch resolves false for an action that was dropped (the
// session is busy) or that means nothing on this screen.
//
// Busy: while an action is awaiting the controller every other action is DROPPED, never queued (not blocked and then
// flushed); only 'abort' gets through. An abort under way is busy too (`aborting`, apart from
// `busy`: the action it interrupted may end first). A jog is not awaited: its own guard drops repeats.
//
// The page must ignore auto-repeated Enter keys (e.repeat): a repeat arriving after the answer is a new action here.
//
// 0x9E and every GRBL behaviour around it are taken from the GRBL 1.1h documentation and sim.js, not checked on a controller.
import {RT_HOLD, RT_RESET, RT_JOG_CANCEL, RT_FEED_100, RT_FEED_PLUS, RT_FEED_MINUS, RT_SPINDLE_STOP, ALARMS, g54} from './grbl.js';
import {Job, preflight, checklist, dryChecklist, clampItem, swungOut, stopClamps, stopSteps, SPINDLE_ITEM, TRAVEL, HOME_LOW, NO_ANSWER} from './job.js';
import {DEFAULTS, PlanError, planSheet} from './cam.js';
import {gcode, dryGcode, seatFits, f3, fixed, fmtG} from './gcode.js';
import {readPolys} from './dxf.js';
import {clampName, clampKind, obstacles, tipEnd} from './fixture.js';
import {routeWide} from './route.js';
import {CAM_SCREW_HEAD_H} from './rig.js';

export const STEPS = [0.1, 1.0, 10.0];
export const HIDE_SPINDLE_S = 30.0;      // hidden this long while held: stop the spindle
export const RESTART_WAIT_S = 5.0;       // for a report that shows the spindle on again
export const ANSWER_WAIT_S = 0.4;        // a Yes, or the Enter that sets Z0, pressed sooner than this after its question came up is a double press: ignored
export const TOP_Z = -1.0;               // machine Z of every move that is not a cut: the highest there is, 1 mm under where homing finds its switch; not a setting
export const NOT_HOMED_ZERO = 'Zero not set: the machine is not homed in this session. Home first (Escape, then key 2, $H). In Alarm, jogging needs an unlock first (the Clear (unlock) button or key u, $X).';
export const NOT_ZEROED_HERE = 'no zero set on this connection: set the zero (key 1) before a run; the rig is not placed until then';
export const ZERO_ROOM = 10.0;          // mm the bit must be able to rise from Z0: less, and it was not set on the spoilboard
export const PARK_BACK = 5.0;           // mm the head parks short of the back end of the Y travel
const THICK = 12.7;                      // the thicker foam, mm
export const SIM_Z0 = -45.0;            // machine Z the simulator's button takes as the spoilboard

const ACTIVE = ['ready', 'running', 'stopping', 'at_stop', 'holding'];
const ENDED = ['done', 'error', 'aborted'];
const JOG = {x: 0, y: 1, z: 2};
const FEED_KEYS = {feedPlus: RT_FEED_PLUS, feedMinus: RT_FEED_MINUS, feed100: RT_FEED_100};
const MAY_BE_ZERO = ['overcut', 'tab_w', 'tab_h', 'body_z', 'clear', 'clear_z', 'spinup'];     // every other number: > 0

/** What one status report says about the spindle: 'on', 'off' or null (it does not say). FS speed is in every report;
 *  A: is read only from a report that carries Ov:, where no A: means no accessory is on. */
export function spindleIn(report) {
  const speed = parseFloat(report?.FS?.split(',')[1]);
  if (!Number.isFinite(speed)) return null;
  const acc = report.Ov === undefined ? null : /[SC]/.test(report.A ?? '');
  if (speed > 0 && acc !== false) return 'on';
  if (speed === 0 && acc !== true) return 'off';
  return null;
}

const freeze = s => Object.freeze({st: Object.freeze({...s.st}), dryRun: s.dryRun, absent: Object.freeze([...s.absent])});

export class Session {
  /** g: a connected grbl.js link; fx: fixture.json, already given to setFixture; src: planSheet's {sheets, dxf, dir}.
   *  simRig: for the SIMULATOR only: places its rig and returns the datum corner's machine [x, y]; without it there is
   *  no 'simSetup' action. */
  constructor({g, fx, src, settings = {}, log = () => {}, simRig = null, zeroFirst = false, checked = {general: false}}) {
    this.g = g;
    this.fx = fx;
    this.src = src;
    this.log = log;
    this.simRig = simRig;
    this.zeroFirst = zeroFirst;          // a real machine: a run needs a zero set on this connection (the app sets it)
    this.mode = 'menu';
    this.messages = [];
    this.messageTimes = [];              // HH:MM:SS of each message, the same index: the log shows when each line was written
    this.settings = freeze({st: {...DEFAULTS}, dryRun: 0, absent: []});
    this.planned = null;                 // {plan, lines, dryLines, settings} of the plan on screen
    this.outline = false;                // the run asked for, from its checklist to its end, is the dry run (dryLines)
    this.job = null;
    this.jobDryRun = 0;                  // the dry-run lift the job on screen was built with
    this.step = 1.0;
    this.xySet = false;                  // X/Y set at the zero seat in this session: Z0 alone is offered
    this.z0Here = false;                 // Z0 set in this session: with xySet, the zero a run needs (zeroFirst)
    this.items = [];
    this.checkI = 0;
    this.askedAt = -Infinity;            // when the checklist item, or zero step 2, on screen came up (the link's clock)
    this.checkFrom = 0;                  // the index of the first message said during the checklist
    // {general}: the checklist's general items were confirmed and a real run (not a dry run) started. The page passes one
    // object per machine kind for the page's life (app.js checkRecord), so a reload, or the first run on the real
    // controller, asks them again.
    this.checked = checked;
    this.spinAt = null;                  // the link's count of banners when the spindle was last taken to be on outside a job (see `spin`)
    this.spun = false;                   // any spindle command sent from this checklist
    this.busy = null;                    // the action awaiting the controller
    this.homeAt = null;                  // the link's count of banners when $H was asked for (see `homing`)
    this.jogSeq = -9;
    this.alarmSaid = 0;                  // the link's count of alarms when a critical one was last said
    this.aborts = 0;                     // an action that was awaiting when 'abort' came goes no further
    this.aborting = 0;                   // aborts still waiting on the machine: every other action is dropped
    this.hiddenAt = null;                // when the page was hidden (the link's clock)
    this.hides = 0;                      // times it was hidden: a resume that waits goes no further after one, however short
    this._clearHold();
    this.say('Pick a sheet (C-K); set the zero, or home.');
    if (Object.keys(settings).length) this.setSettings(settings);
  }

  /** What a STOP came to; on a run's last screen it also takes the place of the job's own words, which are then out of date. */
  _sayStop(s) {
    if (this.mode === 'end') {
      this.job.message = s;
      if (this.job.state === 'error') this.job.state = 'aborted';        // as after the job's own abort: the next STOP is not for the job
    }
    this.say(s);
  }

  say(s) { this.messages.push(s); this.messageTimes.push(new Date().toTimeString().slice(0, 8)); this.log('# ' + s); }

  get sheet() { return this.planned?.plan.letter ?? null; }
  /** The clamp stations to light in the view: those the plan swings out, while the checklist asks about the clamps;
   *  at a clamp stop, the ones it names. */
  get lit() {
    const ask = this.stopAsk;
    if (ask) return ask.clamps;
    if (this.mode !== 'check' || !this.planned) return [];
    const {plan, settings} = this.planned;
    return this.items[this.checkI] === clampItem(plan, this.fx, settings.absent) ? swungOut(plan, this.fx, settings.absent) : [];
  }
  /** At a clamp stop, the question its window asks before C continues: at a 'park' stop whether its clamps are swung
   *  out of the cutter's way, at an 'unpark' stop whether they are back square and tightened; else null. `key` changes
   *  with every stop, so each one opens the window anew. */
  get stopAsk() {
    const j = this.job, kind = j?.stopMsg?.[0];
    if (this.mode !== 'run' || j?.state !== 'at_stop' || (kind !== 'park' && kind !== 'unpark')) return null;
    const msg = j.stopMsg[1], clamps = stopClamps(j.plan, msg), letter = j.plan.letter, out = kind === 'park';
    const n = j.items.filter(it => it[0] === 'stop').length, one = clamps.length === 1;
    const which = clamps.length ? `${one ? 'Clamp' : 'Clamps'} ${clamps.join(', ')} (lit in the view)` : 'The clamps this stop names';
    const is = one ? 'is it' : 'are they', done = one ? 'it is' : 'they are';
    const tip = Boolean(j.plan.st.tipbolt), the = one ? 'its rail' : 'their rails', noun = one ? 'a clamp' : 'clamps';
    const title = tip ? (out ? `take ${noun} off` : `put ${noun} back`) : `swing ${noun} ${out ? 'out' : 'back'}`;
    return {
      key: `${letter} ${j.stopsDone}`, clamps,
      title: `Sheet ${letter}, stop ${j.stopsDone + 1} of ${n}: ${title}`,
      text: `! Head lifted to Z${f3(j.plan.st.travel_z + this.jobDryRun)}, spindle commanded off (M5): wait until it has ` +
        `stopped.\n${stopSteps(j.plan, msg, out)}\n` + (out
          ? `**${which}: ${is} ${tip ? 'off the fixture and clear of the machine' : "swung out of the cutter's way"}?** Press **C** once ${done} ${tip ? 'clear' : 'out'} and hands are clear (**A** aborts).`
          : `**${which}: ${is} back square to ${the} and tightened?** Press **C** once ${done} and ` +
            'hands are clear (**A** aborts).'),
    };
  }
  get alarmed() { return Boolean(this.g.critical) || this.g.state.startsWith('Alarm'); }
  /** The settings panel is disabled: from the checklist to the end of the run, and while the controller is awaited. */
  get locked() { return this.mode === 'check' || this.mode === 'run' || this.busy !== null || this.aborting > 0; }
  get jobActive() { return this.job !== null && ACTIVE.includes(this.job.state); }
  /** A job is active or the spindle may be on. (The page's beforeunload warning goes by canLeave().) */
  get armed() { return this.jobActive || this.spin; }
  /** A dry run is asked about, running or just ended (the plan screen is about the cut again). */
  get dry() { return this.outline && ['check', 'run', 'end'].includes(this.mode); }
  /** The program to draw: the plan's cut, or from its checklist to its end the dry run. */
  get program() { return this.dry ? this.planned?.dryLines : this.planned?.lines; }
  get dryRunBanner() {
    if (this.dry) {
      const plan = this.mode === 'check' ? this.planned.plan : this.job.plan;
      const lift = this.mode === 'check' ? this.settings.dryRun : this.jobDryRun, st = plan.st;
      return `DRY RUN: spindle off, bit at Z${f3(st.travel_z + lift)}, ${fmtG(+(st.travel_z + lift - plan.T).toFixed(3))} mm over the foam`;
    }
    const d = this.mode === 'run' || this.mode === 'end' ? this.jobDryRun : this.settings.dryRun;
    return d ? `DRY RUN: cutting ${fmtG(d)} mm in the air` : '';
  }

  /** The spindle may be on with no job running: from the spindle test's M3 until an M5 is answered ok, or after a job whose
   *  stop was not answered; in both until a banner comes (a reset or a power-up stops the spindle). STOP goes by this, as the
   *  last report may still say Idle. */
  get spin() { return this.spinAt !== null && this.spinAt === this.g.resetSeen; }
  set spin(on) { this.spinAt = on ? this.g.resetSeen : null; }

  /** $H is awaited. A banner ends it before its wait does: the controller restarted, so nothing homes. */
  get homing() { return this.busy === 'homing' && this.homeAt === this.g.resetSeen; }

  /** May the app be left ? {ok, why}. */
  canLeave() {
    if (this.jobActive) return {ok: false, why: 'A job is running: abort it first.'};
    if (this.spin) return {ok: false, why: this.mode === 'check' ? 'The spindle test is on: stop the checklist first.' : 'The spindle may still be on: press STOP. If the controller does not answer, press the e-stop, then reload the page.'};
    // before the state: GRBL sends no status while it homes, so the last report still says Idle or Alarm
    if (!this.g.lost && this.homing) return {ok: false, why: 'The machine is homing: wait until it is done, or press STOP.'};
    if (!this.g.lost && !this.alarmed && !/^(Idle|Sleep)/.test(this.g.state)) {
      return {ok: false, why: `The machine is ${this.g.state}: wait for Idle, or abort, before quitting.`};
    }
    return {ok: true, why: ''};
  }

  /** patch: {st: {key: value}, dryRun, absent}. Refused while locked; any change discards the plan, its G-code and the
   *  checklist . */
  setSettings(patch) {
    if (this.locked) { this.say('Settings are locked until the run is over.'); return false; }
    const bad = this._badSetting(patch);
    if (bad) { this.say(`Settings unchanged: ${bad}`); return false; }
    const old = this.settings;
    this.settings = freeze({st: {...old.st, ...patch.st}, dryRun: patch.dryRun ?? old.dryRun, absent: patch.absent ?? old.absent});
    if (this.planned) {
      this.planned = null; this.items = []; this.checkI = 0;
      if (this.mode === 'plan') this.mode = 'menu';
      this.say('Settings changed: the plan is discarded. Pick the sheet again.');
    }
    return true;
  }

  _badSetting(patch) {
    for (const k of Object.keys(patch)) if (!['st', 'dryRun', 'absent'].includes(k)) return `unknown setting ${k}`;
    for (const [k, v] of Object.entries(patch.st ?? {})) {
      if (!Object.hasOwn(DEFAULTS, k)) return `unknown setting ${k}`;
      const ok = typeof DEFAULTS[k] === 'boolean' ? typeof v === 'boolean'
        : Number.isFinite(v) && (v > 0 || (v === 0 && MAY_BE_ZERO.includes(k)));
      if (!ok) return `${k} cannot be ${v}`;
    }
    const d = patch.dryRun;
    if (d !== undefined && !(Number.isFinite(d) && d >= 0)) return `the dry-run lift cannot be ${d}`;
    const names = this.fx.CLAMPS.map(([r, s]) => clampName(r, s));
    for (const a of patch.absent ?? []) if (!names.includes(a)) return `no clamp station ${a}`;
    return null;
  }

  // ---- the metronome ------------------------------------------------------------------------------------------
  async tick() {
    const job = this.job, g = this.g;
    if (g.critical && g.alarms !== this.alarmSaid) {
      this.alarmSaid = g.alarms;
      this.say(`ALARM:${g.critical} (${ALARMS[g.critical]}). The controller hears nothing until a reset: STOP sends it; Clear (unlock), key u, sends it and unlocks for jogging.`);
    }
    if (!job || this.mode !== 'run') {
      if (g.readError && g.resetAt === null && !this.aborting) await this._readStop();
      this.g.poll(); return;
    }
    this._hiddenTick();                  // before the pump: a hidden page streams nothing more
    await job.pump(this.g);
    this._followJob();
  }

  /** Between the simulator's slices of one tick: the job sends what the controller has room for. Never while the
   *  page is hidden (tick holds the job then). */
  feed() {
    if (this.job && this.mode === 'run' && this.hiddenAt === null) this.job.feed(this.g);
  }

  _followJob() {
    if (this.job?.state !== 'holding') this._clearHold();
    if (this.mode === 'run' && ENDED.includes(this.job.state)) {
      this.mode = 'end';
      if (this.job.unanswered) this.spin = true;
      if (this.job.message) this.say(this.job.message);
    }
  }

  // ---- page events --------------------------------------------------------------------------------------------
  hidden() {
    if (this.hiddenAt === null) { this.hiddenAt = this.g.clock.now(); this.hides++; }
    this._hiddenTick();
  }

  visible() {
    this.hiddenAt = null;
    this._confirmStop();
    if (this.hiddenHold && this.job?.state === 'holding') {
      this.say('Held: the window was hidden.' + (this.spindleStopped ? ' Spindle stopped.' : ''));
    }
  }

  _clearHold() {
    this.hiddenHold = false;             // the hold was made by hiding the page
    this.stopSent = null;                // the status count when 0x9E was sent to stop the spindle; null: may send
    this.spindleStopped = false;         // our stop, confirmed by a report, and not yet resumed
  }

  _hiddenTick() {
    const g = this.g, job = this.job;
    if (!job || this.mode !== 'run' || job._abortP) return;
    this._confirmStop();
    if (this.hiddenAt === null) return;
    if (job.state === 'running') {       // the only state a hide acts on: nothing releases or touches an M0
      job.hold(g);
      if (job.state === 'holding') this.hiddenHold = true;
      return;
    }
    // sent once until a restart is asked for: 0x9E toggles. Not sent when the program has the spindle off: there is nothing to restore.
    if (job.state === 'holding' && this.stopSent === null && g.clock.now() - this.hiddenAt >= HIDE_SPINDLE_S &&
        g.stale() < 1.0 && g.state.startsWith('Hold') && spindleIn(g.report) === 'on') {
      g.realtime(RT_SPINDLE_STOP);
      this.stopSent = g.statusSeq;
    }
  }

  _confirmStop() {
    if (this.job?.state === 'holding' && this.stopSent !== null && !this.spindleStopped &&
        this.g.statusSeq > this.stopSent + 1 && spindleIn(this.g.report) === 'off') this.spindleStopped = true;
  }

  /** The page is being frozen or unloaded: mark the job over FIRST, then write without waiting (best effort). */
  freeze() {
    const g = this.g;
    this.aborts++;                       // whatever is awaiting goes no further (a job about to start, a lift)
    if (this.jobActive) {
      this.job.state = 'aborted';
      this.job.message = 'Aborted: the tab was frozen. If the spindle still turns, press the e-stop. Re-home before the next run.' + this.job.homeNote;
      g.homed = false; g.pending = [];
      this.spin = !g.lost;               // before the bytes, which may not arrive: their banner clears it
      g.realtime(RT_HOLD); g.realtime(RT_RESET);
      this._followJob();
    } else if (this.spin) {              // the checklist's spindle test, or a stop that was not answered
      g.homed = false; g.pending = [];
      g.realtime(RT_HOLD); g.realtime(RT_RESET);
      const test = this.mode === 'check';
      if (test) this.mode = 'plan';      // `spin` stays until the banner: these bytes may not arrive
      this.say(`The tab was frozen ${test ? 'during the spindle test: reset sent.' : 'while the spindle might still be on: reset sent. If it still turns, press the e-stop.'} Re-home before a run.`);
    } else if (this.homing) {            // the machine would finish the cycle with no page to stop it
      g.homed = false; g.pending = [];
      g.realtime(RT_HOLD); g.realtime(RT_RESET);
      this.say('The tab was frozen while homing: reset sent. If the head still moves, press the e-stop. Home again before a run.');
    }
  }

  // ---- actions ------------------------------------------------------------------------------------------------
  /** $X from any screen (the header button): sent only in Alarm, where jogging is refused until unlocked. */
  async _unlockHere() {
    if (!this.alarmed) { this.say('Unlock is only needed in Alarm: nothing sent.'); return false; }
    this.busy = 'unlock';
    try { return await this._unlock(); } finally { this.busy = null; }
  }

  async _unlock() {
    const n = this.aborts;
    if (this.g.critical && (!await this._resetCritical() || n !== this.aborts)) return false;
    const [res] = await this.g.command('$X');
    this.say(`$X: ${res}.${res === 'ok' ? ' Unlocked for jogging only: a run still needs homing.' : ''}`);
    return true;
  }

  /** After ALARM:1 or 2 the controller hears only the reset. Resolves to whether its banner came; it is then in Alarm. */
  async _resetCritical(driving = false) {
    const g = this.g, code = g.critical, ok = await g.reset();
    this.spin = false;
    if (this.mode === 'check') this.mode = 'plan';
    this._sayStop((ok ? `ALARM:${code}: reset sent (spindle off), the controller answers again. ` +
        (code === 1 ? 'Unlock to jog off a pressed switch (it may raise the alarm again as it opens: unlock again). ' : '') + 'Home before a run.'
      : `ALARM:${code}: ${g.lost ? `the reset may not have reached the controller (${g.lost})` : 'reset sent, but the controller did not answer'}. ` +
        'Press the e-stop if anything still moves or the spindle turns.') + (driving ? HOME_LOW : this.mode === 'end' ? this.job.homeNote : ''));
    return ok;
  }

  /** A read error with no job running (a job stops itself): the link has sent the feed hold; the reset follows, since an answer may
   *  be lost and a held controller takes no line. */
  async _readStop() {
    const g = this.g, why = g.readError, driving = this.busy === 'toBack' || this.busy === 'toZero';
    this.aborts++; this.aborting++;
    try {
      if (this.busy !== 'homing') await g.waitStopped(5.0);      // homing sends no status
      const ok = await g.reset();
      g.homed = false; g.pending = [];
      if (g.lost) this.spin = false;     // as in _abort
      if (this.mode === 'check') this.mode = 'plan';
      this.say(`USB ${why}. Bytes from the controller were lost: ` + (ok ? 'feed hold, then reset sent (spindle off). Home before a run.'
        : `the reset ${g.lost ? `may not have reached it (${g.lost})` : 'was sent, but it did not answer'}. Press the e-stop if anything still moves or the spindle turns.`) +
        (driving ? HOME_LOW : ''));
    } finally { this.aborting--; }
  }

  /** Whether a critical alarm keeps the controller from hearing $H, or the spindle may be on: said, not sent. */
  _cannotHome() {
    if (this.g.critical) this.say(`$H not sent: after ALARM:${this.g.critical} the controller hears only a reset. Press STOP, then home.`);
    else if (this.spin) this.say('$H not sent: the spindle may still be on. Press STOP first.');
    return Boolean(this.g.critical) || this.spin;
  }

  async dispatch(action) {
    const a = typeof action === 'string' ? {type: action} : action;
    if (a.type === 'abort') {
      this.aborting++;
      try { return await this._abort(); } finally { this.aborting--; }
    }
    if (this.busy !== null || this.aborting) return false;
    if (a.type === 'unlockHeader') return this._unlockHere();
    const handler = {menu: this._menu, home: this._home, zero1: this._zero, zero2: this._zero, plan: this._plan, check: this._check,
      run: this._run, end: this._run}[this.mode];
    this.busy = a.type;
    try { return await handler.call(this, a) !== false; } finally { this.busy = null; }
  }

  /** Stop, from any screen and while busy: the job if there is one, else whatever the machine is doing. */
  async _abort() {
    const g = this.g, driving = this.busy === 'toBack' || this.busy === 'toZero', setup = driving || ['simSetup', 'spindleTest', 'lift'].includes(this.busy);
    this.aborts++;
    g.dropWaiting();
    const asked = this.mode === 'home';        // the homing question is closed; whatever moves is still stopped below
    if (asked) this._noHome();
    if (this.job && (this.mode === 'run' || this.mode === 'end') && (this.jobActive || (this.job.state === 'error' && !this.spin))) {
      await this.job.abort(g);
      this.spin = this.job.unanswered;   // false on a lost link too: nothing more can be sent
      this._clearHold();
      if (this.mode === 'run') this._followJob(); else this.say(this.job.message);
      return true;
    }
    // From here on every press sends its own hold and reset, also while an earlier one waits: that one's bytes may be lost.
    if (g.critical) { await this._resetCritical(driving); return true; }     // before the state: it is the last report's
    if (g.state.startsWith('Jog') && !g.readError && !this.spin) { g.realtime(RT_JOG_CANCEL); return true; }
    if (setup && !this.spin) {            // a move just written shows as Idle until it is answered: wait, then stop it; no wait for a lost answer once it shows
      const t0 = g.clock.now();
      while (g.pending.length && !/^(Run|Hold)/.test(g.state) && !g.lost && g.clock.now() - t0 < 2.0) { g.poll(); await g.clock.sleep(0.01); }
    }
    if (setup || g.readError || this.busy === 'homing' || this.spin || /^(Run|Hold|Home)/.test(g.state)) {
      g.realtime(RT_HOLD);
      if (this.busy !== 'homing') await g.waitStopped(5.0);
      if (g.critical) { await this._resetCritical(driving); return true; }     // it came while the hold was awaited
      const ok = await g.reset();
      g.homed = false; g.pending = [];
      if (g.lost) this.spin = false;     // nothing more can be sent. Else the banner has cleared it; with none, STOP must work again
      if (this.mode === 'check') this.mode = 'plan';
      this._sayStop((g.lost ? `${g.lost}: the stop may not have reached the machine. Press the e-stop if it still moves or the spindle turns.`
        : ok ? 'Stopped: reset sent (spindle off). Re-home before a run.' : `STOP: ${NO_ANSWER}`) + (driving ? HOME_LOW : this.mode === 'end' ? this.job.homeNote : ''));
      return true;
    }
    return asked;
  }

  async _menu(a) {
    const g = this.g;
    if (a.type === 'home') {             // asked first: the head moves as soon as $H goes
      this.mode = 'home';
    } else if (a.type === 'unlock') {
      await this._unlock();
    } else if (a.type === 'zero') {
      // The screen opens unhomed too: its jog keys are the only way to move the head off a pressed switch.
      this.mode = 'zero1';
      if (!g.homed) this.say(NOT_HOMED_ZERO);
    } else if (a.type === 'sheet') {
      await this._pick(a.letter);
    } else if (a.type === 'simSetup' && this.simRig) {
      await this._simSetup();
    } else if (a.type === 'toBack' || a.type === 'toZero') {
      await this._drive(a.type === 'toBack');
    } else return false;
  }

  /** Every clamp, bolt and cam that stands higher than clear_z under work height z, as outlines. The clamps on the machine may
   *  be set for any sheet, so each station counts as fitted (even one marked absent), and each of its parts as the whole band it can
   *  stand in from the shortest to the longest reach, at its height on the thicker foam; a clamp that swings also counts swung out,
   *  both ways, and a cam with the head of its screw. */
  _tallShapes(z = -Infinity) {
    const {st} = this.settings, kind = clampKind(st), parts = new Map();
    const each = v => Object.fromEntries(this.fx.CLAMPS.map(([rail, s]) => [clampName(rail, s), v(rail)]));
    for (const T of [6.35, THICK]) {
      for (const toe of [() => this.fx.TIP_TOE, tipEnd]) {       // to the slot's end, not `tip_max`: one set too far in by hand is gone round too
        for (const swung of kind === 'tipbolt' ? [0] : [0, 1, -1]) {
          for (const ob of obstacles(T, [], each(() => swung), kind, each(toe))) {
            const key = `${ob.name} ${swung}`, was = parts.get(key), xs = ob.shape.map(p => p[0]), ys = ob.shape.map(p => p[1]);
            const top = ob.top + (ob.kind === 'cam' ? CAM_SCREW_HEAD_H : 0);
            const box = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
            parts.set(key, was ? {top: Math.max(top, was.top), box: box.map((v, k) => k < 2 ? Math.min(v, was.box[k]) : Math.max(v, was.box[k]))} : {top, box});
          }
        }
      }
    }
    return [...parts.values()].filter(p => p.top + st.clear_z > z).map(({box: [x0, y0, x1, y1]}) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]);
  }

  /** The way at the top of the travel from work point `at` to `goal`, round every clamp and cam and inside the travel (machine
   *  offset `zero` of the work origin); null when there is none. */
  _wayRound(at, goal, zero) {
    const {st} = this.settings, travel = TRAVEL.map((t, k) => this.g.settings[130 + k] ?? t);
    return routeWide([at[0], at[1]], goal, this._tallShapes(), st.bit_d / 2, st.clear,
      [-travel[0] - zero[0], -travel[1] - zero[1], -zero[0], -zero[1]]);
  }

  /** Parks the head at the back of the travel, out of the way of the sheet and the clamps, or (back false) brings it to the
   *  zero corner, where a run starts, still at the top. The bit is lifted straight to the top first, then goes around
   *  every clamp and cam, however high it is. The whole way is found before anything moves; with no way nothing is sent. */
  async _drive(back) {
    const g = this.g, n = this.aborts, {st} = this.settings, what = back ? 'Park at the back' : 'Back to the zero corner';
    const no = why => { this.say(`${what}: not moved, ${why}`); };
    const live = () => n === this.aborts && !g.lost;
    if (!g.homed) return no('the machine is not homed in this session (key 2).');
    if (this.zeroFirst && !(this.xySet && this.z0Here)) return no('no zero set on this connection, so the clamps\' places are not known (key 1).');
    const off = await g54(g);
    if (!live()) return;
    if (!off.G54 || off.G54.every(v => Math.abs(v) < 1e-9)) return no('the zero could not be read, or was never set (key 1).');
    const zero = off.G54.map((v, k) => v + (off.G92?.[k] ?? 0));
    if (!await g.waitStopped(2.0) || !live() || !g.state.startsWith('Idle')) return live() ? no(`the machine is ${g.state}, not Idle.`) : undefined;
    const at = g.mpos.map((m, k) => m - zero[k]), top = Math.max(TOP_Z, g.mpos[2]), tip = top - zero[2];
    if (tip < THICK + st.clear_z) return no(`at the top of the travel the bit is only ${fixed(tip, 1)} mm over the zero, and it takes ${fmtG(THICK + st.clear_z)} to pass over any sheet. Z+ on the zero screen (key 1) lifts it.`);
    const travel = TRAVEL.map((t, k) => g.settings[130 + k] ?? t), seat = this.fx.ZF_AT;
    const goal = back ? [seat, -PARK_BACK - zero[1]] : [seat, seat];
    if (goal.some((v, k) => v + zero[k] > 1e-6 || v + zero[k] < -travel[k] - 1e-6)) return no(`${back ? 'the back' : 'the zero corner'} is outside the machine's travel: check the zero (key 1).`);
    if (this._tallShapes(tip + st.stickout).length) return no('the collet nut would not pass over the clamps: check the stick-out in Settings.');
    const way = this._wayRound(at, goal, zero);
    if (!way) return no('there is no way inside the travel that keeps the bit clear of the clamps and cams from here: jog it clear on the zero screen (key 1), then Esc.');
    const stops = way.map(p => p.map((v, k) => v + zero[k]));
    const go = async (line, to) => {
      if (this.hiddenAt !== null) { this.say(`${what}: stopped on the way, the window was hidden. Press the key again to go on.`); return false; }
      const alarms = g.alarms, t0 = g.clock.now(), [res] = await g.command(line);
      let still = false;                 // looked at once a second: an alarm or a lost link ends the wait
      while (res === 'ok' && !still && live() && g.alarms === alarms && g.stale() < 3 && g.clock.now() - t0 < 60) still = await g.waitStopped(1.0);
      if (n !== this.aborts) return false;
      if (g.lost) { this.say(`${what}: ${g.lost}. The head may still be moving: press the e-stop if it does not stop.`); return false; }
      if (!still && g.stale() >= 3) { this.say(`${what}: no status from the controller for ${g.stale().toFixed(0)} s. Press the e-stop if the head still moves.`); return false; }
      const there = still && g.alarms === alarms && g.state.startsWith('Idle') && to.every((v, k) => v === null || Math.abs(g.mpos[k] - v) < 0.1);
      if (!there) this.say(`${what}: stopped on the way (${line}: ${g.alarms === alarms ? `${res}, the machine is ${g.state}` : `ALARM:${g.alarm}`}). Look at the head before moving it again.${g.alarms === alarms ? '' : HOME_LOW}`);
      return there;
    };
    this.say(`${what}: spindle off, lifting to the top, then around the clamps...`);
    if (!await go('M5', [])) return;
    if (!await go(`G53 G0 Z${f3(top)}`, [null, null, top])) return;
    for (const [x, y] of stops) if (!await go(`G53 G0 X${f3(x)} Y${f3(y)}`, [x, y])) return;
    this.say(back ? `Parked at the back, ${fmtG(PARK_BACK)} mm short of the end of the travel. Key 5 brings the head back to the zero corner.` : 'At the zero corner, at the top of the travel.');
  }

  /** Simulator only: homes (unless already homed with a way round the clamps from here: then it only lifts), then does both zero steps as by hand, moving
   *  the head there itself. No homing question: nothing real moves. STOP or A ends it at any point. */
  async _simSetup() {
    if (this._cannotHome()) return;
    const g = this.g, n = this.aborts;
    const go = async line => {
      const [res] = await g.command(line);
      if (res !== 'ok') { this.say(`${line}: ${res}`); return false; }
      if (n !== this.aborts) return false;
      return await g.waitStopped(60) && n === this.aborts;
    };
    const [x, y] = this.simRig(), seat = this.fx.ZF_AT;
    const wayHere = () => this._wayRound([g.mpos[0] - x, g.mpos[1] - y], [seat, seat], [x, y]);
    let way = null;
    if (g.homed) {
      // Homed in this session with no alarm or reset since (grbl.js): the head's place is known, so no second $H,
      // which takes its time at the $24/$25 rates. It lifts to where homing leaves Z, then goes on as below.
      this.busy = 'simSetup';
      this.say('Simulator: already homed, so no homing: lifting and setting the zero...');
      if (!await go(`G53 G0 Z${f3(TOP_Z)}`)) return;
      way = wayHere();
    }
    if (!way) {
      this.busy = 'homing'; this.homeAt = g.resetSeen;
      this.say('Simulator: homing and setting the zero...');
      const [res] = await g.command('$H', 60);
      this._sayHomed(res, n);
      if (res !== 'ok' || n !== this.aborts) return;
      this.busy = 'simSetup';
      if (!await g.waitStopped(5) || n !== this.aborts) return;        // the place after homing, not the last report from before it
      way = wayHere();
      if (!way) { this.say('Simulator: zero not set, there is no way around the clamps to the zero corner with these settings.'); return; }
    }
    this.mode = 'zero1';
    try {
      for (const [wx, wy] of way) if (!await go(`G53 G0 X${f3(x + wx)} Y${f3(y + wy)}`)) return;
      await this._zero({type: 'confirm'});
      if (this.mode !== 'zero2' || !await go(`G53 G0 Z${f3(SIM_Z0)}`)) return;
      await this._zero({type: 'confirm', at: Infinity});      // no double press: with the simulator sped up, the move down can take about as long as the wait
    } finally {
      if (this.mode === 'zero1' || this.mode === 'zero2') this.mode = 'menu';
    }
  }

  /** The homing question: only 'homeYes' sends $H. */
  async _home(a) {
    if (a.type === 'no' || a.type === 'back') { this._noHome(); return; }
    if (a.type !== 'homeYes') return false;
    this.mode = 'menu';
    if (this._cannotHome()) return;
    const n = this.aborts;
    this.busy = 'homing'; this.homeAt = this.g.resetSeen;      // what 'abort' looks for while $H is awaited
    this.say('Homing ($H)...');
    const [res] = await this.g.command('$H', 60);
    this._sayHomed(res, n);
  }

  /** An `ok` after a stop is not said: GRBL answers a homing that was stopped with one too. */
  _sayHomed(res, n) { if (res !== 'ok' || n === this.aborts) this.say(`$H: ${res}`); }

  _noHome() {
    this.mode = 'menu';
    this.say('Homing cancelled: $H was not sent.');
  }

  async _pick(letter) {
    const sheet = Object.hasOwn(this.src.sheets, letter) ? this.src.sheets[letter] : null;
    if (!sheet) return;
    const text = typeof this.src.dxf === 'function' ? this.src.dxf(sheet.name) : this.src.dxf[sheet.name];
    if (readPolys(text).length < 2) { this.say(`Sheet ${letter} has no pockets: it needs no CNC (knife it to size).`); return; }
    const settings = this.settings, n = this.aborts;
    // how high the bit can go over this zero, read now (the last report's offset can be older than the zero), less the lift, which raises the whole program
    const off = this.g.homed ? await g54(this.g) : {};
    if (n !== this.aborts || settings !== this.settings) return;
    if (this.g.homed && !off.G54) {
      this.say(`Sheet ${letter} not planned: the controller did not tell its zero ($#). Wait until the head stands still, then pick it again.`);
      return;
    }
    const room = off.G54 && off.G54.some(v => Math.abs(v) >= 1e-9) ? TOP_Z - off.G54[2] - (off.G92?.[2] ?? 0) - settings.dryRun : Infinity;
    try {
      const plan = planSheet(letter, settings.st, settings.absent, this.src, room);
      this.planned = {plan, lines: gcode(plan), dryLines: dryGcode(plan), settings};
      this.outline = false;
      this.mode = 'plan';
    } catch (e) {
      if (!(e instanceof PlanError)) throw e;
      this.say(`Cannot plan: ${e.message}`);
    }
  }

  async _zero(a) {
    const g = this.g, s = this.step, n = this.aborts;
    // A zero taken before homing (or after an alarm dropped homed) sets the work origin from an unknown position.
    if ((a.type === 'confirm' || a.type === 'zOnly') && !g.homed) { this.say(NOT_HOMED_ZERO); return; }
    if (a.type === 'back') { g.realtime(RT_JOG_CANCEL); this.mode = 'menu'; }
    else if (a.type === 'jog') {
      if (!Object.hasOwn(JOG, a.axis) || (a.dir !== 1 && a.dir !== -1)) return false;
      const d = [0, 0, 0]; d[JOG[a.axis]] = a.dir * s;
      return this._jog(...d);
    } else if (a.type === 'step') {
      if (!STEPS.includes(a.value)) return false;
      this.step = a.value;
    } else if (a.type === 'zOnly' && this.mode === 'zero1' && this.xySet) {
      this.mode = 'zero2'; this.askedAt = g.clock.now();
    } else if (a.type === 'confirm' && this.mode === 'zero1') {
      const at = this.fx.ZF_AT;
      const [res] = await g.command(`G10 L20 P1 X${f3(at)} Y${f3(at)}`);
      this.say(`Zero seat: X/Y set to ${fmtG(at)},${fmtG(at)} here: ${res}`);
      if (res === 'ok' && n === this.aborts) { this.mode = 'zero2'; this.askedAt = g.clock.now(); this.xySet = true; }
    } else if (a.type === 'confirm' && this.mode === 'zero2') {
      if (this._tooSoon(a)) return false;
      let [res] = await g.command('G10 L20 P1 Z0');
      this.say(`Z0 set here: ${res}`);
      if (res !== 'ok') return;
      // Z0 is here, at machine Z mz; the top is 0. mz is read from a report sent after the G10's ok with the
      // machine stopped, not the last one, which may predate the end of a jog.
      const fresh = await g.waitStopped(2.0);
      const mz = fresh && g.mpos ? g.mpos[2] : null;
      if (n !== this.aborts) return;
      if (mz === null) {
        this.say('Z0 set, but NOT lifted: no fresh position from the machine. Lift by hand (jog Z up) and check the zero ' +
          'before a run.');
      } else if (mz + ZERO_ROOM > -0.5) {
        this.say(`Z0 set, but NOT lifted: the bit is within ${ZERO_ROOM} mm of the top of travel (machine Z${mz.toFixed(1)}), so ` +
          'this is not the spoilboard. Lower the bit onto it and confirm again.');
      } else {
        const alarms = g.alarms;
        [res] = await g.command(`G53 G0 Z${f3(TOP_Z)}`);
        await g.waitStopped(30);         // the controller tells its zero ($#) only when it stands still
        if (n !== this.aborts) return;
        if (g.alarms !== alarms) { this.say(`Zero not finished: ALARM:${g.alarm} during the lift. Home, then set the zero again.`); return; }
        this.z0Here = true;              // the zero step is finished only here: a Z0 that is not on the spoilboard does not count
        this.mode = 'menu';
        this.say((res === 'ok' ? `Zero set; bit lifted to the top, Z${fixed(TOP_Z - mz, 1)}. ` : `Zero set; the lift to the top answered ${res}: check the machine. `) +
          'Pick a sheet (C-K).');
      }
    } else return false;
  }

  /** One jog at a time: a held key's repeats are dropped until the last jog has finished, so the head never keeps
   *  moving after the key is released (GRBL queues incremental jogs end to end). */
  _jog(dx, dy, dz) {
    const g = this.g;
    if (g.pending.length || !g.state.startsWith('Idle') || g.statusSeq < this.jogSeq + 2) return false;
    const axes = [['X', dx], ['Y', dy], ['Z', dz]].filter(([, v]) => v).map(([k, v]) => ` ${k}${f3(v)}`).join('');
    g.send(`$J=G91 G21${axes} F${dz ? 300 : 1000}`, 'jog');
    g.state = 'Jog';                     // until the next report: no second jog before this one shows
    this.jogSeq = g.statusSeq;
    return true;
  }

  async _preflight() {
    const {plan, settings} = this.planned;
    const probs = await preflight(this.g, plan, this.planned[this.outline ? 'dryLines' : 'lines'], settings.dryRun);
    // A real machine's rig is at the centred place until a zero is set on this connection; the stored G54 may be from before homing.
    if (this.zeroFirst && !(this.xySet && this.z0Here)) probs.push(NOT_ZEROED_HERE);
    for (const p of probs) this.say('Cannot run: ' + p);
    return probs.length === 0;
  }

  async _plan(a) {
    if (a.type === 'back') { this.mode = 'menu'; return; }
    if (a.type === 'toBack' || a.type === 'toZero') return this._drive(a.type === 'toBack');
    if ((a.type !== 'run' && a.type !== 'outline') || !this.planned || this.planned.settings !== this.settings) return false;
    if (this.spin) { this.say('Not started: the spindle may still be on. Press STOP first.'); return false; }
    const n = this.aborts;
    this.outline = a.type === 'outline';
    if (!await this._preflight() || n !== this.aborts) return;
    const {plan, settings} = this.planned;
    // after the page's first run only the clamps are asked: they are swung away and back at the stops of every run; a dry
    // run also asks its own two items, as nothing before it said that the spindle is off
    const items = (this.outline ? dryChecklist : checklist)(plan, this.fx, settings.absent);
    this.items = this.checked.general ? [clampItem(plan, this.fx, settings.absent), ...(this.outline ? items.slice(-2) : [])] : items;
    this.checkI = 0; this.askedAt = this.g.clock.now(); this.spun = false;
    this.checkFrom = this.messages.length;   // what is said from here on is shown in the checklist's window
    this.mode = 'check';
  }

  /** The spindle test turns no bit that stands in the zero seat's bore, where a run leaves it: straight up to the top first. */
  async _bitUp(n) {
    const g = this.g, alarms = g.alarms, up = () => g.mpos !== null && g.mpos[2] >= TOP_Z - 0.1;
    if (up()) return true;
    this.say('Spindle test: lifting the bit to the top first...');
    const [res] = await g.command(`G53 G0 Z${f3(TOP_Z)}`);
    const still = res === 'ok' && await g.waitStopped(20);
    if (n !== this.aborts) return false;
    if (still && up() && g.alarms === alarms && !g.lost && this.hiddenAt === null && g.state.startsWith('Idle')) return true;
    this.say(`Spindle test: not turned on, ${this.hiddenAt !== null ? 'the window was hidden. Press P again' : `the bit is not at the top (${res}, the machine is ${g.lost ?? g.state}). Look at the head first`}.`);
    return false;
  }

  /** Whether an answer is the second half of a double press on the question before. `a.at`: when it was pressed, on the
   *  link's clock (now, if not given): one that waited behind a slow frame is judged by its press, not by when it is read. */
  _tooSoon(a) { return (a.at ?? this.g.clock.now()) - this.askedAt < ANSWER_WAIT_S; }

  /** M5 from the checklist. Resolves to whether it was answered ok. Until then the spindle counts as on, so that STOP resets.
   *  After a STOP meanwhile it says nothing: STOP has. */
  async _spindleOff(n) {
    this.spin = this.spun = true;
    const [res] = await this.g.command('M5');
    if (n !== this.aborts) return false;
    if (res === 'ok') { this.spin = false; return true; }
    this.say(`M5 not confirmed (${res}): ` + (this.spin ? 'the spindle may still be on. Press STOP; if it still turns, press the e-stop.'
      : 'the controller restarted, which stops the spindle. Home before a run.'));
    return false;
  }

  async _check(a) {
    const g = this.g, n = this.aborts;
    if (a.type === 'yes' && this._tooSoon(a)) return false;
    const onSpindle = this.items[this.checkI] === SPINDLE_ITEM;
    if (a.type === 'spindleTest' && onSpindle) {
      const was = this.spin;             // what this screen sent, not a status report that may lag
      if (!was && !await this._bitUp(n)) return;
      let res = 'ok';
      if (was) { if (!await this._spindleOff(n)) return; }
      else {
        this.spin = this.spun = true;
        [res] = await g.command(`M3 S${this.planned.plan.st.rpm}`);
        if (n !== this.aborts) return;
      }
      this.say(`Spindle ${was ? 'off (M5)' : 'on (M3)'}: ${res}. Does it really start and stop? If not, it has its own ` +
        'switch: then switch it on by hand only when the bit has come up from Z0 at the start (Space pauses), and off at every stop and ' +
        'after the last pocket, before the bit goes down to Z0.');
    } else if (a.type === 'yes') {
      if (onSpindle) {                   // M5 every time: harmless when it is already off
        if (!await this._spindleOff(n)) return;
        this.say('Spindle off (M5): ok');
      }
      if (this.checkI + 1 < this.items.length) { this.checkI++; this.askedAt = g.clock.now(); return; }
      // The checklist may have taken minutes: the machine is checked again before the first line goes.
      const ok = await this._preflight();
      if (n !== this.aborts) return;
      if (!ok) { this.mode = 'plan'; return; }
      const {plan, settings} = this.planned;
      this.job = new Job(plan, this.program, settings.dryRun);
      this.jobDryRun = settings.dryRun;
      this._clearHold();
      g.realtime(RT_FEED_100);           // an override set since the last program's end is still on: every run starts at the plan's feeds
      this.job.start(g);
      if (!settings.dryRun && !this.outline) this.checked.general = true;   // a cut in the air confirms nothing for the first real cut
      this.mode = 'run';
      this.say(this.outline ? `Dry run of sheet ${plan.letter}: spindle off.` : `Running sheet ${plan.letter}.`);
    } else if (a.type === 'no' || a.type === 'back') {
      if (this.spin) {
        if (!await this._spindleOff(n)) return;
        this.say('Checklist stopped: spindle off (M5): ok. Nothing else was sent.');
      } else if (this.spun) this.say('Checklist stopped: the spindle is off; only the spindle test was sent.');
      else this.say('Checklist stopped: nothing was sent.');
      this.mode = 'plan';
    } else return false;
  }

  async _run(a) {
    const g = this.g, j = this.job;
    if (a.type === 'pause') {
      if (j.state === 'holding') return this._resume();
      j.hold(g);
      return j.state === 'holding';
    }
    if (a.type === 'continue' && j.state === 'at_stop') {
      await j.resumeStop(g);
      this._followJob();
    } else if (Object.hasOwn(FEED_KEYS, a.type) && this.jobActive) g.realtime(FEED_KEYS[a.type]);      // after the run, a press would change the next one
    else if (a.type === 'lift' && (j.state === 'error' || j.state === 'aborted')) {
      const [res] = await g.command(`G53 G0 Z${f3(TOP_Z)}`);
      if (res === 'ok') g.state = 'Run';                       // the last report is from before the lift: STOP goes by the state
      this.say(`Lift to the top: ${res}`);
    } else if (a.type === 'back' && ENDED.includes(j.state)) {
      this.mode = 'menu';
    } else return false;
  }

  /** Space on a held job: the cycle start goes once the machine stands (job.resume). After our own spindle stop, the
   *  spindle is restored and seen turning before it; a hold that is no longer ours to release (aborted, hidden again) stays. */
  async _resume() {
    const g = this.g, j = this.job, n = this.aborts, hides = this.hides;
    const still = () => n === this.aborts && hides === this.hides && j.state === 'holding' && !j._abortP && this.hiddenAt === null && !g.lost;
    // the first report sent after this call that says one of `want` about the spindle, or null
    const report = async (want, seconds) => {
      const seq = g.statusSeq, t0 = g.clock.now();
      while (still() && g.clock.now() - t0 < seconds) {
        g.poll();
        const seen = spindleIn(g.report);
        if (g.statusSeq > seq + 1 && want.includes(seen)) return seen;
        await g.clock.sleep(0.01);
      }
      return null;
    };
    if (!still()) return false;
    if (this.stopSent !== null || this.spindleStopped) {
      // look first: 0x9E toggles, and a stop or a restart may have landed without being seen
      const seen = await report(['on', 'off'], 1.0);
      if (seen === null) {
        if (still()) this.say('No status from the machine: still held.');
        return false;
      }
      let restarted = this.spindleStopped;       // seen off earlier and on now: a late restart
      if (seen === 'off') {
        this.spindleStopped = true;
        g.realtime(RT_SPINDLE_STOP);             // restore
        this.stopSent = null;                    // a hide from here on may stop it again
        if (await report(['on'], RESTART_WAIT_S) === null) {
          if (still()) this.say('Spindle did not restart: check it, then press Space again.');
          return false;
        }
        restarted = true;
      }
      if (restarted) {
        const t0 = g.clock.now();
        while (still() && g.clock.now() - t0 < j.plan.st.spinup) { g.poll(); await g.clock.sleep(0.05); }
      }
    }
    if (!await j.resume(g, still)) {
      if (still()) this.say(g.stale() > 1 || g.state.startsWith('Hold:0') ? 'No status from the machine: still held.' : `The machine has not come to a stop yet (${g.state}): still held. Press Space again.`);
      return false;
    }
    this._followJob();
    return true;
  }

  /** The run screen's lines (also on 'end'). */
  runText() {
    const j = this.job, g = this.g;
    if (!j || (this.mode !== 'run' && this.mode !== 'end')) return [];
    const done = j.doneLines(g), letter = j.plan.letter;
    const out = this.dryRunBanner ? [this.dryRunBanner] : [];
    out.push(`Sheet ${letter}: ${j.label}, lines ${done}/${j.nLines}, stops done ${j.stopsDone}`);
    if (j.state === 'at_stop') {
      const [kind, msg] = j.stopMsg;
      out.push(`STOPPED (${kind}): head lifted to Z${f3(j.plan.st.travel_z + this.jobDryRun)}, spindle commanded off (M5): wait until it has stopped.`,
        msg, 'Press C when done and hands are clear (A aborts).');
    } else if (j.state === 'stopping') out.push('Stopping for a clamp move: finishing the moves before it...');
    else if (j.state === 'holding') {
      const why = this.hiddenHold ? ' (the window was hidden)' : '';
      if (this.busy === 'pause') {
        out.push('Space pressed: the run goes on once the machine has stopped' + (this.outline ? ': the spindle is off (dry run). A aborts.'
          : ' and the spindle turns: KEEP CLEAR. A aborts (stops it).'));
      } else out.push(this.outline ? `PAUSED (feed hold)${why}: the spindle is off (dry run). Space resumes, A aborts.`
        : this.spindleStopped && spindleIn(g.report) !== 'on'
        ? `PAUSED (feed hold)${why}: the spindle is stopped. Space restarts it, then resumes; A aborts.`
        : `PAUSED (feed hold)${why}: the SPINDLE IS STILL TURNING. Space resumes, A aborts (stops it).`);
    } else if (j.state === 'error' || j.state === 'aborted') out.push(j.message, 'L lifts Z to the top; Esc goes back.');
    else if (j.state === 'done' && this.outline) out.push(`Dry run of sheet ${letter} done: nothing was cut. In the cut the nut and the spindle ride ` +
      `${fmtG(j.plan.st.travel_z + this.jobDryRun + j.plan.st.overcut)} mm lower than they just did. ${this._bitDown(j.plan)}Esc back.`);
    else if (j.state === 'done') out.push(`Sheet ${letter} done. ${this._bitDown(j.plan)}Knife the tabs, lift the pieces out. Esc back.`);
    return out;
  }

  /** What the end of a run says of the bit left in the zero seat. */
  _bitDown(plan) {
    return seatFits(plan.st) ? `The bit stands at Z${f3(this.jobDryRun)} in the zero corner: do not jog it sideways; after Esc, key 4 lifts it and parks the head at the back. ` : '';
  }
}
