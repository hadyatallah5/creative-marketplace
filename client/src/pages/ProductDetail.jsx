import { useEffect, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { api, assetUrl } from '../api.js';
import { formatPrice } from '../format.js';

const STATUS_LABEL = {
  pending: 'Preparing 3D model...',
  processing: 'Preparing 3D model...',
  failed: '3D model unavailable',
  deferred: '3D model coming soon',
  waiting: '3D model coming soon',
  needs_parts: '3D model not built yet',
};

export default function ProductDetail() {
  const { id } = useParams();
  const [searchParams] = useSearchParams();
  const [product, setProduct] = useState(null);
  const [error, setError] = useState('');
  // "View in AR" on a product card links here with ?ar=1 and opens the panel.
  const [showAr, setShowAr] = useState(searchParams.get('ar') === '1');
  // AR is a device capability, not a promise: iPhone opens Quick Look, an Android phone
  // needs Google Play Services for AR underneath WebXR or Scene Viewer. When the phone
  // cannot do it, say so and point at Google's app instead of showing a button that fails.
  const viewerRef = useRef(null);
  const [arAvailable, setArAvailable] = useState(null);
  // The launch itself: the page's own button is what a person taps, so it has to call
  // activateAR() on the viewer. Toggling the preview and leaving the real button inside
  // the viewer is how a capable phone ends up with a button that appears to do nothing.
  const [arStatus, setArStatus] = useState(null);

  useEffect(() => {
    if (!showAr || !product?.modelUrl) return undefined;
    const viewer = viewerRef.current;
    if (!viewer) return undefined;
    const check = () => setArAvailable(Boolean(viewer.canActivateAR));
    const onStatus = (event) => {
      setArStatus(event.detail.status);
      if (event.detail.status === 'failed') setArAvailable(false);
    };
    viewer.addEventListener('load', check);
    viewer.addEventListener('ar-status', onStatus);
    check();
    return () => {
      viewer.removeEventListener('load', check);
      viewer.removeEventListener('ar-status', onStatus);
    };
  }, [showAr, product?.id, product?.modelUrl]);


  useEffect(() => {
    api(`/products/${id}`, { auth: false })
      .then((data) => setProduct(data.product))
      .catch((err) => setError(err.message));
  }, [id]);

  if (error) return <p className="error">{error}</p>;
  if (!product) return <p className="loading">Loading...</p>;

  const glb = assetUrl(product.modelUrl);
  // ios-src is optional: with ar-modes including quick-look and no ios-src,
  // model-viewer generates the USDZ on the fly when AR is pressed.
  const usdz = assetUrl(product.modelUrlIos);
  // A model already on the shelf is shown even while a new one is being built: the buyer
  // keeps the product they came for until the replacement lands, and never sees a gap.
  const hasModel = Boolean(glb);
  const rebuilding = hasModel && product.modelStatus !== 'ready';
  const ready = hasModel;
  const arLabel = ready ? 'View in your room' : STATUS_LABEL[product.modelStatus] || 'Preparing 3D model...';


  return (
    <article>
      <Link to="/" className="back-link">
        &larr; All products
      </Link>

      <div className="detail-grid">
        <div className="detail-media">
          <img src={assetUrl(product.imageUrl)} alt={product.name} />
        </div>

        <div className="detail-info">
          <h1>{product.name}</h1>
          <p className="price-tag">{formatPrice(product.price)}</p>
          {product.description && <p className="detail-desc">{product.description}</p>}

          <ul className="facts">
            <li>
              <span className="fact-label">Payment</span>
              <span className="fact-value">Cash on delivery</span>
            </li>
            {product.seller?.name && (
              <li>
                <span className="fact-label">Sold by</span>
                <span className="fact-value">{product.seller.name}</span>
              </li>
            )}
            <li>
              <span className="fact-label">3D preview</span>
              <span className="fact-value">{ready ? (rebuilding ? 'Ready (updating)' : 'Ready') : 'Not ready yet'}</span>
            </li>
          </ul>

          <div className="detail-actions">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => {
                // The tap that reaches the camera has to be this one: activateAR() runs
                // inside the gesture, on a viewer that is already loaded. A launch queued
                // for later is a launch Android refuses.
                if (!showAr) {
                  setShowAr(true);
                  return;
                }
                const viewer = viewerRef.current;
                if (viewer && typeof viewer.activateAR === 'function' && viewer.canActivateAR) {
                  viewer.activateAR();
                  return;
                }
                setArStatus('failed');
              }}
              disabled={!ready}
              title={ready ? 'View this product in your room' : 'The 3D model is not ready yet'}
            >
              {ready
                ? !showAr
                  ? 'View 3D preview'
                  : arAvailable === false || arStatus === 'failed'
                    ? 'View 3D preview'
                    : 'View in your room'
                : arLabel}
            </button>
            {showAr && (
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowAr(false)}>
                Hide preview
              </button>
            )}
          </div>

          {ready && showAr && (
            <div className="ar-panel">
              {/* One viewer covers both platforms: WebXR / Scene Viewer on Android,
                  Quick Look on iOS (USDZ built on the fly from the GLB). */}
              <div className="ar-viewer">
                <model-viewer
                  ref={viewerRef}
                  src={glb}
                  ios-src={usdz || undefined}
                  alt={product.name}
                  ar
                  ar-modes="webxr scene-viewer quick-look"
                  camera-controls
                  environment-image="neutral"
                  exposure="1.1"
                  shadow-intensity="0.7"
                  shadow-softness="0.8"
                  camera-orbit="35deg 72deg 105%"
                  poster={assetUrl(product.imageUrl)}
                  style={{ width: '100%', height: '100%' }}
                >
                  <button slot="ar-button" className="ar-button">
                    View in your room
                  </button>
                </model-viewer>
              </div>
              {arAvailable === false || arStatus === 'failed' ? (
                <p className="ar-unavailable">
                  This phone cannot open AR yet. Android needs{' '}
                  <a
                    href="https://play.google.com/store/apps/details?id=com.google.ar.core"
                    target="_blank"
                    rel="noreferrer"
                  >
                    Google Play Services for AR
                  </a>{' '}
                  installed and up to date, and then AR works in Chrome. The 3D preview above
                  still works without it.
                </p>
              ) : (
                <p className="muted">
                  Opens AR on iPhone (Quick Look) and Android (WebXR or Scene Viewer).
                </p>
              )}
            </div>
          )}
        </div>
      </div>
    </article>
  );
}
