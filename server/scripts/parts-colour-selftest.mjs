/**
 * A parts model must never be sent to the vertex-colour bake.
 *
 * The assembler writes one material per (colour, finish) pair and no COLOR_0, so the bake
 * has nothing to read and used to fail with "The GLB has no coloured triangles to bake",
 * which sent the file down the matte-material fallback and filled the log with a scary
 * line about a model that was already correct.
 *
 * Run: node scripts/parts-colour-selftest.mjs
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { assembleToGlb } from '../src/services/partsAssembler.js';
import { hasOwnMaterials, hasTextureImage } from '../src/services/glbTexture.service.js';
import { validateParts } from '../src/services/manualParts.service.js';

let failures = 0;
const check = (name, ok, detail) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`);
  if (!ok) failures += 1;
};

const parts = {
  units: 'cm',
  parts: [
    { name: 'seat', type: 'box', box: { x: [0, 50], y: [40, 48], z: [0, 50] }, colour: '#6b6f74', finish: 'fabric' },
    { name: 'base', type: 'box', box: { x: [0, 50], y: [0, 8], z: [0, 50] }, colour: '#c9ced4', finish: 'chrome' },
  ],
};

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'parts-colour-'));
const out = path.join(dir, 'parts.glb');
const built = assembleToGlb(validateParts(parts), out);
const glb = await fs.readFile(out);

check('the assembler writes a model', built.triangles > 0, `${built.triangles} triangles`);
check('a parts model is recognised as carrying its own materials', hasOwnMaterials(glb) === true);
check('a parts model has no texture image', hasTextureImage(glb) === false);

// Anything unreadable is not a parts model: the repair step then behaves as before.
check('a file that is not a GLB is not treated as a parts model', hasOwnMaterials(Buffer.from('not a glb')) === false);

// And the bake itself still refuses a parts model, which is exactly why the repair step
// must not call it: this is the error that used to reach the log.
let bakeError = null;
try {
  const { bakeVertexColorsToTexture } = await import('../src/services/glbTexture.service.js');
  bakeVertexColorsToTexture(glb);
} catch (err) {
  bakeError = err;
}
check('the bake still refuses a parts model', Boolean(bakeError), bakeError && bakeError.message);

console.log(failures === 0 ? 'parts-colour self-test: all checks passed' : `parts-colour self-test: ${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
