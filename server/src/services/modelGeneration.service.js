/**
 * Image-to-3D generation.
 *
 * Providers, chosen with MODEL_PROVIDER, tried in order with the first failure handing over
 * to the next:
 *
 *  - `trellis2` (default): the community Hugging Face Space `suvadityamuk/trellis2-cuda`,
 *    running Microsoft's TRELLIS.2. One call, one textured GLB, 11.5-11.7s, 150k faces at a
 *    1024 texture. On the site's own photos it reconstructs what the photo actually shows -
 *    an open side, a drawer front, the books on a desk - where InstantMesh produced a slab.
 *    It is one person's benchmark Space, so it can be asleep, paused or broken; that is what
 *    the fallback is for.
 *  - `instantmesh`: the public Hugging Face Space `TencentARC/InstantMesh`.
 *    Three calls - /preprocess cuts the object out of its background, /generate_mvs
 *    makes six sparse views, /make3d reconstructs the mesh. It exports vertex colours
 *    only, so the result goes through the texture bake below.
 *  - `parts`: no reconstruction service at all. A free vision model on OpenRouter
 *    describes the photo as a placed-parts list, and partsAssembler.js builds the GLB
 *    from that list. Cheaper and faster than either Space, and it is the only provider
 *    that can use the extra angles as text context rather than as images.
 *
 *  - `hunyuan3d`: the public Hugging Face Space `tencent/Hunyuan3D-2`. One call does the
 *    whole job and returns a textured GLB. It also accepts up to four views of the same
 *    object (front, back, left, right), which is the only way either provider can see
 *    around a shape that one photo cannot describe.
 *
 * Why not microsoft/TRELLIS.2: the *official* Space asks ZeroGPU for a 240s task, which
 * becomes a 360s request and is rejected for free Hugging Face accounts ("The requested GPU
 * duration (360s) is larger than the maximum allowed ... Subscribe to PRO"). Only a PRO
 * account can call that one. The community `trellis2-cuda` Space runs the same model in a
 * task short enough for a free account, which is why the default points at it.
 *
 * A Hugging Face token is still required: ZeroGPU meters every caller by daily GPU
 * seconds (unauthenticated 2 min/day, free account 5 min/day, PRO 40 min/day), and
 * unauthenticated calls from a shared IP usually hit the limit immediately.
 * Set HF_TOKEN in the environment. Without it the job fails fast with a clear message
 * and the seller can still upload a .glb from the dashboard.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client, handle_file } from '@gradio/client';
import { reserveRun, settleRun, markDaySpent, parseReset, GPU_SECONDS_PER_TRY } from './gpuLedger.service.js';
import Product from '../models/Product.js';
import { findFileByName, openDownloadStreamByName, saveModelVersioned } from '../storage/gridfs.js';
import { bakeStoredModelById } from './realSize.service.js';
import {
  bakeVertexColorsToTexture,
  ensureDisplayableMaterial,
  hasTextureImage,
} from './glbTexture.service.js';
import { compressGlb } from './glbCompress.service.js';
import { describeProduct, PoolRefusedError } from './visionParts.service.js';
import { assembleToGlb } from './partsAssembler.js';
import { preparePhoto, removeBackground } from './photoPrep.service.js';
import { transcodeWebpTextures } from './glbWebp.service.js';
import { projectPhotoOntoParts } from './glbTexture.service.js';
import { photoObjectBounds } from './photoPrep.service.js';

const PROVIDER = (process.env.MODEL_PROVIDER || 'trellis2').toLowerCase();
const SPACE_IDS = {
 trellis2: process.env.HF_SPACE_TRELLIS || 'suvadityamuk/trellis2-cuda',
 instantmesh: process.env.HF_SPACE_ID || 'TencentARC/InstantMesh',
 hunyuan3d: process.env.HF_SPACE_HUNYUAN || 'tencent/Hunyuan3D-2',
};
// Who takes over when the provider above it fails, in order. TRELLIS.2 is the best model
// here and the least dependable Space, so InstantMesh - slower and coarser, but it has been
// answering for weeks - sits behind it. The parts builder needs no GPU and is the last resort
// in generateModelFromImage itself.
const FALLBACK_PROVIDERS = (process.env.MODEL_PROVIDER_FALLBACKS || 'instantmesh')
 .split(',')
 .map((name) => name.trim().toLowerCase())
 .filter((name) => name && name !== 'parts');
// TRELLIS.2 is fast, so a second attempt costs 12s; InstantMesh asks for a minute of GPU per
// try, so it gets its old three.
const TRIES = {
 trellis2: Number(process.env.TRELLIS_TRIES || 2),
 instantmesh: Number(process.env.MODEL_GENERATION_TRIES || 3),
 hunyuan3d: 1,
};
// From the Space's own UI. 150k faces and a 1024 texture are what produced the two models
// that matched his photos; the run takes about 11.6s at these settings.
// What a seller reads instead of an internal name.
const PROVIDER_LABELS = {
 trellis2: 'TRELLIS.2',
 instantmesh: 'InstantMesh',
 hunyuan3d: 'Hunyuan3D',
 parts: 'the fast parts builder',
};
const providerLabel = (name) => PROVIDER_LABELS[name] || name;

const TRELLIS_DEFAULTS = {
 seed: Number(process.env.TRELLIS_SEED || 42),
 randomize: false,
 faces: Number(process.env.TRELLIS_FACES || 150000),
 texture: process.env.TRELLIS_TEXTURE || '1024',
};
const TIMEOUT_MS = Number(process.env.MODEL_GENERATION_TIMEOUT_MS || 300000);
const MAX_ERROR_LENGTH = 300;

// Defaults from the InstantMesh Space's own UI.
const INSTANTMESH_DEFAULTS = {
 removeBackground: true,
 sampleSteps: 75,
 sampleSeed: 42,
};

// Defaults from the Hunyuan3D-2 Space's own UI. octree_resolution 256 / steps 30 keep
// the run inside the Space's 90s GPU task, which is what a free ZeroGPU quota affords.
const HUNYUAN_DEFAULTS = {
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

// Extra angles arrive as stored GridFS paths; the Space needs real files on disk.
async function stageViews(views, tempDir) {
 const staged = {};
 if (!views) return staged;
 for (const side of ['front', 'left', 'right', 'back']) {
 const url = views[side];
 if (!url) continue;
 const name = `view-${side}${path.extname(url) || '.png'}`;
 staged[side] = await storedFileToTemp(path.basename(url), path.join(tempDir, name));
 }
 return staged;
}

async function generateWithTrellis2(app, imagePath, tempDir) {
 // One call does the whole job: the cut-out goes in, a textured GLB comes out. Outputs are
 // [file, glb, ...]; the GLB is the second one.
 const prediction = await withTimeout(
 app.predict('/cuda_only', [
 handle_file(imagePath),
 TRELLIS_DEFAULTS.seed,
 TRELLIS_DEFAULTS.randomize,
 TRELLIS_DEFAULTS.faces,
 TRELLIS_DEFAULTS.texture,
 ]),
 'TRELLIS.2 generation'
 );
 const outputs = prediction?.data || [];
 const file = outputs[1] || outputs[0];
 if (!file?.url && !file?.path) throw new Error('TRELLIS.2 returned no GLB file');
 const staged = await stageFile(file, path.join(tempDir, 'trellis.glb'));
 return fs.readFile(staged);
}

/**
 * One run of one Space provider. Everything provider-specific lives here, so the retry and
 * fallback loop above it does not care which Space it is talking to.
 */
