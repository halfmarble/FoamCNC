// fixture.json is fresh (builder hash, no Python needed), sheets.json lists the DXFs, and the builder's --check agrees.
import {readFileSync, readdirSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {join} from 'node:path';
import {WEB_DIR as web, DXF_DIR as dxfDir, FIXTURE_DIR as cnc} from './paths.helper.mjs';

export default async function (t) {
  const fx = JSON.parse(readFileSync(join(web, 'fixture.json'), 'utf8'));
  const sha = createHash('sha256').update(readFileSync(join(cnc, 'build_cnc_foam_fixture.py'))).digest('hex');
  t.check('fixture.json builder_sha256 matches the builder bytes', fx.builder_sha256 === sha,
    {detail: `${fx.builder_sha256} vs ${sha}`});
  t.check('fixture.json has the 40 constants plus the hash (ZF_HOLE, ZF_FLOOR, ZF_TOP, ZF_LUG, the five SHOE_, the ten TIP_ and BALL_PROUD among them)',
    Object.keys(fx).length === 41 &&
    ['ZF_HOLE', 'ZF_FLOOR', 'ZF_TOP', 'ZF_LUG', 'SHOE_PAD', 'SHOE_CLR', 'SHOE_WALL', 'SHOE_CAP', 'SHOE_TOP',
      'TIP_LEN', 'TIP_TOE', 'TIP_BAR_Z', 'TIP_GRIP_AT', 'TIP_FENCE_BOLT', 'TIP_LEAN', 'TIP_GRIP_BOLTS', 'TIP_GRIP_SEAT', 'TIP_GRIP_TOP', 'TIP_PAST', 'BALL_PROUD'].every(k => k in fx) &&
    Math.abs(fx.SHOE_PAD - 6.35) < 1e-9 && fx.CLAMPS.length === 10 &&
    fx.CAMS.length === 3);

  const sheets = JSON.parse(readFileSync(join(web, 'sheets.json'), 'utf8'));
  let names = null;
  try { names = readdirSync(dxfDir).filter(f => /^layer-.*\.dxf$/.test(f)).sort(); } catch { /* not readable here */ }
  t.check('sheets.json lists 11 sheets A-K', sheets.length === 11 &&
    sheets.map(s => s.letter).join('') === 'ABCDEFGHIJK');
  t.check('sheets.json letter and thickness agree with the file names', sheets.every(s => {
    const m = /^layer-(\d+)-([A-Z])-([\d.]+)mm\.dxf$/.exec(s.file);
    return m && +m[1] === s.layer && m[2] === s.letter && +m[3] === s.thickness;
  }));
  if (names) t.check('sheets.json file names are the DXFs on disk', JSON.stringify(sheets.map(s => s.file).sort()) ===
    JSON.stringify(names));
  else t.skip('sheets.json file names are the DXFs on disk', 'DXF folder not readable here');

  if (!t.python) { t.skip('fixture_constants.py --check web/fixture.json', 'needs python3 (not run under deno)'); return; }
  let rc = 0, out = '';
  try {
    out = execFileSync(t.python, [join(cnc, 'fixture_constants.py'), '--check', join(web, 'fixture.json')],
      {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']});
  } catch (e) { rc = e.status ?? 1; out = String(e.stderr || e); }
  t.check('fixture_constants.py --check web/fixture.json exits 0', rc === 0, {detail: out.trim()});
}
