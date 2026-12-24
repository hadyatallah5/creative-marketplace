/**
 * Shrink a finished GLB with Draco, so a high-detail model still loads fast on a phone.
 *
 * Why Draco rather than meshopt: the same file has to work in the page (`<model-viewer>`,
 * which bundles a Draco decoder) and in phone AR. Android's Scene Viewer understands
 * KHR_draco_mesh_compression; it does not understand EXT_meshopt_compression. So Draco is
 * the only compression that survives the AR hop.
 *
 * Texture images are untouched: Draco only compresses geometry, and the baked atlas PNG
 * is already compressed.
 *
 * Every failure path returns the original buffer. A model that loads uncompressed is
 * always better than a product page with no model.
 */
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { draco, prune } from '@gltf-transform/functions';
import draco3d from 'draco3d';

let ioPromise = null;

function getIO() {
  if (!ioPromise) {
    ioPromise = (async () => {
      const [encoderModule, decoderModule] = await Promise.all([
        draco3d.createEncoderModule({}),
        draco3d.createDecoderModule({}),
      ]);
      return new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({
        'draco3d.encoder': encoderModule,
        'draco3d.decoder': decoderModule,
      });
    })().catch((err) => {
      ioPromise = null;
      throw err;
    });
  }
  return ioPromise;
}

/**
 * @param {Buffer} glbBuffer
 * @param {{ label?: string }} [options]
 * @returns {Promise<Buffer>} compressed GLB, or the input when compression is not possible
 */
export async function compressGlb(glbBuffer, { label = 'model' } = {}) {
  if (process.env.GLB_COMPRESSION === 'none') return glbBuffer;
  try {
    const io = await getIO();
    const doc = await io.readBinary(new Uint8Array(glbBuffer));
    await doc.transform(
      prune(),
      draco({
        method: 'edgebreaker',
        // 14-bit positions over the model's bounding box is well under a millimetre on a
        // desk-sized object; normals and UVs stay at Draco's defaults.
        quantizePosition: 14,
        quantizeNormal: 10,
        quantizeTexcoord: 12,
        encodeSpeedOptions: { iterations: 10 },
        decodeSpeedOptions: { iterations: 10 },
      })
    );
    const out = Buffer.from(await io.writeBinary(doc));
    // A tiny or already-compressed file can grow; keep whichever is smaller.
    if (out.length >= glbBuffer.length) return glbBuffer;
    console.log(
      `[glb-compress] ${label}: ${Math.round(glbBuffer.length / 1024)}KB -> ${Math.round(out.length / 1024)}KB`
    );
    return out;
  } catch (err) {
    console.warn(`[glb-compress] ${label}: Draco failed (${err.message}); storing the uncompressed GLB`);
    return glbBuffer;
  }
}
