/**
 * Offline self-test for the recovery rules (modelRecovery.service.js).
 *
 * A generation job lives in the server's memory, so a restart orphans it. The recovery
 * must re-enqueue an interrupted product, must leave alone one whose job is still alive,
 * must give up on one that has already been interrupted too many times, and must do
 * nothing when it is switched off. All of that is checked here against a stubbed product
 * store, so it needs no database and spends no quota.
 *
 * Run: node scripts/recovery-selftest.mjs
 */
process.env.MODEL_RECOVERY_ON_BOOT = 'true';

const { recoverInterruptedGenerations, orphanedQuery, INTERRUPTED_MESSAGE } = await import(
  '../src/services/modelRecovery.service.js'
);

const quiet = { log() {}, warn() {}, error() {} };

let failures = 0;
function check(label, ok, detail = '') {
  if (ok) console.log(`  ok   ${label}`);
  else {
    failures += 1;
    console.log(`  FAIL ${label}${detail ? ` - ${detail}` : ''}`);
  }
}

function fakeModel(rows) {
  const updates = [];
  return {
    updates,
    find(query) {
      this.query = query;
      return { sort: () => ({ limit: async () => rows }) };
    },
    async findByIdAndUpdate(id, update) {
      updates.push({ id, update });
      return { id, ...update };
    },
  };
}

// 1. The query only picks up work nobody is doing: pending, or processing with a dead claim.
{
  const query = orphanedQuery(new Date('2026-12-25T19:00:00Z'));
  const branches = JSON.stringify(query);
  check('selects a pending product with no claim', branches.includes('"modelStatus":"pending"'));
  check('selects a processing product with no claim', branches.includes('"modelClaimAt":null'));
  check('selects a processing product with a stale claim', branches.includes('$lt'));
  check('never selects a ready or failed product', !branches.includes('"ready"') && !branches.includes('"failed"'));
}

// 2. Interrupted products are re-enqueued from their stored photo.
{
  const model = fakeModel([
    { _id: 'p1', id: 'p1', name: 'chair', modelStatus: 'processing', modelAttempts: 0 },
    { _id: 'p2', id: 'p2', name: 'desk', modelStatus: 'pending', modelAttempts: 2 },
  ]);
  const enqueued = [];
  const result = await recoverInterruptedGenerations({
    ProductModel: model,
    enqueue: async (id) => {
      enqueued.push(String(id));
      return { started: true };
    },
    log: quiet,
  });
  check('re-enqueues both abandoned products', enqueued.length === 2, JSON.stringify(enqueued));
  check('reports them as recovered', result.recovered === 2 && result.failed === 0, JSON.stringify(result));
}

// 3. If a live job claims the product first, the sweep backs off instead of racing it.
{
  const model = fakeModel([{ _id: 'p3', id: 'p3', name: 'lamp', modelStatus: 'processing', modelAttempts: 1 }]);
  const result = await recoverInterruptedGenerations({
    ProductModel: model,
    enqueue: async () => ({ started: false, reason: 'busy' }),
    log: quiet,
  });
  check('leaves a product that a live job claimed', result.skipped === 1 && result.recovered === 0, JSON.stringify(result));
}

// 4. A product interrupted up to the limit is failed, not retried again.
{
  const model = fakeModel([{ _id: 'p4', id: 'p4', name: 'shelf', modelStatus: 'processing', modelAttempts: 3 }]);
  const enqueued = [];
  const result = await recoverInterruptedGenerations({
    ProductModel: model,
    enqueue: async (id) => {
      enqueued.push(String(id));
      return { started: true };
    },
    log: quiet,
  });
  check('does not enqueue past the attempt limit', enqueued.length === 0, JSON.stringify(enqueued));
  check('marks it failed', result.failed === 1 && result.recovered === 0, JSON.stringify(result));
  check(
    'failure says the restart interrupted it and points at Retry',
    model.updates[0]?.update.modelStatus === 'failed' &&
      model.updates[0]?.update.modelError === INTERRUPTED_MESSAGE.slice(0, 300),
    JSON.stringify(model.updates[0])
  );
}

// 5. Switched off means switched off.
{
  process.env.MODEL_RECOVERY_ON_BOOT = 'false';
  const model = fakeModel([{ _id: 'p5', id: 'p5', name: 'bed', modelStatus: 'processing', modelAttempts: 0 }]);
  const enqueued = [];
  const result = await recoverInterruptedGenerations({
    ProductModel: model,
    enqueue: async (id) => {
      enqueued.push(String(id));
      return { started: true };
    },
    log: quiet,
  });
  check('MODEL_RECOVERY_ON_BOOT=false does nothing', enqueued.length === 0 && result.skippedAll === 'disabled', JSON.stringify(result));
  process.env.MODEL_RECOVERY_ON_BOOT = 'true';
}

// 6. A clean sweep with nothing abandoned touches nothing.
{
  const model = fakeModel([]);
  const enqueued = [];
  const result = await recoverInterruptedGenerations({
    ProductModel: model,
    enqueue: async (id) => {
      enqueued.push(String(id));
      return { started: true };
    },
    log: quiet,
  });
  check('nothing abandoned is a no-op', enqueued.length === 0 && result.checked === 0, JSON.stringify(result));
}

console.log(failures === 0 ? 'recovery self-test: all checks passed' : `recovery self-test: ${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
