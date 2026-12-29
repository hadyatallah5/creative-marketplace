import { useEffect, useState } from 'react';
import { Link, Navigate, Route, Routes, useNavigate } from 'react-router-dom';
import { useAuth } from './context/AuthContext.jsx';
import { useCart } from './context/CartContext.jsx';
import ProtectedRoute from './components/ProtectedRoute.jsx';
import CartIcon from './components/CartIcon.jsx';
import Login from './pages/Login.jsx';
import Register from './pages/Register.jsx';
import Products from './pages/Products.jsx';
import ProductDetail from './pages/ProductDetail.jsx';
import SellerDashboard from './pages/SellerDashboard.jsx';
import Cart from './pages/Cart.jsx';
import Checkout from './pages/Checkout.jsx';
import Orders from './pages/Orders.jsx';
import MyOrders from './pages/MyOrders.jsx';
import { initialOf } from './format.js';
import { api } from './api.js';

export default function App() {
  const { user, logout } = useAuth();
  const { count } = useCart();
  const navigate = useNavigate();

  // A seller should not have to sit on the orders page to learn an order arrived. This asks
  // for one number once a minute, and only while the tab is visible; coming back to the tab
  // asks straight away. It is a count, not the order list, so it costs one indexed query.
  const [newOrders, setNewOrders] = useState(0);
  useEffect(() => {
    if (!user || user.role !== 'seller') {
      setNewOrders(0);
      return undefined;
    }
    let alive = true;
    let timer = null;
    async function ask() {
      if (document.visibilityState !== 'visible') return;
      try {
        const data = await api('/orders/new-count');
        if (alive) setNewOrders(Number(data.count) || 0);
      } catch {
        // A badge is not worth an error banner. The orders page itself reports failures.
      }
    }
    ask();
    timer = window.setInterval(ask, 60000);
    const onVisible = () => {
      if (document.visibilityState === 'visible') ask();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      alive = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, [user]);

  function handleLogout() {
    logout();
    navigate('/login');
  }

  return (
    <>
      <header className="site-header">
        <div className="header-inner">
          <Link to="/" className="brand">
            <span className="brand-mark">
              <CartIcon size={20} />
            </span>
            <span className="brand-word">Creative</span>
          </Link>

          <nav className="nav">
            <Link to="/cart" className="nav-item cart-link" aria-label={`Cart, ${count} ${count === 1 ? 'item' : 'items'}`}>
              <CartIcon size={18} />
              <span className="nav-label cart-link-label">Cart</span>
              {count > 0 && <span className="cart-count">{count}</span>}
            </Link>
            <Link to="/my-orders" className="nav-item orders-link" aria-label="My orders" title="My orders">
              <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <path d="M6 3h12l1.2 4H4.8L6 3Z" />
                <path d="M5 7v13h14V7" />
                <path d="M9 11h6" />
              </svg>
              <span className="nav-label orders-link-label">My orders</span>
            </Link>
            {user ? (
              <>
                {user.role === 'seller' && (
                  <>
                    <Link to="/seller" className="nav-item seller-dashboard-link" aria-label="Dashboard" title="Dashboard">
                      <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                        <rect x="4" y="4" width="7" height="7" rx="1.6" />
                        <rect x="13" y="4" width="7" height="7" rx="1.6" />
                        <rect x="4" y="13" width="7" height="7" rx="1.6" />
                        <rect x="13" y="13" width="7" height="7" rx="1.6" />
                      </svg>
                      <span className="nav-label seller-dashboard-label">Dashboard</span>
                    </Link>
                    <Link
                      to="/orders"
                      className="nav-item seller-orders-link"
                      aria-label={newOrders > 0 ? `Orders, ${newOrders} new` : 'Orders'}
                      title={newOrders > 0 ? `Orders, ${newOrders} new` : 'Orders'}
                    >
                      <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M4.6 7.6 12 4l7.4 3.6v8.8L12 20l-7.4-3.6V7.6Z" />
                        <path d="M4.6 7.6 12 11.2l7.4-3.6" />
                        <path d="M12 11.2V20" />
                      </svg>
                      <span className="nav-label seller-orders-label">Orders</span>
                      {newOrders > 0 && <span className="nav-count">{newOrders}</span>}
                    </Link>
                  </>
                )}
                <span className="user-chip" title={`${user.name} (${user.role})`}>
                  <span className="avatar" aria-hidden="true">
                    {initialOf(user.name)}
                  </span>
                  <span className="user-meta">
                    <span className="user-name">{user.name}</span>
                    <span className="user-role">{user.role}</span>
                  </span>
                </span>
                <button
                  type="button"
                  className="nav-item logout-btn"
                  onClick={handleLogout}
                  aria-label="Log out"
                  title="Log out"
                >
                  <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M14 4h4a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-4" />
                    <path d="M10 8l-4 4 4 4" />
                    <path d="M6 12h9" />
                  </svg>
                  <span className="nav-label logout-label">Log out</span>
                </button>
              </>
            ) : (
              <>
                <Link to="/login" className="btn btn-primary btn-sm">
                  Log in
                </Link>
                <Link to="/register" className="btn btn-secondary btn-sm">
                  Register
                </Link>
              </>
            )}
          </nav>
        </div>
      </header>

      <main className="site-main">
        <Routes>
          <Route path="/" element={<Products />} />
          <Route path="/products/:id" element={<ProductDetail />} />
          <Route path="/cart" element={<Cart />} />
          <Route path="/checkout" element={<Checkout />} />
          <Route path="/login" element={<Login />} />
          <Route path="/register" element={<Register />} />
          <Route element={<ProtectedRoute />}>
            <Route path="/my-orders" element={<MyOrders />} />
          </Route>
          <Route element={<ProtectedRoute role="seller" />}>
            <Route path="/seller" element={<SellerDashboard />} />
            <Route path="/orders" element={<Orders />} />
          </Route>
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </main>

      <footer className="site-footer">
        <div className="footer-inner">
          <div className="footer-brand">
            <Link to="/" className="brand">
              <span className="brand-mark">
                <CartIcon size={20} />
              </span>
              Creative
            </Link>
            <p className="footer-note">
              A small marketplace for creative pieces. Look at a product in 3D, then pay on
              delivery.
            </p>
          </div>
          <nav className="footer-links">
            <Link to="/">Products</Link>
            <Link to="/cart">Cart</Link>
            <Link to="/my-orders">My orders</Link>
            {user?.role === 'seller' && <Link to="/seller">Dashboard</Link>}
            {user?.role === 'seller' && <Link to="/orders">Orders</Link>}
            {!user && <Link to="/login">Log in</Link>}
            {!user && <Link to="/register">Register</Link>}
          </nav>
        </div>
        <p className="footer-copy">© {new Date().getFullYear()} Creative</p>
      </footer>
    </>
  );
}
