/**
 * Prepare a seller's photo before the vision step.
 *
 * Most photos a real seller uploads are phone screenshots of a shopping app: the product
 * picture with a black status bar above it, white margins, and a thumbnail strip of other
 * products below. Asking a vision model to describe the chair in that image means asking
 * it to ignore a black frame and a row of other chairs, which is exactly what it did badly
 * on Hady's own upload.
 *
 * The product photo inside such a screenshot is the one large light panel. So: find the
 * longest run of mostly-light rows, keep it, trim the light columns beside the object,
 * then tighten to the object with a small margin. Plain code, no model, a few tens of
 * milliseconds on a phone photo.
 *
 * Everything is fail-safe: any error, any doubt, or a result that looks wrong returns the
 * original file untouched. A build must never get worse because of a preprocessing step.
 */
import sharp from 'sharp';

const LIGHT_PIXEL = 705; // sum of R+G+B above this is a white-ish pixel
const LIGHT_ROW = 0.45; // a row counts as light when this much of it is white-ish
const OBJECT_PIXEL = 675; // anything darker than this is part of the object

/**
 * @param {string} inputPath
 * @param {string} outputPath
 * @returns {Promise<{applied: boolean, reason?: string, crop?: object, ms: number}>}
 */
export async function cropScreenshotFrame(inputPath, outputPath) {
  const started = Date.now();
  try {
    const { data, info } = await sharp(inputPath, { failOn: 'none' })
      .rotate()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const { width, height, channels } = info;
    if (!width || !height) return { applied: false, reason: 'unreadable image', ms: Date.now() - started };

    const px = (x, y) => {
      const i = (y * width + x) * channels;
      return data[i] + data[i + 1] + data[i + 2];
    };

    // 1. The longest run of mostly-light rows: the product photo inside the chrome.
    let bestStart = 0;
    let bestLen = 0;
    let runStart = -1;
    for (let y = 0; y <= height; y += 1) {
      let light = false;
      if (y < height) {
        let white = 0;
        for (let x = 0; x < width; x += 1) if (px(x, y) > LIGHT_PIXEL) white += 1;
        light = white / width >= LIGHT_ROW;
      }
      if (light && runStart < 0) runStart = y;
      if (!light && runStart >= 0) {
        const len = y - runStart;
        if (len > bestLen) {
          bestLen = len;
          bestStart = runStart;
        }
        runStart = -1;
      }
    }
    if (bestLen < height * 0.2) {
      return {
        applied: false,
        reason: `no light panel found (longest run ${Math.round((100 * bestLen) / height)}% of the height)`,
        ms: Date.now() - started,
      };
    }

    // 1b. Only believe the panel is a panel when what sits outside it is separated from it.
    // A phone screenshot has a black status bar, then a white margin, then the product photo:
    // a clean gap of light rows. A plain product photo whose object is wide enough to break
    // the "mostly light" test has content running straight into the panel with no gap, and
    // cropping there cuts the top off the product - which is what happened to the round
    // dining table, whose pale top face made its own rows look like background.
    const SEPARATOR_ROWS = 3;
    const rowIsLight = (y) => {
      let white = 0;
      for (let x = 0; x < width; x += 1) if (px(x, y) > LIGHT_PIXEL) white += 1;
      return white / width >= LIGHT_ROW;
    };
    let lastContentAbove = -1;
    for (let y = bestStart - 1; y >= 0; y -= 1) {
      if (!rowIsLight(y)) {
        lastContentAbove = y;
        break;
      }
    }
    if (lastContentAbove >= 0 && bestStart - lastContentAbove - 1 < SEPARATOR_ROWS) {
      return {
        applied: false,
        reason: `the product runs into the panel with no margin (content at row ${lastContentAbove})`,
        ms: Date.now() - started,
      };
    }
    let firstContentBelow = height;
    for (let y = bestStart + bestLen; y < height; y += 1) {
      if (!rowIsLight(y)) {
        firstContentBelow = y;
        break;
      }
    }
    if (firstContentBelow < height && firstContentBelow - (bestStart + bestLen) < SEPARATOR_ROWS) {
      return {
        applied: false,
        reason: `the product runs on below the panel with no margin (content at row ${firstContentBelow})`,
        ms: Date.now() - started,
      };
    }

    let top = bestStart;
    let bottom = bestStart + bestLen;

    // 2. Drop light margins left and right of the object, inside the panel.
    let left = 0;
    let right = width;
    const columnIsLight = (x) => {
      let white = 0;
      for (let y = top; y < bottom; y += 1) if (px(x, y) > LIGHT_PIXEL) white += 1;
      return white / (bottom - top) >= 0.98;
    };
    while (left < right - 32 && columnIsLight(left)) left += 1;
    while (right > left + 32 && columnIsLight(right - 1)) right -= 1;

    // 3. Tighten to the object itself, with a small margin so it is not cropped flush.
    let objTop = bottom;
    let objBottom = top;
    let objLeft = right;
    let objRight = left;
    for (let y = top; y < bottom; y += 1) {
      for (let x = left; x < right; x += 1) {
        if (px(x, y) < OBJECT_PIXEL) {
          if (y < objTop) objTop = y;
          if (y > objBottom) objBottom = y;
          if (x < objLeft) objLeft = x;
          if (x > objRight) objRight = x;
        }
      }
    }
    if (objBottom > objTop && objRight > objLeft) {
      const padX = Math.round((objRight - objLeft) * 0.08);
      const padY = Math.round((objBottom - objTop) * 0.08);
      left = Math.max(0, Math.min(left, objLeft - padX));
      right = Math.min(width, Math.max(right, objRight + padX));
      top = Math.max(0, Math.min(top, objTop - padY));
      bottom = Math.min(height, Math.max(bottom, objBottom + padY));
    }

    const cropWidth = right - left;
    const cropHeight = bottom - top;
    const kept = (cropWidth * cropHeight) / (width * height);
    if (cropWidth < 32 || cropHeight < 32 || kept < 0.1) {
      return {
        applied: false,
        reason: `nothing sensible to crop (kept ${Math.round(kept * 100)}%)`,
        ms: Date.now() - started,
      };
    }
    if (left === 0 && top === 0 && right === width && bottom === height) {
      return { applied: false, reason: 'no frame found', ms: Date.now() - started };
    }

    await sharp(inputPath, { failOn: 'none' })
      .rotate()
      .extract({ left, top, width: cropWidth, height: cropHeight })
      .jpeg({ quality: 92 })
      .toFile(outputPath);

    return {
      applied: true,
      crop: { left, top, width: cropWidth, height: cropHeight, from: { width, height }, kept: Number(kept.toFixed(3)) },
      ms: Date.now() - started,
    };
  } catch (err) {
    return { applied: false, reason: String(err.message || err).slice(0, 200), ms: Date.now() - started };
  }
}

