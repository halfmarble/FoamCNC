// The link to a GRBL controller: character-counting send, status parse, command, waits, connect, g54. Pure ES module, no DOM.
//
// The transport is {write(bytes), onData, onClose?, onReadError?} (sim.js's SimGrbl, or webserial.js's WebSerialTransport):
// write takes a Uint8Array; incoming bytes come through `onData(Uint8Array)`; `onClose(reason)` says the link is
// gone, `onReadError(why)` that bytes were lost on a link that still works. A transport that buffered bytes before
// this link took it over (the simulator's power-up banner) offers `readNowait()`, drained once at construction.
// Every wait takes its time from the injected clock {now() -> seconds, sleep(seconds) -> Promise}: the simulator's
// own `clock` in tests (sleeping advances the machine), `realClock` on the page.
//
// command() resolves 'ALARM:N' when an ALARM arrived before its line's `ok` (a failed or reset $H is answered
// ALARM:N, ok, banner), checking the alarm before the ok; and that ok does not set `homed`.
//
// Observers (the 3D view's twin): observe({status, sent, reply, lost, stopped}), each optional, returns a function
// that detaches them. status(snapshot) for every status report, called as it is parsed (never sampled), with a copy
// {t, state, report, mpos, wco}: report holds that report's fields alone, wco the last WCO any report carried (null
// before one). sent(line) for every line sent; reply(line, answeredLine) for every other line received, answeredLine
// the pending line an ok or error:N answers, else null; lost(why) once the link is gone. Observers never write. A call
// that throws is logged and its observer detached, its stopped(error) called (also guarded): nothing reaches the
// receive path, send or the transport.

export const RT_STATUS = 0x3F, RT_HOLD = 0x21, RT_START = 0x7E, RT_RESET = 0x18, RT_JOG_CANCEL = 0x85;
export const RT_FEED_100 = 0x90, RT_FEED_PLUS = 0x91, RT_FEED_MINUS = 0x92;
export const RT_SPINDLE_STOP = 0x9E;

export const ERRORS = {1: 'expected a command letter', 2: 'bad number format', 3: 'invalid $ statement', 8: 'not idle',
  9: 'G-code locked out during alarm or jog', 15: 'jog target exceeds machine travel',
  20: 'unsupported command', 21: 'two G-codes in one modal group', 22: 'feed rate undefined',
  24: 'two G-codes that both need axis words', 33: 'invalid target'};
export const ALARMS = {1: 'hard limit triggered: position lost, re-home', 2: 'soft limit: target outside travel',
  3: 'reset while in motion: position lost, re-home', 6: 'homing failed: reset during cycle',
  8: 'homing failed: pull-off did not clear the switch', 9: 'homing failed: no switch found'};

/** The page's clock; node tests inject the simulator's instead. */
export const realClock = {
  now: () => performance.now() / 1000,
  sleep: s => new Promise(r => setTimeout(r, s * 1000)),
};

const RESET_WAIT = 3.0;                    // seconds a reset has for its banner
const SILENT_S = 3.0;                      // seconds the oldest `?` goes unanswered before the controller counts as silent,
const SILENT_ASKS = 5;                     // and how many do: after a stall of the page the answer to one sent before it may still wait in the
                                           // browser. poll() sends one every 0.2 s at most, so a page that is back has at least 0.6 s to hear it

const enc = new TextEncoder();
const dec = new TextDecoder();

export class Grbl {
  constructor(transport, clock, log = () => {}) {
    this.transport = transport;
    this.clock = clock;
    this.log = log;
    this.rxSize = 127;                    // until $I says otherwise (stock GRBL is 128)
    this.pending = [];                    // {line, n, tag, alarm} sent and not yet answered (alarm: an ALARM:N before the answer)
    this.buf = '';
    this.status = {};
    this.report = {};
    this.state = '?';
    this.mpos = this.wco = null;
    this.settings = {};
    this.info = [];
    this.replies = [];                    // the last 200 lines
    this.acked = 0;
    this.errors = [];                     // [line, code] answered with error:N
    this.alarm = null;
    this.alarms = 0;                      // ALARM lines seen
    this.critical = null;                 // 1 or 2 from that ALARM to the banner: GRBL hears only the reset and sends no status (`state` is old)
    this.homed = false;                   // $H answered ok in this session (a run needs it)
    this.plannerBlocks = null;            // from $I's [OPT:...]: Bf reports this many free when nothing is queued
    this.statusSeq = 0;                   // status reports parsed
    this.statusT = 0;                     // when the last one came (seconds, the clock's)
    this.lost = null;                     // why the link is gone, once it is
    this.readError = null;                // why, from a read error the port survived to the banner of a reset sent since: an answer may be lost, so `pending` is not to be trusted
    this.resetAt = null;                  // when the last reset since that error was sent (the clock's); null: none yet
    this.resetSeen = 0;
    this.stops = 0;                       // resets sent and dropWaiting() calls: with resetSeen, what a waiting command() goes by
    this.lastStatusReq = -Infinity;
    this.asks = 0;                        // `?` sent by poll() since the last status report,
    this.askedT = 0;                      // and when the first of them went out (the clock's)
    this.observers = [];
    transport.onData = d => this._feed(d);
    transport.onReadError = why => this._readError(String(why ?? 'read error'));
    transport.onClose = why => this._lose(String(why ?? 'closed'));
    if (typeof transport.readNowait === 'function') this._feed(transport.readNowait());
  }

