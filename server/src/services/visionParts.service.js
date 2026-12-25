/**
 * Photo -> placed parts list, through a vision model.
 *
 * Two providers sit behind one interface, and a job falls through from one to the
 * other inside the same attempt loop, so a congested OpenRouter free pool and a Groq
 * token minute are both survivable without the seller seeing a failure:
 *
 *  - openrouter (first): free models on the shared pool. Congested in bursts.
 *  - groq (second, only when GROQ_API_KEY is set): OpenAI-compatible endpoint with a
 *    much higher daily request ceiling, but it meters tokens per minute and per day,
 *    so a token-limit refusal is treated as a signal to send less rather than to send
 *    the same payload again.
 *
 * Every reply is checked: it must parse as JSON and contain parts, otherwise it is a
 * failed attempt. The job keeps retrying inside a time budget with a growing pause.
 */
import fs from 'node:fs/promises';
import sharp from 'sharp';

const OPENROUTER_MODELS = (
  process.env.VISION_MODELS || 'google/gemma-4-26b-a4b-it:free,particle-ai/particle-1:free,nvidia/nemotron-3.5-super-vl:free'
)
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const GROQ_MODELS = (
  process.env.GROQ_VISION_MODELS || 'meta-llama/llama-4-scout-17b-16e-instruct'
)
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const BUDGET_MS = Number(process.env.VISION_BUDGET_MS || 12 * 60 * 1000);
const MAX_ATTEMPTS = Math.max(1, Number(process.env.VISION_ATTEMPTS || 10));
const CALL_TIMEOUT_MS = Number(process.env.VISION_TIMEOUT_MS || 60000);
// A build that cannot afford its retries is not worth starting: the free pool refuses in
// bursts, so the first call often fails and the value is in the retries behind it.
const MIN_REMAINING = Math.max(0, Number(process.env.VISION_MIN_REMAINING || 3));
// How many models one round fires at, at the same moment. One answer wins and the rest are
// cancelled, so a seller waits one call rather than five.
const FANOUT = Math.max(1, Number(process.env.VISION_FANOUT || 6));
const QUOTA_URL = 'https://openrouter.ai/api/v1/key';

/**
 * Out of free requests for today. This is our problem, not the photo's: the product is
 * parked rather than failed, and the seller is told to come back tomorrow.
 */
export class QuotaExhaustedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'QuotaExhaustedError';
  }
}

/**
 * The pool refused every attempt without a single model answering. That is not the
 * photo's fault and not a reason to give up: it is a reason to come back in a few
 * minutes, which is what the waiting queue does.
 */
export class PoolRefusedError extends Error {
  constructor(message, attempts) {
    super(message);
    this.name = 'PoolRefusedError';
    this.attempts = attempts;
  }
}

/**
 * True when a failed attempt came from a model that answered and could not describe the
 * photo (bad JSON), rather than from the pool refusing to run it at all. One such answer
 * means the photo is the problem, so parking it to retry later is pointless.
 */
function answeredButUnusable(error) {
  const text = String(error || '').toLowerCase();
  return text.includes('no usable parts json');
}

/**
 * Free model requests left today, read from OpenRouter's own key endpoint, or null when
 * it cannot be read (no key, network trouble) - in which case the build just goes ahead.
 * The endpoint answers, for this account:
 * {"is_free_tier":true,"free_model_daily_requests":{"used":8,"limit":50,"remaining":42}}
 */
