import Product from '../models/Product.js';
import { enqueueModelGeneration } from '../services/modelGeneration.service.js';
import { saveBuffer, uniqueFilename, deleteByName } from '../storage/gridfs.js';
import { compressGlb } from '../services/glbCompress.service.js';
import { transcodeWebpTextures } from '../services/glbWebp.service.js';
import { buildModelFromParts, PartsValidationError } from '../services/manualParts.service.js';
import { preflightPhoto, applyPhotoCrop } from '../services/photoPreflight.service.js';
import { bakeStoredModel } from '../services/realSize.service.js';
import { startVideoBuild, getVideoBuild } from '../services/videoModel.service.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// URLs are stored root-relative ("/uploads/x.png") so the same API works whether the
// client reaches it through the Vite proxy or by LAN IP.
// The three real dimensions, in centimetres, as a seller typed them into the product form.
// FormData sends every field as a string, and an untouched field arrives empty, which means
// "not given" rather than zero: a product with no size falls back to the old auto-scaled AR.
// A field that is filled in but is not a sane size is refused, so a typo cannot silently
// turn into a two-metre-tall mug.
const MAX_DIMENSION_CM = 1000;

function parseDimensions(body = {}) {
  const out = {};
  for (const field of ['widthCm', 'heightCm', 'depthCm']) {
    if (!(field in body)) continue;
    const raw = body[field];
    if (raw === '' || raw === null || raw === undefined) {
      out[field] = null;
      continue;
    }
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0 || value > MAX_DIMENSION_CM) {
      const error = new Error(`${field} must be a number of centimetres between 1 and ${MAX_DIMENSION_CM}`);
      error.status = 400;
      throw error;
    }
    out[field] = Math.round(value * 10) / 10;
  }
  return out;
}

function toPublicJSON(product) {
  return {
    id: product._id,
    name: product.name,
    description: product.description,
    price: product.price,
    imageUrl: product.imageUrl,
    views: product.views || {},
    modelUrl: product.modelUrl,
    modelUrlIos: product.modelUrlIos,
    modelStatus: product.modelStatus,
    widthCm: product.widthCm ?? null,
    heightCm: product.heightCm ?? null,
    depthCm: product.depthCm ?? null,
    hidden: Boolean(product.hidden),
    seller: product.seller,
    createdAt: product.createdAt,
  };
}

// Files arrive in memory (multer) and go straight into GridFS, so they survive a
// redeploy on hosts with an ephemeral disk. The stored value is still /uploads/<name>.
async function storeUpload(file) {
  if (!file) return null;
  const filename = uniqueFilename(file.originalname);
  // A hand-made or downloaded GLB can easily be 20 MB. Draco makes the same file open
  // in a couple of seconds on a phone; a file that cannot be compressed is stored as-is.
  let buffer = file.buffer;
  if (/\.glb$/i.test(file.originalname || '')) {
    // A TRELLIS.2 GLB carries its texture as WebP behind EXT_texture_webp. Chrome draws it,
    // but the phone AR viewers show an untextured shell, so a hand-uploaded file gets the
    // same re-encode the generation pipeline already does before it is stored.
    const { glb } = await transcodeWebpTextures(buffer, { label: `upload ${filename}` });
    buffer = await compressGlb(glb, { label: `upload ${filename}` });
  }
  await saveBuffer(buffer, { filename, contentType: file.mimetype });
  return `/uploads/${filename}`;
}

// Drop a stored asset from GridFS. Stored values are root-relative ("/uploads/<name>"),
// so the GridFS filename is the last path segment.
async function removeStored(url) {
  if (!url) return;
  const filename = url.split('/').pop();
  if (filename) await deleteByName(filename);
}

// GET /api/products - public grid
export async function listProducts(req, res, next) {
  try {
    // Hidden products stay in their seller's dashboard; buyers never see them.
    const products = await Product.find({ hidden: { $ne: true } })
      .sort({ createdAt: -1 })
      .populate('seller', 'name');
    res.json({ products: products.map(toPublicJSON) });
  } catch (err) {
    next(err);
  }
}

// GET /api/products/:id - product detail page
export async function getProduct(req, res, next) {
  try {
    const product = await Product.findById(req.params.id).populate('seller', 'name');
    if (!product) return res.status(404).json({ error: 'Product not found' });
    res.json({ product: toPublicJSON(product) });
  } catch (err) {
    next(err);
  }
}