async function runSpaceProvider(name, { imagePath, cutoutPath, tempDir, views, productId }) {
 const app = await withTimeout(
 Client.connect(SPACE_IDS[name], { token: process.env.HF_TOKEN }),
 `Connecting to ${name}`
 );
 if (name === 'trellis2') {
 // The cut-out, not the raw photo: TRELLIS.2 reconstructs whatever is in the image, so a
 // photo with a floor in it comes back with the floor modelled too.
 return generateWithTrellis2(app, cutoutPath || imagePath, tempDir);
 }
 if (name === 'hunyuan3d') {
 const extraViews = await stageViews(views, tempDir);
 try {
 return await generateWithHunyuan(app, imagePath, extraViews);
 } catch (err) {
 // A multi-view run that fails must never cost the seller their listing: retry the
 // same photo on its own, which is the path that always worked.
 if (Object.keys(extraViews).length === 0) throw err;
 console.warn(
 `[model-generation] product ${productId}: multi-view generation failed (${err.message}); retrying with the main photo only`
 );
 return generateWithHunyuan(app, imagePath, null);
 }
 }
 return generateWithInstantMesh(app, imagePath, tempDir);
}

async function generateWithInstantMesh(app, imagePath, tempDir) {
 // 1. Cut the object out of its background (CPU step).
 const pre = await withTimeout(
 app.predict('/preprocess', [handle_file(imagePath), INSTANTMESH_DEFAULTS.removeBackground]),
 'Background removal'
 );
 const cutoutPath = await stageFile(pre?.data?.[0], path.join(tempDir, 'cutout.png'));

 // 2. Six sparse views of the object.
 const mvs = await withTimeout(
 app.predict('/generate_mvs', [handle_file(cutoutPath), INSTANTMESH_DEFAULTS.sampleSteps, INSTANTMESH_DEFAULTS.sampleSeed]),
 'Multi-view generation'
 );
 const viewsPath = await stageFile(mvs?.data?.[0], path.join(tempDir, 'views.png'));

 // 3. Reconstruct the mesh. Returns [obj, glb]; the GLB is the one AR uses.
 const mesh = await withTimeout(app.predict('/make3d', [handle_file(viewsPath)]), 'Mesh reconstruction');
 const outputs = mesh?.data || [];
 const glb = outputs[1] || outputs[0];
 if (!glb?.url && !glb?.path) throw new Error('The Space returned no GLB file');
 return downloadBuffer(glb.url);
}

