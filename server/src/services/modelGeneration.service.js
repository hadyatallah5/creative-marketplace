/**
 * Image-to-3D generation.
 *
 * Provider: the public Hugging Face Space `TencentARC/InstantMesh` (Gradio 5, ZeroGPU).
 * Three calls: /preprocess cuts the object out of its background, /generate_mvs makes
 * six sparse views, /make3d reconstructs a textured mesh and returns it as .glb.
 *
 * Why not microsoft/TRELLIS.2: that Space asks ZeroGPU for a 240s GPU task, which
 * becomes a 360s request and is rejected for free Hugging Face accounts ("The
 * requested GPU duration (360s) is larger than the maximum allowed ... Subscribe to
 * Hugging Face PRO"). Only a PRO account can call it. Every GPU call here is 60s, so
 * a free account can run the whole pipeline inside its daily GPU allowance.
 *
 * A Hugging Face token is still required: ZeroGPU meters every caller by daily GPU
 * seconds (unauthenticated 2 min/day, free account 5 min/day, PRO 40 min/day), and
 * unauthenticated calls from a shared IP usually hit the limit immediately.
 * Set HF_TOKEN in the environment. Without it the job fails fast with a clear message
 * and the seller can still upload a .glb from the dashboard.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client, handle_file } from '@gradio/client';
import Product from '../models/Product.js';
import { saveBuffer, findFileByName, openDownloadStreamByName, deleteByName } from '../storage/gridfs.js';
import {
  bakeVertexColorsToTexture,
  ensureDisplayableMaterial,
  hasTextureImage,
} from './glbTexture.service.js';
import { compressGlb } from './glbCompress.service.js';

const SPACE_ID = process.env.HF_SPACE_ID || 'TencentARC/InstantMesh';
const TIMEOUT_MS = Number(process.env.MODEL_GENERATION_TIMEOUT_MS || 300000);
const MAX_ERROR_LENGTH = 300;

// Defaults from the Space's own UI.
const DEFAULTS = {
 removeBackground: true,
 sampleSteps: 75,
 sampleSeed: 42,
};

function withTimeout(promise, label) {
 let timer;
 const timeout = new Promise((_, reject) => {
 timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(TIMEOUT_MS / 1000)}s`)), TIMEOUT_MS);
 });
 return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function downloadBuffer(url) {
 const res = await fetch(url);
 if (!res.ok) throw new Error(`Could not download generated file (${res.status})`);
 const buffer = Buffer.from(await res.arrayBuffer());
 if (buffer.length < 1000) throw new Error('Generated file looks empty');
 return buffer;
}

// The provider needs a real file on disk, so the stored image is written to a temp
// file for the duration of the call and removed afterwards.
async function storedFileToTemp(filename, destination) {
 const file = await findFileByName(filename);
 if (!file) throw new Error(`Stored file not found: ${filename}`);
 const chunks = [];
 for await (const chunk of openDownloadStreamByName(filename)) chunks.push(chunk);
 await fs.writeFile(destination, Buffer.concat(chunks));
 return destination;
}

// Gradio hands file outputs back as { url } (or { path } on a shared volume); the next
// step takes the previous step's file, so fetch it into the temp dir first.
async function stageFile(output, destination) {
 if (!output) throw new Error('The Space returned no file for a pipeline step');
 if (output.url) {
 await fs.writeFile(destination, await downloadBuffer(output.url));
 return destination;
 }
 if (output.path) {
 await fs.copyFile(output.path, destination);
 return destination;
 }
 throw new Error('The Space returned an unreadable file reference');
}

/**
 * Turn a product photo into a GLB.
 *
 * @param {{ imageUrl: string, productId: string }} input
 * imageUrl is the root-relative path stored on the product, e.g. /uploads/1712-1.png
 * @returns {Promise<{ modelUrl: string, modelUrlIos: string | null }>}
 */
