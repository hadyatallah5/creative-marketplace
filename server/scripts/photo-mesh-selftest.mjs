/**
 * The photo mesh: the photo travels in vertex colours on a subdivided grid.
 *
 * Run: node scripts/photo-mesh-selftest.mjs
 */
import { buildPhotoMesh } from '../src/services/photoMesh.service.js';

let failures = 0;
const check = (name, ok, detail) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`);
  if (!ok) failures += 1;
};

// A 3x3 grid of pixels: red, green, blue bands, so a sample can be traced back to a pixel.
const w = 9;
const h = 9;
const data = Buffer.alloc(w * h * 3);
for (let y = 0; y < h; y += 1) {
  for (let x = 0; x < w; x += 1) {
    const i = (y * w + x) * 3;
    data[i] = x < 3 ? 255 : 0;
    data[i + 1] = x >= 3 && x < 6 ? 255 : 0;
    data[i + 2] = x >= 6 ? 255 : 0;
  }
}
const pixels = { width: w, height: h, channels: 3, data };
const bounds = { u0: 0, v0: 0, u1: 1, v1: 1 };

const doc = {
  units: 'cm',
  parts: [
    { name: 'back', type: 'box', box: { x: [0, 40], y: [0, 50], z: [0, 4] }, colour: '#808080', finish: 'fabric' },
    { name: 'caster', type: 'box', box: { x: [2, 6], y: [0, 4], z: [2, 6] }, colour: '#202020', finish: 'matte lacquer' },
  ],
};

const mesh = buildPhotoMesh(doc, pixels, bounds, { cellCm: 5 });
check('a photo mesh is built', mesh.buffer.length > 0, `${mesh.buffer.length} bytes`);
check('the visible faces are subdivided', mesh.triangles > 40, `${mesh.triangles} triangles`);
check('the photo carries the colour', mesh.photoTriangles > 0, `${mesh.photoTriangles} photo triangles`);

// Read the GLB back: COLOR_0 must exist, and the small caster must stay a plain quad.
const b = mesh.buffer;
let off = 12;
let json = null;
while (off < b.length) {
  const len = b.readUInt32LE(off);
  const type = b.readUInt32LE(off + 4);
  if (type === 0x4e4f534a) json = JSON.parse(b.subarray(off + 8, off + 8 + len).toString('utf8'));
  off += 8 + len;
}
const withColour = json.meshes[0].primitives.filter((p) => p.attributes.COLOR_0 !== undefined);
check('the photo primitive carries COLOR_0', withColour.length === 1, `${withColour.length} primitives with colour`);
check('there is a flat primitive too', json.meshes[0].primitives.length > withColour.length);
check('no texture is used', !json.images && !json.textures);

// The budget: a tiny cap must shrink the grid rather than blow up the file.
const tiny = buildPhotoMesh(doc, pixels, bounds, { cellCm: 1, maxTriangles: 60 });
check('the triangle budget is respected', tiny.triangles <= 60 || tiny.cellCm >= 24, `${tiny.triangles} triangles at ${tiny.cellCm}cm`);

console.log(failures === 0 ? 'photo-mesh self-test: all checks passed' : `photo-mesh self-test: ${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
