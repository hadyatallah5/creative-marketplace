import { useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext.jsx';

export default function Login() {
  const { login } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  // Coming from checkout, this is where the buyer is sent back to with his cart untouched.
  const next = new URLSearchParams(location.search).get('next');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function handleSubmit(event) {
    event.preventDefault();
    setError('');
    setBusy(true);
    try {
      const user = await login(email, password);
      const redirectTo = next || location.state?.from?.pathname;
      navigate(redirectTo || (user.role === 'seller' ? '/seller' : '/'));
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth">
      <form className="card form auth-card" onSubmit={handleSubmit}>
        <div className="page-head">
          <h1>Log in</h1>
          <p className="lede">
            {next === '/checkout'
              ? 'Sign in to place your order. Your cart is waiting for you.'
              : 'Welcome back. Sign in to shop, or to manage your products.'}
          </p>
        </div>

        <label className="field">
          <span>Email</span>
          <input
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="you@example.com"
            autoComplete="email"
            required
          />
        </label>

        <label className="field">
          <span>Password</span>
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="Your password"
            autoComplete="current-password"
            required
          />
        </label>

        {error && <p className="error">{error}</p>}

        <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
          {busy ? 'Logging in...' : 'Log in'}
        </button>

        <p className="auth-foot">
          No account yet? <Link to={next ? `/register?next=${encodeURIComponent(next)}` : '/register'}>Register</Link>
        </p>
      </form>
    </div>
  );
}
