import { inflateRawSync } from 'node:zlib';
export function parseGlbLite(b) {
  let off = 12, json = null, bin = null;
  while (off < b.length) {
    const clen = b.readUInt32LE(off), ctype = b.readUInt32LE(off + 4);
    const chunk = b.subarray(off + 8, off + 8 + clen);
    if (ctype === 0x4e4f534a) json = JSON.parse(chunk.toString('utf8'));
    if (ctype === 0x004e4942) bin = chunk;
    off += 8 + clen;
  }
  const prims = (json.meshes || []).flatMap((m) => m.primitives || []);
  return {
    json, bin,
    summary: {
      materials: (json.materials || []).map((m) => m.name),
      primitives: prims.length,
      textured: prims.filter((p) => p.material === (json.materials.length - 1)).length,
      hasUv: prims.filter((p) => p.attributes.TEXCOORD_0 !== undefined).length,
      images: (json.images || []).length,
      textures: (json.textures || []).length,
      accessors: (json.accessors || []).length,
      views: (json.bufferViews || []).length,
    },
  };
}
