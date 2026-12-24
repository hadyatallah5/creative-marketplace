/**
 * Repair models that were stored before the texture bake worked.
 *
 * Until 24 Dec 2026 the bake threw on any mesh with more than ~65k triangles ("Too many
 * triangles for a 1024px atlas"), the error was swallowed, and the raw provider GLB was
 * stored instead. That file has POSITION + COLOR_0 and no material, so the viewer applied
 * glTF's defaults (metallic 1, roughness 1) and every product rendered as flat, dark
 * metal. The stored GLBs still carry their vertex colours, so they can be fixed in place
 * - no new generation and no Hugging Face quota needed.
 *
 * Runs once after the server starts, a few products per boot, and records modelBakedAt so
 * a repaired product is never touched again. Set MODEL_REPAIR_ON_BOOT=false to skip it.
 */
import Product from '../models/Product.js';
import {
  deleteOlderRevisions,
  findFileByName,
  openDownloadStreamByName,
  saveBuffer,
} from '../storage/gridfs.js';
import {
  bakeVertexColorsToTexture,
  ensureDisplayableMaterial,
  hasTextureImage,
} from './glbTexture.service.js';
import { compressGlb } from './glbCompress.service.js';

const LIMIT = Number(process.env.MODEL_REPAIR_LIMIT || 10);

async function readStored(filename) {
  const chunks = [];
  for await (const chunk of openDownloadStreamByName(filename)) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function repairOne(product) {
  const filename = product.modelUrl.split('/').pop();
  if (!(await findFileByName(filename))) {
    // A sample asset shipped with the code (/static/...), not a stored upload.
    return 'missing';
  }

  const original = await readStored(filename);
  if (hasTextureImage(original)) {
    // Already textured - possibly by an older bake. Nothing to do, just remember it.
    product.modelBakedAt = new Date();
    await product.save();
    return 'already-textured';
  }

  let repaired;
  try {
    repaired = bakeVertexColorsToTexture(original, {
      textureSize: Number(process.env.GLB_TEXTURE_SIZE || 2048),
      targetTriangles: Number(process.env.GLB_TARGET_TRIANGLES || 0),
    });
  } catch (err) {
    console.error(`[model-repair] ${product.id}: bake failed (${err.message}); using a matte material`);
    repaired = ensureDisplayableMaterial(original);
  }
  repaired = await compressGlb(repaired, { label: `repair ${product.id}` });

  // Write the repaired file first and drop the old revisions after, so a failed write
  // can never leave the product with no model.
  const saved = await saveBuffer(repaired, { filename, contentType: 'model/gltf-binary' });
  await deleteOlderRevisions(filename, saved.id);
  product.modelBakedAt = new Date();
  await product.save();
  console.log(
    `[model-repair] ${product.id} "${product.name}": ${Math.round(original.length / 1024)}KB -> ${Math.round(repaired.length / 1024)}KB`
  );
  return 'repaired';
}

export async function repairStoredModels() {
  if (process.env.MODEL_REPAIR_ON_BOOT === 'false') return;
  const products = await Product.find({ modelUrl: /^\/uploads\//, modelBakedAt: null }).limit(LIMIT);
  if (products.length === 0) return;
  console.log(`[model-repair] checking ${products.length} stored model(s)`);
  for (const product of products) {
    try {
      await repairOne(product);
    } catch (err) {
      console.error(`[model-repair] ${product.id} failed: ${err.message}`);
    }
  }
}
