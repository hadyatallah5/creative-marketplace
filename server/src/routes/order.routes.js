import { Router } from 'express';
import { createOrder, listBuyerOrders, listMyOrders, setOrderStatus } from '../controllers/order.controller.js';
import { requireAuth, requireRole } from '../middleware/auth.js';

const router = Router();

// A signed-in buyer places an order: the account owns it, the courier gets a name and a
// phone number, and there is nothing to pay until it arrives.
router.post('/', requireAuth, createOrder);

// The buyer's own order list, from whichever phone or laptop they signed in on.
router.get('/buyer', requireAuth, listBuyerOrders);

// The seller's order book.
router.get('/mine', requireAuth, requireRole('seller'), listMyOrders);
router.patch('/:id/status', requireAuth, requireRole('seller'), setOrderStatus);

export default router;
