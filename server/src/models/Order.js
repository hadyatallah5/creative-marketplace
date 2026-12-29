import mongoose from 'mongoose';

export const ORDER_STATUSES = ['new', 'delivered', 'canceled'];

// One line of an order. The name and the price are copied at the moment the buyer orders:
// a seller can rename or reprice a product tomorrow, and the order he accepted yesterday
// must still say what was agreed. `seller` is copied too, so a product that is later
// deleted from the shop still tells the order whose shop it belongs to.
const orderItemSchema = new mongoose.Schema(
  {
    product: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
    seller: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    name: { type: String, required: true },
    price: { type: Number, required: true, min: 0 },
    qty: { type: Number, required: true, min: 1, max: 99 },
    imageUrl: { type: String, default: null },
  },
  { _id: false }
);

const orderSchema = new mongoose.Schema(
  {
    // A cash-on-delivery order needs the two things a courier uses: who to ask for and
    // which number to call. No account, no password, no card.
    buyerName: { type: String, required: true, trim: true },
    phone: { type: String, required: true, trim: true },
    address: { type: String, trim: true, default: null },
    note: { type: String, trim: true, default: null },

    items: {
      type: [orderItemSchema],
      validate: {
        validator: (value) => Array.isArray(value) && value.length > 0,
        message: 'An order needs at least one product',
      },
    },

    // Each shop's own status for its own lines. A multi-shop order used to carry one status
    // for the whole order, so any shop in it could mark another shop's sale delivered. An
    // order written before this existed has no entries at all, and every shop reads the old
    // global status for its lines - no old order is rewritten to fit the new shape.
    sellerStatus: {
      type: [
        new mongoose.Schema(
          {
            seller: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
            status: { type: String, enum: ORDER_STATUSES, default: 'new' },
            updatedAt: { type: Date, default: Date.now },
          },
          { _id: false }
        ),
      ],
      default: [],
    },

    // The sum of the lines, worked out on the server from the shelf prices.
    total: { type: Number, required: true, min: 0 },

    // Cash on delivery is the only way to pay in this shop. It is stored on the order so a
    // later payment method can be added without guessing what an old order meant.
    paymentMethod: { type: String, enum: ['cod'], default: 'cod' },

    status: { type: String, enum: ORDER_STATUSES, default: 'new', index: true },

    // The account that placed the order. An order has to belong to someone, so placing one
    // needs a signed-in user, and the same account sees the same order history from any
    // phone. Orders placed before this existed have no buyer: they are still readable by the
    // seller, and they are why this is not marked required.
    buyer: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
  },
  { timestamps: true }
);

// The seller's own list: newest first, only the orders that contain one of his products.
orderSchema.index({ 'items.seller': 1, createdAt: -1 });

export default mongoose.model('Order', orderSchema);
