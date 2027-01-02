/**
 * Build a product's model from a video, and report how it went.
 *
 * The seller walks around the piece filming it. This takes the clip, picks the frames worth
 * using, cuts the room out of each one onto a neutral grey, drops the frames whose cut-outs
 * disagree with the rest, and runs TRELLIS multi-image on what survives. That is one
 * generation against the free allowance, not one per frame.
 *
 * It runs in the background, because a clip takes a couple of minutes to work through and a
 * request that long would be cut off by the host. The job lives in memory and is read back by
 * id; a restart loses it, which is the same trade the model generation job already makes.
 *
 * The listing photo is never touched: the video feeds the model only.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client, handle_file } from '@gradio/client';
import Product from '../models/Product.js';
import { saveModelVersioned, openDownloadStreamByName } from '../storage/gridfs.js';
import { pickProductFrames } from './videoFrames.service.js';
import { prepareFrames } from './framePrep.service.js';
import { bakeRealSize } from './glbScale.service.js';
import { compressGlb } from './glbCompress.service.js';

const MULTI_SPACE = process.env.HF_SPACE_TRELLIS_MULTI || 'trellis-community/TRELLIS';
// The single-image Space the app already generates with. Used by the comparison mode, so a
// video build can be judged against exactly what a photo would have produced.
const SINGLE_SPACE = process.env.HF_SPACE_TRELLIS || 'suvadityamuk/trellis2-cuda';
const JOBS = new Map(); // jobId -> { status, step, report, error, modelUrl, startedAt }

export function getVideoBuild(jobId) {
  return JOBS.get(jobId) || null;
}

function setJob(jobId, patch) {
  JOBS.set(jobId, { ...(JOBS.get(jobId) || {}), ...patch, updatedAt: new Date().toISOString() });
}

/** TRELLIS multi-image: first image plus a gallery of the rest, one call, one model. */
async function generateMultiImage(frames, tempDir) {
  const app = await Client.connect(MULTI_SPACE, process.env.HF_TOKEN ? { token: process.env.HF_TOKEN } : {});
  // The Space writes its renders into tmp/<session>, a folder only its own load handler makes.
  // An API client never triggers that load, so without this the generation dies on a
  // FileNotFoundError while it saves its preview video. One cheap call creates the folder.
  await app.predict('/start_session', []).catch(() => {});
  const prepared = await app.predict('/preprocess_images', [
    frames.map((frame) => ({ image: handle_file(frame) })),
  ]);
  const processed = (prepared?.data?.[0] || []).filter((entry) => entry?.image);
  if (processed.length < 2) {
    throw new Error(`the multi-image preprocessor returned ${processed.length} usable frames`);
  }

  const prediction = await app.predict('/generate_and_extract_glb', [
    processed[0].image,
    processed.slice(1),
    true, // is_multiimage: without this the Space runs the single-image path and ignores the rest
    42, // seed
    7.5, // ss_guidance_strength
    12, // ss_sampling_steps
    3, // slat_guidance_strength
    12, // slat_sampling_steps
    'stochastic', // multiimage_algo
    0.95, // mesh_simplify
    1024, // texture_size
  ]);
  const outputs = prediction?.data || [];
  const file = outputs.find((entry) => entry && typeof entry === 'object' && (entry.url || entry.path));
  if (!file) throw new Error('TRELLIS multi-image returned no GLB');
  const response = await fetch(file.url);
  if (!response.ok) throw new Error(`the GLB could not be downloaded (${response.status})`);
  return { glb: Buffer.from(await response.arrayBuffer()), processed: processed.length };
}

