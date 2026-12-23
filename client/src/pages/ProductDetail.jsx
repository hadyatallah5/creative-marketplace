import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, assetUrl } from '../api.js';

const STATUS_LABEL = {
  pending: 'Preparing 3D model...',
  processing: 'Preparing 3D model...',
  failed: '3D model unavailable',
};

export default function ProductDetail() {
  const { id } = useParams();
  const [product, setProduct] = useState(null);
  const [error, setError] = useState('');
  const [showAr, setShowAr] = useState(false);

  useEffect(() => {
    api(`/products/${id}`, { auth: false })
      .then((data) => setProduct(data.product))
      .catch((err) => setError(err.message));
  }, [id]);

  if (error) return <p className="error">{error}</p>;
  if (!product) return <p>Loading...</p>;

  const glb = assetUrl(product.modelUrl);
  // ios-src is optional: with ar-modes including quick-look and no ios-src,
  // model-viewer generates the USDZ on the fly when AR is pressed.
  const usdz = assetUrl(product.modelUrlIos);
  const ready = product.modelStatus === 'ready' && Boolean(glb);

  return (
    <article className="card detail">
      <Link to="/" className="muted">&larr; Back to products</Link>
      <h1>{product.name}</h1>
      <img src={assetUrl(product.imageUrl)} alt={product.name} className="hero" />
      <p className="price">{product.price} EGP</p>
      <p>{product.description}</p>
      <p className="cod">Payment on delivery.</p>
      {product.seller?.name && <p className="muted">Sold by {product.seller.name}</p>}

      <button
        type="button"
        onClick={() => setShowAr((open) => !open)}
        disabled={!ready}
        title={ready ? 'View this product in your room' : 'The 3D model is not ready yet'}
      >
        {ready ? 'AR' : STATUS_LABEL[product.modelStatus] || 'Preparing 3D model...'}
      </button>

      {ready && showAr && (
        <div className="ar-panel">
          {/* One viewer covers both platforms: WebXR / Scene Viewer on Android,
              Quick Look on iOS (USDZ built on the fly from the GLB). */}
          <model-viewer
            src={glb}
            ios-src={usdz || undefined}
            alt={product.name}
            ar
            ar-modes="webxr scene-viewer quick-look"
            camera-controls
            poster={assetUrl(product.imageUrl)}
            style={{ width: '100%', height: '420px' }}
          >
            <button slot="ar-button" className="ar-button">
              View in your room
            </button>
          </model-viewer>
          <p className="muted">Opens AR on iPhone (Quick Look) and Android (WebXR or Scene Viewer).</p>
        </div>
      )}
    </article>
  );
}
