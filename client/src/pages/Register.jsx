import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext.jsx';

export default function Register() {
  const { register } = useAuth();
  const navigate = useNavigate();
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
      navigate(user.role === 'seller' ? '/seller' : '/');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="card form" onSubmit={handleSubmit}>
      <h1>Create an account</h1>

      <label>
        Name
        <input value={form.name} onChange={update('name')} required />
      </label>
      <label>
        Email
        <input type="email" value={form.email} onChange={update('email')} required />
      </label>
      <label>
        Password
        <input
          type="password"
          value={form.password}
          onChange={update('password')}
          minLength={6}
          required
        />
      </label>
      <label>
        Phone
        <input value={form.phone} onChange={update('phone')} required />
      </label>

      <fieldset>
        <legend>I am a</legend>
        <label className="inline">
          <input
            type="radio"
            name="role"
            value="buyer"
            checked={form.role === 'buyer'}
            onChange={update('role')}
          />
          Buyer
        </label>
        <label className="inline">
          <input
            type="radio"
            name="role"
            value="seller"
            checked={form.role === 'seller'}
            onChange={update('role')}
          />
          Seller
        </label>
      </fieldset>

      {error && <p className="error">{error}</p>}

      <button type="submit" disabled={busy}>
        {busy ? 'Creating...' : 'Create account'}
      </button>
      <p className="muted">
        Already registered? <Link to="/login">Log in</Link>
      </p>
    </form>
  );
}
