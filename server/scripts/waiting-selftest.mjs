/**
 * Offline self-test for the patient retry shape.
 *
 * Ten attempts inside twelve minutes against a pool that oscillates on minutes spent a
 * whole day's allowance and got nothing. The replacement: two attempts when the seller
 * asks, then one attempt every dozen minutes, then tomorrow. This checks the rules that
 * make that true - one attempt per turn of the queue, and a pool refusal recognised as
 * "wait" rather than "failed".
 *
 * It stubs fetch, so it spends no quota. Run: node scripts/waiting-selftest.mjs
 */
process.env.OPENROUTER_API_KEY = 'test-key';

const quiet = { log() {}, warn() {}, error() {} };
let failures = 0;
function check(label, ok, detail = '') {
  if (ok) console.log(`  ok   ${label}`);
  else {
    failures += 1;
    console.log(`  FAIL ${label}${detail ? ` - ${detail}` : ''}`);
  }
}

const { dueQuery, runWaitingQueue } = await import('../src/services/modelWaitingQueue.service.js');
const { describeProduct, PoolRefusedError } = await import('../src/services/visionParts.service.js');

// 1. The queue only picks products whose turn has come.
{
  const query = dueQuery(new Date('2026-12-25T19:50:00Z'));
  check('only waiting products are picked', query.modelStatus === 'waiting', JSON.stringify(query));
  check('only a due attempt is picked', JSON.stringify(query.modelNextAttemptAt).includes('$lte'), JSON.stringify(query));
}

// 2. Every turn of the queue asks for exactly one attempt.
{
  const asked = [];
  const model = {
    find: () => ({ sort: () => ({ limit: async () => [{ _id: 'p1', id: 'p1', name: 'chair' }] }) }),
  };
  const result = await runWaitingQueue({
    ProductModel: model,
    enqueue: async (id, opts) => {
      asked.push({ id: String(id), ...opts });
      return { started: true };
    },
    log: quiet,
  });
  check('one enqueue per due product', asked.length === 1, JSON.stringify(asked));
  check('that enqueue is a single attempt', asked[0]?.maxAttempts === 1, JSON.stringify(asked[0]));
  check('counted as started', result.started === 1, JSON.stringify(result));
}

// 3. A product a live job already owns is left alone.
{
  const model = {
    find: () => ({ sort: () => ({ limit: async () => [{ _id: 'p2', id: 'p2', name: 'desk' }] }) }),
  };
  const result = await runWaitingQueue({
    ProductModel: model,
    enqueue: async () => ({ started: false, reason: 'busy' }),
    log: quiet,
  });
  check('a busy product is skipped', result.started === 0, JSON.stringify(result));
}

const imagePath = new URL('../public/demo/astronaut-poster.png', import.meta.url).pathname;

// 4. A pool that refuses every call is a pool refusal, not a failed photo - and one
//    attempt budget means exactly one request.
{
  let calls = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/key')) {
      return new Response(JSON.stringify({ data: { free_model_daily_requests: { remaining: 30 } } }), { status: 200 });
    }
    calls += 1;
    return new Response(JSON.stringify({ error: { message: 'temporarily rate-limited upstream' } }), { status: 429 });
  };
  let error = null;
  try {
    await describeProduct({ imagePath, maxAttempts: 1 });
  } catch (err) {
    error = err;
  }
  check('a refused pool throws PoolRefusedError', error instanceof PoolRefusedError, String(error && error.name));
  check('one round fires every distinct model once', calls === 3, `calls=${calls}`);
}

// 5. A model that answers with something unusable is a real failure, not a wait.
{
  globalThis.fetch = async (url) => {
    if (String(url).includes('/key')) {
      return new Response(JSON.stringify({ data: { free_model_daily_requests: { remaining: 30 } } }), { status: 200 });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: 'I cannot see a chair.' } }] }), { status: 200 });
  };
  let error = null;
  try {
    await describeProduct({ imagePath, maxAttempts: 1 });
  } catch (err) {
    error = err;
  }
  check('an unusable answer is a plain failure', Boolean(error) && !(error instanceof PoolRefusedError), String(error && error.name));
}

console.log(failures === 0 ? 'waiting self-test: all checks passed' : `waiting self-test: ${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
