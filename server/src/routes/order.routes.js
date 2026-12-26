import { Router } from 'express';
import { createOrder, listMyOrders, setOrderStatus } from '../controllers/order.controller.js';
import { requireAuth, requireRole } from '../middleware/auth.js';

const router = Router();

// A buyer places an order without an account: name, phone, cash on delivery.
router.post('/', createOrder);

// The seller's order book.
router.get('/mine', requireAuth, requireRole('seller'), listMyOrders);
router.patch('/:id/status', requireAuth, requireRole('seller'), setOrderStatus);

export default router;
