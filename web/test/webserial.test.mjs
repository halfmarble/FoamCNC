// webserial.js: the PARK gate of makeTransport, the Web Serial transport on a FAKE port, and the worker
// feature detection. No real port is ever opened and the only real timers here are waits of up to 2 s for the port's streams and
// for a close that hangs, and a 10 s guard on it.
import {readFileSync, readdirSync, mkdtempSync, mkdirSync, cpSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, dirname} from 'node:path';
import {setImmediate} from 'node:timers';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {PARK} from '../config.js';
import {connect, Grbl} from '../grbl.js';
import {SimGrbl} from '../sim.js';
import {Job} from '../job.js';
import {Session} from '../session.js';
import {connectMachine} from '../app.js';
import {makeTransport, _makeTransportFor, WebSerialTransport, webSerialInWorker} from '../webserial.js';

const web = join(dirname(fileURLToPath(import.meta.url)), '..');
const enc = new TextEncoder();

// A navigator whose every property access throws (and is recorded).
function stubNavigator(seen) {
  const boom = op => (_t, key) => { seen.push(`${op} ${String(key)}`); throw new Error(`navigator.${String(key)} was accessed`); };
  return new Proxy({}, {get: boom('get'), has: boom('has'), ownKeys: () => { seen.push('ownKeys'); throw new Error('ownKeys'); },
    getOwnPropertyDescriptor: boom('getOwnPropertyDescriptor'), set: boom('set'), defineProperty: boom('defineProperty')});
}
async function withGlobalNavigator(nav, fn) {
  const had = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {value: nav, configurable: true, writable: true});
  try { return await fn(); }
  finally { if (had) Object.defineProperty(globalThis, 'navigator', had); else delete globalThis.navigator; }
}

function fakePort({openError} = {}) {
  const p = new EventTarget();
  p.opened = null; p.sent = []; p.closedCalled = false;
  p.readable = new ReadableStream({start(c) { p.ctl = c; }});
  p.writable = new WritableStream({write(chunk) { p.sent.push(Array.from(chunk)); }});
  p.open = async o => { if (openError) throw Object.assign(new Error('x'), {name: openError}); p.opened = o; };
  p.close = async () => { p.closedCalled = true; };
  return p;
}

// A port as the Web Serial specification has it, with the simulator behind it: a read error ends the stream, and `readable` then
// offers a new one, or null once the port is gone. `sent` is every byte written.
function simPort() {
  const p = new EventTarget(), sim = new SimGrbl(), next = () => new ReadableStream({start(c) { p.ctl = c; }});
  p.sim = sim; p.sent = []; p.readable = next(); p.streams = 1;
  p.writable = new WritableStream({write(chunk) { p.sent.push(...chunk); sim.write(chunk); }});
  p.open = async () => { sim.onData = d => { if (p.readable) p.ctl.enqueue(d); }; };
  p.close = async () => {};
  p.fail = (message, gone = false) => { const c = p.ctl; p.readable = gone ? null : next(); p.streams++; c.error(new Error(message)); };
  return p;
}
const settle = () => new Promise(r => setImmediate(r));     // the port's streams deliver between turns

// simPort with the specification's open and close: an open port refuses a second open, a locked stream refuses the close, and
// close() discards what was written and has not left yet; closing the writer sends it, which takes a turn, and fails if the stream
// is aborted meanwhile. `stuck`: that flush never ends. `die()`: the cable is pulled.
function strictPort({stuck = false} = {}) {
  const p = simPort(), feed = p.open; let state = 'closed', tx = [], out;
  const named = (name, message) => Object.assign(new Error(message), {name});
  const send = () => { const d = tx; tx = []; for (const chunk of d) { p.sent.push(...chunk); p.sim.write(chunk); } };
  p.closes = 0; p.readable = p.writable = null;
  p.open = async () => {
    if (state !== 'closed') throw named('InvalidStateError', 'The port is already open.');
    state = 'opened'; p.readable = new ReadableStream({start(c) { p.ctl = c; }});
    p.writable = new WritableStream({start(c) { out = c; }, write(chunk) { tx.push(chunk); setImmediate(send); }, abort() { tx = []; },
      close: () => new Promise((ok, no) => { if (!stuck) setImmediate(() => { send(); if (out.signal.aborted) no(out.signal.reason); else ok(); }); })});
    await feed();
  };
  p.die = () => {
    const e = named('NetworkError', 'The device has been lost.'); p.readable = p.writable = null; p.ctl.error(e); out.error(e);
  };
  p.close = async () => {
    if (state !== 'opened') throw named('InvalidStateError', 'The port is already closed.');
    if (p.readable?.locked || p.writable?.locked) throw new TypeError('Cannot cancel a locked stream');
    const r = p.readable, w = p.writable; p.readable = null;
    await r?.cancel(); await w?.abort();
    p.writable = null; state = 'closed'; p.closes++;
  };
  return p;
}
/** The page's connect to `port` as the real machine; resolves to the link, or to the error. */
function connectReal(port) {
  const clock = {now: port.sim.clock.now, sleep: async s => { port.sim.advance(s); await settle(); }};
  return withGlobalNavigator({serial: {requestPort: async () => port}}, () => connectMachine({clock, real: true}).catch(e => e));
}
async function simLink() {
  const port = simPort(), tr = new WebSerialTransport(port);
  const clock = {now: port.sim.clock.now, sleep: async s => { port.sim.advance(s); await settle(); }};
  await tr.open();
  const g = await connect(tr, clock);
  await g.command('$H', 60);
  port.sent.length = 0;
  return {port, tr, clock, g};
}
/** The bytes sent from index `from` on, without the status requests. */
const after = (port, from) => port.sent.slice(from).filter(b => b !== 0x3F);

