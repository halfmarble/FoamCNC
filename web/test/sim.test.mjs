// SimGrbl (web/sim.js) checks. Runs on the virtual clock: no real waiting.
import {connect} from '../grbl.js';
import {SimGrbl} from '../sim.js';

function rig(opts) {
  const sim = new SimGrbl(opts);
  const dec = new TextDecoder();
  sim.readNowait();                                // drop the power-up banner (checked apart)
  const r = {sim, text: ''};
  sim.onData = d => { r.text += dec.decode(d); };
  r.take = () => { const s = r.text; r.text = ''; return s; };
  r.send = (line, dt = 0.05) => { sim.write(line + '\n'); sim.advance(dt); return r.take(); };
  r.rt = b => { sim.write(Uint8Array.of(b)); return r.take(); };
  r.status = () => r.rt(0x3F).trim();
  r.home = () => { r.send('$X'); r.send('$H', 1.1); r.take(); };
  r.stateOf = s => (s.match(/^<([^|>]+)/) || [])[1];
  return r;
}
const num = (s, key) => (s.match(new RegExp(key + ':([-\\d.,A-Za-z]+)')) || [])[1];

export default async function (t) {
  const c = (n, ok, detail) => t.check(n, ok === true, {detail: String(detail ?? '')});

  // ---- banner and status format ----
  {
    const r = rig();
    const r2 = new SimGrbl(); const first = new TextDecoder().decode(r2.readNowait());
    c('banner text holds Grbl 1.1h and the unlock hint', /Grbl 1\.1h \['\$' for help\]/.test(first) && /\$H/.test(first), first);
    const s = r.status();
    c('status format <State|MPos|Bf|FS|WCO|Ov>', /^<Alarm\|MPos:0\.000,0\.000,0\.000\|Bf:35,254\|FS:0,0\|WCO:0\.000,0\.000,0\.000\|Ov:100,100,100>$/.test(s), s);
    c('Alarm: g-code refused with error:9', r.send('G0X1') === 'error:9\r\n');
    c('$X unlocks to Idle', /ok/.test(r.send('$X')) && r.stateOf(r.status()) === 'Idle');
    c('$I carries [OPT:V,35,254]', /\[OPT:V,35,254\]\r\nok/.test(r.send('$I')));
    const g = r.send('$$');
    c('$$ lists $20=1 and $130..$132 travel 400/380/55', /\$20=1/.test(g) && /\$130=400\.000/.test(g) && /\$131=380\.000/.test(g) && /\$132=55\.000/.test(g));
    c('$# prints G54 and G92', /\[G54:0\.000,0\.000,0\.000\]/.test(r.send('$#')));
    c('bad line is error:20 / unknown G is error:20', r.send('G99') === 'error:20\r\n');
    c('log records each received line', r.sim.log.includes('$X') && r.sim.log.includes('$I') && r.sim.log.includes('G99'));
  }

  // ---- homing time, G10 L20, motion, status in motion ----
  {
    const r = rig();
    r.send('$X'); r.take();
    r.sim.write('$H\n'); r.sim.advance(0.5);
    c('$H: Home state before its time, no ok yet', r.stateOf(r.status()) === 'Home' && !/ok/.test(r.take()));
    r.sim.advance(0.6);
    const o = r.take();
    c('$H: ok after homeSeconds, Idle at -399,-379,-1', /ok/.test(o) && /MPos:-399\.000,-379\.000,-1\.000/.test(r.status()));
    c('G10 L20 P1 sets WCO from MPos', r.send('G10L20P1X10Y10Z0') === 'ok\r\n' && /WCO:-409\.000,-389\.000,-1\.000/.test(r.status()));
    r.send('G1F600');
    const up = r.send('G1X10Y10Z5');             // work Z5 is machine Z4: above the machine zero
    c('target above machine zero raises ALARM:2 (soft limit)', up === 'ALARM:2\r\n[MSG:Reset to continue]\r\n', up);
  }

  // ---- soft limit ----
  {
    const r = rig(); r.home();
    r.send('G10L20P1X0Y0Z0');
    const a = r.send('G1X5F600');                                         // wco is -399 -> machine X -394 fine
    c('in-travel move answers ok', a === 'ok\r\n', a);
    const b = r.send('G0X1000');
    c('move outside travel answers ALARM:2 and sets Alarm', b === 'ALARM:2\r\n[MSG:Reset to continue]\r\n' && r.sim.state === 'Alarm', b);
    c('ALARM:2 flushed the queue and stopped the spindle', r.sim.queue.length === 0 && r.sim.spindle === 0);
    const r2 = rig(); r2.home();
    c('$J= beyond travel is error:15', r2.send('$J=G91X500F500') === 'error:15\r\n');
    c('$J= inside travel is ok and state Jog', r2.send('$J=G91X10F6000', 0.001) === 'ok\r\n' && r2.stateOf(r2.status()) === 'Jog');
    r2.rt(0x85);
    c('0x85 cancels the jog to Idle', r2.stateOf(r2.status()) === 'Idle' && r2.sim.queue.length === 0);
    c('$20=0 turns soft limits off', r2.send('$20=0') === 'ok\r\n' && r2.send('G0X500') === 'ok\r\n');
    c('$99=1 is error:3', r2.send('$99=1') === 'error:3\r\n');
  }

  // ---- hold / resume, feed override, Ov block schedule ----
  {
    const r = rig(); r.home();
    r.send('G10L20P1X0Y0Z0'); r.send('G1F600'); r.send('G1X100');
    r.sim.advance(1);
    const run = r.status();
    c('Run while cutting, FS carries the feed', r.stateOf(run) === 'Run' && /FS:600,/.test(run), run);
    const x0 = r.sim.mpos[0];
    r.rt(0x21); const h = r.status();
    c('! in Run gives Hold:0', r.stateOf(h) === 'Hold:0', h);
    r.sim.advance(2);
    c('no motion while held', r.sim.mpos[0] === x0);
    r.rt(0x7E);
    c('~ resumes: Run again', r.stateOf(r.status()) === 'Run');
    r.sim.advance(1);
    c('position advances after resume', r.sim.mpos[0] > x0);
    // 600 mm/min = 10 mm/s; at override 100 over 1 s moves 10 mm
    const xa = r.sim.mpos[0]; r.rt(0x91); r.rt(0x91); r.sim.advance(1);
    c('override +20 moves 12 mm in 1 s', Math.abs((r.sim.mpos[0] - xa) - 12) < 0.05, r.sim.mpos[0] - xa);
    const o = r.status();
    c('Ov shows 120 after 0x91 twice, printed at once', /Ov:120,100,100/.test(o), o);
    r.rt(0x92); r.rt(0x90);
    c('0x90 returns to 100', /Ov:100,100,100/.test(r.status()));
    for (let i = 0; i < 30; i++) r.rt(0x92);
    r.rt(0x3F); r.take();
    c('override floor is 10', r.sim.ovr === 10);
    for (let i = 0; i < 30; i++) r.rt(0x91);
    c('override ceiling is 200', r.sim.ovr === 200);
    r.rt(0x90);
    // schedule: Ov appears on a busy report only every 20th
    let withOv = 0, n = 100;
    for (let i = 0; i < n; i++) if (/Ov:/.test(r.status())) withOv++;
    c('Ov block is on a 10-20 report schedule, not every report', withOv >= 4 && withOv <= 10, `${withOv} of ${n}`);
    r.rt(0x18);
  }

  // ---- overflow flag and planner/Bf ----
  {
    const r = rig(); r.home();
    r.send('G10L20P1X0Y0Z0');
    const line = 'G1X1F600';                                                // 10 bytes with newline
    r.sim.write(line + '\n'); r.sim.advance(0.01);
    c('overflow starts false', r.sim.overflow === false);
    // fill the planner with long moves, then flood the rx buffer without advancing
    r.sim.write('G1X1\nG1X2\n'.repeat(20)); r.sim.advance(0.001);     // 40 short blocks in 200 bytes
    c('planner full: Bf reports 0 blocks free', /Bf:0,/.test(r.status()), r.status());
    let sent = 0;
    while (sent < 300) { r.sim.write('G1X50\n'); sent += 7; if (r.sim.overflow) break; }
    c('overflow flag set once more than 254 bytes sit unparsed', r.sim.overflow === true);
    const r2 = rig(); r2.home();
    r2.sim.write('G1X0.1F600\n'.repeat(23));                         // 23 * 11 = 253 <= 254
    c('253 bytes do not overflow', r2.sim.overflow === false);
    r2.sim.write('G');                                               // the 254th byte still fits
    c('254 bytes do not overflow', r2.sim.overflow === false);
    r2.sim.write('1');                                               // 253 + 2 bytes sit unparsed (no advance): the 255th has no room
    c('a byte past 254 unparsed sets overflow', r2.sim.overflow === true);
    const r3 = rig(); r3.home(); r3.send('G10L20P1X0Y0Z0'); r3.take();
    r3.sim.write('G4P1\n'); r3.sim.advance(0.01);
    c('G4 dwell is queued and answered ok', /ok/.test(r3.take()) && r3.sim.log.includes('G4P1'));
    r3.sim.advance(0.5);
    c('dwell runs: state Run during, Idle after', r3.stateOf(r3.status()) === 'Run');
    r3.sim.advance(0.6);
    c('dwell ends in Idle', r3.stateOf(r3.status()) === 'Idle');
  }

  // ---- M0 ----
  {
    const r = rig(); r.home();
    r.send('G10L20P1X0Y0Z0'); r.send('G1F600'); r.send('G1X10');
    r.sim.write('M0\nG1X20\n'); r.sim.advance(0.2);
    c('M0 waits for the queue to drain (no ok yet)', !/ok/.test(r.take()) && r.sim.m0 === false);
    r.sim.advance(1.5);
    const o = r.take();
    c('M0 reached: Hold:0, no ok sent', r.stateOf(r.status()) === 'Hold:0' && !/ok/.test(o), o);
    const x = r.sim.mpos[0]; r.sim.advance(3);
    c('nothing moves while M0 holds, line after M0 not parsed', r.sim.mpos[0] === x && !r.sim.log.includes('G1X20'));
    const k = r.rt(0x7E);
    c('~ answers the M0 with ok and resumes', k === 'ok\r\n', k);
    r.sim.advance(3);
    c('program continues after M0', r.sim.log.includes('G1X20') && r.sim.mpos[0] > x);
    r.rt(0x18);
    // reset in M0 hold
    const q = rig(); q.home(); q.send('G10L20P1X0Y0Z0'); q.send('G1F600'); q.send('M0'); q.sim.advance(0.2); q.take();
    const rr = q.rt(0x18);
    c('reset in M0 hold: banner, no ALARM:3, Idle (position kept)', /Grbl 1\.1h/.test(rr) && !/ALARM/.test(rr) && q.stateOf(q.status()) === 'Idle', rr);
  }

  // ---- reset ----
  {
    const r = rig(); r.home();
    r.send('G10L20P1X0Y0Z0'); r.send('M3S10000'); r.send('G1F600'); r.send('G1X100'); r.sim.advance(0.5);
    const pos = r.sim.mpos[0];
    const o = r.rt(0x18);
    c('reset in motion: banner then ALARM:3', /Grbl 1\.1h[\s\S]*ALARM:3/.test(o), o);
    c('reset in motion: Alarm, spindle off, position kept, queue empty', r.stateOf(r.status()) === 'Alarm' && r.sim.spindle === 0 && r.sim.mpos[0] === pos && r.sim.queue.length === 0);
    const q = rig(); q.home();
    const idle = q.rt(0x18);
    c('reset at Idle: banner only, Idle', /Grbl 1\.1h/.test(idle) && !/ALARM/.test(idle) && q.stateOf(q.status()) === 'Idle', idle);
    const h = rig(); h.send('$X'); h.sim.write('$H\n'); h.sim.advance(0.1); h.take();
    const hr6 = h.rt(0x18);
    // ALARM:6 behaviour is taken from the GRBL 1.1h documentation, not checked on a controller
    c('reset in homing: ALARM:6 BEFORE the banner (not ALARM:3), homing does not finish later',
      /^ALARM:6\r\n\r\nGrbl 1\.1h/.test(hr6) && !/Grbl[\s\S]*ALARM/.test(hr6) && !/ALARM:3/.test(hr6) && (h.sim.advance(5), h.stateOf(h.status()) === 'Alarm' && !/ok/.test(h.take())), hr6);
    const h2 = rig(); h2.send('$X'); h2.sim.write('$H\n'); h2.sim.advance(0.1); h2.take();
    h2.sim.injectBanner();
    const hb = h2.take();
    c('banner injected during homing (power-up style): banner, NO ALARM:6, Alarm, homing ended', /Grbl 1\.1h/.test(hb) && !/ALARM/.test(hb) && h2.sim.state === 'Alarm' && h2.sim.homingUntil === null && h2.sim.mpos[0] === 0, hb);
    const hold = rig(); hold.home(); hold.send('G10L20P1X0Y0Z0'); hold.send('G1F600'); hold.send('G1X100'); hold.sim.advance(0.3);
    hold.rt(0x21); const hr = hold.rt(0x18);
    c('reset in feed hold: no ALARM:3, Idle', !/ALARM/.test(hr) && hold.stateOf(hold.status()) === 'Idle', hr);
  }

  // ---- alarms 1 and 3, injected banner ----
  {
    const r = rig(); r.home(); r.send('G10L20P1X0Y0Z0'); r.send('G1F600'); r.send('G1X100'); r.sim.advance(0.2); r.take();
    r.sim.hardLimit();
    const a = r.take();
    c('hardLimit(): ALARM:1, Alarm state, queue flushed', /ALARM:1/.test(a) && r.sim.state === 'Alarm' && r.sim.queue.length === 0, a);
    const b = rig(); b.home(); b.send('G10L20P1X0Y0Z0'); b.send('M3S9000'); b.send('G1F600'); b.send('G1X100'); b.sim.advance(0.2); b.take();
    b.sim.injectBanner();
    const t1 = b.take();
    c('injectBanner() mid-run: banner and ALARM:3, planner lost, spindle off', /Grbl 1\.1h/.test(t1) && /ALARM:3/.test(t1) && b.sim.queue.length === 0 && b.sim.spindle === 0, t1);
  }

  // ---- ALARM:1 lock-out, `!` in Idle (both taken from the GRBL 1.1h documentation, not checked on a controller) ----
  {
    const r = rig(); r.home(); r.send('G10L20P1X0Y0Z0'); r.send('G1F600'); r.send('G1X100'); r.sim.advance(0.2); r.take();
    const nLog = r.sim.log.length;
    r.sim.hardLimit(); const a = r.take();
    c('ALARM:1 prints [MSG:Reset to continue]', /ALARM:1\r\n\[MSG:Reset to continue\]/.test(a), a);
    c('after ALARM:1 a line (G-code, $X, $H, $$) gets no answer and changes nothing',
      r.send('$X') === '' && r.send('$H', 2) === '' && r.send('G0X1') === '' && r.send('$$') === '' && r.sim.state === 'Alarm');
    c('during the ALARM:1 lock-out ? gets NO answer', r.rt(0x3F) === '' && r.sim.out === '');
    c('after ALARM:1 the refused lines are never executed', r.sim.log.length === nLog && r.sim.rx === '');
    c('after ALARM:1 ! ~ and the override bytes are dropped; still no answer to ?', (r.rt(0x21), r.rt(0x7E), r.rt(0x91), r.sim.state === 'Alarm' && r.sim.held === false && r.sim.ovr === 100 && r.rt(0x3F) === ''));
    const w = r.rt(0x18);
    c('0x18 leaves the lock-out: banner, Alarm, no ALARM line', /Grbl 1\.1h/.test(w) && !/ALARM/.test(w) && r.stateOf(r.status()) === 'Alarm', w);
    c('after the reset $H is heard again and homes', (r.send('$H', 1.2), r.stateOf(r.status()) === 'Idle'));
    const e = rig(); e.home(); e.sim.hardLimit(); e.take(); e.sim.advance(0.4);
    c('a reset within 0.5 s of ALARM:1 is dropped, one after it is heard', e.rt(0x18) === '' && e.sim.locked && (e.sim.advance(0.2), /Grbl 1\.1h/.test(e.rt(0x18))) && !e.sim.locked);
    const q = rig(); q.home(); q.sim.hardLimit(); q.take(); q.send('$X'); q.send('$I'); q.sim.advance(0.6);
    c('lines sent during the lock-out are dropped, not queued for after the reset', (q.rt(0x18), !/ok/.test(q.take()) && q.sim.rx === ''));
    // ALARM:2 is a critical event too
    const s2 = rig(); s2.home(); s2.send('G10L20P1X0Y0Z0'); s2.take();
    const so = s2.send('G0X1000');
    c('ALARM:2 locks out: no answer to ?, to $X, to G-code', /ALARM:2\r\n\[MSG:Reset to continue\]/.test(so) && s2.rt(0x3F) === '' && s2.send('$X') === '' && s2.send('G0X1') === '' && s2.sim.state === 'Alarm');
    const s2n = s2.sim.log.length; s2.send('$H', 2);
    c('ALARM:2 lock-out: nothing executed, $H does not home', s2.sim.log.length === s2n && s2.sim.state === 'Alarm' && s2.sim.homingUntil === null);
    s2.sim.advance(0.6);
    const s2r = s2.rt(0x18);
    c('ALARM:2 lock-out ends at 0x18: banner, Alarm, answers ? and $X again', /Grbl 1\.1h/.test(s2r) && s2.stateOf(s2.status()) === 'Alarm' && /ok/.test(s2.send('$X')));

    // `!` in Idle enters Hold:0 (GRBL 1.1h protocol.c); lines wait unparsed until `~`
    const i = rig(); i.home(); i.send('G10L20P1X0Y0Z0'); i.take();
    i.rt(0x21);
    c('! while Idle enters Hold:0', i.stateOf(i.status()) === 'Hold:0' && i.sim.held === true);
    const heldOut = i.send('G1F600') + i.send('G1X10', 0.3);
    c('in Hold:0 from Idle a line gets no ok and does not run', heldOut === '' && i.sim.mpos[0] === -399 && !i.sim.log.includes('G1X10') && i.sim.rx === 'G1F600\nG1X10\n', heldOut);
    const rs = i.rt(0x7E); i.sim.advance(0.01);
    const afterOk = i.take();
    c('~ returns to Idle/Run and the waiting lines run, each answered ok', i.sim.held === false && /ok/.test(rs + afterOk) && i.sim.log.includes('G1X10'), rs + afterOk);
    i.sim.advance(0.5);
    c('the held move then moves', i.sim.mpos[0] > -399);
    const ib = rig(); ib.home(); ib.rt(0x21); ib.rt(0x7E);
    c('! then ~ in Idle with nothing sent: back to Idle', ib.stateOf(ib.status()) === 'Idle' && ib.sim.held === false);
    const al = rig(); al.rt(0x21); al.rt(0x7E);
    c('! and ~ in Alarm are ignored', al.stateOf(al.status()) === 'Alarm' && al.sim.held === false);
    const hm = rig(); hm.send('$X'); hm.sim.write('$H\n'); hm.sim.advance(0.1); hm.take(); hm.rt(0x21);
    c('! while homing is ignored: still Home', hm.stateOf(hm.status()) === 'Home' && hm.sim.held === false);
    const sl = rig(); sl.home(); sl.send('$SLP'); sl.rt(0x21);
    c('! while asleep is ignored: still Sleep', sl.stateOf(sl.status()) === 'Sleep' && sl.sim.held === false);
  }

  // ---- $SLP and wake ----
  {
    const r = rig(); r.home();
    const s = r.send('$SLP');
    c('$SLP answers ok and [MSG:Sleeping]', /ok\r\n\[MSG:Sleeping\]/.test(s), s);
    c('status shows Sleep', r.stateOf(r.status()) === 'Sleep');
    c('a sleeping controller answers no line', r.send('G0X0') === '' && r.send('$X') === '');
    const w = r.rt(0x18);
    c('0x18 wakes it: banner and Alarm (re-home needed)', /Grbl 1\.1h/.test(w) && r.stateOf(r.status()) === 'Alarm', w);
    c('after wake $X then $H work', /ok/.test(r.send('$X')) && (r.send('$H', 1.2), r.stateOf(r.status()) === 'Idle'));
  }

  // ---- silent link ----
  {
    const r = rig(); r.home(); r.send('G10L20P1X0Y0Z0'); r.send('G1F600'); r.send('G1X100'); r.sim.advance(0.2); r.take();
    r.sim.setSilent(true);
    c('silent link: ? gets no answer', r.rt(0x3F) === '');
    c('silent link: a line gets no ok', r.send('$#') === '');
    const x = r.sim.mpos[0]; r.sim.advance(1);
    c('silent link: the machine keeps moving', r.sim.mpos[0] > x);
    c('silent link: nothing is queued for later delivery', r.sim.readNowait().length === 0);
    r.sim.setSilent(false);
    c('link back: status answers again', /^<Run/.test(r.status()));
  }

  // ---- 0x9E spindle-stop override ----
  {
    const r = rig(); r.home(); r.send('G10L20P1X0Y0Z0'); r.send('G1F600'); r.send('M3S9000'); r.send('G1X100'); r.sim.advance(0.3);
    const run = r.status();
    c('spindle on in Run: FS carries rpm, A:S on the Ov block', /FS:600,9000/.test(run) && /\|Ov:100,100,100\|A:S>/.test(run), run);
    r.rt(0x9E);
    c('0x9E in Run is ignored (honoured only in Hold)', r.sim.spindleStopped === false && /FS:600,9000/.test(r.status()));
    r.rt(0x21);
    const h1 = r.status();
    c('in Hold before 0x9E: Hold:0, spindle still on', r.stateOf(h1) === 'Hold:0' && /FS:\d+,9000/.test(h1), h1);
    r.rt(0x9E);
    const h2 = r.status();
    c('0x9E in Hold: spindle 0, Ov block printed at once, no A:S', /FS:\d+,0\|/.test(h2) && /\|Ov:100,100,100>$/.test(h2) && !/A:S/.test(h2), h2);
    let noOv = 0;
    for (let i = 0; i < 5; i++) if (!/Ov:/.test(r.status())) noOv++;
    c('reports between Ov blocks carry no Ov: and so no A: field', noOv >= 4, `${noOv} of 5`);
    r.rt(0x9E);
    const h3 = r.status();
    c('second 0x9E restores: spindle back, A:S after Ov', /FS:\d+,9000/.test(h3) && /\|Ov:100,100,100\|A:S>/.test(h3), h3);
    r.rt(0x9E); c('stopped again', r.sim.spindleStopped === true);
    r.rt(0x7E);
    const rs = r.status();
    c('cycle start restores the spindle and runs', r.sim.spindleStopped === false && /^<Run/.test(rs) && /FS:600,9000/.test(rs), rs);
    r.rt(0x21); r.rt(0x9E); r.rt(0x18);
    c('reset clears the stop override and the spindle', r.sim.spindleStopped === false && r.sim.spindle === 0);
    const ig = rig({ignore9E: true}); ig.home(); ig.send('G10L20P1X0Y0Z0'); ig.send('G1F600'); ig.send('M3S9000'); ig.send('G1X100'); ig.sim.advance(0.2);
    ig.rt(0x21); ig.rt(0x9E);
    c('ignore9E: the spindle stays on in Hold', ig.sim.spindleStopped === false && /FS:\d+,9000/.test(ig.status()));
    const m = rig(); m.home(); m.send('G10L20P1X0Y0Z0'); m.send('M3S9000'); m.send('M0'); m.sim.advance(0.2); m.take();
    m.rt(0x9E);
    c('0x9E also works in an M0 pause', m.sim.spindleStopped === true && /FS:0,0/.test(m.status()));
  }

  // ---- opts.realistic: off by default ----
  {
    const r = rig(); r.send('$X'); r.sim.write('$H\n'); r.sim.advance(0.1); r.take();
    const during = [r.status(), r.status(), r.status()];
    c('realistic off: ? is answered while homing, every report with WCO', during.every(s => /^<Home\|.*WCO:/.test(s)), during);
    c('realistic off: $$ has no $24 $25 $27', !/\$2[457]=/.test((r.sim.advance(2), r.take(), r.send('$$'))));
  }

  // ---- opts.realistic: homing ----
  {
    // homing from `from`: every distinct position on the way, the seconds taken, and what was printed
    const home = (from, ask = true) => {
      const r = rig({realistic: true}); r.send('$X');
      r.sim.mpos = from.slice(); r.sim.write('$H\n'); r.sim.advance(0);      // parse it: homing has begun
      const path = [], t0 = r.sim.t;
      let early = '', out = '';
      while (!/ok/.test(out) && r.sim.t - t0 < 100) {
        if (ask) r.sim.write('?');
        r.sim.advance(0.02);
        out += r.take(); path.push(r.sim.mpos.slice());
        if (!/ok/.test(out)) early = out;
      }
      return {r, path, out, early, seconds: r.sim.t - t0};
    };
    const from = [-200, -190, -30], h = home(from);
    // properties of the whole path, so that no check depends on a phase ending on the 0.02 s sampling grid
    const step = 1000 / 60 * 0.02 + 1e-9;           // the furthest an axis gets between two samples
    for (const [name, start, run] of [['on grid', from, h], ['off grid', [-200.1, -190.3, -30.1], home([-200.1, -190.3, -30.1])]]) {
      const firstXY = run.path.findIndex(p => p[0] !== start[0] || p[1] !== start[1]);
      const before = run.path.slice(0, Math.max(0, firstXY)), top = Math.max(...before.map(p => p[2]));
      c(`realistic homing (${name}): Z reaches the top before X or Y move`,
        firstXY > 0 && top <= 0 && top >= -step && run.path.slice(firstXY).every(p => p[2] === -1), [firstXY, top]);
      const low = [0, 1].map(k => Math.min(...run.path.map(p => p[k])));
      c(`realistic homing (${name}): X and Y move together, reach their min ends and go no further`,
        firstXY >= 0 && run.path[firstXY][0] < start[0] && run.path[firstXY][1] < start[1] &&
        low[0] >= -400 && low[0] <= -400 + step && low[1] >= -380 && low[1] <= -380 + step, [firstXY, ...low]);
      c(`realistic homing (${name}): ends at -399,-379,-1, Idle`, run.r.sim.mpos.join() === '-399,-379,-1' && run.r.sim.state === 'Idle', run.r.sim.mpos);
    }
    c('realistic homing: no ? is answered while homing', h.early === '', h.early);
    c('realistic homing: one late Home report, then ok', /^<Home\|MPos:-399\.000,-379\.000,-1\.000\|[^>]*>\r\nok\r\n$/.test(h.out), h.out);
    const quiet = home(from, false);
    c('realistic homing: with no ? sent, only the ok', quiet.out === 'ok\r\n', quiet.out);
    // Z: 30 + 1 + 1 mm at 1000 mm/min and 1 mm at 25; then 200 + 1 + 1 mm and 1 mm the same way
    const want = (32 + 202) * 60 / 1000 + 2 * 60 / 25;
    c('realistic homing: seek and pull-off at $25, locate at $24', Math.abs(h.seconds - want) < 0.05, `${h.seconds} want ${want}`);
    const near = home([-390, -370, -5]), far = home([0, 0, -50]);
    c('realistic homing: time grows with distance', near.seconds + 5 < h.seconds && h.seconds + 5 < far.seconds, [near.seconds, h.seconds, far.seconds]);

    const a = home(from).r; a.sim.mpos = from.slice(); a.sim.write('$H\n'); a.sim.advance(5); a.sim.write('?'); a.take();
    const at = a.sim.mpos.slice(), rr = a.rt(0x18);
    c('realistic reset mid-homing: ALARM:6, ok, banner, no late report', /^ALARM:6\r\nok\r\n\r\nGrbl 1\.1h [^\n]*\n$/.test(rr), rr);
    a.sim.advance(60);
    c('realistic reset mid-homing: head stays where it was, Alarm, homing over',
      a.take() === '' && a.sim.mpos.join() === at.join() && at[0] < from[0] && at[0] > -399 && /^<Alarm\|/.test(a.status()), at);
    c('realistic reset mid-homing: $H again homes from there', (a.send('$H', 30), a.sim.mpos.join() === '-399,-379,-1' && a.sim.state === 'Idle'));
    const hl = home(from).r; hl.sim.mpos = from.slice(); hl.sim.write('$H\n'); hl.sim.advance(1); hl.sim.hardLimit(); hl.take(); hl.sim.advance(60);
    c('realistic hardLimit() mid-homing ends the homing: no ok later', hl.take() === '' && hl.sim.homingUntil === null && hl.sim.state === 'Alarm');

    const sim = new SimGrbl({realistic: true}), g = await connect(sim, sim.clock);
    const [res] = await g.command('$H', 60), took = sim.clock.now();
    c('realistic homing through grbl.js with a 60 s wait: ok, homed, longer than its 10 s default', res === 'ok' && g.homed && took > 10, `${res} ${took}`);
  }

  // ---- opts.realistic: axis rates and the WCO schedule ----
  {
    const r = rig({realistic: true});
    const g = r.send('$$');
    c('realistic $$: $110-$112 2000/2000/1200, $24 25, $25 1000, $27 1',
      ['$24=25.000', '$25=1000.000', '$27=1.000', '$110=2000.000', '$111=2000.000', '$112=1200.000'].every(s => g.includes(s + '\r\n')), g);
    r.send('$H', 40); r.take();
    // mm travelled by axis k in 0.5 s; every move is longer than the fastest rate in question covers in that time
    const mm = (line, k) => { r.send(line, 0); const a = r.sim.mpos[k]; r.sim.advance(0.5); const d = Math.abs(r.sim.mpos[k] - a); r.rt(0x18); r.send('$X'); return d; };
    const rate = (name, line, k, mmMin) => { const d = mm(line, k); c(`realistic rates: ${name}`, Math.abs(d - mmMin / 120) < 0.2, `${d} want ${mmMin / 120}`); };
    rate('a Z rapid runs at 1200', 'G91G0Z-30', 2, 1200);
    rate('a diagonal rapid runs each of X and Y at 2000', 'G91G0X100Y100', 0, 2000);
    rate('a faster Z feed is capped at 1200', 'G91G1Z-20F3000', 2, 1200);
    rate('a faster X feed is capped at 2000', 'G91G1X100F5000', 0, 2000);
    rate('a slower feed keeps its own rate', 'G91G1X50F600', 0, 600);

    const w = rig({realistic: true});
    const has = n => Array.from({length: n}, () => (/\|WCO:/.test(w.status()) ? 1 : 0)).join('');
    const first = has(31);
    c('realistic WCO: in the first report, then every 10th', first === '1000000000100000000010000000001', first);
    w.send('$H', 40); w.take(); has(3);
    w.send('G10L20P1X0Y0Z0');
    const changed = w.status(), then = has(10);
    c('realistic WCO: in the first report after it changes, then every 10th', /WCO:-399\.000,-379\.000,-1\.000/.test(changed) && then === '0000000001', `${changed} ${then}`);
    w.rt(0x18);
    c('realistic WCO: in the first report after a reset', has(2) === '10');
    has(3); w.sim.injectBanner(); w.take();
    c('realistic WCO: in the first report after an injected banner', has(2) === '10');
  }

  // ---- opts.realistic: a feed hold slows down first ----
  {
    const cut = (line = 'G1X100F1200') => { const r = rig({realistic: true}); r.send('$H', 40); r.send('M3S9000'); r.send('G91'); r.send(line, 0.5); r.take(); return r; };
    const st = r => r.stateOf(r.status()), x = r => r.sim.mpos[0];
    const r = cut(), x0 = x(r);
    r.rt(0x21);
    const first = st(r); r.sim.advance(1); const x1 = x(r), slowing = st(r);      // 20 mm/s at 10 mm/s2: 2 s, 20 mm
    r.rt(0x7E); const dropped = st(r); r.rt(0x21);                                 // a second ! starts nothing anew
    r.sim.advance(1.05); const x2 = x(r), stood = st(r); r.sim.advance(1);
    c('realistic hold: Hold:1 for speed / $120 seconds, the path of an even slowing down, then Hold:0 and no motion',
      [first, slowing, stood].join() === 'Hold:1,Hold:1,Hold:0' && Math.abs(x1 - x0 - 15) < 0.1 && Math.abs(x2 - x0 - 20) < 0.1 && x(r) === x2, `${first} ${slowing} ${stood} ${x1 - x0} ${x2 - x0}`);
    c('realistic hold: ~ in Hold:1 is dropped, in Hold:0 it runs on', dropped === 'Hold:1' && (r.rt(0x7E), st(r)) === 'Run' && (r.sim.advance(0.5), Math.abs(x(r) - x2 - 10) < 0.1), `${dropped} ${x(r) - x2}`);
    const a = cut(); a.rt(0x21); a.sim.advance(0.5); const early = a.rt(0x18);
    const b = cut(); b.rt(0x21); b.sim.advance(2.1); const late = b.rt(0x18);
    c('realistic hold: a reset in Hold:1 raises ALARM:3, in Hold:0 not', /ALARM:3/.test(early) && a.sim.state === 'Alarm' && !/ALARM/.test(late) && b.sim.state === 'Idle', `${early} ${late}`);
    const g = cut('G1X60Y60F1697.056'); g.rt(0x21); g.sim.advance(1.95); const near = st(g); g.sim.advance(0.1);     // 20 mm/s on each axis
    c('realistic hold: on a diagonal each axis brakes at its own $12x', near === 'Hold:1' && st(g) === 'Hold:0', `${near} ${st(g)}`);
    const e = cut('G1X12F1200'); e.rt(0x21); e.sim.advance(0.5);
    c('realistic hold: a program that ends while slowing down stands in Hold:0; ~ gives Idle', st(e) === 'Hold:0' && (e.rt(0x7E), st(e)) === 'Idle', st(e));
    const d = cut('G4P5'); d.rt(0x21); const dw = st(d); d.rt(0x7E);
    c('realistic hold: in a dwell or in Idle it is Hold:0 at once', dw === 'Hold:0' && st(d) === 'Run' && (d.sim.advance(6), d.rt(0x21), st(d)) === 'Hold:0', dw);
    const p = rig(); p.home(); p.send('G91'); p.send('G1X100F1200'); p.rt(0x21);
    c('realistic off: a hold stands at once', p.stateOf(p.status()) === 'Hold:0');
  }

  // ---- opts.realistic: Ov beside WCO, the accessory letter ----
  {
    const r = rig({realistic: true});
    const one = r.status(), two = r.status();
    c('realistic Ov: due with WCO, it waits for the next report', /WCO:/.test(one) && !/Ov:/.test(one) && !/WCO:/.test(two) && /Ov:100/.test(two), `${one} ${two}`);
    const many = Array.from({length: 100}, () => r.status());
    const nOv = many.filter(s => /Ov:/.test(s)).length;
    c('realistic Ov: never in a report with WCO, and still sent', nOv >= 4 && !many.some(s => /WCO:/.test(s) && /Ov:/.test(s)), nOv);
    r.send('$H', 40); r.take(); r.send('G10L20P1X0Y0Z0'); r.rt(0x91);
    const w1 = r.status(), w2 = r.status();
    c('realistic Ov: an override change beside a WCO change shows one report later', /WCO:/.test(w1) && !/Ov:/.test(w1) && /Ov:110,/.test(w2), `${w1} ${w2}`);
    r.send('M3S9000');
    const on = r.status();
    c('realistic: the spindle after M3 is A:C', /\|Ov:110,100,100\|A:C>$/.test(on), on);
  }

  // ---- failHoming() ----
  for (const realistic of [false, true]) {
    const mode = realistic ? 'realistic' : 'plain';
    const ok = realistic ? 'ok\\r\\n' : '';          // realistic: the aborted $H is answered, before the banner
    const failed = (code, out) => new RegExp(`^ALARM:${code}\\r\\n${ok}\\r\\nGrbl 1\\.1h [^\\n]*\\n\\[MSG:'\\$H'\\|'\\$X' to unlock\\]\\r\\n$`).test(out);
    const r = rig({realistic}); r.send('$X');
    r.sim.failHoming();
    const x0 = r.sim.mpos[0];
    const out = r.send('$H', 60);
    c(`${mode} failHoming(): the next $H ends ALARM:9, ${realistic ? 'ok, banner' : 'banner, no ok'}`, failed(9, out), out);
    c(`${mode} failHoming(): Alarm, G-code locked, $X heard`,
      r.stateOf(r.status()) === 'Alarm' && r.send('G0X1') === 'error:9\r\n' && /ok/.test(r.send('$X')));
    if (realistic) c('realistic failHoming(): the head stopped partway', r.sim.mpos[0] === (x0 - 400) / 2 && r.sim.mpos[2] === -1, r.sim.mpos);
    r.send('$H', 60);
    c(`${mode} failHoming() is used up: the $H after it homes`, r.stateOf(r.status()) === 'Idle' && r.sim.mpos.join() === '-399,-379,-1');
    r.sim.mpos = [-200, -190, -30]; r.sim.write('$H\n'); r.sim.advance(0.5); r.sim.write('?'); r.take();
    r.sim.failHoming(8);
    const now = r.take();
    r.sim.advance(60);
    c(`${mode} failHoming(8) while homing: ALARM:8 at once, nothing later`, failed(8, now) && r.take() === '' && r.sim.state === 'Alarm', now);
    const sim = new SimGrbl({realistic}), g = await connect(sim, sim.clock);
    sim.failHoming();
    const [res] = await g.command('$H', 60);
    c(`${mode} failHoming() through grbl.js: resolves ALARM:9, not homed, nothing left pending`,
      res === 'ALARM:9' && g.alarm === 9 && !g.homed && g.pending.length === 0,
      `${res} alarm ${g.alarm} homed ${g.homed} pending ${g.pending.length}`);
    const a = rig({realistic}); a.send('$X'); a.sim.failHoming(); a.sim.write('$H\n'); a.sim.advance(0.1); a.rt(0x18); a.send('$H', 60);
    c(`${mode} failHoming(): a reset of the failing $H uses it up too`, a.stateOf(a.status()) === 'Idle');
  }

  // ---- virtual clock ----
  {
    const r = rig();
    const t0 = r.sim.clock.now(); await r.sim.clock.sleep(2.5);
    c('clock.sleep advances virtual time by exactly the request', Math.abs(r.sim.clock.now() - t0 - 2.5) < 1e-9);
    const q = new SimGrbl(); q.write('?'); const first = new TextDecoder().decode(q.readNowait());
    c('without onData, output waits for readNowait()', /Grbl 1\.1h/.test(first) && /<Alarm/.test(first));
    c('write accepts a string, a Uint8Array and a number array', (() => { const z = new SimGrbl(); z.readNowait(); z.write('?'); z.write(Uint8Array.of(0x3F)); z.write([0x3F]); return (new TextDecoder().decode(z.readNowait()).match(/</g) || []).length === 3; })());
  }

  // ---- M3 / M5 wait for the motion before them ----
  {
    const r = rig(); r.home();
    r.send('G10L20P1X0Y0Z0'); r.send('M3S9000'); r.send('G1F600'); r.send('G1X100');   // 10 s of motion
    const m5 = r.send('M5', 0.5), during = r.status();
    c('M5 behind a move: no ok, spindle still on while it runs', !/ok/.test(m5) && r.sim.spindle === 9000 && num(during, 'FS') === '600,9000',
      `${JSON.stringify(m5)} ${during}`);
    r.sim.advance(11);
    const after = r.take();
    c('M5 behind a move: ok and spindle off once the move has finished', /ok/.test(after) && r.sim.spindle === 0 && r.sim.mpos[0] === -299,
      `${JSON.stringify(after)} spindle=${r.sim.spindle} x=${r.sim.mpos[0]}`);
    r.send('G1X0');
    const m3 = r.send('M3S9000', 0.5);
    c('M3 behind a move: spindle stays off until it has finished', !/ok/.test(m3) && r.sim.spindle === 0, JSON.stringify(m3));
    r.sim.advance(11);
    c('M3 behind a move: on once it has finished', /ok/.test(r.take()) && r.sim.spindle === 9000);
    r.send('G1X50');
    c('M3 with the spindle already on does not wait', /ok/.test(r.send('M3S9000', 0.05)) && r.sim.queue.length + (r.sim.cur ? 1 : 0) > 0);
  }
}
