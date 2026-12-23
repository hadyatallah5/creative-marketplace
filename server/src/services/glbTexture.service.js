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

  const mesh = readColouredMesh(json, bin);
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
  const cell = Math.max(MIN_CELL, Math.min(MAX_CELL, Math.floor(textureSize / Math.ceil(Math.sqrt(triangleCount)))));
  const cols = Math.floor(textureSize / cell);
  const rows = Math.ceil(triangleCount / cols);
  if (rows > cols) throw new Error(`Too many triangles (${triangleCount}) for a ${textureSize}px atlas`);
  const width = textureSize;
  const height = textureSize;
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