export async function freeQuotaRemaining(provider) {
  if (!provider?.apiKey || provider.name !== 'openrouter') return null;
  try {
    const res = await fetch(QUOTA_URL, {
      headers: { Authorization: `Bearer ${provider.apiKey}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const body = await res.json();
    const data = body?.data ?? body;
    const remaining = data?.free_model_daily_requests?.remaining;
    return typeof remaining === 'number' ? remaining : null;
  } catch {
    return null;
  }
}

export const PARTS_PROMPT = `You are looking at a photo of one piece of furniture. Describe it as a placed-parts list so a program can build a 3D model from your description alone.

Coordinate frame: origin at the floor under the FRONT-LEFT corner of the product; X to the right, Y up, Z into the scene (0 at the front-most face, positive towards the back). All sizes in centimetres, every range written as [min, max].

Rules:
- Sizes are real-world centimetres for furniture of this type. The object's widest point sets the X range, its height sets Y, its depth sets Z.
- Solid bodies only: a carcass, a side panel or a pedestal body spans the depth it really spans. A door, a drawer front or a back panel is a THIN slab: 2 to 3 cm thick in Z, sitting at the front face (z from 0 to about 3) or at the back face.
- Parts must not overlap more than a couple of millimetres. A body stops where the front panel that covers it begins.
- If a part is a pedestal (a block that carries the top and stands on the floor, with a drawer stack or a door in it), add "pedestal": "left" or "pedestal": "right" so the plinth under it can be derived. Do not model the plinth itself.
- finish must be exactly one of: gloss lacquer, high gloss lacquer, matte lacquer, satin lacquer, lacquer, veneer, wood, chrome, brushed metal, metal, steel, fabric, velvet, leather, stone.
- type must be exactly one of: box (a solid rectangular part), drawer (a stack of identical drawer fronts, thin in Z; add count and gap in cm), pull (a handle bar).

Return ONLY this JSON, no prose and no code fences:
{"units":"cm","frame":"origin at the floor under the front-left corner; X right, Y up, Z into the scene (0 at the front-most face)","parts":[{"name":"","type":"box","box":{"x":[0,0],"y":[0,0],"z":[0,0]},"colour":"#rrggbb","finish":""}]}`;

/**
 * The short version, for a provider that meters tokens. Same frame and same schema,
 * fewer words, so the instruction itself is not what spends the budget.
 */
export const PARTS_PROMPT_SHORT = `Describe this furniture photo as placed boxes for a 3D rebuild.
Frame: origin at floor under the front-left corner, X right, Y up, Z into the scene, centimetres, ranges [min,max].
Cover the whole object; one entry per visible part; real-world sizes; front panels thin in Z.
finish: gloss lacquer|high gloss lacquer|matte lacquer|satin lacquer|lacquer|veneer|wood|chrome|brushed metal|metal|steel|fabric|velvet|leather|stone.
type: box|drawer|pull (drawer adds count and gap).
Return ONLY JSON: {"units":"cm","frame":"origin at the floor under the front-left corner; X right, Y up, Z into the scene","parts":[{"name":"","type":"box","box":{"x":[0,0],"y":[0,0],"z":[0,0]},"colour":"#rrggbb","finish":""}]}`;

/** Providers in fall-through order. Groq joins only when its key exists. */
function activeProviders() {
  const list = [
    {
      name: 'openrouter',
      url: 'https://openrouter.ai/api/v1/chat/completions',
      apiKey: process.env.OPENROUTER_API_KEY,
      models: OPENROUTER_MODELS,
    },
  ];
  const hfModels = (process.env.HF_VISION_MODELS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  // Hugging Face's router answers 402 for an account with no card: its Inference
  // Providers need credits. So it is only asked when a model is named explicitly, which
  // is also how it can be switched off without touching the token.
  if (process.env.HF_TOKEN && hfModels.length > 0 && process.env.HF_VISION_MODELS !== 'off') {
    // Hugging Face is a third, independent pool. The token is already in this service's
    // environment from the Space work, so this needs no new account, no card and no
    // signup; it simply joins the same round as everyone else and is cancelled the moment
    // someone else answers first.
    list.push({
      name: 'huggingface',
      url: process.env.HF_VISION_URL || 'https://router.huggingface.co/v1/chat/completions',
      apiKey: process.env.HF_TOKEN,
      models: hfModels,
    });
  }

  if (process.env.GROQ_API_KEY) {
    list.push({
      name: 'groq',
      url: 'https://api.groq.com/openai/v1/chat/completions',
      apiKey: process.env.GROQ_API_KEY,
      models: GROQ_MODELS,
    });
  }
  return list.filter((p) => Boolean(p.apiKey));
}

/** Pull the first JSON object out of a reply that may be fenced or padded with prose. */
export function extractJson(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
}

function usable(doc) {
  return Boolean(
    doc && Array.isArray(doc.parts) && doc.parts.length > 0 && doc.parts.every((p) => p && typeof p === 'object')
  );
}

/** A refusal that means "send less", not "wait and send the same thing". */
function isTokenLimit(status, detail) {
  const d = String(detail || '').toLowerCase();
  return (
    status === 413 ||
    d.includes('too large') ||
    d.includes('request too large') ||
    d.includes('token') && (d.includes('limit') || d.includes('exceed')) ||
    d.includes('tpm') ||
    d.includes('tpd')
  );
}

/**
 * Image payload at one of three sizes. Each step down is a smaller image and the short
 * prompt, which is what a token-metered provider needs.
 */
async function buildPayload(imagePath, level) {
  const spec = [
    { max: 1024, quality: 82, prompt: PARTS_PROMPT },
    { max: 768, quality: 74, prompt: PARTS_PROMPT_SHORT },
    { max: 512, quality: 66, prompt: PARTS_PROMPT_SHORT },
  ][Math.min(level, 2)];

  const resized = await sharp(imagePath)
    .rotate()
    .resize({ width: spec.max, height: spec.max, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: spec.quality })
    .toBuffer();

  return { dataUrl: `data:image/jpeg;base64,${resized.toString('base64')}`, prompt: spec.prompt, bytes: resized.length };
}

async function callProvider({ provider, model, dataUrl, prompt, signal }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CALL_TIMEOUT_MS);
  // The caller can cancel this call when another model has already answered.
  const combined = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
  try {
    const res = await fetch(provider.url, {
      method: 'POST',
      signal: combined,
      headers: {
        Authorization: `Bearer ${provider.apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        model,
        stream: false,
        temperature: 0.1,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: prompt },
              { type: 'image_url', image_url: { url: dataUrl } },
            ],
          },
        ],
      }),
    });
    const text = await res.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      // A 200 with a whitespace-only body is a known free-pool failure; treat it as one.
    }
    if (!res.ok) {
      const detail = body?.error?.metadata?.raw || body?.error?.message || text.slice(0, 160);
      return { ok: false, status: res.status, error: `HTTP ${res.status}: ${String(detail).slice(0, 220)}` };
    }
    const content = body?.choices?.[0]?.message?.content;
    const doc = extractJson(content);
    if (!usable(doc)) {
      return { ok: false, status: res.status, error: `no usable parts JSON (content length ${String(content || '').length})` };
    }
    return { ok: true, doc, model: body?.model || model, provider: provider.name };
  } catch (err) {
    return { ok: false, status: 0, error: String(err.message || err).slice(0, 200) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fire the same request at several free models at once and take the first reply that
 * parses as a usable parts list, cancelling the rest.
 *
 * Sequentially, four refusals cost four round trips and four chances in a row, and the
 * wall clock is the sum of them. In parallel the wall clock is one call, and the chance
 * that every model refuses at the same moment is the product of their refusal rates.
 */
async function raceModels({ candidates, dataUrl, prompt }) {
  const controller = new AbortController();
  const failures = [];
  let settled = false;

  return new Promise((resolve) => {
    let pending = candidates.length;
    for (const candidate of candidates) {
      callProvider({ ...candidate, dataUrl, prompt, signal: controller.signal })
        .then((out) => {
          if (settled) return;
          if (out.ok) {
            settled = true;
            controller.abort();
            resolve({ ok: true, ...out, failures });
            return;
          }
          failures.push({ provider: candidate.provider.name, model: candidate.model, error: out.error, status: out.status });
          pending -= 1;
          if (pending === 0) {
            settled = true;
            resolve({ ok: false, failures });
          }
        })
        .catch((err) => {
          if (settled) return;
          failures.push({ provider: candidate.provider.name, model: candidate.model, error: String(err.message || err) });
          pending -= 1;
          if (pending === 0) {
            settled = true;
            resolve({ ok: false, failures });
          }
        });
    }
  });
}

/** The models one round fires at: one per provider per slot, up to VISION_FANOUT. */
function fanOutCandidates(providers, from, count) {
  // Every distinct model across every provider, interleaved by model index, so a provider
  // with five models is not starved by one that has a single model.
  const all = [];
  const maxModels = Math.max(...providers.map((p) => p.models.length));
  for (let i = 0; i < maxModels; i += 1) {
    for (const provider of providers) {
      if (provider.models[i]) all.push({ provider, model: provider.models[i] });
    }
  }
  if (all.length === 0) return [];

  // Rotate by the round's offset so a second round starts somewhere else, then take up to
  // count, never firing the same model twice in a round: a second call to a model that just
  // refused is a wasted request, not a second chance.
  const seen = new Set();
  const picked = [];
  for (let i = 0; i < all.length && picked.length < count; i += 1) {
    const candidate = all[(from + i) % all.length];
    const key = `${candidate.provider.name}/${candidate.model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    picked.push(candidate);
  }
  return picked;
}

/**
 * Describe the product photo as a placed-parts list.
 *
 * @returns {Promise<{parts: object, model: string, provider: string, attempts: Array<{provider: string, model: string, error: string}>}>}
 */
export async function describeProduct({ imagePath, maxAttempts = MAX_ATTEMPTS }) {
  const providers = activeProviders();
  if (!providers.length) {
    throw new Error('No vision provider is configured: set OPENROUTER_API_KEY (and optionally GROQ_API_KEY)');
  }

  const budgetAttempts = Math.max(1, Number(maxAttempts) || MAX_ATTEMPTS);
  const failures = [];
  const started = Date.now();
  let attempt = 0;
  let wait = 5000;
  let level = 0;
  let payload = await buildPayload(imagePath, level);

  // What is left of today's free requests. Read once, then counted down locally so a
  // build stops when the account is out instead of spending the seller's whole day.
  let quota = await freeQuotaRemaining(providers[0]);
  console.log(`[vision-parts] free requests left today before this build: ${quota === null ? 'unknown' : quota}`);
  if (quota !== null && quota < MIN_REMAINING) {
    throw new QuotaExhaustedError(
      `The free model pool is used up for today (${quota} request(s) left, a build needs at least ${MIN_REMAINING}). Try again tomorrow.`
    );
  }

  while (attempt < budgetAttempts && Date.now() - started < BUDGET_MS) {
    // One round fires every model at once, so the wall clock of a round is one call.
    const candidates = fanOutCandidates(providers, attempt, FANOUT);
    attempt += candidates.length;
    console.log(`[vision-parts] firing ${candidates.map((c) => c.model).join(', ')} at once`);

    const out = await raceModels({ candidates, dataUrl: payload.dataUrl, prompt: payload.prompt });
    if (out.ok) {
      console.log(
        `[vision-parts] ${out.provider}/${out.model} answered first; the other ${candidates.length - 1} call(s) cancelled`
      );
      return { parts: out.doc, model: out.model, provider: out.provider, attempts: failures };
    }

    failures.push(...out.failures);
    if (quota !== null) {
      quota -= out.failures.length;
      if (quota <= 0) {
        throw new QuotaExhaustedError(
          'The free model pool ran out during this build (no requests left today). Try again tomorrow.'
        );
      }
    }
    console.warn(
      `[vision-parts] round failed after ${Math.round((Date.now() - started) / 1000)}s: ` +
        out.failures.map((f) => `${f.model}: ${f.error}`).join(' | ')
    );

    // A token refusal means the request was too big: shrink it before trying again.
    if (out.failures.some((f) => isTokenLimit(f.status, f.error)) && level < 2) {
      level += 1;
      payload = await buildPayload(imagePath, level);
      console.warn(`[vision-parts] shrinking the request to level ${level} (${Math.round(payload.bytes / 1024)}KB image)`);
      continue;
    }

    const remaining = BUDGET_MS - (Date.now() - started);
    if (attempt >= budgetAttempts || remaining <= wait) break;
    await new Promise((r) => setTimeout(r, wait));
    wait = Math.min(90000, Math.round(wait * 1.8));
  }

  const spent = Math.round((Date.now() - started) / 1000);
  const last = failures.slice(-3).map((f) => `${f.provider}/${f.model}: ${f.error}`).join(' | ');
  const message = `no vision model returned a parts list after ${failures.length} attempts over ${spent}s (${last})`;
  // Nothing answered at all: the pool is refusing, so the product waits instead of failing.
  if (failures.length > 0 && !failures.some((f) => answeredButUnusable(f.error))) {
    throw new PoolRefusedError(message, failures.length);
  }
  throw new Error(message);
}
