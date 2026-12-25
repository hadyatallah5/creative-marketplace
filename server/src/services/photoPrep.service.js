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

/**
 * The step the vision build calls: prepare the photo, and hand back the original on any
 * failure or when preprocessing is switched off (PHOTO_PREP=off).
 *
 * @returns {Promise<{path: string, prepared: boolean, detail: object}>}
 */
export async function preparePhoto(imagePath, workDir) {
  if ((process.env.PHOTO_PREP || 'auto').toLowerCase() === 'off') {
    return { path: imagePath, prepared: false, detail: { reason: 'switched off' } };
  }
  const out = `${workDir}/prepared-${Date.now()}.jpg`;
  const result = await cropScreenshotFrame(imagePath, out);
  if (!result.applied) return { path: imagePath, prepared: false, detail: result };
  return { path: out, prepared: true, detail: result };
}
