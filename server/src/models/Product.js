import mongoose from 'mongoose';

export const MODEL_STATUSES = ['pending', 'processing', 'ready', 'failed'];

const productSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    description: { type: String, required: true, trim: true },
    price: { type: Number, required: true, min: 0 },
    imageUrl: { type: String, required: true },

    // 3D assets for <model-viewer>. Android uses the GLB, iOS Quick Look needs a USDZ.
    // Both are written by the same two paths: the background generation job started at
    // product creation, or a manual upload from the seller dashboard.
    modelUrl: { type: String, default: null },
    modelUrlIos: { type: String, default: null },

    // pending -> processing -> ready | failed. Buyers only get the AR button when ready.
    modelStatus: { type: String, enum: MODEL_STATUSES, default: 'pending', index: true },
    modelError: { type: String, default: null },

    seller: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  },
  { timestamps: true }
);

export default mongoose.model('Product', productSchema);