// ---------------------------------------------------------------------------
// Background removal (MODEL_CUTOUT)
//
// A product photo taken in a room puts the object in front of a wall, a bed, a pile of
// clothes. The vision model has to decide which shapes are the product. Flattening
// everything that touches the edge of the frame onto white removes that question.
//
// This is plain code, no model, no download: the background colour is read from the border
// of the photo, everything connected to the border within a colour tolerance is painted
// white, and whatever is left in the middle stays. That is exactly right for a product
// photo on a plain wall or a studio sweep, and it is honest about the cases it cannot do:
// when the border is not one colour (a busy room, a patterned wall) it refuses and the
// build keeps the original photo.
//
// Bounded on purpose, because this runs on a free instance next to a vision call:
// - the image is capped at 1400px on its long side before any pixel is touched,
// - a hard deadline is checked inside the fill loop, so a pathological photo cannot
//   hold the event loop for the whole build,
// - every failure path returns the untouched photo.
// ---------------------------------------------------------------------------

const CUTOUT_MAX_SIDE = 1400; // cap before touching pixels: 1400x1400 RGB is ~5.9 MB
const CUTOUT_TOLERANCE = 10; // per-channel distance from the border colour the plain fill may take
const BORDER_TOLERANCE = 34; // how close to one colour the border must be to be treated as a backdrop
const CUTOUT_UNIFORM_BORDER = 0.8; // this much of the border must be that one colour, or we refuse
const CUTOUT_MIN_KEEP = 0.02; // less than this left in the middle means we ate the product
const CUTOUT_MAX_KEEP = 0.97; // more than this means we removed nothing
// A soft contact shadow is not one colour: it fades from the backdrop into a grey core, so a
// single tolerance around the border colour stops at the first step and leaves the core as a
// slab under the product. The fill may instead creep along a smooth gradient, but only while
// it stays light and neutral - which is what a shadow is and a product is not.
// A cast shadow under a seat is not a faint rim: it can be a heavy grey pool that fills the
// whole space under the product. So the pass has no brightness ceiling of its own. The one
// pixel it must never take is one dark enough to be part of the product - a black leg, a
// foot, the gap under a dark base - and that is what the floor is for.
const SHADOW_DARK_FLOOR = 18; // darker than this is the product's own black, never shadow
const SHADOW_NEUTRAL = 8; // widest channel spread still treated as a grey shadow
const SHADOW_MIN_DROP = 10; // a shadow is at least this much darker than the backdrop
// Colour alone cannot tell a shadow from a black sofa or a chrome frame: both are dark and
// neutral. Structure can, and the difference is texture. A shadow is a smooth, low-frequency
// pool - across any three-by-three patch it varies by a couple of levels. A product's edge
// does not: even a plain grey fabric changes by tens of levels inside that window, and a
// black leg against a white backdrop changes by hundreds. So the pass may only take pixels
// that sit in a locally flat patch. That is what keeps a dark or neutral product whole, and
// its silhouette unchewed, while a heavy cast shadow still leaves.
const SHADOW_FLATNESS = Number(process.env.PHOTO_SHADOW_FLATNESS || 7); // widest brightness range inside a 3x3 patch still treated as shadow
const SHADOW_STEP = Number(process.env.PHOTO_SHADOW_STEP || 4); // a shadow fades; it never jumps this much between neighbours
const SHADOW_KEPT_LIMIT = Number(process.env.PHOTO_SHADOW_LIMIT || 0.75); // the shadow pass may not take more than this share of the product
export function cutoutMemoryMb() {
  return Math.round(process.memoryUsage().rss / (1024 * 1024));
}

