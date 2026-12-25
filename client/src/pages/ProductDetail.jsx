import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import CameraView from '../components/CameraView.jsx';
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

/**
 * Google's documented Scene Viewer intent. On Android this is the reliable path: the
 * intent hands the model to Google's own viewer, which is the app that actually draws AR.
 * model-viewer's activateAR() is kept for iOS Quick Look, where it works.
 */
/**
 * Google's documented link form. Chrome on Android routes this to Scene Viewer through
 * App Links, which is the path a plain web link takes, so it is tried before the intent.
 */
function sceneViewerUrl(modelUrl, mode = 'ar_preferred') {
  return `https://arvr.google.com/scene-viewer/1.0?file=${encodeURIComponent(modelUrl)}&mode=${mode}`;
}

function sceneViewerIntent(modelUrl, fallbackUrl) {
  const file = encodeURIComponent(modelUrl);
  const fallback = encodeURIComponent(fallbackUrl || modelUrl);
  return (
    `intent://arvr.google.com/scene-viewer/1.0?file=${file}&mode=ar_only` +
    `#Intent;scheme=https;package=com.google.ar.core;action=android.intent.action.VIEW;` +
    `S.browser_fallback_url=${fallback};end;`
  );
}

// Bumped whenever the AR path changes: a diagnostic screenshot has to say which build it
// came from, or two people argue about a page that no longer exists.
const AR_BUILD = 'ar-9 camera view on android';

export default function ProductDetail() {
  const { id } = useParams();
  const [product, setProduct] = useState(null);
  const [error, setError] = useState('');
  // The viewer is mounted as soon as the product arrives: the button that launches AR is
  // then the button the buyer actually sees, and one tap reaches the camera. The cost is
  // the model download the viewer would do on the first tap anyway.
  const [modelLoaded, setModelLoaded] = useState(false);
  // AR is a device capability, not a promise: iPhone opens Quick Look, an Android phone
  // needs Google Play Services for AR underneath WebXR or Scene Viewer. When the phone
  // cannot do it, say so and point at Google's app instead of showing a button that fails.
  const viewerRef = useRef(null);
  const [arAvailable, setArAvailable] = useState(null);
  // The launch itself: the page's own button is what a person taps, so it has to call
  // activateAR() on the viewer. Toggling the preview and leaving the real button inside
  // the viewer is how a capable phone ends up with a button that appears to do nothing.
  const [arStatus, setArStatus] = useState(null);
  // Android without ARCore: the camera view is the honest path, and it needs no system AR.
  const [cameraView, setCameraView] = useState(false);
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
    viewer.addEventListener('load', check);
    viewer.addEventListener('ar-status', onStatus);
    check();
    if (viewer.loaded) setModelLoaded(true);
    return () => {
      viewer.removeEventListener('load', check);
      viewer.removeEventListener('ar-status', onStatus);
    };
  }, [product?.id, product?.modelUrl]);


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
              disabled={!modelLoaded}
              onClick={() => {
                // activateAR() stays inside the tap: Android refuses a launch that is not
                // part of the user's gesture, and mounting the viewer earlier does not
                // change that.
                const viewer = viewerRef.current;
                const android = /android/i.test(navigator.userAgent);
                setArLog((log) => [...log.slice(-9), `${new Date().toLocaleTimeString()} tap received (${android ? 'android' : 'not android'})`]);
                try {
                  if (android && glb) {
                    setCameraView(true);
                    setArLog((log) => [...log.slice(-9), `${new Date().toLocaleTimeString()} opening the camera view`]);
                    return;
                  }
                  if (false) {
                    // Three ways in, tried in the order Google documents them for the web:
                    // the link form first, then the explicit intent, then the viewer's own
                    // launch. Each step is logged, so a screenshot says how far it got.
                    const step = (text) =>
                      setArLog((log) => [...log.slice(-9), `${new Date().toLocaleTimeString()} ${text}`]);
                    const stillHere = () => document.visibilityState === 'visible';

                    // The explicit intent first: if nothing answers it, the page stays put
                    // and the next step can run. The link form is opened in its own tab,
                    // because when App Links do not intercept it the browser shows an error
                    // page, and that must not be the tab he is standing on.
                    step('firing intent (ar_only)');
                    window.location.href = sceneViewerIntent(glb, window.location.href);
                    window.setTimeout(() => {
                      if (!stillHere()) return;
                      step('intent did not open; opening scene-viewer link in a new tab');
                      window.open(sceneViewerUrl(glb), '_blank', 'noopener');
                      window.setTimeout(() => {
                        if (!stillHere()) return;
                        const v = viewerRef.current;
                        if (v && typeof v.activateAR === 'function' && v.canActivateAR) {
                          step('link did not take; trying activateAR');
                          v.activateAR();
                          // If the camera did not open, the page is still on screen. Say so
                          // in words: a button that silently does nothing is the worst result.
                          window.setTimeout(() => {
                            if (stillHere()) {
                              step('activateAR did not open the camera');
                              setArStatus('failed');
                            }
                          }, 2000);
                        } else {
                          step('no AR path left on this device');
                          setArStatus('failed');
                        }
                      }, 2500);
                    }, 2500);
                    return;
                  }
                  if (viewer && typeof viewer.activateAR === 'function' && viewer.canActivateAR) {
                    viewer.activateAR();
                    return;
                  }
                  setArStatus('failed');
                  setArError('activateAR not callable or canActivateAR false');
                } catch (err) {
                  setArStatus('failed');
                  setArError(String(err && err.message ? err.message : err));
                }
              }}
              disabled={!ready}
              title={ready ? 'View this product in your room' : 'The 3D model is not ready yet'}
            >
              {ready
                ? /android/i.test(navigator.userAgent)
                  ? modelLoaded
                    ? 'شوف المنتج بالكاميرا'
                    : 'بنجهز الموديل...'
                  : !modelLoaded
                  ? 'Loading 3D...'
                  : arAvailable === false || arStatus === 'failed'
                    ? 'View 3D preview'
                    : 'View in your room'
                : arLabel}
            </button>
          </div>

          {ready && (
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
              {diag && (
                <pre className="ar-diag">
{[
  `build: ${AR_BUILD}`,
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
  `android: ${/android/i.test(navigator.userAgent)}`,
  `scene-viewer link (opened in a new tab if the intent fails):`,
  `${sceneViewerUrl(glb || '')}`,
  `scene-viewer intent (fired first):`,
  `${sceneViewerIntent(glb || '', typeof window !== 'undefined' ? window.location.href : '')}`,
].join('\n')}
                </pre>
              )}
              {arAvailable === false || arStatus === 'failed' ? (
                /android/i.test(navigator.userAgent) ? (
                  <p className="ar-unavailable" dir="rtl" lang="ar">
                    الـ AR مش متاح على الموبايل ده دلوقتي. نزّل أو حدّث{' '}
                    <a
                      href="https://play.google.com/store/apps/details?id=com.google.ar.core"
                      target="_blank"
                      rel="noreferrer"
                    >
                      Google Play Services for AR
                    </a>{' '}
                    من جوجل بلاي، وبعدها جرّب تاني. المعاينة ثلاثية الأبعاد شغالة عادي من غيرها.
                  </p>
                ) : (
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
                )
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
