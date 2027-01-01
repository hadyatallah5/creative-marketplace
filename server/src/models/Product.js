import mongoose from 'mongoose';

export const MODEL_STATUSES = [
  'pending',
  'processing',
  'ready',
  'failed',
  'deferred',
  'waiting',
  'needs_parts',
  'needs_photo',
  // No model at all, on purpose: the real generation was spent or refused and the fast
  // fallback is not stored as a product's model. The product shows its photo and the page
  // reads "model not ready yet" until a real model is built.
  'no_model',
];

const productSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    description: { type: String, required: true, trim: true },
    price: { type: Number, required: true, min: 0 },
    imageUrl: { type: String, required: true },

    // The product's real size in centimetres, entered by the seller. This is what makes AR
    // place the model at true size in the room instead of at whatever scale the generator
    // happened to output: the viewer scales the model so one glTF unit is one metre, then
    // ar-scale="fixed" keeps it there. Null means the seller has not given a size, and the
    // viewer falls back to the old auto-scaled placement rather than a guessed one.
    widthCm: { type: Number, default: null, min: 0 },
    heightCm: { type: Number, default: null, min: 0 },
    depthCm: { type: Number, default: null, min: 0 },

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

    // One plain sentence about the model the seller ended up with ("the real one did not
    // come through, this is the fast version"). Not an error: the product is usable.
    modelNotice: { type: String, default: null },

    // Which generator actually produced the model that is being served - trellis2,
    // instantmesh, hunyuan3d or parts - and, when it is not the first choice, the error the
    // first choice gave. The dashboard shows both, so a fallback is visible without a log.
    modelProvider: { type: String, default: null },
    modelFallbackReason: { type: String, default: null },

    // How many times a generation job has been started for this product. The job lives in
    // the server's memory, so a restart loses it; modelRecovery.service.js re-enqueues an
    // interrupted product at boot and uses this counter to stop after a bounded number of
    // attempts instead of retrying a product that cannot be built on every deploy.
    modelAttempts: { type: Number, default: 0 },

    // When the running job started. Diagnostic only: it is what tells a stuck product
    // apart from one that is genuinely still working.
    modelJobAt: { type: Date, default: null },

    // Set while the product waits for a congested free model pool: the next single attempt,
    // and the moment after which it stops waiting and says "try tomorrow" instead.
    modelNextAttemptAt: { type: Date, default: null, index: true },
    modelWaitUntil: { type: Date, default: null },

    // The job that owns this product right now, and the last time it proved it was alive.
    // One product gets one job: a second instance only takes the product over when the
    // claim has stopped being refreshed, which means its process is gone.
    modelClaimId: { type: String, default: null },
    modelClaimAt: { type: Date, default: null, index: true },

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

    // Who wrote the parts list: the vision model ("vision") or a person finishing a build
    // by hand while the free pool refused ("manual"). Same assembler either way.
    modelSource: { type: String, default: null },

    // Hidden listings stay in the seller's own dashboard but never appear in the shop.
    hidden: { type: Boolean, default: false, index: true },

    seller: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  },
  { timestamps: true }
);

export default mongoose.model('Product', productSchema);
