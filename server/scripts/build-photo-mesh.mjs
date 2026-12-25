/** Build one photo mesh from a parts JSON and a photo. Dev tool, not part of the API. */
import fs from 'node:fs/promises';
import { photoPixels, photoObjectBounds } from '../src/services/photoPrep.service.js';
import { buildPhotoMesh } from '../src/services/photoMesh.service.js';

const [partsPath, photoPath, outPath, cellArg] = process.argv.slice(2);
const doc = JSON.parse(await fs.readFile(partsPath, 'utf8'));
const photo = await fs.readFile(photoPath);
const bounds = await photoObjectBounds(photo);
const pixels = await photoPixels(photo, 1400);
const mesh = buildPhotoMesh(doc, pixels, bounds, { cellCm: Number(cellArg || 2), maxTriangles: 20000 });
await fs.writeFile(outPath, mesh.buffer);
console.log(JSON.stringify({
  out: outPath, bytes: mesh.buffer.length, triangles: mesh.triangles,
  photoTriangles: mesh.photoTriangles, cellCm: Number(mesh.cellCm.toFixed(2)),
  parts: doc.parts.length, bounds,
}));
