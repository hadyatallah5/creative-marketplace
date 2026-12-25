/**
 * WebP textures in a GLB, made safe for phone viewers.
 *
 * TRELLIS.2 exports its texture as WebP behind `EXT_texture_webp`. Chrome decodes that, so
 * the model looks right in a desktop preview and on the product page in Chrome; the AR
 * viewers that actually draw the model on a phone (Scene Viewer, Quick Look, and the
 * model-viewer AR path) are less forgiving and show an untextured white shell. A GLB whose
 * images are PNG or JPEG has no such question, so every WebP image is re-encoded here
 * before the file goes anywhere else.
 *
 * JPEG for photographs without transparency, PNG when there is an alpha channel to keep.
 * Nothing else about the file changes: geometry, materials and the texture coordinates stay
 * exactly as the provider wrote them.
 */
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import sharp from 'sharp';

const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);

const WEBP_EXTENSION = 'EXT_texture_webp';

/**
 * Re-encode every WebP texture in a GLB as PNG or JPEG.
 *
 * @param {Buffer} glbBuffer
 * @returns {Promise<{ glb: Buffer, converted: number }>} the same buffer when nothing was WebP
 */
export async function transcodeWebpTextures(glbBuffer, { label = 'model' } = {}) {
  let document;
  try {
    document = await io.readBinary(new Uint8Array(glbBuffer));
  } catch (err) {
    // Not readable as glTF: hand back the original rather than losing the model.
    console.warn(`[glb-webp] ${label}: could not read the GLB (${err.message}); leaving it alone`);
    return { glb: glbBuffer, converted: 0 };
  }

  const root = document.getRoot();
  let converted = 0;

  for (const texture of root.listTextures()) {
    const mimeType = (texture.getMimeType() || '').toLowerCase();
    if (!mimeType.includes('webp')) continue;
    const image = texture.getImage();
    if (!image || image.byteLength === 0) continue;
    try {
      const input = sharp(Buffer.from(image), { failOn: 'none' });
      const meta = await input.metadata();
      const hasAlpha = Boolean(meta.hasAlpha);
      const output = hasAlpha
        ? await input.png({ compressionLevel: 9 }).toBuffer()
        : await input.jpeg({ quality: 92, mozjpeg: true }).toBuffer();
      texture.setImage(new Uint8Array(output));
      texture.setMimeType(hasAlpha ? 'image/png' : 'image/jpeg');
      converted += 1;
    } catch (err) {
      console.warn(`[glb-webp] ${label}: could not decode one WebP texture (${err.message})`);
    }
  }

  // The extension asks the viewer for WebP support. With the images re-encoded there is
  // nothing left for it to point at, and a viewer that reads it may still go looking.
  let droppedExtension = false;
  for (const extension of root.listExtensionsUsed()) {
    if (extension.extensionName === WEBP_EXTENSION) {
      extension.dispose();
      droppedExtension = true;
    }
  }

  // A WebP payload that only the extension pointed at is now unreferenced: drop it, and
  // nothing else. The rest of the file - geometry, materials, the other textures - is left
  // exactly as the provider wrote it.
  for (const texture of root.listTextures()) {
    const parents = texture.listParents().filter((parent) => parent.propertyType !== 'Root');
    if (parents.length === 0) texture.dispose();
  }

  if (converted === 0 && !droppedExtension) return { glb: glbBuffer, converted: 0 };

  const glb = Buffer.from(await io.writeBinary(document));
  return { glb, converted };
}

/** True when a GLB still carries WebP images or asks for WebP support. */
export async function hasWebpTextures(glbBuffer) {
  try {
    const document = await io.readBinary(new Uint8Array(glbBuffer));
    const root = document.getRoot();
    if (root.listExtensionsUsed().some((e) => e.extensionName === WEBP_EXTENSION)) return true;
    return root.listTextures().some((t) => (t.getMimeType() || '').toLowerCase().includes('webp'));
  } catch {
    return false;
  }
}
