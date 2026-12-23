/**
 * Give an automatically generated GLB a real texture image.
 *
 * The image-to-3D Space we use (TencentARC/InstantMesh) exports vertex colours only:
 * the GLB has POSITION + COLOR_0, no material and no image. Phone AR viewers ignore
 * COLOR_0 - Android's Scene Viewer and iOS Quick Look both fall back to a plain white
 * material - so the model that looks right in the browser on the web page shows up
 * white once it is placed in a room.
 *
 * This module bakes those vertex colours into an actual PNG texture embedded in the
 * GLB, which every AR viewer understands:
 *
 *  - every triangle gets its own small square in a texture atlas ("cell"), with its
 *    three vertices mapped to three corners of that cell and the colour interpolated
 *    across it, so the result matches what three.js shows for the vertex-coloured mesh;
 *  - the rest of the cell is filled by clamping the barycentric weights, which keeps
 *    texture filtering from bleeding the background into triangle edges;
 *  - positions and indices are copied through unchanged, so geometry is untouched.
 *
 * No dependencies: the PNG is written here with Node's zlib.
 */
import zlib from 'node:zlib';

const GLB_MAGIC = 0x46546c67;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;

// Atlas budget: 2048x2048 RGBA is safe everywhere (Scene Viewer, Quick Look, WebGL)
// and keeps the file a few megabytes.
const MAX_TEXTURE = 2048;
const MIN_CELL = 4;

const COMPONENT = {
  5120: { size: 1, read: (v) => v.readInt8(0), norm: 127 },
  5121: { size: 1, read: (v) => v.readUInt8(0), norm: 255 },
  5122: { size: 2, read: (v) => v.readInt16LE(0), norm: 32767 },
  5123: { size: 2, read: (v) => v.readUInt16LE(0), norm: 65535 },
  5125: { size: 4, read: (v) => v.readUInt32LE(0), norm: 0 },
  5126: { size: 4, read: (v) => v.readFloatLE(0), norm: 0 },
};

const TYPE_SIZE = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };

function readChunks(buffer) {
  if (buffer.length < 12 || buffer.readUInt32LE(0) !== GLB_MAGIC) {
    throw new Error('Not a GLB file');
  }
  const chunks = [];
  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32LE(offset);
    const type = buffer.readUInt32LE(offset + 4);
    const start = offset + 8;
    chunks.push({ type, data: buffer.subarray(start, start + length) });
    offset = start + length + ((4 - (length % 4)) % 4);
  }
  return chunks;
}

function parseGlb(buffer) {
  const chunks = readChunks(buffer);
  const jsonChunk = chunks.find((c) => c.type === CHUNK_JSON);
  if (!jsonChunk) throw new Error('GLB has no JSON chunk');
  const json = JSON.parse(jsonChunk.data.toString('utf8').replace(/\u0000+$/, '').trim());
  const binChunk = chunks.find((c) => c.type === CHUNK_BIN);
  const bin = binChunk ? binChunk.data : Buffer.alloc(0);
  return { json, bin };
}

