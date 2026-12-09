// The three.js scene (page only): fixture, blank, spindle, toolpath, stop points, travel box.
// Everything it draws is computed in viewmodel.js. The page needs the import map of vendor/README.md.
//
// With the 3D simulation it also draws the machine (setMachine), the
// rig's real meshes (setRig, in place of setFixture's boxes) and whatever twin.js says (apply). The scene's frame is
// then the rig's: X0 Y0 the datum corner AS DRAWN, Z0 the spoilboard. apply() moves the machine by -rigAt, and the
// toolpath, stop points and travel box (work coordinates) by the work zero's distance from that corner.
import * as THREE from 'three';
import {OrbitControls} from 'three/addons/controls/OrbitControls.js';
import {STLLoader} from 'three/addons/loaders/STLLoader.js';
import {buildMachine, cameraViews} from './machine.js';
import {Machine3D} from './machine3d.js';
import {rigParts} from './rig.js';
import {fillStock, fixtureSolids, stockArrays, turnBy, warnedParts} from './viewmodel.js';

const SOLID = {
  fence: {color: 0x6b7a8f}, clamp: {color: 0xd9822b}, bolt: {color: 0x444444}, camColumn: {color: 0x7a5fb0},
  camSweep: {color: 0x7a5fb0, opacity: 0.3}, zero: {color: 0x20c060},
};
const PARKED = 0x2fa8e0;
const PASS = [0xffffff, 0x8ee0ff, 0x7dff9a, 0xfff27d, 0xffb067, 0xff7d9a, 0xd29bff];
const BODY_H = 60;               // spindle body drawn height, cosmetic
const OUTLINE = 0x1e9bff, WARN = 0xff1010;
const SWING_S = 0.5;             // a clamp's swing on screen
const NO_SHEET_T = 12.7;         // the rig drawn before a sheet is chosen takes the 1/2 in clamps

function dispose(group) {
  group.traverse(o => { o.geometry?.dispose(); o.material?.dispose(); });
  group.clear();
}

const material = (color, opacity = 1) => new THREE.MeshLambertMaterial(
  {color, opacity, transparent: opacity < 1, depthWrite: opacity >= 1});

/** An upright cylinder from z0 to z1 (three's cylinders lie along Y). */
function cylinder(x, y, r, z0, z1, mat) {
  const g = new THREE.CylinderGeometry(r, r, z1 - z0, 40);
  g.rotateX(Math.PI / 2);
  const m = new THREE.Mesh(g, mat);
  m.position.set(x, y, (z0 + z1) / 2);
  return m;
}

function solidMesh(s) {
  const look = SOLID[s.kind];
  const mat = material(s.parked ? PARKED : look.color, look.opacity ?? 1);
  if (s.circle) return cylinder(s.circle[0], s.circle[1], s.circle[2], s.z0, s.z1, mat);
  const shape = new THREE.Shape(s.ring.map(([x, y]) => new THREE.Vector2(x, y)));
  const m = new THREE.Mesh(new THREE.ExtrudeGeometry(shape, {depth: s.z1 - s.z0, bevelEnabled: false}), mat);
  m.position.z = s.z0;
  return m;
}

/** A name label that always faces the camera. */
function nameTag(text) {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 64;
  const c = canvas.getContext('2d');
  c.fillStyle = '#1e9bff';
  c.fillRect(0, 0, 256, 64);
  c.fillStyle = '#fff';
  c.font = '36px system-ui, sans-serif';
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  c.fillText(text, 128, 34, 248);
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  const s = new THREE.Sprite(new THREE.SpriteMaterial({map, depthTest: false}));
  s.scale.set(32, 8, 1);
  return s;
}

function lineSegments(points, colors, opacity) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(points, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  return new THREE.LineSegments(g, new THREE.LineBasicMaterial({vertexColors: true, transparent: true, opacity}));
}