async function generateWithHunyuan(app, imagePath, extraViews) {
 // The multi-view Space wants at least one view image; the main photo is the front view
 // when the seller did not supply one, which keeps the single-photo path working there.
 const front = extraViews?.front || imagePath;
 // One call: background removal, shape and texture. Returns [untextured, textured,
 // viewer html, stats, seed]; the textured GLB is the second file.
 const prediction = await withTimeout(
 app.predict('/generation_all', [
 HUNYUAN_DEFAULTS.caption,
 handle_file(imagePath),
 handle_file(front),
 extraViews?.back ? handle_file(extraViews.back) : null,
 extraViews?.left ? handle_file(extraViews.left) : null,
 extraViews?.right ? handle_file(extraViews.right) : null,
 HUNYUAN_DEFAULTS.steps,
 HUNYUAN_DEFAULTS.guidanceScale,
 HUNYUAN_DEFAULTS.seed,
 HUNYUAN_DEFAULTS.octreeResolution,
 HUNYUAN_DEFAULTS.removeBackground,
 HUNYUAN_DEFAULTS.numChunks,
 false, // randomize_seed
 ]),
 'GLB generation'
 );
 const outputs = prediction?.data || [];
 const candidates = outputs.filter((item) => item && typeof item === 'object' && item.url);
 const file = candidates[1] || candidates[0];
 if (!file?.url) throw new Error('The Space returned no GLB file');
 return downloadBuffer(file.url);
}

/**
 * Turn a product photo into a GLB.
 *
 * @param {{ imageUrl: string, productId: string, views?: object }} input
 * imageUrl is the root-relative path stored on the product, e.g. /uploads/1712-1.png
 * views (Hunyuan only) are extra root-relative image paths: front/back/left/right.
 * @returns {Promise<{ modelUrl: string, modelUrlIos: string | null }>}
 */
/** Thrown when the fast fallback would have been stored as a product's model. */
export class FallbackSkippedError extends Error {
 constructor(message, { retryAt = null } = {}) {
 super(message);
 this.name = 'FallbackSkippedError';
 this.retryAt = retryAt || null;
 }
}

