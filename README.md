# Creative

A small two-role marketplace for a graduation project: sellers list products with a
photo, buyers browse them, and every product page has an **AR** button that shows
the product in the room through the phone camera.

Payment is **cash on delivery** - there is no payment gateway, no cart checkout and
no card fields anywhere in the project.

## Stack

- **Frontend** - React 18 + Vite + React Router, plain CSS
- **Backend** - Node.js + Express, Mongoose, JWT auth, multer for image uploads, `@gradio/client` for the TRELLIS.2 Space
- **Database** - MongoDB

## What works / what is stubbed

Works:

- Register (name, email, password, phone, buyer or seller role), login, JWT-protected routes
- Seller dashboard: add a product with name, details, price and an image (stored in MongoDB GridFS)
- Buyer: product grid, product detail page, "Payment on delivery" line
- AR button on the product page: one `<model-viewer>` with the GLB, which opens WebXR or
  Scene Viewer on Android and Quick Look on iPhone (model-viewer builds the USDZ on the
  fly, so no USDZ file is needed).
- 3D model lifecycle: every product has `modelStatus` = `pending` -> `processing` ->
  `ready` | `failed`. Creating a product without a 3D file starts a background
  generation job; creating one with a `.glb` is `ready` immediately. The buyer's page
  only enables the AR button when the status is `ready`.

Stubbed / external:

- **The 3D generation call is real but needs a free Hugging Face token.** The backend
  calls the public Space `microsoft/TRELLIS.2` through its Gradio API, gets a `.glb`
  back and saves it. ZeroGPU meters callers by daily GPU seconds, so it needs
  `HF_TOKEN` in `server/.env`; without a token, or when the quota is gone, the product
  ends at `failed` and the seller can attach a `.glb` by hand instead.

Not included: payments, chat, search or filters, product editing/deletion, image
resizing, refresh tokens.

## Layout

```
creative/
├── DEPLOY.md                free deployment: Atlas M0 + Render + Vercel
├── render.yaml              Render blueprint for the API
├── server/                  Express API
│   ├── src/
│   │   ├── index.js            entry point (connect DB, listen)
│   │   ├── app.js              express app + route wiring + static dirs
│   │   ├── config/db.js
│   │   ├── models/             User.js, Product.js
│   │   ├── controllers/        auth.controller.js, product.controller.js
│   │   ├── routes/             auth.routes.js, product.routes.js
│   │   ├── middleware/         auth.js (JWT + roles), upload.js (multer), error.js
│   │   ├── storage/gridfs.js   product images + models live in MongoDB (GridFS)
│   │   ├── services/modelGeneration.service.js   <-- TRELLIS.2 call lives here
│   │   └── scripts/seed.js     demo seller, buyer and an AR-ready product
│   ├── public/                 sample 3D files + demo image (served at /static)
│   └── test/smoke.mjs          end-to-end smoke test
└── client/                  React app (vercel.json for the Vercel build)
    └── src/
        ├── api.js                  fetch wrapper, token storage, assetUrl()
        ├── context/AuthContext.jsx
        ├── components/ProtectedRoute.jsx
        └── pages/                  Register, Login, Products, ProductDetail, SellerDashboard
```

## What you need installed

- **Node.js 18 or newer** (with npm) - `node -v` should print v18+
- **MongoDB** - either installed locally so `mongod` runs on `127.0.0.1:27017`, or a free
  MongoDB Atlas cluster (then put its connection string in `MONGO_URI`)
