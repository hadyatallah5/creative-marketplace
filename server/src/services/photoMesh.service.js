/**
 * Build a model whose visible faces wear the seller's photo, carried in vertex colours.
 *
 * Why not a texture: a GLB written by this service with the photo as a baseColorTexture
 * never becomes a material map in the viewer - a single 40x40 panel reproduces it - while
 * COLOR_0 vertex colours render exactly as written. So the photo travels as colour on the
 * geometry instead: each visible face is cut into a grid of small quads, and every grid
 * corner takes the colour of the photo pixel its position lands on.
 *
 * What gets the photo, and what does not:
 * - the two faces that point at the viewer (the front-most and back-most plane of each
 *   part) get the grid, because those are the surfaces a photo can honestly describe;
 * - sides, tops and undersides keep the flat colour and finish the parts list gave them,
 *   because a smeared gradient along a 2cm edge looks worse than a plain panel;
 * - small parts (casters, pulls, thin frames) stay simple no matter how they face, so a
 *   60-part product cannot turn into a 200k-triangle download.
 *
 * Sampling respects the photo: positions are mapped through the product's own box inside
 * the photo, so the backrest samples the photo's backrest rather than a stretched copy of
 * the whole frame.
 */

/** finish word -> [roughness, metalness]; mirrors partsAssembler's table. */
const FINISH = {
  'gloss lacquer': [0.07, 0.0],
  'high gloss lacquer': [0.05, 0.0],
  'matte lacquer': [0.68, 0.0],
  'satin lacquer': [0.35, 0.0],
  lacquer: [0.2, 0.0],
  veneer: [0.3, 0.0],
  wood: [0.32, 0.0],
  chrome: [0.08, 1.0],
  'brushed metal': [0.4, 1.0],
  metal: [0.3, 1.0],
  steel: [0.2, 1.0],
  fabric: [0.95, 0.0],
  velvet: [0.95, 0.0],
  leather: [0.55, 0.0],
  stone: [0.35, 0.0],
  marble: [0.2, 0.0],
  glass: [0.05, 0.0],
  plastic: [0.45, 0.0],
  paint: [0.4, 0.0],
};

/**
 * The tight box around the product in the photo: every pixel that is not the white
 * backdrop. Returns null when the photo has no clear subject (all one colour), so the
 * caller keeps its own bounds.
 */
function subjectBounds(pixels) {
  const { width, height, channels, data } = pixels;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * channels;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const light = Math.min(r, g, b) >= 238 && Math.max(r, g, b) - Math.min(r, g, b) <= 10;
      if (light) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < 0) return null;
  return {
    u0: minX / width,
    u1: (maxX + 1) / width,
    v0: minY / height,
    v1: (maxY + 1) / height,
  };
}

function finishOf(word) {
  const key = String(word || '').trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(FINISH, key)) return FINISH[key];
  return [0.45, 0.0];
}

function srgbToLinear(c) {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

function hexToLinear(hex) {
  const h = String(hex || '#cccccc').replace('#', '');
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  const r = parseInt(full.slice(0, 2), 16) || 0;
  const g = parseInt(full.slice(2, 4), 16) || 0;
  const b = parseInt(full.slice(4, 6), 16) || 0;
  return [srgbToLinear(r), srgbToLinear(g), srgbToLinear(b)];
}

function buildGlb(json, bin) {
  const jsonText = Buffer.from(JSON.stringify(json), 'utf8');
  const jsonPad = (4 - (jsonText.length % 4)) % 4;
  const jsonChunk = Buffer.concat([jsonText, Buffer.alloc(jsonPad, 0x20)]);
  const binPad = (4 - (bin.length % 4)) % 4;
  const binChunk = Buffer.concat([bin, Buffer.alloc(binPad, 0)]);
  const total = 12 + 8 + jsonChunk.length + 8 + binChunk.length;
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(total, 8);
  const jsonHeader = Buffer.alloc(8);
  jsonHeader.writeUInt32LE(jsonChunk.length, 0);
  jsonHeader.writeUInt32LE(0x4e4f534a, 4);
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(binChunk.length, 0);
  binHeader.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, jsonHeader, jsonChunk, binHeader, binChunk]);
}

/** One triangle in glTF space, with the normal it should carry. */
function tri(a, b, c, normal, colour) {
  return { a, b, c, normal, colour };
}

