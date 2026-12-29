import mongoose from 'mongoose';
import Order from '../models/Order.js';
import Product from '../models/Product.js';
import User from '../models/User.js';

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

function cleanText(value, max) {
  const text = String(value ?? '').trim();
  return text ? text.slice(0, max) : null;
}

// One shop's status for its own lines. An order written before per-shop status existed has
// no entries, and every shop reads the order's old global status for its lines.
export function statusForSeller(order, sellerId) {
  const entry = (order.sellerStatus || []).find((row) => String(row.seller) === String(sellerId));
  return entry ? entry.status : order.status;
}

// The order-level status is a summary of the shops, never a thing a single shop can set on
// another shop's behalf: delivered only when every shop has delivered, canceled only when
// every shop has canceled, otherwise it is still in progress.
function summarizeStatus(order) {
  const rows = order.sellerStatus || [];
  if (!rows.length) return order.status;
  if (rows.every((row) => row.status === 'delivered')) return 'delivered';
  if (rows.every((row) => row.status === 'canceled')) return 'canceled';
  return 'new';
}

// The shops in these orders, by id, so a buyer can see who is sending what.
async function storeNames(orders) {
  const ids = new Set();
  for (const order of orders) for (const item of order.items || []) ids.add(String(item.seller));
  if (!ids.size) return new Map();
  const users = await User.find({ _id: { $in: [...ids] } }).select('name').lean();
  return new Map(users.map((user) => [String(user._id), user.name]));
}

// What a buyer, or the seller of one of the lines, is allowed to see. When a seller asks,
// only his own lines are returned, with the total of those lines and his own status: a shop
// does not get to read the other shops' part of the same order, or act on it.
function publicOrder(order, sellerId, names) {
  const items = (order.items || [])
    .filter((item) => !sellerId || String(item.seller) === String(sellerId))
    .map((item) => ({
      product: item.product,
      name: item.name,
      price: item.price,
      qty: item.qty,
      imageUrl: item.imageUrl,
      lineTotal: item.price * item.qty,
      // Who is sending this line, and where that shop has got to with it.
      storeName: (names && names.get(String(item.seller))) || null,
      status: statusForSeller(order, item.seller),
    }));

  // The buyer's view of a multi-shop order: one row per shop, so a parcel that arrives from
  // one shop and not another reads correctly instead of collapsing to one status.
  const shops = [];
  if (!sellerId) {
    const byShop = new Map();
    for (const item of items) {
      const key = String(item.storeName || 'shop');
      const row = byShop.get(key) || { name: item.storeName, status: item.status, total: 0 };
      row.total += item.lineTotal;
      // A shop's own lines all carry that shop's status; the last one wins and they agree.
      row.status = item.status;
      byShop.set(key, row);
    }
    shops.push(...byShop.values());
  }

  return {
    id: order._id,
    buyerName: order.buyerName,
    phone: order.phone,
    address: order.address,
    note: order.note,
    items,
    shops,
    total: items.reduce((sum, item) => sum + item.lineTotal, 0),
    paymentMethod: order.paymentMethod,
    status: sellerId ? statusForSeller(order, sellerId) : summarizeStatus(order),
    createdAt: order.createdAt,
  };
}

// POST /api/orders - a signed-in buyer's cash-on-delivery order. The account is what makes
// the order belong to someone: the same person sees it again from any phone, and the shop
// knows whose order it is. The courier still needs a name and a number for the doorstep,
// so those stay on the order and are prefilled from the account.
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

    // One status row per shop from the start, so the first shop to act is not writing on
    // another shop's behalf.
    const shops = [...new Set(lines.map((line) => String(line.seller)))];
    const order = await Order.create({
      buyer: req.user._id,
      sellerStatus: shops.map((seller) => ({ seller, status: 'new', updatedAt: new Date() })),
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

// GET /api/orders/buyer - the signed-in user's own order list, from any device.
export async function listBuyerOrders(req, res, next) {
  try {
    const orders = await Order.find({ buyer: req.user._id }).sort({ createdAt: -1 }).limit(100);
    const names = await storeNames(orders);
    return res.json({ orders: orders.map((order) => publicOrder(order, null, names)) });
  } catch (err) {
    return next(err);
  }
}

// GET /api/orders/mine - the seller's order book: everything that contains his products,
// newest first, with the buyer's name and number ready to call.
export async function listMyOrders(req, res, next) {
  try {
    const orders = await Order.find({ 'items.seller': req.user._id }).sort({ createdAt: -1 }).limit(100);
    return res.json({ orders: orders.map((order) => publicOrder(order, req.user._id, null)) });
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

    // An order placed before per-shop status existed carries one global status. The first
    // shop to act writes that status down for the other shops as it stands, so their history
    // is kept exactly as it was and only this shop's own lines change.
    const shops = [...new Set((order.items || []).map((item) => String(item.seller)))];
    if (!(order.sellerStatus || []).length) {
      order.sellerStatus = shops.map((seller) => ({
        seller,
        status: order.status,
        updatedAt: order.updatedAt || order.createdAt || new Date(),
      }));
    }
    const mine = order.sellerStatus.find((row) => String(row.seller) === String(req.user._id));
    if (mine) {
      mine.status = status;
      mine.updatedAt = new Date();
    } else {
      order.sellerStatus.push({ seller: req.user._id, status, updatedAt: new Date() });
    }

    order.status = summarizeStatus(order);
    order.markModified('sellerStatus');
    await order.save();
    return res.json({ order: publicOrder(order, req.user._id, null) });
  } catch (err) {
    return next(err);
  }
}

// GET /api/orders/new-count - how many of this seller's orders are still new. One count, no
// list, no join: the navbar asks for it once a minute and nothing else moves.
export async function newOrderCount(req, res, next) {
  try {
    const me = req.user._id;
    const rows = await Order.aggregate([
      { $match: { 'items.seller': me } },
      {
        $project: {
          status: {
            $let: {
              vars: {
                mine: {
                  $filter: {
                    input: { $ifNull: ['$sellerStatus', []] },
                    as: 'row',
                    cond: { $eq: ['$$row.seller', me] },
                  },
                },
              },
              in: { $ifNull: [{ $arrayElemAt: ['$$mine.status', 0] }, '$status'] },
            },
          },
        },
      },
      { $match: { status: 'new' } },
      { $count: 'count' },
    ]);
    return res.json({ count: rows[0]?.count || 0 });
  } catch (err) {
    return next(err);
  }
}