  /** Adds an observer (see the header); returns the function that detaches it. */
  observe(obs) {
    const o = {obs};
    this.observers.push(o);
    return () => { this.observers = this.observers.filter(x => x !== o); };
  }

  _notify(kind, ...args) {
    if (!this.observers.length) return;
    for (const o of this.observers.slice()) {
      if (!this.observers.includes(o)) continue;
      try {
        const f = o.obs?.[kind];
        if (typeof f === 'function') f.apply(o.obs, args);
      } catch (e) {
        this.observers = this.observers.filter(x => x !== o);
        try { this.log(`! observer stopped: ${kind} threw ${String(e?.message ?? e)}`); } catch { /* the log too */ }
        try { if (typeof o.obs.stopped === 'function') o.obs.stopped(e); } catch { /* detached already */ }
      }
    }
  }

  // sending
  used() { return this.pending.reduce((a, p) => a + p.n, 0); }
  canSend(line) { return this.used() + line.length + 1 <= this.rxSize; }

  send(line, tag = null) {
    this.log('> ' + line);
    const data = enc.encode(line + '\n');
    const entry = {line, n: data.length, tag, alarm: null};   // alarm: an ALARM:N that came before its answer
    this.pending.push(entry);
    this._write(data);
    this._notify('sent', line);
    return entry;
  }

  realtime(b) {
    if (b === RT_RESET) { this.resetAt = this.clock.now(); this.stops++; }
    this._write(b instanceof Uint8Array ? b : Uint8Array.of(b));
  }

  /** A stop was asked for: a command() still waiting for the buffer is not sent. */
  dropWaiting() { this.stops++; }

  _write(data) {
    if (this.lost) return;
    try { this.transport.write(data); } catch (e) { this._lose(String(e?.message ?? e)); }
  }

  _lose(why) {
    if (this.lost) return;
    this.lost = why; this.state = 'LOST';
    this._notify('lost', why);
  }

  /** Bytes were lost on a link that still works. The feed hold goes at once (a hidden page's ticks stall); the reset is sent
   *  by whoever drives the machine: the job, the session or connect(). */
  _readError(why) {
    this.buf = '';                        // half a line: the rest of it may be what was lost
    // held already; but once a reset has gone unanswered, a new error is a new stop
    if (this.lost || (this.readError && !(this.resetAt !== null && this.clock.now() - this.resetAt > RESET_WAIT))) return;
    this.readError = why; this.resetAt = null;
    this.log(`! ${why}`);
    this.realtime(RT_HOLD);
  }

  /** Send one line once the buffer is empty and wait for its answer. Resolves to ['ok' | 'error:N' | 'ALARM:N' |
   *  'timeout', the info lines seen meanwhile], or to ['not sent (stopped)', []] when a stop was asked for, a reset was sent or a
   *  banner came while it waited for the buffer: a reset empties `pending`, and nothing may follow a stop. */
  async command(line, timeout = 10.0) {
    const t0 = this.clock.now(), stops = this.stops, banners = this.resetSeen;
    while (this.pending.length && this.clock.now() - t0 < timeout && !this.lost) {
      this.poll(); await this.clock.sleep(0.01);
    }
    if (this.stops !== stops || this.resetSeen !== banners) return ['not sent (stopped)', []];
    const mark = this.info.length, nOk = this.acked, nErr = this.errors.length, nAl = this.alarms;
    const mine = this.send(line, 'cmd');
    while (this.clock.now() - t0 < timeout) {
      this.poll();
      if (this.errors.length > nErr) return [`error:${this.errors[this.errors.length - 1][1]}`, this.info.slice(mark)];
      if (this.acked > nOk) return [mine.alarm !== null ? `ALARM:${mine.alarm}` : 'ok', this.info.slice(mark)];
      if (this.alarms > nAl) return [`ALARM:${this.alarm}`, this.info.slice(mark)];
      if (this.lost) break;
      await this.clock.sleep(0.01);
    }
    return ['timeout', this.info.slice(mark)];
  }

