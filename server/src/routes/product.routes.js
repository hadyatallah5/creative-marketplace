import { Router } from 'express';
import {
  attachProductModel,
  createProduct,
  getProduct,
  listMyProducts,
  listProducts,
  retryProductModel,
} from '../controllers/product.controller.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { uploadProductAssets } from '../middleware/upload.js';

const router = Router();

router.get('/', listProducts);
router.get('/mine', requireAuth, requireRole('seller'), listMyProducts);
router.get('/:id', getProduct);

router.post('/', requireAuth, requireRole('seller'), uploadProductAssets, createProduct);
router.patch('/:id/model', requireAuth, requireRole('seller'), uploadProductAssets, attachProductModel);
router.post('/:id/model/retry', requireAuth, requireRole('seller'), retryProductModel);

export default router;
