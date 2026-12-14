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
import {RT_HOLD, RT_RESET, RT_JOG_CANCEL, RT_FEED_100, RT_FEED_PLUS, RT_FEED_MINUS, RT_SPINDLE_STOP} from './grbl.js';
import {Job, preflight, checklist, SPINDLE_ITEM} from './job.js';
import {DEFAULTS, PlanError, planSheet} from './cam.js';
import {gcode, f3, fmtG} from './gcode.js';
import {readPolys} from './dxf.js';
import {clampName} from './fixture.js';

export const STEPS = [0.1, 1.0, 10.0];
export const HIDE_SPINDLE_S = 30.0;      // hidden this long while held: stop the spindle
export const RESTART_WAIT_S = 5.0;       // for a report that shows the spindle on again
export const SIM_Z_TOP = -1.0;           // machine Z homing leaves the head at ($27 pull-off 1): the button's lift when it does not home
export const NOT_HOMED_ZERO = 'Zero not set: the machine is not homed in this session. Home first (Escape, then key 2, $H). In Alarm, jogging needs an unlock first (the Clear (unlock) button or key u, $X).';
export const NOT_ZEROED_HERE = 'no zero set on this connection: set the zero (key 1) before a run; the rig is not placed until then';
export const ZERO_LIFT = 10.0;          // mm the bit lifts to after Z0 is set: at 5 the tip is still inside the zero seat's cone
export const SIM_Z0 = -45.0;            // machine Z the simulator's button takes as the spoilboard