function medianOf(values) {
  const sorted = Float64Array.from(values).sort();
  return sorted[Math.floor(sorted.length / 2)];
}

/**
 * Paint everything connected to the photo's border onto white, keeping the object.
 *
 * @param {string} inputPath
 * @param {string} outputPath
 * @param {{timeoutMs?: number}} [options]
 * @returns {Promise<{applied: boolean, reason?: string, ms: number, stats?: object}>}
 */
export async function removeBackground(inputPath, outputPath, options = {}) {
  const started = Date.now();
  const timeoutMs = Number(options.timeoutMs || process.env.MODEL_CUTOUT_TIMEOUT_MS || 4000);
  const deadline = started + timeoutMs;
  const rssBefore = cutoutMemoryMb();
  let peakRss = rssBefore;
  try {
    const { data, info } = await sharp(inputPath, { failOn: 'none' })
      .rotate()
      .resize({ width: CUTOUT_MAX_SIDE, height: CUTOUT_MAX_SIDE, fit: 'inside', withoutEnlargement: true })
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const { width, height, channels } = info;
    if (!width || !height || channels < 3) {
      return { applied: false, reason: 'unreadable image', ms: Date.now() - started };
    }
    peakRss = Math.max(peakRss, cutoutMemoryMb());

    const at = (x, y) => (y * width + x) * channels;

    // 1. What colour is the background? Read the two-pixel ring around the photo.
    const ringR = [];
    const ringG = [];
    const ringB = [];
    const sample = (x, y) => {
      const i = at(x, y);
      ringR.push(data[i]);
      ringG.push(data[i + 1]);
      ringB.push(data[i + 2]);
    };
    for (let d = 0; d < 2; d += 1) {
      for (let x = 0; x < width; x += 1) {
        sample(x, d);
        sample(x, height - 1 - d);
      }
      for (let y = 0; y < height; y += 1) {
        sample(d, y);
        sample(width - 1 - d, y);
      }
    }
    const bgR = medianOf(ringR);
    const bgG = medianOf(ringG);
    const bgB = medianOf(ringB);
    const bgBrightness = (bgR + bgG + bgB) / 3;

    // 2. Is that border actually one colour? A room wall behind a chair often is not.
    const near = (i) =>
      Math.abs(data[i] - bgR) + Math.abs(data[i + 1] - bgG) + Math.abs(data[i + 2] - bgB) <= CUTOUT_TOLERANCE * 3;
    let borderMatches = 0;
    for (let k = 0; k < ringR.length; k += 1) {
      if (
        Math.abs(ringR[k] - bgR) + Math.abs(ringG[k] - bgG) + Math.abs(ringB[k] - bgB) <=
        BORDER_TOLERANCE * 3
      ) {
        borderMatches += 1;
      }
    }
    const borderUniformity = borderMatches / ringR.length;
    if (borderUniformity < CUTOUT_UNIFORM_BORDER) {
      return {
        applied: false,
        reason: `background is not one colour (${Math.round(borderUniformity * 100)}% of the border matches)`,
        ms: Date.now() - started,
      };
    }

    // 3. Flood from every border pixel that matches, through everything that matches.
    // Two passes: the plain fill first, then the same fill allowed to take the neutral grey
    // that a soft contact shadow is made of. The second pass is thrown away when it takes far
    // more than the first, because that means it found a light product instead of a shadow.
    const total = width * height;
    const accepts = (toP, useShadow) => {
      const i = toP * channels;
      if (near(i)) return true;
      if (!useShadow) return false;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      // A shadow is a neutral grey that is still light, reached from the border because it is
      // connected to the backdrop. A sage fabric spreads about 12 across its channels and a
      // dark underside sits below the depth limit, so neither is ever taken.
      const brightness = (r + g + b) / 3;
      // A shadow is darker than the backdrop and neutral. A white panel or a pale seat that
      // happens to sit on white is neither: it is the same brightness as the backdrop, so the
      // drop test alone leaves it alone, however pale the product is.
      if (brightness > bgBrightness - SHADOW_MIN_DROP) return false;
      // The floor is the product's own black: a leg, a foot, a dark base. Never taken.
      if (brightness < SHADOW_DARK_FLOOR) return false;
      return Math.max(r, g, b) - Math.min(r, g, b) <= SHADOW_NEUTRAL;
    };

    // Photo noise is a few levels either way, so "flat" has to be judged on a blurred copy:
    // at full resolution a smooth shadow looks as rough as a cream bezel and the fill comes out
    // speckled. smooth[] is a 3x3 mean of brightness; both the flatness test and the step test
    // read it, and the mask is still written at full resolution.
    const smooth = new Float32Array(total);
    for (let y = 0; y < height; y += 1) {
      const y0 = y > 0 ? y - 1 : 0;
      const y1 = y < height - 1 ? y + 1 : height - 1;
      for (let x = 0; x < width; x += 1) {
        const x0 = x > 0 ? x - 1 : 0;
        const x1 = x < width - 1 ? x + 1 : width - 1;
        let sum = 0;
        for (let yy = y0; yy <= y1; yy += 1) {
          for (let xx = x0; xx <= x1; xx += 1) {
            const i = (yy * width + xx) * channels;
            sum += (data[i] + data[i + 1] + data[i + 2]) / 3;
          }
        }
        smooth[y * width + x] = sum / ((y1 - y0 + 1) * (x1 - x0 + 1));
      }
    }
    // How flat is the photo around each pixel? Brightness range over the 3x3 patch of the
    // blurred copy, which is what separates a shadow (flat) from any product edge (not flat).
    const flatness = new Uint8Array(total);
    for (let y = 0; y < height; y += 1) {
      const y0 = y > 0 ? y - 1 : 0;
      const y1 = y < height - 1 ? y + 1 : height - 1;
      for (let x = 0; x < width; x += 1) {
        const x0 = x > 0 ? x - 1 : 0;
        const x1 = x < width - 1 ? x + 1 : width - 1;
        let lo = 255;
        let hi = 0;
        for (let yy = y0; yy <= y1; yy += 1) {
          for (let xx = x0; xx <= x1; xx += 1) {
            const v = smooth[yy * width + xx];
            if (v < lo) lo = v;
            if (v > hi) hi = v;
          }
        }
        flatness[y * width + x] = Math.round(hi - lo);
      }
    }
    const flood = (useShadow, seedMask) => {
      const mask = seedMask ? Uint8Array.from(seedMask) : new Uint8Array(total);
      const queue = new Int32Array(total);
      let head = 0;
      let tail = 0;
      const seed = (x, y) => {
        const p = y * width + x;
        if (mask[p]) return;
        if (!near(p * channels)) return;
        mask[p] = 1;
        queue[tail] = p;
        tail += 1;
      };
      if (!seedMask) {
        for (let x = 0; x < width; x += 1) {
          seed(x, 0);
          seed(x, height - 1);
        }
        for (let y = 0; y < height; y += 1) {
          seed(0, y);
          seed(width - 1, y);
        }
      } else {
        for (let p = 0; p < total; p += 1) {
          if (mask[p]) queue[tail++] = p;
        }
      }

      let seen = 0;
      while (head < tail) {
        const p = queue[head];
        head += 1;
        seen += 1;
        if ((seen & 0x3ffff) === 0) {
          peakRss = Math.max(peakRss, cutoutMemoryMb());
          if (Date.now() > deadline) {
            return { mask: null, seen, timedOut: true };
          }
        }
        const x = p % width;
        const y = (p - x) / width;
        const here = smooth[p];
        const take = (n) => {
          if (mask[n]) return;
          if (!accepts(n, useShadow)) return;
          if (useShadow) {
            if (flatness[n] > SHADOW_FLATNESS) return;
            // A shadow fades smoothly out of the backdrop. A product edge is a jump, so a
            // step guard stops the fill at the outline instead of walking into a pale,
            // near-flat surface that sits a few levels above the shadow (a cream bezel, a
            // white stone base). Without it the flatness rule alone punches holes in them.
            const step = Math.abs(smooth[n] - here);
            if (step > SHADOW_STEP) return;
          }
          mask[n] = 1;
          queue[tail] = n;
          tail += 1;
        };
        if (x > 0) take(p - 1);
        if (x < width - 1) take(p + 1);
        if (y > 0) take(p - width);
        if (y < height - 1) take(p + width);
      }
      return { mask, seen, timedOut: false };
    };

    const strict = flood(false);
    if (strict.timedOut) {
      return {
        applied: false,
        reason: `gave up after ${timeoutMs}ms (background fill still running)`,
        ms: Date.now() - started,
      };
    }
    const withShadow = flood(true, strict.mask);
    let chosen = strict;
    if (withShadow.mask) {
      // A contact shadow is small next to the product it sits under. When the shadow pass
      // wants a large share of what the plain fill kept, it has found a pale product - a
      // white drawer front, a light grey seat - and it is refused.
      const productArea = total - strict.seen;
      const extra = withShadow.seen - strict.seen;
      const share = productArea > 0 ? extra / productArea : 1;
      if (share <= SHADOW_KEPT_LIMIT) {
        chosen = withShadow;
      } else {
        console.warn(
          `[photo-prep] shadow pass refused: it would have taken ${Math.round(share * 100)}% of the ` +
            'product, which is a pale object rather than a shadow'
        );
      }
    }
    const isBackground = chosen.mask;
    // 3b. Despeckle. A white product on a white backdrop is only a few levels away from the
    // background, so the fill can leak into flat patches of it and leave pinholes - a speckled
    // stone base comes back speckled with holes. Two rules, both only for pixels that are
    // enclosed by product: eight neighbours around it, and a wider 5x5 window where the fill
    // has to be surrounded on most sides. A real shadow skirt is open to the backdrop, so
    // neither rule touches it.
    for (let pass = 0; pass < 4; pass += 1) {
      const before = Uint8Array.from(isBackground);
      for (let y = 2; y < height - 2; y += 1) {
        for (let x = 2; x < width - 2; x += 1) {
          const p = y * width + x;
          if (!before[p]) continue;
          let ring = 0;
          for (let dy = -1; dy <= 1; dy += 1) {
            for (let dx = -1; dx <= 1; dx += 1) {
              if (dx === 0 && dy === 0) continue;
              if (!before[p + dy * width + dx]) ring += 1;
            }
          }
          let wide = 0;
          for (let dy = -2; dy <= 2; dy += 1) {
            for (let dx = -2; dx <= 2; dx += 1) {
              if (dx === 0 && dy === 0) continue;
              if (!before[p + dy * width + dx]) wide += 1;
            }
          }
          if (ring >= 6 || wide >= 18) isBackground[p] = 0;
        }
      }
    }
    let visited = 0;
    for (let p = 0; p < total; p += 1) if (isBackground[p]) visited += 1;

    // 4. Did that leave something sensible in the middle?
    const kept = 1 - visited / total;
    if (kept < CUTOUT_MIN_KEEP) {
      return {
        applied: false,
        reason: `removed ${Math.round((1 - kept) * 100)}% of the photo, which is too much to be a product`,
        ms: Date.now() - started,
      };
    }
    if (kept > CUTOUT_MAX_KEEP) {
      return { applied: false, reason: 'nothing to remove (the border matches nothing)', ms: Date.now() - started };
    }

    // 5. Paint the background white, keep the object exactly as it was.
    const out = Buffer.from(data);
    for (let p = 0; p < total; p += 1) {
      if (!isBackground[p]) continue;
      const i = p * channels;
      out[i] = 255;
      out[i + 1] = 255;
      out[i + 2] = 255;
    }
    await sharp(out, { raw: { width, height, channels } }).jpeg({ quality: 90 }).toFile(outputPath);
    peakRss = Math.max(peakRss, cutoutMemoryMb());

    return {
      applied: true,
      ms: Date.now() - started,
      stats: {
        from: { width, height },
        borderUniformity: Number(borderUniformity.toFixed(3)),
        kept: Number(kept.toFixed(3)),
        rssBeforeMb: rssBefore,
        peakRssMb: peakRss,
      },
    };
  } catch (err) {
    return { applied: false, reason: String(err.message || err).slice(0, 200), ms: Date.now() - started };
  }
}

