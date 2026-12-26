import express from 'express';
import cors from 'cors';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import authRoutes from './routes/auth.routes.js';
import productRoutes from './routes/product.routes.js';
import orderRoutes from './routes/order.routes.js';
import probeRoutes from './routes/probe.routes.js';
import { errorHandler, notFound } from './middleware/error.js';
import { findFileByName, openDownloadStreamByName } from './storage/gridfs.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(here, '../public');

export function createApp() {
  const app = express();

  app.use(cors());
  app.use(express.json());

  // Product images and 3D models live in MongoDB (GridFS), served under the same
  // /uploads/<filename> URLs the app has always used.
  app.get('/uploads/:filename', async (req, res, next) => {
    try {
      const file = await findFileByName(req.params.filename);
      if (!file) return res.status(404).json({ error: 'File not found' });

      const contentType = file.contentType || file.metadata?.contentType || 'application/octet-stream';
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Length', file.length);
      // Models are replaced in place under a stable filename (regenerate, repair), so
      // they must not be cached as immutable - a browser would keep showing the old
      // model for a year. Images get a timestamped filename and are never overwritten.
      const isModel = /\.(glb|gltf|usdz)$/i.test(req.params.filename);
      res.setHeader(
        'Cache-Control',
        isModel ? 'public, max-age=0, must-revalidate' : 'public, max-age=31536000, immutable'
      );

      const stream = openDownloadStreamByName(req.params.filename);
      stream.on('error', next);
      return stream.pipe(res);
    } catch (err) {
      return next(err);
    }
  });

  // Sample 3D assets + demo image shipped with the repo (served at /static).
  app.use('/static', express.static(publicDir));

  app.get('/api/health', (req, res) => res.json({ ok: true }));
  app.use('/api/auth', authRoutes);
  app.use('/api/products', productRoutes);
  app.use('/api/orders', orderRoutes);
  // Diagnostic only; the router answers 404 unless PROBE_SECRET is set.
  app.use('/api/probe', probeRoutes);

  app.use(notFound);
  app.use(errorHandler);

  return app;
}