export class View3D {
  /** el: the element the canvas fills. */
  constructor(el) {
    this.el = el;
    this.renderer = new THREE.WebGLRenderer({antialias: true});
    this.renderer.setPixelRatio(Math.min(2, globalThis.devicePixelRatio || 1));
    el.appendChild(this.renderer.domElement);
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x1b1d21);
    this.camera = new THREE.PerspectiveCamera(40, 1, 1, 5000);
    this.camera.up.set(0, 0, 1);                                 // before OrbitControls: Z is up
    this.camera.position.set(178, -260, 330);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.target.set(178, 100, 0);
    this.controls.update();
    this.scene.add(new THREE.AmbientLight(0xffffff, 1.4));
    const sun = new THREE.DirectionalLight(0xffffff, 1.8);
    sun.position.set(-200, -300, 500);
    this.scene.add(sun);
    this.fixture = new THREE.Group();
    this.stock = new THREE.Group();
    this.path = new THREE.Group();
    this.stops = new THREE.Group();
    this.travel = new THREE.Group();
    this.spindle = new THREE.Group();
    this.scene.add(this.fixture, this.stock, this.path, this.stops, this.travel, this.spindle);
    this.map = null;
    this.planned = null;
    this.machine = null;                                         // Machine3D once setMachine() ran
    this.rig = new THREE.Group();
    this.spinner = new THREE.Group();                            // the mark that turns while the spindle does
    this.datum = new THREE.AxesHelper(25);
    this.datum.material.depthTest = false;
    this.datum.visible = this.spinner.visible = false;
    this.scene.add(this.rig, this.spinner, this.datum);
    this.rigMeshes = new Map();                                  // part name -> mesh
    this.geometries = new Map();                                 // STL file -> Promise of its geometry
    this.rigKey = '';
    this.rigSeq = 0;
    this.rigAt = [0, 0];
    this.warned = new Set();
    this.view = null;                                            // the camera preset in use
    this.followAt = null;
    this.clearance = false;
    this.spinning = false;
    this.lastRender = 0;
    this.resize();
  }

  resize() {
    const w = this.el.clientWidth || 800, h = this.el.clientHeight || 600;
    this.renderer.setSize(w, h);
    this.camera.aspect = w / h;
    const v = this.view && cameraViews(this.travelMm)[this.view];
    if (v) {   // a window narrower than the preset's shape widens the vertical angle, so the sides stay in
      this.camera.fov = 360 / Math.PI * Math.atan(Math.tan(v.fov * Math.PI / 360) * Math.max(1, v.aspect / this.camera.aspect));
    }
    this.camera.updateProjectionMatrix();
  }

  /**
   * The machine around the rig: opts as machine.buildMachine() ({travel, settings}), or null to take it away. With it
   * the plain spindle of setSpindle() is only the clearance volume (showClearance).
   */
  setMachine(opts) {
    this.machine?.dispose();
    this.machine = null;
    this.travelMm = opts?.travel;
    if (opts) {
      this.machine = new Machine3D(buildMachine(opts));
      this.scene.add(this.machine.root);
      this.machine.root.position.set(-this.rigAt[0], -this.rigAt[1], 0);
      this.machine.setPose([this.rigAt[0] + this.spindle.position.x, this.rigAt[1] + this.spindle.position.y,
        this.spindle.position.z]);
    }
    this.scene.background.set(this.machine ? 0xc4c8cc : 0x1b1d21);
    this.spindle.visible = !this.machine || this.clearance;
    if (this.board) this.board.visible = !this.machine;         // the machine has its own spoilboard
  }

  showMachine(on) {
    if (!this.machine) return;
    this.machine.root.visible = on;
    this.spindle.visible = !on || this.clearance;               // the plain bit stands in for the hidden one
    if (this.board) this.board.visible = !on;                    // with the machine hidden the blank keeps a board
  }

  showClearance(on) {
    this.clearance = on;
    this.spindle.visible = !this.machine?.root.visible || on;
  }

  /** 'photo' or 'top' (machine.js's presets), or 'follow': the camera keeps its offset and goes with the bit. */
  setCamera(name) {
    if (name === 'follow') {
      const p = this.spindle.position;
      this.view = null;
      this.followAt = p.clone();
      this.camera.fov = 40;
      this.camera.position.set(p.x - 90, p.y - 190, p.z + 150);
      this.controls.target.copy(p);
    } else {
      const v = cameraViews(this.travelMm)[name];
      this.view = name;
      this.followAt = null;
      const shift = a => [a[0] - this.rigAt[0], a[1] - this.rigAt[1], a[2]];
      this.camera.position.set(...shift(v.position));
      this.controls.target.set(...shift(v.target));
    }
    this.controls.update();
    this.resize();
  }

  _geometry(file) {
    if (!this.geometries.has(file)) {
      const url = new URL(file, import.meta.url).href;
      const p = new STLLoader().loadAsync(url);
      p.catch(() => this.geometries.delete(file));              // a failed load is tried again next time
      this.geometries.set(file, p);
    }
    return this.geometries.get(file);
  }

  /**
   * The rig's meshes for a sheet T thick (rig.js; fixture is the parsed fixture.json), in place of setFixture()'s
   * boxes. A clamp that changes between square and parked swings there. Resolves once drawn; a later call wins.
   */
  async setRig(fixture, T, {absent = [], parked = {}} = {}) {
    const seq = ++this.rigSeq;
    const parts = rigParts(fixture, T, {absent, parked});
    const files = [...new Set(parts.filter(p => p.file).map(p => p.file))];
    const loaded = new Map(await Promise.all(files.map(async f => [f, await this._geometry(f)])));
    if (seq !== this.rigSeq) return;
    const before = new Map([...this.rigMeshes].map(([n, m]) => [n, m.rotation.z]));
    this._clearRig();
    for (const p of parts) {
      const mat = new THREE.MeshLambertMaterial({color: p.colour});
      let m;
      if (p.file) {
        m = new THREE.Mesh(loaded.get(p.file), mat);
        m.userData.shared = true;                                // the geometry is cached: not disposed with the mesh
        m.position.set(...p.at);
      } else m = cylinder(p.at[0], p.at[1], p.cylinder.d / 2, p.at[2], p.at[2] + p.cylinder.h, mat);
      m.rotation.z = p.rz;
      m.userData.colour = p.colour;
      if (p.kind === 'clamp') {
        const from = before.get(p.name);
        if (from !== undefined && Math.abs(turnBy(from, p.rz)) > 1e-6) {
          m.rotation.z = from;
          m.userData.swing = {from, by: turnBy(from, p.rz), u: 0};
        }
        if (p.parked) {
          const edges = new THREE.LineSegments(new THREE.EdgesGeometry(m.geometry, 30),
            new THREE.LineBasicMaterial({color: OUTLINE}));
          m.add(edges);
          const tag = nameTag(p.name);
          // outward from the blank (rzSquare points into the pocket), so it does not cover the clamp it names
          tag.position.set(p.at[0] - 28 * Math.cos(p.rzSquare), p.at[1] - 28 * Math.sin(p.rzSquare), p.at[2] + 12);
          this.rig.add(tag);
        }
      }
      this.rigMeshes.set(p.name, m);
      this.rig.add(m);
    }
    this.fixture.visible = false;
    this._highlight();
  }

  _clearRig() {
    this.rig.traverse(o => {
      if (!o.userData.shared) o.geometry?.dispose();
      o.material?.map?.dispose();
      o.material?.dispose();
    });
    this.rig.clear();
    this.rigMeshes.clear();
  }

  _highlight() {
    for (const [name, m] of this.rigMeshes) {
      const on = this.warned.has(name);
      m.material.color.set(on ? WARN : m.userData.colour);
      m.material.emissive.set(on ? 0x600000 : 0x000000);
    }
  }

  /** The finished program's heights, drawn as a ghost on the blank, or null. */
  setGhost(planned) {
    this.planned = planned;
    if (this.map) this._upload(null);
  }

  /**
   * Draws a twin.js state. fixture is the parsed fixture.json. Call it with every state frame() returns (the state's
   * stockDirty is given only once); render() puts it on screen. Returns setRig()'s promise when the rig was redrawn.
   */
  apply(s, fixture) {
    this.rigAt = [...s.rigAt];
    if (s.stock !== this.map) {
      if (s.stock) this.setStock(s.stock, this.planned?.length === s.stock.h.length ? this.planned : null);
      else { dispose(this.stock); this.map = this.board = null; }
    } else if (s.stockDirty) this._upload(s.stockDirty);

    const T = s.stock?.T ?? NO_SHEET_T;
    const key = JSON.stringify([T, s.absent, s.parked]);
    let rigDone = null;
    if (key !== this.rigKey) {
      this.rigKey = key;
      rigDone = this.setRig(fixture, T, {absent: s.absent, parked: s.parked});
      rigDone.catch(e => { this.rigKey = ''; console.error('rig not drawn', e); });
    }

    const x = s.tip[0] - s.rigAt[0], y = s.tip[1] - s.rigAt[1], z = s.tip[2];
    this.spindle.position.set(x, y, z);
    if (this.machine) {
      this.machine.root.position.set(-s.rigAt[0], -s.rigAt[1], 0);
      this.machine.setPose(s.tip);
      this.machine.setGhost(s.confidence === 'unknown' || s.confidence === 'estimated');
    }
    const work = s.datum ? [s.datum[0] - s.rigAt[0], s.datum[1] - s.rigAt[1]] : [0, 0];
    for (const g of [this.path, this.stops, this.travel]) g.position.set(work[0], work[1], 0);
    this.datum.visible = s.datum !== null && (s.rigFromZero || s.zKnown);
    this.datum.position.set(work[0], work[1], 0.3);

    this.spinning = s.spindle.on;
    this.spinner.visible = true;
    this.spinner.position.set(x, y, z);

    this.warned = warnedParts(s.warnings, [...this.rigMeshes.keys()]);
    this._highlight();
    this.stockMesh?.material.emissive.set(s.warnings.some(w => w.part === 'stock') ? 0x701010 : 0x000000);

    if (this.followAt) {
      const d = this.spindle.position.clone().sub(this.followAt);
      this.camera.position.add(d);
      this.controls.target.add(d);
      this.followAt.copy(this.spindle.position);
      this.controls.update();
    }
    return rigDone;
  }

  /** The stock of a HeightMap; `planned` is the finished map's h (the ghost of what will be cut) or null. */
  setStock(map, planned = null) {
    dispose(this.stock);
    this.map = map;
    this.planned = planned;
    this.arrays = stockArrays(map);
    fillStock(map, this.arrays, planned);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(this.arrays.positions, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('color', new THREE.BufferAttribute(this.arrays.colors, 3).setUsage(THREE.DynamicDrawUsage));
    g.setIndex(new THREE.BufferAttribute(this.arrays.index, 1));
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(map.sx / 2, map.sy / 2, map.T / 2),
      Math.hypot(map.sx / 2, map.sy / 2, map.T));
    // flat shading takes each face's normal in the shader, so no normals are computed or uploaded as the stock changes
    this.stockMesh = new THREE.Mesh(g, new THREE.MeshLambertMaterial({vertexColors: true, flatShading: true,
      side: THREE.DoubleSide}));
    this.stock.add(this.stockMesh);
    // the blank's four sides and the spoilboard under it (just below the deepest cut)
    const {sx, sy, T} = map;
    const side = (w, x, y, turn) => {
      const p = new THREE.PlaneGeometry(w, T);
      p.rotateX(Math.PI / 2);
      p.rotateZ(turn);
      const m = new THREE.Mesh(p, new THREE.MeshLambertMaterial({color: 0x3c3f45, side: THREE.DoubleSide}));
      m.position.set(x, y, T / 2);
      this.stock.add(m);
    };
    side(sx, sx / 2, 0, 0); side(sx, sx / 2, sy, 0); side(sy, 0, sy / 2, Math.PI / 2); side(sy, sx, sy / 2, Math.PI / 2);
    const board = this.board = new THREE.Mesh(new THREE.PlaneGeometry(420, 260), material(0xc29e6e));
    board.visible = !this.machine?.root.visible;
    board.position.set(sx / 2, sy / 2, -1);
    this.stock.add(board);
    map.clearDirty();
  }

  /** Uploads the rows the cursor has cut since the last call. */
  updateStock() {
    const rect = this.map?.dirty;
    if (!rect) return;
    this._upload(rect);
    this.map.clearDirty();
  }

  _upload(rect) {
    const {offset, count} = fillStock(this.map, this.arrays, this.planned, rect);
    for (const name of ['position', 'color']) {
      const a = this.stockMesh.geometry.getAttribute(name);
      if (rect) a.addUpdateRange(offset, count);                 // three clears the ranges after the upload
      else a.clearUpdateRanges();
      a.needsUpdate = true;
    }
  }

  setFixture(F, T, absent = [], parked = {}) {
    dispose(this.fixture);
    for (const s of fixtureSolids(F, T, absent, parked)) this.fixture.add(solidMesh(s));
  }

  /** Bit (bit_d x stick-out), collet nut and spindle body, the last two see-through. st: the plan's settings. */
  setSpindle(st) {
    dispose(this.spindle);
    dispose(this.spinner);
    for (const turn of [0, Math.PI]) {                           // two blades round the collet nut
      const blade = new THREE.Mesh(new THREE.BoxGeometry(7, 2.5, 3), material(0xffd400));
      blade.position.set(Math.cos(turn) * (st.nut_d / 2 + 3.5), Math.sin(turn) * (st.nut_d / 2 + 3.5), st.stickout + 2);
      blade.rotation.z = turn;
      this.spinner.add(blade);
    }
    this.spindle.add(
      cylinder(0, 0, st.bit_d / 2, 0, st.stickout, material(0xe8e8e8)),
      cylinder(0, 0, st.nut_d / 2, st.stickout, st.stickout + st.body_z, material(0x9aa4b0, 0.45)),
      cylinder(0, 0, st.body_d / 2, st.stickout + st.body_z, st.stickout + st.body_z + BODY_H, material(0x9aa4b0, 0.18)));
  }

  /** [x, y, z] of the bit's tip. */
  setPosition(p) { this.spindle.position.set(p[0], p[1], p[2]); }

  /** moves: viewmodel.toolpath(); points: viewmodel.stopPoints(). */
  setPlan(moves, points) {
    dispose(this.path);
    dispose(this.stops);
    const pts = [], cols = [];
    const c = new THREE.Color();
    for (const m of moves) {
      pts.push(...m.a, ...m.b);
      c.setHex(PASS[m.pass % PASS.length]);
      cols.push(c.r, c.g, c.b, c.r, c.g, c.b);
    }
    this.path.add(lineSegments(pts, cols, 0.55));
    for (const s of points) {
      const m = new THREE.Mesh(new THREE.SphereGeometry(3, 16, 12), material(s.kind === 'park' ? 0xff4040 : 0x40d070));
      // an unpark marker sits higher: it can stand on the same point as its pocket's park marker
      m.position.set(s.pos[0], s.pos[1], s.pos[2] + (s.kind === 'park' ? 0 : 7));
      this.stops.add(m);
    }
  }

  /** box: viewmodel.travelBox() or null. */
  setTravel(box) {
    dispose(this.travel);
    if (!box) return;
    const b = new THREE.Box3(new THREE.Vector3(...box.min), new THREE.Vector3(...box.max));
    this.travel.add(new THREE.Box3Helper(b, 0xffcc00));
  }

  showPath(on) { this.path.visible = on; this.stops.visible = on; }

  render() {
    this.updateStock();
    const now = performance.now(), dt = Math.min(0.1, (now - this.lastRender) / 1000);
    this.lastRender = now;
    if (this.spinning) this.spinner.rotation.z -= dt * 9;        // far slower than the spindle: it must be seen to turn
    for (const m of this.rigMeshes.values()) {
      const w = m.userData.swing;
      if (!w) continue;
      w.u = Math.min(1, w.u + dt / SWING_S);
      m.rotation.z = w.from + w.by * w.u;
      if (w.u >= 1) delete m.userData.swing;
    }
    this.renderer.render(this.scene, this.camera);
  }
}
