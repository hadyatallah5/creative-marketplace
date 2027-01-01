/**
 * Turn a seller's video of a product into the handful of frames a multi-view reconstruction
 * wants.
 *
 * The video is a turn: the seller walks around the piece filming it. Most frames in that
 * video are useless - motion blur, the moment the camera changes hands, the same angle three
 * times in a row. What a multi-image model needs is six to eight frames that are sharp and
 * spread around the turn, and it needs them without being asked twice, because each
 * generation is one run against the free allowance.
 *
 * So the video is judged first, and refused with a plain reason when it cannot work:
 *   - too short: there is not enough turn to see more than one side,
 *   - barely moves: the camera stayed put, so the frames are one view repeated,
 *   - too blurry: even the sharpest frames are soft.
 *
 * Then the frames are chosen by scoring sharpness and by spreading the picks across the
 * clip, so the set covers the turn instead of clustering where the seller paused.
 *
 * Everything here is ffmpeg and sharp: no model, no GPU, a couple of seconds per video.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';

const run = promisify(execFile);

export const VIDEO_RULES = {
  minDurationSeconds: 4, // shorter than this cannot show two sides
  maxDurationSeconds: 120, // longer is a seller filming the room, not the product
  sampleFps: 2, // candidate frames per second of video
  maxCandidates: 120, // a hard cap on how many frames are ever decoded
  minFrames: 6, // what a multi-image reconstruction needs
  maxFrames: 8,
  // Laplacian variance on a 512px greyscale copy. Soft phone footage lands around 40-120;
  // a frame worth reconstructing from is well above this.
  minSharpness: 150,
  // Mean absolute difference between two frames' 64x64 greyscale thumbnails, 0-255. Below
  // this the camera did not move between them, so they are the same view.
  minMotion: 2.5,
  // The whole clip has to change by at least this much from first to last, or the seller
  // filmed one side and stopped.
  minTurn: 6,
};

/** Duration in seconds, and whether the file is a video at all. */
export async function probeVideo(filePath) {
  try {
    const { stdout } = await run('ffprobe', [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height,duration,codec_name:format=duration',
      '-of', 'json',
      filePath,
    ]);
    const info = JSON.parse(stdout || '{}');
    const stream = info.streams?.[0];
    if (!stream) return { ok: false, reason: 'this file has no video stream' };
    const duration = Number(stream.duration || info.format?.duration || 0);
    if (!Number.isFinite(duration) || duration <= 0) {
      return { ok: false, reason: 'the video length could not be read' };
    }
    return { ok: true, duration, width: stream.width, height: stream.height, codec: stream.codec_name };
  } catch (err) {
    return { ok: false, reason: `this file is not a video ffmpeg can read (${String(err.message).slice(0, 120)})` };
  }
}

/** Decode candidate frames at a fixed rate into `dir`. Returns their paths in order. */
async function extractCandidates(filePath, dir, fps, limit) {
  const pattern = path.join(dir, 'cand-%03d.jpg');
  await run('ffmpeg', [
    '-v', 'error',
    '-i', filePath,
    '-vf', `fps=${fps},scale='min(1280,iw)':-2`,
    '-frames:v', String(limit),
    '-q:v', '3',
    pattern,
  ]);
  const names = (await fs.readdir(dir)).filter((name) => name.startsWith('cand-')).sort();
  return names.map((name) => path.join(dir, name));
}

/**
 * How sharp is this frame? Variance of the Laplacian on a greyscale copy: the standard
 * cheap focus measure, and the one that separates a paused turn from a moving one.
 */
async function sharpnessOf(filePath) {
  const laplacian = [
    [0, 1, 0],
    [1, -4, 1],
    [0, 1, 0],
  ];
  const stats = await sharp(filePath)
    .greyscale()
    .resize({ width: 512, withoutEnlargement: true })
    .convolve({ width: 3, height: 3, kernel: laplacian.flat() })
    .stats();
  return stats.channels[0].stdev ** 2;
}

/** A tiny greyscale thumbnail, for comparing two frames cheaply. */
async function thumbnail(filePath) {
  const { data } = await sharp(filePath).greyscale().resize(64, 64, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true });
  return data;
}

function meanAbsDiff(a, b) {
  const n = Math.min(a.length, b.length);
  if (!n) return 0;
  let sum = 0;
  for (let i = 0; i < n; i += 1) sum += Math.abs(a[i] - b[i]);
  return sum / n;
}

/**
 * Judge a product video and pick the frames worth reconstructing from.
 *
 * @param {string} filePath the uploaded video on disk
 * @param {string} workDir a directory this function may fill with frames
 * @returns {Promise<{ok: boolean, reason?: string, frames?: string[], duration?: number, stats?: object}>}
 */
