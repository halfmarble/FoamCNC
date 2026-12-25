// The machine as three.js objects (page only): one group per machine.js group, built once; a pose only moves the
// three moving groups, and look() makes them see-through while they hide the board. The page needs the import map of vendor/README.md.
import * as THREE from 'three';
import {GROUPS, fade, groupOffsets, hidesBoard} from './machine.js';

/** A flat label facing the front (-Y), or the back when `turned`. */
function label(p) {
  const [w, , h] = p.size, px = 8;                               // canvas pixels per mm
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(w * px);
  canvas.height = Math.round(h * px);
  const c = canvas.getContext('2d');
  c.fillStyle = `#${p.colour.toString(16).padStart(6, '0')}`;
  c.font = `${canvas.height * 0.9}px system-ui, sans-serif`;
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  c.fillText(p.text, canvas.width / 2, canvas.height / 2, canvas.width);
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  const g = new THREE.PlaneGeometry(w, h);
  g.rotateX(Math.PI / 2);
  if (p.turned) g.rotateZ(Math.PI);
  return new THREE.Mesh(g, new THREE.MeshBasicMaterial({map, transparent: true}));
}

function mesh(p, material) {
  const [x, y, z] = p.size;
  if (p.shape === 'text') return label(p);
  if (p.shape === 'box') return new THREE.Mesh(new THREE.BoxGeometry(x, y, z), material(p.colour));
  // three's cylinders lie along Y
  const [d, len] = p.shape === 'cylX' ? [y, x] : p.shape === 'cylY' ? [x, y] : [x, z];
  const g = new THREE.CylinderGeometry(d / 2, d / 2, len, 40);
  if (p.shape === 'cylX') g.rotateZ(Math.PI / 2);
  if (p.shape === 'cylZ') g.rotateX(Math.PI / 2);
  return new THREE.Mesh(g, material(p.colour));
}

export class Machine3D {
  /** parts: machine.buildMachine(). Add `root` to the scene; for other settings, dispose() and make another. */
  constructor(parts) {
    this.parts = parts;
    this.tip = [0, 0, 0];
    this.seen = '';                                              // the eye and tip look() last worked `hiding` out for
    this.hiding = false;
    this.shade = {opacity: 1, free: 0};
    this.fading = new Set();                                     // the materials of what moves, the bit's aside
    this.masks = [];
    this.mask = new THREE.MeshBasicMaterial({colorWrite: false, transparent: true});
    this.root = new THREE.Group();
    this.groups = Object.fromEntries(GROUPS.map(name => [name, new THREE.Group()]));
    this.root.add(...Object.values(this.groups));
    const materials = new Map();
    const material = fades => colour => {
      const key = `${fades} ${colour}`;
      if (!materials.has(key)) materials.set(key, new THREE.MeshPhongMaterial({color: colour, specular: 0x333333}));
      if (fades) this.fading.add(materials.get(key));
      return materials.get(key);
    };
    for (const p of parts) {
      const fades = p.group !== 'base' && p.name !== 'bit';
      const m = mesh(p, material(fades));
      if (fades) {
        // See-through, only the nearest surface may show, or a dozen parts one behind the other add up to solid: all
        // their depths are drawn first, unseen, then the colours. Both come after the view's other see-through things
        // (the paths), which would be missing behind them.
        const mask = new THREE.Mesh(m.geometry, this.mask);
        mask.renderOrder = 10;
        mask.visible = false;
        m.renderOrder = 11;
        m.add(mask);
        this.masks.push(mask);
      }
      m.name = p.name;
      m.position.set(...p.at);
      this.groups[p.group].add(m);
    }
  }

  /** [x, y, z] of the bit tip, in machine.js's frame. */
  setPose(tip) {
    this.tip = [...tip];
    const at = groupOffsets(tip);
    for (const name of ['gantry', 'carriage', 'zslide']) this.groups[name].position.set(...at[name]);
  }

  /** Call it every frame, dt seconds after the last: what moves is see-through while it hides the board from the camera. */
  look(camera, dt) {
    this.root.updateWorldMatrix(true, false);
    const eye = this.root.worldToLocal(camera.position.clone()).toArray();
    const seen = [...eye, ...this.tip].join();
    if (seen !== this.seen) {
      this.seen = seen;
      this.hiding = hidesBoard(this.parts, this.tip, eye);
    }
    const was = this.shade.opacity;
    this.shade = fade(this.shade, this.hiding, dt);
    const {opacity} = this.shade, clear = opacity < 1;
    if (opacity === was) return;
    for (const m of this.fading) {
      if (m.transparent !== clear) m.needsUpdate = true;          // three draws solid and see-through with two shaders
      m.transparent = clear;
      m.opacity = opacity;
    }
    for (const m of this.masks) m.visible = clear;
  }

  dispose() {
    this.root.removeFromParent();
    this.root.traverse(o => { o.geometry?.dispose(); o.material?.map?.dispose(); o.material?.dispose(); });
  }
}