const ACTIVE = ['ready', 'running', 'stopping', 'at_stop', 'holding'];
const ENDED = ['done', 'error', 'aborted'];
const JOG = {x: 0, y: 1, z: 2};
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
  constructor({g, fx, src, settings = {}, log = () => {}, simRig = null, zeroFirst = false}) {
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
    this.planned = null;                 // {plan, lines, settings} of the plan on screen
    this.job = null;
    this.jobDryRun = 0;                  // the dry-run lift the job on screen was built with
    this.step = 1.0;
    this.xySet = false;                  // X/Y set at the zero seat in this session: Z0 alone is offered
    this.z0Here = false;                 // Z0 set in this session: with xySet, the zero a run needs (zeroFirst)
    this.items = [];
    this.checkI = 0;
    this.spin = false;                   // M3 sent from the checklist and not yet followed by M5
    this.spun = false;                   // any spindle command sent from this checklist
    this.busy = null;                    // the action awaiting the controller
    this.jogSeq = -9;
    this.aborts = 0;                     // an action that was awaiting when 'abort' came goes no further
    this.aborting = 0;                   // aborts still waiting on the machine: every other action is dropped
    this.hiddenAt = null;                // when the page was hidden (the link's clock)
    this._clearHold();
    this.say('Pick a sheet (C-K); set the zero, or home.');
    if (Object.keys(settings).length) this.setSettings(settings);
  }

  say(s) { this.messages.push(s); this.messageTimes.push(new Date().toTimeString().slice(0, 8)); this.log('# ' + s); }

  get sheet() { return this.planned?.plan.letter ?? null; }
  get alarmed() { return this.g.state.startsWith('Alarm'); }
  /** The settings panel is disabled: from the checklist to the end of the run, and while the controller is awaited. */
  get locked() { return this.mode === 'check' || this.mode === 'run' || this.busy !== null || this.aborting > 0; }
  get jobActive() { return this.job !== null && ACTIVE.includes(this.job.state); }
  /** Whether the page's beforeunload warning must be armed. */
  get armed() { return this.jobActive || this.spin; }
  get dryRunBanner() {
    const d = this.mode === 'run' || this.mode === 'end' ? this.jobDryRun : this.settings.dryRun;
    return d ? `DRY RUN: cutting ${fmtG(d)} mm in the air` : '';
  }

  /** May the app be left ? {ok, why}. */
  canLeave() {
    if (this.jobActive) return {ok: false, why: 'A job is running: abort it first.'};
    if (this.spin) return {ok: false, why: 'The spindle test is on: stop the checklist first.'};
    if (!this.g.lost && !/^(Idle|Alarm|Sleep)/.test(this.g.state)) {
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
    const job = this.job;
    if (!job || this.mode !== 'run') { this.g.poll(); return; }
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
      if (this.job.message) this.say(this.job.message);
    }
  }

  // ---- page events --------------------------------------------------------------------------------------------
  hidden() {
    if (this.hiddenAt === null) this.hiddenAt = this.g.clock.now();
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
      job.toggleHold(g);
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
      this.job.message = 'Aborted: the tab was frozen. If the spindle still turns, press the e-stop. Re-home before the next run.';
      g.homed = false; g.pending = [];
      g.realtime(RT_HOLD); g.realtime(RT_RESET);
      this._followJob();
    } else if (this.spin) {              // the checklist's spindle test
      g.homed = false; g.pending = [];
      g.realtime(RT_HOLD); g.realtime(RT_RESET);
      this.spin = false; this.mode = 'plan';
      this.say('The tab was frozen during the spindle test: reset sent. Re-home before a run.');
    }
  }

  // ---- actions ------------------------------------------------------------------------------------------------
  /** $X from any screen (the header button): sent only in Alarm, where jogging is refused until unlocked. */
  async _unlockHere() {
    if (!this.alarmed) { this.say('Unlock is only needed in Alarm: nothing sent.'); return false; }
    this.busy = 'unlock';
    try {
      const [res] = await this.g.command('$X');
      this.say(`$X: ${res}. Unlocked for jogging only: a run still needs homing.`);
      return true;
    } finally { this.busy = null; }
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
    const g = this.g, setup = this.busy === 'simSetup';
    this.aborts++;
    const asked = this.mode === 'home';        // the homing question is closed; whatever moves is still stopped below
    if (asked) this._noHome();
    if (this.job && (this.mode === 'run' || this.mode === 'end') && !['done', 'aborted'].includes(this.job.state)) {
      await this.job.abort(g);
      this._clearHold();
      if (this.mode === 'run') this._followJob(); else this.say(this.job.message);
      return true;
    }
    if (g.state.startsWith('Jog')) { g.realtime(RT_JOG_CANCEL); return true; }
    if (setup) {                          // a move just written shows as Idle until it is answered: wait, then stop it
      const t0 = g.clock.now();
      while (g.pending.length && !g.lost && g.clock.now() - t0 < 2.0) { g.poll(); await g.clock.sleep(0.01); }
    }
    if (setup || this.busy === 'homing' || this.spin || /^(Run|Hold|Home)/.test(g.state)) {
      g.realtime(RT_HOLD);
      if (this.busy !== 'homing') await g.waitStopped(5.0);
      g.realtime(RT_RESET);
      g.homed = false; g.pending = [];
      this.spin = false;
      if (this.mode === 'check') this.mode = 'plan';
      this.say('Stopped: reset sent (spindle off). Re-home before a run.');
      return true;
    }
    return asked;
  }

  async _menu(a) {
    const g = this.g;
    if (a.type === 'home') {             // asked first: the head moves as soon as $H goes
      this.mode = 'home';
    } else if (a.type === 'unlock') {
      const [res] = await g.command('$X');
      this.say(`$X: ${res}. Unlocked for jogging only: a run still needs homing.`);
    } else if (a.type === 'zero') {
      // The screen opens unhomed too: its jog keys are the only way to move the head off a pressed switch.
      this.mode = 'zero1';
      if (!g.homed) this.say(NOT_HOMED_ZERO);
    } else if (a.type === 'sheet') {
      this._pick(a.letter);
    } else if (a.type === 'simSetup' && this.simRig) {
      await this._simSetup();
    } else return false;
  }

  /** Simulator only: homes (unless already homed: then it only lifts), then does both zero steps as by hand, moving
   *  the head there itself. No homing question: nothing real moves. STOP or A ends it at any point. */
  async _simSetup() {
    const g = this.g, n = this.aborts;
    const go = async line => {
      const [res] = await g.command(line);
      if (res !== 'ok') { this.say(`${line}: ${res}`); return false; }
      if (n !== this.aborts) return false;
      return await g.waitStopped(60) && n === this.aborts;
    };
    if (g.homed) {
      // Homed in this session with no alarm or reset since (grbl.js): the head's place is known, so no second $H,
      // which takes its time at the $24/$25 rates. It lifts to where homing leaves Z, then goes on as below.
      this.busy = 'simSetup';
      this.say('Simulator: already homed, so no homing: lifting and setting the zero...');
      if (!await go(`G53 G0 Z${f3(SIM_Z_TOP)}`)) return;
    } else {
      this.busy = 'homing';
      this.say('Simulator: homing and setting the zero...');
      const [res] = await g.command('$H', 60);
      this.say(`$H: ${res}`);
      if (res !== 'ok' || n !== this.aborts) return;
      this.busy = 'simSetup';
    }
    const [x, y] = this.simRig();
    this.mode = 'zero1';
    try {
      if (!await go(`G53 G0 X${f3(x + this.fx.ZF_AT)} Y${f3(y + this.fx.ZF_AT)}`)) return;
      await this._zero({type: 'confirm'});
      if (this.mode !== 'zero2' || !await go(`G53 G0 Z${f3(SIM_Z0)}`)) return;
      await this._zero({type: 'confirm'});
    } finally {
      if (this.mode === 'zero1' || this.mode === 'zero2') this.mode = 'menu';
    }
  }

  /** The homing question: only 'homeYes' sends $H. */
  async _home(a) {
    if (a.type === 'no' || a.type === 'back') { this._noHome(); return; }
    if (a.type !== 'homeYes') return false;
    this.mode = 'menu';
    this.busy = 'homing';                // what 'abort' looks for while $H is awaited
    this.say('Homing ($H)...');
    const [res] = await this.g.command('$H', 60);
    this.say(`$H: ${res}`);
  }

  _noHome() {
    this.mode = 'menu';
    this.say('Homing cancelled: $H was not sent.');
  }

  _pick(letter) {
    const sheet = Object.hasOwn(this.src.sheets, letter) ? this.src.sheets[letter] : null;
    if (!sheet) return;
    const text = typeof this.src.dxf === 'function' ? this.src.dxf(sheet.name) : this.src.dxf[sheet.name];
    if (readPolys(text).length < 2) { this.say(`Sheet ${letter} has no pockets: it needs no CNC (knife it to size).`); return; }
    const settings = this.settings;
    try {
      const plan = planSheet(letter, settings.st, settings.absent, this.src);
      this.planned = {plan, lines: gcode(plan), settings};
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
      this.mode = 'zero2';
    } else if (a.type === 'confirm' && this.mode === 'zero1') {
      const at = this.fx.ZF_AT;
      const [res] = await g.command(`G10 L20 P1 X${f3(at)} Y${f3(at)}`);
      this.say(`Zero seat: X/Y set to ${fmtG(at)},${fmtG(at)} here: ${res}`);
      if (res === 'ok' && n === this.aborts) { this.mode = 'zero2'; this.xySet = true; }
    } else if (a.type === 'confirm' && this.mode === 'zero2') {
      let [res] = await g.command('G10 L20 P1 Z0');
      this.say(`Z0 set here: ${res}`);
      if (res !== 'ok') return;
      // Z0 is here, so Z10 is machine Z mz + ZERO_LIFT; the top is 0. mz is read from a report sent after the G10's ok with the
      // machine stopped, not the last one, which may predate the end of a jog.
      const fresh = await g.waitStopped(2.0);
      const mz = fresh && g.mpos ? g.mpos[2] : null;
      if (n !== this.aborts) return;
      if (mz === null) {
        this.say('Z0 set, but NOT lifted: no fresh position from the machine. Lift by hand (jog Z up) and check the zero ' +
          'before a run.');
      } else if (mz + ZERO_LIFT > -0.5) {
        this.say(`Z0 set, but NOT lifted: the bit is within ${ZERO_LIFT} mm of the top of travel (machine Z${mz.toFixed(1)}), so ` +
          'this is not the spoilboard. Lower the bit onto it and confirm again.');
      } else {
        [res] = await g.command(`G90 G54 G0 Z${ZERO_LIFT}`);
        this.z0Here = true;              // the zero step is finished only here: a Z0 that is not on the spoilboard does not count
        this.mode = 'menu';
        this.say((res === 'ok' ? 'Zero set; bit lifted to Z' + ZERO_LIFT + '. ' : `Zero set; the lift to Z${ZERO_LIFT} answered ${res}: check the machine. `) +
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
    const {plan, lines, settings} = this.planned;
    const probs = await preflight(this.g, plan, lines, settings.dryRun);
    // A real machine's rig is at the centred place until a zero is set on this connection; the stored G54 may be from before homing.
    if (this.zeroFirst && !(this.xySet && this.z0Here)) probs.push(NOT_ZEROED_HERE);
    for (const p of probs) this.say('Cannot run: ' + p);
    return probs.length === 0;
  }

  async _plan(a) {
    if (a.type === 'back') { this.mode = 'menu'; return; }
    if (a.type !== 'run' || !this.planned || this.planned.settings !== this.settings) return false;
    const n = this.aborts;
    if (!await this._preflight() || n !== this.aborts) return;
    this.items = checklist(this.planned.plan, this.fx);
    this.checkI = 0; this.spin = this.spun = false;
    this.mode = 'check';
  }

  async _check(a) {
    const g = this.g, n = this.aborts;
    const onSpindle = this.items[this.checkI] === SPINDLE_ITEM;
    if (a.type === 'spindleTest' && onSpindle) {
      const was = this.spin;             // what this screen sent, not a status report that may lag
      this.spin = !was; this.spun = true;
      const [res] = await g.command(was ? 'M5' : `M3 S${this.planned.plan.st.rpm}`);
      this.say(`Spindle ${was ? 'off (M5)' : 'on (M3)'}: ${res}. Does it really start and stop? If not, it has its own ` +
        'switch: then switch it off by hand at every stop.');
    } else if (a.type === 'yes') {
      if (onSpindle) {                   // M5 every time: harmless when it is already off
        const [res] = await g.command('M5');
        this.spin = false; this.spun = true;
        this.say(`Spindle off (M5): ${res}`);
        if (n !== this.aborts) return;
      }
      if (this.checkI + 1 < this.items.length) { this.checkI++; return; }
      // The checklist may have taken minutes: the machine is checked again before the first line goes.
      const ok = await this._preflight();
      if (n !== this.aborts) return;
      if (!ok) { this.mode = 'plan'; return; }
      const {plan, lines, settings} = this.planned;
      this.job = new Job(plan, lines, settings.dryRun);
      this.jobDryRun = settings.dryRun;
      this._clearHold();
      this.job.start(g);
      this.mode = 'run';
      this.say(`Running sheet ${plan.letter}.`);
    } else if (a.type === 'no' || a.type === 'back') {
      if (this.spin) {
        const [res] = await g.command('M5');
        this.spin = false;
        this.say(`Checklist stopped: spindle off (M5): ${res}. Nothing else was sent.`);
      } else if (this.spun) this.say('Checklist stopped: the spindle is off; only the spindle test was sent.');
      else this.say('Checklist stopped: nothing was sent.');
      this.mode = 'plan';
    } else return false;
  }

  async _run(a) {
    const g = this.g, j = this.job;
    if (a.type === 'pause') {
      if (j.state === 'holding') return this._resume();
      j.toggleHold(g);
      return j.state === 'holding';
    }
    if (a.type === 'continue' && j.state === 'at_stop') {
      await j.resumeStop(g);
      this._followJob();
    } else if (a.type === 'feedPlus') g.realtime(RT_FEED_PLUS);
    else if (a.type === 'feedMinus') g.realtime(RT_FEED_MINUS);
    else if (a.type === 'feed100') g.realtime(RT_FEED_100);
    else if (a.type === 'lift' && (j.state === 'error' || j.state === 'aborted')) {
      const [res] = await g.command('G53 G0 Z-2');
      this.say(`Lift to the top: ${res}`);
    } else if (a.type === 'back' && ENDED.includes(j.state)) {
      this.mode = 'menu';
    } else return false;
  }

  /** Space on a held job. After our own spindle stop, the spindle is restored and seen turning before the cycle
   *  start; a hold that is no longer ours to release (aborted, hidden again) stays. */
  async _resume() {
    const g = this.g, j = this.job, n = this.aborts;
    const still = () => n === this.aborts && j.state === 'holding' && !j._abortP && this.hiddenAt === null && !g.lost;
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
    if (!still()) return false;
    j.toggleHold(g);
    this._followJob();
    return true;
  }

  /** The run screen's lines (also on 'end'). */
  runText() {
    const j = this.job, g = this.g;
    if (!j || (this.mode !== 'run' && this.mode !== 'end')) return [];
    const done = j.doneLines(g), letter = j.plan.letter;
    const out = this.dryRunBanner ? [this.dryRunBanner] : [];
    out.push(`Sheet ${letter}: ${j.label}  lines ${done}/${j.nLines}  stops done ${j.stopsDone}`);
    if (j.state === 'at_stop') {
      const [kind, msg] = j.stopMsg;
      out.push(`STOPPED (${kind}): head lifted to Z${f3(j.plan.st.safe_z)}, spindle commanded off (M5): wait until it has stopped.`,
        msg, 'Press C when done and hands are clear (A aborts).');
    } else if (j.state === 'stopping') out.push('Stopping for a clamp move: finishing the moves before it...');
    else if (j.state === 'holding') {
      const why = this.hiddenHold ? ' (the window was hidden)' : '';
      out.push(this.spindleStopped && spindleIn(g.report) !== 'on'
        ? `PAUSED (feed hold)${why}: the spindle is stopped. Space restarts it, then resumes; A aborts.`
        : `PAUSED (feed hold)${why}: the SPINDLE IS STILL TURNING. Space resumes, A aborts (stops it).`);
    } else if (j.state === 'error' || j.state === 'aborted') out.push(j.message, 'L lifts Z to the top; Esc goes back.');
    else if (j.state === 'done') out.push(`Sheet ${letter} done. Knife the tabs, lift the pieces out. Esc back.`);
    return out;
  }
}
