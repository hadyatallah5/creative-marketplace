/**
 * Parity check: the JS assembler against the Python prototype.
 *
 * For each parts document it reports the manifest the JS side produces (per-material
 * triangle counts, bounding box, warnings) so it can be compared with the manifest
 * printed by assemble_generic.py on the same input.
 *
 *   node scripts/parity-assembler.mjs parts1.json parts2.json ...
 */
import fs from 'node:fs';
import path from 'node:path';
import { assembleParts, writeGlb } from '../src/services/partsAssembler.js';

const inputs = process.argv.slice(2);
if (!inputs.length) {
  console.error('usage: node scripts/parity-assembler.mjs PARTS.json [...]');
  process.exit(2);
}

const outDir = process.env.PARITY_OUT || '/tmp/parity';
fs.mkdirSync(outDir, { recursive: true });

for (const input of inputs) {
  const src = JSON.parse(fs.readFileSync(input, 'utf8'));
  const built = assembleParts(src);

  const perMaterial = {};
  let triangles = 0;
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const [name, b] of built.buckets) {
    const tris = b.F.length;
    perMaterial[name] = tris;
    triangles += tris;
    for (const p of b.V) {
      for (let i = 0; i < 3; i += 1) {
        if (p[i] < min[i]) min[i] = p[i];
        if (p[i] > max[i]) max[i] = p[i];
      }
    }
  }

  const out = path.join(outDir, `${path.basename(input, '.json')}.glb`);
  const written = writeGlb(out, built);

  console.log(
    JSON.stringify({
      input,
      out,
      parts: built.counts.parts,
      boxes: built.counts.boxes,
      drawer_fronts: built.counts.drawerFronts,
      pulls: built.counts.pulls,
      triangles,
      triangles_written: written.triangles,
      bytes: written.bytes,
      materials: built.mats.map((m) => m.name),
      triangles_per_material: perMaterial,
      bbox: { min, max, size: [max[0] - min[0], max[1] - min[1], max[2] - min[2]] },
      plinths: built.plinths,
      warnings: built.warnings,
    })
  );
}
