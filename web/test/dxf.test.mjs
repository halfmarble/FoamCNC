// dxf.js: R12 polylines and sheet names, and the 11 sheet DXFs.
import {readFileSync, readdirSync} from 'node:fs';
import {join} from 'node:path';
import {readPolys, sheetsFromNames, SHEET_RE} from '../dxf.js';
import {DXF_DIR} from './paths.helper.mjs';

const tiny = ['0', 'SECTION', '2', 'ENTITIES',
  '0', 'POLYLINE', '8', '0', '66', '1', '70', '1',
  '0', 'VERTEX', '8', '0', '10', '1.5', '20', '2', '30', '0',
  '0', 'VERTEX', '8', '0', '10', '3', '20', '-4.25', '30', '0',
  '0', 'VERTEX', '8', '0', '10', '5', '20', '6', '30', '0',
  '0', 'SEQEND', '8', '0',
  '0', 'POLYLINE', '0', 'VERTEX', '10', '7', '20', '8', '0', 'SEQEND',
  '0', 'POLYLINE', '0', 'VERTEX', '10', '9', '20', '9',                  // never closed: dropped
  '0', 'ENDSEC', '0', 'EOF'];

export default async function (t) {
  const A = readPolys(tiny.join('\n') + '\n');
  t.check('readPolys: two closed polylines, the unclosed one dropped', A.length === 2);
  t.check('readPolys: vertices in order', JSON.stringify(A[0]) === '[[1.5,2],[3,-4.25],[5,6]]' &&
    JSON.stringify(A[1]) === '[[7,8]]');
  t.check('readPolys: CRLF, no final newline and padded values read the same',
    JSON.stringify(readPolys(tiny.map(s => ' ' + s + ' ').join('\r\n'))) === JSON.stringify(A));
  t.check('readPolys: a file with no polyline gives []', readPolys('0\nEOF\n').length === 0 && readPolys('').length === 0);
  let threw = false;
  try { readPolys('0\nPOLYLINE\n0\nVERTEX\n10\n1\n20\nabc\n'); } catch { threw = true; }
  t.check('readPolys: a vertex value that is not a number throws', threw);

  const names = ['layer-3-C-12.70mm.dxf', 'layer-10-J-6.35mm.dxf', 'layer-1-A-12.70mm.dxf', 'notes.txt',
    'layer-x-Z-1mm.dxf', 'layer-2-B-12.70mm.dxf.bak'];
  const S = sheetsFromNames(names);
  t.check('sheetsFromNames: only the three sheet names match', Object.keys(S).sort().join('') === 'ACJ');
  t.check('sheetsFromNames: layer, thickness, name', S.C.layer === 3 && S.C.thickness === 12.7 && S.J.layer === 10 &&
    S.J.thickness === 6.35 && S.A.name === 'layer-1-A-12.70mm.dxf');
  t.check('SHEET_RE is anchored at the end', !SHEET_RE.test('layer-2-B-12.70mm.dxf.bak'));

  const files = readdirSync(DXF_DIR).filter(f => f.startsWith('layer-') && f.endsWith('.dxf')).sort();
  const sheets = sheetsFromNames(files);
  t.check('the 11 sheet DXFs A..K are found by name', Object.keys(sheets).sort().join('') === 'ABCDEFGHIJK',
    {detail: Object.keys(sheets).join('')});
  const js = {};
  for (const f of files) {
    const polys = readPolys(readFileSync(join(DXF_DIR, f), 'utf8'));
    let n = 0, sx = 0, sy = 0;
    for (const p of polys) for (const [x, y] of p) { n++; sx += x; sy += y; }
    js[f] = {polys: polys.length, verts: n, sx, sy, per: polys.map(p => p.length)};
  }
  t.check('every sheet DXF has at least one polyline', Object.values(js).every(v => v.polys > 0));
}
