// electron-builder drops every "examples" folder inside node_modules, but Three.js keeps its
// loaders/controls in three/examples/jsm. Copy them to vendor/three-addons for packaging.
import fs from 'node:fs';
const src = new URL('../node_modules/three/examples/jsm/', import.meta.url);
const dst = new URL('../vendor/three-addons/', import.meta.url);
fs.rmSync(dst, { recursive: true, force: true });
fs.cpSync(src, dst, { recursive: true });
console.log('copied three/examples/jsm -> vendor/three-addons');