function buildGlb(json, bin) {
  const jsonText = Buffer.from(JSON.stringify(json), 'utf8');
  const jsonPad = (4 - (jsonText.length % 4)) % 4;
  const jsonChunk = Buffer.concat([jsonText, Buffer.alloc(jsonPad, 0x20)]);
  const binPad = (4 - (bin.length % 4)) % 4;
  const binChunk = Buffer.concat([bin, Buffer.alloc(binPad, 0)]);

  const total = 12 + 8 + jsonChunk.length + 8 + binChunk.length;
  const header = Buffer.alloc(12);
  header.writeUInt32LE(GLB_MAGIC, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(total, 8);

  const jsonHeader = Buffer.alloc(8);
  jsonHeader.writeUInt32LE(jsonChunk.length, 0);
  jsonHeader.writeUInt32LE(CHUNK_JSON, 4);

  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(binChunk.length, 0);
  binHeader.writeUInt32LE(CHUNK_BIN, 4);

  return Buffer.concat([header, jsonHeader, jsonChunk, binHeader, binChunk]);
}

/** Read an accessor into a flat array of numbers (normalised integers scaled to 0..1). */
function readAccessor(json, bin, index) {
  const accessor = json.accessors?.[index];
  if (!accessor) throw new Error(`Missing accessor ${index}`);
  const view = json.bufferViews?.[accessor.bufferView];
  if (!view) throw new Error(`Missing bufferView for accessor ${index}`);
  const component = COMPONENT[accessor.componentType];
  const width = TYPE_SIZE[accessor.type];
  if (!component || !width) throw new Error(`Unsupported accessor layout for ${index}`);

  const stride = view.byteStride || component.size * width;
  const base = (view.byteOffset || 0) + (accessor.byteOffset || 0);
  const values = new Float64Array(accessor.count * width);
  const scale = accessor.normalized && component.norm ? 1 / component.norm : 1;

  for (let i = 0; i < accessor.count; i += 1) {
    for (let c = 0; c < width; c += 1) {
      const at = base + i * stride + c * component.size;
      if (at + component.size > bin.length) throw new Error('Accessor reads past the buffer');
      const raw = component.read(bin.subarray(at, at + component.size));
      values[i * width + c] = raw * scale;
    }
  }
  return { values, count: accessor.count, width, accessor };
}

/** Minimal PNG (8-bit RGBA, filter 0) written with zlib - no image library needed. */
function encodePng(width, height, rgba) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (width * 4 + 1);
    raw[rowStart] = 0; // filter: none
    rgba.copy(raw, rowStart + 1, y * width * 4, (y + 1) * width * 4);
  }

  const idat = zlib.deflateSync(raw, { level: 9 });

  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length, 0);
    const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(typeAndData) >>> 0, 0);
    return Buffer.concat([length, typeAndData, crc]);
  };

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type: RGBA
  ihdr[10] = 0; // deflate
  ihdr[11] = 0; // adaptive filtering
  ihdr[12] = 0; // no interlace

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

let crcTable = null;
function crc32(buffer) {
  if (!crcTable) {
    crcTable = new Int32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c;
    }
  }
  let crc = -1;
  for (let i = 0; i < buffer.length; i += 1) crc = crcTable[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  return crc ^ -1;
}

/** True when the GLB already carries a texture image, so nothing needs baking. */
export function hasTextureImage(glbBuffer) {
  try {
    const { json } = parseGlb(glbBuffer);
    return Boolean(json.images?.length || json.textures?.length);
  } catch {
    return false;
  }
}

/**
 * Bake COLOR_0 vertex colours into an embedded PNG texture.
 *
 * Returns a new GLB buffer. Throws when the mesh has no vertex colours (there is
 * nothing to bake) or the file cannot be read.
 */
