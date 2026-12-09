// The machine as three.js objects (page only): one group per machine.js group, built once; a pose only moves the
// three moving groups. The page needs the import map of vendor/README.md.
import * as THREE from 'three';
import {GROUPS, groupOffsets} from './machine.js';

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
    this.root = new THREE.Group();
    this.groups = Object.fromEntries(GROUPS.map(name => [name, new THREE.Group()]));
    this.root.add(...Object.values(this.groups));
    const materials = new Map();
    const material = colour => {
      if (!materials.has(colour)) materials.set(colour, new THREE.MeshPhongMaterial({color: colour, specular: 0x333333}));
      return materials.get(colour);
    };
    for (const p of parts) {
      const m = mesh(p, material);
      m.name = p.name;
      m.position.set(...p.at);
      this.groups[p.group].add(m);
    }
  }

  /** [x, y, z] of the bit tip, in machine.js's frame. */
  setPose(tip) {
    const at = groupOffsets(tip);
    for (const name of ['gantry', 'carriage', 'zslide']) this.groups[name].position.set(...at[name]);
  }

  /** The moving parts see-through (the position is estimated or unknown) or solid. The base keeps its materials. */
  setGhost(on) {
    if (on === Boolean(this.ghost)) return;
    this.ghost = on;
    this.ghosts ??= new Map();
    for (const name of ['gantry', 'carriage', 'zslide']) {
      for (const m of this.groups[name].children) {
        m.userData.solid ??= m.material;
        if (on && !this.ghosts.has(m.userData.solid)) {
          const g = m.userData.solid.clone();
          Object.assign(g, {transparent: true, opacity: 0.28, depthWrite: false});
          this.ghosts.set(m.userData.solid, g);
        }
        m.material = on ? this.ghosts.get(m.userData.solid) : m.userData.solid;
      }
    }
  }

  dispose() {
    this.setGhost(false);
    for (const g of this.ghosts?.values() ?? []) g.dispose();
    this.root.removeFromParent();
    this.root.traverse(o => { o.geometry?.dispose(); o.material?.map?.dispose(); o.material?.dispose(); });
  }
}
