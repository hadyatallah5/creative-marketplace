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
 *  - the mesh is re-emitted with one vertex per triangle corner, so every triangle can
 *    own its own UVs. (Sharing the original vertices across triangles does not work:
 *    a vertex belongs to several triangles and can only hold one UV pair, so all but
 *    the last triangle writing it end up sampling somebody else's texels - that is
 *    what turns a smooth model into coloured noise.)
 *  - each triangle gets a square cell in an atlas and its three corners map to three
 *    corners of that cell, so the colour is interpolated across the whole triangle;
 *  - the rest of the cell is filled by clamping the barycentric weights, which keeps
 *    texture filtering from bleeding the background into triangle edges;
 *  - cells are packed in colour order, so the mip levels a viewer builds average
 *    similar colours instead of a random mix;
 *  - smooth vertex normals are written out, so the surface shades as one object
 *    instead of a faceted shell.
 *
 * No dependencies: the PNG is written here with Node's zlib.
 */
import zlib from 'node:zlib';

const GLB_MAGIC = 0x46546c67;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;

// Atlas budget. 1024 keeps 4x4 texels per triangle at 60k triangles, which rendered
// within 1% of the provider's own vertex colours in testing and adds ~1.2 MB to the
// GLB. 2048 measured the same and adds ~2.9 MB; 4096 costs ~7 MB for no visible gain
// at this mesh density.
const DEFAULT_TEXTURE = 1024;
const MIN_CELL = 4;
const MAX_CELL = 64;
const MAX_TEXTURE = 4096;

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

/**
 * Minimal PNG writer (8-bit RGB) with zlib - no image library needed.
 *
 * Every row uses the Paeth filter, which predicts a pixel from its left, upper and
 * upper-left neighbours. An atlas is mostly smooth gradients, so this shrinks the
 * file several times over unfiltered rows while staying a single pass over the pixels.
 */
