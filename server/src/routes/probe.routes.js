/**
 * One-off diagnostic route: ask GitHub Models a vision question about a product photo.
 *
 * It exists to answer one question from inside Render's network: does models.github.ai
 * actually answer inference requests from this service's egress, or does it return a
 * placeholder body? The Creative API already reaches Hugging Face Spaces from here, so
 * this is the honest test of that provider.
 *
 * Guarded by PROBE_SECRET: with the secret unset the route does not exist at all.
 * The GitHub token lives only in the Render environment (GITHUB_MODELS_TOKEN) and is
 * never logged or returned.
 */
import express from 'express';

const router = express.Router();

const PROMPT = `You are describing a product photo so that a program can rebuild the object as a 3D model from your description alone. Be literal and specific about what you can see; do not invent details you cannot see.

Return ONLY a JSON object with exactly this shape:
{
  "product": "short name",
  "overall": {"width_cm": number, "height_cm": number, "depth_cm": number, "confidence": 0-1},
  "parts": [
    {
      "name": "part name",
      "material": "what it is made of",
      "colour_hex": "#rrggbb",
      "finish": "matte | gloss | chrome | wood",
      "size_cm": {"width": number, "height": number, "depth": number},
      "relation": "where it sits and how it meets the other parts",
      "confidence": 0-1
    }
  ]
}
Sizes are approximate real-world centimetres for a piece of furniture of this type. Include every distinct part a modeller would need.`;

// POST /api/probe/models-vision  { "imageUrl": "https://...", "model": "openai/gpt-4o-mini" }
router.post('/models-vision', async (req, res) => {
  if (!process.env.PROBE_SECRET) return res.status(404).json({ error: 'Not found' });
  if (req.get('x-probe-secret') !== process.env.PROBE_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const token = process.env.GITHUB_MODELS_TOKEN;
  if (!token) return res.status(500).json({ error: 'GITHUB_MODELS_TOKEN is not set' });

  const imageUrl = req.body?.imageUrl;
  const model = req.body?.model || 'openai/gpt-4o-mini';
  if (!imageUrl) return res.status(400).json({ error: 'imageUrl is required' });

  const started = Date.now();
  try {
    const response = await fetch('https://models.github.ai/inference/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        model,
        stream: false,
        temperature: 0.2,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: PROMPT },
              { type: 'image_url', image_url: { url: imageUrl } },
            ],
          },
        ],
      }),
    });

    const contentType = response.headers.get('content-type') || '';
    const raw = await response.text();
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // Not JSON: report exactly what came back so the answer is not guesswork.
    }

    res.json({
      ok: response.ok && Boolean(parsed),
      status: response.status,
      contentType,
      model,
      elapsedMs: Date.now() - started,
      // When the body is not JSON, this is the evidence: the raw text, trimmed.
      rawWhenNotJson: parsed ? undefined : raw.slice(0, 400),
      content: parsed?.choices?.[0]?.message?.content ?? null,
      usage: parsed?.usage ?? null,
    });
  } catch (err) {
    res.status(502).json({ ok: false, error: String(err.message || err).slice(0, 300), elapsedMs: Date.now() - started });
  }
});

export default router;
