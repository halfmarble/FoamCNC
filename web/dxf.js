// DXF reading and sheet-name parsing. Pure ES module (node, deno, page): no file access, text in, data out.
// readPolys reads the outline polygons of a DXF; SHEET_RE and sheets parse the sheet file names.

// The line separators of str.splitlines() (not only \n), so a file splits the way the fixture scripts split it.
const LINE_SEP = /\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/;

function num(v) {
  const s = v.trim();
  const x = Number(s);
  if (s === '' || Number.isNaN(x)) throw new Error(`DXF: not a number: "${v}"`);
  return x;
}

/** Closed POLYLINEs of an R12 DXF (POLYLINE, VERTEX..., SEQEND) as arrays of [x, y]. */
export function readPolys(text) {
  const t = text.split(LINE_SEP);
  if (t.length && t[t.length - 1] === '') t.pop();               // splitlines() gives no empty last element
  const polys = [];
  let cur = null, inv = false, x = null;
  for (let i = 0; i < t.length - 1; i += 2) {
    const c = t[i].trim(), v = t[i + 1].trim();
    if (c === '0') {
      if (v === 'POLYLINE') { cur = []; inv = false; }
      else if (v === 'VERTEX') inv = true;
      else if (v === 'SEQEND' && cur !== null) { polys.push(cur); cur = null; inv = false; }
    } else if (inv && c === '10') x = num(v);
    else if (inv && c === '20') {
      if (cur === null) throw new Error('DXF: VERTEX outside a POLYLINE');
      cur.push([x, num(v)]);
    }
  }
  return polys;
}

export const SHEET_RE = /layer-(\d+)-([A-Z])-([\d.]+)mm\.dxf$/;

/** {letter: {layer, thickness, name}} for every file name `layer-*.dxf` that matches SHEET_RE, in name order
 *  (a later name with the same letter replaces the earlier one, as in a dict). */
export function sheetsFromNames(names) {
  const out = {};
  for (const name of [...names].sort()) {
    if (!(name.startsWith('layer-') && name.endsWith('.dxf'))) continue;
    const m = SHEET_RE.exec(name);
    if (m) out[m[2]] = {layer: parseInt(m[1], 10), thickness: parseFloat(m[3]), name};
  }
  return out;
}
