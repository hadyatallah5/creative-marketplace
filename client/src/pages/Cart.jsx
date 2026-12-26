import { Link } from 'react-router-dom';
import { assetUrl } from '../api.js';
import { formatPrice } from '../format.js';
import { useCart } from '../context/CartContext.jsx';

export default function Cart() {
  const { items, count, total, setQty, remove, clear } = useCart();

  if (items.length === 0) {
    return (
      <section className="empty">
        <h2>Your cart is empty</h2>
        <p>Add a piece from the shop and it will wait for you here.</p>
        <Link to="/" className="btn btn-primary">
          Browse products
        </Link>
      </section>
    );
  }

  return (
    <>
      <div className="page-head">
        <h1>Your cart</h1>
        <p className="lede">
          {count} {count === 1 ? 'item' : 'items'} waiting. Set the quantity, then continue to
          checkout.
        </p>
      </div>

      <div className="checkout-grid">
        <ul className="cart-list">
          {items.map((line) => (
            <li key={line.id} className="cart-row">
              <Link to={`/products/${line.id}`} className="cart-thumb" tabIndex={-1} aria-hidden="true">
                {line.imageUrl ? <img src={assetUrl(line.imageUrl)} alt="" /> : <span />}
              </Link>

              <div className="cart-main">
                <Link to={`/products/${line.id}`} className="cart-name">
                  {line.name}
                </Link>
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
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => remove(line.id)}>
                    Remove
                  </button>
                </div>
              </div>

              <p className="cart-line-total">{formatPrice(line.price * line.qty)}</p>
            </li>
          ))}
        </ul>

        <aside className="card cart-summary">
          <h2>Order summary</h2>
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
          <Link to="/checkout" className="btn btn-primary btn-block">
            Continue to checkout
          </Link>
          <button type="button" className="btn btn-ghost btn-block" onClick={clear}>
            Empty the cart
          </button>
          <p className="cod-note">Cash on delivery. You pay the courier when it arrives.</p>
        </aside>
      </div>
    </>
  );
}
