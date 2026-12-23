/**
 * Image-to-3D generation.
 *
 * Provider: the public Hugging Face Space `microsoft/TRELLIS.2` (MIT, Gradio 6, ZeroGPU).
 * The Space exposes two public API endpoints we use:
 *   /preprocess_image  image -> image with the background removed (calls briaai/BRIA-RMBG-2.0)
 *   /generate_glb      image -> a .glb file (runs on ZeroGPU, @spaces.GPU(duration=240))
 *
 * A free Hugging Face token is required: ZeroGPU meters every caller by daily GPU
 * seconds (unauthenticated 2 min/day, free account 5 min/day, PRO 40 min/day), and
 * unauthenticated calls from a shared IP usually hit the limit immediately.
 * Set HF_TOKEN in server/.env. Without it the job fails fast with a clear message and
 * the seller can still upload a .glb from the dashboard.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client, handle_file } from '@gradio/client';
import Product from '../models/Product.js';
import { saveBuffer, findFileByName, openDownloadStreamByName, deleteByName } from '../storage/gridfs.js';

const SPACE_ID = process.env.HF_SPACE_ID || 'microsoft/TRELLIS.2';
const RESOLUTION = process.env.HF_RESOLUTION || '1024';
const TIMEOUT_MS = Number(process.env.MODEL_GENERATION_TIMEOUT_MS || 300000);
const MAX_ERROR_LENGTH = 300;

// Defaults from the Space UI (app.py). Override the few that matter per product.
const DEFAULTS = {
  seed: 0,
  ssGuidanceStrength: 7.5,
  ssGuidanceRescale: 0.7,
  ssSamplingSteps: 12,
  ssRescaleT: 5.0,
  shapeGuidanceStrength: 7.5,
  shapeGuidanceRescale: 0.5,
  shapeSamplingSteps: 12,
  shapeRescaleT: 3.0,
  texGuidanceStrength: 1.0,
  texGuidanceRescale: 0.0,
  texSamplingSteps: 12,
  texRescaleT: 3.0,
  decimationTarget: 300000,
  textureSize: 2048,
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
 *   imageUrl is the root-relative path stored on the product, e.g. /uploads/1712-1.png
 * @returns {Promise<{ modelUrl: string, modelUrlIos: string | null }>}
 */
export async function generateModelFromImage({ imageUrl, productId }) {
  if (!process.env.HF_TOKEN) {
    throw new Error(
      'HF_TOKEN is not set, so the TRELLIS.2 Space cannot be called (ZeroGPU needs an ' +
        'authenticated token). Add HF_TOKEN to server/.env, or upload a .glb from the dashboard.'
    );
  }

  const imageFilename = path.basename(imageUrl);
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'creative-'));
  const imagePath = await storedFileToTemp(imageFilename, path.join(tempDir, imageFilename));

  const app = await withTimeout(Client.connect(SPACE_ID, { token: process.env.HF_TOKEN }), 'Connecting to the Space');

  // 1. Cut the object out of its background. The Space's own UI does this before
  //    generating; it is not GPU-metered. If it fails, generate from the raw photo.
  let inputPath = imagePath;
  try {
    const pre = await withTimeout(app.predict('/preprocess_image', [handle_file(imagePath)]), 'Background removal');
    const preprocessedUrl = pre?.data?.[0]?.url;
    if (preprocessedUrl) {
      const buffer = await downloadBuffer(preprocessedUrl);
      inputPath = path.join(tempDir, 'pre.png');
      await fs.writeFile(inputPath, buffer);
    }
  } catch (err) {
    console.warn(`[model-generation] background removal skipped: ${err.message}`);
  }

  // 2. Generate the mesh and export a GLB.
  const prediction = await withTimeout(
    app.predict('/generate_glb', [
      handle_file(inputPath),
      DEFAULTS.seed,
      RESOLUTION,
      DEFAULTS.ssGuidanceStrength,
      DEFAULTS.ssGuidanceRescale,
      DEFAULTS.ssSamplingSteps,
      DEFAULTS.ssRescaleT,
      DEFAULTS.shapeGuidanceStrength,
      DEFAULTS.shapeGuidanceRescale,
      DEFAULTS.shapeSamplingSteps,
      DEFAULTS.shapeRescaleT,
      DEFAULTS.texGuidanceStrength,
      DEFAULTS.texGuidanceRescale,
      DEFAULTS.texSamplingSteps,
      DEFAULTS.texRescaleT,
      DEFAULTS.decimationTarget,
      DEFAULTS.textureSize,
    ]),
    'GLB generation'
  );

  const file = prediction?.data?.[0];
  if (!file?.url) throw new Error('The Space returned no GLB file');

  // 3. Store it in GridFS under a stable name, replacing any earlier revision.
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
