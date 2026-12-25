import { Router } from 'express';
import {
  attachProductModel,
  buildProductFromParts,
  createProduct,
  deleteProduct,
  getProduct,
  listMyProducts,
  listProducts,
  retryProductModel,
  updateProduct,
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
// Finish a build by hand when the free pool refuses: the same assembler, a human author.
router.post('/:id/parts', requireAuth, requireRole('seller'), buildProductFromParts);
router.patch('/:id', requireAuth, requireRole('seller'), uploadProductAssets, updateProduct);
router.delete('/:id', requireAuth, requireRole('seller'), deleteProduct);

export default router;
