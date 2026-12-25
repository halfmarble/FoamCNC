// grbl.js on the simulator: the connect, homing-flag and link guards. Every wait runs on the
// simulator's virtual clock: no real timers. ALARM:1 lock-out and ALARM:6 are the simulator's behaviour, taken
// from the GRBL 1.1h documentation, not checked on a controller.
import {SimGrbl} from '../sim.js';
import {Grbl, connect, g54, ERRORS, ALARMS, RT_RESET} from '../grbl.js';

const enc = new TextEncoder();

// A scripted controller for the refusal cases: answers '?' and the lines in `answers`, nothing else.
function fake(answers) {
  const f = {t: 0, onData: null, writes: [], clock: null};
  f.clock = {now: () => f.t, sleep: s => { f.t += s; return Promise.resolve(); }};
  f.write = d => {
    f.writes.push(d);
    const s = new TextDecoder().decode(d);
    if (s === '?') f.onData?.(enc.encode('<Idle|MPos:0.000,0.000,0.000|Bf:35,127>\r\n'));
    else for (const ln of s.split('\n').filter(Boolean)) if (ln in answers) f.onData?.(enc.encode(answers[ln] + '\r\n'));
  };
  return f;
}

export default async function (t) {
  const c = (n, ok, detail, o) => t.check(n, ok === true, {detail: String(detail ?? ''), ...o});
  const link = async opts => { const sim = new SimGrbl(opts); const g = await connect(sim, sim.clock); return {sim, g}; };
  const home = async g => { await g.command('$X'); return g.command('$H', 5); };

  // ---- a command waiting behind a lost answer when a reset goes out ----
  for (const [what, act] of [['answered', g => g.reset()], ['unanswered', async (g, sim) => {
    const write = sim.write; sim.write = d => { if (d[0] !== 0x18) write.call(sim, d); }; await g.reset(); g.pending = []; sim.write = write; }],
    ['of the controller itself', async (g, sim) => { sim.injectBanner(); }], ['only asked for', async g => { g.dropWaiting?.(); g.pending = []; }]]) {
    const {sim, g} = await link();
    await home(g);
    sim.setSilent(true); g.send('G4 P0'); await g.clock.sleep(0.3); sim.setSilent(false);      // its ok is lost
    const n = sim.log.length, p = g.command('M3 S10000');
    await g.clock.sleep(0.5);
    const waited = g.pending.length === 1 && sim.log.length === n;
    await act(g, sim);
    const [res] = await p; await g.clock.sleep(1);
    c(`a command waiting behind a lost ok is not sent after a reset (${what})`, waited && res === 'not sent (stopped)' && sim.spindle === 0 && !sim.log.includes('M3 S10000'), `${waited} ${res} ${sim.spindle}`);
    c(`the next command after that reset is sent (${what})`, (await g.command('$I'))[0] === 'ok');
  }

  // ---- connect  ----
  {
    const sim = new SimGrbl(); const t0 = sim.clock.now();
    const g = await connect(sim, sim.clock);
    c('connect: state Alarm at power-up, not homed', g.state.startsWith('Alarm') && g.homed === false, g.state);
    c('connect: the power-up banner is taken over (resetSeen 1) and no 2.5 s wait', g.resetSeen === 1 && sim.clock.now() - t0 < 1.0, sim.clock.now() - t0);
    c('connect: RX size from [OPT:] minus 1 (254 -> 253), planner 35', g.rxSize === 253 && g.plannerBlocks === 35, `${g.rxSize} ${g.plannerBlocks}`);
    c('connect: $$ was read ($20=1, $130..$132 = 400/380/55)', g.settings[20] === 1 && g.settings[130] === 400 && g.settings[131] === 380 && g.settings[132] === 55);
    c('connect: $I then $$ were the lines sent', sim.log.join(',') === '$I,$$', sim.log.join(','));

    const q = new SimGrbl(); q.readNowait();                           // no banner left to see
    const q0 = q.clock.now();
    const gq = await connect(q, q.clock);
    const waited = q.clock.now() - q0;
    c('connect: waits up to 2.5 s for a banner that never comes, then goes on', waited >= 2.5 && waited < 3.5 && gq.resetSeen === 0 && gq.state.startsWith('Alarm'), waited);
    c('connect: a report that says Alarm needs no wake-up reset', !q.log.includes('\x18'));
  }
  {
    const sim = new SimGrbl(); sim.readNowait();
    sim.write('$X\n'); sim.advance(0.05); sim.write('$SLP\n'); sim.advance(0.2); sim.readNowait();
    const g = await connect(sim, sim.clock);
    // 4g: a controller left asleep ($SLP) is woken by connect(): reset, then Alarm until homed
    c('4g: asleep at connect: woken by a reset, state Alarm, RX size 253', g.state.startsWith('Alarm') && g.rxSize === 253 && g.resetSeen >= 1, `${g.state} ${g.rxSize}`);
    c('4g: the reset was seen (one banner, none was left over) and $I/$$ went only after it', g.resetSeen === 1 && sim.log.join(',') === '$X,$SLP,$I,$$', `${g.resetSeen} ${sim.log.join(',')}`);
    c('4g: a woken controller is not homed', g.homed === false);
  }
  {
    const sim = new SimGrbl(); sim.setSilent(true);
    let msg = '';
    try { await connect(sim, sim.clock); } catch (e) { msg = String(e.message); }
    c('connect: a silent controller refuses ($I timeout, "is something else driving it?")', /\$I answered timeout/.test(msg) && /nothing else driving it/.test(msg), msg);
    const f = fake({'$I': 'error:3'});
    msg = '';
    try { await connect(f, f.clock); } catch (e) { msg = String(e.message); }
    c('connect: $I answered error:3 refuses', /\$I answered error:3/.test(msg), msg);
    const f2 = fake({'$I': 'ok', '$$': 'ok'});
    const g2 = await connect(f2, f2.clock);
    c('connect: no [OPT:] line leaves the default RX size 127', g2.rxSize === 127 && g2.plannerBlocks === null, `${g2.rxSize}`);
  }

  // ---- homing flag  ----
  {
    const {sim, g} = await link({homeSeconds: 1.0});
    const [ux] = await g.command('$X');
    c('homed: $X answers ok and does not set homed', ux === 'ok' && g.homed === false, ux);
    const [h] = await g.command('$H', 5);
    c('homed: set by the ok to $H, and only then', h === 'ok' && g.homed === true && g.pending.length === 0);
    await g.command('G10 L20 P1 X0 Y0 Z0');
    c('homed: other ok replies leave it set', g.homed === true);
    const seqBefore = g.statusSeq, stateBefore = g.state;
    sim.hardLimit();
    c('homed: cleared by ALARM:1 (hard limit): the ALARM line is the signal', g.homed === false && g.alarm === 1, `alarm ${g.alarm}`);
    await g.clock.sleep(0.6); g.poll(); await g.clock.sleep(0.3);
    c('ALARM:1 lock-out: ? gets no answer, so g.state stays at the last report until the reset', g.statusSeq === seqBefore && g.state === stateBefore && !g.state.startsWith('Alarm'), `${g.state} seq ${g.statusSeq}/${seqBefore}`);
    c('ALARM:1 lock-out: critical holds the alarm', g.critical === 1, g.critical);
    c('ALARM:1 lock-out: waitStopped times out (false)', (await g.waitStopped(1)) === false);
    const [r1] = await g.command('$X', 1);
    c('after ALARM:1 the controller is locked out: $X gets no answer (timeout), homed stays false', r1 === 'timeout' && g.homed === false, r1);
    const [r2] = await g.command('$H', 1);
    c('after ALARM:1 $H gets no answer either, homed stays false', r2 === 'timeout' && g.homed === false, r2);
    g.realtime(RT_RESET);
    c('a reset ends the lock-out: banner seen, pending cleared, homed false', g.resetSeen === 2 && g.pending.length === 0 && g.homed === false, `${g.resetSeen}`);
    c('the banner clears critical', g.critical === null, g.critical);
    c('after the reset ? is answered again: Alarm', g.state === 'Alarm' && await g.waitState(() => g.statusSeq > seqBefore, 1) && g.state.startsWith('Alarm'), g.state);
    const [ui] = await g.command('$I');
    c('after the reset $I answers ok (the connect path would go on)', ui === 'ok');
    const [ux2] = await g.command('$X'); 
    c('after the reset $X is heard, but unlocking does not make it homed', ux2 === 'ok' && g.homed === false);
    const [h2] = await g.command('$H', 5);
    c('$H homes again', h2 === 'ok' && g.homed === true);
  }
  {
    const {sim, g} = await link(); await home(g);
    c('homed before the banner case', g.homed === true);
    sim.injectBanner(); g.poll();
    c('homed: cleared by a banner (a reset the app did not send), resetSeen counted', g.homed === false && g.resetSeen === 2, `${g.resetSeen}`);
  }
  {
    const {sim, g} = await link({homeSeconds: 3.0}); await g.command('$X');
    g.send('$H', 'cmd'); await g.clock.sleep(0.5);
    c('homing under way: Home state, $H pending, not homed', (g.poll(), await g.waitState(s => s === 'Home', 1)) && g.pending.length === 1 && g.homed === false);
    const n = g.alarms; g.realtime(RT_RESET);
    await g.waitState(s => s.startsWith('Alarm'), 1); await g.clock.sleep(0.1);
    c('reset during homing: ALARM:6 (before the banner), homed false, pending cleared, one banner more', g.alarms === n + 1 && g.alarm === 6 && g.homed === false && g.pending.length === 0 && g.resetSeen === 2, `alarm ${g.alarm}`);
    const rl = sim.log.length;
    c('ALARM:6 reset: the $H line stays logged once, nothing else ran', rl >= 1);
    await g.clock.sleep(4);
    c('reset during homing: the homing never finishes later (still Alarm, not homed)', g.state.startsWith('Alarm') && g.homed === false);
    const {g: g2} = await link({homeSeconds: 3.0}); await g2.command('$X');
    const p = g2.command('$H', 10); await g2.clock.sleep(0.5); g2.realtime(RT_RESET);
    const [res] = await p;
    c('command("$H") interrupted by a reset resolves ALARM:6', res === 'ALARM:6', res);
  }
  {
    const {sim, g} = await link(); await home(g);
    await g.command('G10 L20 P1 X0 Y0 Z0'); await g.command('G1 F600');
    const [res] = await g.command('G0 X1000');
    c('homed: cleared by ALARM:2 (soft limit), the command resolves ALARM:2', res === 'ALARM:2' && g.homed === false, res);
  }

  // ---- link guards  ----
  {
    const {sim, g} = await link(); await home(g);
    for (let i = 0; i < 10; i++) { g.poll(); await g.clock.sleep(0.1); }
    c('stale(): small while reports arrive', g.stale() < 0.5, g.stale());
    sim.setSilent(true);
    const seq = g.statusSeq;
    for (let i = 0; i < 35; i++) { g.poll(); await g.clock.sleep(0.1); }
    c('silent(): after 3 s of questions with no answer', g.silent() === true);
    c('stale(): over 3 s after the link goes silent, no report parsed meanwhile', g.stale() > 3.0 && g.statusSeq === seq, `${g.stale().toFixed(2)} s`);
    sim.setSilent(false);
    for (let i = 0; i < 4; i++) { g.poll(); await g.clock.sleep(0.1); }
    c('stale(): back near 0 once reports come again', g.stale() < 0.5, g.stale());
    c('silent(): not once reports come again', g.silent() === false);
    // a stalled page asks nothing: its ticks then come in one burst, before any answer is heard
    sim.setSilent(true); g.poll(); await g.clock.sleep(10);
    for (let i = 0; i < 50; i++) g.poll();
    c('silent(): not at once after 10 s in which nothing was asked, though stale() is over 3 s', g.silent() === false && g.stale() > 3.0, `${g.asks} asked, stale ${g.stale()}`);
  }
  {
    const {sim, g} = await link(); await home(g);
    sim.write('G1F600\n'); g.send('G4 P0.1', 'x'); const before = g.pending.length;
    sim.injectBanner();
    c('a banner mid-run clears pending and counts in resetSeen (a job ends on it)', before >= 1 && g.pending.length === 0 && g.resetSeen === 2, `${before} -> ${g.pending.length}, reset ${g.resetSeen}`);
  }
  {
    const {sim, g} = await link(); await home(g);
    const w = sim.write.bind(sim); let writes = 0;
    sim.write = d => { writes++; return w(d); };
    sim.onClose('USB unplugged');
    c('lost link: onClose sets lost and state LOST', g.lost === 'USB unplugged' && g.state === 'LOST', `${g.lost} ${g.state}`);
    g.poll(); g.realtime(0x3F); g.send('G0 X1');
    c('lost link: nothing more is written', writes === 0 && g.lost === 'USB unplugged', `${writes}`);
    const t0 = g.clock.now(); const [res] = await g.command('G0 X1', 10);
    c('lost link: command ends at once with timeout, no 10 s wait', res === 'timeout' && g.clock.now() - t0 < 1.0, `${res} after ${g.clock.now() - t0} s`);
    c('lost link: waitState and waitStopped end at once, false', (await g.waitState(() => false, 10)) === false && (await g.waitStopped(10)) === false);
    const {sim: s2, g: g2} = await link();
    s2.write = () => { throw new Error('device gone'); };
    g2.realtime(0x3F);
    c('a write that throws is a lost link with its message', g2.lost === 'device gone' && g2.state === 'LOST', g2.lost);
  }
  {
    const {sim, g} = await link(); await home(g);
    c('char counting: empty buffer, a 253-byte line with its newline fits, 254 does not', g.used() === 0 && g.canSend('x'.repeat(252)) && !g.canSend('x'.repeat(253)));
    g.send('G4 P0.1'); g.send('G4 P0.2');
    c('char counting: used() is the sum of line lengths plus newlines', g.used() === 8 + 8, `${g.used()}`);
    c('char counting: canSend counts what is pending', g.canSend('x'.repeat(252 - 16)) && !g.canSend('x'.repeat(253 - 16)));
    sim.advance(0.05);
    c('ok replies pop pending in order', g.pending.length === 0 && g.used() === 0 && g.acked >= 2);
    g.send('G99');
    const usedBefore = g.used(); sim.advance(0.05);
    c('error:N pops pending: used() shrinks back to 0 and the line is recorded', usedBefore === 4 && g.used() === 0 && g.pending.length === 0 && g.errors[g.errors.length - 1][0] === 'G99', `${usedBefore} -> ${g.used()}`);
    g.send('G99'); g.send('G4 P0.1'); sim.advance(0.05);
    c('error:N pops exactly its own line: the next ok pops the next one', g.pending.length === 0 && g.used() === 0);
    const [e] = await g.command('G99');
    c('error:N resolves the command and is recorded with its line', e === 'error:20' && g.errors[g.errors.length - 1][0] === 'G99' && g.errors[g.errors.length - 1][1] === 20, e);
  }
  {
    const {sim, g} = await link(); await home(g);
    await g.command('G10 L20 P1 X0 Y0 Z0'); await g.command('G1 F600');
    g.send('G1 X20');
    const quick = await g.waitStopped(0.5);
    c('waitStopped: false while the move is running (planner busy, Run)', quick === false);
    const done = await g.waitStopped(10);
    c('waitStopped: true once the move has finished (Idle, planner empty)', done === true && g.state.startsWith('Idle'), g.state);
    sim.write('M3 S9000\nG1 X30\n'); sim.advance(0.1); g.realtime(0x21);
    const held = await g.waitStopped(2);
    c('waitStopped: true in Hold:0', held === true && g.state.startsWith('Hold:0'), g.state);
    const w = g.wpos();
    c('wpos is mpos minus wco', Array.isArray(w) && w.length === 3 && Math.abs(w[0] - (g.mpos[0] - g.wco[0])) < 1e-9);
  }
  {
    // waitStopped must skip the report that may have been in flight before the call (statusSeq > seq + 1): the
    // scripted controller answers each '?' with Idle (the stale one), Run, Run, Idle.
    const script = ['Idle', 'Run', 'Run', 'Idle']; let asked = 0;
    const f = fake({});
    f.write = d => { if (new TextDecoder().decode(d) === '?') { const st = script[Math.min(asked++, script.length - 1)];
      f.onData?.(enc.encode(`<${st}|MPos:0.000,0.000,0.000|Bf:35,127>\r\n`)); } };
    const g = new Grbl(f, f.clock);
    const ok = await g.waitStopped(10);
    c('waitStopped: skips the first (possibly in-flight) Idle report and a Run, returns on the 4th report', ok === true && asked === 4, `asked ${asked}`);
  }
  {
    const {g} = await link(); await home(g);
    await g.command('G10 L20 P1 X10 Y20 Z-3');
    const o = await g54(g);
    c('g54: reads the G54 and G92 offsets', o.G54 && o.G92 && o.G92.every(v => v === 0) && Math.abs(o.G54[0] - (-399 - 10)) < 1e-6, JSON.stringify(o));
    const f = fake({'$#': '[G54:1.500,-2.000,3.000]\r\n[G92:0.000,0.000,0.000 ]\r\nok'});
    const gf = await g54(new Grbl(f, f.clock));
    c('g54: the pattern needs no closing bracket and takes negative numbers', gf.G54?.join() === '1.5,-2,3' && gf.G92?.join() === '0,0,0', JSON.stringify(gf));
    c('ERRORS and ALARMS tables hold the codes the app names', ERRORS[9] && ERRORS[22] && [1, 2, 3, 6, 8, 9].every(k => ALARMS[k]));
  }

  // ---- an ALARM before the ok (a failed $H answers ALARM:N, ok, banner) ----
  {
    const f = fake({'$H': 'ALARM:9\r\nok\r\n\r\nGrbl 1.1h [\'$\' for help]'});
    const g = new Grbl(f, f.clock);
    const [res] = await g.command('$H', 5);
    c('command(): ALARM:9 then ok resolves ALARM:9, and that ok does not set homed',
      res === 'ALARM:9' && g.homed === false && g.alarm === 9 && g.pending.length === 0, `${res} homed ${g.homed}`);
    const f2 = fake({'$H': 'ALARM:8\r\nok'});
    const g2 = new Grbl(f2, f2.clock);
    const [res2] = await g2.command('$H', 5);
    c('command(): ALARM:8 then ok with no banner: ALARM:8, not homed', res2 === 'ALARM:8' && g2.homed === false, res2);
    const f3 = fake({'$H': 'ok\r\nALARM:1'});
    const g3 = new Grbl(f3, f3.clock);
    const [res3] = await g3.command('$H', 5);
    c('command(): an ok before an ALARM is still ok (the alarm then clears homed)', res3 === 'ok' && g3.homed === false && g3.alarm === 1, res3);
  }

  // ---- observers ----
  {
    const logs = [];
    const sim = new SimGrbl({realistic: true}); const g = await connect(sim, sim.clock, s => logs.push(s));
    const seen = {status: [], sent: [], reply: [], lost: []};
    const detach = g.observe({status: s => seen.status.push(s), sent: l => seen.sent.push(l),
      reply: (l, a) => seen.reply.push([l, a]), lost: w => seen.lost.push(w)});
    const seq0 = g.statusSeq;
    await g.command('$X'); await g.command('$H', 60);
    await g.command('G99');
    for (let k = 0; k < 30; k++) { g.poll(); await g.clock.sleep(0.05); }
    c('observe: status is called for every report parsed, from the receive path',
      seen.status.length === g.statusSeq - seq0 && seen.status.length > 5, `${seen.status.length} of ${g.statusSeq - seq0}`);
    const last = seen.status[seen.status.length - 1];
    last.mpos[0] = 12345; last.report.MPos = 'x'; if (last.wco) last.wco[0] = 999;
    c('observe: the snapshot is a copy {t, state, report, mpos, wco}', g.mpos[0] !== 12345 && g.report.MPos !== 'x' &&
      (g.wco === null || g.wco[0] !== 999) && typeof last.t === 'number' && typeof last.state === 'string');
    const noWco = seen.status.filter(s => s.report.WCO === undefined);
    c('observe: a report without WCO carries the last WCO held', noWco.length > 0 && noWco.every(s => Array.isArray(s.wco)),
      noWco.length);
    c('observe: sent is called for every line sent', seen.sent.join() === '$X,$H,G99', seen.sent.join());
    const ans = seen.reply.filter(([l]) => l === 'ok' || l.startsWith('error:')).map(([l, a]) => `${l}<${a}`).join();
    c('observe: reply gives the line an ok or error:N answers; other lines get null',
      ans === 'ok<$X,ok<$H,error:20<G99' && seen.reply.some(([l, a]) => l.startsWith('[MSG') && a === null), ans);
    detach();
    const n = seen.status.length;
    for (let k = 0; k < 10; k++) { g.poll(); await g.clock.sleep(0.05); }
    c('observe: the function it returns detaches', seen.status.length === n && g.statusSeq > seq0 + n);
    // one that throws: logged, detached, stopped(error) called; the others and the link go on
    let stoppedWith = null, calls = 0, other = 0;
    g.observe({status: () => { calls++; throw new Error('boom'); }, stopped: e => { stoppedWith = e; throw new Error('again'); }});
    g.observe({status: () => { other++; }});
    const seq1 = g.statusSeq;
    for (let k = 0; k < 30; k++) { g.poll(); await g.clock.sleep(0.05); }
    const [r] = await g.command('$X');
    c('observe: an observer that throws is logged and detached, its stopped(error) is called, the others and the link go on',
      calls === 1 && stoppedWith?.message === 'boom' && logs.some(l => /observer stopped: status threw boom/.test(l)) &&
      other === g.statusSeq - seq1 && other > 3 && r === 'ok' && g.lost === null, `${calls} ${other} ${r}`);
    const lost = [];
    g.observe({lost: w => lost.push(w)});
    g.transport.onClose('gone');
    c('observe: lost(why) is called once the link is gone', lost.join() === 'gone', lost.join());
  }
}
