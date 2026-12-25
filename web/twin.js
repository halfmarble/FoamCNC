// @ts-check
// The twin: what the 3D view draws, made from what the link reports and what the app does (see
// docs/architecture.md). Pure ES module, no DOM, no three.js (node, deno, page).
//
// Inputs. attach(grbl) adds grbl.js observers (status, sent, reply, lost, stopped); each only appends to a queue, so
// nothing slow runs on the receive path. event(name, data) queues an app event. frame(now) drains the queue in order,
// does every stamp and collision test, and returns the state (below). `now` is the link clock's seconds
// (grbl.clock.now()). The twin never writes to the link.
//
// Events (what session.js and job.js hold, in brackets):
//   'sheet'          {letter, T, absent = [], st = {}, reach = {}}   a sheet was planned (planned.plan.letter, plan.T,
//                                                        settings.absent, plan.st). A new letter or T starts a new blank.
//   'jobStart'       {lines, dryRun = 0, outline = false, plan = null, stopsDone = 0}   the job started (planned.lines = gcode(plan),
//                    with its (@STOP) comments; jobDryRun; planned.plan for the parked clamps). A twin attached
//                    mid-job passes job.stopsDone: the stops before it are taken as held, in order.
//   'jobStop'        {i}      the job is held at stop i (job.state 'at_stop', i = job.stopsDone)
//   'clampConfirmed' {i}      the operator confirmed stop i (resumeStop returned): the clamps take that stop's pose
//   'jobEnd'         {completed, message = ''}   the job ended: completed = job.state 'done'; else error or aborted
//   'zeroStep'       {step}   session.mode zero1 = 1, zero2 = 2, any other screen 0 (the zero seat is part of the fence)
//   'newBlank'       {}       a fresh blank: the stock's cuts are cleared
//   'rigMoved'       {}       the operator accepts that the rig moved: rigAt takes the last zero
//   'rigCentred'     {}       the simulator's setup button: rigAt goes to where the rig is centred for the zero seat
//                    (_centred(): X = -TX/2 - (PX + ZF_AT)/2, Y = -TY/2 - PY/2)
//
// State (frame's return):
//   tip [x, y, z]       the bit tip: machine X/Y; Z the height above the spoilboard: work Z once a G10 with Z has been
//                       answered ok and a report has carried the new WCO (zKnown), before that MPos Z + $132
//   mpos, zKnown, confidence 'reported' | 'between reports' | 'estimated' | 'unknown', reason (text, '' when none)
//   state               the last GRBL state reported;  homing (bool)
//   spindle {on, speed} from FS's speed and, in a report with Ov:, the A: field (S or C)
//   rigAt [x, y], rigFromZero   machine X/Y of the rig's datum corner, and whether a zero placed it
//   datum [x, y] | null the last WCO X/Y (where work 0,0 is);  zeroOff {mm, at} | null  a zero more than ZERO_OFF_MM
//                       (or the zero seat's bore radius, if less) from rigAt, waiting for 'rigMoved'
//   absent, parked      clamp names not fitted; {clamp name: +1 | -1} swung along their rails
//   stock               the HeightMap (rig frame: X0 Y0 the datum corner, Z0 the spoilboard), or null before a sheet;
//   stockDirty          its cell rectangle changed since the previous frame ({i0, i1, j0, j1}) or null
//   program             {line, lineCount, done, stopsReached, cutting, following, offset, drawn} | null; drawn: {line, at}, the
//                       program line and place of the bit as drawn, one report behind `line`
//   warnings            [{kind: 'collision' | 'spindleOff' | 'zeroOff', part, text}]: each names the part
//   staleSince          the time of the last report when the link is lost or silent over staleAfter s, else null
//   stopped             text once grbl.js detached the twin's observer, else null
//
// How the head moves: it is drawn one report behind, on the straight line between the last two reports, and never
// past the last one. While homing no report comes (sim.js realistic; real GRBL 1.1h as documented, not checked on a controller): the
// path is predicted from where it started and $24/$25/$27 and $110-$112 by the clock, marked 'estimated' ('unknown'
// from an unknown start; `rate` scales the clock for a sped-up simulator); a report that does come wins; the $H ok snaps to the homed position; an ALARM or a reset
// freezes it, unknown.
// Cuts: during a job the running program's reports go to viewmodel.js's ProgramCursor (follow, holdAt; cutting off for
// a dry run, whose lift is subtracted first). Otherwise, with the spindle on and Z known, the segment between two
// reports is stamped. Both stamp at the rig as drawn: machine position minus rigAt.
// Assumed, not checked on a machine: ZERO_OFF_MM, STALE_S, the centred starting rigAt (estimated), and that a report's WCO is
// the zero just set. The clamp collision test needs a sheet (its T sets the clamp heights); the rails need none.
// A page must call frame() while it is hidden too (a timer, not only requestAnimationFrame): the queue is unbounded.
import {DEFAULTS} from './cam.js';
import {obstacles, hardware, clampKind} from './fixture.js';
import {segmentToShapeDistance} from './geom.js';
import {ALARMS} from './grbl.js';
import {HeightMap} from './heightmap.js';
import {TRAVEL} from './job.js';
import {ProgramCursor, parkedAt} from './viewmodel.js';