/**
 * Where the object sits inside a product photo, as fractions of the frame.
 *
 * A shopping-app photo leaves a wide white margin around the product, so mapping a model's
 * bounding box onto the whole frame would put the chair's base on empty floor. This finds
 * the non-background pixels and returns the box they occupy, for the photo projection.
 *
 * @returns {Promise<{u0: number, v0: number, u1: number, v1: number} | null>}
 */
export async function photoObjectBounds(input) {
  try {
    const { data, info } = await sharp(input, { failOn: 'none' })
      .rotate()
      .resize({ width: 400, withoutEnlargement: true })
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const { width, height, channels } = info;
    const px = (x, y) => {
      const i = (y * width + x) * channels;
      return data[i] + data[i + 1] + data[i + 2];
    };
    // The backdrop of a product photo is the lightest large area; anything clearly darker
    // than it is the product. 700/765 is the same white-ish line photoPrep uses.
    const OBJECT = 700;
    let left = width;
    let right = -1;
    let top = height;
    let bottom = -1;
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        if (px(x, y) < OBJECT) {
          if (x < left) left = x;
          if (x > right) right = x;
          if (y < top) top = y;
          if (y > bottom) bottom = y;
        }
      }
    }
    if (right <= left || bottom <= top) return null;
    // A little breathing room, and never outside the frame.
    const padX = (right - left) * 0.02;
    const padY = (bottom - top) * 0.02;
    return {
      u0: Math.max(0, (left - padX) / width),
      u1: Math.min(1, (right + padX) / width),
      v0: Math.max(0, (top - padY) / height),
      v1: Math.min(1, (bottom + padY) / height),
    };
  } catch {
    return null;
  }
}