// GET /api/products/mine - seller dashboard
export async function listMyProducts(req, res, next) {
  try {
    const products = await Product.find({ seller: req.user._id }).sort({ createdAt: -1 });
    // The seller also gets the parts list the vision step returned, so a model that
    // reads wrong can be traced back to its description.
    res.json({
      products: products.map((p) => ({
        ...toPublicJSON(p),
        // The reason a generation failed is for its own seller, never for buyers.
        modelError: p.modelError || null,
        // Which generator produced this model, and why it was not the main one. Seller only.
        modelProvider: p.modelProvider || null,
        modelFallbackReason: p.modelFallbackReason || null,
        parts: p.parts || null,
      })),
    });
  } catch (err) {
    next(err);
  }
}

// POST /api/products - seller only.
// multipart/form-data: image (required), model (.glb, optional), modelIos (.usdz, optional).
// With a manual model the product is ready immediately; without one, the background
// generation job is started and the product sits at 'pending' -> 'processing'.
export async function createProduct(req, res, next) {
  try {
    const { name, description, price, hidden } = req.body;
    const files = req.files || {};
    const image = files.image?.[0];
    const model = files.model?.[0];
    const modelIos = files.modelIos?.[0];

    if (!image) return res.status(400).json({ error: 'An image file is required (field name: image)' });
    if (!name || !description || price === undefined) {
      return res.status(400).json({ error: 'name, description and price are required' });
    }
    const numericPrice = Number(price);
    if (Number.isNaN(numericPrice) || numericPrice < 0) {
      return res.status(400).json({ error: 'price must be a non-negative number' });
    }
    let dimensions;
    try {
      dimensions = parseDimensions(req.body);
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }

    // Optional extra angles: front / left / right / back. Any subset is fine, and none
    // at all is the normal single-photo listing.
    const views = {};
    for (const [field, side] of [
      ['viewFront', 'front'],
      ['viewLeft', 'left'],
      ['viewRight', 'right'],
      ['viewBack', 'back'],
    ]) {
      const file = files[field]?.[0];
      if (file) views[side] = await storeUpload(file);
    }

    // An accepted crop from the pre-flight check is applied before the photo is stored, so
    // the product image, the listing and the model all come from the same tight frame.
    let imageFile = image;
    if (req.body.crop) {
      try {
        const rect = typeof req.body.crop === 'string' ? JSON.parse(req.body.crop) : req.body.crop;
        const cropped = await applyPhotoCrop(image.buffer, rect);
        imageFile = { originalname: 'photo.jpg', mimetype: 'image/jpeg', buffer: cropped };
      } catch (err) {
        console.warn('[preflight] could not apply the accepted crop:', err.message);
      }
    }

    // The check runs again here, because the browser's copy can be skipped. A photo that
    // cannot carry a model never starts a job: a blocked photo costs no GPU run.
    let photoCheck = null;
    if (!model) {
      photoCheck = await preflightPhoto(imageFile.buffer);
      if (!photoCheck.ok) {
        const message = photoCheck.issues.filter((i) => i.severity === 'block').map((i) => i.message).join(' ');
        const refused = await Product.create({
          name,
          description,
          price: numericPrice,
          imageUrl: await storeUpload(imageFile),
          views,
          ...dimensions,
          modelStatus: 'needs_photo',
          modelError: message.slice(0, 300),
          seller: req.user._id,
        });
        return res.status(201).json({ product: toPublicJSON(refused), photoCheck });
      }
    }

    // A listing can be added without spending a generation: the seller (or the person adding
    // products for them) sends generate=false. Without this every new listing claimed one of
    // the two daily runs the free allowance pays for, whether or not anyone wanted a model.
    const wantsGeneration = !model && String(req.body.generate ?? '').toLowerCase() !== 'false';

    const product = await Product.create({
      name,
      description,
      price: numericPrice,
      imageUrl: await storeUpload(imageFile),
      views,
      ...dimensions,
      modelUrl: await storeUpload(model),
      modelUrlIos: await storeUpload(modelIos),
      modelStatus: model ? 'ready' : wantsGeneration ? 'pending' : 'no_model',
      seller: req.user._id,
    });

    if (wantsGeneration) {
      enqueueModelGeneration(product._id).catch((err) =>
        console.error('[model-generation] could not start a job:', err.message)
      );
    }

    // A model uploaded with the product goes out at the product's real size, so Quick Look
    // and Scene Viewer open it true size without our page.
    if (product.modelUrl) await bakeStoredModel(product);

    res.status(201).json({ product: toPublicJSON(product) });
  } catch (err) {
    next(err);
  }
}

