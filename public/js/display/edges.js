// CAD-style edge rendering: constant-pixel-width feature edges + view-dependent silhouettes.
//
// Units: line widths are given in CSS px. LineMaterial works in drawing-buffer pixels
// (offset / resolution.y), so setEdgeResolution(group, bufW, bufH, pixelRatio) sets
// resolution = drawing-buffer size and linewidth = cssWidth * pixelRatio.
// If pixelRatio is omitted it is 1 (i.e. widths are then buffer px).
//
// Depth: lines are depth tested + written, renderOrder 1. A small clip-space depth bias
// (clip.z -= DEPTH_BIAS * clip.w, i.e. ~NDC) pulls the lines toward the camera in the
// vertex shader on top of the mesh's polygonOffset, so line quads that dip into grazing
// faces (or sit exactly on a silhouette) don't z-fight. Silhouette fragments are the
// most prone to it, so they get a larger bias.
import * as THREE from 'three';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';

const FEATURE_BIAS = 4e-5;
const SILHOUETTE_BIAS = 1.2e-4;

function patchMaterial(mat, { silhouette, bias }) {
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.depthBias = { value: bias };
    let vs = shader.vertexShader;
    vs = vs.replace('uniform float linewidth;', 'uniform float linewidth;\nuniform float depthBias;' +
      (silhouette ? '\nattribute vec3 instanceN1;\nattribute vec3 instanceN2;\nvarying float vSil;' : ''));
    if (silhouette) {
      // Hook right after start/end are in view space (before near-plane trimming).
      vs = vs.replace('#ifdef USE_DASH\n\n\t\t\t\tfloat lineDistanceStart', `
			bool orthoCam = ( projectionMatrix[ 2 ][ 3 ] == 0.0 );
			vec3 silMid = 0.5 * ( start.xyz + end.xyz );
			vec3 silView = orthoCam ? vec3( 0.0, 0.0, 1.0 ) : -normalize( silMid );
			float silD1 = dot( normalize( normalMatrix * instanceN1 ), silView );
			float silD2 = dot( normalize( normalMatrix * instanceN2 ), silView );
			bool isSil = ( silD1 * silD2 ) <= 0.0;
			#ifdef USE_DASH

				float lineDistanceStart`);
      if (!vs.includes('isSil')) throw new Error('edges.js: LineMaterial shader hook (start/end) not found');
      vs = vs.replace('gl_Position = clip;', `clip.z -= depthBias * clip.w;
			gl_Position = isSil ? clip : vec4( 2.0, 2.0, 2.0, 1.0 );`);
    } else {
      vs = vs.replace('gl_Position = clip;', 'clip.z -= depthBias * clip.w;\n\t\t\tgl_Position = clip;');
    }
    if (!vs.includes('depthBias * clip.w')) throw new Error('edges.js: LineMaterial shader hook (gl_Position) not found');
    shader.vertexShader = vs;
  };
  mat.customProgramCacheKey = () => (silhouette ? 'cadedge-sil' : 'cadedge-feat') + bias;
}

function makeMaterial(color, width, opts) {
  const mat = new LineMaterial({ color, linewidth: width, worldUnits: false, transparent: false, depthTest: true, depthWrite: true, alphaToCoverage: false });
  mat.userData.cssWidth = width;
  patchMaterial(mat, opts);
  return mat;
}

export function createCadEdges(data, { color = 0x1b1d21, width = 1.4, silhouetteWidth = 1.6 } = {}) {
  const group = new THREE.Group();
  group.name = 'cadEdges';

  if (data && data.edges && data.edges.length >= 6) {
    const g = new LineSegmentsGeometry();
    g.setPositions(data.edges);
    const m = new LineSegments2(g, makeMaterial(color, width, { silhouette: false, bias: FEATURE_BIAS }));
    m.name = 'featureEdges';
    m.renderOrder = 1;
    group.add(m);
  }

  const s = data && data.silhouettes;
  if (s && s.positions && s.positions.length >= 6) {
    const g = new LineSegmentsGeometry();
    g.setPositions(s.positions);
    g.setAttribute('instanceN1', new THREE.InstancedBufferAttribute(s.n1, 3, false, 1));
    g.setAttribute('instanceN2', new THREE.InstancedBufferAttribute(s.n2, 3, false, 1));
    const m = new LineSegments2(g, makeMaterial(color, silhouetteWidth, { silhouette: true, bias: SILHOUETTE_BIAS }));
    m.name = 'silhouetteEdges';
    m.renderOrder = 1;
    group.add(m);
  }
  return group;
}

// width/height: drawing-buffer size (CSS px * pixelRatio); pixelRatio scales the CSS line widths.
export function setEdgeResolution(group, width, height, pixelRatio = 1) {
  group.traverse((o) => {
    const m = o.material;
    if (m && m.isLineMaterial) {
      m.resolution.set(width, height);
      m.linewidth = (m.userData.cssWidth || 1) * pixelRatio;
    }
  });
}

export function setEdgeColor(group, color) {
  group.traverse((o) => { if (o.material && o.material.isLineMaterial) o.material.color.set(color); });
}

export function disposeCadEdges(group) {
  group.traverse((o) => {
    if (o.geometry) o.geometry.dispose();
    if (o.material) o.material.dispose();
  });
  group.clear();
}
