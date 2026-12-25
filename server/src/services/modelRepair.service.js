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
 * It also covers compression: a stored GLB that is textured but not Draco-compressed is
 * compressed in place, which is how models written before Draco existed shrink without a
 * new generation. modelBakedAt and modelCompressedAt record what has been done, so a
 * product is never touched twice. Set MODEL_REPAIR_ON_BOOT=false to skip it.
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
  hasOwnMaterials,
  hasTextureImage,
  isDracoCompressed,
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
  const textured = hasTextureImage(original);

  if (textured && isDracoCompressed(original)) {
    // Nothing left to do for this file.
    product.modelBakedAt = product.modelBakedAt || new Date();
    product.modelCompressedAt = new Date();
    await product.save();
    return 'already-done';
  }

  let next = original;
  if (!textured && hasOwnMaterials(original)) {
    // A parts-built model: the assembler wrote one material per part and there are no
    // vertex colours. Baking it would throw for a file that is already right, so it is
    // left exactly as it is - only the compression below applies.
    console.log(
      `[model-repair] ${product.id} "${product.name}": parts model with its own materials, no bake needed`
    );
    product.modelBakedAt = new Date();
  } else if (!textured) {
    try {
      next = bakeVertexColorsToTexture(original, {
        textureSize: Number(process.env.GLB_TEXTURE_SIZE || 2048),
        targetTriangles: Number(process.env.GLB_TARGET_TRIANGLES || 0),
      });
    } catch (err) {
      console.error(`[model-repair] ${product.id}: bake failed (${err.message}); using a matte material`);
      next = ensureDisplayableMaterial(original);
    }
    product.modelBakedAt = new Date();
  }

  // Draco on top: the geometry shrinks several times over and the page and phone AR
  // both still open it (Scene Viewer understands Draco; it does not understand meshopt).
  next = await compressGlb(next, { label: `repair ${product.id}` });
  product.modelCompressedAt = new Date();

  // Write the repaired file first and drop the old revisions after, so a failed write
  // can never leave the product with no model.
  const saved = await saveBuffer(next, { filename, contentType: 'model/gltf-binary' });
  await deleteOlderRevisions(filename, saved.id);
  await product.save();
  console.log(
    `[model-repair] ${product.id} "${product.name}": ${Math.round(original.length / 1024)}KB -> ${Math.round(next.length / 1024)}KB`
  );
  return 'repaired';
}

export async function repairStoredModels() {
  if (process.env.MODEL_REPAIR_ON_BOOT === 'false') return;
  const products = await Product.find({
    modelUrl: /^\/uploads\//,
    $or: [{ modelBakedAt: null }, { modelCompressedAt: null }],
  }).limit(LIMIT);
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
