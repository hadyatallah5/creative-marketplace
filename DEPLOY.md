# Deploying Creative for free

Three free services, no credit card:

| Part | Service | Free tier |
| --- | --- | --- |
| Database | MongoDB Atlas **M0** | 512 MB storage, shared CPU |
| API | **Render** web service (free plan) | 512 MB RAM, sleeps after ~15 min idle |
| Frontend | **Vercel** Hobby | static build, generous bandwidth |

All the config is already in the repo: `render.yaml`, `client/vercel.json`. What is left
is creating the accounts and pasting two URLs. Check the providers' current pricing pages
before you rely on the numbers below - free tiers change.

---

## 1. Database: MongoDB Atlas M0

1. Create an account at https://www.mongodb.com/cloud/atlas/register and build a
   **free M0** cluster (any region close to you, e.g. Frankfurt or Ireland).
2. **Database Access** > Add New Database User: username + password (this is not your
   Atlas login). Note them.
3. **Network Access** > Add IP Address > **Allow access from anywhere** (`0.0.0.0/0`).
   Render's free service has no fixed outbound IP, so a narrow allowlist will not work.
4. **Clusters** > Connect > Drivers: copy the connection string, it looks like
   `mongodb+srv://<user>:<password>@cluster0.xxxxx.mongodb.net/?retryWrites=true&w=majority`.
   Add the database name: `...mongodb.net/creative?retryWrites=true&w=majority`.

That string is `MONGO_URI`.

**512 MB is the whole database**, not just your files: product images and generated GLBs
are stored in MongoDB (GridFS), so a 2 MB photo plus a 10 MB model is ~12 MB per product.
Expect roughly **20-40 products** before M0 is full. If you need more, delete products'
old models or upgrade to a paid tier.

## 2. API: Render

1. Push this project to a GitHub repo.
2. Render dashboard > **New** > **Blueprint** > pick the repo. Render reads `render.yaml`
   and creates the `creative-api` web service (`rootDir: server`).
3. On the service's **Environment** tab, set:
   - `MONGO_URI` = the Atlas string from step 1
   - `HF_TOKEN` = your free Hugging Face token (optional; without it products end up
     `failed` and you upload a `.glb` by hand)
   - `JWT_SECRET` is generated automatically by the blueprint
4. Deploy. The health check is `GET /api/health`, which should return `{"ok":true}`.
5. Copy the service URL, e.g. `https://creative-api.onrender.com`.

**Free tier behaviour**

- The service **sleeps after ~15 minutes without traffic**. The next request takes
  ~30-60 s (cold start); after that it is fast. Open the site once before the demo.
- 750 instance hours/month, 512 MB RAM, shared CPU. Fine for a demo, not for traffic.
- The filesystem is **ephemeral**: anything written to disk is lost on redeploy or
  restart. That is exactly why images and models live in MongoDB instead.
- A model generation job runs inside the web process. If the service sleeps or restarts
  mid-generation, the product stays `processing`/`failed` - press **Retry** on the
  dashboard, or attach a `.glb` by hand.

## 3. Frontend: Vercel

1. Vercel > **Add New** > **Project** > import the same repo.
2. Set **Root Directory** to `client`. Vercel picks up `client/vercel.json`
   (framework Vite, build `npm run build`, output `dist`).
3. Add an Environment Variable:
   - `VITE_API_BASE_URL` = `https://creative-api.onrender.com` (the Render URL, no trailing slash)
4. Deploy. You get a URL like `https://creative-xxxx.vercel.app`.

`client/vercel.json` also rewrites every path to `index.html`, so React Router routes
like `/products/<id>` work when opened directly.

The frontend reads the API base at build time, so **redeploy the frontend after changing
`VITE_API_BASE_URL`**.

## 4. Check it

1. Open the Vercel URL. The product grid should load (empty until you add something).
2. Register a seller, publish a product with an image. If `HF_TOKEN` is set, wait a minute
   or two and the AR button turns on by itself; otherwise attach a `.glb` on the dashboard.
3. Register a buyer and open the product: image, price, "Payment on delivery", AR button.

## How storage works now

- Uploads are written to **GridFS** in the same MongoDB (`uploads` bucket) and served by
  the API at `/uploads/<filename>` - the same URLs the frontend already used.
- Product fields still hold root-relative paths (`/uploads/1729-123.png`), so nothing else
  changed.
- The bundled sample models in `server/public/` are served at `/static/...` and ship with
  the code, so they deploy with the API.

## Costs and gotchas on a free stack

- **Atlas M0 512 MB** fills up; check **Database > Storage** occasionally.
- **Render sleeps**: first request after idle is slow, and it also means the first
  product publish after a sleep can feel broken for a minute.
- **Render free has no custom domain**, so the API URL is `*.onrender.com`. CORS is open
  in the API, so any frontend origin works.
- **Hugging Face ZeroGPU**: a free token gets 5 minutes of GPU per day (unauthenticated
  2 minutes) - about one or two models a day. The limit resets 24 h after first use.
- **iPhone AR over HTTPS works better than LAN http**: the Vercel URL is HTTPS, so Quick
  Look is happy there.
- Atlas free clusters are not backed up. Keep a local dump if the data matters:
  `mongodump --uri "<MONGO_URI>"`.