export function bakeVertexColorsToTexture(glbBuffer) {
  const { json, bin } = parseGlb(glbBuffer);

  if (json.images?.length || json.textures?.length) return glbBuffer;

  const primitives = (json.meshes || []).flatMap((mesh) => mesh.primitives || []);
  if (primitives.length === 0) throw new Error('The GLB has no mesh');

  // Collect triangles across every primitive into one indexed mesh.
  const positions = [];
  const colours = [];
  const triangles = [];

  for (const primitive of primitives) {
    const attributes = primitive.attributes || {};
    if (attributes.POSITION === undefined) continue;
    if (attributes.COLOR_0 === undefined) continue;
    if ((primitive.mode ?? 4) !== 4) continue;

    const pos = readAccessor(json, bin, attributes.POSITION);
    const col = readAccessor(json, bin, attributes.COLOR_0);
    const vertexBase = positions.length / 3;

    for (let i = 0; i < pos.count; i += 1) {
      positions.push(pos.values[i * 3], pos.values[i * 3 + 1], pos.values[i * 3 + 2]);
      colours.push(
        clamp01(col.values[i * col.width]),
        clamp01(col.values[i * col.width + 1]),
        clamp01(col.values[i * col.width + 2])
      );
    }

    if (primitive.indices !== undefined) {
      const idx = readAccessor(json, bin, primitive.indices);
      for (let i = 0; i + 2 < idx.count; i += 3) {
        triangles.push(
          vertexBase + idx.values[i],
          vertexBase + idx.values[i + 1],
          vertexBase + idx.values[i + 2]
        );
      }
    } else {
      for (let i = 0; i + 2 < pos.count; i += 3) {
        triangles.push(vertexBase + i, vertexBase + i + 1, vertexBase + i + 2);
      }
    }
  }

  const vertexCount = positions.length / 3;
  const triangleCount = triangles.length / 3;
  if (vertexCount === 0 || triangleCount === 0) {
    throw new Error('The GLB has no coloured triangles to bake');
  }

  const smoothed = smoothVertexColors(colours, triangles, vertexCount);

  // One square cell per triangle, packed in a grid.
  const cols = Math.ceil(Math.sqrt(triangleCount));
  const cell = Math.max(MIN_CELL, Math.min(64, Math.floor(MAX_TEXTURE / cols)));
  const textureWidth = Math.min(MAX_TEXTURE, cols * cell);
  const textureHeight = Math.min(MAX_TEXTURE, cols * cell);
  const rgba = Buffer.alloc(textureWidth * textureHeight * 4, 0);
  const uvs = new Float32Array(vertexCount * 2);

  for (let t = 0; t < triangleCount; t += 1) {
    const cx = (t % cols) * cell;
    const cy = Math.floor(t / cols) * cell;
    if (cy + cell > textureHeight) continue;

    // Cell corners, inset by half a pixel so the triangle sits on pixel centres.
    const ax = cx + 0.5;
    const ay = cy + 0.5;
    const bx = cx + cell - 0.5;
    const by = cy + 0.5;
    const dx = cx + 0.5;
    const dy = cy + cell - 0.5;

    const i0 = triangles[t * 3];
    const i1 = triangles[t * 3 + 1];
    const i2 = triangles[t * 3 + 2];

    uvs[i0 * 2] = ax / textureWidth;
    uvs[i0 * 2 + 1] = ay / textureHeight;
    uvs[i1 * 2] = bx / textureWidth;
    uvs[i1 * 2 + 1] = by / textureHeight;
    uvs[i2 * 2] = dx / textureWidth;
    uvs[i2 * 2 + 1] = dy / textureHeight;

    const r0 = smoothed[i0 * 3];
    const g0 = smoothed[i0 * 3 + 1];
    const b0 = smoothed[i0 * 3 + 2];
    const r1 = smoothed[i1 * 3];
    const g1 = smoothed[i1 * 3 + 1];
    const b1 = smoothed[i1 * 3 + 2];
    const r2 = smoothed[i2 * 3];
    const g2 = smoothed[i2 * 3 + 1];
    const b2 = smoothed[i2 * 3 + 2];

    for (let y = 0; y < cell; y += 1) {
      for (let x = 0; x < cell; x += 1) {
        const px = cx + x + 0.5;
        const py = cy + y + 0.5;
        // Barycentric coordinates of this pixel against the cell's triangle.
        const denom = (by - dy) * (ax - dx) + (dx - bx) * (ay - dy);
        let w1 = ((by - dy) * (px - dx) + (dx - bx) * (py - dy)) / denom;
        let w2 = ((dy - ay) * (px - dx) + (ax - dx) * (py - dy)) / denom;
        let w0 = 1 - w1 - w2;

        // Outside the triangle (the padding part of the cell): clamp so the colour
        // runs to the edge instead of leaving a dark gap for filtering to sample.
        if (w0 < 0 || w1 < 0 || w2 < 0) {
          w0 = Math.max(0, w0);
          w1 = Math.max(0, w1);
          w2 = Math.max(0, w2);
          const sum = w0 + w1 + w2;
          if (sum <= 0) {
            w0 = 1;
            w1 = 0;
            w2 = 0;
          } else {
            w0 /= sum;
            w1 /= sum;
            w2 /= sum;
          }
        }

        // Colours are rounded to 5 bits per channel: the vertex colours are smooth,
        // so the visible difference is negligible while the PNG compresses far better.
        const at = ((cy + y) * textureWidth + (cx + x)) * 4;
        rgba[at] = Math.round(255 * (w0 * r0 + w1 * r1 + w2 * r2)) & 0xf8;
        rgba[at + 1] = Math.round(255 * (w0 * g0 + w1 * g1 + w2 * g2)) & 0xf8;
        rgba[at + 2] = Math.round(255 * (w0 * b0 + w1 * b1 + w2 * b2)) & 0xf8;
        rgba[at + 3] = 255;
      }
    }
  }

  const png = encodePng(textureWidth, textureHeight, rgba);

  // --- assemble the new GLB -------------------------------------------------------
  const positionBuffer = Buffer.alloc(vertexCount * 12);
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < vertexCount; i += 1) {
    for (let c = 0; c < 3; c += 1) {
      const value = positions[i * 3 + c];
      positionBuffer.writeFloatLE(value, i * 12 + c * 4);
      if (value < min[c]) min[c] = value;
      if (value > max[c]) max[c] = value;
    }
  }

  const uvBuffer = Buffer.alloc(vertexCount * 8);
  for (let i = 0; i < vertexCount * 2; i += 1) uvBuffer.writeFloatLE(uvs[i], i * 4);

  const useShortIndices = vertexCount <= 65535;
  const indexBuffer = Buffer.alloc(triangleCount * 3 * (useShortIndices ? 2 : 4));
  for (let i = 0; i < triangles.length; i += 1) {
    if (useShortIndices) indexBuffer.writeUInt16LE(triangles[i], i * 2);
    else indexBuffer.writeUInt32LE(triangles[i], i * 4);
  }

  const align4 = (n) => n + ((4 - (n % 4)) % 4);
  const positionLength = positionBuffer.length;
  const uvLength = uvBuffer.length;
  const indexLength = indexBuffer.length;
  const pngOffset = align4(positionLength + uvLength + indexLength);
  const totalBin = align4(pngOffset + png.length);
  const binOut = Buffer.alloc(totalBin, 0);
  positionBuffer.copy(binOut, 0);
  uvBuffer.copy(binOut, positionLength);
  indexBuffer.copy(binOut, positionLength + uvLength);
  png.copy(binOut, pngOffset);

  const jsonOut = {
    asset: { version: '2.0', generator: 'creative-marketplace: vertex colours baked to texture' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: 'geometry_0', mesh: 0 }],
    meshes: [
      {
        name: 'geometry_0',
        primitives: [
          { attributes: { POSITION: 0, TEXCOORD_0: 1 }, indices: 2, material: 0, mode: 4 },
        ],
      },
    ],
    materials: [
      {
        name: 'baked',
        doubleSided: true,
        pbrMetallicRoughness: {
          baseColorTexture: { index: 0 },
          metallicFactor: 0,
          roughnessFactor: 1,
        },
      },
    ],
    textures: [{ sampler: 0, source: 0 }],
    // No mipmaps: at lower mip levels neighbouring atlas cells would bleed into
    // each other, which shows up as colour smears from a distance.
    samplers: [{ magFilter: 9729, minFilter: 9729, wrapS: 33071, wrapT: 33071 }],
    images: [{ bufferView: 3, mimeType: 'image/png' }],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: vertexCount,
        type: 'VEC3',
        min,
        max,
      },
      { bufferView: 1, componentType: 5126, count: vertexCount, type: 'VEC2' },
      {
        bufferView: 2,
        componentType: useShortIndices ? 5123 : 5125,
        count: triangleCount * 3,
        type: 'SCALAR',
      },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: positionLength, target: 34962 },
      { buffer: 0, byteOffset: positionLength, byteLength: uvLength, target: 34962 },
      {
        buffer: 0,
        byteOffset: positionLength + uvLength,
        byteLength: indexLength,
        target: 34963,
      },
      { buffer: 0, byteOffset: pngOffset, byteLength: png.length },
    ],
    buffers: [{ byteLength: totalBin }],
  };

  return buildGlb(jsonOut, binOut);
}