export async function generateModelFromImage({ imageUrl, productId, views = null, maxAttempts }) {
 if (PROVIDER !== 'parts' && !process.env.HF_TOKEN) {
 throw new Error(
 'HF_TOKEN is not set, so the 3D Space cannot be called (ZeroGPU needs an ' +
 'authenticated token). Add HF_TOKEN to the environment, or upload a .glb from the dashboard.'
 );
 }

 const spaceId = SPACE_IDS[PROVIDER];
 if (PROVIDER !== 'parts' && !spaceId) throw new Error(`Unknown MODEL_PROVIDER "${PROVIDER}"`);

 const imageFilename = path.basename(imageUrl);
 const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'creative-'));
 const imagePath = await storedFileToTemp(imageFilename, path.join(tempDir, imageFilename));

 let rawGlb;
 let partsDoc = null;
 let notice = null;
 let fallbackReason = null;
 // Prepare the photo first: a phone screenshot of a shopping app has a black frame and a
 // thumbnail strip around the product, and the vision model does better without them.
 // Fail-safe: on any doubt this hands back the original file.
 const prep = await preparePhoto(imagePath, tempDir);
 const prepSteps = [];
 if (prep.detail && prep.detail.crop) {
 prepSteps.push(
 `cropped to ${prep.detail.crop.width}x${prep.detail.crop.height} from ` +
 `${prep.detail.crop.from.width}x${prep.detail.crop.from.height} in ${prep.detail.ms}ms`
 );
 }
 if (prep.cutout) {
 if (prep.cutout.applied) {
 const st = prep.cutout.stats || {};
 prepSteps.push(
 `background flattened to white in ${prep.cutout.ms}ms (kept ${Math.round((st.kept || 0) * 100)}%, ` +
 `border ${Math.round((st.borderUniformity || 0) * 100)}%, rss ${st.rssBeforeMb}->${st.peakRssMb}MB)`
 );
 } else {
 prepSteps.push(`background left alone: ${prep.cutout.reason}`);
 }
 }
 console.log(
 prepSteps.length
 ? `[photo-prep] ${prepSteps.join('; ')}`
 : `[photo-prep] left the photo alone: ${(prep.detail && prep.detail.reason) || 'nothing to do'}`
 );

 // A real generation costs the account a slot from today's allowance, so the slot is
 // taken before the Space is called. When there is none left, the seller still gets a
 // model: the parts path builds one now, and nothing is spent.
 // The fast parts builder used to be a silent last resort. When the day's real generations
 // were gone, every product after the first came out as the same generic block, and that
 // block was stored as the product's model - so a buyer saw a block where the photo showed a
 // chair. It is never stored as a product's model now: the product keeps its photo and reads
 // "model not ready yet" until a real model is built. MODEL_FAST_FALLBACK=on brings the old
 // behaviour back for internal testing only.
 const FAST_FALLBACK_STORED = (process.env.MODEL_FAST_FALLBACK || 'off').toLowerCase() === 'on';

 // The Space providers to try, best first, then the fallback. The parts builder needs no GPU
 // and is reached by falling through the whole chain.
 //
 // TRELLIS.2 always gets the first attempt, whatever MODEL_PROVIDER says. The variable was
 // pinning the whole chain to InstantMesh on the deployed service, which is how every model
 // came out of the coarser generator while the better one was never asked: the table Hady
 // looked at was an InstantMesh model with no fallback recorded, because InstantMesh was
 // simply first. MODEL_PROVIDER now names the provider to try after TRELLIS.2 rather than the
 // one to try before it, so the pin can still put InstantMesh next in line but cannot keep
 // TRELLIS.2 out of the chain. When it names trellis2, or is unset, the chain is as it was.
 const PREFERRED = 'trellis2';
 const chain =
 PROVIDER === 'parts'
 ? []
 : [...new Set([PREFERRED, PROVIDER, ...FALLBACK_PROVIDERS])].filter((name) => SPACE_IDS[name]);

 let provider = PROVIDER;
 let slot = null;
 if (provider !== 'parts') {
 slot = await reserveRun({ provider, productId });
 if (!slot.ok) {
 console.warn(`[model-generation] product ${productId}: ${slot.message}`);
 if (!FAST_FALLBACK_STORED) {
 // No real generation left today. The product stays without a model rather than
 // wearing a generic block: it keeps its photo and says the model is not ready.
 throw new FallbackSkippedError(NO_MODEL_SPENT_MESSAGE(slot.resetsAt || null), { retryAt: slot.resetsAt || null });
 }
 provider = 'parts';
 }
 }

 // TRELLIS.2 rebuilds whatever the photo contains, floor included, so it is handed the
 // cut-out the site already knows how to make rather than the raw photo. The cut-out is only
 // worth the few seconds when a Space that wants one is in the chain.
 let cutoutPath = null;
 if (chain.includes('trellis2')) {
 if (prep.cutout && prep.cutout.applied) {
 cutoutPath = prep.path;
 } else {
 try {
 const cut = await removeBackground(prep.path, path.join(tempDir, 'trellis-cutout.jpg'));
 if (cut.applied) {
 cutoutPath = path.join(tempDir, 'trellis-cutout.jpg');
 console.log(`[model-generation] product ${productId}: cut-out for TRELLIS.2 in ${cut.ms}ms`);
 } else {
 console.warn(`[model-generation] product ${productId}: no cut-out for TRELLIS.2 (${cut.reason}); sending the prepared photo`);
 }
 } catch (err) {
 console.warn(`[model-generation] product ${productId}: cut-out failed (${err.message}); sending the prepared photo`);
 }
 }
 }

 const startedAt = Date.now();
 // A run can die inside a Space for no fault of ours, and TRELLIS.2 runs on one person's
 // benchmark Space, so the whole chain is retried before anything is reported. Every attempt
 // shares the one slot: the product is what the allowance pays for, not the attempt.
 let tries = 0;
 let spaceError = null;
 // Every failed attempt, in order, with the Space's own words. This is what the seller sees
 // when the model they got is the fallback, and what the Render log shows for us.
 const failures = [];
 if (provider !== 'parts') {
 try {
 for (const name of chain) {
 const attempts = Math.max(1, TRIES[name] || TRIES.instantmesh || 1);
 let failed = null;
 for (let attempt = 1; attempt <= attempts; attempt += 1) {
 tries += 1;
 const attemptAt = Date.now();
 try {
 rawGlb = await runSpaceProvider(name, { imagePath, cutoutPath, tempDir, views, productId });
 provider = name;
 console.log(`[model-generation] product ${productId}: ${name} run ${attempt}/${attempts} ok in ${Date.now() - attemptAt}ms`);
 failed = null;
 break;
 } catch (err) {
 failed = err;
 failures.push({ provider: name, error: String(err.message || err) });
 // Loud on purpose: a fallback is a worse model for the seller, and the only way to
 // notice it is to read this line. console.error survives the log level in production.
 console.error(
 `[model-generation] product ${productId}: ${name} run ${attempt}/${attempts} FAILED after ${Date.now() - attemptAt}ms: ${err.message}`
 );
 // A spent day will not answer on the second try either: stop here and keep the wait.
 if (/quota/i.test(String(err.message || ''))) break;
 }
 }
 if (!failed) break;
 spaceError = failed;
 if (/quota/i.test(String(failed.message || ''))) break;
 const nextName = chain[chain.indexOf(name) + 1];
 console.error(
 `[model-generation] product ${productId}: ${name} did not deliver (${failed.message}); ` +
 (nextName ? `falling back to ${nextName}` : 'no Space provider left, the fast model will be used')
 );
 }
 if (!rawGlb) throw spaceError || new Error('No provider returned a model');
 // A model from anywhere but the first provider is a fallback: the seller must be able to
 // see that on the product, not just in the log.
 const primary = chain[0];
 if (provider !== primary) {
 const reason = failures.find((f) => f.provider === primary)?.error || 'it did not answer';
 notice = `The main generator (${providerLabel(primary)}) did not answer, so this model came from ${providerLabel(provider)}.`;
 fallbackReason = reason.slice(0, MAX_ERROR_LENGTH);
 console.error(
 `[model-generation] product ${productId}: SERVED BY FALLBACK ${provider} after ${primary} failed: ${reason}`
 );
 }
 await settleRun({
 day: slot.day,
 entryKey: slot.entryKey,
 ok: true,
 ms: Date.now() - startedAt,
 tries,
 gpuSecondsRequested: tries * GPU_SECONDS_PER_TRY,
 });
 } catch (err) {
 // The run keeps its slot whatever happens: nothing retries quietly and spends a second.
 await settleRun({
 day: slot.day,
 entryKey: slot.entryKey,
 ok: false,
 reason: err.message,
 ms: Date.now() - startedAt,
 tries,
 gpuSecondsRequested: tries * GPU_SECONDS_PER_TRY,
 });
 // A ZeroGPU refusal does not always use the word "quota": it also says the free GPU
 // usage is exceeded, or states a wait. All of those mean the same thing, and all of
 // them must reach the seller as that, not as a generic failure.
 if (!/quota|zero.?gpu|gpu (?:usage|allowance|time)|free gpu|exceeded|try again in\s+\d+:\d{2}:\d{2}/i.test(String(err.message || ''))) {
 // Not the allowance: every Space let us down. The product still gets a model, and the
 // seller gets one plain line saying which one it is.
 if (!FAST_FALLBACK_STORED) {
 console.warn(
 `[model-generation] product ${productId}: no Space delivered after ${tries} attempt(s) (${err.message}); storing no model`
 );
 throw new FallbackSkippedError(REAL_MODEL_MISSED_MESSAGE);
 }
 console.warn(
 `[model-generation] product ${productId}: no Space delivered after ${tries} attempt(s) (${err.message}); building the fast model instead`
 );
 provider = 'parts';
 notice = REAL_MODEL_MISSED_MESSAGE;
 fallbackReason = String(err.message || err).slice(0, MAX_ERROR_LENGTH);
 } else {
 // The Space itself says the day's GPU is gone. Believe it, write the day off, and build
 // the fast model so the seller is not left with nothing.
 const spent = await markDaySpent({ reason: err.message, resetsAt: parseReset(err.message) });
 if (!FAST_FALLBACK_STORED) {
 console.warn(
 `[model-generation] product ${productId}: GPU quota gone (${err.message}); storing no model, ` +
 `real generations back after ${spent.resetsAt.toISOString()}`
 );
 throw new FallbackSkippedError(GPU_ALLOWANCE_MESSAGE, { retryAt: spent.resetsAt });
 }
 console.warn(
 `[model-generation] product ${productId}: GPU quota gone (${err.message}); ` +
 `building the fast model instead, real generations back after ${spent.resetsAt.toISOString()}`
 );
 provider = 'parts';
 notice = REAL_GENERATION_SPENT_MESSAGE(spent.resetsAt);
 }
 }
 }

 if (provider === 'parts') {
 // No Space is involved, so nothing is connected and nothing is polled.
 const built = await generateWithPartsVision({ imagePath: prep.path, productId, tempDir, maxAttempts });
 rawGlb = built.glb;
 partsDoc = built.parts;
 }

 // TRELLIS.2 writes WebP textures behind EXT_texture_webp. Chrome decodes those; the AR
 // viewers on a phone may not, and show a plain untextured model. Re-encode before anything
 // else looks at the file, so every viewer gets PNG or JPEG.
 if (provider !== 'parts') {
 try {
 const before = rawGlb.length;
 const transcoded = await transcodeWebpTextures(rawGlb, { label: `product ${productId}` });
 rawGlb = transcoded.glb;
 if (transcoded.converted) {
 console.log(
 `[model-generation] product ${productId}: ${transcoded.converted} WebP texture(s) re-encoded, ${Math.round(before / 1024)}KB -> ${Math.round(rawGlb.length / 1024)}KB`
 );
 }
 } catch (err) {
 console.warn(`[model-generation] product ${productId}: WebP transcode skipped (${err.message})`);
 }
 }

 // The InstantMesh export carries vertex colours only, which phone AR viewers ignore
 // (they show a white model). Bake those colours into an embedded texture so AR shows
 // real colour. Hunyuan already returns a textured GLB and skips this.
 let storedGlb = rawGlb;
 if (provider === 'parts') {
 // The assembler writes one material per (colour, finish) pair, so the GLB already
 // shows real colour; there are no vertex colours to bake. Then the photo goes on the
 // front faces, which is what makes a box model read as the actual product.
 try {
 if ((process.env.MODEL_PHOTO_PROJECT || 'off').toLowerCase() === 'off') throw new Error('photo projection off');
 const photo = await fs.readFile(prep.path);
 const bounds = await photoObjectBounds(prep.path);
 const projected = projectPhotoOntoParts(rawGlb, photo, { mimeType: 'image/jpeg', bounds });
 if (projected && projected !== rawGlb) {
 rawGlb = projected;
 console.log(
 `[model-generation] product ${productId}: photo projected onto the parts model, ` +
 `${Math.round(rawGlb.length / 1024)}KB`
 );
 }
 } catch (err) {
 console.warn(`[model-generation] product ${productId}: photo projection skipped (${err.message})`);
 }
 console.log(`[model-generation] product ${productId}: assembled parts model, ${Math.round(rawGlb.length / 1024)}KB`);
 } else if (hasTextureImage(rawGlb)) {
 console.log(`[model-generation] product ${productId}: provider ${provider} returned a textured GLB, keeping it`);
 } else {
 try {
 storedGlb = bakeVertexColorsToTexture(rawGlb, {
 // 2048 keeps a 6x6 texel cell per triangle at the provider's own ~100k triangles,
 // which is what keeps drawer lines and panel edges from smearing. The atlas is a
 // flat-colour image, so the PNG stays small; Draco then takes the geometry down.
 textureSize: Number(process.env.GLB_TEXTURE_SIZE || 2048),
 // 0 = keep every triangle the provider gave us. Decimating to 30k used to throw
 // away exactly the detail the product page needs to look real.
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
 // Content-hashed, so a rebuild is a new URL and no browser can keep the old model.
 const { filename: modelFilename } = await saveModelVersioned(storedGlb, { productId });

 await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});

 // iOS Quick Look needs no USDZ: model-viewer generates one from the GLB on the fly.
 return {
 notice,
 modelProvider: provider,
 modelFallbackReason: fallbackReason,
 modelUrl: `/uploads/${modelFilename}`,
 modelUrlIos: null,
 parts: partsDoc,
 };
}

/**
 * The vision path: photo -> placed parts -> GLB, in one pass. No GPU, no Space, and
 * nothing to poll, so a failure here is a failed call, not a failed queue.
 */
async function generateWithPartsVision({ imagePath, productId, tempDir, maxAttempts }) {
 const { parts, model, provider, attempts } = await describeProduct({ imagePath, maxAttempts });
 if (attempts.length) {
 console.warn(
 `[model-generation] product ${productId}: ${attempts.length} vision attempt(s) failed before ${model} answered`
 );
 }
 const outPath = path.join(tempDir, `${productId}-parts.glb`);
 const manifest = assembleToGlb(parts, outPath);
 console.log(
 `[model-generation] product ${productId}: ${provider}/${model} described ${manifest.parts} parts ` +
 `(${manifest.boxes} boxes, ${manifest.drawer_fronts} drawer fronts, ${manifest.pulls} pulls) -> ` +
 `${manifest.triangles} triangles${manifest.warnings.length ? `, warnings: ${manifest.warnings.join('; ')}` : ''}`
 );
 return { glb: await fs.readFile(outPath), parts };
}

/**
 * One product, one job.
 *
 * The job lives in this process's memory, so nothing but the database can stop a second
 * instance - or a second click - from starting a second copy of it. On 25 Dec one upload
 * ran two full retry loops at once, about eighteen vision calls for one product against a
 * fifty-a-day account, because both requests found the product eligible.
 *
 * So a job must claim the product before it does any work, in one atomic update: the
 * claim only matches a product that is not already owned by a live job, and the claim id
 * it writes is the only thing that may finish the product afterwards. A second instance
 * finds the claim fresh and does nothing.
 *
 * modelClaimAt doubles as the job's heartbeat (see startModelRecovery): a claim that
 * stops being refreshed belongs to a process that is gone, which is what lets a restart
 * be recovered without guessing.
 */
const CLAIM_STALE_MS = Number(process.env.MODEL_CLAIM_STALE_MS || 90 * 1000);
const HEARTBEAT_MS = Number(process.env.MODEL_HEARTBEAT_MS || 30 * 1000);

// One quick attempt, then a human. Waiting on a congested free pool is not something a
// seller standing in front of their committee can do: a single round capped at 25s either
// answers, or the product goes straight to 'needs_parts' where the parts JSON finishes it
// in a second. The old shape (two attempts, then one every twelve minutes for two hours)
// is kept only as a background nicety for products already parked in 'waiting'.
const FIRST_ATTEMPTS = Math.max(1, Number(process.env.VISION_FIRST_ATTEMPTS || 1));

// Said to the seller when the real model did not come through. One line, no stack traces.
export const REAL_MODEL_MISSED_MESSAGE =
 'The real 3D model did not come through this time, so this is the fast version.';

// The free GPU allowance does not come back at a clock time: it rolls over twenty-four
// hours after its first use, so naming midnight promised a generation that was then
// refused. These say what is true and leave the clock time out.
export const REAL_GENERATION_SPENT_MESSAGE = () =>
  "Today's real 3D generation is used, so this is the fast version. Real ones free up once the daily GPU allowance rolls over.";

// What the seller reads when the Space refused because its allowance is not back. It says
// that plainly instead of reporting a failure that sounds like the product's fault.
export const GPU_ALLOWANCE_MESSAGE =
  "The free GPU allowance is not back yet, so no real 3D generation ran. The photo is what buyers see until it rolls over.";

// What a buyer and the seller read while a product has no model at all: the photo is the
// product until a real model exists. The fast block is never shown in its place.
export const NO_MODEL_MESSAGE = 'The 3D model is not ready yet. This product shows its photo until the model is built.';

export const NO_MODEL_SPENT_MESSAGE = () =>
  "The 3D model is not ready yet. Today's free real generation is used, so it is built once the daily GPU allowance rolls over. The photo is what buyers see until then.";

export const DEFERRED_MESSAGE =
  'The free model pool is used up for today, so this build was not started. It can be built once the daily allowance rolls over.';

// What the seller reads when the pool refused. It names the thing that finishes the job
// instead of promising a wait: paste a description, or ask for another try.
export const NEEDS_PARTS_MESSAGE =
  'The free model pool refused this build. Paste a parts description (or retry) and the model is built in a second.';

/** Statuses a fresh job may take over. A ready model is only rebuilt when asked for. */
function claimableStatuses(allowReady) {
  // 'no_model' means the product has no model at all: a listing created with
  // generate=false, or a build that ended with nothing. Retry is the only way such a
  // product ever gets a model, so it has to be claimable, or the seller is told "a model
  // is already being built" about a product nothing is building.
  return allowReady
    ? ['pending', 'failed', 'deferred', 'waiting', 'needs_parts', 'needs_photo', 'no_model', 'ready']
    : ['pending', 'failed', 'deferred', 'waiting', 'needs_parts', 'needs_photo', 'no_model'];
}

/**
 * The filter that decides whether a job may take a product over. One atomic update against
 * this filter is what keeps one product to one job: a product that already has a live job
 * does not match, so the second attempt writes nothing.
 *
 * @param {{ productId: string, allowReady?: boolean, now?: Date, staleMs?: number }} input
 */
export function claimFilter({ productId, allowReady = false, now = new Date(), staleMs = CLAIM_STALE_MS }) {
  const staleBefore = new Date(now.getTime() - staleMs);
  return {
    _id: productId,
    $or: [
      { modelStatus: { $in: claimableStatuses(allowReady) } },
      // A claim nobody is refreshing: its process died (restart, deploy, crash).
      { modelStatus: 'processing', modelClaimAt: null },
      { modelStatus: 'processing', modelClaimAt: { $lt: staleBefore } },
    ],
  };
}

/**
 * Claim the product and start one job for it.
 *
 * @param {string} productId
 * @param {{ allowReady?: boolean, ProductModel?: object, run?: Function }} [options]
 * allowReady lets a seller regenerate a model that is already built; nothing else may
 * replace a ready model. ProductModel and run exist so the claim rules can be tested
 * offline (scripts/claim-selftest.mjs) without a database or a model call.
 * @returns {Promise<{started: boolean, claimId?: string, reason?: string}>}
 */
export async function enqueueModelGeneration(
  productId,
  { allowReady = false, maxAttempts = FIRST_ATTEMPTS, ProductModel = Product, run = runGeneration } = {}
) {
  const claimId = randomUUID();
  const now = new Date();

  const claimed = await ProductModel.findOneAndUpdate(
    claimFilter({ productId, allowReady, now }),
    {
      $set: {
        modelStatus: 'processing',
        modelError: null,
        modelNotice: null,
        modelJobAt: now,
        modelClaimId: claimId,
        modelClaimAt: now,
      },
      $inc: { modelAttempts: 1 },
    },
    { new: true }
  );

  if (!claimed) {
    console.warn(`[model-generation] product ${productId}: a live job already owns this product, not starting a second`);
    return { started: false, reason: 'busy' };
  }

  setImmediate(() => {
    run(String(productId), claimId, { maxAttempts }).catch((err) => {
      console.error(`[model-generation] product ${productId}: job crashed: ${err.message}`);
    });
  });

  return { started: true, claimId };
}

/**
 * The job itself. Owns the product only while its claim is the one stored on the product,
 * so a job that was replaced can never overwrite the result of the job that replaced it.
 */
async function runGeneration(productId, claimId, { maxAttempts = FIRST_ATTEMPTS } = {}) {
  const owns = { _id: productId, modelClaimId: claimId };

  // Refresh the claim while the job runs. A restart stops this timer, which is how the
  // next instance tells an abandoned job from one that is still working.
  const heartbeat = setInterval(() => {
    Product.updateOne(owns, { $set: { modelClaimAt: new Date() } }).catch(() => {});
  }, HEARTBEAT_MS);
  if (typeof heartbeat.unref === 'function') heartbeat.unref();

  const finish = async (update, { countAttempt = true } = {}) => {
    const written = await Product.findOneAndUpdate(
      owns,
      {
        $set: { ...update, modelClaimId: null, modelClaimAt: null },
        ...(countAttempt ? {} : { $inc: { modelAttempts: -1 } }),
      },
      { new: true }
    );
    if (!written) {
      console.warn(`[model-generation] product ${productId}: claim ${claimId} was replaced; result discarded`);
    }
    return written;
  };

  try {
    const product = await Product.findById(productId);
    if (!product) {
      clearInterval(heartbeat);
      return;
    }

    const result = await generateModelFromImage({
      imageUrl: product.imageUrl,
      productId: String(product._id),
      views: product.views,
      maxAttempts,
    });

    await finish({
      modelNotice: result.notice ?? null,
      modelProvider: result.modelProvider ?? null,
      modelFallbackReason: result.modelFallbackReason ?? null,
      modelUrl: result.modelUrl,
      modelUrlIos: result.modelUrlIos ?? null,
      modelStatus: 'ready',
      modelError: null,
      ...(result.parts ? { parts: result.parts } : {}),
    });
    // The model goes out at the product's real size, so an external AR viewer opens it true
    // size. A product without dimensions is left exactly as generated.
    await bakeStoredModelById(productId).catch((err) =>
      console.warn(`[real-size] product ${productId}: could not bake the size (${err.message})`)
    );
    console.log(`[model-generation] product ${productId} ready: ${result.modelUrl}`);
  } catch (err) {
    const message = String(err.message || err).slice(0, MAX_ERROR_LENGTH);


    if (err?.name === 'FallbackSkippedError') {
 // No model at all is better than a generic block wearing this product's name. The
 // product keeps its photo, and the client reads "model not ready yet" from the status.
 await finish(
 { modelStatus: 'no_model', modelError: null, modelNotice: String(err.message || err).slice(0, MAX_ERROR_LENGTH) },
 { countAttempt: false }
 );
 console.warn(`[model-generation] product ${productId} has no model: ${err.message}`);
 } else if (err?.name === 'QuotaExhaustedError') {
      // Our own daily allowance is gone. There is nothing to wait for today.
      await finish({ modelStatus: 'deferred', modelError: message }, { countAttempt: false });
      console.warn(`[model-generation] product ${productId} deferred: ${message}`);
    } else if (err?.name === 'PoolRefusedError') {
      // The pool refused its one round. Do not park the seller in a queue: say plainly that
      // a description is needed, and let the manual path (or Retry) finish it now.
      await finish(
        {
          modelStatus: 'needs_parts',
          modelError: NEEDS_PARTS_MESSAGE.slice(0, MAX_ERROR_LENGTH),
          modelNextAttemptAt: null,
          modelWaitUntil: null,
        },
        { countAttempt: false }
      );
      console.warn(
        `[model-generation] product ${productId} needs_parts: pool refused its one round ` +
          `(${err.attempts || 1} attempt(s)); a parts JSON finishes it`
      );
    } else {
      await finish({ modelStatus: 'failed', modelError: message });
      console.warn(`[model-generation] product ${productId} failed: ${message}`);
    }
  } finally {
    clearInterval(heartbeat);
  }
}
