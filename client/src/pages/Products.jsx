import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, assetUrl } from '../api.js';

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

  if (loading) return <p>Loading products...</p>;
  if (error) return <p className="error">{error}</p>;
  if (products.length === 0) return <p>No products yet. Sellers can add some from their dashboard.</p>;

  return (
    <>
      <h1>Products</h1>
      <div className="grid">
        {products.map((product) => (
          <Link key={product.id} to={`/products/${product.id}`} className="card product">
            <img src={assetUrl(product.imageUrl)} alt={product.name} />
            <h2>{product.name}</h2>
            <p className="price">{product.price} EGP</p>
          </Link>
        ))}
      </div>
    </>
  );
}