function encodePng(width, height, rgb) {
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  const zero = Buffer.alloc(stride);

  for (let y = 0; y < height; y += 1) {
    const row = y * stride;
    const prev = y === 0 ? zero : rgb.subarray((y - 1) * stride, y * stride);
    const cur = rgb.subarray(row, row + stride);
    const out = row + y; // destination row starts after one filter byte per row
    raw[out] = 4; // Paeth
    for (let x = 0; x < stride; x += 1) {
      const a = x >= 3 ? cur[x - 3] : 0;
      const b = prev[x];
      const c = x >= 3 ? prev[x - 3] : 0;
      const p = a + b - c;
      const pa = p > a ? p - a : a - p;
      const pb = p > b ? p - b : b - p;
      const pc = p > c ? p - c : c - p;
      const predictor = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      raw[out + 1 + x] = (cur[x] - predictor) & 0xff;
    }
  }

  const idat = zlib.deflateSync(raw, { level: 6, memLevel: 9 });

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
  ihdr[9] = 2; // colour type: RGB (no alpha is used by the atlas)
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
 * Read every coloured triangle of the GLB into one flat list.
 * Positions, colours, and triangle indices all point at the same welded vertex list,
 * so adjacency (for smoothing and normals) is available before the vertices get
 * duplicated per triangle corner.
 */
function readColouredMesh(json, bin) {
  const positions = [];
  const colours = [];
  const triangles = [];
  const weld = new Map();

  const key = (x, y, z) => `${Math.round(x * 1e5)},${Math.round(y * 1e5)},${Math.round(z * 1e5)}`;

  for (const mesh of json.meshes || []) {
    for (const primitive of mesh.primitives || []) {
      const attributes = primitive.attributes || {};
      if (attributes.POSITION === undefined) continue;
      if (attributes.COLOR_0 === undefined) continue;
      if ((primitive.mode ?? 4) !== 4) continue;

      const pos = readAccessor(json, bin, attributes.POSITION);
      const col = readAccessor(json, bin, attributes.COLOR_0);
      const local = new Int32Array(pos.count);

      for (let i = 0; i < pos.count; i += 1) {
        const x = pos.values[i * 3];
        const y = pos.values[i * 3 + 1];
        const z = pos.values[i * 3 + 2];
        const k = key(x, y, z);
        let at = weld.get(k);
        if (at === undefined) {
          at = positions.length / 3;
          weld.set(k, at);
          positions.push(x, y, z);
          colours.push(
            clamp01(col.values[i * col.width]),
            clamp01(col.values[i * col.width + 1]),
            clamp01(col.values[i * col.width + 2])
          );
        }
        local[i] = at;
      }

      const pushTriangle = (a, b, c) => {
        const ia = local[a];
        const ib = local[b];
        const ic = local[c];
        if (ia === ib || ib === ic || ia === ic) return;
        triangles.push(ia, ib, ic);
      };

      if (primitive.indices !== undefined) {
        const idx = readAccessor(json, bin, primitive.indices);
        for (let i = 0; i + 2 < idx.count; i += 3) pushTriangle(idx.values[i], idx.values[i + 1], idx.values[i + 2]);
      } else {
        for (let i = 0; i + 2 < pos.count; i += 3) pushTriangle(i, i + 1, i + 2);
      }
    }
  }

  return {
    positions: Float64Array.from(positions),
    colours: Float64Array.from(colours),
    triangles: Uint32Array.from(triangles),
  };
}

/** Vertex adjacency, built once and reused for smoothing and normals. */
function buildAdjacency(vertexCount, triangles) {
  const start = new Uint32Array(vertexCount + 1);
  for (let i = 0; i < triangles.length; i += 1) start[triangles[i] + 1] += 1;
  for (let i = 0; i < vertexCount; i += 1) start[i + 1] += start[i];
  const fill = start.slice(0, vertexCount);
  const neighbours = new Uint32Array(triangles.length);
  for (let i = 0; i < triangles.length; i += 1) {
    const v = triangles[i];
    neighbours[fill[v]] = v;
    fill[v] += 1;
  }
  // Each triangle contributed itself once per corner; drop the self-reference.
  const list = [];
  const counts = new Uint32Array(vertexCount);
  for (let v = 0; v < vertexCount; v += 1) {
    const from = start[v];
    const to = start[v + 1];
    const seen = new Set();
    for (let i = from; i < to; i += 1) if (neighbours[i] !== v) seen.add(neighbours[i]);
    counts[v] = seen.size;
    for (const n of seen) list.push(n);
  }
  const offsets = new Uint32Array(vertexCount + 1);
  for (let v = 0; v < vertexCount; v += 1) offsets[v + 1] = offsets[v] + counts[v];
  return { offsets, list: Uint32Array.from(list) };
}

/**
 * Laplacian smoothing of the vertex colours over the mesh adjacency.
 *
 * The provider's colours carry per-vertex noise from its multi-view bake; a few
 * passes average that out along the surface without blurring across the mesh the way
 * a texture-space blur would.
 */
function smoothColours(colours, adjacency, passes, lambda) {
  const vertexCount = colours.length / 3;
  let current = Float64Array.from(colours);
  let next = new Float64Array(colours.length);
  for (let pass = 0; pass < passes; pass += 1) {
    for (let v = 0; v < vertexCount; v += 1) {
      const from = adjacency.offsets[v];
      const to = adjacency.offsets[v + 1];
      const n = to - from;
      if (n === 0) {
        next[v * 3] = current[v * 3];
        next[v * 3 + 1] = current[v * 3 + 1];
        next[v * 3 + 2] = current[v * 3 + 2];
        continue;
      }
      let r = 0;
      let g = 0;
      let b = 0;
      for (let i = from; i < to; i += 1) {
        const nb = adjacency.list[i] * 3;
        r += current[nb];
        g += current[nb + 1];
        b += current[nb + 2];
      }
      next[v * 3] = current[v * 3] * (1 - lambda) + (r / n) * lambda;
      next[v * 3 + 1] = current[v * 3 + 1] * (1 - lambda) + (g / n) * lambda;
      next[v * 3 + 2] = current[v * 3 + 2] * (1 - lambda) + (b / n) * lambda;
    }
    const swap = current;
    current = next;
    next = swap;
  }
  return current;
}

/** Area-weighted smooth normals over the welded topology. */
function computeNormals(positions, triangles) {
  const vertexCount = positions.length / 3;
  const normals = new Float64Array(positions.length);
  for (let t = 0; t < triangles.length; t += 3) {
    const a = triangles[t] * 3;
    const b = triangles[t + 1] * 3;
    const c = triangles[t + 2] * 3;
    const abx = positions[b] - positions[a];
    const aby = positions[b + 1] - positions[a + 1];
    const abz = positions[b + 2] - positions[a + 2];
    const acx = positions[c] - positions[a];
    const acy = positions[c + 1] - positions[a + 1];
    const acz = positions[c + 2] - positions[a + 2];
    // Cross product magnitude is twice the triangle area, so this is area-weighted.
    const nx = aby * acz - abz * acy;
    const ny = abz * acx - abx * acz;
    const nz = abx * acy - aby * acx;
    for (const v of [a, b, c]) {
      normals[v] += nx;
      normals[v + 1] += ny;
      normals[v + 2] += nz;
    }
  }
  for (let v = 0; v < vertexCount; v += 1) {
    const x = normals[v * 3];
    const y = normals[v * 3 + 1];
    const z = normals[v * 3 + 2];
    const len = Math.hypot(x, y, z) || 1;
    normals[v * 3] = x / len;
    normals[v * 3 + 1] = y / len;
    normals[v * 3 + 2] = z / len;
  }
  return normals;
}

/** Morton-ordered colour key, so neighbouring atlas cells hold similar colours. */
function colourOrderKey(colours, triangles) {
  const keys = new Float64Array(triangles.length / 3);
  for (let t = 0; t < keys.length; t += 1) {
    const a = triangles[t * 3] * 3;
    const b = triangles[t * 3 + 1] * 3;
    const c = triangles[t * 3 + 2] * 3;
    const r = (colours[a] + colours[b] + colours[c]) / 3;
    const g = (colours[a + 1] + colours[b + 1] + colours[c + 1]) / 3;
    const bl = (colours[a + 2] + colours[b + 2] + colours[c + 2]) / 3;
    // 4 bits per channel is enough to group similar colours; the order only affects
    // how gracefully the viewer's mip levels average neighbouring cells.
    const qr = Math.min(15, Math.floor(r * 16));
    const qg = Math.min(15, Math.floor(g * 16));
    const qb = Math.min(15, Math.floor(bl * 16));
    keys[t] = morton3(qr, qg, qb);
  }
  return keys;
}

function morton3(x, y, z) {
  let result = 0;
  for (let bit = 0; bit < 4; bit += 1) {
    result |= ((x >> bit) & 1) << (3 * bit);
    result |= ((y >> bit) & 1) << (3 * bit + 1);
    result |= ((z >> bit) & 1) << (3 * bit + 2);
  }
  return result;
}

/**
 * Cluster-decimate a welded coloured mesh.
 *
 * InstantMesh returns marching-cubes output at 100k-120k triangles. Baking that into a
 * texture needs one vertex per triangle corner, so the GLB grows from 2 MB to 13 MB -
 * slow on a phone and pointless for a product shot. Vertices are snapped to a regular
 * grid, each occupied cell becomes one vertex (averaged position and colour), and
 * triangles that collapse are dropped. The silhouette survives; the file shrinks 3-4x.
 */
function decimateMesh(mesh, targetTriangles) {
  const { positions, colours, triangles } = mesh;
  const current = triangles.length / 3;
  if (!targetTriangles || current <= targetTriangles) return mesh;

  const n = positions.length / 3;
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < n; i += 1) {
    for (let c = 0; c < 3; c += 1) {
      const v = positions[i * 3 + c];
      if (v < min[c]) min[c] = v;
      if (v > max[c]) max[c] = v;
    }
  }
  const maxDim = Math.max(max[0] - min[0], max[1] - min[1], max[2] - min[2]) || 1;
  // Triangles per occupied cell average about two, hence the 2x on the target.
  const grid = Math.max(8, Math.round(Math.cbrt(targetTriangles * 2) * 2.2));
  const cell = maxDim / grid;

  const seen = new Map();
  const cluster = new Int32Array(n);
  const sums = [];
  for (let i = 0; i < n; i += 1) {
    const gx = Math.floor((positions[i * 3] - min[0]) / cell);
    const gy = Math.floor((positions[i * 3 + 1] - min[1]) / cell);
    const gz = Math.floor((positions[i * 3 + 2] - min[2]) / cell);
    const key = `${gx},${gy},${gz}`;
    let at = seen.get(key);
    if (at === undefined) {
      at = sums.length / 7;
      seen.set(key, at);
      sums.push(0, 0, 0, 0, 0, 0, 0);
    }
    cluster[i] = at;
    sums[at * 7] += positions[i * 3];
    sums[at * 7 + 1] += positions[i * 3 + 1];
    sums[at * 7 + 2] += positions[i * 3 + 2];
    sums[at * 7 + 3] += colours[i * 3];
    sums[at * 7 + 4] += colours[i * 3 + 1];
    sums[at * 7 + 5] += colours[i * 3 + 2];
    sums[at * 7 + 6] += 1;
  }

  const count = sums.length / 7;
  const outPositions = new Float64Array(count * 3);
  const outColours = new Float64Array(count * 3);
  for (let i = 0; i < count; i += 1) {
    const k = sums[i * 7 + 6] || 1;
    for (let c = 0; c < 3; c += 1) {
      outPositions[i * 3 + c] = sums[i * 7 + c] / k;
      outColours[i * 3 + c] = sums[i * 7 + 3 + c] / k;
    }
  }

  const outTriangles = [];
  for (let t = 0; t < current; t += 1) {
    const a = cluster[triangles[t * 3]];
    const b = cluster[triangles[t * 3 + 1]];
    const c = cluster[triangles[t * 3 + 2]];
    if (a === b || b === c || a === c) continue;
    outTriangles.push(a, b, c);
  }
  return {
    positions: outPositions,
    colours: outColours,
    triangles: Uint32Array.from(outTriangles),
  };
}

