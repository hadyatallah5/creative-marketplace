import 'dotenv/config';
import { createApp } from './app.js';
import { connectDb } from './config/db.js';
import { repairStoredModels } from './services/modelRepair.service.js';
import { startModelRecovery } from './services/modelRecovery.service.js';
import { startWaitingQueue } from './services/modelWaitingQueue.service.js';

const PORT = Number(process.env.PORT) || 5000;
const MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/marketplace';

if (!process.env.JWT_SECRET) {
  console.error('JWT_SECRET is not set. Copy .env.example to .env and fill it in.');
  process.exit(1);
}

async function start() {
  try {
    await connectDb(MONGO_URI);
    console.log('MongoDB connected');
  } catch (err) {
    console.error('MongoDB connection failed:', err.message);
    process.exit(1);
  }

  createApp().listen(PORT, () => {
    console.log(`API listening on http://localhost:${PORT}`);
    // Models stored before the texture bake worked are fixed in the background, after
    // the server is already serving, so a slow repair never delays startup.
    repairStoredModels().catch((err) => {
      console.error('[model-repair] skipped:', err.message);
    });
    // A generation job lives in this process's memory, so a product whose claim stopped
    // being refreshed belongs to an instance that is gone. Re-enqueue it from its stored
    // photo, at boot and then on a timer, so a restart costs the seller a wait rather
    // than a dead listing.
    startModelRecovery();
    // A product waiting on a congested free pool gets one attempt at a time, not a burst.
    startWaitingQueue();
  });
}

start();