/** Push a triangle with its winding corrected so the normal points outwards. */
function pushTriangle(bucket, a, b, c, normal) {
  const ux = b[0] - a[0];
  const uy = b[1] - a[1];
  const uz = b[2] - a[2];
  const vx = c[0] - a[0];
  const vy = c[1] - a[1];
  const vz = c[2] - a[2];
  const nx = uy * vz - uz * vy;
  const ny = uz * vx - ux * vz;
  const nz = ux * vy - uy * vx;
  const facing = nx * normal[0] + ny * normal[1] + nz * normal[2];
  if (facing >= 0) bucket.push([a, b, c]);
  else bucket.push([a, c, b]);
}

/**
 * @param {{parts: Array}} partsDoc validated parts document
 * @param {{width:number,height:number,channels:number,data:Buffer}} pixels
 * @param {{u0:number,v0:number,u1:number,v1:number}} bounds where the product sits in the photo
 * @param {{cellCm?:number, maxTriangles?:number, minFaceArea?:number}} [options]
 * @returns {{buffer: Buffer, triangles: number, cellCm: number, photoTriangles: number}}
 */
export function buildPhotoMesh(partsDoc, pixels, boundsIn, options = {}) {
  const maxTriangles = options.maxTriangles ?? 20000;
  const minFaceArea = options.minFaceArea ?? 220; // cm²: below this a face stays a plain quad
  const parts = (partsDoc.parts || []).filter((p) => p && p.box);

  // The model's own box, so positions map onto the photo's product region.
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const part of parts) {
    const { x, y } = part.box;
    if (x[0] < minX) minX = x[0];
    if (x[1] > maxX) maxX = x[1];
    if (y[0] < minY) minY = y[0];
    if (y[1] > maxY) maxY = y[1];
  }
  const spanX = Math.max(1e-6, maxX - minX);
  const spanY = Math.max(1e-6, maxY - minY);
  const px = (u, v, fallback) => {
    const x = Math.min(pixels.width - 1, Math.max(0, Math.round(u * (pixels.width - 1))));
    const y = Math.min(pixels.height - 1, Math.max(0, Math.round(v * (pixels.height - 1))));
    const i = (y * pixels.width + x) * pixels.channels;
    const r = pixels.data[i];
    const g = pixels.data[i + 1];
    const b = pixels.data[i + 2];
    // The photo's backdrop is white, and a corner that lands on it would paint a white
    // patch on a dark part. Those corners keep the part's own colour instead.
    if (fallback && Math.min(r, g, b) >= 240 && Math.max(r, g, b) - Math.min(r, g, b) <= 10) return fallback;
    return [srgbToLinear(r), srgbToLinear(g), srgbToLinear(b)];
  };

  // The bounds the caller found describe the photo's panel, and the panel usually carries a
  // white margin. Map the grid onto the product itself instead: the tight box around every
  // pixel that is not backdrop. Without this the outer edge of each face samples white.
  const subject = subjectBounds(pixels);
  const overlap = subject
    ? {
        u0: Math.max(boundsIn.u0, subject.u0),
        u1: Math.min(boundsIn.u1, subject.u1),
        v0: Math.max(boundsIn.v0, subject.v0),
        v1: Math.min(boundsIn.v1, subject.v1),
      }
    : boundsIn;
  const bounds = overlap.u1 - overlap.u0 > 0.02 && overlap.v1 - overlap.v0 > 0.02 ? overlap : boundsIn;

  // Stay inside the product: the bounds carry a little padding, and sampling it puts the
  // photo's white backdrop on the outer edge of every face.
  const inset = options.inset ?? 0.02;
  const iw = (bounds.u1 - bounds.u0) * inset;
  const ih = (bounds.v1 - bounds.v0) * inset;
  const sample = { u0: bounds.u0 + iw, u1: bounds.u1 - iw, v0: bounds.v0 + ih, v1: bounds.v1 - ih };

  let cellCm = options.cellCm ?? 2.5;
  let last = null;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const flat = new Map(); // material key -> triangles
    const photo = [];
    let triangles = 0;

    for (const part of parts) {
      const { x, y, z } = part.box;
      const colour = hexToLinear(part.colour);
      const [roughness, metallic] = finishOf(part.finish);
      const key = `${part.colour || '#cccccc'}|${part.finish || 'matte lacquer'}`;

      // The six faces, in glTF space (z is negated: glTF looks down -Z at the viewer).
      // Each entry: outward normal, the four corners in order, and its size.
      const g = (xi, yi, zi) => [xi, yi, -zi];
      const faces = [
        { n: [0, 0, 1], w: x[1] - x[0], h: y[1] - y[0], axis: 'z', at: z[0], corners: [g(x[0], y[0], z[0]), g(x[1], y[0], z[0]), g(x[1], y[1], z[0]), g(x[0], y[1], z[0])] },
        { n: [0, 0, -1], w: x[1] - x[0], h: y[1] - y[0], axis: 'z', at: z[1], corners: [g(x[1], y[0], z[1]), g(x[0], y[0], z[1]), g(x[0], y[1], z[1]), g(x[1], y[1], z[1])] },
        { n: [-1, 0, 0], w: z[1] - z[0], h: y[1] - y[0], axis: 'x', corners: [g(x[0], y[0], z[1]), g(x[0], y[0], z[0]), g(x[0], y[1], z[0]), g(x[0], y[1], z[1])] },
        { n: [1, 0, 0], w: z[1] - z[0], h: y[1] - y[0], axis: 'x', corners: [g(x[1], y[0], z[0]), g(x[1], y[0], z[1]), g(x[1], y[1], z[1]), g(x[1], y[1], z[0])] },
        { n: [0, 1, 0], w: x[1] - x[0], h: z[1] - z[0], axis: 'y', corners: [g(x[0], y[1], z[0]), g(x[1], y[1], z[0]), g(x[1], y[1], z[1]), g(x[0], y[1], z[1])] },
        { n: [0, -1, 0], w: x[1] - x[0], h: z[1] - z[0], axis: 'y', corners: [g(x[0], y[0], z[1]), g(x[1], y[0], z[1]), g(x[1], y[0], z[0]), g(x[0], y[0], z[0])] },
      ];

      for (const face of faces) {
        const area = face.w * face.h;
        const photoFace = face.axis === 'z' && area >= minFaceArea && pixels;
        if (!photoFace) {
          if (!flat.has(key)) flat.set(key, { triangles: [], colour, roughness, metallic });
          const bucket = flat.get(key).triangles;
          pushTriangle(bucket, face.corners[0], face.corners[1], face.corners[2], face.n);
          pushTriangle(bucket, face.corners[0], face.corners[2], face.corners[3], face.n);
          triangles += 2;
          continue;
        }

        const nx = Math.max(1, Math.min(16, Math.ceil(face.w / cellCm)));
        const ny = Math.max(1, Math.min(16, Math.ceil(face.h / cellCm)));
        const [c0, c1, c2, c3] = face.corners;
        // Bilinear point on the face for grid coordinates (s, t) in 0..1.
        const point = (s, t) => {
          const top = [c0[0] + (c1[0] - c0[0]) * s, c0[1] + (c1[1] - c0[1]) * s, c0[2] + (c1[2] - c0[2]) * s];
          const bottom = [c3[0] + (c2[0] - c3[0]) * s, c3[1] + (c2[1] - c3[1]) * s, c3[2] + (c2[2] - c3[2]) * s];
          return [top[0] + (bottom[0] - top[0]) * t, top[1] + (bottom[1] - top[1]) * t, top[2] + (bottom[2] - top[2]) * t];
        };
        const colourAt = (s, t) => {
          // s runs along X, t up the face in model space.
          const xw = x[0] + (x[1] - x[0]) * s;
          const yw = y[0] + (y[1] - y[0]) * (1 - t);
          const u = sample.u0 + ((xw - minX) / spanX) * (sample.u1 - sample.u0);
          const v = sample.v0 + (1 - (yw - minY) / spanY) * (sample.v1 - sample.v0);
          return px(u, v, colour);
        };

        for (let i = 0; i < nx; i += 1) {
          for (let j = 0; j < ny; j += 1) {
            const s0 = i / nx;
            const s1 = (i + 1) / nx;
            const t0 = j / ny;
            const t1 = (j + 1) / ny;
            const p00 = point(s0, t0);
            const p10 = point(s1, t0);
            const p11 = point(s1, t1);
            const p01 = point(s0, t1);
            const k00 = colourAt(s0, t0);
            const k10 = colourAt(s1, t0);
            const k11 = colourAt(s1, t1);
            const k01 = colourAt(s0, t1);
            photo.push({ pts: [p00, p10, p11], cols: [k00, k10, k11], normal: face.n });
            photo.push({ pts: [p00, p11, p01], cols: [k00, k11, k01], normal: face.n });
            triangles += 2;
          }
        }
      }
    }

    last = { buffer: emit(flat, photo), triangles, cellCm, photoTriangles: photo.length };
    if (triangles <= maxTriangles || cellCm >= 24) return last;
    cellCm *= 1.6;
  }
  // Never fail a build over the budget: the coarsest mesh we made is still a model.
  return last;
}

