/**
 * Turn the frames sampled from a seller's video into a set a multi-view model can use.
 *
 * Sellers film in workshops and flats, not in studios: walls, floors, furniture, clutter. A
 * reconstruction given that footage models the room, not the product. So every frame is cut
 * out and laid on a neutral mid-grey before it goes near the model - the same treatment that
 * fixed the lamp, where a pale shade on white vanished.
 *
 * The hard part is consistency. A mask that jumps between frames (an arm entering the shot,
 * a leg merging with a chair behind it, the object half out of frame) is worse for the model
 * than the clutter was, because the multi-image conditioning assumes the frames agree. So
 * every cutout is measured, the frames are compared against each other, and the outliers are
 * dropped rather than fed in. What survives is reported, because "6 of 8 frames" is the
 * difference between a good model and a mystery.
 *
 * The segmentation itself is a public Space running RMBG on CPU: no GPU queue, a few seconds
 * a frame. Every step is fail-safe: a frame that cannot be cut out is dropped, and a run that
 * loses too many frames says so instead of generating from two half-views.
 */
import sharp from 'sharp';
import { Client, handle_file } from '@gradio/client';

const SEGMENTATION_SPACE = process.env.HF_SPACE_SEGMENT || 'not-lain/background-removal';
export const BACKDROP = 205; // the same mid-grey the lamp's photo was re-composited onto

export const FRAME_RULES = {
  // Share of the frame the product takes. A cutout far below this is a thumbnail or a
  // mis-fire; far above it has eaten the background too.
  minAreaShare: 0.03,
  maxAreaShare: 0.9,
  // Frames are kept when their product area is within this much of the median. The tolerance
  // is wide on purpose: walking around a chair changes the distance, so the product really
  // does get bigger and smaller between frames. A mask that fails here is one that has run
  // into the background or lost half the object, not one where the seller stepped closer.
  areaTolerance: 0.6,
  // What must stay consistent instead is the shape: the width-to-height ratio of the cut-out.
  // A chair seen from the side and from the front is the same piece, but a mask that has
  // grabbed a wall or a second object changes proportions sharply.
  aspectTolerance: 0.35,
  // The product's centre may drift, but not across the frame.
  maxCentroidDrift: 0.18, // as a fraction of the frame's width/height
  // Below this many good frames the set is not worth a generation.
  minFrames: 2,
};

let cachedApp = null;
async function segmentationApp() {
  if (!cachedApp) {
    cachedApp = await Client.connect(SEGMENTATION_SPACE, process.env.HF_TOKEN ? { token: process.env.HF_TOKEN } : {});
  }
  return cachedApp;
}

/** Cut one frame out and lay it on the grey backdrop. Returns the mask's measurements. */
async function cutFrame(app, framePath, outPath) {
  const prediction = await app.predict('/png', [handle_file(framePath)]);
  const file = prediction?.data?.[0];
  if (!file?.url && !file?.path) throw new Error('the segmentation returned no image');
  const response = await fetch(file.url);
  if (!response.ok) throw new Error(`the cutout could not be downloaded (${response.status})`);
  const png = Buffer.from(await response.arrayBuffer());

  const meta = await sharp(png).metadata();
  const width = meta.width || 0;
  const height = meta.height || 0;
  if (!width || !height) throw new Error('the cutout is unreadable');

  // Measure the mask before compositing: area, centre, and how much of it touches the edge
  // (a product running off the frame is a frame that will not match its neighbours).
  const { data: rgba } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  let count = 0;
  let sumX = 0;
  let sumY = 0;
  let edge = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const alpha = rgba[(y * width + x) * 4 + 3];
      if (alpha <= 128) continue;
      count += 1;
      sumX += x;
      sumY += y;
      if (x < 2 || y < 2 || x > width - 3 || y > height - 3) edge += 1;
    }
  }
  const areaShare = count / (width * height);
  const centroid = count ? { x: sumX / count / width, y: sumY / count / height } : { x: 0.5, y: 0.5 };
  const edgeShare = count ? edge / count : 1;

  // The cut-out's own bounding box, for the shape check between frames.
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (rgba[(y * width + x) * 4 + 3] <= 128) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  const boxWidth = Math.max(1, maxX - minX + 1);
  const boxHeight = Math.max(1, maxY - minY + 1);
  const aspect = boxWidth / boxHeight;

  await sharp({
    create: { width, height, channels: 3, background: { r: BACKDROP, g: BACKDROP, b: BACKDROP } },
  })
    .composite([{ input: png }])
    .jpeg({ quality: 92 })
    .toFile(outPath);

  return { areaShare, centroid, edgeShare, aspect, width, height };
}

