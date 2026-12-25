/**
 * Recover model generations that a restart interrupted.
 *
 * A generation job lives only in the instance's memory. A deploy, a manual restart, a
 * crash or Render replacing the instance kills the job with the process, and the product
 * stays "processing" for ever: nothing else can move it, because a second job is refused
 * while the product is claimed, and the seller has no way out except deleting the listing
 * and uploading the photo again.
 *
 * A live job refreshes modelClaimAt every 30s (see modelGeneration.service.js). So a
 * product that is pending, or processing with a claim nobody has refreshed, belongs to a
 * process that is gone. That is the test, and it is deliberately a heartbeat rather than
 * "anything processing at boot": during a deploy the old instance is still working while
 * the new one starts, and re-enqueuing on sight would give one upload two jobs - the bug
 * this is meant to prevent.
 *
 * The sweep runs at boot and then every couple of minutes, so a job lost mid-life is
 * picked up too, not only one lost during a restart.
 *
 * Bounded: every claim increments modelAttempts, and a product already restarted
 * MODEL_RECOVERY_MAX_ATTEMPTS times (default 3) is marked failed with a message pointing
 * at Retry instead of being claimed again, so a product that cannot be built stops
 * spending the daily allowance on every deploy.
 *
 * Set MODEL_RECOVERY_ON_BOOT=false to turn it off.
 */
import Product from '../models/Product.js';
import { enqueueModelGeneration } from './modelGeneration.service.js';

const MAX_ATTEMPTS = Math.max(1, Number(process.env.MODEL_RECOVERY_MAX_ATTEMPTS || 3));
const LIMIT = Math.max(1, Number(process.env.MODEL_RECOVERY_LIMIT || 10));
const STALE_MS = Number(process.env.MODEL_CLAIM_STALE_MS || 90 * 1000);
const INTERVAL_MS = Math.max(30000, Number(process.env.MODEL_RECOVERY_INTERVAL_MS || 120 * 1000));

export const INTERRUPTED_MESSAGE =
  'The server restarted while this model was being built. Press Retry to build it again.';

/** The query for "nobody is working on this any more". Exported so the test can check it. */
export function orphanedQuery(now = new Date()) {
  const staleBefore = new Date(now.getTime() - STALE_MS);
  return {
    $or: [
      { modelStatus: 'pending', modelClaimAt: null },
      { modelStatus: 'processing', modelClaimAt: null },
      { modelStatus: 'processing', modelClaimAt: { $lt: staleBefore } },
    ],
  };
}

/**
 * @param {{ ProductModel?: object, enqueue?: Function, log?: object }} [deps] injected for
 * the offline self-test, so the recovery rules can be checked without a database.
 * @returns {Promise<{checked:number, recovered:number, skipped:number, failed:number, skippedAll?:string}>}
 */
export async function recoverInterruptedGenerations({
  ProductModel = Product,
  enqueue = enqueueModelGeneration,
  log = console,
} = {}) {
  if (process.env.MODEL_RECOVERY_ON_BOOT === 'false') {
    return { checked: 0, recovered: 0, skipped: 0, failed: 0, skippedAll: 'disabled' };
  }

  const orphans = await ProductModel.find(orphanedQuery()).sort({ createdAt: 1 }).limit(LIMIT);
  if (orphans.length === 0) return { checked: 0, recovered: 0, skipped: 0, failed: 0 };

  log.log(`[model-recovery] ${orphans.length} abandoned generation(s) found`);
  let recovered = 0;
  let skipped = 0;
  let failed = 0;

  for (const product of orphans) {
    const attempts = Number(product.modelAttempts || 0);
    if (attempts >= MAX_ATTEMPTS) {
      await ProductModel.findByIdAndUpdate(product._id, {
        modelStatus: 'failed',
        modelError: INTERRUPTED_MESSAGE.slice(0, 300),
        modelClaimId: null,
        modelClaimAt: null,
      });
      failed += 1;
      log.warn(
        `[model-recovery] ${product.id} "${product.name}" gave up: interrupted ${attempts} time(s), limit ${MAX_ATTEMPTS}`
      );
      continue;
    }

    const started = await enqueue(product._id);
    if (started?.started === false) {
      // A live job claimed it in the meantime. Leave it alone.
      skipped += 1;
      log.log(`[model-recovery] ${product.id} "${product.name}": claimed by a live job meanwhile, leaving it`);
      continue;
    }

    recovered += 1;
    log.log(
      `[model-recovery] ${product.id} "${product.name}": re-enqueued from its stored photo (attempt ${attempts + 1}/${MAX_ATTEMPTS})`
    );
  }

  log.log(`[model-recovery] done: ${recovered} re-enqueued, ${skipped} skipped, ${failed} given up`);
  return { checked: orphans.length, recovered, skipped, failed };
}

/**
 * Run the sweep at boot and then on a timer. Returns the timer so a caller can stop it.
 */
export function startModelRecovery({ log = console, intervalMs = INTERVAL_MS } = {}) {
  const sweep = (why) =>
    recoverInterruptedGenerations({ log }).catch((err) => {
      log.error(`[model-recovery] ${why} sweep skipped:`, err.message);
    });

  sweep('boot');
  const timer = setInterval(() => sweep('periodic'), intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
}
