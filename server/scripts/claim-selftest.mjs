/**
 * Offline self-test for the one-product-one-job rule (modelGeneration.service.js).
 *
 * On 25 Dec 2026 one upload ran two full retry loops at once, about eighteen vision calls
 * against a fifty-a-day account. The fix is an atomic claim: a job may only start if the
 * product is not already owned by a live job. This exercises the claim against a stub
 * product store, so it needs no database and spends no quota.
 *
 * Run: node scripts/claim-selftest.mjs
 */
process.env.OPENROUTER_API_KEY = 'test-key';

const { enqueueModelGeneration } = await import('../src/services/modelGeneration.service.js');

let failures = 0;
function check(label, ok, detail = '') {
  if (ok) console.log(`  ok   ${label}`);
  else {
    failures += 1;
    console.log(`  FAIL ${label}${detail ? ` - ${detail}` : ''}`);
  }
}

/** Just enough of MongoDB's filter language to run the claim filter honestly. */
function matches(doc, filter) {
  return Object.entries(filter).every(([key, cond]) => {
    if (key === '$or') return cond.some((c) => matches(doc, c));
    if (key === '_id') return String(doc._id) === String(cond);
    const value = doc[key];
    if (cond && typeof cond === 'object' && !Array.isArray(cond)) {
      if ('$in' in cond) return cond.$in.includes(value);
      if ('$lt' in cond) return value != null && new Date(value) < new Date(cond.$lt);
      if ('$ne' in cond) return value !== cond.$ne;
    }
    return value === cond;
  });
}

function fakeProducts(docs) {
  return {
    docs,
    async findOneAndUpdate(filter, update) {
      const doc = docs.find((d) => matches(d, filter));
      if (!doc) return null;
      if (update.$set) Object.assign(doc, update.$set);
      if (update.$inc) for (const [k, v] of Object.entries(update.$inc)) doc[k] = (doc[k] || 0) + v;
      return { ...doc };
    },
  };
}

const runs = [];
const run = (id) => {
  runs.push(String(id));
  return Promise.resolve();
};

// 1. Two attempts on the same pending product: exactly one job.
{
  const store = fakeProducts([{ _id: 'p1', modelStatus: 'pending', modelClaimAt: null, modelAttempts: 0 }]);
  const first = await enqueueModelGeneration('p1', { ProductModel: store, run });
  const second = await enqueueModelGeneration('p1', { ProductModel: store, run });
  check('first claim starts a job', first.started === true, JSON.stringify(first));
  check('second claim is refused as busy', second.started === false && second.reason === 'busy', JSON.stringify(second));
  // The job is started with setImmediate, so let the event loop turn before counting.
  await new Promise((resolve) => setImmediate(resolve));
  check('exactly one job started', runs.length === 1, JSON.stringify(runs));
  check('the product is marked processing and counted once', store.docs[0].modelStatus === 'processing' && store.docs[0].modelAttempts === 1);
}

// 2. A job that is alive (fresh heartbeat) keeps its product even at a retry.
{
  const store = fakeProducts([
    { _id: 'p2', modelStatus: 'processing', modelClaimAt: new Date(Date.now() - 10 * 1000), modelAttempts: 1 },
  ]);
  const attempt = await enqueueModelGeneration('p2', { ProductModel: store, run, allowReady: true });
  check('a fresh claim is never stolen', attempt.started === false, JSON.stringify(attempt));
}

// 3. A claim nobody refreshed is taken over - this is what a restart leaves behind.
{
  const store = fakeProducts([
    { _id: 'p3', modelStatus: 'processing', modelClaimAt: new Date(Date.now() - 5 * 60 * 1000), modelAttempts: 1 },
  ]);
  const attempt = await enqueueModelGeneration('p3', { ProductModel: store, run });
  check('a stale claim is taken over', attempt.started === true, JSON.stringify(attempt));
}

// 4. A processing product from the old build has no claim at all: recoverable.
{
  const store = fakeProducts([{ _id: 'p4', modelStatus: 'processing', modelClaimAt: null, modelAttempts: 0 }]);
  const attempt = await enqueueModelGeneration('p4', { ProductModel: store, run });
  check('an unclaimed processing product is taken over', attempt.started === true, JSON.stringify(attempt));
}

// 5. A ready model is only rebuilt when the seller asks for it.
{
  const store = fakeProducts([{ _id: 'p5', modelStatus: 'ready', modelClaimAt: null, modelAttempts: 1 }]);
  const quiet = await enqueueModelGeneration('p5', { ProductModel: store, run });
  const asked = await enqueueModelGeneration('p5', { ProductModel: store, run, allowReady: true });
  check('a ready model is not rebuilt by a stray enqueue', quiet.started === false, JSON.stringify(quiet));
  check('Regenerate 3D can rebuild a ready model', asked.started === true, JSON.stringify(asked));
}

// 6. A product with no model at all can be built by Retry.
//    The sixteen listings were created with generate=false, which stores 'no_model'.
//    Before this, Retry answered "A model is already being built for this product" for
//    every one of them, because 'no_model' was not a claimable status.
{
  const store = fakeProducts([{ _id: 'p6', modelStatus: 'no_model', modelClaimAt: null, modelAttempts: 0 }]);
  const asked = await enqueueModelGeneration('p6', { ProductModel: store, run, allowReady: true });
  check('Retry can build a product that has no model', asked.started === true, JSON.stringify(asked));
  check('and it is claimed for the job', store.docs[0].modelStatus === 'processing', JSON.stringify(store.docs[0]));
}

console.log(failures === 0 ? 'claim self-test: all checks passed' : `claim self-test: ${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