function emit(flat, photo) {
  const bin = [];
  let cursor = 0;
  const views = [];
  const accessors = [];
  const materials = [];
  const primitives = [];

  const addBuffer = (buf) => {
    const need = (4 - (cursor % 4)) % 4;
    if (need) {
      bin.push(Buffer.alloc(need, 0));
      cursor += need;
    }
    views.push({ buffer: 0, byteOffset: cursor, byteLength: buf.length });
    bin.push(buf);
    cursor += buf.length;
    return views.length - 1;
  };
  const addAccessor = (values, type, width, withMinMax) => {
    const buf = Buffer.alloc(values.length * 4);
    values.forEach((v, i) => buf.writeFloatLE(v, i * 4));
    const view = addBuffer(buf);
    const acc = { bufferView: view, componentType: 5126, count: values.length / width, type };
    if (withMinMax) {
      const min = new Array(width).fill(Infinity);
      const max = new Array(width).fill(-Infinity);
      for (let i = 0; i < values.length; i += width) {
        for (let c = 0; c < width; c += 1) {
          if (values[i + c] < min[c]) min[c] = values[i + c];
          if (values[i + c] > max[c]) max[c] = values[i + c];
        }
      }
      acc.min = min;
      acc.max = max;
    }
    accessors.push(acc);
    return accessors.length - 1;
  };

  for (const [, bucket] of flat) {
    const pos = [];
    const nrm = [];
    for (const [a, b, c] of bucket.triangles) {
      for (const p of [a, b, c]) pos.push(p[0], p[1], p[2]);
      for (let i = 0; i < 3; i += 1) nrm.push(bucket.normal ? bucket.normal[0] : 0, 0, 1);
    }
    // Normals are written from the triangle's own face below; recompute per triangle.
    nrm.length = 0;
    for (const [a, b, c] of bucket.triangles) {
      const ux = b[0] - a[0];
      const uy = b[1] - a[1];
      const uz = b[2] - a[2];
      const vx = c[0] - a[0];
      const vy = c[1] - a[1];
      const vz = c[2] - a[2];
      let nx = uy * vz - uz * vy;
      let ny = uz * vx - ux * vz;
      let nz = ux * vy - uy * vx;
      const len = Math.hypot(nx, ny, nz) || 1;
      nx /= len;
      ny /= len;
      nz /= len;
      for (let i = 0; i < 3; i += 1) nrm.push(nx, ny, nz);
    }
    const posAcc = addAccessor(pos, 'VEC3', 3, true);
    const nrmAcc = addAccessor(nrm, 'VEC3', 3, false);
    materials.push({
      name: `flat-${materials.length}`,
      doubleSided: true,
      pbrMetallicRoughness: {
        baseColorFactor: [bucket.colour[0], bucket.colour[1], bucket.colour[2], 1],
        metallicFactor: bucket.metallic,
        roughnessFactor: bucket.roughness,
      },
    });
    primitives.push({
      attributes: { POSITION: posAcc, NORMAL: nrmAcc },
      material: materials.length - 1,
      mode: 4,
    });
  }

  if (photo.length) {
    const pos = [];
    const nrm = [];
    const col = [];
    for (const item of photo) {
      for (let i = 0; i < 3; i += 1) {
        pos.push(item.pts[i][0], item.pts[i][1], item.pts[i][2]);
        nrm.push(item.normal[0], item.normal[1], item.normal[2]);
        col.push(item.cols[i][0], item.cols[i][1], item.cols[i][2]);
      }
    }
    const posAcc = addAccessor(pos, 'VEC3', 3, true);
    const nrmAcc = addAccessor(nrm, 'VEC3', 3, false);
    const colAcc = addAccessor(col, 'VEC3', 3, false);
    materials.push({
      name: 'product photo',
      doubleSided: true,
      pbrMetallicRoughness: {
        baseColorFactor: [1, 1, 1, 1],
        metallicFactor: 0,
        roughnessFactor: 0.85,
      },
    });
    primitives.push({
      attributes: { POSITION: posAcc, NORMAL: nrmAcc, COLOR_0: colAcc },
      material: materials.length - 1,
      mode: 4,
    });
  }

  const binOut = Buffer.concat(bin);
  const json = {
    asset: { version: '2.0', generator: 'creative photo mesh' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives }],
    materials,
    accessors,
    bufferViews: views,
    buffers: [{ byteLength: binOut.length }],
  };
  return buildGlb(json, binOut);
}