- A free **Hugging Face token** (https://huggingface.co/settings/tokens, read scope) for automatic
  3D generation. Without it everything still runs; products just end up without a model
  unless you upload a `.glb`
- A phone on the **same Wi-Fi** as the laptop, for the AR test
- Internet on the phone and laptop while demoing: the `<model-viewer>` script loads from
  unpkg.com, and Quick Look/Scene Viewer fetch their files over the network

## Run it

### 1. Backend

```bash
cd server
cp .env.example .env        # then set JWT_SECRET to any long random string
npm install
npm run seed                # optional: demo accounts + an AR-ready product
npm run dev                 # http://localhost:5000
```

`.env`:

| var | meaning |
| --- | --- |
| `PORT` | API port, default 5000 |
| `MONGO_URI` | e.g. `mongodb://127.0.0.1:27017/marketplace` |
| `JWT_SECRET` | long random string, required - the server refuses to start without it |
| `JWT_EXPIRES_IN` | token lifetime, default `7d` |
| `HF_TOKEN` | free Hugging Face token - enables automatic 3D generation; empty means generation is skipped |
| `HF_RESOLUTION` | `512` / `1024` / `1536`, default `1024` (higher = slower, more GPU seconds) |
| `MODEL_GENERATION_TIMEOUT_MS` | give up on one generation run after this, default `300000` |

The server exits at startup if `JWT_SECRET` is missing or MongoDB is unreachable.

Seeded accounts (after `npm run seed`):

| role | email | password |
| --- | --- | --- |
| seller | `seller@creative.test` | `demo1234` |
| buyer | `buyer@creative.test` | `demo1234` |

### 2. Frontend

```bash
cd client
npm install
npm run dev                 # http://localhost:5173
```

Vite proxies `/api`, `/uploads` and `/static` to `http://localhost:5000`, so nothing
else needs configuring in development. Files are stored in MongoDB in development too -
the same code path as production, so what works locally works when deployed. `npm run build` writes `client/dist/`;
`npm run preview` serves that build on port 4173.

### 3. Try it in the browser

1. Log in as the seller (or register a new seller), add a product with an image.
2. Log out, log in as the buyer, open the product from the grid.
3. Open the demo "Astronaut (AR demo)" product and press **AR** to see the 3D viewer.

### 4. Test on your phone (same Wi-Fi)

1. Find the laptop's LAN IP: `ipconfig getifaddr en0` (macOS) or `hostname -I` (Linux) or
   `ipconfig` (Windows). Example: `192.168.1.20`.
2. Start the backend and the frontend as above. The Vite config already sets
   `host: true`, so the dev server listens on all interfaces.
3. On the phone, open **`http://192.168.1.20:5173`**. The proxy forwards `/api`,
   `/uploads` and `/static` to the backend on the laptop, so nothing else is needed.
4. If the proxy route misbehaves on your network, call the API directly instead: create
   `client/.env` with `VITE_API_BASE_URL=http://192.168.1.20:5000` and restart
   `npm run dev`. CORS is open on the backend, so this works too.
5. Allow the app through the laptop firewall if the phone cannot connect (port 5173,
   and 5000 if you use the direct API URL).

Notes for the AR demo on a phone:

- **Android**: Chrome uses WebXR (needs Chrome 81+ and ARCore on the device). If WebXR is
  unavailable it falls back to the Scene Viewer intent.
- **iPhone**: Safari opens Quick Look, which needs a USDZ; model-viewer generates one from
  the GLB when the AR button is pressed, so there is nothing extra to prepare. Quick Look
  generally wants an HTTPS URL, so over plain `http://` on the LAN it may refuse. For a
  reliable iPhone demo, serve the frontend and API over HTTPS (ngrok, or `vite --https`).

### Smoke test

```bash
cd server
npm run smoke
```

Boots the API against an in-memory MongoDB (`mongodb-memory-server`; the first run
downloads a mongod binary), then checks health, register, login, JWT guard, role guard
on product creation and image serving, the manual-GLB path ending at `ready`, the
background job leaving `pending` and failing without a token (the test never calls the
real service), attaching a model to a failed product, retry guard,
product list/detail/mine, and the sample GLB/USDZ being served. Exits non-zero on
failure.

## Deploy it (free)

`DEPLOY.md` has the whole path: MongoDB Atlas M0 for the database, `render.yaml` for the
API on Render, `client/vercel.json` for the frontend on Vercel, plus the free-tier limits
(Render sleeping after ~15 min idle, Atlas 512 MB including your files) and how to point
the frontend at the deployed API with `VITE_API_BASE_URL`.

## Data models

### User

| field | type | notes |
| --- | --- | --- |
| `name` | String | required |
| `email` | String | required, unique, lowercased |
| `password` | String | required, min 6, bcrypt-hashed in a `pre('save')` hook, `select: false` |
| `phone` | String | required |
| `role` | String | required, `buyer` or `seller` |
| `createdAt` / `updatedAt` | Date | timestamps |

### Product

| field | type | notes |
| --- | --- | --- |
| `name` | String | required |
| `description` | String | required |
| `price` | Number | required, >= 0 |
| `imageUrl` | String | required, root-relative, e.g. `/uploads/1712-123.png` |
| `modelUrl` | String | GLB for Android `<model-viewer>`, `null` until a model exists |
| `modelUrlIos` | String | optional USDZ override for iOS Quick Look; leave `null` - model-viewer generates one on the fly |
| `modelStatus` | String | `pending` \| `processing` \| `ready` \| `failed`, default `pending` |
| `modelError` | String | last generation error, `null` when there is none |
| `seller` | ObjectId -> User | required |
| `createdAt` / `updatedAt` | Date | timestamps |

URLs are stored root-relative (`/uploads/...`, `/static/...`) so the same records work
whether the browser reaches the API through the Vite proxy or by LAN IP.

## API

Base path `/api`. Protected routes take `Authorization: Bearer <token>`.

| method | path | auth | body | returns |
| --- | --- | --- | --- | --- |
| GET | `/health` | - | - | `{ ok: true }` |
| POST | `/auth/register` | - | `{ name, email, password, phone, role }` | `201 { token, user }` |
| POST | `/auth/login` | - | `{ email, password }` | `200 { token, user }` |
| GET | `/auth/me` | any user | - | `200 { user }` |
| GET | `/products` | - | - | `200 { products: [...] }` (newest first, seller name populated) |
| GET | `/products/:id` | - | - | `200 { product }` |
| GET | `/products/mine` | seller | - | `200 { products: [...] }` |
| POST | `/products` | seller | `multipart/form-data`: `name`, `description`, `price`, `image` (required), `model` (.glb, optional), `modelIos` (.usdz, optional) | `201 { product }` - `ready` with a `model`, otherwise `pending` and generation starts |
| PATCH | `/products/:id/model` | seller (owner) | `multipart/form-data`: `model` (.glb, required), `modelIos` (.usdz, optional) | `200 { product }` - status becomes `ready` |
| POST | `/products/:id/model/retry` | seller (owner) | - | `200 { product }` - re-runs generation, `409` if already ready/processing |

Errors are JSON: `{ error: "message" }` with 400 (validation), 401 (auth), 403 (wrong
role or not the owner), 404, 409 (duplicate email), 500.

Uploads: JPEG/PNG/WebP/GIF images (max 20 MB) and `.glb`/`.usdz` models, stored in
**MongoDB GridFS** and served by the API at `/uploads/<filename>`. Keeping files in the
database means a free host with an ephemeral disk (Render, Railway, ...) can be redeployed
without losing them. Sample assets ship with the code and are served from `/static`.

## The 3D model lifecycle

```
create product
  ├── seller attached a .glb  ──────────────────────► modelStatus: ready
  └── no .glb
        └── background job (enqueueModelGeneration)
              ├── modelStatus: processing
              ├── generateModelFromImage()  → microsoft/TRELLIS.2 on Hugging Face
              ├── success ───────────────────────────► ready  (GLB saved to uploads/models)
              └── failure / no HF_TOKEN / quota ─────► failed (modelError saved)
```

- Generation runs **once, at product creation**. Buyers never trigger it; their page only
  loads the stored file.
- The buyer's AR button is enabled only for `ready`. Otherwise it is visibly disabled and
  reads "Preparing 3D model..." (`pending` / `processing`) or "3D model unavailable"
  (`failed`). No broken button.
- The manual `.glb` upload on the dashboard and the automatic job write the **same two
  fields** (`modelUrl`, `modelUrlIos`), so swapping in a real provider later changes
  nothing else.
- A failed product can be fixed two ways from the dashboard: attach a `.glb`, or press
  **Retry** to run generation again.

### Why the models looked flat and dark (fixed 24 Dec 2026)

The image-to-3D provider returns a mesh with **no material**: positions and per-vertex
colours (`COLOR_0`) only. A glTF primitive with no material gets the spec defaults,
`metallicFactor 1` and `roughnessFactor 1`, so the viewer renders a fully metallic, fully
rough surface lit only by the environment - a black desk comes out flat black with no
surface detail, a white one comes out grey and washed out. AR viewers additionally ignore
`COLOR_0` completely, which is why the colours had to be baked into a texture at all.

Three things were wrong and are fixed in `glbTexture.service.js` and
`modelGeneration.service.js`:

- **The bake failed on real meshes and nobody noticed.** The atlas sizing threw
  `Too many triangles (...) for a 1024px atlas` for any mesh over roughly 65k triangles
  (InstantMesh returns 99k-122k), the error was logged as a warning, and the raw
  materialless GLB was stored. The atlas now grows itself (up to 4096) instead of throwing.
- **A failed bake no longer ships a broken file.** `ensureDisplayableMaterial()` keeps the
  vertex colours but writes a matte, non-metallic material and smooth normals, so the
  browser preview is still correct in the worst case.
- **Baked files were 6x too big.** Baking needs one vertex per triangle corner, so a
  122k-triangle mesh turned a 2.4 MB GLB into 15 MB. `decimateMesh()` snaps vertices to a
  grid before baking (`GLB_TARGET_TRIANGLES`, default 30000), which keeps the shape and
  lands at 5-6 MB.

`modelRepair.service.js` fixes models that were already stored: on boot it finds products
whose GLB has no texture image, re-bakes it from the vertex colours it still carries, and
records `modelBakedAt` so it only ever does it once. No new Hugging Face quota is needed,
because the colours were in the stored file all along. `MODEL_REPAIR_ON_BOOT=false` skips
it, `MODEL_REPAIR_LIMIT` caps how many it handles per boot (default 10).

What no rendering fix can recover is the reconstruction itself: InstantMesh washes out
low-contrast subjects (a white desk on a pale background comes back pale and blobby) and
its per-vertex colours carry noise. Shooting products against a strongly contrasting
background and checking the GLB before the defense is the practical answer.

### Automatic generation (providers, detail, compression)

`generateModelFromImage()` in `server/src/services/modelGeneration.service.js` calls one
of two public Hugging Face Spaces, chosen with `MODEL_PROVIDER`:

- `instantmesh` (default) - `TencentARC/InstantMesh`. `/preprocess` cuts the object out of
  its background, `/generate_mvs` makes six sparse views, `/make3d` reconstructs the mesh.
  It exports vertex colours only, so the result is baked into a texture (below).
- `hunyuan3d` - `tencent/Hunyuan3D-2`. One call does background removal, shape and
  texture, and returns a textured GLB. It also accepts up to four views of the same object
  (front/back/left/right), which is the only way either provider can see around a shape
  that a single photo cannot describe.

`microsoft/TRELLIS.2` cannot be used on a free token: it reserves 240 s per task, which
becomes a 360 s GPU request and is refused for free accounts. Both providers above stay at
90 s per GPU call, which fits the free allowance.

After generation, every model goes through two steps in this order:

1. **Texture bake** (`glbTexture.service.js`) when the provider returned vertex colours
   only. Atlas defaults to 2048 px and no decimation (`GLB_TEXTURE_SIZE`,
   `GLB_TARGET_TRIANGLES=0` keeps the provider's own triangle count): the atlas cell is
   what carries drawer lines and panel edges, and decimating to 30k used to erase them.
2. **Draco compression** (`glbCompress.service.js`, `KHR_draco_mesh_compression`). Draco
   rather than meshopt because Android's Scene Viewer understands Draco and not meshopt,
   so the same file still opens in phone AR. Any failure falls back to the uncompressed
   buffer; `GLB_COMPRESSION=none` disables it.

Measured on a 115k-triangle mesh with vertex colours: 1024 atlas + 30k triangles = 5.8 MB
baked, 0.94 MB after Draco; 2048 atlas + the full 115k triangles = 13.9 MB baked, 2.4 MB
after Draco. The detailed model ends up smaller than the old one.

The boot repair (`modelRepair.service.js`) applies both steps to models stored before they
existed: it bakes any file without a texture and Draco-compresses any file that is not
compressed yet, without spending Hugging Face quota. `modelBakedAt` and
`modelCompressedAt` record what has been done.

The Space returns GLB only, which is all the viewer needs - iOS Quick Look converts it on
the fly.

The product page has **one** `<model-viewer>`:

```html
<model-viewer src={modelUrl} ar ar-modes="webxr scene-viewer quick-look" camera-controls>
```

Per the model-viewer docs (https://modelviewer.dev/docs/): "Including quick-look here
without an ios-src (our default) will generate a USDZ on the fly rather than downloading
a separate ios-src file." And on `ios-src`: "The presence of this attribute will
automatically enable the quick-look ar-mode, however it is no longer necessary. If
instead the quick-look ar-mode is specified and ios-src is not specified (the default),
then we will generate a USDZ on the fly when the AR button is pressed ... USDZ generation
is not perfect, for instance animations are not yet supported, so in some cases supplying
ios-src may give better results."

So a product with only a GLB opens AR on both iPhone and Android. `ios-src` stays as an
optional override (`modelUrlIos`) for models with animations or when the generated USDZ
looks wrong; nothing in the normal flow needs a USDZ file.