export const ZERO_OFF_MM = 2.0;    // a zero farther than this from rigAt, or than the zero seat's bore radius if less,
                                   // asks whether the rig moved (assumed)
export const STALE_S = 1.0;        // no report for this long: the link is silent (reports come every 0.2 s)
export const EVENTS = Object.freeze(['sheet', 'jobStart', 'jobStop', 'clampConfirmed', 'jobEnd', 'zeroStep', 'newBlank',
  'rigMoved', 'rigCentred']);

const PIECE = 2.0;                 // collision tests run along a segment in pieces of this length (mm)
const lerp = (a, b, u) => [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u, a[2] + (b[2] - a[2]) * u];
const same = (a, b) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];

/** An in-memory {get, set} store (the page passes one over localStorage). */
export function memoryStore() {
  const m = new Map();
  return {get: k => m.get(k) ?? null, set: (k, v) => { m.set(k, v); }};
}

/**
 * Where homing has the head `elapsed` seconds after $H, from machine position `from`: Z, then X and Y together, each
 * seek to its switch at $25, pull off $27, locate at $24, pull off again (sim.js realistic's model). Switches: X and Y
 * at -$130 / -$131, Z at 0. settings: the link's {number: value}. Returns {m, seconds} (seconds: the whole cycle).
 * @param {number[]} from
 * @param {number} elapsed
 * @param {Record<number, number>} settings
 */
export function homingPose(from, elapsed, settings = {}) {
  const s = (/** @type {number} */ k, /** @type {number} */ d) => (Number.isFinite(settings[k]) ? settings[k] : d);
  const travel = [s(130, TRAVEL[0]), s(131, TRAVEL[1])], max = [s(110, 2000), s(111, 2000), s(112, 1200)];
  const seek = s(25, 1000), locate = s(24, 25), off = s(27, 1);
  const atSwitch = [-travel[0], -travel[1], 0], pulled = [-travel[0] + off, -travel[1] + off, -off];
  const m = [...from];
  let left = Math.max(0, elapsed), seconds = 0;
  for (const axes of [[2], [0, 1]]) {
    for (const [to, rate] of [[atSwitch, seek], [pulled, seek], [atSwitch, locate], [pulled, seek]]) {
      const speed = axes.map(k => Math.min(/** @type {number} */ (rate), max[k]) / 60);
      const target = /** @type {number[]} */ (to);
      const need = Math.max(...axes.map((k, i) => Math.abs(target[k] - m[k]) / speed[i]));
      seconds += need;
      const use = Math.min(left, need);
      axes.forEach((k, i) => {
        const d = target[k] - m[k], step = speed[i] * use;
        m[k] = Math.abs(d) <= step + 1e-9 ? target[k] : m[k] + Math.sign(d) * step;
      });
      left -= use;
    }
  }
  return {m, seconds};
}

