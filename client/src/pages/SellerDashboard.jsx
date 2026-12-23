import { useCallback, useEffect, useState } from 'react';
import { api, assetUrl } from '../api.js';

const EMPTY_FORM = { name: '', description: '', price: '' };

const STATUS_TEXT = {
  pending: 'preparing 3D model',
  processing: 'generating 3D model',
  ready: '3D ready',
  failed: '3D failed',
};

export default function SellerDashboard() {
  const [form, setForm] = useState(EMPTY_FORM);
  const [image, setImage] = useState(null);
  const [model, setModel] = useState(null);
  const [products, setProducts] = useState([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  const loadProducts = useCallback(async () => {
    try {
      const data = await api('/products/mine');
      setProducts(data.products);
    } catch (err) {
      setError(err.message);
    }
  }, []);

  useEffect(() => {
    loadProducts();
  }, [loadProducts]);

  // While a model is being generated, refresh so the status settles on its own.
  const waiting = products.some((p) => p.modelStatus === 'pending' || p.modelStatus === 'processing');
  useEffect(() => {
    if (!waiting) return undefined;
    const timer = setInterval(loadProducts, 3000);
    return () => clearInterval(timer);
  }, [waiting, loadProducts]);

  function update(field) {
    return (event) => setForm({ ...form, [field]: event.target.value });
  }

  async function handleSubmit(event) {
    event.preventDefault();
    setError('');
    setNotice('');
    if (!image) {
      setError('Pick a product image');
      return;
    }

    const body = new FormData();
    body.append('name', form.name);
    body.append('description', form.description);
    body.append('price', form.price);
    body.append('image', image);
    if (model) body.append('model', model);

    setBusy(true);
    try {
      await api('/products', { method: 'POST', body });
      setForm(EMPTY_FORM);
      setImage(null);
      setModel(null);
      event.target.reset();
      setNotice('Product added');
      await loadProducts();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function attachModel(productId, file) {
    if (!file) return;
    setError('');
    setNotice('');
    const body = new FormData();
    body.append('model', file);
    try {
      await api(`/products/${productId}/model`, { method: 'PATCH', body });
      setNotice('3D model attached');
      await loadProducts();
    } catch (err) {
      setError(err.message);
    }
  }

  async function retryModel(productId) {
    setError('');
    setNotice('');
    try {
      await api(`/products/${productId}/model/retry`, { method: 'POST' });
      await loadProducts();
    } catch (err) {
      setError(err.message);
    }
  }

  return (
    <>
      <h1>Seller dashboard</h1>

      <form className="card form" onSubmit={handleSubmit}>
        <h2>Add a product</h2>
        <label>
          Name
          <input value={form.name} onChange={update('name')} required />
        </label>
        <label>
          Details
          <textarea value={form.description} onChange={update('description')} rows={3} required />
        </label>
        <label>
          Price (EGP)
          <input
            type="number"
            min="0"
            step="0.01"
            value={form.price}
            onChange={update('price')}
            required
          />
        </label>
        <label>
          Image
          <input type="file" accept="image/*" onChange={(e) => setImage(e.target.files[0] || null)} required />
        </label>
        <label>
          3D model (.glb, optional)
          <input type="file" accept=".glb,.gltf" onChange={(e) => setModel(e.target.files[0] || null)} />
        </label>
        <p className="muted">
          Skip the 3D files to let the backend generate the model in the background. Upload a
          .glb to skip generation and go straight to ready.
        </p>

        {error && <p className="error">{error}</p>}
        {notice && <p className="notice">{notice}</p>}

        <button type="submit" disabled={busy}>
          {busy ? 'Saving...' : 'Add product'}
        </button>
      </form>

      <h2>Your products</h2>
      {products.length === 0 ? (
        <p className="muted">Nothing yet.</p>
      ) : (
        <ul className="plain-list">
          {products.map((product) => (
            <li key={product.id}>
              <img src={assetUrl(product.imageUrl)} alt="" width="48" height="48" />
              <span>{product.name}</span>
              <span className="price">{product.price} EGP</span>
              <span className={`status status-${product.modelStatus}`}>
                {STATUS_TEXT[product.modelStatus] || product.modelStatus}
              </span>
              {product.modelStatus !== 'ready' && (
                <>
                  <label className="upload-inline">
                    Attach .glb
                    <input
                      type="file"
                      accept=".glb,.gltf"
                      onChange={(e) => attachModel(product.id, e.target.files[0])}
                    />
                  </label>
                  <button type="button" onClick={() => retryModel(product.id)}>
                    Retry
                  </button>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
