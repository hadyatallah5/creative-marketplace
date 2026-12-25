import fs from 'node:fs/promises';
import { projectPhotoOntoParts } from '../src/services/glbTexture.service.js';
import { parseGlbLite } from './_glbpeek.mjs';
const glb = await fs.readFile('/workspace/creative/parent-chair.glb');
const photo = await fs.readFile('/tmp/chair3.jpg');
const out = projectPhotoOntoParts(glb, photo, { mimeType: 'image/jpeg' });
await fs.writeFile('/tmp/chair-projected.glb', out);
console.log('in', glb.length, 'out', out.length);
console.log(JSON.stringify(parseGlbLite(out).summary, null, 1));