export class Twin {
  /**
   * fx: fixture.json, already given to fixture.js's setFixture. machine: 'sim' or 'serial' (rigAt is stored apart for
   * each). store: {get(key), set(key, value)}. staleAfter: seconds without a report before staleSince is set.
   * @param {{fx: any, machine?: string, store?: {get: (k: string) => any, set: (k: string, v: any) => void},
   *   staleAfter?: number}} opts
   */
  constructor({fx, machine = 'sim', store = memoryStore(), staleAfter = STALE_S}) {
    this.fx = fx;
    this.machine = machine;
    this.store = store;
    this.staleAfter = staleAfter;
    this.rate = 1;                       // the machine's seconds per clock second (a sped-up simulator)
    /** @type {any[]} */
    this.queue = [];
    /** @type {any} */
    this.g = null;
    /** @type {null | (() => void)} */
    this._detach = null;
    this.st = {...DEFAULTS};
    this.reach = {};                     // how far each tip-bolt clamp is slid in (the plan's; fixture.js tipReach)
    this.letter = null;
    /** @type {number | null} */
    this.T = null;
    /** @type {string[]} */
    this.absent = [];
    /** @type {Record<string, number>} */
    this.parked = {};
    /** @type {HeightMap | null} */
    this.map = null;
    /** @type {any[] | null} */
    this._obs = null;
    this.zeroStep = 0;
    // A serial machine's rig starts at the centred place and stays there until the operator sets the zero: a place
    // remembered from an earlier zero is not reused on connect, since a zero taken before homing would then reappear.
    const saved = machine === 'sim' ? store.get(this._key()) : null;
    this.rigFromZero = Boolean(saved?.fromZero);
    // The simulator's rig is imaginary: a place remembered from an older fixture can leave the zero seat outside the
    // travel, so it is not used.
    const unreachable = machine === 'sim' && saved?.at &&
      [0, 1].some(k => saved.at[k] + fx.ZF_AT < -TRAVEL[k] || saved.at[k] + fx.ZF_AT > 0);
    if (unreachable) this.rigFromZero = false;
    this.rigAt = saved?.at && !unreachable ? [...saved.at] : this._centred();
    /** @type {number[] | null} */
    this.wco = null;
    this.zKnown = false;
    this._awaitZ = false;                // a G10 with Z was answered ok: Z is known once a report carries WCO
    this._awaitXY = false;               // the same for X/Y: then rigAt is checked against the new datum
    /** @type {null | {mm: number, at: number[]}} */
    this.zeroOff = null;
    /** @type {null | {t: number, m: number[]}} */
    this.prev = null;
    /** @type {null | {t: number, m: number[]}} */
    this.last = null;
    /** @type {number | null} */
    this.reportT = null;                 // when the last real report came (or the $H ok): staleSince counts from it
    this.state = '?';
    this.unknown = true;
    this.reason = 'position unknown: home';
    /** @type {any} */
    this.homing = null;
    this.snapEstimated = false;          // drawn at the homed position predicted, no report since
    this.spindleOn = false;
    this.speed = 0;
    /** @type {boolean | null} */
    this.acc = null;                     // the A: field's S or C, from the last report with Ov:
    /** @type {any} */
    this.job = null;
    /** @type {any[]} */
    this.hits = [];
    /** @type {string | null} */
    this.lost = null;
    /** @type {string | null} */
    this.stopped = null;
  }

  _key() { return `twin.rigAt.${this.machine}`; }

  get settings() { return this.g?.settings ?? {}; }

  get travel() {
    const s = this.settings;
    return TRAVEL.map((d, k) => (Number.isFinite(s[130 + k]) ? s[130 + k] : d));
  }

  /** Machine X/Y the datum corner has with the rig placed so that what the bit must reach (the zero seat, outside the
   *  datum corner, to the pocket's right edge) is centred in X; in Y the rig's own depth is centred. */
  get centred() { return this._centred(); }

