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

export default function App() {
  const { user, logout } = useAuth();
  const { count } = useCart();
  const navigate = useNavigate();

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
            Creative
          </Link>

          <nav className="nav">
            <Link to="/cart" className="cart-link" aria-label={`Cart, ${count} ${count === 1 ? 'item' : 'items'}`}>
              <CartIcon size={18} />
              <span className="cart-link-label">Cart</span>
              {count > 0 && <span className="cart-count">{count}</span>}
            </Link>
            <Link to="/my-orders" className="btn btn-ghost btn-sm">
              My orders
            </Link>
            {user ? (
              <>
                <span className="user-chip" title={`${user.name} (${user.role})`}>
                  <span className="avatar" aria-hidden="true">
                    {initialOf(user.name)}
                  </span>
                  <span className="user-meta">
                    <span className="user-name">{user.name}</span>
                    <span className="user-role">{user.role}</span>
                  </span>
                </span>
                {user.role === 'seller' && (
                  <>
                    <Link to="/seller" className="btn btn-primary btn-sm">
                      Dashboard
                    </Link>
                    <Link to="/orders" className="btn btn-secondary btn-sm">
                      Orders
                    </Link>
                  </>
                )}
                <button type="button" className="btn btn-ghost btn-sm" onClick={handleLogout}>
                  Log out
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
