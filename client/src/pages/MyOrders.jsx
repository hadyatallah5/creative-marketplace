import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, assetUrl } from '../api.js';
import { formatPrice } from '../format.js';
import { getBuyerToken } from '../buyer.js';

// The seller's words are "new", "delivered" and "canceled". A buyer reads them as what is
// happening to his parcel, so the page says it that way.
const STATUS = {
  new: {
    label: 'On its way',
    note: 'The seller has your order and will call you to arrange the delivery.',
  },
  delivered: {
    label: 'Delivered',
    note: 'Delivered, and paid in cash to the courier.',
  },
  canceled: {
    label: 'Canceled',
    note: 'This order was canceled by the seller.',
  },
};

function when(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString();
}

/**
 * The buyer's own order book. A guest checkout has no account, so the orders are found
 * through the number this browser kept when the first order was placed. Close the tab,
 * come back tomorrow, and the orders are still here.
 */
export default function MyOrders() {
  const [orders, setOrders] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [hasToken, setHasToken] = useState(false);

  async function load() {
    const token = getBuyerToken({ create: false });
    if (!token) {
      setHasToken(false);
      setLoading(false);
      return;
    }
    setHasToken(true);
    try {
      const data = await api('/orders/buyer', {
        auth: false,
        headers: { 'X-Buyer-Token': token },
      });
      setOrders(data.orders || []);
      setError('');
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    load();
  }, []);

  if (loading) return <p className="loading">Loading your orders...</p>;

  if (!hasToken || orders.length === 0) {
    return (
      <section className="empty">
        <h2>No orders yet</h2>
        <p>
          {hasToken
            ? 'Orders you place from this browser appear here, with their status until they arrive.'
            : 'When you place an order from this browser, it is kept here with its status until it arrives.'}
        </p>
        <Link to="/" className="btn btn-primary">
          Browse products
        </Link>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
      </section>
    );
  }

  return (
    <>
      <div className="page-head">
        <h1>My orders</h1>
        <p className="lede">
          Every order you placed from this browser, newest first. Cash on delivery.
        </p>
      </div>

      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}

      <div className="stack">
        {orders.map((order) => {
          const status = STATUS[order.status] || STATUS.new;
          return (
            <article key={order.id} className="order-card">
              <div className="order-head">
                <div>
                  <h2>
                    Order {String(order.id).slice(-6).toUpperCase()}
                    <span className={`status-pill status-${order.status}`}>{status.label}</span>
                  </h2>
                  <p className="muted">{when(order.createdAt)}</p>
                </div>
                <p className="order-total">{formatPrice(order.total)}</p>
              </div>

              <p className="order-status-note">{status.note}</p>

              <ul className="order-items">
                {order.items.map((item) => (
                  <li key={String(item.product)}>
                    <span className="order-item-name">
                      {item.imageUrl && (
                        <img src={assetUrl(item.imageUrl)} alt="" className="order-item-thumb" />
                      )}
                      <span>
                        {item.qty} × {item.name}
                      </span>
                    </span>
                    <span>{formatPrice(item.lineTotal)}</span>
                  </li>
                ))}
              </ul>

              <div className="order-buyer">
                <span className="cod-badge">Cash on delivery</span>
                {order.address && <span className="muted">{order.address}</span>}
                <span className="muted">We call {order.phone}</span>
              </div>
            </article>
          );
        })}
      </div>
    </>
  );
}