  _centred() {
    const tr = this.g ? this.travel : TRAVEL;
    return [-tr[0] / 2 - (this.fx.PX + this.fx.ZF_AT) / 2, -tr[1] / 2 - this.fx.PY / 2];
  }

  /** Listens to a grbl.js link. Returns this. */
  attach(g) {
    this.detach();
    this.g = g;
    if (!this.rigFromZero && !(this.machine === 'sim' && this.store.get(this._key()))) this.rigAt = this._centred();
    const q = this.queue, now = () => g.clock.now();
    this._detach = g.observe({
      status: s => { q.push({k: 'status', t: s.t, s}); },
      sent: line => { q.push({k: 'sent', t: now(), line}); },
      reply: (line, answered) => { q.push({k: 'reply', t: now(), line, answered}); },
      lost: why => { q.push({k: 'lost', t: now(), why}); },
      stopped: e => { q.push({k: 'stopped', t: now(), why: String(e?.message ?? e)}); },
    });
    q.push({k: 'attach', t: now(), homed: g.homed, mpos: g.mpos ? [...g.mpos] : null, wco: g.wco ? [...g.wco] : null,
      state: g.state, statusT: g.statusT, lost: g.lost, homing: g.pending.length > 0 && g.pending[0].line === '$H'});
    return this;
  }

  detach() {
    if (this._detach) this._detach();
    this._detach = null;
  }

  /** An app event (see the header). Queued; applied by the next frame(). */
  event(name, data = {}) {
    if (!EVENTS.includes(name)) throw new Error(`twin: unknown event ${name}`);
    this.queue.push({k: 'event', t: this.g ? this.g.clock.now() : null, name, data});
  }

  // ---- draining ----------------------------------------------------------------------------------------------
  /** Applies everything queued, in order, and returns the state at time `now`. */
  frame(now) {
    const items = this.queue.splice(0);
    let first = null;
    for (const it of items) {
      try { this._apply(it); } catch (e) { if (first === null) first = e; }   // the rest of the batch still applies
    }
    if (first !== null) throw first;
    return this._state(now);
  }

  _apply(it) {
    switch (it.k) {
      case 'status': this._status(it.s); break;
      case 'sent': if (it.line.trim().toUpperCase() === '$H') this._homeStart(it.t); break;
      case 'reply': this._reply(it.line, it.answered, it.t); break;
      case 'lost':
        this.lost = it.why; this._endHoming(it.t); this._freeze(); this._stopFollowing();
        this.reason = `link lost: ${it.why}`;
        break;
      case 'stopped': this.stopped = `the view stopped following the machine: ${it.why}`; break;
      case 'event': this._event(it.name, it.data ?? {}); break;
      case 'attach':
        this.unknown = !it.homed;
        this.reason = it.homed ? '' : 'position unknown: home';
        if (it.state) this.state = it.state;
        if (it.wco) this.wco = it.wco;
        if (it.mpos) { this.prev = this.last = {t: it.t, m: it.mpos}; this.reportT = it.statusT || it.t; }
        if (it.lost) { this.lost = it.lost; this.reason = `link lost: ${it.lost}`; }
        if (it.homing) this._homeStart(it.t);
        break;
      default: break;
    }
  }