/**
 * True when the GLB already carries Draco-compressed geometry.
 */
/**
 * True when this GLB carries its colour in its materials instead of a texture or COLOR_0.
 *
 * A parts-built model is exactly that: the assembler writes one material per (colour,
 * finish) pair and no vertex colours at all. It must never be sent to the vertex-colour
 * bake - there is nothing to bake, and the bake's failure used to send it down a path
 * that logged "bake failed" for a model that was already correct.
 */
export function hasOwnMaterials(glbBuffer) {
  try {
    const { json } = parseGlb(glbBuffer);
    if (json.images?.length || json.textures?.length) return false;
    const materials = json.materials || [];
    if (materials.length === 0) return false;
    const hasColour = materials.some((m) => {
      const f = m?.pbrMetallicRoughness?.baseColorFactor;
      return Array.isArray(f) && f.length >= 3;
    });
    if (!hasColour) return false;
    const usesVertexColour = (json.meshes || []).some((mesh) =>
      (mesh.primitives || []).some((primitive) => primitive.attributes?.COLOR_0 !== undefined)
    );
    return !usesVertexColour;
  } catch {
    return false;
  }
}


/**
 * Wear the product photo: project it onto the front faces of a parts model.
 *
 * A box model is a good carrier for a photo and a poor likeness on its own. The parts give
 * the planes, so a straight-on planar projection along +Z puts the photo's own pixels on
 * the surfaces a viewer sees first: the front of the seat, the back panel, the front of the
 * base. Faces that point away keep the flat colour the assembler gave them, so the model
 * still reads as a solid object from the side and behind instead of being wrapped in a
 * mirrored photo.
 *
 * The photo is assumed to be tight-cropped to the object (photoPrep does that), so the
 * model's own bounding box maps onto the photo's frame with a small inset.
 */
