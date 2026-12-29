import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, assetUrl } from '../api.js';
import { formatPrice } from '../format.js';
import { useAuth } from '../context/AuthContext.jsx';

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

// A shop's status, said the way a buyer reads it. A multi-shop order can be at different
// stages in different shops, so this is asked per shop rather than once for the order.
const SHOP_STATUS = {
  new: 'On its way',
  delivered: 'Delivered',
  canceled: 'Canceled',
};

function when(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString();
}

/**
 * The buyer's own order book. Orders belong to the account, not to the phone, so the same
 * history is here whether he ordered on this laptop, his phone, or a friend's browser.
 */
export default function MyOrders() {
  const { user } = useAuth();
  const [orders, setOrders] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    api('/orders/buyer')
      .then((data) => {
        setOrders(data.orders || []);
        setError('');
      })
      .catch((err) => setError(err.message))
      .finally(() => setLoading(false));
  }, []);

  if (loading) return <p className="loading">Loading your orders...</p>;

  if (orders.length === 0) {
    return (
      <section className="empty">
        <h2>No orders yet</h2>
        <p>
          Orders you place with this account appear here, with their status until they arrive.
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
          Every order you placed with this account, newest first. Cash on delivery.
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

              {order.shops && order.shops.length > 1 && (
                <ul className="order-shops">
                  {order.shops.map((shop) => (
                    <li key={shop.name || shop.status}>
                      <span className="order-shop-name">{shop.name || 'Shop'}</span>
                      <span className={`status-pill status-${shop.status}`}>
                        {SHOP_STATUS[shop.status] || shop.status}
                      </span>
                      <span className="muted">{formatPrice(shop.total)}</span>
                    </li>
                  ))}
                </ul>
              )}

              <ul className="order-items">
                {order.items.map((item) => (
                  <li key={String(item.product)}>
                    <span className="order-item-name">
                      {item.imageUrl && (
                        <img src={assetUrl(item.imageUrl)} alt="" className="order-item-thumb" />
                      )}
                      <span>
                        {item.qty} × {item.name}
                        {item.storeName && <span className="order-store">from {item.storeName}</span>}
                        {order.shops && order.shops.length > 1 && (
                          <span className="order-store">
                            {SHOP_STATUS[item.status] || item.status}
                          </span>
                        )}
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