  _status(s) {
    this.state = s.state;
    if (s.wco) this.wco = [...s.wco];
    const r = s.report;
    if (r.WCO !== undefined) {
      if (this._awaitZ) { this.zKnown = true; this._awaitZ = false; }
      if (this._awaitXY) { this._awaitXY = false; this._zeroXY(); }
    }
    if (r.Ov !== undefined) this.acc = /[SC]/.test(r.A ?? '');
    const speed = parseFloat(String(r.FS ?? '').split(',')[1]);
    const wasOn = this.spindleOn;
    if (Number.isFinite(speed)) { this.speed = speed; this.spindleOn = speed > 0 && this.acc !== false; }
    if (!s.mpos) return;
    const before = this.last;
    const m = [...s.mpos];
    if (this.homing && !this.homing.reported && !/^Home/.test(s.state)) {
      // $H was sent while the head still moved (or this report was already on its way): the cycle has not begun.
      // The prediction starts over from here; it is not switched off, or the head would stand still until the ok.
      this.homing.t0 = s.t; this.homing.from = [...m];
      this.prev = this.last ?? {t: s.t, m};
    } else if (this.homing && !this.homing.reported) { this.homing.reported = true; this.prev = {t: s.t, m}; }
    else this.prev = this.last ?? {t: s.t, m};
    this.last = {t: s.t, m};
    this.reportT = s.t;
    this.snapEstimated = false;
    if (!this.unknown && this.reason.startsWith('$H refused')) this.reason = '';
    if (this.homing) { this.hits = []; return; }
    if (this.job?.following && this.wco) {
      const w = m.map((v, k) => v - /** @type {number[]} */ (this.wco)[k]);
      w[2] -= this.job.dryRun;
      this.job.mark = this.job.cursor.mark;
      this.job.cursor.follow(w);
    } else if (before) this._offProgram(before.m, m);
    this._check(before ? before.m : m, m, wasOn || this.spindleOn);
  }

  _reply(line, answered, t) {
    if (line === 'ok' && answered) {
      const u = answered.toUpperCase().replace(/\s/g, '');
      if (u === '$H') this._homeOk(t);
      else if (/^G10L20?P1/.test(u)) {
        if (/Z/.test(u)) this._awaitZ = true;
        if (/[XY]/.test(u)) this._awaitXY = true;
      }
    } else if (line.startsWith('error:') && answered && answered.toUpperCase().replace(/\s/g, '') === '$H') {
      // $H refused: no homing ran, the head is where the last report has it
      if (this.homing) {
        const m = this.last ? this.last.m : this._homePredicted(t);
        this.snapEstimated = !this.last;
        this.prev = this.last = {t, m};
        this.homing = null;
      }
      this.reason = `$H refused: ${line}` + (this.unknown ? ': position unknown, home' : '');
    } else if (line.startsWith('ALARM:')) {
      const code = parseInt(line.slice(6), 10) || 0;
      this._lose(t);
      this.reason = `ALARM:${code} (${ALARMS[code] ?? 'see GRBL docs'}): position unknown, home`;
    } else if (line.startsWith('Grbl ')) {
      this._lose(t);
      this.reason = this.reason.startsWith('ALARM') ? `${this.reason}; the controller reset`
        : 'the controller reset: position unknown, home';
    }
  }

  /** An alarm or a reset: the head freezes where it was last placed, the position is unknown, a job stops cutting. */
  _lose(t) {
    this._endHoming(t);
    this._freeze();
    this._stopFollowing();
    this.unknown = true;
  }

  _freeze() { if (this.last) this.prev = this.last; }

  /** A homing that ends without its ok: the head stays where it was last reported, or last predicted at time t. */
  _endHoming(t) {
    if (!this.homing) return;
    const reported = this.homing.reported && this.last;
    const m = reported ? /** @type {{m: number[]}} */ (this.last).m : this._homePredicted(t);
    this.snapEstimated = !reported;                     // a prediction: 'estimated', or 'unknown' from an unknown start
    this.prev = this.last = {t, m};
    this.homing = null;
  }

  _stopFollowing() { if (this.job) this.job.following = false; }

  _homeStart(t) {
    const from = this.last ? [...this.last.m] : [-this.travel[0] / 2, -this.travel[1] / 2, -this.travel[2] / 2];
    this.homing = {t0: t, from, known: !this.unknown, reported: false};
    this.hits = [];
    if (this.unknown) this.reason = 'homing from an unknown position: the path is a guess';
  }

  _homePredicted(t) { return homingPose(this.homing.from, (t - this.homing.t0) * this.rate, this.settings).m; }

