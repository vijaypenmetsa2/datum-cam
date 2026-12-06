import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { toolProfile } from './cam/field.js';

THREE.Object3D.DEFAULT_UP.set(0, 0, 1);

const COLORS = { rapid: 0xff5b5b, cut: 0x3d9bff, plunge: 0xffb02e, ramp: 0x3ddc84 };

export class Viewer {
  constructor(el) {
    this.el = el;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.localClippingEnabled = true;
    el.appendChild(this.renderer.domElement);
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(35, 1, 0.5, 200000);
    this.camera.up.set(0, 0, 1);
    this.camera.position.set(250, -300, 220);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.12;
    this.controls.screenSpacePanning = true;
    this.controls.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.PAN };

    this.scene.add(new THREE.HemisphereLight(0xdfe8ff, 0x30343a, 1.25));
    const key = new THREE.DirectionalLight(0xffffff, 1.6); key.position.set(1, -1.5, 2.5); this.scene.add(key);
    const fill = new THREE.DirectionalLight(0xbcd4ff, 0.6); fill.position.set(-2, 1, 1); this.scene.add(fill);
    this.camLight = new THREE.DirectionalLight(0xffffff, 0.5); this.scene.add(this.camLight);

    this.world = new THREE.Group(); this.scene.add(this.world);
    this.machineGroup = new THREE.Group(); this.world.add(this.machineGroup);
    this.machineContent = new THREE.Group(); this.machineGroup.add(this.machineContent);
    this.setupGroup = new THREE.Group(); this.world.add(this.setupGroup);
    this.pathGroup = new THREE.Group(); this.setupGroup.add(this.pathGroup);
    this.grid = this.makeGrid(400, 10); this.scene.add(this.grid);
    this.wcs = this.makeTriad(20); this.setupGroup.add(this.wcs);
    this.paths = new Map();
    this.pickCb = null;

    this.toolObj = new THREE.Group(); this.toolObj.visible = false; this.setupGroup.add(this.toolObj);

