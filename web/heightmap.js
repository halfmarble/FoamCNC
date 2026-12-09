// Stock height map: a 2.5D model of the blank, cut by the walked G-code. Pure ES module (node, deno, page).
// A grid over the blank (default 354.0 x 201.6 mm) at `cell` mm (default 0.5),
// Float32, every cell starting at the sheet thickness T. Each move below the top stamps a capsule of radius bitD/2
// (a flat endmill): h = min(h, z) per cell whose centre lies within that radius of the segment, z interpolated along
// the segment (it varies along a segment only on plunges). Frame: X0 Y0 = the datum corner, Z0 = the spoilboard top.
import {walk} from './walk.js';

const MAX_PIECE = 2.0;                                           // a longer segment is stamped in pieces of this length

export class HeightMap {
  /** opts: {T (required), sx = 354, sy = 201.6, cell = 0.5, bitD = 3.175}. */
  constructor(opts) {
    if (!(opts && opts.T > 0)) throw new Error('HeightMap: opts.T (sheet thickness) is required');
    this.T = opts.T;
    this.sx = opts.sx ?? 354.0;
    this.sy = opts.sy ?? 201.6;
    this.cell = opts.cell ?? 0.5;
    this.r = (opts.bitD ?? 3.175) / 2;
    this.nx = Math.ceil(this.sx / this.cell);
    this.ny = Math.ceil(this.sy / this.cell);
    this.h = new Float32Array(this.nx * this.ny).fill(this.T);   // row-major, row = y
    this.dirty = null;                                           // {i0, i1, j0, j1} cell rectangle touched since clearDirty()
  }

  /** Height of the cell holding (x, y), or null outside the blank. */
  at(x, y) {
    const i = Math.floor(x / this.cell), j = Math.floor(y / this.cell);
    return i < 0 || j < 0 || i >= this.nx || j >= this.ny ? null : this.h[j * this.nx + i];
  }

  clearDirty() { this.dirty = null; }

  /** Stamps the capsule of one segment a=[x,y,z] -> b=[x,y,z]. */
  stamp(a, b) {
    if (a[2] >= this.T && b[2] >= this.T) return;                // wholly above the top: nothing to cut
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const len = Math.hypot(dx, dy);
    const n = Math.max(1, Math.ceil(len / MAX_PIECE));
    for (let k = 0; k < n; k++) {
      const t0 = k / n, t1 = (k + 1) / n;
      this._piece(a[0] + dx * t0, a[1] + dy * t0, a[2] + (b[2] - a[2]) * t0,
        a[0] + dx * t1, a[1] + dy * t1, a[2] + (b[2] - a[2]) * t1);
    }
  }

  _piece(x0, y0, z0, x1, y1, z1) {
    const {cell, nx, ny, r, h} = this;
    const i0 = Math.max(0, Math.floor((Math.min(x0, x1) - r) / cell)), i1 = Math.min(nx - 1, Math.floor((Math.max(x0, x1) + r) / cell));
    const j0 = Math.max(0, Math.floor((Math.min(y0, y1) - r) / cell)), j1 = Math.min(ny - 1, Math.floor((Math.max(y0, y1) + r) / cell));
    if (i0 > i1 || j0 > j1) return;
    const dx = x1 - x0, dy = y1 - y0, dz = z1 - z0, l2 = dx * dx + dy * dy, r2 = r * r;
    for (let j = j0; j <= j1; j++) {
      const py = (j + 0.5) * cell - y0, row = j * nx;
      for (let i = i0; i <= i1; i++) {
        const px = (i + 0.5) * cell - x0;
        let u = l2 > 0 ? (px * dx + py * dy) / l2 : 0;
        u = u < 0 ? 0 : u > 1 ? 1 : u;
        const ex = px - u * dx, ey = py - u * dy;
        if (ex * ex + ey * ey > r2) continue;
        const z = l2 > 0 ? z0 + dz * u : (z0 < z1 ? z0 : z1);   // a plunge has no length: it cuts to its low end
        if (z < h[row + i]) h[row + i] = z;
      }
    }
    const d = this.dirty;
    if (!d) this.dirty = {i0, i1, j0, j1};
    else { if (i0 < d.i0) d.i0 = i0; if (i1 > d.i1) d.i1 = i1; if (j0 < d.j0) d.j0 = j0; if (j1 > d.j1) d.j1 = j1; }
  }

  /** Cuts a program (array of lines) from line `from` up to and including line `to` (default: all). Returns the
   *  position after the last line walked. Only G0/G1 moves cut; a move is the line's change of position. */
  cutProgram(lines, from = 0, to = lines.length - 1) {
    // the Z before the program's first Z word is unknown: a move from an unknown Z cuts nothing (walk's default start
    // of Z0 would stamp the program's first lift as a through cut at the datum corner)
    let prev = null, last = null;
    for (const {i, pos} of walk(lines, [0, 0, Infinity])) {
      if (i > to) break;
      const p = [pos[0], pos[1], pos[2]];
      if (prev && Number.isFinite(prev[2]) && i >= from && (p[0] !== prev[0] || p[1] !== prev[1] || p[2] !== prev[2])) {
        this.stamp(prev, p);
      }
      prev = p; last = p;
    }
    return last;
  }
}

/** A height map of a whole program. */
export function previewProgram(lines, opts) {
  const hm = new HeightMap(opts);
  hm.cutProgram(lines);
  return hm;
}
