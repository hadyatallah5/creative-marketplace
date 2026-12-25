import mongoose from 'mongoose';

export const MODEL_STATUSES = ['pending', 'processing', 'ready', 'failed'];

const productSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    description: { type: String, required: true, trim: true },
    price: { type: Number, required: true, min: 0 },
    imageUrl: { type: String, required: true },

    // Optional extra photos of the same product, one per side. Hunyuan3D-2 accepts them
    // as extra views, which is the only way a single photo's blind side (the knee-hole
    // of a desk, the back of a chair) can be reconstructed instead of guessed. All empty
    // means "generate from the main photo alone", exactly as before.
    views: {
      front: { type: String, default: null },
      left: { type: String, default: null },
      right: { type: String, default: null },
      back: { type: String, default: null },
    },

    // 3D assets for <model-viewer>. Android uses the GLB, iOS Quick Look needs a USDZ.
    // Both are written by the same two paths: the background generation job started at
    // product creation, or a manual upload from the seller dashboard.
    modelUrl: { type: String, default: null },
    modelUrlIos: { type: String, default: null },

    // pending -> processing -> ready | failed. Buyers only get the AR button when ready.
    modelStatus: { type: String, enum: MODEL_STATUSES, default: 'pending', index: true },
    modelError: { type: String, default: null },

    // When the stored GLB was last checked and given a real texture. Unset means never
    // checked, which is how the boot repair finds models made before the bake worked.
    modelBakedAt: { type: Date, default: null },

    // When the stored GLB was last passed through Draco. Unset means it is still served
    // uncompressed, which is how the boot migration finds files written before Draco.
    modelCompressedAt: { type: Date, default: null },

    // The placed-parts list the vision model returned for this product, kept verbatim.
    // It is the only record of what the description step saw, so a complaint about a
    // model can be traced back to a bad description or a bad assembly.
    parts: { type: mongoose.Schema.Types.Mixed, default: null },

    // Hidden listings stay in the seller's own dashboard but never appear in the shop.
    hidden: { type: Boolean, default: false, index: true },

    seller: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  },
  { timestamps: true }
);

export default mongoose.model('Product', productSchema);
