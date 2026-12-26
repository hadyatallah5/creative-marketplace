import { useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext.jsx';

export default function Register() {
  const { register } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  // Coming from checkout, a new account lands straight back on the order it was placing.
  const next = new URLSearchParams(location.search).get('next');
  const [form, setForm] = useState({
    name: '',
    email: '',
    password: '',
    phone: '',
    role: 'buyer',
  });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  function update(field) {
    return (event) => setForm({ ...form, [field]: event.target.value });
  }

  async function handleSubmit(event) {
    event.preventDefault();
    setError('');
    setBusy(true);
    try {
      const user = await register(form);
      navigate(next || (user.role === 'seller' ? '/seller' : '/'));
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
          <h1>Create an account</h1>
          <p className="lede">
            {next === '/checkout'
              ? 'One account to place your order. Your cart is waiting for you.'
              : 'Shop the collection, or open a seller dashboard.'}
          </p>
        </div>

        <label className="field">
          <span>Name</span>
          <input value={form.name} onChange={update('name')} autoComplete="name" required />
        </label>

        <label className="field">
          <span>Email</span>
          <input
            type="email"
            value={form.email}
            onChange={update('email')}
            placeholder="you@example.com"
            autoComplete="email"
            required
          />
        </label>

        <label className="field">
          <span>Password</span>
          <input
            type="password"
            value={form.password}
            onChange={update('password')}
            minLength={6}
            placeholder="At least 6 characters"
            autoComplete="new-password"
            required
          />
        </label>

        <label className="field">
          <span>Phone</span>
          <input
            value={form.phone}
            onChange={update('phone')}
            placeholder="01xxxxxxxxx"
            autoComplete="tel"
            required
          />
        </label>

        <fieldset className="role-group">
          <legend>I am a</legend>
          <div className="segmented">
            <label className="seg">
              <input
                type="radio"
                name="role"
                value="buyer"
                checked={form.role === 'buyer'}
                onChange={update('role')}
              />
              <span>Buyer</span>
            </label>
            <label className="seg">
              <input
                type="radio"
                name="role"
                value="seller"
                checked={form.role === 'seller'}
                onChange={update('role')}
              />
              <span>Seller</span>
            </label>
          </div>
        </fieldset>

        {error && <p className="error">{error}</p>}

        <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
          {busy ? 'Creating...' : 'Create account'}
        </button>

        <p className="auth-foot">
          Already registered? <Link to={next ? `/login?next=${encodeURIComponent(next)}` : '/login'}>Log in</Link>
        </p>
      </form>
    </div>
  );
}
