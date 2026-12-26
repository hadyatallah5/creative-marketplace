/**
 * Is this photo worth a GPU run?
 *
 * The desk taught us the failure mode: a photo of the product standing on a patterned floor
 * makes TRELLIS.2 rebuild the floor and the shadow as geometry, and the listing ends up with
 * a black rug floating under the desk. A run costs one of three daily slots, so the check
 * happens before the run, on the seller's own machine and again on the server.
 *
 * Plain code, no model: a photo is judged on four things a person can see.
 *   - can it be read, and is it big enough to carry a texture;
 *   - is it sharp (mean absolute Laplacian - a blurred photo has no edges to find);
 *   - does the product fill the frame, or is most of the picture surroundings;
 *   - is the border around the product busy, which is what floor and clutter look like.
 *
 * When the last two fail there is usually a good crop inside the frame, so one is offered
 * with a preview rather than a refusal: the seller accepts it and the run goes ahead.
 * Everything is fail-safe - a check that cannot run says so and blocks nothing.
 */
import sharp from 'sharp';

const MIN_SIDE = 360; // below this a phone photo cannot carry a texture at all
const SOFT_SIDE = 700; // small but usable: the texture comes out soft, so say so
const ANALYSIS_SIDE = 640;
const BLUR_BELOW = 25; // 99.5th percentile of |Laplacian|: a sharp photo's edges sit near 70
const SMALL_SUBJECT = 0.16; // the product box covering less of the frame than this
const BUSY_BORDER = 8.0; // mean |Laplacian| in the outer ring: floor, clutter, patterned rug
const BACKDROP = 232; // a grey level this light is backdrop, not product

/**
 * @param {Buffer|string} input photo buffer or path
 * @returns {Promise<{ok:boolean, issues:Array, crop:object|null, metrics:object}>}
 */