export async function pickProductFrames(filePath, workDir) {
  const probe = await probeVideo(filePath);
  if (!probe.ok) return { ok: false, reason: probe.reason };
  if (probe.duration < VIDEO_RULES.minDurationSeconds) {
    return {
      ok: false,
      reason: `the video is ${probe.duration.toFixed(1)}s long; film the product for at least ${VIDEO_RULES.minDurationSeconds}s so the turn shows more than one side`,
      duration: probe.duration,
    };
  }
  if (probe.duration > VIDEO_RULES.maxDurationSeconds) {
    return {
      ok: false,
      reason: `the video is ${Math.round(probe.duration)}s long; keep it under ${VIDEO_RULES.maxDurationSeconds}s so it stays a turn around the product`,
      duration: probe.duration,
    };
  }

  const frameDir = path.join(workDir, 'frames');
  await fs.mkdir(frameDir, { recursive: true });
  const candidates = await extractCandidates(filePath, frameDir, VIDEO_RULES.sampleFps, VIDEO_RULES.maxCandidates);
  if (candidates.length < VIDEO_RULES.minFrames) {
    return { ok: false, reason: `only ${candidates.length} frames could be read from the video`, duration: probe.duration };
  }

  // Score every candidate once. Sharpness decides what is usable, the thumbnails decide
  // what is new.
  const scored = [];
  for (const [index, candidate] of candidates.entries()) {
    try {
      scored.push({ path: candidate, index, sharpness: await sharpnessOf(candidate), thumb: await thumbnail(candidate) });
    } catch {
      // An unreadable frame is simply not a candidate.
    }
  }
  if (scored.length < VIDEO_RULES.minFrames) {
    return { ok: false, reason: 'the frames could not be read from the video', duration: probe.duration };
  }

  const sharpest = Math.max(...scored.map((frame) => frame.sharpness));
  if (sharpest < VIDEO_RULES.minSharpness) {
    return {
      ok: false,
      reason: 'the video is too blurry: even its sharpest frame is soft. Hold the phone still and film again in better light',
      duration: probe.duration,
      stats: { sharpest: Math.round(sharpest) },
    };
  }

  const turn = meanAbsDiff(scored[0].thumb, scored[scored.length - 1].thumb);
  const moves = scored.some((frame, i) => i > 0 && meanAbsDiff(scored[i - 1].thumb, frame.thumb) >= VIDEO_RULES.minMotion);
  if (!moves || turn < VIDEO_RULES.minTurn) {
    return {
      ok: false,
      reason: 'the camera barely moved, so every frame is the same view. Walk around the product while filming',
      duration: probe.duration,
      stats: { turn: Number(turn.toFixed(2)) },
    };
  }

  // Keep the sharp frames, then pick across them evenly so the set covers the turn.
  const usable = scored.filter((frame) => frame.sharpness >= VIDEO_RULES.minSharpness * 0.6);
  const pool = usable.length >= VIDEO_RULES.minFrames ? usable : scored;
  const wanted = Math.min(VIDEO_RULES.maxFrames, Math.max(VIDEO_RULES.minFrames, Math.round(pool.length / 6)));
  const picks = [];
  for (let i = 0; i < wanted; i += 1) {
    const from = Math.floor((i * pool.length) / wanted);
    const to = Math.floor(((i + 1) * pool.length) / wanted);
    const slice = pool.slice(from, Math.max(to, from + 1));
    const best = slice.reduce((a, b) => (b.sharpness > a.sharpness ? b : a));
    picks.push(best);
  }

  // Never hand back two frames that are effectively the same view.
  const distinct = [];
  for (const pick of picks) {
    const duplicate = distinct.some((kept) => meanAbsDiff(kept.thumb, pick.thumb) < VIDEO_RULES.minMotion);
    if (!duplicate) distinct.push(pick);
  }
  if (distinct.length < VIDEO_RULES.minFrames) {
    return {
      ok: false,
      reason: `the turn gave only ${distinct.length} distinct views, and ${VIDEO_RULES.minFrames} are needed. Walk all the way round the product`,
      duration: probe.duration,
      stats: { distinct: distinct.length },
    };
  }

  // Rename the picks into a clean, ordered set for the model call.
  const finalDir = path.join(workDir, 'views');
  await fs.mkdir(finalDir, { recursive: true });
  const frames = [];
  for (const [i, pick] of distinct.entries()) {
    const dest = path.join(finalDir, `view-${String(i + 1).padStart(2, '0')}.jpg`);
    await fs.copyFile(pick.path, dest);
    frames.push(dest);
  }

  return {
    ok: true,
    frames,
    duration: probe.duration,
    stats: {
      candidates: scored.length,
      sharpest: Math.round(sharpest),
      turn: Number(turn.toFixed(2)),
      picked: frames.length,
    },
  };
}
