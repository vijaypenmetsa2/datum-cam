import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { toolProfile } from './cam/field.js';
import { holderGeom } from './tools.js';
import { applyPose, envelopeOf } from './machinemodel.js';

// Display-mesh / fat-line edge modules are optional: if they fail to load or build, setPart falls back to EdgesGeometry lines.
let cadMesh = null, cadEdges = null;
const viewers = new Set();
Promise.all([import('./display/cadmesh.js').then(m => { cadMesh = m; }), import('./display/edges.js').then(m => { cadEdges = m; })])
  .then(() => { for (const v of viewers) v.upgradePart(); }).catch(() => {});
const EDGE_LIGHT = 0x1b1d21, EDGE_DARK = 0x0b0c0e;

THREE.Object3D.DEFAULT_UP.set(0, 0, 1);

// Converts between premultiplied and straight alpha (see buildComposer).
const AlphaShader = premultiply => ({
  uniforms: { tDiffuse: { value: null } },
  vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
  fragmentShader: `uniform sampler2D tDiffuse; varying vec2 vUv;
    void main(){ vec4 c = texture2D(tDiffuse, vUv);
      ${premultiply ? 'c.rgb *= c.a;' : 'if (c.a > 0.0001) c.rgb /= c.a;'}
      gl_FragColor = c; }`,
});

const COLORS = { rapid: 0xff5b5b, cut: 0x3d9bff, plunge: 0xffb02e, ramp: 0x3ddc84 };

