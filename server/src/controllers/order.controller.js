import crypto from 'node:crypto';
import mongoose from 'mongoose';
import Order from '../models/Order.js';
import Product from '../models/Product.js';

const MAX_LINES = 20;
const MAX_QTY = 99;

function bad(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  return err;
}

// A phone number a courier can actually dial: digits once the spaces, dashes and brackets
// a person types are gone, with an optional leading + for a country code.
function normalizePhone(raw) {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/[\s()\-.]/g, '');
  if (!/^\+?\d{7,15}$/.test(cleaned)) return null;
  return cleaned;
}

// The browser's buyer number, checked before it is hashed. Sixteen to 128 hex characters:
// long enough that it cannot be guessed, and the same shape the client generates.
function hashBuyerToken(raw) {
  const token = String(raw ?? '').trim();
  if (!/^[a-f0-9]{16,128}$/i.test(token)) return null;
  return crypto.createHash('sha256').update(token).digest('hex');
}

function cleanText(value, max) {
  const text = String(value ?? '').trim();
  return text ? text.slice(0, max) : null;
}

// What a buyer, or the seller of one of the lines, is allowed to see. When a seller asks,
// only his own lines are returned, with the total of those lines: a shop does not get to
// read the other shops' part of the same order.
function publicOrder(order, sellerId) {
  const items = (order.items || [])
    .filter((item) => !sellerId || String(item.seller) === String(sellerId))
    .map((item) => ({
      product: item.product,
      name: item.name,
      price: item.price,
      qty: item.qty,
      imageUrl: item.imageUrl,
      lineTotal: item.price * item.qty,
    }));

  return {
    id: order._id,
    buyerName: order.buyerName,
    phone: order.phone,
    address: order.address,
    note: order.note,
    items,
    total: items.reduce((sum, item) => sum + item.lineTotal, 0),
    paymentMethod: order.paymentMethod,
    status: order.status,
    createdAt: order.createdAt,
  };
}

// POST /api/orders - a buyer's cash-on-delivery order. No account needed: a shop that
// makes a first-time buyer register loses the sale, and the courier only needs a name and
// a phone number to deliver.
export async function createOrder(req, res, next) {
  try {
    const { items, buyerName, phone, address, note } = req.body || {};

    if (!Array.isArray(items) || items.length === 0) throw bad('The cart is empty.');
    if (items.length > MAX_LINES) throw bad(`An order can hold at most ${MAX_LINES} different products.`);

    const name = cleanText(buyerName, 80);
    if (!name || name.length < 2) throw bad('Enter the name the courier should ask for.');

    const tel = normalizePhone(phone);
    if (!tel) throw bad('Enter a phone number the courier can call, 7 to 15 digits.');

    // The same product can arrive twice from a cart that was edited in two tabs; one line
    // per product, with the quantities added, keeps the order and the total unambiguous.
    const wanted = new Map();
    for (const line of items) {
      const id = String(line?.productId ?? line?.product ?? '').trim();
      const qty = Number(line?.qty);
      if (!mongoose.isValidObjectId(id)) throw bad('A cart line does not name a product.');
      if (!Number.isInteger(qty) || qty < 1 || qty > MAX_QTY) {
        throw bad(`Quantity must be a whole number from 1 to ${MAX_QTY}.`);
      }
      wanted.set(id, (wanted.get(id) || 0) + qty);
    }

    const products = await Product.find({ _id: { $in: [...wanted.keys()] } });
    const byId = new Map(products.map((product) => [String(product._id), product]));

    const lines = [];
    for (const [id, qty] of wanted) {
      const product = byId.get(id);
      // A hidden or deleted product is not for sale, even if it is still in a cart that was
      // filled before it was taken down.
      if (!product || product.hidden) {
        throw bad('One of the products is no longer for sale. Remove it from the cart and try again.', 409);
      }
      lines.push({
        product: product._id,
        seller: product.seller,
        name: product.name,
        // The shelf price, never the price the browser sent: the total a buyer agrees to is
        // the shop's number, and a stale cart cannot underpay an order.
        price: product.price,
        qty,
        imageUrl: product.imageUrl,
      });
    }

    const order = await Order.create({
      buyerToken: hashBuyerToken(req.body?.buyerToken ?? req.get('x-buyer-token')),
      buyerName: name,
      phone: tel,
      address: cleanText(address, 300),
      note: cleanText(note, 500),
      items: lines,
      total: lines.reduce((sum, line) => sum + line.price * line.qty, 0),
      paymentMethod: 'cod',
    });

    return res.status(201).json({ order: publicOrder(order) });
  } catch (err) {
    return next(err);
  }
}

// GET /api/orders/buyer - the buyer's own order list. The browser sends the number it kept
// from the first order in X-Buyer-Token; no account, no password, and no way to read anyone
// else's orders without their number.
export async function listBuyerOrders(req, res, next) {
  try {
    const hash = hashBuyerToken(req.get('x-buyer-token'));
    if (!hash) throw bad('This browser has no order history yet.');

    const orders = await Order.find({ buyerToken: hash }).sort({ createdAt: -1 }).limit(100);
    return res.json({ orders: orders.map((order) => publicOrder(order)) });
  } catch (err) {
    return next(err);
  }
}

// GET /api/orders/mine - the seller's order book: everything that contains his products,
// newest first, with the buyer's name and number ready to call.
export async function listMyOrders(req, res, next) {
  try {
    const orders = await Order.find({ 'items.seller': req.user._id }).sort({ createdAt: -1 }).limit(100);
    return res.json({ orders: orders.map((order) => publicOrder(order, req.user._id)) });
  } catch (err) {
    return next(err);
  }
}

// PATCH /api/orders/:id/status - the two things a seller does with an order: hand it over
// (delivered) or call it off (canceled).
const SELLER_STATUSES = ['delivered', 'canceled'];

export async function setOrderStatus(req, res, next) {
  try {
    const status = String(req.body?.status ?? '');
    if (!SELLER_STATUSES.includes(status)) {
      throw bad('A seller can mark an order delivered or canceled.');
    }
    if (!mongoose.isValidObjectId(req.params.id)) throw bad('Unknown order.');

    const order = await Order.findOne({ _id: req.params.id, 'items.seller': req.user._id });
    if (!order) throw bad('No order with that id in your shop.', 404);

    order.status = status;
    await order.save();
    return res.json({ order: publicOrder(order, req.user._id) });
  } catch (err) {
    return next(err);
  }
}
