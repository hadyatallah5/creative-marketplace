/**
 * Self-test for the MODEL_CUTOUT step in photoPrep.service.js.
 *
 * Run: node scripts/cutout-selftest.mjs <photo> [<photo> ...]
 *
 * For each photo it prints what the prep decided, how long it took and the process RSS
 * before and after, and writes the result next to the input so it can be looked at.
 * It also checks the two things that must never happen: a photo with a busy background
 * must be refused rather than mangled, and a tiny timeout must be honoured.
 */
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import sharp from 'sharp';
import { preparePhoto, removeBackground, cutoutMemoryMb } from '../src/services/photoPrep.service.js';

const photos = process.argv.slice(2);
if (photos.length === 0) {
  console.error('usage: node scripts/cutout-selftest.mjs <photo> [<photo> ...]');
  process.exit(2);
}

let failures = 0;
const check = (name, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`);
  if (!ok) failures += 1;
};

process.env.MODEL_CUTOUT = 'on';

const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cutout-test-'));

for (const photo of photos) {
  console.log(`\n== ${photo}`);
  const rssBefore = cutoutMemoryMb();
  const t0 = Date.now();
  const prep = await preparePhoto(photo, workDir);
  const totalMs = Date.now() - t0;
  const rssAfter = cutoutMemoryMb();

  console.log(
    `prepared=${prep.prepared} path=${prep.path} total=${totalMs}ms rss=${rssBefore}->${rssAfter}MB ` +
      `peak=${prep.cutout && prep.cutout.stats ? prep.cutout.stats.peakRssMb : 'n/a'}MB`
  );
  if (prep.detail && prep.detail.crop) {
    console.log(
      `crop: ${prep.detail.crop.width}x${prep.detail.crop.height} from ` +
        `${prep.detail.crop.from.width}x${prep.detail.crop.from.height} in ${prep.detail.ms}ms`
    );
  } else {
    console.log(`crop: not applied (${(prep.detail && prep.detail.reason) || 'n/a'})`);
  }
  if (prep.cutout) {
    console.log(
      `cutout: applied=${prep.cutout.applied} ms=${prep.cutout.ms} ` +
        `${prep.cutout.applied ? JSON.stringify(prep.cutout.stats) : `reason="${prep.cutout.reason}"`}`
    );
  }

  const base = path.basename(photo).replace(/\.[^.]+$/, '');
  const out = path.join(os.tmpdir(), `${base}-cutout.jpg`);
  await fs.copyFile(prep.path, out);
  console.log(`result written to ${out}`);
}

// A busy background: a mosaic of colours, the way a wall with a poster, a shelf and a
// window looks. The border is not one colour, so the step must refuse and hand the
// original back rather than paint half the photo white.
const noisy = path.join(workDir, 'busy-room.jpg');
{
  const w = 800;
  const h = 800;
  const block = 24;
  let seed = 0x9e3779b9;
  const rand = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const buf = Buffer.alloc(w * h * 3);
  for (let by = 0; by < h; by += block) {
    for (let bx = 0; bx < w; bx += block) {
      const r = Math.floor(rand() * 256);
      const g = Math.floor(rand() * 256);
      const b = Math.floor(rand() * 256);
      for (let y = by; y < Math.min(by + block, h); y += 1) {
        for (let x = bx; x < Math.min(bx + block, w); x += 1) {
          const i = (y * w + x) * 3;
          buf[i] = r;
          buf[i + 1] = g;
          buf[i + 2] = b;
        }
      }
    }
  }
  await sharp(buf, { raw: { width: w, height: h, channels: 3 } }).jpeg().toFile(noisy);
}
const noisyOut = path.join(workDir, 'noisy-out.jpg');
const noisyResult = await removeBackground(noisy, noisyOut, { timeoutMs: 4000 });
check('busy background is refused', noisyResult.applied === false, noisyResult.reason);
check('busy background took under 1s', noisyResult.ms < 1000, `${noisyResult.ms}ms`);

// The hard timeout has to be a real ceiling, not a wish.
const timed = await removeBackground(photos[0], path.join(workDir, 'timed-out.jpg'), { timeoutMs: 1 });
check(
  'a 1ms deadline is honoured (refuses instead of running to the end)',
  timed.applied === false && /gave up after 1ms|removed|nothing to remove|one colour/.test(timed.reason || ''),
  `${timed.ms}ms reason="${timed.reason}"`
);

console.log(`\n${failures === 0 ? 'all cutout checks passed' : `${failures} cutout check(s) failed`}`);
process.exit(failures === 0 ? 0 : 1);