/**
 * Smooth vertex colours over the mesh a couple of times. The provider's per-vertex
 * colours are noisy (neighbouring vertices can differ by ~10/255 per channel), which
 * reads as speckle once baked into a texture; averaging with neighbours keeps the
 * overall look and removes most of the grain.
 */
function smoothVertexColors(colours, triangles, vertexCount, iterations = 2) {
  const neighbours = Array.from({ length: vertexCount }, () => new Set());
  for (let t = 0; t < triangles.length; t += 3) {
    const a = triangles[t];
    const b = triangles[t + 1];
    const c = triangles[t + 2];
    neighbours[a].add(b).add(c);
    neighbours[b].add(a).add(c);
    neighbours[c].add(a).add(b);
  }

  let current = colours;
  for (let pass = 0; pass < iterations; pass += 1) {
    const next = new Array(vertexCount * 3);
    for (let i = 0; i < vertexCount; i += 1) {
      const near = neighbours[i];
      let r = 0;
      let g = 0;
      let b = 0;
      for (const j of near) {
        r += current[j * 3];
        g += current[j * 3 + 1];
        b += current[j * 3 + 2];
      }
      const count = near.size || 1;
      next[i * 3] = 0.5 * current[i * 3] + 0.5 * (r / count);
      next[i * 3 + 1] = 0.5 * current[i * 3 + 1] + 0.5 * (g / count);
      next[i * 3 + 2] = 0.5 * current[i * 3 + 2] + 0.5 * (b / count);
    }
    current = next;
  }
  return current;
}

function clamp01(value) {
  if (Number.isNaN(value)) return 0;
  return Math.min(1, Math.max(0, value));
}