/**
 * Cut every frame out, check the cutouts agree with each other, and keep the ones that do.
 *
 * @param {string[]} frames paths to the sampled frames, in order around the turn
 * @param {string} workDir a directory this function may fill
 * @returns {Promise<{ok: boolean, reason?: string, frames?: string[], kept?: number, sampled?: number, dropped?: object[], stats?: object}>}
 */
export async function prepareFrames(frames, workDir) {
  if (!Array.isArray(frames) || frames.length < FRAME_RULES.minFrames) {
    return { ok: false, reason: `only ${frames?.length || 0} frames to work with`, sampled: frames?.length || 0 };
  }

  let app;
  try {
    app = await segmentationApp();
  } catch (err) {
    return { ok: false, reason: `the cut-out service could not be reached (${String(err.message).slice(0, 120)})` };
  }

  const measured = [];
  const dropped = [];
  for (const [index, frame] of frames.entries()) {
    const outPath = `${workDir}/prepped-${String(index + 1).padStart(2, '0')}.jpg`;
    try {
      const stats = await cutFrame(app, frame, outPath);
      if (stats.areaShare < FRAME_RULES.minAreaShare) {
        dropped.push({ frame: index + 1, reason: 'the product was too small in this frame' });
        continue;
      }
      if (stats.areaShare > FRAME_RULES.maxAreaShare) {
        dropped.push({ frame: index + 1, reason: 'the cut-out took most of the frame, so the product could not be separated' });
        continue;
      }
      if (stats.edgeShare > 0.25) {
        dropped.push({ frame: index + 1, reason: 'the product ran off the edge of the frame' });
        continue;
      }
      measured.push({ index, path: outPath, ...stats });
    } catch (err) {
      dropped.push({ frame: index + 1, reason: `the cut-out failed (${String(err.message).slice(0, 80)})` });
    }
  }

  if (measured.length < FRAME_RULES.minFrames) {
    return {
      ok: false,
      reason: `only ${measured.length} of ${frames.length} frames could be cut out cleanly, and ${FRAME_RULES.minFrames} are needed`,
      sampled: frames.length,
      dropped,
    };
  }

  // Consistency: compare each cutout with the set. A mask that does not agree with the rest
  // is the one that would confuse the model, so it goes.
  const areas = measured.map((frame) => frame.areaShare).sort((a, b) => a - b);
  const medianArea = areas[Math.floor(areas.length / 2)];
  const centroidX = measured.reduce((sum, f) => sum + f.centroid.x, 0) / measured.length;
  const centroidY = measured.reduce((sum, f) => sum + f.centroid.y, 0) / measured.length;

  const aspects = measured.map((frame) => frame.aspect).sort((a, b) => a - b);
  const medianAspect = aspects[Math.floor(aspects.length / 2)];

  const kept = [];
  for (const frame of measured) {
    const areaDrift = Math.abs(frame.areaShare - medianArea) / medianArea;
    const aspectDrift = Math.abs(frame.aspect - medianAspect) / medianAspect;
    const drift = Math.max(Math.abs(frame.centroid.x - centroidX), Math.abs(frame.centroid.y - centroidY));
    if (aspectDrift > FRAME_RULES.aspectTolerance) {
      dropped.push({ frame: frame.index + 1, reason: `its cut-out has a different shape from the others (${Math.round(aspectDrift * 100)}% off)` });
      continue;
    }
    if (areaDrift > FRAME_RULES.areaTolerance) {
      dropped.push({ frame: frame.index + 1, reason: `its cut-out was ${Math.round(areaDrift * 100)}% off the size of the others` });
      continue;
    }
    if (drift > FRAME_RULES.maxCentroidDrift) {
      dropped.push({ frame: frame.index + 1, reason: 'the product jumped across the frame compared with the others' });
      continue;
    }
    kept.push(frame);
  }

  if (kept.length < FRAME_RULES.minFrames) {
    return {
      ok: false,
      reason: `the cut-outs did not agree with each other: only ${kept.length} of ${frames.length} frames survived`,
      sampled: frames.length,
      dropped,
    };
  }

  return {
    ok: true,
    frames: kept.map((frame) => frame.path),
    sampled: frames.length,
    kept: kept.length,
    dropped,
    stats: {
      medianAreaShare: Number(medianArea.toFixed(3)),
      medianAspect: Number(medianAspect.toFixed(2)),
      centroid: { x: Number(centroidX.toFixed(3)), y: Number(centroidY.toFixed(3)) },
      backdrop: BACKDROP,
    },
  };
}
