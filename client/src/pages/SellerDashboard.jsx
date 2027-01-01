import { useCallback, useEffect, useState } from 'react';
import { api, assetUrl } from '../api.js';
import { formatPrice } from '../format.js';

const EMPTY_FORM = { name: '', description: '', price: '', widthCm: '', heightCm: '', depthCm: '' };

// "x 0-110 · y 42-45 · z 0-60" reads at a glance; raw ranges do not.
function formatBox(box) {
  if (!box) return '';
  const axis = (k) => (Array.isArray(box[k]) ? `${k} ${Math.round(box[k][0])}-${Math.round(box[k][1])}` : null);
  return [axis('x'), axis('y'), axis('z')].filter(Boolean).join(' · ');
}

// Which generator produced the model. Shown on every product, so "this one came from the
// fallback" is visible in the dashboard rather than only in the server log.
const PROVIDER_TEXT = {
  trellis2: 'TRELLIS.2',
  instantmesh: 'InstantMesh',
  hunyuan3d: 'Hunyuan3D',
  parts: 'fast parts',
};

const STATUS_TEXT = {
  pending: 'preparing 3D model',
  processing: 'generating 3D model',
  ready: '3D ready',
  failed: '3D failed',
  // Out of free model requests for today. Not a failure: nothing was spent on it.
  deferred: 'waiting for tomorrow',
  // The pool is refusing right now; the product retries itself one attempt at a time.
  waiting: 'waiting for the model pool',
  needs_parts: 'needs a description (paste parts JSON or retry)',
  // No model stored at all. The fast block is not saved as a product's model any more.
  no_model: 'model not ready yet',
};


const VIEW_SIDES = ['front', 'left', 'right', 'back'];
const VIEW_LABELS = { front: 'Front', left: 'Left', right: 'Right', back: 'Back' };