  _homeOk(t) {
    if (!this.homing) return;                           // its ALARM came first: that $H failed
    const m = this.homing.reported && this.last ? this.last.m : homingPose(this.homing.from, Infinity, this.settings).m;
    this.snapEstimated = !this.homing.reported;
    this.prev = this.last = {t, m};
    this.reportT = t;
    this.homing = null;
    this.unknown = false;
    this.reason = '';
  }

  _zeroXY() {
    const w = /** @type {number[]} */ (this.wco);
    const at = [w[0], w[1]];
    if (!this.rigFromZero) {
      this.rigAt = at; this.rigFromZero = true; this.zeroOff = null;
      this.store.set(this._key(), {at, fromZero: true});
      return;
    }
    const mm = Math.hypot(at[0] - this.rigAt[0], at[1] - this.rigAt[1]);
    const limit = Math.min(ZERO_OFF_MM, this.fx.ZF_HOLE / 2);   // past the bore's radius the zero seat is judged wrong
    this.zeroOff = mm > limit ? {mm, at} : null;
  }

  _event(name, d) {
    if (name === 'sheet') {
      const fresh = !this.map || d.letter !== this.letter || d.T !== this.T;
      this.letter = d.letter ?? null;
      this.T = d.T;
      this.st = {...DEFAULTS, ...(d.st ?? {})};
      this.absent = [...(d.absent ?? [])];
      this.reach = {...(d.reach ?? {})};
      this.parked = {};
      this._obs = null;
      if (fresh) this._newMap();
    } else if (name === 'newBlank') {
      if (this.T !== null) this._newMap();
    } else if (name === 'jobStart') {
      const plan = d.plan ?? null;
      if (!this.map && plan) this._event('sheet', {letter: plan.letter, T: plan.T, absent: plan.absent, st: plan.st, reach: plan.reach});
      if (!this.map) throw new Error('twin: jobStart before a sheet');
      const offset = this.wco ? [this.wco[0] - this.rigAt[0], this.wco[1] - this.rigAt[1]] : [0, 0];
      const dryRun = d.dryRun ?? 0;
      const done = d.stopsDone ?? 0;
      const {last, wco} = this, from = !done && last && wco ? last.m.map((v, k) => v - wco[k] - (k === 2 ? dryRun : 0)) : undefined;
      const cursor = new ProgramCursor(d.lines, this.map, {cutting: !dryRun && !d.outline, offset, start: from});
      for (let i = 0; i < done; i++) cursor.holdAt(i);
      this.job = {cursor, dryRun, plan, following: true, mark: cursor.mark};
      this.parked = plan ? parkedAt(plan, cursor.stops, done) : {};
      this._obs = null;
    } else if (name === 'jobStop') {
      if (this.job?.following) this.job.cursor.holdAt(d.i);
    } else if (name === 'clampConfirmed') {
      if (this.job?.plan) { this.parked = parkedAt(this.job.plan, this.job.cursor.stops, d.i + 1); this._obs = null; }
    } else if (name === 'jobEnd') {
      if (this.job) {
        if (d.completed && this.job.following) this.job.cursor.advance(Infinity);
        this.job.following = false;
      }
      if (!d.completed) { this._freeze(); this.reason = d.message || 'the job was stopped'; }
    } else if (name === 'zeroStep') {
      this.zeroStep = d.step === 1 || d.step === 2 ? d.step : 0;
    } else if (name === 'rigCentred') {     // the simulator's setup button: the rig goes to its starting place
      const at = this._centred();
      this.rigAt = at; this.rigFromZero = true; this.zeroOff = null;
      this.store.set(this._key(), {at: [...at], fromZero: true});
      this._obs = null;
    } else if (name === 'rigMoved') {
      const at = this.zeroOff?.at ?? (this.wco ? [this.wco[0], this.wco[1]] : null);
      if (at) {
        this.rigAt = [...at]; this.rigFromZero = true; this.zeroOff = null;
        this.store.set(this._key(), {at: [...at], fromZero: true});
        this._obs = null;
      }
    }
  }

