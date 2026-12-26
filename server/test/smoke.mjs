/**
 * End-to-end smoke test: boots the API against an in-memory MongoDB, then walks the
 * real flows (register -> login -> product with/without a 3D model -> list -> detail).
 * Run with: npm run smoke
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'smoke-test-secret';
// Force the no-token path: the smoke test must never call the real generation service.
process.env.HF_TOKEN = '';
process.env.JWT_EXPIRES_IN = '1h';

const { connectDb } = await import('../src/config/db.js');
const { createApp } = await import('../src/app.js');

const here = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE_GLB = path.resolve(here, '../public/models/astronaut.glb');

const mongod = await MongoMemoryServer.create();
await connectDb(mongod.getUri('creative-smoke'));

const server = createApp().listen(0);
const { port } = server.address();
const base = `http://127.0.0.1:${port}`;

let failures = 0;
function check(label, condition, extra = '') {
  const mark = condition ? 'PASS' : 'FAIL';
  if (!condition) failures += 1;
  console.log(`${mark}  ${label}${extra ? ` - ${extra}` : ''}`);
}

async function json(res) {
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
}

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

function productForm({ name, withModel = false }) {
  const form = new FormData();
  form.append('name', name);
  form.append('description', `${name} description`);
  form.append('price', '1250');
  form.append('image', new Blob([png], { type: 'image/png' }), 'product.png');
  if (withModel) {
    form.append('model', new Blob([fs.readFileSync(SAMPLE_GLB)], { type: 'model/gltf-binary' }), 'model.glb');
  }
  return form;
}

async function waitForStatus(id, statuses, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const { body } = await json(await fetch(`${base}/api/products/${id}`));
    last = body?.product?.modelStatus;
    if (statuses.includes(last)) return last;
    await new Promise((r) => setTimeout(r, 150));
  }
  return last;
}

try {
  const health = await json(await fetch(`${base}/api/health`));
  check('GET /api/health', health.status === 200 && health.body.ok === true);

  const seller = await json(
    await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Seller Sam',
        email: 'seller@example.com',
        password: 'secret123',
        phone: '+201000000001',
        role: 'seller',
      }),
    })
  );
  check('POST /api/auth/register (seller)', seller.status === 201 && Boolean(seller.body.token), `status ${seller.status}`);

  const buyer = await json(
    await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Buyer Bea',
        email: 'buyer@example.com',
        password: 'secret123',
        phone: '+201000000002',
        role: 'buyer',
      }),
    })
  );
  check('POST /api/auth/register (buyer)', buyer.status === 201);

  const badRole = await json(
    await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'X', email: 'x@example.com', password: 'secret123', phone: '1', role: 'admin' }),
    })
  );
  check('register rejects unknown role', badRole.status === 400);

  const login = await json(
    await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'seller@example.com', password: 'secret123' }),
    })
  );
  check('POST /api/auth/login', login.status === 200 && Boolean(login.body.token));
  const sellerToken = login.body.token;

  const wrongPassword = await json(
    await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'seller@example.com', password: 'nope' }),
    })
  );
  check('login rejects wrong password', wrongPassword.status === 401);

  const me = await json(
    await fetch(`${base}/api/auth/me`, { headers: { Authorization: `Bearer ${sellerToken}` } })
  );
  check('GET /api/auth/me with token', me.status === 200 && me.body.user.role === 'seller');

  const noToken = await json(await fetch(`${base}/api/auth/me`));
  check('GET /api/auth/me without token -> 401', noToken.status === 401);

  // --- product with a manual GLB: ready immediately ---
  const withModel = await json(
    await fetch(`${base}/api/products`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${sellerToken}` },
      body: productForm({ name: 'Wooden chair', withModel: true }),
    })
  );
  check(
    'POST /api/products with a GLB -> ready',
    withModel.status === 201 && withModel.body?.product?.modelStatus === 'ready' && Boolean(withModel.body?.product?.modelUrl),
    `status ${withModel.status}, modelStatus ${withModel.body?.product?.modelStatus}`
  );
  const readyId = withModel.body?.product?.id;
  check('imageUrl is root-relative', String(withModel.body?.product?.imageUrl).startsWith('/uploads/'));

  const imageRes = await fetch(`${base}${withModel.body.product.imageUrl}`);
  check('uploaded image is served from /uploads', imageRes.status === 200);
  const modelRes = await fetch(`${base}${withModel.body.product.modelUrl}`);
  check('uploaded GLB is served from /uploads', modelRes.status === 200, `status ${modelRes.status}`);

  // --- product without a model: background job runs and fails (stub provider) ---
  const auto = await json(
    await fetch(`${base}/api/products`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${sellerToken}` },
      body: productForm({ name: 'Auto model product' }),
    })
  );
  check(
    'POST /api/products without a GLB -> pending',
    auto.status === 201 && auto.body?.product?.modelStatus === 'pending',
    `modelStatus ${auto.body?.product?.modelStatus}`
  );
  const autoId = auto.body?.product?.id;
  const autoStatus = await waitForStatus(autoId, ['failed', 'ready']);
  check('background generation leaves processing (no HF_TOKEN -> failed)', ['failed', 'ready'].includes(autoStatus), `ended at ${autoStatus}`);

  // --- manual attach on the failed product ---
  const attachForm = new FormData();
  attachForm.append('model', new Blob([fs.readFileSync(SAMPLE_GLB)], { type: 'model/gltf-binary' }), 'model.glb');
  const attach = await json(
    await fetch(`${base}/api/products/${autoId}/model`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${sellerToken}` },
      body: attachForm,
    })
  );
  check(
    'PATCH /api/products/:id/model attaches a GLB -> ready',
    attach.status === 200 && attach.body?.product?.modelStatus === 'ready',
    `status ${attach.status}`
  );

  const retryReady = await json(
    await fetch(`${base}/api/products/${readyId}/model/retry`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${sellerToken}` },
    })
  );
  check('retry on a ready product -> 409', retryReady.status === 409);

  const buyerForm = productForm({ name: 'Nope' });
  const buyerCreate = await json(
    await fetch(`${base}/api/products`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${buyer.body.token}` },
      body: buyerForm,
    })
  );
  check('buyer cannot create a product -> 403', buyerCreate.status === 403);

  const list = await json(await fetch(`${base}/api/products`));
  check('GET /api/products lists both products', list.status === 200 && list.body.products.length === 2);

  const detail = await json(await fetch(`${base}/api/products/${readyId}`));
  check('GET /api/products/:id', detail.status === 200 && detail.body.product.name === 'Wooden chair');

  const mine = await json(
    await fetch(`${base}/api/products/mine`, { headers: { Authorization: `Bearer ${sellerToken}` } })
  );
  check('GET /api/products/mine (seller)', mine.status === 200 && mine.body.products.length === 2);

  const missing = await json(await fetch(`${base}/api/products/000000000000000000000000`));
  check('GET unknown product -> 404', missing.status === 404);

  // Cash on delivery: a guest orders, the server prices it from the shelf, the seller sees
  // it, and the buyer cannot read the seller's order book.
  const orderBody = {
    buyerName: 'Smoke Buyer',
    phone: '0100 123 4567',
    address: '12 Nile St, Cairo',
    items: [{ productId: readyId, qty: 2 }, { productId: readyId, qty: 1 }],
  };
  const placed = await json(
    await fetch(`${base}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(orderBody),
    })
  );
  check(
    'POST /api/orders (guest) -> 201, one line with the merged quantity',
    placed.status === 201 && placed.body?.order?.items?.length === 1 && placed.body.order.items[0].qty === 3,
    `status ${placed.status}, lines ${placed.body?.order?.items?.length}, qty ${placed.body?.order?.items?.[0]?.qty}`
  );
  check(
    'order total comes from the shelf price (3 x 1250)',
    placed.body?.order?.total === 3750,
    `total ${placed.body?.order?.total}`
  );
  check(
    'order records the normalised phone and cash on delivery',
    placed.body?.order?.phone === '01001234567' && placed.body?.order?.paymentMethod === 'cod'
  );

  const badPhone = await json(
    await fetch(`${base}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...orderBody, phone: '123' }),
    })
  );
  check('POST /api/orders with an unusable phone -> 400', badPhone.status === 400);

  const emptyCart = await json(
    await fetch(`${base}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...orderBody, items: [] }),
    })
  );
  check('POST /api/orders with an empty cart -> 400', emptyCart.status === 400);

  const sellerOrders = await json(
    await fetch(`${base}/api/orders/mine`, { headers: { Authorization: `Bearer ${sellerToken}` } })
  );
  check(
    'GET /api/orders/mine (seller) shows the order with the buyer number',
    sellerOrders.status === 200 &&
      sellerOrders.body.orders?.length === 1 &&
      sellerOrders.body.orders[0].phone === '01001234567'
  );

  const buyerOrders = await json(
    await fetch(`${base}/api/orders/mine`, { headers: { Authorization: `Bearer ${buyer.body.token}` } })
  );
  check('a buyer cannot read the seller order book -> 403', buyerOrders.status === 403);

  const delivered = await json(
    await fetch(`${base}/api/orders/${placed.body.order.id}/status`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${sellerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'delivered' }),
    })
  );
  check('PATCH order status -> delivered', delivered.status === 200 && delivered.body.order.status === 'delivered');

  // A guest buyer has no account, so the browser's own number is what lists his orders
  // again later. It must find his order, and it must not find anyone else's.
  const buyerToken = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
  const mineOrder = await json(
    await fetch(`${base}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...orderBody, buyerName: 'Returning Buyer', buyerToken }),
    })
  );
  check('POST /api/orders with a buyer token -> 201', mineOrder.status === 201);

  const buyerList = await json(
    await fetch(`${base}/api/orders/buyer`, { headers: { 'X-Buyer-Token': buyerToken } })
  );
  check(
    'GET /api/orders/buyer returns only this browser order',
    buyerList.status === 200 && buyerList.body.orders?.length === 1 && buyerList.body.orders[0].buyerName === 'Returning Buyer',
    `status ${buyerList.status}, count ${buyerList.body?.orders?.length}`
  );

  const otherBuyer = await json(
    await fetch(`${base}/api/orders/buyer`, { headers: { 'X-Buyer-Token': 'ffffffffffffffffffffffffffffffff' } })
  );
  check('another browser number sees no orders', otherBuyer.status === 200 && otherBuyer.body.orders?.length === 0);

  const noBuyerToken = await json(await fetch(`${base}/api/orders/buyer`));
  check('GET /api/orders/buyer without a number -> 400', noBuyerToken.status === 400);

  const sampleGlb = await fetch(`${base}/static/models/astronaut.glb`);
  const sampleUsdz = await fetch(`${base}/static/models/astronaut.usdz`);
  check(
    'sample GLB + USDZ are served from /static/models',
    sampleGlb.status === 200 && sampleUsdz.status === 200,
    `glb ${sampleGlb.status}, usdz ${sampleUsdz.status}`
  );
} catch (err) {
  failures += 1;
  console.error('FAIL  unexpected error:', err);
} finally {
  server.close();
  await mongoose.disconnect();
  await mongod.stop();
}

console.log(failures === 0 ? '\nAll smoke checks passed.' : `\n${failures} smoke check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
