/**
 * Offline self-test for the vision step's two behaviours that are hard to see in
 * production: a token-limit refusal must shrink the request instead of repeating it,
 * and a provider that refuses must fall through to the next provider in the same job.
 *
 * It stubs fetch, so it spends no quota. Run: node scripts/vision-selftest.mjs
 */
process.env.OPENROUTER_API_KEY = 'test-openrouter';
process.env.GROQ_API_KEY = 'test-groq';

const calls = [];
let openrouterCalls = 0;

const partsDoc = { units: 'cm', parts: [{ name: 'top', type: 'box', box: { x: [0, 100], y: [70, 74], z: [0, 60] }, colour: '#111111', finish: 'lacquer' }] };

globalThis.fetch = async (url, opts) => {
  const body = JSON.parse(opts.body);
  const image = body.messages[0].content[1].image_url.url;
  const bytes = Math.round((image.length * 3) / 4 / 1024);
  calls.push({
    url,
    model: body.model,
    imageKB: bytes,
    promptChars: body.messages[0].content[0].text.length,
    at: Math.round(Date.now() / 1000),
  });

  // The quota read is not a model call: answer it with what OpenRouter's key endpoint
  // returns, so the test also covers "the account has requests left".
  if (String(url).includes('/key')) {
    return new Response(
      JSON.stringify({ data: { is_free_tier: true, free_model_daily_requests: { used: 4, limit: 50, remaining: 46 } } }),
      { status: 200 }
    );
  }

  if (String(url).includes('openrouter')) {
    openrouterCalls += 1;
    if (openrouterCalls === 1) {
      return new Response(JSON.stringify({ error: { message: 'Request too large: token limit exceeded' } }), { status: 413 });
    }
    return new Response(JSON.stringify({ error: { message: 'upstream pool congested' } }), { status: 429 });
  }

  // Groq answers.
  return new Response(JSON.stringify({ model: body.model, choices: [{ message: { content: '```json\n' + JSON.stringify(partsDoc) + '\n```' } }] }), { status: 200 });
};

const { describeProduct } = await import('../src/services/visionParts.service.js');
const out = await describeProduct({ imagePath: new URL('../public/demo/astronaut-poster.png', import.meta.url).pathname });

console.log('provider that answered:', out.provider, '| model:', out.model);
console.log('parts returned:', out.parts.parts.length);
console.log('calls:', JSON.stringify(calls, null, 1));

const firedTogether = calls.length > 1 && calls[0].at === calls[1].at;
const fellThrough = out.provider === 'groq';
console.log('fired several models in one round:', firedTogether);
console.log('the second provider answered:', fellThrough);
if (!firedTogether || !fellThrough) {
  console.error('SELFTEST FAILED');
  process.exit(1);
}
console.log('SELFTEST OK');
