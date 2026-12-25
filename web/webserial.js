// The ONE place a transport is made: makeTransport(kind). While PARK (config.js) is set it returns only the
// simulator and never reads the browser's serial object at all (no requestPort, no getPorts, no connect listener), so a port
// the origin was granted earlier cannot be reached either. The WebSerialTransport below is page-only code and, with
// PARK set, is never constructed. No port has been opened by this module in any test.
import {PARK} from './config.js';
import {SimGrbl} from './sim.js';
import {realClock} from './grbl.js';

const CH340 = {usbVendorId: 0x1A86, usbProductId: 0x7523};      // a CH340 USB-serial bridge (common on GRBL boards)
const READ_RETRY_MS = 50;             // between read errors that follow one another with no data: a line held in a break would spin the page
const CLOSE_WAIT_MS = 1000;           // for what was written to leave, and again for the port to close: a stuck port must not hold the page

/** Waits for `p` to settle, or CLOSE_WAIT_MS; never throws. */
async function settled(p) {
  let timer;
  await Promise.race([p, new Promise(r => { timer = setTimeout(r, CLOSE_WAIT_MS); })]).catch(() => { /* already gone */ });
  clearTimeout(timer);
}

/**
 * Feature detection only: does this runtime expose Web Serial inside a dedicated worker? Reads the WorkerNavigator
 * PROTOTYPE for the property name (an `in` test calls no getter); never touches navigator, never opens a port.
 * Where it is true the job/pump may later move into a worker.
 */
export function webSerialInWorker(env = globalThis) {
  const proto = env.WorkerNavigator?.prototype;
  return typeof env.Worker === 'function' && !!proto && 'serial' in proto;
}

/** Web Serial over a SerialPort: page only. Same shape as the simulator: write(bytes), onData, onClose, and
 *  onReadError(why): bytes were lost, but the port is still open and can be written. */
export class WebSerialTransport {
  constructor(port, baudRate = 115200) {
    this.port = port; this.baudRate = baudRate;
    this.onData = null; this.onClose = null; this.onReadError = null;
    this.writer = null; this.reader = null; this.stream = null;
    this.reading = null;                              // the read loop's promise (a test awaits it)
    this.closed = false;
    this._onDisconnect = () => this._gone('disconnected');
  }

  async open() {
    try { await this.port.open({baudRate: this.baudRate}); }
    catch (e) {
      if (e?.name === 'InvalidStateError')            // only this page's own hold on it: a close that never finished
        throw new Error('port busy: this page still holds it. Reload the page, then connect again');
      if (e?.name === 'NetworkError')
        throw new Error('port busy: close gSender/UGS (anything else holding the port) first');
      throw e;
    }
    this.port.addEventListener?.('disconnect', this._onDisconnect);
    try {
      this.writer = this.port.writable.getWriter();
      this._newReader();
    } catch (e) { await this.close(); throw e; }      // the caller never gets this transport, so it cannot close it
    this.reading = this._readLoop().catch(e => this._gone(`receive error: ${e?.message ?? e}`));
  }

  _newReader() {
    this.stream = this.port.readable;
    this.reader = this.stream.getReader();
  }

  async _readLoop() {
    for (let bad = 0; ;) {                            // bad: read errors in a row
      let got;
      try { got = await this.reader.read(); } catch (e) {
        const why = `read error: ${e?.message ?? e}`;
        if (this.closed) return;
        if (!this._reopenReader()) { this._gone(why); return; }
        this.onReadError?.(why);
        if (++bad > 1) await new Promise(r => setTimeout(r, READ_RETRY_MS));
        if (this.closed) return;
        continue;
      }
      if (got.done) { this._gone('closed'); return; }
      bad = 0;
      if (got.value?.length && this.onData) this.onData(got.value);
    }
  }

  /** After a read error: a break, noise or an overrun ends only the stream, and the port then offers a new one; a port that is
   *  gone offers none (null). Whether there is a new reader. */
  _reopenReader() {
    const next = this.port.readable;
    if (!next || next === this.stream) return false;
    try { this.reader.releaseLock(); this._newReader(); } catch { return false; }
    return true;
  }

  _gone(why) {
    if (this.closed) return;
    this.closed = true;
    this.onClose?.(why);
  }

  /** The caller does not await it (realtime bytes must not wait); a failed write is reported as a lost link. */
  write(data) {
    if (this.closed || !this.writer) throw new Error('port closed');
    return this.writer.write(data).catch(e => this._gone(`write error: ${e?.message ?? e}`));
  }

  /** Gives the port back. What was written goes out first (port.close() would discard it): it may be a reset. */
  async close() {
    this.closed = true;
    this.port.removeEventListener?.('disconnect', this._onDisconnect);
    await settled(this.writer?.close());
    await settled(this._release());
  }

  async _release() {
    try { await this.reader?.cancel(); } catch { /* already gone */ }
    this.reader?.releaseLock(); this.writer?.releaseLock();
    await this.port.close();
  }
}

/**
 * kind 'sim' or 'serial'. Resolves to {kind, transport, clock, parked}. While PARK (config.js) is set the answer is
 * the simulator, except that kind 'serial' with `opts.real` (set only by app.js in a working copy) reaches the browser's
 * serial object. Otherwise nothing of the browser is read.
 */
export function makeTransport(kind, opts = {}) {
  // PARK holds the hosted build: only a page that asks for the real controller (opts.real, set by app.js only when the
  // local-only toggle file web/local.js is present) reaches the browser's serial object.
  const real = kind === 'serial' && opts.real === true;
  if (PARK && !real) return _makeTransportFor(true, kind, opts);             // reads nothing of the browser
  return _makeTransportFor(false, kind, {...opts, navigator: globalThis.navigator});    // the ONE read of the global
}

/**
 * TESTS ONLY: makeTransport with the park switch value given. It never reads the global `navigator`: with the park switch off it
 * needs `opts.navigator` (makeTransport passes the real one, only when PARK is off or opts.real is set; a test passes a stub). No other
 * file of web/ may name this function (webserial.test.mjs scans for it).
 */
export async function _makeTransportFor(park, kind, opts = {}) {
  if (park) {
    const sim = new SimGrbl(opts.sim);
    return {kind: 'sim', transport: sim, clock: sim.clock, parked: true};
  }
  if (kind === 'sim') {
    const sim = new SimGrbl(opts.sim);
    return {kind: 'sim', transport: sim, clock: sim.clock, parked: false};
  }
  if (!opts.navigator) throw new Error('no navigator given (only makeTransport passes the real one)');
  const serial = opts.navigator.serial;                                         // the only read of it in the app
  const port = await serial.requestPort({filters: [CH340]});
  const t = new WebSerialTransport(port);
  await t.open();
  return {kind: 'serial', transport: t, clock: realClock, parked: false};
}