export class Viewer {
  constructor(el) {
    this.el = el;
    viewers.add(this);
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.toneMapping = THREE.NeutralToneMapping;
    this.renderer.toneMappingExposure = 1;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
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

    // soft studio reflections + low ambient; key/fill lights ride on the camera so shading is the same from every angle
    this.scene.environment = new THREE.PMREMGenerator(this.renderer).fromScene(new RoomEnvironment(), 0.04).texture;
    this.scene.environmentIntensity = 0.3;
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x6f7783, 0.35));
    this.scene.add(this.camera);
    const rig = (color, intensity, x, y, z) => { const l = new THREE.DirectionalLight(color, intensity); l.position.set(x, y, z); const t = new THREE.Object3D(); t.position.set(0, 0, -1); this.camera.add(l, t); l.target = t; return l; };
    rig(0xffffff, 2.3, -1.6, 0.9, 0.9);   // key: upper-left of the view
    rig(0xdfe8f5, 0.12, 1.5, -0.6, 0.5); // fill: right

    this.edgeGroups = new Set();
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
    this.effects = localStorage.getItem('datum.effects') !== '0';
    this.buildComposer();
    this.resize();
    const loop = () => { this.controls.update(); this.draw(); requestAnimationFrame(loop); };
    loop();
  }

  // AO + tone-mapped output (edges are geometry, drawn in the scene). Falls back to a plain render if the composer can't be built.
  buildComposer() {
    try {
      const pr = this.renderer.getPixelRatio();
      const target = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 4 });
      const comp = new EffectComposer(this.renderer, target);
      comp.setPixelRatio(pr);
      const gtao = new GTAOPass(this.scene, this.camera, 1, 1);
      gtao.blendIntensity = 0.35;
      gtao.output = GTAOPass.OUTPUT.Default;
      gtao.updateGtaoMaterial({ radius: 5, distanceExponent: 1.5, thickness: 2, scale: 1, samples: 12, distanceFallOff: 1, screenSpaceRadius: false });
      // meshes only in the G-buffer: lines/points are skipped by GTAOPass; also skip see-through helper volumes (stock fill, envelope, fixtures)
      const baseHide = gtao._overrideVisibility.bind(gtao);
      gtao._overrideVisibility = () => {
        baseHide();
        this.scene.traverse(o => { if (o.isMesh && o.visible && o.material && o.material.transparent && o.material.depthWrite === false) { o.visible = false; gtao._visibilityCache.push(o); } });
      };
      comp.addPass(new RenderPass(this.scene, this.camera));
      // The canvas is see-through (the CSS viewport background shows behind it), so its colours are
      // premultiplied by alpha. Tone mapping + sRGB must run on straight colours, otherwise faint
      // see-through helpers (envelope box, stock fill) come out as bright blue sheets.
      const unpremul = new ShaderPass(AlphaShader(false)), premul = new ShaderPass(AlphaShader(true));
      comp.addPass(gtao); comp.addPass(unpremul); comp.addPass(new OutputPass()); comp.addPass(premul);
      Object.assign(this, { composer: comp, gtaoPass: gtao });
    } catch (err) { console.warn('post-processing unavailable', err); this.composer = null; }
  }
  // Drag helper: hitTest(ray) decides whether a left press grabs something; while dragging, the pointer is projected
  // onto the horizontal plane z = planeZ (setupGroup-local coordinates) and onMove(point, ev) gets a THREE.Vector3.
  enableDrag({ hitTest, onStart, onMove, onEnd, planeZ = 0 }) {
    this.disableDrag();
    const el = this.renderer.domElement, ray = new THREE.Raycaster(), ndc = new THREE.Vector2(), pt = new THREE.Vector3(), plane = new THREE.Plane(), inv = new THREE.Matrix4();
    let active = false, wasEnabled = true;
    const project = ev => {
      const r = el.getBoundingClientRect();
      ndc.set(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
      ray.setFromCamera(ndc, this.camera);
      this.setupGroup.updateWorldMatrix(true, false);
      inv.copy(this.setupGroup.matrixWorld).invert();
      const local = new THREE.Ray(ray.ray.origin.clone().applyMatrix4(inv), ray.ray.direction.clone().transformDirection(inv));
      plane.set(new THREE.Vector3(0, 0, 1), -planeZ);
      return local.intersectPlane(plane, pt) ? pt : null;
    };
    const down = ev => {
      if (ev.button !== 0) return;
      const r = el.getBoundingClientRect();
      ndc.set(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
      ray.setFromCamera(ndc, this.camera);
      if (!hitTest(ray)) return;
      active = true; wasEnabled = this.controls.enabled; this.controls.enabled = false;
      ev.stopPropagation();
      try { el.setPointerCapture(ev.pointerId); } catch {}
      const p = project(ev); if (p && onStart) onStart(p.clone());
    };
    const move = ev => { if (!active) return; const p = project(ev); if (p && onMove) onMove(p.clone(), ev); };
    const up = ev => {
      if (!active) return;
      active = false; this.controls.enabled = wasEnabled;
      ev.stopPropagation();
      try { el.releasePointerCapture(ev.pointerId); } catch {}
      if (onEnd) onEnd();
    };
    el.addEventListener('pointerdown', down, true); el.addEventListener('pointermove', move, true); el.addEventListener('pointerup', up, true);
    this._drag = () => { el.removeEventListener('pointerdown', down, true); el.removeEventListener('pointermove', move, true); el.removeEventListener('pointerup', up, true); if (active) this.controls.enabled = wasEnabled; };
  }
  disableDrag() { if (this._drag) { this._drag(); this._drag = null; } }
  setEffects(on) {
    this.effects = !!on;
    try { localStorage.setItem('datum.effects', on ? '1' : '0'); } catch {}
  }
  draw() {
    if (this.effects && this.composer) {
      // GTAO radius scales with the scene so AO stays subtle at any part size
      this.camera.updateMatrixWorld();
      const dist = this.camera.position.distanceTo(this.controls.target);
      this.gtaoPass.updateGtaoMaterial({ radius: Math.max(0.5, dist * 0.03) });
      this.composer.render();
    } else this.renderer.render(this.scene, this.camera);
  }

  resize() {
    const w = this.el.clientWidth || 1, h = this.el.clientHeight || 1;
    this.renderer.setSize(w, h, false);
    if (this.composer) {
      const pr = this.renderer.getPixelRatio();
      this.composer.setPixelRatio(pr); this.composer.setSize(w, h);
    }
    const bw = this.renderer.domElement.width, bh = this.renderer.domElement.height;
    for (const g of this.edgeGroups) this.setEdgeRes(g, bw, bh);
    this._edgeBuf = [bw, bh];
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
    for (const g of this.edgeGroups) this.colorEdges(g);
    if (this.partMesh) this.partMesh.material.color.set(this.partColor());
  }
  partColor() { return this.dark === false ? 0xd6dadf : 0xc4c9d0; }
  edgeColor() { return this.dark === false ? EDGE_LIGHT : EDGE_DARK; }
  registerEdges(group) {
    if (!group) return group;
    this.edgeGroups.add(group); this.colorEdges(group);
    this.setEdgeRes(group, this.renderer.domElement.width, this.renderer.domElement.height);
    return group;
  }
  unregisterEdges(group) { if (group) { this.edgeGroups.delete(group); } }
  // LineSegments2.onBeforeRender overwrites material.resolution with renderer.getViewport() (CSS px, even when rendering into
  // the composer target), so line widths must stay in CSS px: pass the CSS size and pixelRatio 1 (device px scale automatically).
  setEdgeRes(g, w, h) { try { const pr = this.renderer.getPixelRatio(); if (g.userData.fat && cadEdges) cadEdges.setEdgeResolution(g, w / pr, h / pr, 1); } catch {} }
  colorEdges(g) {
    try {
      if (g.userData.fat && cadEdges) cadEdges.setEdgeColor(g, this.edgeColor());
      else if (g.material) g.material.color.set(this.edgeColor());
    } catch {}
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
      // Transparent so these sort into the transparent pass (after opaque geometry) like the stock outline, which
      // runs along the X axis at the origin; otherwise that translucent outline is drawn over the red X arrow.
      for (const m of [arrow.line, arrow.cone]) {
        m.material.depthTest = false; m.material.depthWrite = false; m.material.transparent = true;
        m.renderOrder = 10;
      }
      g.add(arrow);
    };
    mk(new THREE.Vector3(1, 0, 0), 0xff4d4d); mk(new THREE.Vector3(0, 1, 0), 0x4dff7a); mk(new THREE.Vector3(0, 0, 1), 0x4d8dff);
    return g;
  }

  // ---------------- machine
  setMachine(object) {
    this.machineContent.clear();
    this.machineRig = null;
    if (object) this.machineContent.add(object);
  }
  // Simple blocky machine with moving axes (see machinemodel.js). Tool tip coords are MACHINE coords.
  setMachineRig(rig) {
    this.setMachine(rig ? rig.root : null);
    this.machineRig = rig || null;
    this.parkMachine();
  }
  poseMachine(x, y, z) { if (this.machineRig) applyPose(this.machineRig, x, y, z); }
  parkMachine() {
    const r = this.machineRig; if (!r) return;
    const e = envelopeOf(r.spec);
    applyPose(r, e.min[0], e.min[1], e.max[2]);
  }
  setMachineVisible(v) { this.machineGroup.visible = v; }
  setMachineOffset(v3) { this.machineGroup.position.copy(v3); }
  setEnvelope(min, max, visible = true) {
    if (this.envelope) { this.machineGroup.remove(this.envelope); this.envelope = null; }
    if (!min || !max || !visible) return;
    const size = new THREE.Vector3(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
    const geo = new THREE.BoxGeometry(size.x, size.y, size.z);
    const g = new THREE.Group();
    const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geo), new THREE.LineDashedMaterial({ color: 0x5fb0ff, dashSize: 6, gapSize: 4 }));
    edges.computeLineDistances();
    g.add(edges);
    g.position.set((min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2);
    this.envelope = g; this.machineGroup.add(g);
  }

  // ---------------- part & stock
  // modules finished loading after the part was set: rebuild with the display mesh
  upgradePart() { if (this._partGeo && this.partEdges && !this.partEdges.userData.fat) { const v = this.partMesh?.visible; this.setPart(this._partGeo); if (v === false) this.setPartVisible(false); } }
  setPart(geometry) {
    this._partGeo = geometry;
    if (this.partMesh) { this.setupGroup.remove(this.partMesh); this.partMesh.geometry.dispose(); }
    if (this.partEdges) {
      this.setupGroup.remove(this.partEdges); this.unregisterEdges(this.partEdges);
      if (this.partEdges.userData.fat) { try { cadEdges.disposeCadEdges(this.partEdges); } catch {} } else { this.partEdges.geometry?.dispose(); this.partEdges.material?.dispose(); }
    }
    this.partMesh = null; this.partEdges = null;
    if (!geometry) return;
    const mat = new THREE.MeshStandardMaterial({ color: this.partColor(), metalness: 0.05, roughness: 0.5, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
    let geo = geometry, edges = null;
    try {
      if (!cadMesh || !cadEdges) throw new Error('display modules unavailable');
      const res = cadMesh.buildDisplayMesh(geometry);
      edges = cadEdges.createCadEdges(res, { color: this.edgeColor(), width: 1.4, silhouetteWidth: 1.8 });
      edges.userData.fat = true; geo = res.geometry;
      if (!Viewer._logged) { Viewer._logged = 1; console.info('[display] cad edges: fat'); }
    } catch (err) {
      if (cadMesh && cadEdges) console.warn('display mesh unavailable, using fallback edges', err);
      geo = geometry; edges = null;
      if (!Viewer._logged) { Viewer._logged = 1; console.info('[display] cad edges: fallback'); }
    }
    this.partMesh = new THREE.Mesh(geo, mat);
    this.setupGroup.add(this.partMesh);
    if (!edges) edges = new THREE.LineSegments(new THREE.EdgesGeometry(geometry, 30), new THREE.LineBasicMaterial({ color: this.edgeColor() }));
    this.partEdges = edges; this.setupGroup.add(edges); this.registerEdges(edges);
  }
  setPartVisible(v) { if (this.partMesh) this.partMesh.visible = v; if (this.partEdges) this.partEdges.visible = v; }

  setStock(box, visible = true) {
    if (this.stockObj) this.setupGroup.remove(this.stockObj);
    this.stockObj = null;
    if (!box || !visible) return;
    const s = [box.xmax - box.xmin, box.ymax - box.ymin, box.zmax - box.zmin];
    const geo = new THREE.BoxGeometry(...s);
    const g = new THREE.Group();
    // outline only: a translucent fill would tint the part seen through it
    g.add(new THREE.LineSegments(new THREE.EdgesGeometry(geo), new THREE.LineBasicMaterial({ color: 0xffa34d, transparent: true, opacity: 0.85 })));
    g.position.set((box.xmin + box.xmax) / 2, (box.ymin + box.ymax) / 2, (box.zmin + box.zmax) / 2);
    this.stockObj = g; this.setupGroup.add(g);
    // grid follows stock bottom
    this.grid.position.set(0, 0, box.zmin - 0.01);
  }

  setWCS(p) {
    this.wcs.position.set(p[0], p[1], p[2]);
    if (!this.wcsDot) {
      this.wcsDot = new THREE.Mesh(new THREE.SphereGeometry(1.6, 20, 14), new THREE.MeshBasicMaterial({ color: 0xffd60a, depthTest: false }));
      this.wcsDot.material.transparent = true; this.wcsDot.renderOrder = 12; this.wcs.add(this.wcsDot);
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
    const hg = holderGeom(tool);
    const flute = hg.fluteLength;
    const pts = [];
    const n = 24;
    for (let i = 0; i <= n; i++) { const r = R * i / n; pts.push(new THREE.Vector2(r, Math.min(prof(r), flute))); }
    pts.push(new THREE.Vector2(R, flute), new THREE.Vector2(0, flute));
    const cut = new THREE.Mesh(new THREE.LatheGeometry(pts, 40), new THREE.MeshStandardMaterial({ color: 0xffc04d, metalness: 0.7, roughness: 0.3, side: THREE.DoubleSide }));
    cut.rotation.x = Math.PI / 2;
    const shankR = hg.shankD / 2, holderR = hg.holderD / 2;
    const shank = new THREE.Mesh(new THREE.CylinderGeometry(shankR, shankR, hg.shankLength, 32), new THREE.MeshStandardMaterial({ color: 0xc9ced6, metalness: 0.8, roughness: 0.25 }));
    shank.rotation.x = Math.PI / 2; shank.position.z = flute + hg.shankLength / 2;
    // collet-nut-like holder: 3 mm chamfer at the bottom, then straight body (lathe about Z after rotation)
    const ch = Math.min(3, hg.holderL / 2, Math.max(0, holderR - shankR) || 3);
    const hp = [new THREE.Vector2(0, 0), new THREE.Vector2(Math.max(shankR, holderR - ch), 0), new THREE.Vector2(holderR, ch), new THREE.Vector2(holderR, hg.holderL), new THREE.Vector2(0, hg.holderL)];
    const holder = new THREE.Mesh(new THREE.LatheGeometry(hp, 40), new THREE.MeshStandardMaterial({ color: 0x4a525c, metalness: 0.75, roughness: 0.35, side: THREE.DoubleSide }));
    holder.rotation.x = Math.PI / 2; holder.position.z = hg.stickout;
    this.toolObj.add(cut, shank, holder);
  }
  moveTool(x, y, z) { this.toolObj.position.set(x, y, z); this.toolObj.visible = true; }
  hideTool() { this.toolObj.visible = false; }

  // ---------------- simulation stock mesh
  setSimMesh(mesh) {
    if (this.simMesh) { this.setupGroup.remove(this.simMesh); this.unregisterEdges(this.simMesh.userData.edges); }
    this.simMesh = mesh;
    if (mesh) { this.setupGroup.add(mesh); this.registerEdges(mesh.userData.edges); }
  }

  // ---------------- camera
  bounds() {
    const b = new THREE.Box3();
    for (const o of [this.partMesh, this.stockObj, this.simMesh, this.pathGroup]) if (o && o.visible) b.expandByObject(o);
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
      this.draw();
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
