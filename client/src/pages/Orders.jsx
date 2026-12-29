import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { formatPrice } from '../format.js';

const STATUS_LABEL = { new: 'New', delivered: 'Delivered', canceled: 'Canceled' };

function when(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString();
}

/**
 * The seller's order book: every cash-on-delivery order that contains one of his products,
 * newest first, with the buyer's name and phone ready to call. This is the other half of
 * the checkout: a buyer places an order, and the seller sees it arrive.
 */
export default function Orders() {
  const [orders, setOrders] = useState([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState(null);

  // The page keeps itself current: an order can arrive while it is open, and a seller who
  // is watching it should see it appear. One request a minute, and none while the tab is in
  // the background; coming back to the tab refreshes immediately.
  useEffect(() => {
    let alive = true;
    function load() {
      return api('/orders/mine')
        .then((data) => {
          if (!alive) return;
          setOrders(data.orders || []);
          setError('');
        })
        .catch((err) => {
          if (alive) setError(err.message);
        })
        .finally(() => {
          if (alive) setLoading(false);
        });
    }
    load();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') load();
    }, 60000);
    const onVisible = () => {
      if (document.visibilityState === 'visible') load();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      alive = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, []);

  async function setStatus(id, status) {
    setBusyId(id);
    setError('');
    try {
      const data = await api(`/orders/${id}/status`, { method: 'PATCH', body: { status } });
      setOrders((current) => current.map((order) => (order.id === id ? data.order : order)));
    } catch (err) {
      setError(err.message);
    } finally {
      setBusyId(null);
    }
  }

  if (loading) return <p className="loading">Loading orders...</p>;

  return (
    <>
      <div className="page-head">
        <h1>Orders</h1>
        <p className="lede">Cash on delivery. Call the buyer, then mark the order delivered.</p>
      </div>

      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}

      {orders.length === 0 ? (
        <section className="empty">
          <h2>No orders yet</h2>
          <p>When a buyer places an order, it appears here with the name and number to call.</p>
        </section>
      ) : (
        <div className="stack">
          {orders.map((order) => (
            <article key={order.id} className="order-card">
              <div className="order-head">
                <div>
                  <h2>
                    {order.buyerName}
                    <span className={`status-pill status-${order.status}`}>{STATUS_LABEL[order.status]}</span>
                  </h2>
                  <p className="muted">
                    {when(order.createdAt)} · order {String(order.id).slice(-6).toUpperCase()}
                  </p>
                </div>
                <p className="order-total">{formatPrice(order.total)}</p>
              </div>

              <ul className="order-items">
                {order.items.map((item) => (
                  <li key={String(item.product)}>
                    <span>
                      {item.qty} × {item.name}
                    </span>
                    <span>{formatPrice(item.lineTotal)}</span>
                  </li>
                ))}
              </ul>

              <div className="order-buyer">
                <a href={`tel:${order.phone}`} className="btn btn-secondary btn-sm">
                  Call {order.phone}
                </a>
                {order.address && <span className="muted">{order.address}</span>}
                {order.note && <span className="muted">Note: {order.note}</span>}
                <span className="cod-badge">Cash on delivery</span>
              </div>

              {order.status === 'new' && (
                <div className="order-actions">
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={busyId === order.id}
                    onClick={() => setStatus(order.id, 'delivered')}
                  >
                    Mark delivered
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={busyId === order.id}
                    onClick={() => setStatus(order.id, 'canceled')}
                  >
                    Cancel
                  </button>
                </div>
              )}
            </article>
          ))}
        </div>
      )}
    </>
  );
}
