/**
 * Build a model from a parts list a human wrote, through exactly the same assembler and
 * the same storage as the automated path.
 *
 * This exists for the moment the free pool refuses while a seller is standing in front of
 * their committee. Only the description needs a model; the assembly does not. A person who
 * can read the photo can therefore finish the build in under a minute, and the product ends
 * up indistinguishable from an automated one - same GLB, same storage, same viewer.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Product from '../models/Product.js';
import { saveModelVersioned } from '../storage/gridfs.js';
import { assembleToGlb } from './partsAssembler.js';
import { compressGlb } from './glbCompress.service.js';
import { projectPhotoOntoParts } from './glbTexture.service.js';
import { buildPhotoMesh } from './photoMesh.service.js';
import { photoObjectBounds, photoPixels } from './photoPrep.service.js';
import { openDownloadStreamByName } from '../storage/gridfs.js';

export class PartsValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PartsValidationError';
  }
}

/** The same shape the vision model returns, checked before it reaches the assembler. */
export function validateParts(input) {
  let doc = input;
  if (typeof doc === 'string') {
    try {
      doc = JSON.parse(doc);
    } catch (err) {
      throw new PartsValidationError(`That is not valid JSON: ${err.message}`);
    }
  }
  if (!doc || typeof doc !== 'object') throw new PartsValidationError('The parts JSON must be an object');
  if (!Array.isArray(doc.parts) || doc.parts.length === 0) {
    throw new PartsValidationError('The parts JSON needs a non-empty "parts" array');
  }
  if (doc.parts.length > 200) throw new PartsValidationError('That is more than 200 parts; check the list');

  doc.parts.forEach((part, index) => {
    const where = `part ${index + 1}${part && part.name ? ` (${part.name})` : ''}`;
    if (!part || typeof part !== 'object') throw new PartsValidationError(`${where} is not an object`);
    if (!part.name) throw new PartsValidationError(`${where} has no name`);
    if (!part.box || typeof part.box !== 'object') throw new PartsValidationError(`${where} has no box`);
    for (const axis of ['x', 'y', 'z']) {
      const range = part.box[axis];
      if (
        !Array.isArray(range) ||
        range.length !== 2 ||
        range.some((n) => typeof n !== 'number' || !Number.isFinite(n))
      ) {
        throw new PartsValidationError(`${where} needs box.${axis} as two numbers, like [0, 40]`);
      }
      if (range[1] < range[0]) throw new PartsValidationError(`${where} has box.${axis} backwards: [${range}]`);
    }
  });

  return doc;
}

/**
 * @returns {Promise<{manifest: object, product: object}>}
 */
export async function buildModelFromParts({ productId, parts }) {
  const doc = validateParts(parts);

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'creative-manual-'));
  const outPath = path.join(tempDir, `${productId}-manual.glb`);
  let manifest;
  let modelFilename = null;
  try {
    // With the photo path on, the model is built with the photo in vertex colours: the
    // visible faces are cut into a grid and each corner samples the photo. It replaces the
    // plain assembler output entirely, so there is one code path to trust, not two.
    let glb = null;
    if ((process.env.MODEL_PHOTO_PROJECT || 'off').toLowerCase() === 'on') {
      try {
        const product = await Product.findById(productId).select('imageUrl').lean();
        const filename = product?.imageUrl ? path.basename(product.imageUrl) : null;
        if (filename) {
          const chunks = [];
          for await (const chunk of openDownloadStreamByName(filename)) chunks.push(chunk);
          const photo = Buffer.concat(chunks);
          const bounds = await photoObjectBounds(photo);
          const pixels = await photoPixels(photo, 1400);
          if (bounds && pixels) {
            const mesh = buildPhotoMesh(doc, pixels, bounds, {
              cellCm: Number(process.env.MODEL_PHOTO_CELL_CM || 2),
              maxTriangles: Number(process.env.MODEL_PHOTO_MAX_TRIANGLES || 20000),
            });
            glb = mesh.buffer;
            manifest = { parts: doc.parts.length, triangles: mesh.triangles, photoProjected: true };
          }
        }
      } catch (err) {
        console.warn(`[model-manual] product ${productId}: photo mesh skipped (${err.message})`);
      }
    }
    if (!glb) {
      manifest = assembleToGlb(doc, outPath);
      glb = await fs.readFile(outPath);
    }
    // Wear the photo: the parts give the planes, the seller's own photo gives the colour.
    // A box model alone never looks like a mesh chair; the same boxes wearing the photo do.
    try {
      if (manifest.photoProjected) throw new Error('already wearing the photo');
      if ((process.env.MODEL_PHOTO_PROJECT || 'off').toLowerCase() === 'off') throw new Error('photo projection off');
      const product = await Product.findById(productId).select('imageUrl').lean();
      const filename = product?.imageUrl ? path.basename(product.imageUrl) : null;
      if (filename) {
        const chunks = [];
        for await (const chunk of openDownloadStreamByName(filename)) chunks.push(chunk);
        const photo = Buffer.concat(chunks);
        const mimeType = /\.png$/i.test(filename) ? 'image/png' : 'image/jpeg';
        const bounds = await photoObjectBounds(photo);
        const projected = projectPhotoOntoParts(glb, photo, { mimeType, bounds });
        if (projected && projected !== glb) {
          glb = projected;
          manifest.photoProjected = true;
        }
      }
    } catch (err) {
      console.warn(`[model-manual] product ${productId}: photo projection skipped (${err.message})`);
    }
    // A photo-projected model is served uncompressed: Draco rewrites the attributes and
    // the texture stops rendering in the viewer, and these models are small (a few hundred
    // KB) because they are boxes, so there is nothing worth compressing.
    if (!manifest.photoProjected) {
      glb = await compressGlb(glb, { label: `manual build ${productId}` });
    }
    // A content-hashed name: every build gets its own URL, so a phone that loaded the
    // previous model cannot keep showing it.
    const saved = await saveModelVersioned(glb, { productId });
    modelFilename = saved.filename;
    manifest.bytes = glb.length;
    manifest.modelFilename = modelFilename;
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }

  // A human build is the answer, not a race: it replaces whatever the queue was doing.
  const product = await Product.findByIdAndUpdate(
    productId,
    {
      modelUrl: `/uploads/${modelFilename}`,
      modelUrlIos: null,
      modelStatus: 'ready',
      modelError: null,
      parts: doc,
      modelSource: 'manual',
      modelClaimId: null,
      modelClaimAt: null,
      modelNextAttemptAt: null,
      modelWaitUntil: null,
    },
    { new: true }
  );

  console.log(
    `[model-manual] product ${productId}: built ${manifest.parts} parts (${manifest.triangles} triangles, ` +
      `${Math.round((manifest.bytes || 0) / 1024)}KB) from a parts list written by hand`
  );
  return { manifest, product };
}
