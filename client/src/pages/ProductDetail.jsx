import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import CameraView from '../components/CameraView.jsx';
import { api, assetUrl } from '../api.js';
import { formatPrice } from '../format.js';
import { useCart } from '../context/CartContext.jsx';

const STATUS_LABEL = {
  pending: 'Preparing 3D model...',
  processing: 'Preparing 3D model...',
  failed: '3D model unavailable',
  deferred: '3D model coming soon',
  waiting: '3D model coming soon',
  needs_parts: '3D model not built yet',
  needs_photo: '3D model needs a better photo',
  // No model at all: the real generation was spent or refused, and the fast block is never
  // stored in its place. The product shows its photo.
  no_model: 'Model not ready yet',
};

/**
 * Google's documented Scene Viewer intent. On Android this is the reliable path: the
 * intent hands the model to Google's own viewer, which is the app that actually draws AR.
 * model-viewer's activateAR() is kept for iOS Quick Look, where it works.
 */
export default function ProductDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { add } = useCart();
  // The quantity the buyer wants before anything goes in the cart, and one short line
  // confirming it did: a button that changes nothing on screen reads as a broken button.
  const [qty, setQty] = useState(1);
  const [added, setAdded] = useState(false);
  const [product, setProduct] = useState(null);
  const [error, setError] = useState('');
  // The viewer is mounted as soon as the product arrives: the button that launches AR is
  // then the button the buyer actually sees, and one tap reaches the camera. The cost is
  // the model download the viewer would do on the first tap anyway.
  const [modelLoaded, setModelLoaded] = useState(false);
  // AR is a device capability, not a promise: iPhone opens Quick Look, an Android phone
  // opens the camera view. This phone has no system AR to install, so when a path cannot
  // open, the page names the other button rather than sending anyone to an app store.
  const viewerRef = useRef(null);
  // Which model the true-size scale has already been applied to, so a second load event
  // cannot multiply the scale again.
  const scaledSrcRef = useRef(null);
  // The scale that makes the model true size, measured once from the loaded model. The
  // buyer's multiplier is applied on top of it, so 1.00 is exactly true size and every other
  // number is relative to that, not to the generator's arbitrary scale.
  const trueScaleRef = useRef(null);
  // How the buyer sizes the product in the room: 1.00 is real size, 0.90 is a tenth smaller,
  // 1.10 a tenth bigger. Real size is the starting point, not a lock.
  const [sizeMultiplier, setSizeMultiplier] = useState(1);
  const [arAvailable, setArAvailable] = useState(null);
  // The launch itself: the page's own button is what a person taps, so it has to call
  // activateAR() on the viewer. Toggling the preview and leaving the real button inside
  // the viewer is how a capable phone ends up with a button that appears to do nothing.
  const [arStatus, setArStatus] = useState(null);
  // One plain sentence, shown when he taps the control that does not fit the phone in his
  // hand. Cleared as soon as a path actually opens.
  const [deviceNote, setDeviceNote] = useState(null);
  // Android without ARCore: the camera view is the honest path, and it needs no system AR.
  const [cameraView, setCameraView] = useState(false);
  // Which control this page offers. Exactly one of the three states is ever on screen:
  // an Android phone gets the camera view, an iPhone gets Quick Look, everything else gets
  // the plain 3D preview. Decided once, here, so no branch can disagree with another.
  const isAndroid = /android/i.test(navigator.userAgent);
  const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
  // ?diag=1 shows what this device actually reports about AR. It is never on for a buyer:
  // it exists so one screenshot from a phone that will not launch AR can settle the cause.
  const diag = typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('diag') === '1';
  const [arLog, setArLog] = useState(() => {
    try {
      return JSON.parse(window.sessionStorage.getItem('ar-log') || '[]');
    } catch {
      return [];
    }
  });
  const [arError, setArError] = useState(null);

  // Real size, in the same order as the product's own axes: glTF x is width, y is height,
  // z is depth. Declared before the effects because the load effect uses them.
  const sizeParts = [
    { axis: 'x', cm: Number(product?.widthCm) || 0 },
    { axis: 'y', cm: Number(product?.heightCm) || 0 },
    { axis: 'z', cm: Number(product?.depthCm) || 0 },
  ].filter((part) => part.cm > 0);
  const trueSize = sizeParts.length > 0;
  // How far the camera sits, in metres. Once the model is scaled to the product's real size
  // its widest dimension is exactly the widest real one, so the framing can be worked out
  // here instead of measured after load: a percentage radius would be measured against the
  // model-viewer framing taken before scaling, which leaves a true-size model small in its
  // box. A radius tied to the real size keeps the product filling the preview at any size.
  const realWidestCm = trueSize ? Math.max(...sizeParts.map((part) => part.cm)) : 0;
  const previewOrbit = trueSize
    ? `35deg 72deg ${((realWidestCm / 100) * sizeMultiplier * 2.2).toFixed(3)}m`
    : '35deg 72deg 105%';
  // The model URL the effects below key on. Declared here, before any effect, because a
  // dependency array is evaluated during render: reading a later const there throws.
  const glbSrc = product?.modelUrl ? assetUrl(product.modelUrl) : null;
  const [xrSupport, setXrSupport] = useState('checking');

  useEffect(() => {
    if (!product?.modelUrl) return undefined;
    const viewer = viewerRef.current;
    if (!viewer) return undefined;
    // React does not reliably attach onLoad to a custom element, so the load event is
    // wired here, where the capability check already lives.
    const check = () => {
      setArAvailable(Boolean(viewer.canActivateAR));
      if (viewer.loaded) setModelLoaded(true);
    };
    const onStatus = (event) => {
      setArStatus(event.detail.status);
      setArLog((log) => [...log.slice(-9), `${new Date().toLocaleTimeString()} ${event.detail.status}`]);
      if (event.detail.status === 'failed') setArAvailable(false);
    };
    // Measure the model once, then draw it at true size times the buyer's multiplier.
    const applyTrueSize = () => {
      if (!trueSize) return;
      try {
        if (scaledSrcRef.current !== glbSrc) {
          // Read the model at its own scale first: getDimensions reports the model as it is
          // drawn, so a scale applied earlier would otherwise be counted twice.
          viewer.scale = '1 1 1';
          const box = viewer.getDimensions();
          const biggest = sizeParts.reduce((a, b) => (b.cm > a.cm ? b : a));
          const extent = box?.[biggest.axis];
          if (!(extent > 0)) return;
          const factor = biggest.cm / 100 / extent;
          if (!Number.isFinite(factor) || factor <= 0) return;
          trueScaleRef.current = factor;
          scaledSrcRef.current = glbSrc;
        }
        const scale = (trueScaleRef.current || 1) * sizeMultiplier;
        viewer.scale = `${scale} ${scale} ${scale}`;
        // Keep the preview framed on the product whatever its real size is. The percentage
        // radius is measured against the framing taken at load, before any scaling, so a
        // scaled model would sit tiny (or overflow) in the same box. A radius in metres,
        // read off the model after scaling, frames it the same way at every size.
        // The camera radius is worked out in render from the real size (see previewOrbit),
        // so nothing here has to move the camera.
      } catch {
        // A model that cannot be measured is left exactly as it came out of the generator.
        viewer.scale = '1 1 1';
      }
    };
    viewer.addEventListener('load', check);
    viewer.addEventListener('load', applyTrueSize);
    viewer.addEventListener('ar-status', onStatus);
    check();
    if (viewer.loaded) {
      setModelLoaded(true);
      applyTrueSize();
    }
    return () => {
      viewer.removeEventListener('load', check);
      viewer.removeEventListener('load', applyTrueSize);
      viewer.removeEventListener('ar-status', onStatus);
    };
  }, [product?.id, product?.modelUrl, trueSize, glbSrc, sizeMultiplier]);


  useEffect(() => {
    try {
      window.sessionStorage.setItem('ar-log', JSON.stringify(arLog.slice(-12)));
    } catch {
      // Private mode: the log is a courtesy, not a requirement.
    }
  }, [arLog]);

  useEffect(() => {
    if (!diag) return undefined;
    let alive = true;
    if (!navigator.xr) {
      setXrSupport('navigator.xr absent');
      return undefined;
    }
    navigator.xr
      .isSessionSupported('immersive-ar')
      .then((ok) => alive && setXrSupport(`immersive-ar: ${ok}`))
      .catch((err) => alive && setXrSupport(`immersive-ar threw ${err.message}`));
    return () => {
      alive = false;
    };
  }, [diag]);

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
  // A generated model comes out at an arbitrary scale, so the viewer scales it until one
  // glTF unit is one metre at the product's real dimensions, and ar-scale "fixed" keeps that
  // size when AR puts it in the room. The biggest dimension given anchors the scale, because
  // it is the one a generator is least likely to have squashed, and the scale is uniform so
  // the model's proportions are untouched. No dimensions means no scaling and the old auto
  // placement: never a guessed size.
  const hasModel = Boolean(glb);

  const rebuilding = hasModel && product.modelStatus !== 'ready';
  const ready = hasModel;
  const arLabel = ready ? 'View in your room' : STATUS_LABEL[product.modelStatus] || 'Preparing 3D model...';


  return (
    <article>
      {cameraView && glb && (
        <CameraView
          src={glb}
          poster={assetUrl(product.imageUrl)}
          name={product.name}
          onClose={() => setCameraView(false)}
          onUnavailable={() => {
            setCameraView(false);
            setArStatus('failed');
          }}
        />
      )}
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

          {/* Buying: set the quantity, put it in the cart, or go straight to checkout.
              Cash on delivery is the only way to pay, so there is no card form anywhere. */}
          <div className="buy-box">
            <div className="qty" role="group" aria-label="Quantity">
              <button type="button" onClick={() => setQty((n) => Math.max(1, n - 1))} aria-label="Decrease quantity">
                &minus;
              </button>
              <input
                type="number"
                min="1"
                max="99"
                inputMode="numeric"
                value={qty}
                onChange={(event) => {
                  const next = Math.floor(Number(event.target.value));
                  setQty(Number.isFinite(next) ? Math.min(99, Math.max(1, next)) : 1);
                }}
                aria-label="Quantity"
              />
              <button type="button" onClick={() => setQty((n) => Math.min(99, n + 1))} aria-label="Increase quantity">
                +
              </button>
            </div>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => {
                add(product, qty);
                setAdded(true);
              }}
            >
              Add to cart
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => {
                add(product, qty);
                navigate('/checkout');
              }}
            >
              Buy now
            </button>
          </div>
          {added && (
            <p className="muted device-note" role="status">
              Added to your cart. <Link to="/cart">View cart</Link> or{' '}
              <Link to="/checkout">check out</Link>.
            </p>
          )}
          <p className="cod-note">Cash on delivery. You pay the courier when it arrives.</p>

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
            {/* Both controls, on every device, side by side: he chooses by the phone in his
                hand. Each one does what it says, and the one that cannot work here says so
                in a sentence instead of doing nothing. */}
            <button
              type="button"
              className="btn btn-primary"
              disabled={!ready}
              onClick={() => {
                setArLog((log) => [...log.slice(-9), `${new Date().toLocaleTimeString()} Android Product View tapped`]);
                if (!isAndroid) {
                  setDeviceNote(
                    isIos
                      ? 'The Android camera view needs an Android phone. Tap iPhone Product View on this phone.'
                      : 'Both views need a phone: Android Product View on an Android phone, iPhone Product View on an iPhone.'
                  );
                  return;
                }
                setDeviceNote(null);
                setCameraView(true);
              }}
              title={ready ? 'Open the camera and put the product in the room' : 'The 3D model is not ready yet'}
            >
              Android Product View
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={!ready}
              onClick={() => {
                const viewer = viewerRef.current;
                setArLog((log) => [...log.slice(-9), `${new Date().toLocaleTimeString()} iPhone Product View tapped`]);
                if (isAndroid) {
                  setDeviceNote('The iPhone view needs an iPhone. Tap Android Product View on this phone.');
                  return;
                }
                if (viewer && typeof viewer.activateAR === 'function' && viewer.canActivateAR) {
                  setDeviceNote(null);
                  try {
                    viewer.activateAR();
                  } catch (err) {
                    setArStatus('failed');
                    setArError(String(err && err.message ? err.message : err));
                    setDeviceNote('Quick Look did not open. Tap iPhone Product View again, or use Android Product View on an Android phone.');
                  }
                  return;
                }
                setArStatus('failed');
                setArError('activateAR not callable or canActivateAR false');
                setDeviceNote(
                  isIos
                    ? 'Quick Look is not available in this browser. Open this page in Safari on the iPhone.'
                    : 'Both views need a phone: Android Product View on an Android phone, iPhone Product View on an iPhone.'
                );
              }}
              title={ready ? 'Open this product in the room through Quick Look' : 'The 3D model is not ready yet'}
            >
              iPhone Product View
            </button>
          </div>

          {!ready && <p className="muted device-note">{arLabel}</p>}
          {deviceNote && (
            <p className="muted device-note" role="status">
              {deviceNote}
            </p>
          )}

          {ready && (
            <div className="ar-panel">
              {/* One viewer covers both platforms. Its own AR button is hidden: the page's two
                  named controls are the only way in, and both of them are always on screen. */}
              <div className="ar-viewer">
                <model-viewer
                  ref={viewerRef}
                  src={glb}
                  ios-src={usdz || undefined}
                  alt={product.name}
                  ar
                  ar-modes="webxr scene-viewer quick-look"
                  ar-scale={trueSize ? 'fixed' : 'auto'}
                  camera-controls
                  environment-image="neutral"
                  exposure="1.1"
                  shadow-intensity="0.7"
                  shadow-softness="0.8"
                  camera-orbit={previewOrbit}
                  poster={assetUrl(product.imageUrl)}
                  style={{ width: '100%', height: '100%' }}
                >
                  {/* The viewer's own AR button is hidden in CSS on every platform: the only
                      two controls are the named buttons above, and Quick Look is started from
                      the iPhone one through the viewer's own API. */}
                </model-viewer>
              </div>
              {trueSize && (
                /* Real size is the starting point, not a lock: the buyer can take the product
                   smaller or bigger and reads where they are as a multiplier of true size.
                   The same scale is what AR opens with on Android, where we own the scene.
                   On iPhone Quick Look the pinch is Apple's and there is no number to show,
                   so none is claimed there. */
                <div className="size-control">
                  <span className="size-label">Size</span>
                  <button
                    type="button"
                    className="size-step"
                    aria-label="smaller than real size"
                    onClick={() => setSizeMultiplier((m) => Math.max(0.5, Math.round((m - 0.05) * 100) / 100))}
                  >
                    −
                  </button>
                  <input
                    type="range"
                    min="0.5"
                    max="2"
                    step="0.05"
                    value={sizeMultiplier}
                    onChange={(event) => setSizeMultiplier(Number(event.target.value))}
                    aria-label="Size relative to real size"
                  />
                  <button
                    type="button"
                    className="size-step"
                    aria-label="bigger than real size"
                    onClick={() => setSizeMultiplier((m) => Math.min(2, Math.round((m + 0.05) * 100) / 100))}
                  >
                    +
                  </button>
                  <span className="size-value" aria-live="polite">
                    {sizeMultiplier.toFixed(2)}×
                  </span>
                  <button
                    type="button"
                    className="size-reset"
                    onClick={() => setSizeMultiplier(1)}
                    disabled={sizeMultiplier === 1}
                  >
                    Real size
                  </button>
                </div>
              )}
              {diag && (
                <pre className="ar-diag">
{[
  `model-viewer: ${window.customElements && customElements.get('model-viewer') ? 'registered' : 'not registered'}`,
  `user agent: ${navigator.userAgent}`,
  `navigator.xr: ${navigator.xr ? 'present' : 'absent'}`,
  `xr ${xrSupport}`,
  `canActivateAR: ${String(arAvailable)}`,
  `ar-modes: ${viewerRef.current ? viewerRef.current.getAttribute('ar-modes') : 'n/a'}`,
  `loaded: ${String(modelLoaded)}`,
  `status: ${arStatus || 'none yet'}`,
  `error: ${arError || 'none'}`,
  `log: ${arLog.length ? arLog.join(' | ') : 'nothing yet'}`,
  `android: ${isAndroid}`,
  `android camera path: ${isAndroid ? 'camera view (no ARCore)' : 'not used'}`,
].join('\n')}
                </pre>
              )}
              {arAvailable === false || arStatus === 'failed' ? (
                isAndroid ? (
                  <p className="ar-unavailable" dir="rtl" lang="ar">
                    الـ AR هنا بيفتح بكاميرا الموبايل: دوس Android Product View. وزرار iPhone
                    Product View بيشتغل على iPhone بس. المعاينة ثلاثية الأبعاد فوق شغالة عادي.
                  </p>
                ) : isIos ? (
                  <p className="ar-unavailable">
                    AR on this phone opens through iPhone Product View. Android Product View is the
                    one for an Android phone.
                  </p>
                ) : (
                  <p className="ar-unavailable">
                    Both views need a phone: Android Product View on an Android phone, iPhone
                    Product View on an iPhone. The 3D preview above works here.
                  </p>
                )
              ) : (
                !isAndroid && (
                  <p className="muted">Opens AR on iPhone (Quick Look).</p>
                )
              )}
            </div>
          )}
        </div>
      </div>
    </article>
  );
}