// POST /api/products/:id/parts - build this product's model from a parts list written by
// hand, through the same assembler and storage the automated path uses.
export async function buildProductFromParts(req, res, next) {
  try {
    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ error: 'Product not found' });
    if (!product.seller.equals(req.user._id)) {
      return res.status(403).json({ error: 'You can only edit your own products' });
    }

    const { manifest } = await buildModelFromParts({ productId: String(product._id), parts: req.body });
    const fresh = await Product.findById(product._id);
    res.json({ product: toPublicJSON(fresh), manifest });
  } catch (err) {
    if (err instanceof PartsValidationError) return res.status(400).json({ error: err.message });
    next(err);
  }
}

// PATCH /api/products/:id/model - manual 3D upload (or replacement) by the owner.
// multipart/form-data: model (.glb, required here), modelIos (.usdz, optional).
// Writes the same fields as the generation job.
export async function attachProductModel(req, res, next) {
  try {
    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ error: 'Product not found' });
    if (!product.seller.equals(req.user._id)) {
      return res.status(403).json({ error: 'You can only edit your own products' });
    }

    const files = req.files || {};
    const model = files.model?.[0];
    const modelIos = files.modelIos?.[0];
    if (!model) {
      return res.status(400).json({ error: 'Upload the 3D model as .glb (field name: model)' });
    }

    // Replace the previous model revision instead of piling up GridFS files.
    if (product.modelUrl) await deleteByName(product.modelUrl.split('/').pop());
    product.modelUrl = await storeUpload(model);
    if (modelIos) product.modelUrlIos = await storeUpload(modelIos);
    product.modelStatus = 'ready';
    product.modelError = null;
    await product.save();
    // The replacement goes out at the product's real size.
    await bakeStoredModel(product);

    res.json({ product: toPublicJSON(product) });
  } catch (err) {
    next(err);
  }
}

// DELETE /api/products/:id/model - take a model off a listing.
//
// A model that came out structurally wrong - a missing part, a half-built silhouette - is
// worse than no model: the listing is live and a buyer sees the wrong thing. Removing it
// puts the listing back on its photo, which is honest, and leaves it claimable through
// Retry for a rebuild. The photo and every other field are untouched.
export async function removeProductModel(req, res, next) {
  try {
    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ error: 'Product not found' });
    if (!product.seller.equals(req.user._id)) {
      return res.status(403).json({ error: 'You can only edit your own products' });
    }
    // Taking the model away mid-build would race the job that is about to write one back.
    if (product.modelStatus === 'processing' || product.modelStatus === 'pending') {
      return res.status(409).json({ error: 'A model is being built for this product right now' });
    }

    const previous = product.modelUrl;
    const previousIos = product.modelUrlIos;
    product.modelUrl = null;
    product.modelUrlIos = null;
    product.modelStatus = 'no_model';
    product.modelError = null;
    await product.save();
    // Only after the product stops pointing at them, so a failed save never loses the files.
    await removeStored(previous);
    await removeStored(previousIos);

    res.json({ product: toPublicJSON(product) });
  } catch (err) {
    next(err);
  }
}

// POST /api/products/:id/model/from-video - build the model from a video of the product.
//
// The seller walks around the piece filming it. The frames are picked, the room is cut out of
// each one, the frames that disagree with the rest are dropped, and TRELLIS multi-image runs
// once on what is left. The listing photo is untouched: the video feeds the model only.
//
// The work runs in the background and the caller polls the job, because a clip takes minutes
// and no host keeps a request open that long.
export async function buildModelFromVideo(req, res, next) {
  try {
    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ error: 'Product not found' });
    if (!product.seller.equals(req.user._id)) {
      return res.status(403).json({ error: 'You can only edit your own products' });
    }
    const video = req.file;
    if (!video) return res.status(400).json({ error: 'Send the video as field name: video' });

    // The buffer lives only for this request, so it is written out for ffmpeg to read.
    const videoPath = path.join(os.tmpdir(), `product-video-${Date.now()}.mp4`);
    await fs.writeFile(videoPath, video.buffer);

    const jobId = await startVideoBuild(product, videoPath, {
      attach: req.body.attach !== 'false',
      // "single" builds the same clip's first good frame through the photo provider, so a
      // video build can be judged against what a photo would have given.
      mode: req.body.mode === 'single' ? 'single' : 'multi',
    });
    res.status(202).json({ jobId, status: 'queued' });
  } catch (err) {
    next(err);
  }
}

// GET /api/products/video-build/:jobId - how that build is going, and what it found.
export async function getVideoBuildStatus(req, res) {
  const job = getVideoBuild(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'No such build' });
  res.json({ job });
}