/**
 * The photo as raw pixels, for sampling colours onto a model.
 * @returns {Promise<{width:number,height:number,channels:number,data:Buffer}|null>}
 */
export async function photoPixels(input, maxSide = 1024) {
  try {
    const { data, info } = await sharp(input, { failOn: 'none' })
      .rotate()
      .resize({ width: maxSide, height: maxSide, fit: 'inside', withoutEnlargement: true })
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    return { width: info.width, height: info.height, channels: info.channels, data };
  } catch {
    return null;
  }
}

/**
 * The step the vision build calls: prepare the photo, and hand back the original on any
 * failure or when preprocessing is switched off (PHOTO_PREP=off).
 *
 * Two steps, each one its own fail-safe: the screenshot frame comes off first (always on
 * unless switched off), then the background is flattened onto white when MODEL_CUTOUT=on.
 *
 * @returns {Promise<{path: string, prepared: boolean, detail: object, cutout?: object}>}
 */
export async function preparePhoto(imagePath, workDir) {
  if ((process.env.PHOTO_PREP || 'auto').toLowerCase() === 'off') {
    return { path: imagePath, prepared: false, detail: { reason: 'switched off' } };
  }
  let path = imagePath;
  let prepared = false;
  let detail = { reason: 'no frame found' };

  const cropped = `${workDir}/prepared-${Date.now()}.jpg`;
  const crop = await cropScreenshotFrame(imagePath, cropped);
  if (crop.applied) {
    path = cropped;
    prepared = true;
    detail = crop;
  }

  // Every photo is flattened onto white before it reaches a model. The backdrop - including
  // the soft contact shadow under the product - is painted out, so no provider can rebuild
  // it as a floor slab. Off only when explicitly switched off.
  const flattenOn = (process.env.PHOTO_FLATTEN || 'on').toLowerCase() !== 'off';
  let cutout = null;
  if (flattenOn) {
    const flattened = `${workDir}/cutout-${Date.now()}.jpg`;
    cutout = await removeBackground(path, flattened);
    if (cutout.applied) {
      path = flattened;
      prepared = true;
    }
  }

  return { path, prepared, detail, cutout };
}