  // receiving: bytes arrive through onData; poll() only asks for a status report every 200 ms
  poll() {
    if (this.lost) return;
    const now = this.clock.now();
    if (now - this.lastStatusReq < 0.2) return;
    if (!this.asks++) this.askedT = now;
    this.realtime(RT_STATUS); this.lastStatusReq = now;
  }

  _feed(d) {
    if (!d || !d.length) return;
    this.buf += dec.decode(d, {stream: true});
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (line) this._line(line);
    }
  }

  _line(line) {
    if (line.startsWith('<') && line.endsWith('>')) { this._status(line.slice(1, -1)); return; }
    this.replies.push(line); if (this.replies.length > 200) this.replies.shift();
    this.log('< ' + line);
    let answered = null;
    if (line === 'ok') {
      if (this.pending.length) {
        const done = this.pending.shift();
        answered = done.line;
        // the ONLY place homed is set; not by the ok that follows a failed or reset $H's ALARM
        if (done.line === '$H' && done.alarm === null) {
          this.homed = true;
          if (this.resetAt !== null) this.readError = null;       // the reset's banner was lost, but it worked: $H was heard and answered
        }
      }
      this.acked++;
    } else if (line.startsWith('error:')) {
      const ln = this.pending.length ? this.pending.shift().line : '?';
      if (ln !== '?') answered = ln;
      this.errors.push([ln, parseInt(line.slice(6), 10) || 0]);
    } else if (line.startsWith('ALARM:')) {
      this.alarm = parseInt(line.slice(6), 10) || 0; this.alarms++;
      if (this.alarm === 1 || this.alarm === 2) this.critical = this.alarm;
      if (this.pending.length && this.pending[0].alarm === null) this.pending[0].alarm = this.alarm;   // ALARM before its ok
      this.homed = false;                 // an alarm may have lost the position: $H again before a run
    } else if (line.startsWith('Grbl ')) {
      // a reset or a power-up: the position may be lost (and a power-up always loses it), so $H again
      this.pending = []; this.resetSeen++; this.homed = false;
      if (this.resetAt !== null) this.readError = null;     // not by the banner of a reset sent before the error: the hold came after it
      if (this.critical) { this.critical = null; this.state = 'Alarm'; }     // GRBL keeps the Alarm through the reset; no report has said so yet
    } else if (line.startsWith('[OPT:')) {
      const parts = line.slice(5, -1).split(',');
      if (parts.length >= 3 && /^\d+$/.test(parts[2])) this.rxSize = parseInt(parts[2], 10) - 1;
      if (parts.length >= 2 && /^\d+$/.test(parts[1])) this.plannerBlocks = parseInt(parts[1], 10);
      this.info.push(line);
    } else if (line.startsWith('$') && line.includes('=')) {
      const k = line.slice(1, line.indexOf('=')), v = line.slice(line.indexOf('=') + 1);
      const n = parseFloat(v);
      if (/^\d+$/.test(k) && Number.isFinite(n)) this.settings[parseInt(k, 10)] = n;
    } else this.info.push(line);
    this._notify('reply', line, answered);
  }

  /** Seconds since the last status report (the controller answers '?' within milliseconds). */
  stale() { return this.statusT ? this.clock.now() - this.statusT : 0.0; }

  /** Whether the controller has stopped answering. Not by stale(): a page that stalled asked nothing meanwhile, so its last report is
   *  old on a controller that is well. */
  silent() { return this.asks >= SILENT_ASKS && this.clock.now() - this.askedT > SILENT_S; }

  _status(s) {
    const parts = s.split('|');
    this.state = parts[0];
    this.statusSeq++;
    this.asks = 0;
    this.statusT = this.clock.now();
    this.report = {};                      // this report's fields alone: `status` keeps what a report leaves out
    for (const p of parts.slice(1)) {
      const i = p.indexOf(':');
      if (i < 0) continue;
      const k = p.slice(0, i), v = p.slice(i + 1);
      this.status[k] = this.report[k] = v;
      if (k === 'MPos' || k === 'WCO') {
        const xyz = v.split(',').slice(0, 3).map(Number);
        if (k === 'MPos') this.mpos = xyz; else this.wco = xyz;
      }
    }
    if (this.observers.length) {
      this._notify('status', {t: this.statusT, state: this.state, report: {...this.report},
        mpos: this.mpos ? [...this.mpos] : null, wco: this.wco ? [...this.wco] : null});
    }
  }

  wpos() {
    if (!this.mpos || !this.wco) return null;
    return this.mpos.map((m, i) => m - this.wco[i]);
  }

  /** Wait for a status report sent after this call that shows no motion: Hold:0, or Idle/Alarm with the planner
   *  empty (Bf's first field = blocks free; without Bf, Idle alone). Resolves true when seen. */
  async waitStopped(timeout) {
    const seq = this.statusSeq, t0 = this.clock.now();
    while (this.clock.now() - t0 < timeout) {
      this.poll();
      if (this.statusSeq > seq + 1) {                  // skip a report that may have been in flight
        const st = this.state, bf = this.status.Bf;
        const free = bf ? parseInt(bf.split(',')[0], 10) : null;
        const empty = free === null || this.plannerBlocks === null || free >= this.plannerBlocks;
        if (st.startsWith('Hold:0') || ((st.startsWith('Idle') || st.startsWith('Alarm')) && empty)) return true;
      }
      if (this.lost || this.critical) return false;     // no report comes after a critical alarm
      await this.clock.sleep(0.01);
    }
    return false;
  }

  /** Send the reset and wait for the banner; resolves to whether it came. For half a second after ALARM:1 or 2 GRBL drops a
   *  reset (report.c waits 500 ms, protocol.c then clears it), so after one of these it is sent again until the banner comes. */
  async reset(timeout = RESET_WAIT) {
    const n = this.resetSeen, t0 = this.clock.now();    // n read BEFORE the reset: a transport may answer inside write()
    let sent = t0;
    this.realtime(RT_RESET);
    while (this.resetSeen === n && this.clock.now() - t0 < timeout && !this.lost) {
      if (this.critical && this.clock.now() - sent > 0.6) { sent = this.clock.now(); this.realtime(RT_RESET); }
      this.poll(); await this.clock.sleep(0.02);
    }
    return this.resetSeen !== n;
  }

  async waitState(pred, timeout) {
    const t0 = this.clock.now();
    while (this.clock.now() - t0 < timeout) {
      this.poll();
      if (pred(this.state)) return true;
      if (this.lost) return false;
      await this.clock.sleep(0.02);
    }
    return false;
  }
}