export async function preflightPhoto(input) {
  const issues = [];
  const metrics = {};
  try {
    const meta = await sharp(input, { failOn: 'none' }).rotate().metadata();
    const width = meta.width || 0;
    const height = meta.height || 0;
    if (!width || !height) {
      return {
        ok: false,
        issues: [{ code: 'unreadable', severity: 'block', message: 'That file could not be read as a photo.' }],
        crop: null,
        metrics,
      };
    }
    const shortSide = Math.min(width, height);
    if (shortSide < MIN_SIDE) {
      issues.push({
        code: 'too_small',
        severity: 'block',
        message: `This photo is ${width}x${height}. Use one at least ${MIN_SIDE}px on the short side, or the model cannot carry a texture.`,
      });
    } else if (shortSide < SOFT_SIDE) {
      issues.push({
        code: 'soft_texture',
        severity: 'note',
        message: `This photo is ${width}x${height}, so the texture on the model will be a little soft. It works; a larger original would look sharper.`,
      });
    }

    const { data, info } = await sharp(input, { failOn: 'none' })
      .rotate()
      .greyscale()
      .resize({ width: ANALYSIS_SIDE, height: ANALYSIS_SIDE, fit: 'inside', withoutEnlargement: true })
      .raw()
      .toBuffer({ resolveWithObject: true });
    const W = info.width;
    const H = info.height;
    const ch = info.channels;
    const at = (x, y) => data[(y * W + x) * ch];

    const lap = new Float32Array(W * H);
    for (let y = 1; y < H - 1; y += 1) {
      for (let x = 1; x < W - 1; x += 1) {
        lap[y * W + x] = Math.abs(4 * at(x, y) - at(x - 1, y) - at(x + 1, y) - at(x, y - 1) - at(x, y + 1));
      }
    }
    // Edges, not average: a clean studio photo is mostly flat, so a mean over every pixel
    // says "blurry" about a perfectly sharp product shot. The top of the distribution is
    // where focus lives, so sharpness is the 99.5th percentile of the edge response.
    const edges = [];
    for (let y = 1; y < H - 1; y += 1) {
      for (let x = 1; x < W - 1; x += 1) edges.push(lap[y * W + x]);
    }
    edges.sort((a, b) => a - b);
    const sharpness = edges.length ? edges[Math.floor(edges.length * 0.995)] : 0;

    const bandX = Math.max(2, Math.round(W * 0.06));
    const bandY = Math.max(2, Math.round(H * 0.06));
    let bsum = 0;
    let bn = 0;
    for (let y = 0; y < H; y += 1) {
      for (let x = 0; x < W; x += 1) {
        const border = x < bandX || x >= W - bandX || y < bandY || y >= H - bandY;
        if (!border) continue;
        bsum += lap[y * W + x];
        bn += 1;
      }
    }
    const borderBusy = bn ? bsum / bn : 0;

    let left = W;
    let right = -1;
    let top = H;
    let bottom = -1;
    for (let y = 0; y < H; y += 1) {
      for (let x = 0; x < W; x += 1) {
        if (at(x, y) < BACKDROP) {
          if (x < left) left = x;
          if (x > right) right = x;
          if (y < top) top = y;
          if (y > bottom) bottom = y;
        }
      }
    }
    const hasBox = right > left && bottom > top;
    const coverage = hasBox ? ((right - left + 1) * (bottom - top + 1)) / (W * H) : 0;

    metrics.width = width;
    metrics.height = height;
    metrics.sharpness = Number(sharpness.toFixed(2));
    metrics.borderBusy = Number(borderBusy.toFixed(2));
    metrics.coverage = Number(coverage.toFixed(3));

    if (sharpness < BLUR_BELOW) {
      issues.push({
        code: 'blurry',
        severity: 'block',
        message: 'This photo looks soft or out of focus, so the model would come out soft too. Take it again with the phone held still.',
      });
    }
    if (hasBox && coverage < SMALL_SUBJECT) {
      issues.push({
        code: 'small_subject',
        severity: 'warn',
        message: 'The product is small in the frame and most of the picture is surroundings. That is what comes out as extra geometry under the model.',
      });
    }
    if (borderBusy > BUSY_BORDER) {
      issues.push({
        code: 'busy_background',
        severity: 'warn',
        message: 'The background around the product is busy - floor, shadow or clutter. The generator rebuilds that as geometry, which is where a floating rug comes from. A photo on a plain surface, or a tight crop, keeps it out.',
      });
    }

    let crop = null;
    const wantsCrop = issues.some((issue) => issue.code === 'small_subject' || issue.code === 'busy_background');
    if (wantsCrop && hasBox) {
      const padX = (right - left) * 0.06;
      const padY = (bottom - top) * 0.06;
      const x0 = Math.max(0, left - padX);
      const y0 = Math.max(0, top - padY);
      const x1 = Math.min(W - 1, right + padX);
      const y1 = Math.min(H - 1, bottom + padY);
      const rect = {
        left: x0 / W,
        top: y0 / H,
        width: (x1 - x0) / W,
        height: (y1 - y0) / H,
      };
      if (rect.width * rect.height < 0.92) {
        const preview = await cropPreview(input, rect);
        crop = {
          rect,
          preview,
          reason: 'The box below is the product on its own. Generating from this crop keeps the floor out of the model.',
        };
      }
    }

    return { ok: !issues.some((issue) => issue.severity === 'block'), issues, crop, metrics };
  } catch (err) {
    // A check that cannot run must never stop a seller: say so and let the photo through.
    return {
      ok: true,
      issues: [{ code: 'check_failed', severity: 'note', message: `The photo check could not run (${err.message}).` }],
      crop: null,
      metrics,
    };
  }
}

/** A small JPEG data URL of the suggested crop, for the preview the seller accepts. */
async function cropPreview(input, rect) {
  const meta = await sharp(input, { failOn: 'none' }).rotate().metadata();
  const left = Math.max(0, Math.round(rect.left * meta.width));
  const top = Math.max(0, Math.round(rect.top * meta.height));
  const width = Math.max(1, Math.min(meta.width - left, Math.round(rect.width * meta.width)));
  const height = Math.max(1, Math.min(meta.height - top, Math.round(rect.height * meta.height)));
  const buffer = await sharp(input, { failOn: 'none' })
    .rotate()
    .extract({ left, top, width, height })
    .resize({ width: 480, withoutEnlargement: true })
    .jpeg({ quality: 82 })
    .toBuffer();
  return `data:image/jpeg;base64,${buffer.toString('base64')}`;
}

/** Apply an accepted crop rect (fractions of the frame) to the uploaded photo. */
export async function applyPhotoCrop(input, rect) {
  const meta = await sharp(input, { failOn: 'none' }).rotate().metadata();
  const left = Math.max(0, Math.round((rect.left || 0) * meta.width));
  const top = Math.max(0, Math.round((rect.top || 0) * meta.height));
  const width = Math.max(1, Math.min(meta.width - left, Math.round((rect.width || 1) * meta.width)));
  const height = Math.max(1, Math.min(meta.height - top, Math.round((rect.height || 1) * meta.height)));
  const buffer = await sharp(input, { failOn: 'none' }).rotate().extract({ left, top, width, height }).jpeg({ quality: 92 }).toBuffer();
  return buffer;
}
