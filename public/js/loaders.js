// Import 3D models: STL, OBJ, GLB/GLTF, 3MF, PLY, STEP/STP, IGES/IGS, BREP.
import * as THREE from 'three';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { ThreeMFLoader } from 'three/addons/loaders/3MFLoader.js';
import { PLYLoader } from 'three/addons/loaders/PLYLoader.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

export const ACCEPT = '.stl,.obj,.glb,.gltf,.3mf,.ply,.step,.stp,.iges,.igs,.brep';

let occtPromise = null;
function occt() {
  if (!occtPromise) {
    occtPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = '/vendor/occt/occt-import-js.js';
      s.onload = () => window.occtimportjs({ locateFile: f => '/vendor/occt/' + f }).then(resolve, reject);
      s.onerror = () => reject(new Error('Could not load the STEP/IGES importer'));
      document.head.appendChild(s);
    });
  }
  return occtPromise;
}

// Returns a THREE.Object3D (meshes keep their own materials when the format has them).
export async function loadModelFile(file) {
  const ext = file.name.split('.').pop().toLowerCase();
  const buf = await file.arrayBuffer();
  switch (ext) {
    case 'stl': return meshOf(new STLLoader().parse(buf));
    case 'ply': return meshOf(new PLYLoader().parse(buf));
    case 'obj': return new OBJLoader().parse(new TextDecoder().decode(buf));
    case '3mf': return new ThreeMFLoader().parse(buf);
    case 'glb': case 'gltf': {
      const gltf = await new GLTFLoader().parseAsync(buf, '');
      return gltf.scene;
    }
    case 'step': case 'stp': case 'iges': case 'igs': case 'brep': {
      const lib = await occt();
      const data = new Uint8Array(buf);
      const params = { linearUnit: 'millimeter', linearDeflectionType: 'bounding_box_ratio', linearDeflection: 0.0008, angularDeflection: 0.3 };
      const r = ext === 'brep' ? lib.ReadBrepFile(data, params) : (ext.startsWith('ig') ? lib.ReadIgesFile(data, params) : lib.ReadStepFile(data, params));
      if (!r.success) throw new Error('Could not read CAD file');
      const group = new THREE.Group();
      let faceBase = 0; // keeps B-rep face ids globally unique across meshes
      for (const m of r.meshes) {
        let g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.Float32BufferAttribute(m.attributes.position.array, 3));
        if (m.attributes.normal) g.setAttribute('normal', new THREE.Float32BufferAttribute(m.attributes.normal.array, 3));
        if (m.index) g.setIndex(new THREE.Uint32BufferAttribute(Uint32Array.from(m.index.array), 1));
        if (m.index && m.brep_faces?.length) {
          // de-index so each corner can carry its triangle's B-rep face id
          g = g.toNonIndexed();
          const nTri = g.attributes.position.count / 3, fid = new Float32Array(nTri * 3);
          let maxId = -1;
          m.brep_faces.forEach((f, k) => {
            for (let t = f.first; t <= f.last && t < nTri; t++) fid.fill(faceBase + k, t * 3, t * 3 + 3);
            maxId = k;
          });
          g.setAttribute('faceId', new THREE.BufferAttribute(fid, 1));
          faceBase += maxId + 1;
        }
        const color = m.color ? new THREE.Color(m.color[0], m.color[1], m.color[2]) : new THREE.Color(0x9aa4b0);
        group.add(new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color, metalness: 0.3, roughness: 0.55, side: THREE.DoubleSide })));
      }
      return group;
    }
    default: throw new Error(`Unsupported file type .${ext}`);
  }
}

function meshOf(geo) {
  // many exporters write zero normals: always recompute
  if (geo.attributes.normal) geo.deleteAttribute('normal');
  geo.computeVertexNormals();
  return new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: 0x9aa4b0, metalness: 0.3, roughness: 0.55, side: THREE.DoubleSide }));
}

// Bake an object hierarchy into a single non-indexed position-only geometry.
export function flatten(object) {
  object.updateMatrixWorld(true);
  const parts = [];
  object.traverse(o => {
    if (!o.isMesh || !o.geometry?.attributes?.position) return;
    let g = o.geometry.index ? o.geometry.toNonIndexed() : o.geometry.clone();
    for (const k of Object.keys(g.attributes)) if (k !== 'position' && k !== 'faceId') g.deleteAttribute(k);
    g.applyMatrix4(o.matrixWorld);
    parts.push(g);
  });
  if (!parts.length) throw new Error('No mesh data found in file');
  // keep B-rep face ids only when every part has them (mergeGeometries needs matching attributes)
  if (!parts.every(g => g.attributes.faceId)) for (const g of parts) g.deleteAttribute('faceId');
  const merged = parts.length === 1 ? parts[0] : mergeGeometries(parts, false);
  merged.computeVertexNormals();
  return merged;
}

export const UNIT_SCALE = { mm: 1, cm: 10, m: 1000, inch: 25.4 };

// Orient (Y-up → Z-up), scale, then normalise so bbox min = (0,0,0).
export function prepareGeometry(geo, { units = 'mm', upAxis = 'Z', rotation = [0, 0, 0] } = {}) {
  const g = geo.clone();
  const s = UNIT_SCALE[units] || 1;
  g.scale(s, s, s);
  if (upAxis === 'Y') g.rotateX(Math.PI / 2);
  if (rotation[0]) g.rotateX(rotation[0] * Math.PI / 180);
  if (rotation[1]) g.rotateY(rotation[1] * Math.PI / 180);
  if (rotation[2]) g.rotateZ(rotation[2] * Math.PI / 180);
  g.computeBoundingBox();
  const b = g.boundingBox;
  g.translate(-b.min.x, -b.min.y, -b.min.z);
  g.computeBoundingBox(); g.computeVertexNormals();
  return g;
}

export function geometryStats(g) {
  g.computeBoundingBox();
  const b = g.boundingBox;
  return {
    triangles: g.attributes.position.count / 3,
    min: [b.min.x, b.min.y, b.min.z], max: [b.max.x, b.max.y, b.max.z],
    size: [b.max.x - b.min.x, b.max.y - b.min.y, b.max.z - b.min.z],
  };
}
