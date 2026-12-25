import fs from 'node:fs/promises';
import { transcodeWebpTextures, hasWebpTextures } from './src/services/glbWebp.service.js';
import { compressGlb } from './src/services/glbCompress.service.js';
import { hasTextureImage } from './src/services/glbTexture.service.js';

for (const file of ['/downloads/desk_trellis2-bc0b1c52.glb', '/downloads/chair_trellis2-8d3c750b.glb']) {
  const raw = await fs.readFile(file);
  const { glb: transcoded, converted } = await transcodeWebpTextures(raw, { label: file });
  const stored = await compressGlb(transcoded, { label: file });
  const out = `/downloads/trellis-store-${file.split('/').pop().replace('_trellis2-', '-').replace('.glb', '')}.glb`;
  await fs.writeFile(out, stored);
  console.log(`${file.split('/').pop()}: ${Math.round(raw.length/1024)}KB webp=${await hasWebpTextures(raw)} -> transcoded ${Math.round(transcoded.length/1024)}KB (${converted} textures) -> stored ${Math.round(stored.length/1024)}KB webp=${await hasWebpTextures(stored)} textured=${hasTextureImage(stored)}`);
  console.log(`  wrote ${out}`);
}
