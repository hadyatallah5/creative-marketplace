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
  // Product being edited in place: { id, name, description, price } or null.
  const [editing, setEditing] = useState(null);
  const [editImage, setEditImage] = useState(null);
  const [editModel, setEditModel] = useState(null);
  const [editBusy, setEditBusy] = useState(false);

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

  async function regenerateModel(product) {
    const sure = window.confirm(
      `Regenerate the 3D model for "${product.name}" from its image? This replaces the current model.`
    );
    if (!sure) return;
    await retryModel(product.id);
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

  function startEdit(product) {
    setError('');
    setNotice('');
    setEditing({
      id: product.id,
      name: product.name,
      description: product.description,
      price: String(product.price),
    });
    setEditImage(null);
    setEditModel(null);
  }

  function cancelEdit() {
    setEditing(null);
    setEditImage(null);
    setEditModel(null);
  }

  function updateEdit(field) {
    return (event) => setEditing({ ...editing, [field]: event.target.value });
  }

  async function handleEditSubmit(event) {
    event.preventDefault();
    setError('');
    setNotice('');

    const body = new FormData();
    body.append('name', editing.name);
    body.append('description', editing.description);
    body.append('price', editing.price);
    if (editImage) body.append('image', editImage);
    if (editModel) body.append('model', editModel);

    setEditBusy(true);
    try {
      await api(`/products/${editing.id}`, { method: 'PATCH', body });
      cancelEdit();
      setNotice('Product updated');
      await loadProducts();
    } catch (err) {
      setError(err.message);
    } finally {
      setEditBusy(false);
    }
  }

  async function deleteProduct(product) {
    const sure = window.confirm(`Delete "${product.name}"? This cannot be undone.`);
    if (!sure) return;
    setError('');
    setNotice('');
    try {
      await api(`/products/${product.id}`, { method: 'DELETE' });
      if (editing?.id === product.id) cancelEdit();
      setNotice('Product deleted');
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
            <li key={product.id} className={editing?.id === product.id ? 'editing' : undefined}>
              <div className="row">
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
                <span className="row-actions">
                  {product.modelStatus === 'ready' && (
                    <button type="button" onClick={() => regenerateModel(product)}>
                      Regenerate 3D
                    </button>
                  )}
                  <button type="button" onClick={() => startEdit(product)}>
                    {editing?.id === product.id ? 'Close' : 'Edit'}
                  </button>
                  <button type="button" onClick={() => deleteProduct(product)}>
                    Delete
                  </button>
                </span>
              </div>

              {editing?.id === product.id && (
                <form className="form edit-form" onSubmit={handleEditSubmit}>
                  <h3>Edit product</h3>
                  <label>
                    Name
                    <input value={editing.name} onChange={updateEdit('name')} required />
                  </label>
                  <label>
                    Details
                    <textarea value={editing.description} onChange={updateEdit('description')} rows={3} required />
                  </label>
                  <label>
                    Price (EGP)
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      value={editing.price}
                      onChange={updateEdit('price')}
                      required
                    />
                  </label>
                  <label>
                    Replace image
                    <input type="file" accept="image/*" onChange={(e) => setEditImage(e.target.files[0] || null)} />
                  </label>
                  <label>
                    Replace 3D model (.glb)
                    <input type="file" accept=".glb,.gltf" onChange={(e) => setEditModel(e.target.files[0] || null)} />
                  </label>
                  <p className="muted">
                    Leave a file empty to keep the current one. A new .glb replaces the model and marks
                    the product 3D ready.
                  </p>
                  <div className="row-actions">
                    <button type="submit" disabled={editBusy}>
                      {editBusy ? 'Saving...' : 'Save changes'}
                    </button>
                    <button type="button" onClick={cancelEdit} disabled={editBusy}>
                      Cancel
                    </button>
                  </div>
                </form>
              )}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