  _newMap() {
    const map = new HeightMap({T: /** @type {number} */ (this.T), sx: this.fx.BLANK_X, sy: this.fx.BLANK_Y,
      bitD: this.st.bit_d});
    map.dirty = {i0: 0, i1: map.nx - 1, j0: 0, j1: map.ny - 1};
    this.map = map;
    this.job = null;
  }

  // ---- geometry ------------------------------------------------------------------------------------------------
  _tipZ(m) {
    return this.zKnown && this.wco ? m[2] - this.wco[2] : m[2] + this.travel[2];
  }

  /** Machine position -> the rig frame (X0 Y0 the datum corner as drawn, Z the tip's height above the spoilboard). */
  _rig(m) { return [m[0] - this.rigAt[0], m[1] - this.rigAt[1], this._tipZ(m)]; }

  _offProgram(a, b) {
    if (!this.map || !this.zKnown || !this.spindleOn) return;
    this.map.stamp(this._rig(a), this._rig(b));
  }

  /** The bit's axis p = [x, y, z] (z the tip's height over the spoilboard) is inside the zero seat: the bore
   *  (ZF_HOLE) below ZF_FLOOR, the 45 degree cone above it. No warning there: the bit is meant to go in. */
  _inSeat(p) {
    const {ZF_AT, ZF_HOLE, ZF_FLOOR} = this.fx;
    return Math.hypot(p[0] - ZF_AT, p[1] - ZF_AT) <= ZF_HOLE / 2 + Math.max(0, p[2] - ZF_FLOOR);
  }

  /** The rig's parts as {name, ring, top, box}: the fence rails, and with a sheet the clamps, bolt heads and cams. */
  _obstacles() {
    if (this._obs) return this._obs;
    const {PX, PY, RW, RH, ZF_LUG} = this.fx;
    const ring = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
    const out = [['rail front', ring(-RW, -RW, PX + RW, 0)], ['rail back', ring(-RW, PY, PX + RW, PY + RW)],
      ['rail left', ring(-RW, 0, 0, PY)], ['rail right', ring(PX, 0, PX + RW, PY)]]
      .map(([name, r]) => ({name, ring: r, top: RH}));
    // the zero seat's lug (a square ring is enough: its chamfers are 4 mm and the bit is judged by its axis)
    out.push({name: 'zero seat lug', ring: ring(ZF_LUG[0], ZF_LUG[0], ZF_LUG[1], ZF_LUG[1]), top: RH});
    if (this.T !== null) {
      for (const ob of obstacles(this.T, this.absent, this.parked, clampKind(this.st), this.reach)) {
        out.push({name: ob.name, ring: ob.shape, top: ob.top});
      }
    }
    for (const o of /** @type {any[]} */ (out)) {
      const xs = o.ring.map(p => p[0]), ys = o.ring.map(p => p[1]);
      o.box = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    }
    this._obs = out;
    return out;
  }

