/**
 * One patient attempt at a time for products waiting on a congested free pool.
 *
 * The old shape was ten attempts inside twelve minutes. Against a pool that oscillates on
 * minutes that is the worst possible shape: on 25 Dec it spent ten of a fifty-a-day
 * allowance and got nothing, nine minutes after the same model had answered on its first
 * attempt. Retrying harder does not fix congestion; waiting does.
 *
 * So a build the pool refuses outright is parked as 'waiting' with modelNextAttemptAt set.
 * This queue wakes once a minute, and for every product whose turn has come it starts ONE
 * attempt - one request, not a burst - then parks it again for the next interval. After the
 * waiting window (two hours by default) the product is left for tomorrow with the "used up
 * for today" message instead of spending anything more.
 *
 * Nothing here bypasses the daily allowance: the quota guard in the vision step still
 * refuses to start a build it cannot afford.
 */
import Product from '../models/Product.js';
import { enqueueModelGeneration } from './modelGeneration.service.js';

const TICK_MS = Math.max(30000, Number(process.env.MODEL_WAITING_TICK_MS || 60 * 1000));
const BATCH = Math.max(1, Number(process.env.MODEL_WAITING_BATCH || 2));

/** Products whose next single attempt is due. Exported so the test can check the rule. */
export function dueQuery(now = new Date()) {
  return { modelStatus: 'waiting', modelNextAttemptAt: { $lte: now } };
}

/**
 * @param {{ ProductModel?: object, enqueue?: Function, log?: object, now?: Function }} [deps]
 * injected for the offline self-test.
 */
export async function runWaitingQueue({
  ProductModel = Product,
  enqueue = enqueueModelGeneration,
  log = console,
  now = () => new Date(),
} = {}) {
  const due = await ProductModel.find(dueQuery(now())).sort({ modelNextAttemptAt: 1 }).limit(BATCH);
  let started = 0;
  for (const product of due) {
    const result = await enqueue(product._id, { maxAttempts: 1 });
    if (result?.started === false) continue;
    started += 1;
    log.log(`[model-waiting] ${product.id} "${product.name}": one attempt, then it waits again if refused`);
  }
  return { due: due.length, started };
}

export function startWaitingQueue({ log = console, intervalMs = TICK_MS } = {}) {
  const tick = () =>
    runWaitingQueue({ log }).catch((err) => log.error('[model-waiting] sweep skipped:', err.message));
  const timer = setInterval(tick, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  // Nothing is due at boot in the normal case, but a restart should not delay a due attempt.
  tick();
  return timer;
}
