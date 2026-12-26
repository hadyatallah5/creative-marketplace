import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, assetUrl } from '../api.js';
import { formatPrice } from '../format.js';
import { useCart } from '../context/CartContext.jsx';
import { getBuyerToken } from '../buyer.js';

/**
 * Checkout for a cash-on-delivery shop: the quantity of every line, the name and the phone
 * number the courier needs, and nothing to pay now. The order is placed on the server,
 * which prices it from the shelf, so the total shown here is the total that is stored.
 */
export default function Checkout() {
  const { items, count, total, setQty, remove, clear } = useCart();
  const navigate = useNavigate();
  const [form, setForm] = useState({ buyerName: '', phone: '', address: '', note: '' });
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const [placed, setPlaced] = useState(null);

  function update(field) {
    return (event) => setForm((current) => ({ ...current, [field]: event.target.value }));
  }

  async function submit(event) {
    event.preventDefault();
    setError('');
    setSending(true);
    try {
      const data = await api('/orders', {
        method: 'POST',
        auth: false,
        body: {
          // The browser's own number, so this order can be found again on the My orders page
          // without an account.
          buyerToken: getBuyerToken(),
          buyerName: form.buyerName,
          phone: form.phone,
          address: form.address,
          note: form.note,
          items: items.map((line) => ({ productId: line.id, qty: line.qty })),
        },
      });
      clear();
      setPlaced(data.order);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (err) {
      setError(err.message);
    } finally {
      setSending(false);
    }
  }

  if (placed) {
    return (
      <section className="order-success" role="status">
        <h1>Order placed</h1>
        <p>
          Order number <strong>{String(placed.id).slice(-6).toUpperCase()}</strong>. We will call{' '}
          <strong>{placed.phone}</strong> to confirm the delivery.
        </p>
        <ul className="order-items">
          {placed.items.map((item) => (
            <li key={String(item.product)}>
              <span>
                {item.qty} × {item.name}
              </span>
              <span>{formatPrice(item.lineTotal)}</span>
            </li>
          ))}
        </ul>
        <p className="summary-total">
          <span>Pay the courier</span>
          <span>{formatPrice(placed.total)}</span>
        </p>
        <p className="cod-note">Cash on delivery. Nothing was charged now.</p>
        <div className="form-actions">
          <Link to="/my-orders" className="btn btn-primary">
            See my orders
          </Link>
          <Link to="/" className="btn btn-secondary">
            Keep browsing
          </Link>
        </div>
      </section>
    );
  }

  if (items.length === 0) {
    return (
      <section className="empty">
        <h2>Your cart is empty</h2>
        <p>Add a piece from the shop before checking out.</p>
        <Link to="/" className="btn btn-primary">
          Browse products
        </Link>
      </section>
    );
  }

  return (
    <>
      <button type="button" className="back-link" onClick={() => navigate('/cart')}>
        &larr; Back to cart
      </button>

      <div className="page-head">
        <h1>Checkout</h1>
        <p className="lede">Cash on delivery: you pay the courier when the order reaches you.</p>
      </div>

      <form className="checkout-grid" onSubmit={submit}>
        <div className="stack">
          <section className="card">
            <h2>Your order</h2>
            <ul className="cart-list">
              {items.map((line) => (
                <li key={line.id} className="cart-row">
                  <span className="cart-thumb" aria-hidden="true">
                    {line.imageUrl ? <img src={assetUrl(line.imageUrl)} alt="" /> : <span />}
                  </span>
                  <div className="cart-main">
                    <span className="cart-name">{line.name}</span>
                    <p className="cart-unit">{formatPrice(line.price)} each</p>
                    <div className="cart-controls">
                      <div className="qty" role="group" aria-label={`Quantity of ${line.name}`}>
                        <button
                          type="button"
                          onClick={() => setQty(line.id, line.qty - 1)}
                          aria-label="Decrease quantity"
                        >
                          &minus;
                        </button>
                        <input
                          type="number"
                          min="1"
                          max="99"
                          inputMode="numeric"
                          value={line.qty}
                          onChange={(event) => setQty(line.id, event.target.value)}
                          aria-label={`Quantity of ${line.name}`}
                        />
                        <button
                          type="button"
                          onClick={() => setQty(line.id, line.qty + 1)}
                          aria-label="Increase quantity"
                        >
                          +
                        </button>
                      </div>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => remove(line.id)}
                      >
                        Remove
                      </button>
                    </div>
                  </div>
                  <p className="cart-line-total">{formatPrice(line.price * line.qty)}</p>
                </li>
              ))}
            </ul>
          </section>

          <section className="card">
            <h2>Delivery details</h2>
            <div className="form">
              <label className="field">
                <span className="field-label">Name</span>
                <input
                  value={form.buyerName}
                  onChange={update('buyerName')}
                  placeholder="The name the courier should ask for"
                  autoComplete="name"
                  required
                />
              </label>
              <label className="field">
                <span className="field-label">Phone number</span>
                <input
                  value={form.phone}
                  onChange={update('phone')}
                  placeholder="01xxxxxxxxx"
                  inputMode="tel"
                  autoComplete="tel"
                  required
                />
                <span className="field-note">The courier calls this number to arrange the delivery.</span>
              </label>
              <label className="field">
                <span className="field-label">Address (optional)</span>
                <input
                  value={form.address}
                  onChange={update('address')}
                  placeholder="Street, building, floor"
                  autoComplete="street-address"
                />
              </label>
              <label className="field">
                <span className="field-label">Note for the seller (optional)</span>
                <textarea value={form.note} onChange={update('note')} rows={2} />
              </label>
            </div>
          </section>

          <section className="card">
            <h2>Payment</h2>
            <p className="cod-choice">
              <span className="cod-badge">Cash on delivery</span>
              <span>Pay the courier in cash when the order arrives. Nothing is charged now.</span>
            </p>
          </section>
        </div>

        <aside className="card cart-summary">
          <h2>Summary</h2>
          <div className="summary-row">
            <span>Items</span>
            <span>{count}</span>
          </div>
          <div className="summary-row">
            <span>Delivery</span>
            <span className="muted">Paid on delivery</span>
          </div>
          <div className="summary-row summary-total">
            <span>Total</span>
            <span>{formatPrice(total)}</span>
          </div>

          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}

          <button type="submit" className="btn btn-primary btn-block" disabled={sending}>
            {sending ? 'Placing the order...' : 'Place the order'}
          </button>
          <p className="cod-note">Cash on delivery. You pay the courier when it arrives.</p>
        </aside>
      </form>
    </>
  );
}