export default async function (t) {
  const c = (n, ok, detail) => t.check(n, ok === true, {detail: String(detail ?? '')});

  // ---- PARK gate ----
  c('config: PARK is set', PARK === true);
  {
    const seen = [];
    const out = await withGlobalNavigator(stubNavigator(seen), async () => {
      const a = await makeTransport('serial');
      const b = await makeTransport('sim');
      const g = await connect(a.transport, a.clock);            // the app's connect path, on what makeTransport gave
      await g.command('$X');
      const w = webSerialInWorker();
      return {a, b, g, w};
    });
    c('PARK: makeTransport(serial) and the connect path read nothing of navigator (stub saw 0 accesses)', seen.length === 0, seen.join('; '));
    c('PARK: makeTransport(serial) returns the simulator, parked', out.a.kind === 'sim' && out.a.parked === true && out.a.transport.constructor.name === 'SimGrbl');
    c('PARK: makeTransport(sim) too', out.b.kind === 'sim' && out.b.parked === true);
    c('PARK: the connect path works over it (RX size 253, Alarm)', out.g.rxSize === 253 && out.g.state.startsWith('Alarm'), out.g.state);
    c('the worker feature detection reads no navigator either and answers a boolean', typeof out.w === 'boolean');
  }
  {
    // negative control: the stub does see an access when the gate is open (so a 0 above means something)
    const seen = [];
    let msg = '';
    await withGlobalNavigator(stubNavigator(seen), async () => {
      try { await _makeTransportFor(false, 'serial', {navigator: stubNavigator(seen)}); } catch (e) { msg = String(e.message); }
    });
    c('negative control: with PARK off the same stub sees the access (and its throw reaches the caller)', seen.length >= 1 && /serial was accessed/.test(msg), `${seen.join('; ')} / ${msg}`);
    const seen3 = []; let msg3 = '';
    await withGlobalNavigator(stubNavigator(seen3), async () => {
      try { await _makeTransportFor(false, 'serial'); } catch (e) { msg3 = String(e.message); }
    });
    c('PARK off, no injected navigator: the hook throws and the global stub sees 0 accesses', seen3.length === 0 && /no navigator given/.test(msg3), `${seen3.join('; ')} / ${msg3}`);
    const seen2 = [];
    const o = await withGlobalNavigator(stubNavigator(seen2), () => _makeTransportFor(false, 'sim'));
    c('PARK off, kind sim: still the simulator and still no navigator access', o.kind === 'sim' && o.parked === false && seen2.length === 0, seen2.join('; '));
  }
  {
    // the app path with PARK OFF, on a temporary copy of web/ whose config.js says false: makeTransport reaches the
    // global navigator (the stub sees the access), and sim still does not
    const tmp = mkdtempSync(join(tmpdir(), 'webpark-'));
    try {
      cpSync(web, join(tmp, 'web'), {recursive: true, filter: p => !/[\\/]test([\\/]|$)/.test(p)});
      const cfg = join(tmp, 'web', 'config.js');
      const before = readFileSync(cfg, 'utf8');
      writeFileSync(cfg, before.replace('export const PARK = true;', 'export const PARK = false;'));
      const m = await import(pathToFileURL(join(tmp, 'web', 'webserial.js')).href);
      const seen = []; let msg = '';
      await withGlobalNavigator(stubNavigator(seen), async () => {
        try { await m.makeTransport('serial'); } catch (e) { msg = String(e.message); }
      });
      c('the copy has PARK off (the temp config.js was changed)', before !== readFileSync(cfg, 'utf8') && /PARK = false/.test(readFileSync(cfg, 'utf8')));
      c('PARK off (temp copy): makeTransport("serial") reaches the global navigator.serial, as the app must', seen.length >= 1 && /serial was accessed/.test(msg), `${seen.join('; ')} / ${msg}`);
      const seen2 = [];
      const o = await withGlobalNavigator(stubNavigator(seen2), () => m.makeTransport('sim'));
      c('PARK off (temp copy): makeTransport("sim") is the simulator, not parked, no navigator access', o.kind === 'sim' && o.parked === false && seen2.length === 0, seen2.join('; '));
    } finally { rmSync(tmp, {recursive: true, force: true}); }
  }
  {
    // the caller cannot open the gate: without opts.real, makeTransport reads only config.js PARK
    const seen = [];
    const o = await withGlobalNavigator(stubNavigator(seen), async () => {
      const x = await makeTransport('serial', {park: false});
      const y = await makeTransport('serial', {park: false, navigator: {serial: {requestPort: () => { seen.push('requestPort'); throw new Error('no'); }}}});
      return [x, y];
    });
    c('makeTransport("serial", {park:false}) with PARK set still returns the simulator and sees 0 accesses (also with an injected navigator)',
      o.every(x => x.kind === 'sim' && x.parked === true) && seen.length === 0, seen.join('; '));
  }
  {
    // PARK set, but the page asks for the real controller (the local toggle): the global navigator is used, the CH340
    // filter applies, and kind 'sim' with real still never reads the browser
    const port = fakePort(); let asked = null, simReads = 0;
    const nav = {serial: {requestPort: async o => { asked = o; return port; }}};
    const r = await withGlobalNavigator(nav, () => makeTransport('serial', {real: true}));
    c('PARK set, real: makeTransport("serial", {real:true}) reaches navigator.serial with the CH340 filter, port at 115200',
      r.kind === 'serial' && r.parked === false && port.opened?.baudRate === 115200 && JSON.stringify(asked) === JSON.stringify({filters: [{usbVendorId: 0x1A86, usbProductId: 0x7523}]}),
      `${r.kind} ${JSON.stringify(asked)}`);
    const s = await withGlobalNavigator({get serial() { simReads++; return undefined; }}, () => makeTransport('sim', {real: true}));
    c('PARK set, real with kind sim: still the simulator and no navigator read', s.kind === 'sim' && s.parked === true && simReads === 0, `reads ${simReads}`);
  }
  {
    // PARK off, injected navigator: requestPort is called with the CH340 filter only, and the port is opened at 115200
    const port = fakePort(); let asked = null;
    const nav = {serial: {requestPort: async o => { asked = o; return port; }}};
    const o = await _makeTransportFor(false, 'serial', {navigator: nav});
    c('PARK off: requestPort filtered to the CH340 1A86:7523', JSON.stringify(asked) === JSON.stringify({filters: [{usbVendorId: 0x1A86, usbProductId: 0x7523}]}), JSON.stringify(asked));
    c('PARK off: the port is opened at 115200 and the transport is the serial one', port.opened?.baudRate === 115200 && o.kind === 'serial' && o.parked === false && o.transport instanceof WebSerialTransport);
    c('the serial transport brings the real clock (now/sleep)', typeof o.clock.now() === 'number' && typeof o.clock.sleep === 'function');
  }

  // ---- the transport on a fake port ----
  {
    const port = fakePort(); const tr = new WebSerialTransport(port); const got = []; let why = null;
    tr.onData = d => got.push(Array.from(d)); tr.onClose = w => { why = w; };
    await tr.open();
    await tr.write(Uint8Array.of(0x3F, 0x0A));
    c('transport: write reaches the port as bytes', JSON.stringify(port.sent) === '[[63,10]]', JSON.stringify(port.sent));
    port.ctl.enqueue(enc.encode('ok\r\n')); port.ctl.enqueue(enc.encode('<Idle>\r\n')); port.ctl.close();
    await tr.reading;
    c('transport: incoming chunks go to onData in order', JSON.stringify(got) === JSON.stringify([Array.from(enc.encode('ok\r\n')), Array.from(enc.encode('<Idle>\r\n'))]));
    c('transport: end of the read stream is onClose("closed")', why === 'closed', why);
    let threw = false; try { tr.write(Uint8Array.of(1)); } catch { threw = true; }
    c('transport: a write after close throws (the link marks itself lost)', threw);
  }
  {
    const port = fakePort(); const tr = new WebSerialTransport(port); let why = null; tr.onClose = w => { why = w; };
    await tr.open(); port.dispatchEvent(new Event('disconnect'));
    c('transport: the port disconnect event is onClose("disconnected")', why === 'disconnected', why);
    const p2 = fakePort(); const t2 = new WebSerialTransport(p2); let w2 = null; t2.onClose = w => { w2 = w; };
    await t2.open(); p2.ctl.error(new Error('boom')); await t2.reading;
    c('transport: a read error is onClose("read error: ...")', /^read error: boom/.test(w2 ?? ''), w2);
    const p3 = fakePort(); const t3 = new WebSerialTransport(p3); await t3.open(); await t3.close();
    c('transport: close closes the port', p3.closedCalled === true && t3.closed === true);
  }
  // ---- a read error the port survives ----
  const lines = ['M3 S10000', 'G53 G0 X-300 Y-300', ...Array.from({length: 60}, (_, i) => `G53 G1 X${-300 + (i % 2) * 100} F600`)];
  const running = async () => {
    const m = await simLink(), job = new Job(null, lines);
    m.job = job; job.start(m.g);
    m.pump = async (seconds, stop = () => false) => {
      const t0 = m.clock.now();
      while (!stop() && m.clock.now() - t0 < seconds) { await job.pump(m.g); await m.clock.sleep(0.02); }
    };
    await m.pump(5);
    return m;
  };
  {
    const m = await running(), {port, tr, g, job} = m;
    const was = `${job.state} ${port.sim.state} ${port.sim.spindle}`, from = port.sent.length, sent = job.sent;
    port.fail('break'); await settle();
    c('read error in a run: the port is read again, the link is not lost, the feed hold is out before any tick',
      was === 'running Run 10000' && tr.closed === false && g.lost === null && port.streams === 2 && after(port, from)[0] === 0x21, `${was} ${after(port, from)} ${g.lost}`);
    const pending = g.pending;
    job.hold(g); job.resume(g); g.pending = []; job.feed(g); g.pending = pending; await settle();      // with room in the buffer
    c('read error in a run: nothing resumes or streams before the job stops', job.state === 'running' && !after(port, from).includes(0x7E) && job.sent === sent, `${job.state} ${after(port, from)}`);
    await m.pump(10, () => job.state !== 'running');
    const b = after(port, from);
    c('read error in a run: only feed holds, then one reset; the job ends in error, the spindle off, position kept',
      b.at(-1) === 0x18 && b.slice(0, -1).every(x => x === 0x21) && job.sent === sent && job.state === 'error' && port.sim.spindle === 0 && port.sim.state === 'Idle' &&
      /^USB read error: break\. .*feed hold, then reset \(spindle off\)/.test(job.message), `${b} ${job.state} ${port.sim.state} ${job.message}`);
    c('read error in a run: afterwards the link is clean and wants homing', g.readError === null && !g.homed && g.pending.length === 0 && (await g.command('$I'))[0] === 'ok', `${g.readError} ${g.homed}`);
  }
  {
    const m = await running(), {port, g, job} = m;
    port.sim.setSilent(true);
    port.fail('break'); await settle();
    await m.pump(20, () => job.state !== 'running');
    c('read error in a run, no banner after the reset: the message does not say the spindle is off', job.state === 'error' && after(port, 0).at(-1) === 0x18 &&
      job.message.includes('did not answer. Press the e-stop') && !job.message.includes('spindle off') && g.lost === null, job.message);
  }
  {
    const m = await running(), {port, g, job} = m;
    port.fail('break'); await settle();
    port.sim.injectBanner(); await settle();
    await m.pump(10, () => job.state !== 'running');
    c('read error with a restart of the controller: the job says the position may be lost', job.state === 'error' && after(port, 0).at(-1) === 0x18 &&
      /^USB read error: break.*restarted by itself: the position may be lost/.test(job.message) && g.readError === null, job.message);
  }
  {
    const m = await running(), {port, tr, g, job} = m, from = port.sent.length;
    port.fail('The device has been lost.', true); await settle();
    await m.pump(1);
    c('a port that is gone is still a lost link: nothing more is written, the job ends in error with the e-stop message',
      tr.closed && g.lost === 'read error: The device has been lost.' && job.state === 'error' && after(port, from).length === 0 && job.message.includes("press the machine's e-stop"), `${g.lost} ${job.message}`);
  }
  {
    // a line held in a break: every new reader fails too
    const m = await running(), {port, g} = m; let n = 0;
    const storm = () => { if (n < 4) { n++; port.fail('break'); } };
    const from = port.sent.length;
    for (let i = 0; i < 4; i++) { storm(); await settle(); }
    await new Promise(r => setTimeout(r, 250));
    c('read errors in a row: the link is kept and one feed hold is sent', n === 4 && g.lost === null && after(port, from).join() === '33', `${n} ${g.lost} ${after(port, from)}`);
    port.sim.write('$I\n'); await settle();
    c('read errors in a row: the last reader still reads', g.info.some(l => l.startsWith('[OPT:')), g.info.at(-1));
  }
  for (const [name, move, busy] of [['jogging', '$J=G91 G21 X-50 F500', false], ['idle', null, false], ['homing', '$H', true]]) {
    const m = await simLink(), {port, g, clock} = m, s = new Session({g, fx: {}, src: {}});
    if (move) { if (busy) s.busy = 'homing'; g.send(move); await clock.sleep(0.5); }
    const from = port.sent.length;
    port.fail('break'); await settle();
    const t0 = clock.now();
    await s.tick(); await settle();
    const took = clock.now() - t0;
    c(`read error with no run, ${name}: feed hold, then reset within 1 s, said on the page, and the controller answers again`,
      took < 1 &&
      after(port, from).join() === '33,24' && g.readError === null && !g.homed && s.aborting === 0 && s.messages.at(-1).startsWith('USB read error: break') &&
      !port.sim.held && (await g.command('$I'))[0] === 'ok', `${after(port, from)} ${port.sim.state} ${took.toFixed(2)} s ${s.messages.at(-1)}`);
    const k = port.sent.length;
    await s.tick(); await clock.sleep(0.3); await s.tick(); await settle();
    c(`read error with no run, ${name}: stopped once only`, after(port, k).length === 0, after(port, k));
  }
  {
    // the reset is not answered: STOP must still send one, whatever the last report said
    const m = await simLink(), {port, g} = m, s = new Session({g, fx: {}, src: {}});
    port.sim.setSilent(true);
    port.fail('break'); await settle(); await s.tick();
    const said = s.messages.at(-1), k = port.sent.length;
    await s.tick(); await s.tick(); await settle();
    c('read error, reset not answered: it is not sent again on every tick', after(port, k).length === 0, after(port, k));
    g.state = 'Idle';
    await s.dispatch('abort'); await settle();
    c('read error, reset not answered: the page says so, and STOP sends feed hold and reset again', said.includes('did not answer') && after(port, k).join() === '33,24', `${after(port, k)} ${said}`);
  }
  {
    const port = simPort(), tr = new WebSerialTransport(port);
    const clock = {now: port.sim.clock.now, sleep: async s => { port.sim.advance(s); await settle(); }};
    await tr.open();
    const going = connect(tr, clock);
    port.fail('break');
    const g = await going.catch(e => e);
    c('read error while connecting: reset, and the connection is made', g.readError === null && g.rxSize === 253 && after(port, 0).slice(0, 2).join() === '33,24', after(port, 0).slice(0, 4));
  }
  for (const [name, at] of [['$I', l => l.startsWith('[VER')], ['$$', l => l.startsWith('$111')]]) {
    // the answer to that line is cut at `at`, once or at every try
    for (const times of [1, 9]) {
      const port = simPort(), tr = new WebSerialTransport(port); let left = times, buf = '';
      const clock = {now: port.sim.clock.now, sleep: async s => { port.sim.advance(s); await settle(); }};
      await tr.open();
      port.sim.state = 'Idle';                 // where GRBL takes the hold; it ignores one in Alarm
      const feed = port.sim.onData;
      port.sim.onData = d => {
        const text = new TextDecoder().decode(d), i = text.split('\r\n').findIndex(at);
        if (i < 0 || left === 0) { feed(d); return; }
        left--; port.fail('break');
      };
      const g = await connect(tr, clock).catch(e => e); await settle();
      if (times > 1) { port.fail('break'); await settle(); }     // the line stays noisy after the refusal
      const travel = [130, 131, 132].every(k => g.settings?.[k] > 0);
      c(`read error in the answer to ${name}, ${times === 1 ? 'once: asked again, all settings read' : 'every time: refused, and the controller is not left held'}`,
        !port.sim.held && (times === 1 ? travel && g.readError === null : /^USB read error: break, twice/.test(g.message ?? '')), `${g.message} held ${port.sim.held} ${travel}`);
    }
  }
  {
    // STOP's reset is out and its banner on the way when the read error comes
    let now = 0; const sent = [], g = new Grbl({write: d => sent.push(...d)}, {now: () => now});
    const banner = () => g._feed(enc.encode('Grbl 1.1h\r\n')), err = () => g.transport.onReadError?.('read error: x');
    g.realtime(0x18); err(); banner();
    c('read error between a reset and its banner: the banner does not clear it, a reset must follow', g.readError !== null && g.resetAt === null && sent.join() === '24,33', sent.join());
    g.realtime(0x18); err(); banner();
    c('read error after its own reset, before the banner: no second hold, cleared by the banner', g.readError === null && sent.join() === '24,33,24', sent.join());
    err(); g.realtime(0x18); now = 4; err();
    c('a new read error after a reset that was never answered is held again', g.readError !== null && g.resetAt === null && sent.join() === '24,33,24,33,24,33', sent.join());
    g.realtime(0x18); g.send('$H'); g._feed(enc.encode('ok\r\n'));
    c('the banner lost but $H answered: the next run is not stopped for the old error', g.readError === null && g.homed, g.readError);
  }
  {
    const g = new Grbl({write() {}}, {now: () => 0}), job = new Job(null, []), sent = [];
    g.realtime = b => sent.push(b); job.state = 'at_stop'; g.readError = 'read error: x';
    await job.resumeStop(g);
    c('read error at a clamp stop: C does not start the machine', sent.length === 0 && job.state === 'at_stop', sent);
  }
  {
    const m = await simLink(), {port, g} = m, s = new Session({g, fx: {}, src: {}});
    port.sim.setSilent(true); port.fail('break'); await settle(); await s.tick();
    g.state = 'Jog'; const k = port.sent.length, n = s.aborts;
    await s.dispatch('abort'); await settle();
    c('read error, the last report said Jog: STOP resets, not only cancels the jog; what was awaiting was called off', after(port, k).join() === '33,24' && n === 1, `${after(port, k)} ${n}`);
  }
  {
    let opened = 0; const port = fakePort(), tr = new WebSerialTransport(port);
    Object.defineProperty(port, 'readable', {get: () => ++opened > 500 ? null : new ReadableStream({start(x) { x.error(new Error('break')); }})});
    await tr.open(); await new Promise(r => setTimeout(r, 120)); const n = opened;
    tr.closed = true; await tr.reading;
    c('a line held in a break is read again every 50 ms, not in a tight loop', n >= 3 && n < 20, n);
  }
  {
    const got = [], g = new Grbl({write() {}}, {now: () => 0});
    g._feed(enc.encode('<Idle|MPos:1')); g.transport.onReadError?.('read error: x'); g._feed(enc.encode('2.000,0,0>\r\nok\r\n'));
    got.push(g.state, g.mpos, g.acked);
    c('read error in the middle of a line: the halves are not joined into a report', g.state === '?' && g.mpos === null && g.acked === 1, got.join(' '));
  }
  {
    const port = fakePort(), tr = new WebSerialTransport(port); let why = null;
    tr.onClose = w => { why = w; }; tr.onData = () => { throw new Error('bad'); };
    await tr.open(); port.ctl.enqueue(Uint8Array.of(1)); await tr.reading;
    c('transport: a receiver that throws is onClose, not a silent end of reading', why === 'receive error: bad', why);
  }
  for (const [name, says] of [['InvalidStateError', /^port busy: this page still holds it/], ['NetworkError', /^port busy: close gSender/]]) {
    const tr = new WebSerialTransport(fakePort({openError: name})); let msg = '';
    try { await tr.open(); } catch (e) { msg = String(e.message); }
    c(`transport: open() failing with ${name} says "port busy", and who holds it`, says.test(msg), msg);
  }
  {
    const tr = new WebSerialTransport(fakePort({openError: 'SecurityError'})); let name = '';
    try { await tr.open(); } catch (e) { name = e.name; }
    c('transport: any other open() error passes through unchanged', name === 'SecurityError', name);
  }

  // ---- a connect that fails gives the port back ----
  {
    const port = strictPort(), said = [];
    port.sim.setSilent(true);
    for (let i = 0; i < 2; i++) said.push(`${(await connectReal(port)).message} closes ${port.closes}`);
    c('a silent controller: the port is closed once, and the second try says the same, not "port busy"',
      said.every((m, i) => m.startsWith('$I answered timeout') && m.endsWith(`closes ${i + 1}`)), said.join(' / '));
    port.sim.setSilent(false);
    const m = await connectReal(port);
    c('once the controller answers, the next try connects, and that port stays open', m.kind === 'serial' && m.g?.lost === null && port.closes === 2 && m.transport.closed === false,
      `${m.message} closes ${port.closes}`);
    await m.transport?.close();
    c('closing a connected port gives it back too', port.closes === 3, port.closes);
  }
  {
    const port = strictPort(); port.sim.state = 'Idle';          // where GRBL takes the hold
    const open = port.open;
    port.open = async () => {
      await open(); const feed = port.sim.onData;
      port.sim.onData = d => { if (new TextDecoder().decode(d).includes('[VER')) port.fail('break'); else feed(d); };
    };
    const e = await connectReal(port); await settle();
    c('refused after read errors: the reset still goes out before the port is closed, so the controller is not left held',
      /^USB read error: break, twice/.test(e.message ?? '') && port.closes === 1 && port.sent.at(-1) === 0x18 && !port.sim.held,
      `${e.message} closes ${port.closes} last ${port.sent.at(-1)} held ${port.sim.held}`);
  }
  {
    const port = strictPort({stuck: true}); port.sim.setSilent(true);
    let timer; const late = new Promise(r => { timer = setTimeout(r, 10000, {message: 'still connecting'}); });
    const e = await Promise.race([connectReal(port), late]); clearTimeout(timer);
    c('a port that never finishes closing does not keep the page connecting', e.message?.startsWith('$I answered timeout'), e.message);
    const again = await connectReal(port);
    c('the next try then says that this page holds the port, not another program', /^port busy: this page .*Reload/.test(again.message ?? ''), again.message);
  }
  {
    const port = strictPort(), open = port.open; let dies = true;
    port.open = async () => {
      await open(); const feed = port.sim.onData;
      port.sim.onData = d => { if (!dies) feed(d); else if (new TextDecoder().decode(d).includes('[VER')) { dies = false; port.die(); } else feed(d); };
    };
    const e = await connectReal(port);
    c('the cable pulled while connecting: the connect says what it saw, and the port is closed', e.message?.startsWith('$I answered timeout') && port.closes === 1, `${e.message} closes ${port.closes}`);
    const m = await connectReal(port);
    port.fail('The device has been lost.', true); await settle();
    const lost = m.g?.lost; await m.transport?.close();
    const again = await connectReal(port);
    c('a link lost to a read error: closed, its port connects again', /^read error/.test(lost ?? '') && port.closes === 2 && again.g?.lost === null, `${m.message} ${lost} closes ${port.closes} ${again.message}`);
    await again.transport?.close();
  }
  {
    const port = strictPort(), open = port.open;
    port.open = async () => { await open(); port.writable = null; };         // gone as soon as it was open
    const e = await connectReal(port);
    c('a port that opens but cannot be written is closed again', e instanceof Error && port.closes === 1, `${e.message} closes ${port.closes}`);
  }

  // ---- worker feature detection: by the prototype, no port ----
  {
    const W = function () {};
    c('worker detection: true when Worker and WorkerNavigator.prototype.serial exist', webSerialInWorker({Worker: W, WorkerNavigator: {prototype: {serial: 1}}}) === true);
    c('worker detection: false without WorkerNavigator, without serial, without Worker',
      webSerialInWorker({Worker: W}) === false && webSerialInWorker({Worker: W, WorkerNavigator: {prototype: {}}}) === false &&
      webSerialInWorker({WorkerNavigator: {prototype: {serial: 1}}}) === false);
    let touched = 0;
    const proto = Object.defineProperty({}, 'serial', {get() { touched++; return 1; }, enumerable: true});
    webSerialInWorker({Worker: W, WorkerNavigator: {prototype: proto}});
    c('worker detection: the serial getter is never called', touched === 0);
  }

  // ---- the one place navigator.serial is read ----
  {
    // every script or page file (.js .mjs .cjs .jsx .ts .tsx .html .htm, any case) under root, at any depth, but the top-level vendor/ (third-party) and test/ (the tests name the
    // hook on purpose); paths are relative with '/', sorted
    const scanFiles = root => {
      const out = [], walkDir = (d, rel) => {
        for (const e of readdirSync(d, {withFileTypes: true})) {
          const r = rel ? `${rel}/${e.name}` : e.name;
          if (e.isDirectory()) { if (!(rel === '' && (e.name === 'vendor' || e.name === 'test'))) walkDir(join(d, e.name), r); }
          else if (/\.(js|mjs|cjs|jsx|ts|tsx|html|htm)$/i.test(e.name)) out.push(r);
        }
      };
      walkDir(root, ''); return out.sort();
    };
    // the code of a file with comment text removed (/* */ lines, // tails, <!-- --> in html), as lines
    const codeIn = (root, f) => {
      let text = readFileSync(join(root, f), 'utf8');
      if (/\.html?$/i.test(f)) text = text.replace(/<!--[\s\S]*?-->/g, m => m.replace(/[^\n]/g, ''));
      return text.split('\n').map(ln => /^\s*(\*|\/\*)/.test(ln) ? '' : ln.replace(/\s\/\/.*$|^\s*\/\/.*$/, ''));
    };
    const namers = (root, files) => files.filter(f => f !== 'webserial.js' && /_makeTransportFor/.test(codeIn(root, f).join('\n')));
    const files = scanFiles(web), code = f => codeIn(web, f);
    // where the hook is called: 3 calls in all (the two in makeTransport's body, which holds the ONE globalThis.navigator, and the
    // definition), so a second exported caller, or makeTransport folded into one call, is seen
    const fnBody = (text, header) => { const i = text.indexOf(header); if (i < 0) return null; const j = text.indexOf('\n}', i); return j < 0 ? null : text.slice(i, j + 2); };
    const callsInPlace = text => {
      const b = fnBody(text, 'export function makeTransport(');
      return b !== null && (b.match(/_makeTransportFor\(/g) || []).length === 2 && (b.match(/globalThis\.navigator/g) || []).length === 1 &&
        (text.match(/_makeTransportFor\(/g) || []).length === 3;
    };
    c('the scan is not vacuous: it reads webserial.js, cam.js, gcode.js and more than 10 files', ['webserial.js', 'cam.js', 'gcode.js'].every(f => files.includes(f)) && files.length > 10,
      files.join(' '));
    {   // negative control: a copy of the scan's inputs with the hook named in a nested .html, a nested .mjs and a top-level .js
      const d = mkdtempSync(join(tmpdir(), 'scan-')), put = (f, x) => { const p = join(d, f); mkdirSync(dirname(p), {recursive: true}); writeFileSync(p, x); };
      try {
        put('webserial.js', 'export async function _makeTransportFor() {}');
        put('a.js', 'import {_makeTransportFor} from "./webserial.js";');
        put('dev/x.html', '<script type="module">import {_makeTransportFor} from "../webserial.js";</script>');
        put('dev/deep/y.mjs', 'import {_makeTransportFor} from "../../webserial.js";');
        put('ok1.js', '// _makeTransportFor is only named in a comment\n/* _makeTransportFor */\n * _makeTransportFor');
        put('ok2.html', '<!-- _makeTransportFor -->\n<p>none</p>');
        put('vendor/z.js', '_makeTransportFor'); put('test/q.mjs', '_makeTransportFor');
        put('dev/test/q2.mjs', '_makeTransportFor'); put('dev/vendor/z2.js', '_makeTransportFor'); put('dev/w.htm', '<script>_makeTransportFor()</script>');   // only the TOP-LEVEL vendor/ and test/ are skipped
        const got = namers(d, scanFiles(d)).join(' ');
        c('the scan finds the hook named in a top-level .js, nested .html .htm .mjs, in a nested test/ and vendor/ too, and nothing else (comments and the top-level vendor/, test/ are skipped)',
          got === 'a.js dev/deep/y.mjs dev/test/q2.mjs dev/vendor/z2.js dev/w.htm dev/x.html', got);
      } finally { rmSync(d, {recursive: true, force: true}); }
    }
    const hits = [];
    for (const f of files) code(f).forEach((ln, i) => { if (/navigator\.serial/.test(ln)) hits.push({f, i, ln}); });
    const src = readFileSync(join(web, 'webserial.js'), 'utf8');
    const start = src.indexOf('export async function _makeTransportFor'), end = src.length;
    const inside = hits.length === 1 && hits[0].f === 'webserial.js' &&
      src.split('\n').slice(0, hits[0].i).join('\n').length >= start && start >= 0 && end > start;
    c('navigator.serial appears once in web/ (every .js, .mjs, .html outside vendor/ and test/), inside makeTransport\'s implementation (_makeTransportFor)', inside, JSON.stringify(hits.map(h => `${h.f}:${h.i + 1}`)));
    c('no file in web/ but webserial.js names _makeTransportFor', namers(web, files).length === 0, namers(web, files).join(' '));
    c('webserial.js: the hook is called twice, both inside makeTransport\'s body, with the one globalThis.navigator (3 occurrences in all: the definition and those two)',
      callsInPlace(code('webserial.js').join('\n')));
    {   // negative control on text: the real shape passes; a second exported caller, and makeTransport folded into one call, do not
      const good = 'export function makeTransport(k, o) {\n  if (PARK) return _makeTransportFor(true, k, o);\n  return _makeTransportFor(false, k, {...o, navigator: globalThis.navigator});\n}\nexport async function _makeTransportFor(p, k, o) {}\n';
      const extra = good + 'export function openNow(o) { return _makeTransportFor(false, "serial", o); }\n';
      const folded = 'export function makeTransport(k, o) {\n  return openNow(k, o);\n}\nexport function openNow(k, o) { return _makeTransportFor(false, k, {...o, navigator: globalThis.navigator}); }\nexport async function _makeTransportFor(p, k, o) {}\n';
      c('the in-place check passes the real shape and fails a second exported caller and a folded makeTransport',
        callsInPlace(good) === true && callsInPlace(extra) === false && callsInPlace(folded) === false,
        [callsInPlace(good), callsInPlace(extra), callsInPlace(folded)].join(' '));
    }
    c('globalThis.navigator is read once in web/: in makeTransport', files.reduce((n, f) => n + (code(f).join('\n').match(/globalThis\.navigator/g) || []).length, 0) === 1);
    c('getPorts and a connect listener on the serial object appear nowhere in the code', !files.some(f => /getPorts|serial\.addEventListener/.test(code(f).join('\n'))));
  }
}