export function projectPhotoOntoParts(glbBuffer, photo, options = {}) {
  const mimeType = options.mimeType || 'image/jpeg';
  const inset = options.padding ?? 0.02;
  // Where the object sits in the photo. Without it the model's box is stretched over the
  // whole frame, which puts a chair's base on the empty floor below it.
  const bounds = options.bounds || { u0: 0, v0: 0, u1: 1, v1: 1 };
  const frontZ = options.frontZ ?? 0.35;
  const { json, bin } = parseGlb(glbBuffer);
  if (json.images?.length || json.textures?.length) return glbBuffer;
  if (!Array.isArray(json.meshes) || json.meshes.length === 0) return glbBuffer;

  // 1. The box the parts occupy, in the model's own units.
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const mesh of json.meshes) {
    for (const primitive of mesh.primitives || []) {
      if (primitive.attributes?.POSITION === undefined) continue;
      const pos = readAccessor(json, bin, primitive.attributes.POSITION);
      for (let i = 0; i < pos.count; i += 1) {
        const x = pos.values[i * 3];
        const y = pos.values[i * 3 + 1];
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (!Number.isFinite(minX) || maxX <= minX || maxY <= minY) return glbBuffer;
  const spanX = maxX - minX;
  const spanY = maxY - minY;

  // 2. Append the photo and its sampler/texture/material.
  const chunks = [bin];
  let cursor = bin.length;
  const align = () => {
    const need = (4 - (cursor % 4)) % 4;
    if (need) {
      chunks.push(Buffer.alloc(need, 0));
      cursor += need;
    }
  };
  const addView = (buf) => {
    align();
    json.bufferViews = json.bufferViews || [];
    json.bufferViews.push({ buffer: 0, byteOffset: cursor, byteLength: buf.length });
    chunks.push(buf);
    cursor += buf.length;
    return json.bufferViews.length - 1;
  };

  const imageView = addView(photo);
  json.images = [{ bufferView: imageView, mimeType }];
  json.samplers = [{ magFilter: 9729, minFilter: 9987, wrapS: 33071, wrapT: 33071 }];
  json.textures = [{ sampler: 0, source: 0 }];
  json.materials = json.materials || [];
  const photoMaterial = json.materials.length;
  json.materials.push({
    name: 'product photo',
    doubleSided: false,
    pbrMetallicRoughness: {
      baseColorTexture: { index: 0 },
      metallicFactor: 0.0,
      roughnessFactor: 0.75,
    },
  });

  const addFloatAccessor = (values, type, width) => {
    const buf = Buffer.alloc(values.length * 4);
    values.forEach((v, i) => buf.writeFloatLE(v, i * 4));
    const view = addView(buf);
    json.accessors = json.accessors || [];
    json.accessors.push({
      bufferView: view,
      componentType: 5126,
      count: values.length / width,
      type,
    });
    return json.accessors.length - 1;
  };

  const addIndexAccessor = (indices) => {
    const big = indices.length > 0 && Math.max(...indices) > 65535;
    const buf = Buffer.alloc(indices.length * (big ? 4 : 2));
    indices.forEach((v, i) => (big ? buf.writeUInt32LE(v, i * 4) : buf.writeUInt16LE(v, i * 2)));
    const view = addView(buf);
    json.accessors = json.accessors || [];
    json.accessors.push({
      bufferView: view,
      componentType: big ? 5125 : 5123,
      count: indices.length,
      type: 'SCALAR',
    });
    return json.accessors.length - 1;
  };

  // 3. Split every primitive into the faces that look at the camera and the rest.
  for (const mesh of json.meshes) {
    const rebuilt = [];
    for (const primitive of mesh.primitives || []) {
      if (primitive.attributes?.POSITION === undefined || primitive.material === undefined) {
        rebuilt.push(primitive);
        continue;
      }
      const pos = readAccessor(json, bin, primitive.attributes.POSITION);
      let indices;
      if (primitive.indices !== undefined) {
        indices = Array.from(readAccessor(json, bin, primitive.indices).values);
      } else {
        indices = Array.from({ length: pos.count }, (_, i) => i);
      }
      const normals =
        primitive.attributes.NORMAL !== undefined ? readAccessor(json, bin, primitive.attributes.NORMAL).values : null;

      const front = [];
      const back = [];
      const rest = [];
      for (let i = 0; i + 2 < indices.length; i += 3) {
        const a = indices[i];
        let nz = 0;
        if (normals) {
          nz = (normals[a * 3] + normals[indices[i + 1] * 3] + normals[indices[i + 2] * 3]) / 3;
        } else {
          const ax = pos.values[a * 3];
          const ay = pos.values[a * 3 + 1];
          const az = pos.values[a * 3 + 2];
          const bx = pos.values[indices[i + 1] * 3];
          const by = pos.values[indices[i + 1] * 3 + 1];
          const bz = pos.values[indices[i + 1] * 3 + 2];
          const cx = pos.values[indices[i + 2] * 3];
          const cy = pos.values[indices[i + 2] * 3 + 1];
          const cz = pos.values[indices[i + 2] * 3 + 2];
          const ux = bx - ax;
          const uy = by - ay;
          const uz = bz - az;
          const vx = cx - ax;
          const vy = cy - ay;
          const vz = cz - az;
          const nx = uy * vz - uz * vy;
          const ny = uz * vx - ux * vz;
          const nz0 = ux * vy - uy * vx;
          const len = Math.hypot(nx, ny, nz0) || 1;
          nz = nz0 / len;
        }
        // Both the front and the back planes get the photo, the back one mirrored, so the
        // model wears the product whichever side the camera opens on. Side faces keep
        // their flat colour, which is what stops the photo smearing round the edges.
        if (nz >= frontZ) {
          front.push(a, indices[i + 1], indices[i + 2]);
        } else if (nz <= -frontZ) {
          back.push(a, indices[i + 1], indices[i + 2]);
        } else {
          rest.push(a, indices[i + 1], indices[i + 2]);
        }
      }

      const uvFor = (mirror) => {
        const uvs = new Array(pos.count * 2);
        for (let i = 0; i < pos.count; i += 1) {
          const u = (pos.values[i * 3] - minX) / spanX;
          const v = (pos.values[i * 3 + 1] - minY) / spanY;
          const w = bounds.u1 - bounds.u0;
          const h = bounds.v1 - bounds.v0;
          const uu = mirror ? 1 - u : u;
          uvs[i * 2] = bounds.u0 + inset * w + uu * w * (1 - 2 * inset);
          // glTF puts the UV origin at the top-left, the model's Y points up.
          uvs[i * 2 + 1] = bounds.v0 + inset * h + (1 - v) * h * (1 - 2 * inset);
        }
        return addFloatAccessor(uvs, 'VEC2', 2);
      };

      if (front.length) {
        rebuilt.push({
          attributes: { ...primitive.attributes, TEXCOORD_0: uvFor(false) },
          indices: addIndexAccessor(front),
          material: photoMaterial,
        });
      }
      if (back.length) {
        rebuilt.push({
          attributes: { ...primitive.attributes, TEXCOORD_0: uvFor(true) },
          indices: addIndexAccessor(back),
          material: photoMaterial,
        });
      }
      if (rest.length) {
        rebuilt.push({ ...primitive, indices: addIndexAccessor(rest) });
      }
    }
    mesh.primitives = rebuilt;
  }

  // Everything appended above lives past the end of the original buffer, so the buffer's
  // declared length has to grow with it. A loader honours that number and simply never
  // reads the photo or the new UVs otherwise.
  const binOut = Buffer.concat(chunks);
  json.buffers = json.buffers || [{ byteLength: 0 }];
  json.buffers[0].byteLength = binOut.length;
  return buildGlb(json, binOut);
}


/**
 * Give every vertex the photo's own colour.
 *
 * Textures have not rendered in this viewer, but vertex colours do: the whole parts
 * pipeline is built on them, and a material with COLOR_0 needs no image, no UV set and no
 * sampler to survive a loader. So the photo is sampled straight onto the geometry: each
 * vertex takes the pixel its projected position lands on, and the material keeps its
 * metallic/roughness so chrome still reads as chrome.
 *
 * @param {Buffer} glbBuffer
 * @param {{width:number,height:number,channels:number,data:Buffer}} pixels
 * @param {{bounds?:{u0:number,v0:number,u1:number,v1:number}}} [options]
 */
export function colorVerticesFromPhoto(glbBuffer, pixels, options = {}) {
  const bounds = options.bounds || { u0: 0, v0: 0, u1: 1, v1: 1 };
  const { json, bin } = parseGlb(glbBuffer);
  if (!pixels || !pixels.data || !pixels.width || !pixels.height) return glbBuffer;
  if (!Array.isArray(json.meshes) || json.meshes.length === 0) return glbBuffer;

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const mesh of json.meshes) {
    for (const primitive of mesh.primitives || []) {
      if (primitive.attributes?.POSITION === undefined) continue;
      const pos = readAccessor(json, bin, primitive.attributes.POSITION);
      for (let i = 0; i < pos.count; i += 1) {
        const x = pos.values[i * 3];
        const y = pos.values[i * 3 + 1];
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (!Number.isFinite(minX) || maxX <= minX || maxY <= minY) return glbBuffer;
  const spanX = maxX - minX;
  const spanY = maxY - minY;

  const chunks = [bin];
  let cursor = bin.length;
  const addView = (buf) => {
    const need = (4 - (cursor % 4)) % 4;
    if (need) {
      chunks.push(Buffer.alloc(need, 0));
      cursor += need;
    }
    json.bufferViews = json.bufferViews || [];
    json.bufferViews.push({ buffer: 0, byteOffset: cursor, byteLength: buf.length });
    chunks.push(buf);
    cursor += buf.length;
    return json.bufferViews.length - 1;
  };

  // The photo is sRGB; glTF vertex colours are linear.
  const toLinear = (c) => {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const px = (u, v) => {
    const x = Math.min(pixels.width - 1, Math.max(0, Math.round(u * (pixels.width - 1))));
    const y = Math.min(pixels.height - 1, Math.max(0, Math.round(v * (pixels.height - 1))));
    const i = (y * pixels.width + x) * pixels.channels;
    return [pixels.data[i], pixels.data[i + 1], pixels.data[i + 2]];
  };

  let coloured = 0;
  for (const mesh of json.meshes) {
    for (const primitive of mesh.primitives || []) {
      if (primitive.attributes?.POSITION === undefined) continue;
      const pos = readAccessor(json, bin, primitive.attributes.POSITION);
      const values = new Array(pos.count * 3);
      for (let i = 0; i < pos.count; i += 1) {
        const u = bounds.u0 + ((pos.values[i * 3] - minX) / spanX) * (bounds.u1 - bounds.u0);
        const v = bounds.v0 + (1 - (pos.values[i * 3 + 1] - minY) / spanY) * (bounds.v1 - bounds.v0);
        const [r, g, b] = px(u, v);
        values[i * 3] = toLinear(r);
        values[i * 3 + 1] = toLinear(g);
        values[i * 3 + 2] = toLinear(b);
      }
      const buf = Buffer.alloc(values.length * 4);
      values.forEach((n, i) => buf.writeFloatLE(n, i * 4));
      const view = addView(buf);
      json.accessors = json.accessors || [];
      json.accessors.push({ bufferView: view, componentType: 5126, count: pos.count, type: 'VEC3' });
      primitive.attributes = { ...primitive.attributes, COLOR_0: json.accessors.length - 1 };
      coloured += 1;
    }
  }
  if (!coloured) return glbBuffer;

  // The material must let the vertex colour through: white base colour, no texture.
  for (const material of json.materials || []) {
    material.pbrMetallicRoughness = material.pbrMetallicRoughness || {};
    material.pbrMetallicRoughness.baseColorFactor = [1, 1, 1, 1];
    delete material.pbrMetallicRoughness.baseColorTexture;
  }

  const binOut = Buffer.concat(chunks);
  json.buffers = json.buffers || [{ byteLength: 0 }];
  json.buffers[0].byteLength = binOut.length;
  return buildGlb(json, binOut);
}

export function isDracoCompressed(glbBuffer) {
  try {
    const { json } = parseGlb(glbBuffer);
    return (json.extensionsUsed || []).includes('KHR_draco_mesh_compression');
  } catch {
    return false;
  }
}

/**
 * Bake COLOR_0 vertex colours into an embedded PNG texture.
 *
 * Returns a new GLB buffer. Throws when the mesh has no vertex colours (there is
 * nothing to bake) or the file cannot be read.
 *
 * options:
 *   textureSize      atlas side in pixels (default 4096)
 *   smoothingPasses  Laplacian passes over the vertex colours before baking
 *   smoothingLambda  per-pass weight of the neighbour average (0..1)
 *   normals          write smooth normals (default true)
 *   targetTriangles  decimate to about this many triangles before baking (0 = keep)
 */
export function bakeVertexColorsToTexture(glbBuffer, options = {}) {
  const textureSize = options.textureSize ?? DEFAULT_TEXTURE;
  const smoothingPasses = options.smoothingPasses ?? 0;
  const smoothingLambda = options.smoothingLambda ?? 0.5;
  const writeNormals = options.normals ?? true;
  // glTF COLOR_0 is linear; a PNG is sRGB, so the bake has to encode. Writing the
  // linear values straight in (what this module used to do) makes every colour too
  // bright and washed out - a black product comes back grey-pink.
  const sourceIsSrgb = options.sourceIsSrgb ?? false;

  const { json, bin } = parseGlb(glbBuffer);

  if (json.images?.length || json.textures?.length) return glbBuffer;

  let mesh = readColouredMesh(json, bin);
  if (options.targetTriangles) mesh = decimateMesh(mesh, options.targetTriangles);
  const weldedCount = mesh.positions.length / 3;
  const triangleCount = mesh.triangles.length / 3;
  if (weldedCount === 0 || triangleCount === 0) {
    throw new Error('The GLB has no coloured triangles to bake');
  }

  const adjacency = buildAdjacency(weldedCount, mesh.triangles);
  const colours =
    smoothingPasses > 0
      ? smoothColours(mesh.colours, adjacency, smoothingPasses, smoothingLambda)
      : mesh.colours;
  const weldedNormals = computeNormals(mesh.positions, mesh.triangles);

  // Colour order, so a viewer's mip levels blend similar colours.
  const order = Array.from({ length: triangleCount }, (_, i) => i);
  const keys = colourOrderKey(colours, mesh.triangles);
  order.sort((a, b) => keys[a] - keys[b] || a - b);

  // Atlas layout: a grid of square cells, one per triangle, inside a power-of-two
  // square. Power-of-two matters: every viewer then builds a complete mip chain, and
  // older GLES drivers refuse mipmaps on anything else.
  // Cells per triangle shrink as the mesh gets denser. When the requested atlas is too
  // small for MIN_CELL, grow it (up to MAX_TEXTURE) instead of throwing: a mesh with
  // more than ~65k triangles used to fail here, and the caller then stored the raw
  // untextured GLB, which is what made models render as flat black metal.
  let size = textureSize;
  let cell = Math.floor(size / Math.ceil(Math.sqrt(triangleCount)));
  while (cell < MIN_CELL && size < MAX_TEXTURE) {
    size *= 2;
    cell = Math.floor(size / Math.ceil(Math.sqrt(triangleCount)));
  }
  cell = Math.max(2, Math.min(MAX_CELL, cell));
  const cols = Math.floor(size / cell);
  const rows = Math.ceil(triangleCount / cols);
  if (rows > cols) throw new Error(`Too many triangles (${triangleCount}) for a ${size}px atlas`);
  const width = size;
  const height = size;
  const rgb = Buffer.alloc(width * height * 3, 0);

  // One vertex per triangle corner: this is what lets every triangle own its UVs.
  const vertexCount = triangleCount * 3;
  const outPositions = new Float32Array(vertexCount * 3);
  const outNormals = new Float32Array(vertexCount * 3);
  const outUvs = new Float32Array(vertexCount * 2);

  for (let slot = 0; slot < triangleCount; slot += 1) {
    const t = order[slot];
    const cx = (slot % cols) * cell;
    const cy = Math.floor(slot / cols) * cell;

    // Cell corners, inset by half a pixel so the triangle sits on pixel centres.
    const ax = cx + 0.5;
    const ay = cy + 0.5;
    const bx = cx + cell - 0.5;
    const by = cy + 0.5;
    const dx = cx + 0.5;
    const dy = cy + cell - 0.5;

    const corner = [mesh.triangles[t * 3], mesh.triangles[t * 3 + 1], mesh.triangles[t * 3 + 2]];
    const uvs = [
      [ax, ay],
      [bx, by],
      [dx, dy],
    ];

    for (let k = 0; k < 3; k += 1) {
      const src = corner[k] * 3;
      const dst = (slot * 3 + k) * 3;
      outPositions[dst] = mesh.positions[src];
      outPositions[dst + 1] = mesh.positions[src + 1];
      outPositions[dst + 2] = mesh.positions[src + 2];
      outNormals[dst] = weldedNormals[src];
      outNormals[dst + 1] = weldedNormals[src + 1];
      outNormals[dst + 2] = weldedNormals[src + 2];
      outUvs[(slot * 3 + k) * 2] = uvs[k][0] / width;
      outUvs[(slot * 3 + k) * 2 + 1] = uvs[k][1] / height;
    }

    const r0 = colours[corner[0] * 3];
    const g0 = colours[corner[0] * 3 + 1];
    const b0 = colours[corner[0] * 3 + 2];
    const r1 = colours[corner[1] * 3];
    const g1 = colours[corner[1] * 3 + 1];
    const b1 = colours[corner[1] * 3 + 2];
    const r2 = colours[corner[2] * 3];
    const g2 = colours[corner[2] * 3 + 1];
    const b2 = colours[corner[2] * 3 + 2];

    const denom = (by - dy) * (ax - dx) + (dx - bx) * (ay - dy);
    for (let y = 0; y < cell; y += 1) {
      for (let x = 0; x < cell; x += 1) {
        const px = cx + x + 0.5;
        const py = cy + y + 0.5;
        // Barycentric coordinates of this pixel against the cell's triangle.
        let w1 = ((by - dy) * (px - dx) + (dx - bx) * (py - dy)) / denom;
        let w2 = ((dy - ay) * (px - dx) + (ax - dx) * (py - dy)) / denom;
        let w0 = 1 - w1 - w2;

        // Outside the triangle (the padding part of the cell): clamp so the colour
        // runs to the edge instead of leaving a gap for filtering to sample.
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

        const at = ((cy + y) * width + (cx + x)) * 3;
        const sr = w0 * r0 + w1 * r1 + w2 * r2;
        const sg = w0 * g0 + w1 * g1 + w2 * g2;
        const sb = w0 * b0 + w1 * b1 + w2 * b2;
        // Full 8 bits per channel: the 5-bit rounding this used to do put visible
        // steps into smooth gradients (skies, screen content, skin).
        rgb[at] = Math.round(255 * (sourceIsSrgb ? sr : linearToSrgb(sr)));
        rgb[at + 1] = Math.round(255 * (sourceIsSrgb ? sg : linearToSrgb(sg)));
        rgb[at + 2] = Math.round(255 * (sourceIsSrgb ? sb : linearToSrgb(sb)));
      }
    }
  }

  const png = encodePng(width, height, rgb);

  // --- assemble the new GLB -------------------------------------------------------
  const positionBuffer = Buffer.from(outPositions.buffer);
  const normalBuffer = Buffer.from(outNormals.buffer);
  const uvBuffer = Buffer.from(outUvs.buffer);
  const indexBuffer = Buffer.alloc(triangleCount * 3 * 4);
  for (let i = 0; i < triangleCount * 3; i += 1) indexBuffer.writeUInt32LE(i, i * 4);

  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < vertexCount; i += 1) {
    for (let c = 0; c < 3; c += 1) {
      const value = outPositions[i * 3 + c];
      if (value < min[c]) min[c] = value;
      if (value > max[c]) max[c] = value;
    }
  }

  const align4 = (n) => n + ((4 - (n % 4)) % 4);
  const positionLength = positionBuffer.length;
  const normalLength = normalBuffer.length;
  const uvLength = uvBuffer.length;
  const indexLength = indexBuffer.length;
  const normalOffset = positionLength;
  const uvOffset = normalOffset + normalLength;
  const indexOffset = uvOffset + uvLength;
  const pngOffset = align4(indexOffset + indexLength);
  const totalBin = align4(pngOffset + png.length);
  const binOut = Buffer.alloc(totalBin, 0);
  positionBuffer.copy(binOut, 0);
  normalBuffer.copy(binOut, normalOffset);
  uvBuffer.copy(binOut, uvOffset);
  indexBuffer.copy(binOut, indexOffset);
  png.copy(binOut, pngOffset);

  const attributes = { POSITION: 0, TEXCOORD_0: 1 };
  const bufferViews = [
    { buffer: 0, byteOffset: 0, byteLength: positionLength, target: 34962 },
    { buffer: 0, byteOffset: uvOffset, byteLength: uvLength, target: 34962 },
    { buffer: 0, byteOffset: indexOffset, byteLength: indexLength, target: 34963 },
  ];
  const accessors = [
    { bufferView: 0, componentType: 5126, count: vertexCount, type: 'VEC3', min, max },
    { bufferView: 1, componentType: 5126, count: vertexCount, type: 'VEC2' },
    { bufferView: 2, componentType: 5125, count: triangleCount * 3, type: 'SCALAR' },
  ];
  if (writeNormals) {
    attributes.NORMAL = 3;
    bufferViews.push({ buffer: 0, byteOffset: normalOffset, byteLength: normalLength, target: 34962 });
    accessors.push({ bufferView: 3, componentType: 5126, count: vertexCount, type: 'VEC3' });
  }
  bufferViews.push({ buffer: 0, byteOffset: pngOffset, byteLength: png.length });

  const jsonOut = {
    asset: { version: '2.0', generator: 'creative-marketplace: vertex colours baked to texture' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: 'geometry_0', mesh: 0 }],
    meshes: [
      {
        name: 'geometry_0',
        primitives: [{ attributes, indices: 2, material: 0, mode: 4 }],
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
    // Linear filtering with mipmaps: without them the atlas shimmers at a distance,
    // which reads as speckle on a phone. Cells are colour-sorted so mip levels blend
    // similar colours.
    samplers: [{ magFilter: 9729, minFilter: 9987, wrapS: 33071, wrapT: 33071 }],
    images: [{ bufferView: bufferViews.length - 1, mimeType: 'image/png' }],
    accessors,
    bufferViews,
    buffers: [{ byteLength: totalBin }],
  };

  return buildGlb(jsonOut, binOut);
}

function linearToSrgb(value) {
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value <= 0.0031308 ? value * 12.92 : 1.055 * Math.pow(value, 1 / 2.4) - 0.055;
}

function clamp01(value) {
  if (Number.isNaN(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/**
 * Last-resort repair for a GLB that could not be baked.
 *
 * A glTF primitive with no material gets the spec's defaults: metallicFactor 1,
 * roughnessFactor 1. In a viewer that means a fully metallic, fully rough surface lit
 * only by the environment - a black product comes out flat black with no detail, a
 * white one comes out grey and washed out. Every model from the image-to-3D provider is
 * in exactly that state (POSITION + COLOR_0, no material, no normals).
 *
 * This keeps the vertex colours, gives every primitive a matte non-metallic material and
 * writes smooth normals where the mesh has none, so the browser preview is at least
 * correct even when the texture bake fails. AR viewers still ignore COLOR_0 - only a
 * real texture fixes AR - so this is a fallback, not a replacement for baking.
 */
export function ensureDisplayableMaterial(glbBuffer) {
  const { json, bin } = parseGlb(glbBuffer);
  let changed = false;

  if (!Array.isArray(json.materials) || json.materials.length === 0) {
    json.materials = [
      {
        name: 'display',
        doubleSided: true,
        pbrMetallicRoughness: {
          baseColorFactor: [1, 1, 1, 1],
          metallicFactor: 0,
          roughnessFactor: 0.9,
        },
      },
    ];
    changed = true;
  } else {
    for (const material of json.materials) {
      material.pbrMetallicRoughness = material.pbrMetallicRoughness || {};
      const pbr = material.pbrMetallicRoughness;
      // Only fill in what the file leaves undefined; an explicit value wins.
      if (pbr.metallicFactor === undefined) {
        pbr.metallicFactor = 0;
        changed = true;
      }
      if (pbr.roughnessFactor === undefined) {
        pbr.roughnessFactor = 0.9;
        changed = true;
      }
    }
  }

  const extraViews = [];
  const extraAccessors = [];
  let cursor = bin.length + ((4 - (bin.length % 4)) % 4);
  let padding = cursor - bin.length;
  const appended = [];

  for (const mesh of json.meshes || []) {
    for (const primitive of mesh.primitives || []) {
      if (primitive.material === undefined) {
        primitive.material = 0;
        changed = true;
      }
      if ((primitive.mode ?? 4) !== 4) continue;
      if (primitive.attributes?.NORMAL !== undefined) continue;
      if (primitive.attributes?.POSITION === undefined) continue;

      const pos = readAccessor(json, bin, primitive.attributes.POSITION);
      const vertexCount = pos.count;
      let corners;
      if (primitive.indices !== undefined) {
        const idx = readAccessor(json, bin, primitive.indices);
        corners = idx.values;
      } else {
        corners = Array.from({ length: vertexCount }, (_, i) => i);
      }

      const normals = new Float64Array(vertexCount * 3);
      for (let i = 0; i + 2 < corners.length; i += 3) {
        const a = corners[i] * 3;
        const b = corners[i + 1] * 3;
        const c = corners[i + 2] * 3;
        const abx = pos.values[b] - pos.values[a];
        const aby = pos.values[b + 1] - pos.values[a + 1];
        const abz = pos.values[b + 2] - pos.values[a + 2];
        const acx = pos.values[c] - pos.values[a];
        const acy = pos.values[c + 1] - pos.values[a + 1];
        const acz = pos.values[c + 2] - pos.values[a + 2];
        const nx = aby * acz - abz * acy;
        const ny = abz * acx - abx * acz;
        const nz = abx * acy - aby * acx;
        for (const v of [a, b, c]) {
          normals[v] += nx;
          normals[v + 1] += ny;
          normals[v + 2] += nz;
        }
      }
      for (let v = 0; v < vertexCount; v += 1) {
        const x = normals[v * 3];
        const y = normals[v * 3 + 1];
        const z = normals[v * 3 + 2];
        const len = Math.hypot(x, y, z) || 1;
        normals[v * 3] = x / len;
        normals[v * 3 + 1] = y / len;
        normals[v * 3 + 2] = z / len;
      }

      const buffer = Buffer.from(normals.buffer);
      json.bufferViews = json.bufferViews || [];
      json.accessors = json.accessors || [];
      const viewIndex = json.bufferViews.length + extraViews.length;
      extraViews.push({ buffer: 0, byteOffset: cursor, byteLength: buffer.length, target: 34962 });
      extraAccessors.push({
        bufferView: viewIndex,
        componentType: 5126,
        count: vertexCount,
        type: 'VEC3',
      });
      appended.push(buffer);
      cursor += buffer.length;
      cursor += (4 - (cursor % 4)) % 4;
      primitive.attributes.NORMAL = (json.accessors.length || 0) + extraAccessors.length - 1;
      changed = true;
    }
  }

  if (!changed) return glbBuffer;

  let outBin = bin;
  if (appended.length) {
    const grown = Buffer.alloc(cursor, 0);
    bin.copy(grown, 0);
    let at = bin.length + padding;
    for (const buffer of appended) {
      buffer.copy(grown, at);
      at += buffer.length + ((4 - (buffer.length % 4)) % 4);
    }
    outBin = grown;
    json.bufferViews.push(...extraViews);
    json.accessors.push(...extraAccessors);
    json.buffers = json.buffers?.length ? json.buffers : [{ byteLength: 0 }];
    json.buffers[0].byteLength = outBin.length;
  }

  return buildGlb(json, outBin);
}
