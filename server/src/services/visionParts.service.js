/**
 * Photo -> placed parts list, through a vision model on OpenRouter's free tier.
 *
 * This is the description step: it asks a vision model to describe the product as a
 * placed-parts list in the assembler's own frame, and hands that list to
 * partsAssembler.js, which builds the GLB. No 3D reconstruction service involved.
 *
 * The free pool is shared and congested, so a single call is not enough for real
 * users: every attempt checks the body actually parsed as JSON with parts in it, and
 * falls through a short list of models before giving up.
 *
 * OPENROUTER_API_KEY must be in the environment. VISION_MODELS overrides the model
 * list (comma separated), VISION_ATTEMPTS the number of passes over that list.
 */
import fs from 'node:fs/promises';

const ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';

export const DEFAULT_MODELS = [
  'google/gemma-4-26b-a4b-it:free',
  'particle-ai/particle-1:free',
  'nvidia/nemotron-3.5-super-vl:free',
];

const MODELS = (process.env.VISION_MODELS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const MODEL_LIST = MODELS.length ? MODELS : DEFAULT_MODELS;
// A real user is waiting on this, so a refused call is not the end of the job: the
// free pool refuses in bursts and recovers within seconds to minutes. The job keeps
// retrying with a growing pause, inside a budget, and only gives up when the budget
// is spent. MAX_ATTEMPTS bounds how much of the account's daily free allowance one
// product can consume.
const BUDGET_MS = Number(process.env.VISION_BUDGET_MS || 12 * 60 * 1000);
const MAX_ATTEMPTS = Math.max(1, Number(process.env.VISION_ATTEMPTS || 10));
const CALL_TIMEOUT_MS = Number(process.env.VISION_TIMEOUT_MS || 60000);

export const PARTS_PROMPT = `You are looking at a photo of one piece of furniture. Describe it as a placed-parts list so a program can build a 3D model from your description alone.

Coordinate frame: origin at the floor under the FRONT-LEFT corner of the product; X to the right, Y up, Z into the scene (0 at the front-most face, positive towards the back). All sizes in centimetres, every range written as [min, max].

Rules:
- Cover the whole object with solid boxes that together fill its silhouette. Every visible part gets its own entry.
- Sizes are real-world centimetres for furniture of this type. The object's widest point sets the X range, its height sets Y, its depth sets Z.
- Only describe what you can see or can safely infer. If the back or a hidden side is unseen, keep it consistent with the visible front rather than inventing detail.
- finish must be exactly one of: gloss lacquer, high gloss lacquer, matte lacquer, satin lacquer, lacquer, veneer, wood, chrome, brushed metal, metal, steel, fabric, velvet, leather, stone.
- type must be exactly one of: box (a solid rectangular part), drawer (a stack of identical drawer fronts; add count and gap in cm), pull (a handle bar).

Return ONLY this JSON, no prose:
{"units":"cm","frame":"origin at the floor under the front-left corner; X right, Y up, Z into the scene (0 at the front-most face)","parts":[{"name":"","type":"box","box":{"x":[0,0],"y":[0,0],"z":[0,0]},"colour":"#rrggbb","finish":""}]}`;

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

async function callModel({ model, dataUrl, apiKey }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CALL_TIMEOUT_MS);
  try {
    const res = await fetch(ENDPOINT, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${apiKey}`,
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
              { type: 'text', text: PARTS_PROMPT },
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
      return { ok: false, error: `HTTP ${res.status}: ${String(detail).slice(0, 220)}` };
    }
    const content = body?.choices?.[0]?.message?.content;
    const doc = extractJson(content);
    if (!usable(doc)) {
      return { ok: false, error: `no usable parts JSON (content length ${String(content || '').length})` };
    }
    return { ok: true, doc, model: body?.model || model };
  } catch (err) {
    return { ok: false, error: String(err.message || err).slice(0, 200) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Describe the product photo as a placed-parts list.
 * Tries every model in turn, and repeats the list ATTEMPTS times with a short pause,
 * because the free pool rejects bursts with 429/503 and recovers within seconds.
 *
 * @returns {Promise<{parts: object, model: string, attempts: Array<{model: string, error: string}>}>}
 */
export async function describeProduct({ imagePath }) {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) throw new Error('OPENROUTER_API_KEY is not set, so the vision step cannot run');

  const bytes = await fs.readFile(imagePath);
  const mime = /\.png$/i.test(imagePath) ? 'image/png' : 'image/jpeg';
  const dataUrl = `data:${mime};base64,${bytes.toString('base64')}`;

  const failures = [];
  const started = Date.now();
  let attempt = 0;
  let wait = 5000;

  while (attempt < MAX_ATTEMPTS && Date.now() - started < BUDGET_MS) {
    const model = MODEL_LIST[attempt % MODEL_LIST.length];
    attempt += 1;
    const out = await callModel({ model, dataUrl, apiKey });
    if (out.ok) {
      return { parts: out.doc, model: out.model, attempts: failures };
    }
    failures.push({ model, error: out.error });
    console.warn(
      `[vision-parts] attempt ${attempt}/${MAX_ATTEMPTS} on ${model} failed after ` +
        `${Math.round((Date.now() - started) / 1000)}s: ${out.error}`
    );

    const remaining = BUDGET_MS - (Date.now() - started);
    if (attempt >= MAX_ATTEMPTS || remaining <= wait) break;
    await new Promise((r) => setTimeout(r, wait));
    wait = Math.min(90000, Math.round(wait * 1.8));
  }

  const spent = Math.round((Date.now() - started) / 1000);
  const last = failures.slice(-3).map((f) => `${f.model}: ${f.error}`).join(' | ');
  throw new Error(
    `no free vision model returned a parts list after ${failures.length} attempts over ${spent}s (${last})`
  );
}
