import Product from '../models/Product.js';
import { enqueueModelGeneration } from '../services/modelGeneration.service.js';
import { saveBuffer, uniqueFilename, deleteByName } from '../storage/gridfs.js';

// URLs are stored root-relative ("/uploads/x.png") so the same API works whether the
// client reaches it through the Vite proxy or by LAN IP.
function toPublicJSON(product) {
  return {
    id: product._id,
    name: product.name,
    description: product.description,
    price: product.price,
    imageUrl: product.imageUrl,
    modelUrl: product.modelUrl,
    modelUrlIos: product.modelUrlIos,
    modelStatus: product.modelStatus,
    seller: product.seller,
    createdAt: product.createdAt,
  };
}

// Files arrive in memory (multer) and go straight into GridFS, so they survive a
// redeploy on hosts with an ephemeral disk. The stored value is still /uploads/<name>.
async function storeUpload(file) {
  if (!file) return null;
  const filename = uniqueFilename(file.originalname);
  await saveBuffer(file.buffer, { filename, contentType: file.mimetype });
  return `/uploads/${filename}`;
}

// GET /api/products - public grid
export async function listProducts(req, res, next) {
  try {
    const products = await Product.find().sort({ createdAt: -1 }).populate('seller', 'name');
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
    res.json({ products: products.map(toPublicJSON) });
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
    const { name, description, price } = req.body;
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

    const product = await Product.create({
      name,
      description,
      price: numericPrice,
      imageUrl: await storeUpload(image),
      modelUrl: await storeUpload(model),
      modelUrlIos: await storeUpload(modelIos),
      modelStatus: model ? 'ready' : 'pending',
      seller: req.user._id,
    });

    if (!model) enqueueModelGeneration(product._id);

    res.status(201).json({ product: toPublicJSON(product) });
  } catch (err) {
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

    res.json({ product: toPublicJSON(product) });
  } catch (err) {
    next(err);
  }
}

// POST /api/products/:id/model/retry - re-run generation for a product that has no model
export async function retryProductModel(req, res, next) {
  try {
    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ error: 'Product not found' });
    if (!product.seller.equals(req.user._id)) {
      return res.status(403).json({ error: 'You can only edit your own products' });
    }
    if (product.modelStatus === 'ready' || product.modelStatus === 'processing') {
      return res.status(409).json({ error: `Model is already ${product.modelStatus}` });
    }

    product.modelStatus = 'pending';
    product.modelError = null;
    await product.save();
    enqueueModelGeneration(product._id);

    res.json({ product: toPublicJSON(product) });
  } catch (err) {
    next(err);
  }
}