// One pick, up to four photos. The picker keeps the order the files were chosen in and
// maps it to front / left / right / back, and every row can be relabelled or dropped if
// the order came out wrong. Nothing here is required: with no files the product is
// generated from its main photo exactly as before.
function ViewPicker({ slots, setSlots, savedCount = 0 }) {
  function pick(event) {
    const picked = Array.from(event.target.files || []).slice(0, 4);
    setSlots(picked.map((file, index) => ({ file, side: VIEW_SIDES[index] })));
    event.target.value = '';
  }

  function setSide(index, side) {
    setSlots((current) => current.map((slot, i) => (i === index ? { ...slot, side } : slot)));
  }

  function drop(index) {
    setSlots((current) => current.filter((_, i) => i !== index));
  }

  return (
    <div className="field span-2">
      <span>More angles (optional)</span>
      <input type="file" accept="image/*" multiple onChange={pick} />
      <p className="field-note">
        Pick up to four photos of the same product in one go; they are assigned front, left,
        right, back in the order you pick them. Change a label or drop a photo below if the
        order is wrong. Leave it empty and the model is built from the main photo alone. Only
        a multi-view generator uses these angles; when a build runs on a single-photo
        generator they are saved with the listing but not used.
        {savedCount > 0 ? ` This listing already has ${savedCount} angle${savedCount > 1 ? 's' : ''} saved.` : ''}
      </p>
      {slots.length > 0 && (
        <ul className="view-list">
          {slots.map((slot, index) => (
            <li key={`${slot.file.name}-${index}`}>
              <span className="view-name">{slot.file.name}</span>
              <select value={slot.side} onChange={(e) => setSide(index, e.target.value)}>
                {VIEW_SIDES.map((side) => (
                  <option key={side} value={side}>
                    {VIEW_LABELS[side]}
                  </option>
                ))}
              </select>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => drop(index)}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export default function SellerDashboard() {
  const [partsText, setPartsText] = useState({});
  const [form, setForm] = useState(EMPTY_FORM);
  const [image, setImage] = useState(null);
  // What the pre-flight check said about the photo just picked, and whether the seller
  // accepted the crop it offered. Nothing is generated until this has run.
  const [photoCheck, setPhotoCheck] = useState(null);
  const [checkingPhoto, setCheckingPhoto] = useState(false);
  const [useCrop, setUseCrop] = useState(true);
  // Optional extra angles of the same product: { front, left, right, back } file objects.
  // Any subset works, and none at all is the normal single-photo listing.
  const [viewFiles, setViewFiles] = useState([]);
  const [model, setModel] = useState(null);
  const [products, setProducts] = useState([]);
  // Which product's vision parts list is expanded. The parts JSON is what the
  // description step saw, so it is the first thing to check when a model reads wrong.
  const [openParts, setOpenParts] = useState(null);
  const [copiedParts, setCopiedParts] = useState(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  // Product being edited in place: { id, name, description, price } or null.
  const [editing, setEditing] = useState(null);
  const [editImage, setEditImage] = useState(null);
  const [editViews, setEditViews] = useState([]);
  const [editModel, setEditModel] = useState(null);
  const [editBusy, setEditBusy] = useState(false);

  const [quota, setQuota] = useState(null);

  const loadQuota = useCallback(async () => {
    try {
      const data = await api('/products/generation/quota');
      setQuota(data.quota);
    } catch {
      // The line is a courtesy, not a requirement: without it the buttons still work.
      setQuota(null);
    }
  }, []);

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
    loadQuota();
  }, [loadProducts, loadQuota]);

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

  // Ask the server to judge the photo the moment it is picked: sharp enough, product fills
  // the frame, background clean enough to keep out of the model. A run costs one of three
  // daily slots, so this is the cheapest place to catch a bad photo.
  async function checkPhoto(file) {
    setPhotoCheck(null);
    if (!file) return;
    setCheckingPhoto(true);
    try {
      const body = new FormData();
      body.append('image', file);
      const result = await api('/products/preflight', { method: 'POST', body });
      setPhotoCheck(result);
      setUseCrop(Boolean(result.crop));
    } catch (err) {
      setPhotoCheck({ ok: true, issues: [{ code: 'check_failed', severity: 'note', message: `The photo check could not run (${err.message}).` }], crop: null });
    } finally {
      setCheckingPhoto(false);
    }
  }

  async function handleSubmit(event) {
    event.preventDefault();
    setError('');
    setNotice('');
    if (!image) {
      setError('Pick a product image');
      return;
    }
    if (photoCheck && !photoCheck.ok) {
      setError('This photo cannot carry a 3D model yet. Read the note under the image field.');
      return;
    }

    const body = new FormData();
    body.append('name', form.name);
    body.append('description', form.description);
    body.append('price', form.price);
    body.append('widthCm', form.widthCm);
    body.append('heightCm', form.heightCm);
    body.append('depthCm', form.depthCm);
    body.append('image', image);
    if (photoCheck?.crop && useCrop) body.append('crop', JSON.stringify(photoCheck.crop.rect));
    if (model) body.append('model', model);
    for (const slot of viewFiles) {
      body.append(`view${slot.side[0].toUpperCase()}${slot.side.slice(1)}`, slot.file);
    }

    setBusy(true);
    try {
      await api('/products', { method: 'POST', body });
      setForm(EMPTY_FORM);
      setViewFiles([]);
      setImage(null);
      setPhotoCheck(null);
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
    // A real generation spends a slot; the line beside the button has to agree afterwards.
    setTimeout(loadQuota, 1500);
    setError('');
    setNotice('');
    try {
      await api(`/products/${productId}/model/retry`, { method: 'POST' });
      await loadProducts();
    } catch (err) {
      setError(err.message);
    }
  }

  // Finish a build by hand: paste the parts JSON and the server assembles it with the
  // same code the automated path uses. Reachable in one click, for when the free model
  // pool refuses while a seller is standing in front of their committee.
  async function buildFromParts(productId) {
    setError('');
    setNotice('');
    let parsed;
    try {
      parsed = JSON.parse(partsText[productId] || '');
    } catch (err) {
      setError(`That is not valid JSON: ${err.message}`);
      return;
    }
    try {
      const data = await api(`/products/${productId}/parts`, { method: 'POST', body: parsed });
      setNotice(`Built ${data.manifest.parts} parts from your JSON (${data.manifest.triangles} triangles)`);
      setPartsText((prev) => ({ ...prev, [productId]: '' }));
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

  function startEdit(product) {
    setError('');
    setNotice('');
    setEditing({
      id: product.id,
      name: product.name,
      description: product.description,
      views: product.views || {},
      price: String(product.price),
      widthCm: product.widthCm == null ? '' : String(product.widthCm),
      heightCm: product.heightCm == null ? '' : String(product.heightCm),
      depthCm: product.depthCm == null ? '' : String(product.depthCm),
    });
    setEditImage(null);
    setEditModel(null);
    setEditViews([]);
  }

  function cancelEdit() {
    setEditing(null);
    setEditImage(null);
    setEditModel(null);
    setEditViews([]);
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
    body.append('widthCm', editing.widthCm ?? '');
    body.append('heightCm', editing.heightCm ?? '');
    body.append('depthCm', editing.depthCm ?? '');
    if (editImage) body.append('image', editImage);
    if (editModel) body.append('model', editModel);
    for (const slot of editViews) {
      body.append(`view${slot.side[0].toUpperCase()}${slot.side.slice(1)}`, slot.file);
    }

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

  async function copyParts(parts) {
    try {
      await navigator.clipboard.writeText(JSON.stringify(parts, null, 1));
      setCopiedParts(openParts);
      setTimeout(() => setCopiedParts(null), 2000);
    } catch {
      setError('Could not copy to the clipboard');
    }
  }

  // Hiding keeps the listing in this dashboard but takes it out of the shop, which is
  // how a seller parks a product without deleting its photos or its 3D model.
  async function toggleHidden(product) {
    setError('');
    setNotice('');
    try {
      await api(`/products/${product.id}`, { method: 'PATCH', body: { hidden: !product.hidden } });
      setNotice(product.hidden ? `"${product.name}" is back in the shop` : `"${product.name}" is hidden from the shop`);
      await loadProducts();
    } catch (err) {
      setError(err.message);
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
      <div className="dash-head">
        <div className="page-head" style={{ marginBottom: 0 }}>
          <h1>Seller dashboard</h1>
          <p className="lede">Add a product, watch its 3D model, and keep the listing up to date.</p>
        </div>
      </div>

      <form className="card form dash-card" onSubmit={handleSubmit}>
        <h2>Add a product</h2>

        <div className="form-grid">
          <label className="field">
            <span>Name</span>
            <input value={form.name} onChange={update('name')} placeholder="Wooden stool" required />
          </label>

          <label className="field">
            <span>Price (EGP)</span>
            <input
              type="number"
              min="0"
              step="0.01"
              value={form.price}
              onChange={update('price')}
              placeholder="1250"
              required
            />
          </label>

          {/* Real size in centimetres. This is what AR uses to put the model in the room at
              true size, so the field is next to the price where a seller already is. Leaving
              all three empty is allowed: the model then places itself at an auto scale, which
              is what every listing did before. */}
          <div className="field span-2">
            <span>Real size (cm, optional)</span>
            <div className="dim-row">
              <label className="dim-field">
                <span>Width</span>
                <input type="number" min="1" max="1000" step="0.5" value={form.widthCm} onChange={update('widthCm')} placeholder="80" />
              </label>
              <label className="dim-field">
                <span>Height</span>
                <input type="number" min="1" max="1000" step="0.5" value={form.heightCm} onChange={update('heightCm')} placeholder="75" />
              </label>
              <label className="dim-field">
                <span>Depth</span>
                <input type="number" min="1" max="1000" step="0.5" value={form.depthCm} onChange={update('depthCm')} placeholder="45" />
              </label>
            </div>
            <p className="field-note">Measure the product itself. With a size, the model opens in AR at true size; without one it opens at an auto scale.</p>
          </div>

          <label className="field span-2">
            <span>Details</span>
            <textarea
              value={form.description}
              onChange={update('description')}
              rows={3}
              placeholder="What it is, what it is made of, the size."
              required
            />
          </label>

          <label className="field">
            <span>Image</span>
            <input
              type="file"
              accept="image/*"
              onChange={(e) => {
                const file = e.target.files[0] || null;
                setImage(file);
                checkPhoto(file);
              }}
              required
            />
          </label>

          {checkingPhoto && <p className="field-note span-2">Checking the photo...</p>}
          {photoCheck && (
            <div className="photo-check span-2">
              {photoCheck.issues.length === 0 && (
                <p className="notice">Photo looks good: sharp enough, and the product fills the frame.</p>
              )}
              {photoCheck.issues.map((issue) => (
                <p key={issue.code} className={issue.severity === 'block' ? 'error' : 'field-note'}>
                  {issue.message}
                </p>
              ))}
              {photoCheck.crop && (
                <div className="photo-crop">
                  <img src={photoCheck.crop.preview} alt="Suggested crop" />
                  <label className="checkline">
                    <input type="checkbox" checked={useCrop} onChange={(e) => setUseCrop(e.target.checked)} />
                    Use this crop
                  </label>
                  <p className="field-note">{photoCheck.crop.reason}</p>
                </div>
              )}
            </div>
          )}

          <ViewPicker slots={viewFiles} setSlots={setViewFiles} />

          <label className="field">
            <span>3D model (.glb, optional)</span>
            <input type="file" accept=".glb,.gltf" onChange={(e) => setModel(e.target.files[0] || null)} />
          </label>

          <p className="field-note span-2">
            Skip the 3D files to let the backend generate the model in the background. Upload a
            .glb to skip generation and go straight to ready.
          </p>
        </div>

        {error && <p className="error">{error}</p>}
        {notice && <p className="notice">{notice}</p>}

        <div className="form-actions">
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? 'Saving...' : 'Add product'}
          </button>
        </div>
      </form>

      <div className="section-head">
        <h2>Your products</h2>
        {products.length > 0 && (
          <span className="muted">
            {products.length} {products.length === 1 ? 'product' : 'products'}
          </span>
        )}
      </div>

      {products.length === 0 ? (
        <div className="empty">
          <h2>Nothing here yet</h2>
          <p>Add your first product above. It shows up on the shop as soon as it is saved.</p>
        </div>
      ) : (
        <ul className="seller-list">
          {products.map((product) => (
            <li key={product.id} className={`seller-row${editing?.id === product.id ? ' editing' : ''}`}>
              <div className="seller-head">
                <img className="thumb" src={assetUrl(product.imageUrl)} alt="" width="64" height="64" />

                <div className="seller-main">
                  <span className="seller-title">{product.name}</span>
                  <span className="seller-meta">
                    <span className="seller-price">{formatPrice(product.price)}</span>
                    <span className={`pill pill-${product.modelStatus}`}>
                      {STATUS_TEXT[product.modelStatus] || product.modelStatus}
                    </span>
                    {product.hidden && <span className="pill pill-hidden">Hidden</span>}
                    {product.modelProvider && (
                      <span
                        className={`pill ${
                          product.modelNotice ? 'pill-fallback' : 'pill-provider'
                        }`}
                        title={product.modelFallbackReason || ''}
                      >
                        {PROVIDER_TEXT[product.modelProvider] || product.modelProvider}
                        {product.modelNotice ? ' · fallback' : ''}
                      </span>
                    )}
                  </span>
                  {product.modelStatus === 'failed' && product.modelError && (
                    <span className="seller-error">{product.modelError}</span>
                  )}
                  {product.modelNotice && <span className="seller-note">{product.modelNotice}</span>}
                  {product.modelFallbackReason && (
                    <span className="seller-reason">{product.modelFallbackReason}</span>
                  )}
                </div>

                <div className="row-actions">
                  {quota && (
                    <span className="seller-quota">
                      {quota.remaining > 0 && !quota.spent
                        ? `Takes about twenty seconds and uses one of the ${quota.budget} real generations left today (${quota.used} of ${quota.budget} used).`
                        : `Today's real generations are used. This builds the fast version instead; real ones free up once the daily GPU allowance rolls over.`}
                    </span>
                  )}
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
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => retryModel(product.id)}
                      >
                        Retry
                      </button>
                      <details className="parts-manual">
                        <summary>Paste parts JSON</summary>
                        <textarea
                          rows={4}
                          spellCheck={false}
                          placeholder='{"units":"cm","parts":[{"name":"top","type":"box","box":{"x":[0,100],"y":[70,74],"z":[0,50]},"colour":"#8b6b45","finish":"wood"}]}'
                          value={partsText[product.id] || ''}
                          onChange={(e) => setPartsText((prev) => ({ ...prev, [product.id]: e.target.value }))}
                        />
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => buildFromParts(product.id)}
                        >
                          Build from JSON
                        </button>
                      </details>
                    </>
                  )}
                  {product.modelStatus === 'ready' && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => regenerateModel(product)}
                    >
                      Regenerate 3D
                    </button>
                  )}
                  {product.parts && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => setOpenParts(openParts === product.id ? null : product.id)}
                    >
                      {openParts === product.id ? 'Hide parts' : 'Parts'}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => toggleHidden(product)}
                  >
                    {product.hidden ? 'Show in shop' : 'Hide from shop'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => startEdit(product)}
                  >
                    {editing?.id === product.id ? 'Close' : 'Edit'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    onClick={() => deleteProduct(product)}
                  >
                    Delete
                  </button>
                </div>
              </div>

              {openParts === product.id && product.parts && (
                <div className="parts-panel">
                  <div className="parts-head">
                    <span>
                      What the vision model described: {(product.parts.parts || []).length} parts, {product.parts.units || 'cm'}
                    </span>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => copyParts(product.parts)}
                    >
                      {copiedParts === product.id ? 'Copied' : 'Copy JSON'}
                    </button>
                  </div>
                  <ul className="parts-list">
                    {(product.parts.parts || []).map((part, i) => (
                      <li key={`${product.id}-${i}`}>
                        <span className="part-name">{part.name || 'part'}</span>
                        <span className="part-type">{part.type || 'box'}</span>
                        <span className="part-box">{formatBox(part.box)}</span>
                        <span className="part-colour">
                          <i style={{ background: part.colour || '#999' }} />
                          {part.finish || part.colour || ''}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {editing?.id === product.id && (
                <form className="form edit-form" onSubmit={handleEditSubmit}>
                  <h3>Edit product</h3>
                  <div className="form-grid">
                    <label className="field">
                      <span>Name</span>
                      <input value={editing.name} onChange={updateEdit('name')} required />
                    </label>

                    <label className="field">
                      <span>Price (EGP)</span>
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        value={editing.price}
                        onChange={updateEdit('price')}
                        required
                      />
                    </label>

                    <label className="field span-2">
                      <span>Details</span>
                      <textarea
                        value={editing.description}
                        onChange={updateEdit('description')}
                        rows={3}
                        required
                      />
                    </label>

                    <ViewPicker
                      slots={editViews}
                      setSlots={setEditViews}
                      savedCount={Object.values(editing.views || {}).filter(Boolean).length}
                    />

                    <div className="field span-2">
                      <span>Real size (cm)</span>
                      <div className="dim-row">
                        <label className="dim-field">
                          <span>Width</span>
                          <input type="number" min="1" max="1000" step="0.5" value={editing.widthCm ?? ''} onChange={updateEdit('widthCm')} placeholder="80" />
                        </label>
                        <label className="dim-field">
                          <span>Height</span>
                          <input type="number" min="1" max="1000" step="0.5" value={editing.heightCm ?? ''} onChange={updateEdit('heightCm')} placeholder="75" />
                        </label>
                        <label className="dim-field">
                          <span>Depth</span>
                          <input type="number" min="1" max="1000" step="0.5" value={editing.depthCm ?? ''} onChange={updateEdit('depthCm')} placeholder="45" />
                        </label>
                      </div>
                      <p className="field-note">Empty means the model opens at an auto scale instead of true size.</p>
                    </div>

                    <label className="field">
                      <span>Replace image</span>
                      <input type="file" accept="image/*" onChange={(e) => setEditImage(e.target.files[0] || null)} />
                    </label>

                    <label className="field">
                      <span>Replace 3D model (.glb)</span>
                      <input type="file" accept=".glb,.gltf" onChange={(e) => setEditModel(e.target.files[0] || null)} />
                    </label>

                    <p className="field-note span-2">
                      Leave a file empty to keep the current one. A new .glb replaces the model and
                      marks the product 3D ready.
                    </p>
                  </div>

                  <div className="form-actions">
                    <button type="submit" className="btn btn-primary" disabled={editBusy}>
                      {editBusy ? 'Saving...' : 'Save changes'}
                    </button>
                    <button type="button" className="btn btn-ghost" onClick={cancelEdit} disabled={editBusy}>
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
