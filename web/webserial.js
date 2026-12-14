// The ONE place a transport is made: makeTransport(kind). While PARK (config.js) is set it returns only the
// simulator and never reads the browser's serial object at all (no requestPort, no getPorts, no connect listener), so a port
// the origin was granted earlier cannot be reached either. The WebSerialTransport below is page-only code and, with
// PARK set, is never constructed. No port has been opened by this module in any test.
import {PARK} from './config.js';
import {SimGrbl} from './sim.js';
import {realClock} from './grbl.js';

const CH340 = {usbVendorId: 0x1A86, usbProductId: 0x7523};      // a CH340 USB-serial bridge (common on GRBL boards)

/**
 * Feature detection only: does this runtime expose Web Serial inside a dedicated worker? Reads the WorkerNavigator
 * PROTOTYPE for the property name (an `in` test calls no getter); never touches navigator, never opens a port.
 * Where it is true the job/pump may later move into a worker.
 */
export function webSerialInWorker(env = globalThis) {
  const proto = env.WorkerNavigator?.prototype;
  return typeof env.Worker === 'function' && !!proto && 'serial' in proto;
}

/** Web Serial over a SerialPort: page only. Same shape as the simulator: write(bytes), onData, onClose. */
export class WebSerialTransport {
  constructor(port, baudRate = 115200) {
    this.port = port; this.baudRate = baudRate;
    this.onData = null; this.onClose = null;
    this.writer = null; this.reader = null;
    this.reading = null;                              // the read loop's promise (a test awaits it)
    this.closed = false;
    this._onDisconnect = () => this._gone('disconnected');
  }

  async open() {
    try { await this.port.open({baudRate: this.baudRate}); }
    catch (e) {
      if (e?.name === 'InvalidStateError' || e?.name === 'NetworkError')
        throw new Error('port busy: close gSender/UGS (anything else holding the port) first');
      throw e;
    }
    this.port.addEventListener?.('disconnect', this._onDisconnect);
    this.writer = this.port.writable.getWriter();
    this.reader = this.port.readable.getReader();
    this.reading = this._readLoop();
  }

  async _readLoop() {
    try {
      for (;;) {
        const {value, done} = await this.reader.read();
        if (done) break;
        if (value?.length && this.onData) this.onData(value);
      }
      this._gone('closed');
    } catch (e) { this._gone(`read error: ${e?.message ?? e}`); }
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

  async close() {
    this.closed = true;
    this.port.removeEventListener?.('disconnect', this._onDisconnect);
    try { await this.reader?.cancel(); } catch { /* already gone */ }
    try { this.reader?.releaseLock(); this.writer?.releaseLock(); await this.port.close(); } catch { /* already gone */ }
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
