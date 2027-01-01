import { Router } from 'express';
import {
  attachProductModel,
  buildProductFromParts,
  createProduct,
  deleteProduct,
  getProduct,
  listMyProducts,
  listProducts,
  buildModelFromVideo,
  getVideoBuildStatus,
  preflightProductPhoto,
  removeProductModel,
  retryProductModel,
  updateProduct,
} from '../controllers/product.controller.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { ledgerState, refusalMessage } from '../services/gpuLedger.service.js';
import { uploadProductAssets, uploadProductVideo } from '../middleware/upload.js';

const router = Router();

router.get('/', listProducts);
router.get('/mine', requireAuth, requireRole('seller'), listMyProducts);

// What the seller is about to spend, in his own words, before he spends it. The dashboard
// shows this next to the generate button so a real 3D generation is never a surprise.
router.get('/generation/quota', requireAuth, requireRole('seller'), async (req, res, next) => {
  try {
    const state = await ledgerState();
    res.json({
      quota: {
        used: state.used,
        budget: state.budget,
        remaining: state.remaining,
        spent: state.spent,
        resetsAt: state.resetsAt,
        message: state.remaining > 0 && !state.spent ? null : refusalMessage(state),
      },
    });
  } catch (err) {
    next(err);
  }
});
// Before any run is spent: judge the photo, and hand back an acceptable crop.
router.post('/preflight', requireAuth, requireRole('seller'), uploadProductAssets, preflightProductPhoto);
router.get('/:id', getProduct);

router.post('/', requireAuth, requireRole('seller'), uploadProductAssets, createProduct);
router.patch('/:id/model', requireAuth, requireRole('seller'), uploadProductAssets, attachProductModel);
router.post('/:id/model/retry', requireAuth, requireRole('seller'), retryProductModel);
// Take a wrong model off a listing: the listing stays live on its photo and stays claimable.
router.delete('/:id/model', requireAuth, requireRole('seller'), removeProductModel);
// Build the model from a video of the product: frames, cut-outs, one multi-image run.
router.post('/:id/model/from-video', requireAuth, requireRole('seller'), uploadProductVideo, buildModelFromVideo);
router.get('/video-build/:jobId', requireAuth, getVideoBuildStatus);
// Finish a build by hand when the free pool refuses: the same assembler, a human author.
router.post('/:id/parts', requireAuth, requireRole('seller'), buildProductFromParts);
router.patch('/:id', requireAuth, requireRole('seller'), uploadProductAssets, updateProduct);
router.delete('/:id', requireAuth, requireRole('seller'), deleteProduct);

export default router;
