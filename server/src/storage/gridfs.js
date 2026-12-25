/**
 * File storage in MongoDB GridFS.
 *
 * Free web hosts (Render, Railway, Fly, ...) give a container with an ephemeral disk:
 * anything written to server/uploads disappears on redeploy or restart. Product images
 * and generated GLBs therefore live in the same MongoDB the app already needs.
 *
 * Files are addressed by filename and served at the same URL shape as before
 * (`/uploads/<filename>`), so the frontend and the stored product fields are unchanged.
 */
import path from 'node:path';
import { createHash } from 'node:crypto';
import mongoose from 'mongoose';
import { GridFSBucket } from 'mongodb';

const BUCKET_NAME = 'uploads';
let bucket = null;

function getBucket() {
  if (!mongoose.connection.db) throw new Error('MongoDB is not connected');
  if (!bucket) bucket = new GridFSBucket(mongoose.connection.db, { bucketName: BUCKET_NAME });
  return bucket;
}

/** Call after reconnecting so the cached bucket does not outlive its connection. */
export function resetBucket() {
  bucket = null;
}

export function uniqueFilename(originalName = '') {
  const ext = path.extname(originalName).toLowerCase().slice(0, 10);
  return `${Date.now()}-${Math.round(Math.random() * 1e9)}${ext}`;
}

/** Save a Buffer and return its GridFS filename. */
export function saveBuffer(buffer, { filename, contentType }) {
  return new Promise((resolve, reject) => {
    const upload = getBucket().openUploadStream(filename, {
      contentType: contentType || 'application/octet-stream',
      metadata: { contentType: contentType || 'application/octet-stream' },
    });
    upload.once('error', reject);
    upload.once('finish', () => resolve({ filename, id: upload.id }));
    upload.end(buffer);
  });
}

export function findFileByName(filename) {
  return getBucket()
    .find({ filename }, { sort: { uploadDate: -1 }, limit: 1 })
    .next();
}

export function openDownloadStreamByName(filename) {
  return getBucket().openDownloadStreamByName(filename);
}

/**
 * Remove older revisions of a filename, keeping the revision just written.
 * Used when a file is rewritten in place: saving first and deleting after means a failed
 * write can never leave the product with no file at all.
 */
export async function deleteOlderRevisions(filename, keepId) {
  const cursor = getBucket().find({ filename });
  for await (const file of cursor) {
    if (keepId && String(file._id) === String(keepId)) continue;
    await getBucket().delete(file._id).catch(() => {});
  }
}

/**
 * Save a 3D model under a name that changes with its content.
 *
 * A model used to be replaced in place under `<productId>.glb`. Every rebuild therefore
 * served the same URL, and a browser - or a phone that had already loaded it - could keep
 * showing the previous model after a rebuild. A short content hash makes each build its own
 * file, so a stale copy cannot survive, and the older files are dropped afterwards.
 *
 * @returns {Promise<{filename: string, hash: string}>}
 */
export async function saveModelVersioned(buffer, { productId, contentType = 'model/gltf-binary' } = {}) {
  const hash = createHash('sha256').update(buffer).digest('hex').slice(0, 10);
  const filename = `${productId}-${hash}.glb`;
  await saveBuffer(buffer, { filename, contentType });

  // Drop this product's previous models: both the older hashed names and the legacy
  // unversioned one.
  const keep = new Set([filename]);
  const pattern = new RegExp(`^${productId}(-[0-9a-f]{6,})?\\.glb$`);
  const cursor = getBucket().find({ filename: pattern });
  for await (const file of cursor) {
    if (keep.has(file.filename)) continue;
    await getBucket().delete(file._id).catch(() => {});
  }
  return { filename, hash };
}

/** Remove every revision stored under this filename (used when a model is replaced). */
export async function deleteByName(filename) {
  const cursor = getBucket().find({ filename });
  for await (const file of cursor) {
    await getBucket().delete(file._id).catch(() => {});
  }
}