/** Connect over a transport: wait up to 2.5 s for the banner, wake a sleeping or silent controller with a reset,
 *  `$I` must answer ok (else refuse), read `$$`. Resolves to the Grbl link. */
export async function connect(transport, clock, log) {
  const g = new Grbl(transport, clock, log);
  let t0 = clock.now();
  while (clock.now() - t0 < 2.5 && !g.resetSeen && !g.lost) { g.poll(); await clock.sleep(0.02); }
  await g.waitState(s => s !== '?', 1.0);
  if (g.state.startsWith('Sleep') || g.state === '?') {
    // asleep ($SLP) or silent: only a soft reset wakes it (it then starts in Alarm and wants $H)
    const n = g.resetSeen;
    g.realtime(RT_RESET);
    t0 = clock.now();
    while (g.resetSeen === n && clock.now() - t0 < 3 && !g.lost) { g.poll(); await clock.sleep(0.02); }
    const seq = g.statusSeq;                           // wait for a report sent after the reset, not the stale 'Sleep'
    t0 = clock.now();
    while (g.statusSeq < seq + 2 && clock.now() - t0 < 2.0 && !g.lost) { g.poll(); await clock.sleep(0.02); }
  }
  let res;
  for (let i = 0; i < 2; i++) {                        // once more after a read error: it may have taken an answer or a setting
    if (g.readError) await g.reset();                  // the feed hold it was given would leave $I unanswered
    [res] = await g.command('$I');
    if (res === 'ok') await g.command('$$');
    if (!g.readError) break;
  }
  if (g.readError || res !== 'ok') transport.onReadError = null;      // refused below: no one is left to follow a feed hold with a reset
  if (g.readError) {
    g.realtime(RT_RESET);                              // never left held: the next connect would get no answer
    throw new Error(`USB ${g.readError}, twice while connecting: check the cable, then connect again`);
  }
  if (res !== 'ok') throw new Error(`$I answered ${res}: is this the CNC, and is nothing else driving it?`);
  await g.waitState(s => s !== '?', 2.0);
  return g;
}

/** The G54 and G92 offsets as {G54: [x, y, z], G92: [x, y, z]}. */
export async function g54(g) {
  const [, info] = await g.command('$#');
  const off = {};
  for (const ln of info) {
    const m = ln.match(/\[(G54|G92):([-\d.]+),([-\d.]+),([-\d.]+)/);
    if (m) off[m[1]] = [parseFloat(m[2]), parseFloat(m[3]), parseFloat(m[4])];
  }
  return off;
}
