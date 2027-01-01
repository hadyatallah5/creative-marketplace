/**
 * Keep the stored model's own units equal to the product's real size.
 *
 * Every AR viewer except the one we build ourselves reads the .glb and nothing else: iOS
 * Quick Look and Android's Scene Viewer render the file's units. So the size has to live in
 * the file, not only in our page. This reads the model that is stored for a product, bakes
 * the real size into it, and stores the result as the product's current model.
 *
 * It is called from every place a model enters or changes:
 *   - a model uploaded with a new product,
 *   - a model uploaded to replace an existing one,
 *   - a model the generator just built,
 *   - a change to the dimensions of a product that already has a model.
 *
 * Re-baking is safe: the scale is measured from the model as it is now, so changing a
 * dimension twice scales from the current size instead of compounding.
 *
 * Fail-safe by design: if anything goes wrong the product keeps the model it had, because a
 * model at the wrong size is still a working model and a missing one is not.
 */
import Product from '../models/Product.js';
import { openDownloadStreamByName, saveModelVersioned, deleteByName } from '../storage/gridfs.js';
import { bakeRealSize } from './glbScale.service.js';

async function readStored(filename) {
  const chunks = [];
  for await (const chunk of openDownloadStreamByName(filename)) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function dimensionsOf(product) {
  return { widthCm: product.widthCm, heightCm: product.heightCm, depthCm: product.depthCm };
}

/**
 * Bake the product's real size into the model it already has.
 *
 * @param {object} product a mongoose product document, saved by this function when it changes
 * @returns {Promise<{applied: boolean, factor?: number, size?: object, reason?: string}>}
 */
export async function bakeStoredModel(product) {
  if (!product?.modelUrl) return { applied: false, reason: 'no model' };
  if (!product.widthCm && !product.heightCm && !product.depthCm) {
    return { applied: false, reason: 'no dimensions' };
  }

  const previousFilename = String(product.modelUrl).split('/').pop();
  try {
    const buffer = await readStored(previousFilename);
    const result = bakeRealSize(buffer, dimensionsOf(product));
    if (!result.applied) {
      console.log(`[real-size] product ${product._id}: left the model alone (${result.reason})`);
      return result;
    }

    const { filename } = await saveModelVersioned(result.glb, { productId: String(product._id) });
    product.modelUrl = `/uploads/${filename}`;
    await product.save();
    // The file the product pointed at a moment ago. saveModelVersioned only knows the
    // content-hashed names, so an upload's own filename is removed here.
    if (previousFilename && previousFilename !== filename) {
      await deleteByName(previousFilename).catch(() => {});
    }
    console.log(
      `[real-size] product ${product._id}: model scaled by ${result.factor.toFixed(4)} to ` +
        `${(result.size.x * 100).toFixed(1)} x ${(result.size.y * 100).toFixed(1)} x ` +
        `${(result.size.z * 100).toFixed(1)} cm`
    );
    return result;
  } catch (err) {
    console.warn(`[real-size] product ${product._id}: could not bake the size (${err.message})`);
    return { applied: false, reason: String(err.message || err).slice(0, 200) };
  }
}

/** The same thing by id, for call sites that only hold the id. */
export async function bakeStoredModelById(productId) {
  const product = await Product.findById(productId);
  if (!product) return { applied: false, reason: 'product not found' };
  return bakeStoredModel(product);
}
