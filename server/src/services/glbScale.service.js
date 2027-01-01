/**
 * Bake a product's real size into its GLB.
 *
 * A generated model comes out of the pipeline at an arbitrary scale: one glTF unit is
 * whatever the generator decided, not a metre. The page can correct that at runtime, and
 * does, but an external AR viewer cannot be corrected at all: iOS Quick Look and Android's
 * Scene Viewer take the .glb URL and render the file's own units. His iPhone is the phone
 * that does real AR, so the size has to be in the file.
 *
 * So the model is scaled, at store time, until one glTF unit is one metre at the product's
 * real dimensions. The page still applies its own multiplier on top of that, and the baked
 * size is the baseline it multiplies.
 *
 * The scale is uniform and anchored on the largest dimension the seller gave, because that
 * is the one a single-photo reconstruction is least likely to have squashed. Nothing else in
 * the file is touched: no geometry is rewritten, no texture re-encoded, only the scale on
 * the scene's root nodes.
 *
 * Everything here is fail-safe. A file that cannot be parsed, a model with no positions, a
 * nonsensical factor: the caller gets the original buffer back and stores it unchanged.
 */

const GLB_MAGIC = 0x46546c67; // "glTF"
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;
const MAX_DIMENSION_CM = 1000;
// A baked model that would end up smaller than this, or larger than this, is not a product
// at a real size: it is a broken measurement, and the file is left alone.
const MIN_SANE_FACTOR = 1e-5;
const MAX_SANE_FACTOR = 1e5;

/** Read the two chunks of a GLB. Returns null when the buffer is not a GLB we understand. */
function readGlb(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 20) return null;
  if (buffer.readUInt32LE(0) !== GLB_MAGIC) return null;
  const version = buffer.readUInt32LE(4);
  if (version !== 2) return null;
  let offset = 12;
  let json = null;
  let bin = null;
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32LE(offset);
    const type = buffer.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = start + length;
    if (end > buffer.length) return null;
    if (type === CHUNK_JSON) {
      try {
        json = JSON.parse(buffer.subarray(start, end).toString('utf8'));
      } catch {
        return null;
      }
    } else if (type === CHUNK_BIN) {
      bin = buffer.subarray(start, end);
    }
    offset = end;
  }
  if (!json) return null;
  return { json, bin };
}

/** Write a GLB back out of a JSON chunk and an optional binary chunk. */
function writeGlb(json, bin) {
  const jsonText = JSON.stringify(json);
  let jsonBuffer = Buffer.from(jsonText, 'utf8');
  // Both chunks must be 4-byte aligned: JSON pads with spaces, BIN with zeros.
  const jsonPad = (4 - (jsonBuffer.length % 4)) % 4;
  if (jsonPad) jsonBuffer = Buffer.concat([jsonBuffer, Buffer.alloc(jsonPad, 0x20)]);
  const binPad = bin ? (4 - (bin.length % 4)) % 4 : 0;
  const binBuffer = bin ? (binPad ? Buffer.concat([bin, Buffer.alloc(binPad, 0)]) : bin) : null;

  const total = 12 + 8 + jsonBuffer.length + (binBuffer ? 8 + binBuffer.length : 0);
  const out = Buffer.alloc(total);
  out.writeUInt32LE(GLB_MAGIC, 0);
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(total, 8);
  out.writeUInt32LE(jsonBuffer.length, 12);
  out.writeUInt32LE(CHUNK_JSON, 16);
  jsonBuffer.copy(out, 20);
  if (binBuffer) {
    const at = 20 + jsonBuffer.length;
    out.writeUInt32LE(binBuffer.length, at);
    out.writeUInt32LE(CHUNK_BIN, at + 4);
    binBuffer.copy(out, at + 8);
  }
  return out;
}

/**
 * The model's bounding box in its own units, from the POSITION accessors.
 *
 * Accessor min/max are required by the spec for POSITION, so this reads the declared box
 * instead of walking every vertex. A file that omits them falls back to nothing: guessing
 * from a partial set of accessors would scale a model by a box that is not its own.
 */
function rootScaleFactor(json) {
  const nodes = Array.isArray(json.nodes) ? json.nodes : [];
  const scenes = Array.isArray(json.scenes) ? json.scenes : [];
  const roots = new Set();
  for (const scene of scenes) for (const index of scene.nodes || []) roots.add(index);
  const targets = roots.size ? [...roots] : nodes.map((_, index) => index);
  let factor = 1;
  for (const index of targets) {
    const node = nodes[index];
    if (!node) continue;
    if (Array.isArray(node.scale)) {
      factor *= Math.cbrt(Math.abs(node.scale[0] * node.scale[1] * node.scale[2]));
    } else if (Array.isArray(node.matrix) && node.matrix.length === 16) {
      const m = node.matrix;
      const sx = Math.hypot(m[0], m[1], m[2]);
      const sy = Math.hypot(m[4], m[5], m[6]);
      const sz = Math.hypot(m[8], m[9], m[10]);
      factor *= Math.cbrt(Math.abs(sx * sy * sz));
    }
  }
  return factor;
}

