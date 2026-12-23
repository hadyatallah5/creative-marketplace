/**
 * Image-to-3D generation.
 *
 * Provider: the public Hugging Face Space `tencent/Hunyuan3D-2` (Gradio 4.44, ZeroGPU).
 * One call does everything: /generation_all takes the product photo, cuts the object
 * out of its background, builds the mesh and bakes a texture, returning a textured
 * .glb plus an untextured one.
 *
 * Why not microsoft/TRELLIS.2: that Space asks ZeroGPU for a 240s task, which becomes
 * a 360s GPU request and is rejected for free Hugging Face accounts ("The requested
 * GPU duration (360s) is larger than the maximum allowed... Subscribe to PRO"). Its
 * per-task durations only fit a PRO account. Hunyuan3D-2 asks for 90s per task, which
 * a free account can run, and its output is a textured GLB model-viewer can display.
 *
 * A free Hugging Face token is still required: ZeroGPU meters every caller by daily
 * GPU seconds (unauthenticated 2 min/day, free account 5 min/day, PRO 40 min/day), and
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

const SPACE_ID = process.env.HF_SPACE_ID || 'tencent/Hunyuan3D-2';
const TIMEOUT_MS = Number(process.env.MODEL_GENERATION_TIMEOUT_MS || 300000);
const MAX_ERROR_LENGTH = 300;

// Defaults from the Space's own UI. octree_resolution 256 / steps 30 keep the run
// inside the Space's 90s GPU task, which is what a free ZeroGPU quota can afford.
const DEFAULTS = {
 caption: null,
 steps: 30,
 guidanceScale: 5,
 seed: 1234,
 octreeResolution: 256,
 removeBackground: true,
 numChunks: 8000,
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

 const prediction = await withTimeout(
 app.predict('/generation_all', [
 DEFAULTS.caption,
 handle_file(imagePath),
 null, // mv_image_front
 null, // mv_image_back
 null, // mv_image_left
 null, // mv_image_right
 DEFAULTS.steps,
 DEFAULTS.guidanceScale,
 DEFAULTS.seed,
 DEFAULTS.octreeResolution,
 DEFAULTS.removeBackground,
 DEFAULTS.numChunks,
 false, // randomize_seed
 ]),
 'GLB generation'
 );

 // Returns: [untextured file, textured file, viewer html, stats, seed].
 // Prefer the textured GLB; fall back to the plain mesh if texturing failed.
 const outputs = prediction?.data || [];
 const candidates = outputs.filter((item) => item && typeof item === 'object' && item.url);
 const file = candidates[1] || candidates[0];
 if (!file?.url) throw new Error('The Space returned no GLB file');

 // Store it in GridFS under a stable name, replacing any earlier revision.
 const modelFilename = `${productId}.glb`;
 await deleteByName(modelFilename);
 await saveBuffer(await downloadBuffer(file.url), {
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