async function runJob(jobId, productId, videoPath, { attach, mode = 'multi' }) {
  let workDir;
  try {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'video-build-'));
    const product = await Product.findById(productId);
    if (!product) throw new Error('product not found');

    setJob(jobId, { status: 'running', step: 'picking frames' });
    const picked = await pickProductFrames(videoPath, workDir);
    if (!picked.ok) {
      setJob(jobId, { status: 'refused', step: 'picking frames', error: picked.reason, report: { sampled: picked.stats } });
      return;
    }

    setJob(jobId, { status: 'running', step: 'cutting the room out of each frame' });
    const prepped = await prepareFrames(picked.frames, workDir);
    if (!prepped.ok) {
      setJob(jobId, {
        status: 'refused',
        step: 'cutting the room out of each frame',
        error: prepped.reason,
        report: { sampled: prepped.sampled, dropped: prepped.dropped },
      });
      return;
    }

    setJob(jobId, {
      status: 'running',
      step: 'generating',
      report: { sampled: prepped.sampled, kept: prepped.kept, dropped: prepped.dropped, stats: prepped.stats },
    });
    const generated =
      mode === 'single'
        ? await generateSingleImage(prepped.frames[0])
        : await generateMultiImage(prepped.frames, workDir);
    const compressed = await compressGlb(generated.glb, { label: `video ${productId}` });

    // Real size goes in the file, the same as every other model, so Quick Look opens it true size.
    const baked = bakeRealSize(compressed, {
      widthCm: product.widthCm,
      heightCm: product.heightCm,
      depthCm: product.depthCm,
    });

    const { filename } = await saveModelVersioned(baked.glb, { productId: String(product._id) });
    const modelUrl = `/uploads/${filename}`;

    if (attach) {
      const previous = product.modelUrl;
      product.modelUrl = modelUrl;
      product.modelStatus = 'ready';
      product.modelError = null;
      await product.save();
      if (previous && previous !== modelUrl) {
        // saveModelVersioned already drops this product's older hashed files.
      }
    }

    setJob(jobId, {
      status: 'done',
      step: 'done',
      modelUrl,
      attached: Boolean(attach),
      report: {
        ...(JOBS.get(jobId)?.report || {}),
        framesUsed: generated.processed,
        baked: baked.applied ? { factor: baked.factor, sizeCm: {
          x: Number((baked.size.x * 100).toFixed(1)),
          y: Number((baked.size.y * 100).toFixed(1)),
          z: Number((baked.size.z * 100).toFixed(1)),
        } } : { applied: false, reason: baked.reason },
      },
    });
  } catch (err) {
    setJob(jobId, { status: 'failed', step: 'failed', error: String(err.message || err).slice(0, 400) });
  } finally {
    if (workDir) await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
    await fs.rm(videoPath, { force: true }).catch(() => {});
  }
}

/** Start a video build. Returns the job id immediately; the work happens in the background. */
export async function startVideoBuild(product, videoPath, options = {}) {
  const jobId = randomUUID();
  setJob(jobId, {
    status: 'queued',
    step: 'queued',
    productId: String(product._id),
    startedAt: new Date().toISOString(),
  });
  runJob(jobId, String(product._id), videoPath, {
    attach: options.attach !== false,
    mode: options.mode === 'single' ? 'single' : 'multi',
  }).catch((err) => {
    setJob(jobId, { status: 'failed', error: String(err.message || err).slice(0, 300) });
  });
  return jobId;
}

/**
 * One frame through the single-image provider: the baseline a photo would have given.
 * Same Space, same defaults as the normal generation path.
 */
async function generateSingleImage(framePath) {
  const app = await Client.connect(SINGLE_SPACE, process.env.HF_TOKEN ? { token: process.env.HF_TOKEN } : {});
  const prediction = await app.predict('/cuda_only', [handle_file(framePath), 42, false, 150000, '1024']);
  const outputs = prediction?.data || [];
  const file = outputs[1] || outputs[0];
  if (!file?.url) throw new Error('TRELLIS single-image returned no GLB');
  const response = await fetch(file.url);
  if (!response.ok) throw new Error(`the GLB could not be downloaded (${response.status})`);
  return { glb: Buffer.from(await response.arrayBuffer()), processed: 1 };
}

/** Exported for the test harness: the same call the job makes, without the product plumbing. */
export { generateMultiImage, generateSingleImage };

// Keeps the import used when a caller wants to read a stored model back for comparison.
export async function readStoredModel(url) {
  const chunks = [];
  for await (const chunk of openDownloadStreamByName(String(url).split('/').pop())) chunks.push(chunk);
  return Buffer.concat(chunks);
}