// POST /api/products/:id/model/retry - re-run generation for a product that has no model
export async function retryProductModel(req, res, next) {
  try {
    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ error: 'Product not found' });
    if (!product.seller.equals(req.user._id)) {
      return res.status(403).json({ error: 'You can only edit your own products' });
    }
    // Retry, and Regenerate 3D, are the same action: build this product's model again
    // from the photo already stored on it. A ready model is replaced only here, by its
    // own seller, and a product that already has a live job is left to that job.
    const start = await enqueueModelGeneration(product._id, { allowReady: true });
    if (!start.started) {
      return res.status(409).json({ error: 'A model is already being built for this product' });
    }

    const fresh = await Product.findById(product._id);
    res.json({ product: toPublicJSON(fresh) });
  } catch (err) {
    next(err);
  }
}

// PATCH /api/products/:id - owner edits the name, details, price, image and/or model.
// multipart/form-data, every field optional: name, description, price, image, model, modelIos.
// A replaced image or model is deleted from GridFS so no orphan revisions are left behind.
export async function updateProduct(req, res, next) {
  try {
    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ error: 'Product not found' });
    if (!product.seller.equals(req.user._id)) {
      return res.status(403).json({ error: 'You can only edit your own products' });
    }

    const { name, description, price, hidden } = req.body;
    const files = req.files || {};
    const image = files.image?.[0];
    const model = files.model?.[0];
    const modelIos = files.modelIos?.[0];

    if (name !== undefined) {
      if (!String(name).trim()) return res.status(400).json({ error: 'name cannot be empty' });
      product.name = String(name).trim();
    }
    if (description !== undefined) {
      if (!String(description).trim()) return res.status(400).json({ error: 'description cannot be empty' });
      product.description = String(description).trim();
    }
    if (price !== undefined && price !== '') {
      const numericPrice = Number(price);
      if (Number.isNaN(numericPrice) || numericPrice < 0) {
        return res.status(400).json({ error: 'price must be a non-negative number' });
      }
      product.price = numericPrice;
    }

    if (hidden !== undefined) {
      product.hidden = hidden === true || hidden === 'true';
    }

    // Real size, so AR can place the model at true size. An empty field clears it.
    try {
      const dimensions = parseDimensions(req.body);
      for (const [field, value] of Object.entries(dimensions)) product[field] = value;
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }

    // Store the new file before dropping the old one, so a failed write can never
    // leave the product pointing at an image that is already gone.
    if (image) {
      const previous = product.imageUrl;
      product.imageUrl = await storeUpload(image);
      await removeStored(previous);
    }
    if (model) {
      const previous = product.modelUrl;
      product.modelUrl = await storeUpload(model);
      product.modelStatus = 'ready';
      product.modelError = null;
      await removeStored(previous);
    }
    if (modelIos) {
      const previous = product.modelUrlIos;
      product.modelUrlIos = await storeUpload(modelIos);
      await removeStored(previous);
    }

    // Extra angles can be added to a listing that already exists. Each side is replaced
    // on its own, and the file it replaces is dropped only after the new one is stored.
    for (const [field, side] of [
      ['viewFront', 'front'],
      ['viewLeft', 'left'],
      ['viewRight', 'right'],
      ['viewBack', 'back'],
    ]) {
      const file = files[field]?.[0];
      if (!file) continue;
      const previous = product.views?.[side];
      product.views = { ...(product.views || {}), [side]: await storeUpload(file) };
      product.markModified('views');
      await removeStored(previous);
    }

    await product.save();

    // A new model, or a new size for an existing one, is baked before the seller sees the
    // page again: the stored file has to carry the real size for Quick Look and Scene Viewer.
    const sizeChanged = ['widthCm', 'heightCm', 'depthCm'].some((field) => field in req.body);
    if (model || sizeChanged) await bakeStoredModel(product);

    res.json({ product: toPublicJSON(product) });
  } catch (err) {
    next(err);
  }
}

// POST /api/products/preflight - is this photo worth a GPU run, and what would a crop keep?
// The dashboard calls this the moment a photo is picked, so the seller sees the verdict and
// an acceptable crop before anything is spent.
export async function preflightProductPhoto(req, res, next) {
  try {
    const image = (req.files || {}).image?.[0];
    if (!image) return res.status(400).json({ error: 'Send the photo as field name: image' });
    const result = await preflightPhoto(image.buffer);
    res.json(result);
  } catch (err) {
    next(err);
  }
}

// DELETE /api/products/:id - owner removes a product and every file stored for it.
export async function deleteProduct(req, res, next) {
  try {
    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ error: 'Product not found' });
    if (!product.seller.equals(req.user._id)) {
      return res.status(403).json({ error: 'You can only delete your own products' });
    }

    const assets = [product.imageUrl, product.modelUrl, product.modelUrlIos];
    await product.deleteOne();
    for (const url of assets) await removeStored(url);

    res.json({ deleted: true, id: req.params.id });
  } catch (err) {
    next(err);
  }
}
