import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, assetUrl } from '../api.js';
import { formatPrice } from '../format.js';

export default function Products() {
  const [products, setProducts] = useState([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    api('/products', { auth: false })
      .then((data) => setProducts(data.products))
      .catch((err) => setError(err.message))
      .finally(() => setLoading(false));
  }, []);

  if (loading) return <p className="loading">Loading products...</p>;
  if (error) return <p className="error">{error}</p>;

  if (products.length === 0) {
    return (
      <section className="empty">
        <h2>No products yet</h2>
        <p>Sellers can add the first product from their dashboard.</p>
        <Link to="/register" className="btn btn-primary">
          Register as a seller
        </Link>
      </section>
    );
  }

  return (
    <>
      <div className="page-head">
        <h1>Products</h1>
        <p className="lede">
          Pick a piece to see the details, then view it in 3D on your phone.
        </p>
      </div>

      <div className="grid">
        {products.map((product) => {
          const ready = product.modelStatus === 'ready' && Boolean(product.modelUrl);
          const href = `/products/${product.id}`;

          return (
            <article key={product.id} className="product-card">
              <Link to={href} className="product-media" tabIndex={-1} aria-hidden="true">
                <img src={assetUrl(product.imageUrl)} alt="" loading="lazy" />
                {ready && <span className="badge">AR ready</span>}
              </Link>

              <div className="product-body">
                <Link to={href} className="product-name">
                  {product.name}
                </Link>
                {product.description && <p className="product-desc">{product.description}</p>}
                <p className="product-price">{formatPrice(product.price)}</p>
                {product.modelStatus === 'no_model' && (
                  <p className="model-note">Model not ready yet. The photo is the product for now.</p>
                )}

                <div className="product-actions">
                  <Link to={href} className="btn btn-secondary btn-sm">
                    Details
                  </Link>
                  <Link
                    to={ready ? `${href}?ar=1` : href}
                    className={`btn btn-primary btn-sm${ready ? '' : ' is-disabled'}`}
                    aria-disabled={!ready}
                    title={ready ? 'Open this product in your room' : 'The 3D model is not ready yet'}
                  >
                    View in AR
                  </Link>
                </div>
              </div>
            </article>
          );
        })}
      </div>
    </>
  );
}