export function measureGlb(buffer, { world = false } = {}) {
  const glb = readGlb(buffer);
  if (!glb) return null;
  const { json } = glb;
  if (!Array.isArray(json.accessors) || !Array.isArray(json.meshes)) return null;

  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  let seen = 0;
  for (const mesh of json.meshes) {
    for (const primitive of mesh.primitives || []) {
      const index = primitive?.attributes?.POSITION;
      if (index === undefined) continue;
      const accessor = json.accessors[index];
      if (!accessor || !Array.isArray(accessor.min) || !Array.isArray(accessor.max)) continue;
      if (accessor.min.length < 3 || accessor.max.length < 3) continue;
      for (let i = 0; i < 3; i += 1) {
        if (Number.isFinite(accessor.min[i])) min[i] = Math.min(min[i], accessor.min[i]);
        if (Number.isFinite(accessor.max[i])) max[i] = Math.max(max[i], accessor.max[i]);
      }
      seen += 1;
    }
  }
  if (!seen) return null;
  const size = { x: max[0] - min[0], y: max[1] - min[1], z: max[2] - min[2] };
  if (!(size.x > 0) && !(size.y > 0) && !(size.z > 0)) return null;
  // World measurement folds in the scale on the scene's root nodes, which is where a baked
  // size lives: the vertex data itself is never rewritten.
  if (world) {
    const factor = rootScaleFactor(json);
    size.x *= factor;
    size.y *= factor;
    size.z *= factor;
  }
  return { min: { x: min[0], y: min[1], z: min[2] }, max: { x: max[0], y: max[1], z: max[2] }, size };
}

/**
 * Scale every root node of every scene by one uniform factor.
 *
 * The nodes are edited rather than the vertex data: a scaled root node is exact, costs
 * nothing, and leaves the mesh, the materials and the textures byte-for-byte identical.
 * A node that carries a matrix instead of TRS has its basis and translation scaled, which is
 * the same thing written differently.
 */
function scaleRootNodes(json, factor) {
  const scenes = Array.isArray(json.scenes) ? json.scenes : null;
  if (!scenes) return false;
  const nodes = Array.isArray(json.nodes) ? json.nodes : null;
  if (!nodes) return false;

  const roots = new Set();
  for (const scene of scenes) {
    for (const index of scene.nodes || []) roots.add(index);
  }
  // A file with no scene nodes still has nodes: scale those rather than give up.
  const targets = roots.size ? [...roots] : nodes.map((_, index) => index);

  let touched = 0;
  for (const index of targets) {
    const node = nodes[index];
    if (!node) continue;
    if (Array.isArray(node.matrix) && node.matrix.length === 16) {
      const matrix = [...node.matrix];
      for (const i of [0, 1, 2, 4, 5, 6, 8, 9, 10, 12, 13, 14]) matrix[i] *= factor;
      node.matrix = matrix;
    } else {
      const scale = Array.isArray(node.scale) ? node.scale : [1, 1, 1];
      node.scale = [scale[0] * factor, scale[1] * factor, scale[2] * factor];
    }
    touched += 1;
  }
  return touched > 0;
}

/**
 * Scale a GLB so its largest real dimension is the largest dimension given.
 *
 * @param {Buffer} buffer the model as stored
 * @param {{widthCm?: number, heightCm?: number, depthCm?: number}} dimensions
 * @returns {{glb: Buffer, factor: number, size: object, applied: boolean, reason?: string}}
 */
export function bakeRealSize(buffer, dimensions = {}) {
  const parts = [
    { axis: 'x', cm: Number(dimensions.widthCm) },
    { axis: 'y', cm: Number(dimensions.heightCm) },
    { axis: 'z', cm: Number(dimensions.depthCm) },
  ].filter((part) => Number.isFinite(part.cm) && part.cm > 0 && part.cm <= MAX_DIMENSION_CM);
  if (!parts.length) {
    return { glb: buffer, factor: 1, applied: false, reason: 'no dimensions' };
  }

  const measured = measureGlb(buffer, { world: true });
  if (!measured) {
    return { glb: buffer, factor: 1, applied: false, reason: 'could not read the model geometry' };
  }

  const anchor = parts.reduce((a, b) => (b.cm > a.cm ? b : a));
  const extent = measured.size[anchor.axis];
  if (!(extent > 0)) {
    return { glb: buffer, factor: 1, applied: false, reason: `the model has no ${anchor.axis} extent` };
  }

  // Target in metres, because one glTF unit is one metre for every AR viewer.
  const factor = anchor.cm / 100 / extent;
  if (!Number.isFinite(factor) || factor < MIN_SANE_FACTOR || factor > MAX_SANE_FACTOR) {
    return { glb: buffer, factor: 1, applied: false, reason: `implausible scale factor ${factor}` };
  }

  const glb = readGlb(buffer);
  if (!glb) return { glb: buffer, factor: 1, applied: false, reason: 'could not read the model' };
  if (!scaleRootNodes(glb.json, factor)) {
    return { glb: buffer, factor: 1, applied: false, reason: 'the model has no nodes to scale' };
  }

  let out;
  try {
    out = writeGlb(glb.json, glb.bin);
  } catch (err) {
    return { glb: buffer, factor: 1, applied: false, reason: `could not write the model: ${err.message}` };
  }

  // Read the result back before trusting it: a model that no longer parses, or that does not
  // measure as the size asked for, is thrown away in favour of the original.
  const after = measureGlb(out, { world: true });
  if (!after) return { glb: buffer, factor: 1, applied: false, reason: 'the rewritten model did not parse' };
  const wanted = anchor.cm / 100;
  const got = after.size[anchor.axis];
  if (!(got > 0) || Math.abs(got - wanted) / wanted > 0.01) {
    return { glb: buffer, factor: 1, applied: false, reason: `the rewritten model measured ${got} m, wanted ${wanted} m` };
  }

  return { glb: out, factor, size: after.size, applied: true };
}