  /** Collision and spindle-off tests along the segment a -> b (machine positions); sets this.hits. `on`: the spindle
   *  on at either report. A change between two reports happened somewhere along the segment, where the twin cannot
   *  tell, so such a segment is not called spindle-off. */
  _check(a, b, on = this.spindleOn) {
    /** @type {Map<string, any>} */
    const hits = new Map();
    if (this.zKnown && this.wco) {
      const A = this._rig(a), B = this._rig(b), st = this.st;
      const n = Math.max(1, Math.ceil(Math.hypot(B[0] - A[0], B[1] - A[1]) / PIECE));
      const parts = [['bit', 0, st.bit_d / 2], ['collet nut', st.stickout, st.nut_d / 2],
        ['spindle body', st.stickout + st.body_z, st.body_d / 2]];
      const off = on ? '' : ' (spindle off)';
      for (let k = 0; k < n; k++) {
        const p = lerp(A, B, k / n), q = lerp(A, B, (k + 1) / n);
        if (this._inSeat(p) && this._inSeat(q)) continue;
        const z = Math.min(p[2], q[2]);
        for (const ob of this._obstacles()) {
          for (const [what, dz, r] of /** @type {[string, number, number][]} */ (parts)) {
            const key = `${what}|${ob.name}`;
            if (hits.has(key) || z + dz >= ob.top) continue;
            const [x0, y0, x1, y1] = ob.box;
            if (Math.max(p[0], q[0]) < x0 - r || Math.min(p[0], q[0]) > x1 + r ||
                Math.max(p[1], q[1]) < y0 - r || Math.min(p[1], q[1]) > y1 + r) continue;
            if (segmentToShapeDistance([p[0], p[1]], [q[0], q[1]], ob.ring) < r) {
              hits.set(key, {kind: 'collision', part: ob.name, text: `${what} meets ${ob.name}${off}`});
            }
          }
        }
        if (this.map && !hits.has('stock')) {
          for (const c of [p, q]) {
            if (c === q && k === n - 1 ? this.spindleOn : on) continue;   // b, the newer report's own point: its state
            const h = this.map.at(c[0], c[1]);
            if (h !== null && c[2] < h && !this._inSeat(c)) {
              hits.set('stock', {kind: 'spindleOff', part: 'stock', text: 'bit inside the stock with the spindle off'});
            }
          }
        }
      }
    }
    this.hits = [...hits.values()];
  }

  // ---- output --------------------------------------------------------------------------------------------------
  _state(now) {
    let m, confidence, part = 1;                                 // part: how far the head is drawn from the report before to the last
    if (this.homing && !this.homing.reported) {
      m = this._homePredicted(now);
      confidence = this.homing.known ? 'estimated' : 'unknown';
    } else if (!this.last) {
      m = [-this.travel[0] / 2, -this.travel[1] / 2, 0];
      confidence = 'unknown';
    } else {
      const a = this.prev ?? this.last, b = this.last, dt = b.t - a.t;
      const u = same(a.m, b.m) || !(dt > 0) ? 1 : Math.min(1, Math.max(0, (now - b.t) / dt));
      m = lerp(a.m, b.m, u);
      part = u;
      confidence = this.unknown ? 'unknown' : this.snapEstimated ? 'estimated' : u < 1 ? 'between reports' : 'reported';
    }
    const lastT = this.reportT;
    const staleSince = this.lost ? (lastT ?? now)
      : (!this.homing && lastT !== null && now - lastT > this.staleAfter ? lastT : null);
    const warnings = [...this.hits];
    if (this.zeroOff) {
      warnings.push({kind: 'zeroOff', part: 'rig', text: `zero is ${this.zeroOff.mm.toFixed(1)} mm from where the ` +
        'rig was: did the rig move, or is the zero off?'});
    }
    const stockDirty = this.map ? this.map.dirty : null;
    if (this.map) this.map.clearDirty();
    const c = this.job?.cursor;
    return {
      t: now, tip: [m[0], m[1], this._tipZ(m)], mpos: m, zKnown: this.zKnown, confidence, reason: this.reason,
      state: this.state, homing: this.homing !== null,
      spindle: {on: this.spindleOn, speed: this.speed},
      rigAt: [...this.rigAt], rigFromZero: this.rigFromZero,
      datum: this.wco ? [this.wco[0], this.wco[1]] : null, zeroOff: this.zeroOff ? {...this.zeroOff} : null,
      absent: [...this.absent], parked: {...this.parked}, reach: {...this.reach}, shoes: hardware(this.T ?? 0, clampKind(this.st)),
      stock: this.map, stockDirty,
      program: c ? {line: c.line, lineCount: c.lineCount, done: c.done, stopsReached: c.stopsReached,
        cutting: c.cutting, following: this.job.following, offset: [...c.offset], drawn: c.between(this.job.mark, part)} : null,
      warnings, staleSince, stopped: this.stopped,
    };
  }
}