    const ro = new ResizeObserver(() => this.resize()); ro.observe(el);
    this.resize();
    this.renderer.domElement.addEventListener('pointerdown', e => { this._down = [e.clientX, e.clientY]; });
    this.renderer.domElement.addEventListener('pointerup', e => this.onClick(e));
    this.renderer.domElement.addEventListener('dblclick', () => this.fit());
    const loop = () => { this.controls.update(); this.camLight.position.copy(this.camera.position); this.renderer.render(this.scene, this.camera); requestAnimationFrame(loop); };
    loop();
  }

  resize() {
    const w = this.el.clientWidth || 1, h = this.el.clientHeight || 1;
    this.renderer.setSize(w, h, false);
    this.renderer.domElement.style.width = w + 'px'; this.renderer.domElement.style.height = h + 'px';
    this.camera.aspect = w / h; this.camera.updateProjectionMatrix();
  }

  setTheme(dark) {
    this.dark = dark;
    const z = this.grid.position.z;
    this.scene.remove(this.grid);
    this.grid = this.makeGrid(400, 10);
    this.grid.position.z = z;
    this.scene.add(this.grid);
    if (this.partEdges) this.partEdges.material.color.set(dark ? 0x121416 : 0x393d44);
  }

  makeGrid(size, step) {
    const g = new THREE.Group();
    const light = this.dark === false;
    const minor = new THREE.GridHelper(size, size / step, light ? 0xb5b8be : 0x393c42, light ? 0xd0d2d6 : 0x292b30);
    minor.rotation.x = Math.PI / 2; minor.material.transparent = true; minor.material.opacity = 0.55;
    g.add(minor);
    return g;
  }

  makeTriad(len) {
    const g = new THREE.Group();
    const mk = (dir, color) => {
      const arrow = new THREE.ArrowHelper(dir, new THREE.Vector3(), len, color, len * 0.22, len * 0.12);
      arrow.line.material.depthTest = false; arrow.cone.material.depthTest = false;
      arrow.renderOrder = 10; g.add(arrow);
    };
    mk(new THREE.Vector3(1, 0, 0), 0xff4d4d); mk(new THREE.Vector3(0, 1, 0), 0x4dff7a); mk(new THREE.Vector3(0, 0, 1), 0x4d8dff);
    return g;
  }

  // ---------------- machine
  setMachine(object) {
    this.machineContent.clear();
    if (object) this.machineContent.add(object);
  }
  setMachineVisible(v) { this.machineGroup.visible = v; }
  setMachineOffset(v3) { this.machineGroup.position.copy(v3); }
  setEnvelope(min, max, visible = true) {
    if (this.envelope) { this.machineGroup.remove(this.envelope); this.envelope = null; }
    if (!min || !max || !visible) return;
    const size = new THREE.Vector3(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
    const geo = new THREE.BoxGeometry(size.x, size.y, size.z);
    const g = new THREE.Group();
    const fill = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color: 0x3d9bff, transparent: true, opacity: 0.06, depthWrite: false }));
    const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geo), new THREE.LineDashedMaterial({ color: 0x5fb0ff, dashSize: 6, gapSize: 4 }));
    edges.computeLineDistances();
    g.add(fill, edges);
    g.position.set((min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2);
    this.envelope = g; this.machineGroup.add(g);
  }

  // ---------------- part & stock
  setPart(geometry) {
    if (this.partMesh) { this.setupGroup.remove(this.partMesh); this.partMesh.geometry.dispose(); }
    if (this.partEdges) this.setupGroup.remove(this.partEdges);
    this.partMesh = null; this.partEdges = null;
    if (!geometry) return;
    const mat = new THREE.MeshStandardMaterial({ color: 0xb9c3cf, metalness: 0.35, roughness: 0.45, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
    this.partMesh = new THREE.Mesh(geometry, mat);
    this.setupGroup.add(this.partMesh);
    const eg = new THREE.EdgesGeometry(geometry, 30);
    this.partEdges = new THREE.LineSegments(eg, new THREE.LineBasicMaterial({ color: 0x1a1d22, transparent: true, opacity: 0.55 }));
    this.setupGroup.add(this.partEdges);
  }
  setPartVisible(v) { if (this.partMesh) this.partMesh.visible = v; if (this.partEdges) this.partEdges.visible = v; }

  setStock(box, visible = true) {
    if (this.stockObj) this.setupGroup.remove(this.stockObj);
    this.stockObj = null;
    if (!box || !visible) return;
    const s = [box.xmax - box.xmin, box.ymax - box.ymin, box.zmax - box.zmin];
    const geo = new THREE.BoxGeometry(...s);
    const g = new THREE.Group();
    g.add(new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color: 0xffa34d, transparent: true, opacity: 0.07, depthWrite: false })));
    g.add(new THREE.LineSegments(new THREE.EdgesGeometry(geo), new THREE.LineBasicMaterial({ color: 0xffa34d, transparent: true, opacity: 0.8 })));
    g.position.set((box.xmin + box.xmax) / 2, (box.ymin + box.ymax) / 2, (box.zmin + box.zmax) / 2);
    this.stockObj = g; this.setupGroup.add(g);
    // grid follows stock bottom
    this.grid.position.set(0, 0, box.zmin - 0.01);
  }

  setWCS(p) {
    this.wcs.position.set(p[0], p[1], p[2]);
    if (!this.wcsDot) {
      this.wcsDot = new THREE.Mesh(new THREE.SphereGeometry(1.6, 20, 14), new THREE.MeshBasicMaterial({ color: 0xffd60a, depthTest: false }));
      this.wcsDot.renderOrder = 12; this.wcs.add(this.wcsDot);
    }
  }

  // Clamps (orange) and keep-out zones (red) — boxes with xmin..xmax, ymin..ymax, zbot..ztop
  setFixtures(boxes) {
    if (this.fixtureGroup) this.setupGroup.remove(this.fixtureGroup);
    const g = new THREE.Group();
    for (const b of boxes || []) {
      const s = [b.xmax - b.xmin, b.ymax - b.ymin, Math.max(0.5, b.ztop - b.zbot)];
      const geo = new THREE.BoxGeometry(...s);
      const color = b.kind === 'keep-out' ? 0xff453a : 0xff9f0a;
      const m = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color, transparent: true, opacity: b.kind === 'keep-out' ? 0.18 : 0.55, depthWrite: false }));
      const e = new THREE.LineSegments(new THREE.EdgesGeometry(geo), new THREE.LineBasicMaterial({ color }));
      const box = new THREE.Group(); box.add(m, e);
      box.position.set((b.xmin + b.xmax) / 2, (b.ymin + b.ymax) / 2, (b.zbot + b.ztop) / 2);
      g.add(box);
    }
    this.fixtureGroup = g; this.setupGroup.add(g);
  }

  // ---------------- toolpaths
  setToolpath(id, packed, opts = {}) {
    this.removeToolpath(id);
    if (!packed || !packed.length) return;
    const buckets = { rapid: [], cut: [], plunge: [], ramp: [] };
    const names = ['rapid', 'cut', 'plunge', 'ramp'];
    let px = null, py, pz;
    for (let i = 0; i < packed.length; i += 4) {
      const t = packed[i];
      if (t === 4) continue;
      const x = packed[i + 1], y = packed[i + 2], z = packed[i + 3];
      if (px !== null) buckets[names[t] || 'cut'].push(px, py, pz, x, y, z);
      px = x; py = y; pz = z;
    }
    const g = new THREE.Group();
    for (const k of names) {
      if (!buckets[k].length) continue;
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(buckets[k], 3));
      const mat = k === 'rapid'
        ? new THREE.LineDashedMaterial({ color: COLORS.rapid, dashSize: 2, gapSize: 1.5, transparent: true, opacity: 0.7 })
        : new THREE.LineBasicMaterial({ color: COLORS[k], transparent: true, opacity: 1 });
      const ls = new THREE.LineSegments(geo, mat);
      if (k === 'rapid') ls.computeLineDistances();
      ls.userData.kind = k;
      g.add(ls);
    }
    g.visible = opts.visible !== false;
    this.paths.set(id, g); this.pathGroup.add(g);
    this.highlight(opts.selected ? id : this._selected);
  }
  removeToolpath(id) { const g = this.paths.get(id); if (g) { this.pathGroup.remove(g); g.traverse(o => o.geometry?.dispose()); this.paths.delete(id); } }
  setToolpathVisible(id, v) { const g = this.paths.get(id); if (g) g.visible = v; }
  setAllToolpathsVisible(v) { this.pathGroup.visible = v; }
  highlight(id) {
    this._selected = id;
    for (const [k, g] of this.paths) {
      const sel = !id || k === id;
      g.children.forEach(ls => { ls.material.opacity = sel ? (ls.userData.kind === 'rapid' ? 0.7 : 1) : 0.18; });
    }
  }

  // ---------------- tool
  setTool(tool) {
    this.toolObj.clear();
    if (!tool) return;
    const R = tool.diameter / 2, prof = toolProfile(tool);
    const flute = tool.fluteLength || Math.max(tool.diameter * 3, 10);
    const pts = [];
    const n = 24;
    for (let i = 0; i <= n; i++) { const r = R * i / n; pts.push(new THREE.Vector2(r, Math.min(prof(r), flute))); }
    pts.push(new THREE.Vector2(R, flute), new THREE.Vector2(0, flute));
    const cut = new THREE.Mesh(new THREE.LatheGeometry(pts, 40), new THREE.MeshStandardMaterial({ color: 0xffc04d, metalness: 0.7, roughness: 0.3, side: THREE.DoubleSide }));
    cut.rotation.x = Math.PI / 2;
    const shankR = Math.max(R, (tool.shankDiameter || tool.diameter) / 2);
    const shank = new THREE.Mesh(new THREE.CylinderGeometry(shankR, shankR, 25, 32), new THREE.MeshStandardMaterial({ color: 0xc9ced6, metalness: 0.8, roughness: 0.25 }));
    shank.rotation.x = Math.PI / 2; shank.position.z = flute + 12.5;
    const holder = new THREE.Mesh(new THREE.CylinderGeometry(shankR + 6, shankR + 4, 30, 40), new THREE.MeshStandardMaterial({ color: 0x5a636e, metalness: 0.6, roughness: 0.4 }));
    holder.rotation.x = Math.PI / 2; holder.position.z = flute + 25 + 15;
    this.toolObj.add(cut, shank, holder);
  }
  moveTool(x, y, z) { this.toolObj.position.set(x, y, z); this.toolObj.visible = true; }
  hideTool() { this.toolObj.visible = false; }

  // ---------------- simulation stock mesh
  setSimMesh(mesh) {
    if (this.simMesh) this.setupGroup.remove(this.simMesh);
    this.simMesh = mesh;
    if (mesh) this.setupGroup.add(mesh);
  }

  // ---------------- camera
  bounds() {
    const b = new THREE.Box3();
    for (const o of [this.partMesh, this.stockObj, this.pathGroup]) if (o && o.visible) b.expandByObject(o);
    if (b.isEmpty() && this.machineContent.children.length) b.expandByObject(this.machineContent);
    if (b.isEmpty()) b.set(new THREE.Vector3(-50, -50, 0), new THREE.Vector3(50, 50, 50));
    return b;
  }
  fit(dir, box) {
    const b = box || this.bounds();
    const c = b.getCenter(new THREE.Vector3()), r = b.getSize(new THREE.Vector3()).length() / 2 || 50;
    const d = dir ? dir.clone().normalize() : this.camera.position.clone().sub(this.controls.target).normalize();
    const dist = r / Math.sin((this.camera.fov * Math.PI / 180) / 2) * 1.05;
    this.camera.position.copy(c).addScaledVector(d, dist);
    this.camera.up.set(0, 0, 1);
    if (Math.abs(d.z) > 0.999) this.camera.up.set(0, 1, 0);
    this.controls.target.copy(c);
    this.camera.lookAt(c);
    this.controls.update();
  }
  fitMachine() {
    const b = new THREE.Box3().expandByObject(this.machineGroup);
    if (!b.isEmpty()) this.fit(new THREE.Vector3(1, -1.3, 0.9), b);
  }
  view(name) {
    const dirs = { top: [0, 0, 1], bottom: [0, 0, -1], front: [0, -1, 0], back: [0, 1, 0], right: [1, 0, 0], left: [-1, 0, 0], iso: [1, -1.2, 0.9] };
    this.fit(new THREE.Vector3(...dirs[name]));
  }

  // Render named views of a target object for the AI. Returns [{name, data}]
  screenshots(names, target, size = 900) {
    const saved = { pos: this.camera.position.clone(), tgt: this.controls.target.clone(), up: this.camera.up.clone(), aspect: this.camera.aspect };
    const canvas = this.renderer.domElement;
    const out = [];
    const dirs = { iso: [1, -1.2, 0.9], top: [0, 0, 1], front: [0, -1, 0], right: [1, 0, 0], left: [-1, 0, 0], back: [0, 1, 0], isoBack: [-1, 1.2, 0.9] };
    const box = target ? new THREE.Box3().expandByObject(target) : this.bounds();
    for (const n of names) {
      this.fit(new THREE.Vector3(...dirs[n]), box);
      this.renderer.render(this.scene, this.camera);
      const c = document.createElement('canvas');
      const s = Math.min(1, size / Math.max(canvas.width, canvas.height));
      c.width = Math.round(canvas.width * s); c.height = Math.round(canvas.height * s);
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#16191d'; ctx.fillRect(0, 0, c.width, c.height);
      ctx.drawImage(canvas, 0, 0, c.width, c.height);
      ctx.fillStyle = '#ffffff'; ctx.font = '16px sans-serif';
      ctx.fillText(`${n.toUpperCase()} view  (+X red, +Y green, +Z blue/up)`, 12, 24);
      out.push({ name: `${n} view`, data: c.toDataURL('image/jpeg', 0.85) });
    }
    this.camera.position.copy(saved.pos); this.controls.target.copy(saved.tgt); this.camera.up.copy(saved.up); this.controls.update();
    return out;
  }

  // ---------------- picking
  enablePick(cb) { this.pickCb = cb; this.renderer.domElement.style.cursor = cb ? 'crosshair' : ''; }
  onClick(e) {
    if (!this.pickCb || !this._down) return;
    if (Math.hypot(e.clientX - this._down[0], e.clientY - this._down[1]) > 4) return;
    const r = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    const rc = new THREE.Raycaster(); rc.setFromCamera(ndc, this.camera);
    const targets = [this.partMesh, this.stockObj?.children[0]].filter(Boolean);
    const hit = rc.intersectObjects(targets, false)[0];
    let p;
    if (hit) p = this.setupGroup.worldToLocal(hit.point.clone());
    else {
      const plane = new THREE.Plane(new THREE.Vector3(0, 0, 1), -(this.stockObj ? this.stockObj.position.z : 0));
      p = rc.ray.intersectPlane(plane, new THREE.Vector3());
    }
    if (p) this.pickCb([+p.x.toFixed(3), +p.y.toFixed(3), +p.z.toFixed(3)]);
  }
}