export async function generateModelFromImage({ imageUrl, productId }) {
 if (!process.env.HF_TOKEN) {
 throw new Error(
 'HF_TOKEN is not set, so the 3D Space cannot be called (ZeroGPU needs an ' +
 'authenticated token). Add HF_TOKEN to the environment, or upload a .glb from the dashboard.'
 );
 }

 const imageFilename = path.basename(imageUrl);
 const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'creative-'));
 const imagePath = await storedFileToTemp(imageFilename, path.join(tempDir, imageFilename));

 const app = await withTimeout(Client.connect(SPACE_ID, { token: process.env.HF_TOKEN }), 'Connecting to the Space');

 // 1. Cut the object out of its background (CPU step).
 const pre = await withTimeout(
 app.predict('/preprocess', [handle_file(imagePath), DEFAULTS.removeBackground]),
 'Background removal'
 );
 const cutoutPath = await stageFile(pre?.data?.[0], path.join(tempDir, 'cutout.png'));

 // 2. Six sparse views of the object.
 const mvs = await withTimeout(
 app.predict('/generate_mvs', [handle_file(cutoutPath), DEFAULTS.sampleSteps, DEFAULTS.sampleSeed]),
 'Multi-view generation'
 );
 const viewsPath = await stageFile(mvs?.data?.[0], path.join(tempDir, 'views.png'));

 // 3. Reconstruct the mesh. Returns [obj, glb]; the GLB is the one AR uses.
 const mesh = await withTimeout(app.predict('/make3d', [handle_file(viewsPath)]), 'Mesh reconstruction');
 const outputs = mesh?.data || [];
 const glb = outputs[1] || outputs[0];
 if (!glb?.url && !glb?.path) throw new Error('The Space returned no GLB file');

 // The Space exports vertex colours only, which phone AR viewers ignore (they show a
 // white model). Bake those colours into an embedded texture so AR shows real colour.
 // The bake re-emits the mesh with per-triangle vertices (so each triangle can own its
 // UVs) and encodes the linear COLOR_0 values into an sRGB PNG, so the result matches
 // what the vertex-coloured mesh looked like in the browser.
 const rawGlb = await downloadBuffer(glb.url);
 let storedGlb = rawGlb;
 if (hasTextureImage(rawGlb)) {
 console.log(`[model-generation] product ${productId}: provider returned a textured GLB, keeping it`);
 } else {
 try {
 storedGlb = bakeVertexColorsToTexture(rawGlb, {
 textureSize: Number(process.env.GLB_TEXTURE_SIZE || 2048),
      // 0 = keep every triangle the provider produced. Decimating to 30k threw away
      // exactly the drawer lines and panel edges the product page needs. Draco takes
      // the resulting file back down to a few MB.
      targetTriangles: Number(process.env.GLB_TARGET_TRIANGLES || 0),
 });
 console.log(
 `[model-generation] product ${productId}: baked vertex colours into a ${Math.round(storedGlb.length / 1024)}KB textured GLB`
 );
 } catch (err) {
 // Never store a bare POSITION+COLOR_0 mesh. With no material the viewer applies
 // glTF's defaults - metallicFactor 1, roughnessFactor 1 - and a black product
 // renders as flat black metal. Keep the colours, add a matte material.
 console.error(
 `[model-generation] product ${productId}: could not bake vertex colours (${err.message}); storing it with a matte material`
 );
 storedGlb = ensureDisplayableMaterial(rawGlb);
 }
 }

 // Draco keeps a high-detail mesh small enough to open on a phone. The texture is
 // untouched and the call falls back to the uncompressed buffer on any failure.
 storedGlb = await compressGlb(storedGlb, { label: `product ${productId}` });

 // Store it in GridFS under a stable name, replacing any earlier revision.
 const modelFilename = `${productId}.glb`;
 await deleteByName(modelFilename);
 await saveBuffer(storedGlb, {
 filename: modelFilename,
 contentType: 'model/gltf-binary',
 });

 await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});

 // iOS Quick Look needs no USDZ: model-viewer generates one from the GLB on the fly.
 return { modelUrl: `/uploads/${modelFilename}`, modelUrlIos: null };
}

/**
 * Fire-and-forget job: marks the product processing, calls the provider, stores the
 * result. Never throws - failures land on the product as modelStatus 'failed' so the
 * buyer's page can show a disabled AR button instead of a broken one.
 */
export function enqueueModelGeneration(productId) {
 setImmediate(async () => {
 try {
 const product = await Product.findByIdAndUpdate(
 productId,
 { modelStatus: 'processing', modelError: null },
 { new: true }
 );
 if (!product) return;

 const result = await generateModelFromImage({
 imageUrl: product.imageUrl,
 productId: String(product._id),
 });

 await Product.findByIdAndUpdate(productId, {
 modelUrl: result.modelUrl,
 modelUrlIos: result.modelUrlIos ?? null,
 modelStatus: 'ready',
 modelError: null,
 });
 console.log(`[model-generation] product ${productId} ready: ${result.modelUrl}`);
 } catch (err) {
 await Product.findByIdAndUpdate(productId, {
 modelStatus: 'failed',
 modelError: String(err.message || err).slice(0, MAX_ERROR_LENGTH),
 });
 console.warn(`[model-generation] product ${productId} failed: ${err.message}`);
 }
 });
}
