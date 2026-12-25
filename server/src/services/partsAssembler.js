/**
 * Generic parts assembler: a placed-parts list in, a GLB out.
 *
 * This is a port of the prototype Python assembler (assemble_generic.py + geom.py +
 * glb.py). It exists so the Node service can build a model from a vision model's
 * parts list without needing a Python runtime on the server.
 *
 * Input frame (the frame the vision model is asked to answer in):
 *   origin at the floor under the FRONT-LEFT corner of the product
 *   X to the right, Y up, Z into the scene (0 at the front face, positive to the back)
 *   all coordinates in centimetres, all ranges as [min, max]
 *
 * Output: glTF, which is right-handed with +Z toward the viewer, so this writes
 * z_gltf = -z_input and fixes winding and normals to match.
 *
 * Parity with the Python implementation is checked by scripts/parity-assembler.mjs:
 * same triangle count per material, same bounding box, same normals.
 */

import fs from 'node:fs';

// finish word -> [roughness, metalness]. Longest matching key wins on substring match.
const FINISH = {
  'gloss lacquer': [0.07, 0.0],
  'high gloss lacquer': [0.05, 0.0],
  'matte lacquer': [0.68, 0.0],
  'satin lacquer': [0.35, 0.0],
  lacquer: [0.2, 0.0],
  veneer: [0.3, 0.0],
  wood: [0.32, 0.0],
  chrome: [0.13, 1.0],
  'brushed metal': [0.35, 1.0],
  metal: [0.25, 1.0],
  steel: [0.28, 1.0],
  fabric: [0.85, 0.0],
  velvet: [0.9, 0.0],
  leather: [0.55, 0.0],
  stone: [0.35, 0.0],
  marble: [0.2, 0.0],
  glass: [0.05, 0.0],
  plastic: [0.45, 0.0],
  paint: [0.4, 0.0],
};
const DEFAULT_FINISH = [0.45, 0.0];

export const DEFAULT_PLINTH = {
  inset_cm: 2.0,
  reveal_cm: 1.3,
  reveal_colour: '#CFD3D8',
  reveal_finish: 'chrome',
  body_colour: '#141416',
  body_finish: 'matte lacquer',
};

function finishOf(word, warnings) {
  const w = String(word || '').trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(FINISH, w)) return [FINISH[w], w];
  const hits = Object.keys(FINISH).filter((k) => w.includes(k));
  if (hits.length) {
    const k = hits.reduce((a, b) => (b.length > a.length ? b : a));
    return [FINISH[k], k];
  }
  if (w) warnings.push(`unknown finish ${JSON.stringify(word)}, used the default`);
  return [DEFAULT_FINISH, 'default'];
}

function lin(hexstr) {
  const h = String(hexstr || '#808080').replace('#', '');
  const out = [];
  for (const i of [0, 2, 4]) {
    const c = parseInt(h.slice(i, i + 2), 16) / 255;
    out.push(c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  }
  return out;
}

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const norm = (a) => Math.hypot(a[0], a[1], a[2]);
function unit(a) {
  const n = norm(a);
  return n > 1e-12 ? [a[0] / n, a[1] / n, a[2] / n] : [0, 0, 1];
}

function newell(pts) {
  const n = [0, 0, 0];
  for (let i = 0; i < pts.length; i += 1) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    n[0] += (a[1] - b[1]) * (a[2] + b[2]);
    n[1] += (a[2] - b[2]) * (a[0] + b[0]);
    n[2] += (a[0] - b[0]) * (a[1] + b[1]);
  }
  return unit(n);
}

/**
 * box = [x0,x1,y0,y1,z0,z1]. Returns [{pts, uvs}] in the input frame.
 * A bevel of 0 gives six flat quads; a positive bevel insets the faces and adds
 * edge strips and corner triangles so the silhouette is chamfered.
 */
export function boxPolys(box, bevel = 0.0, uvScale = 24.0, uvOffset = [0, 0]) {
  const [x0, x1, y0, y1, z0, z1] = box.map(Number);
  const c = [(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2];
  const h = [(x1 - x0) / 2, (y1 - y0) / 2, (z1 - z0) / 2];
  const b = Math.min(bevel, h[0] * 0.45, h[1] * 0.45, h[2] * 0.45);
  const polys = [];
  const signs = [
    [0, 1],
    [0, -1],
    [1, 1],
    [1, -1],
    [2, 1],
    [2, -1],
  ];

  if (b <= 1e-6) {
    for (const [ax, s] of signs) {
      const o = [0, 1, 2].filter((i) => i !== ax);
      const corners = [];
      for (const [s1, s2] of [
        [1, 1],
        [1, -1],
        [-1, -1],
        [-1, 1],
      ]) {
        const p = [...c];
        p[ax] += s * h[ax];
        p[o[0]] += s1 * h[o[0]];
        p[o[1]] += s2 * h[o[1]];
        corners.push(p);
      }
      polys.push(corners);
    }
  } else {
    // six inset faces
    for (const [ax, s] of signs) {
      const o = [0, 1, 2].filter((i) => i !== ax);
      const corners = [];
      for (const [s1, s2] of [
        [1, 1],
        [1, -1],
        [-1, -1],
        [-1, 1],
      ]) {
        const p = [...c];
        p[ax] += s * h[ax];
        p[o[0]] += s1 * (h[o[0]] - b);
        p[o[1]] += s2 * (h[o[1]] - b);
        corners.push(p);
      }
      polys.push(corners);
    }
    // twelve edge strips
    for (let ax = 0; ax < 3; ax += 1) {
      const o = [0, 1, 2].filter((i) => i !== ax);
      for (const s1 of [1, -1]) {
        for (const s2 of [1, -1]) {
          const pts = [];
          for (const t of [-1, 1]) {
            for (const [u1, u2] of [
              [0, 1],
              [1, 1],
            ]) {
              const p = [...c];
              p[ax] += t * (h[ax] - b);
              p[o[0]] += s1 * (u1 === 0 ? h[o[0]] : h[o[0]] - b);
              p[o[1]] += s2 * (u2 === 0 ? h[o[1]] : h[o[1]] - b);
              pts.push(p);
            }
          }
          polys.push([pts[0], pts[1], pts[3], pts[2]]);
        }
      }
    }
    // eight corner triangles
    for (const sx of [1, -1]) {
      for (const sy of [1, -1]) {
        for (const sz of [1, -1]) {
          const a = [c[0] + sx * h[0], c[1] + sy * (h[1] - b), c[2] + sz * (h[2] - b)];
          const bb = [c[0] + sx * (h[0] - b), c[1] + sy * h[1], c[2] + sz * (h[2] - b)];
          const cc = [c[0] + sx * (h[0] - b), c[1] + sy * (h[1] - b), c[2] + sz * h[2]];
          polys.push([a, bb, cc]);
        }
      }
    }
  }

  const out = [];
  for (let pts of polys) {
    let n = newell(pts);
    const centre = pts
      .reduce((acc, p) => [acc[0] + p[0], acc[1] + p[1], acc[2] + p[2]], [0, 0, 0])
      .map((v) => v / pts.length);
    const outward = sub(centre, c);
    if (dot(n, outward) < 0) {
      n = [-n[0], -n[1], -n[2]];
      pts = [...pts].reverse();
    }
    const ax = [0, 1, 2].reduce((best, i) => (Math.abs(n[i]) > Math.abs(n[best]) ? i : best), 0);
    const o = [0, 1, 2].filter((i) => i !== ax);
    const uvs = pts.map((p) => [(p[o[0]] + uvOffset[0]) / uvScale, (p[o[1]] + uvOffset[1]) / uvScale]);
    out.push({ pts, uvs });
  }
  return out;
}

/** Capsule between p0 and p1 with radius r, shared vertices and smooth normals. */
export function capsulePolys(p0, p1, r, radial = 40, capRings = 8) {
  const a0 = p0.slice();
  const a1 = p1.slice();
  const axis = sub(a1, a0);
  const L = norm(axis);
  const ez = unit(axis);
  const tmp = Math.abs(ez[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const ex = unit(cross(tmp, ez));
  const ey = cross(ez, ex);

  const verts = [];
  const normals = [];
  const faces = [];
  const rings = [];
  const prof = [];
  for (let i = 0; i <= capRings; i += 1) {
    const a = (Math.PI / 2) * (i / capRings);
    prof.push([-r * Math.cos(a), r * Math.sin(a), -Math.cos(a)]);
  }
  for (let i = 0; i <= capRings; i += 1) {
    const a = (Math.PI / 2) * (i / capRings);
    prof.push([L + r * Math.sin(a), r * Math.cos(a), Math.sin(a)]);
  }
  for (const [t, rr, nz] of prof) {
    const idx = [];
    for (let j = 0; j < radial; j += 1) {
      const th = (2 * Math.PI * j) / radial;
      const d = [
        Math.cos(th) * ex[0] + Math.sin(th) * ey[0],
        Math.cos(th) * ex[1] + Math.sin(th) * ey[1],
        Math.cos(th) * ex[2] + Math.sin(th) * ey[2],
      ];
      const pos = [a0[0] + ez[0] * t + d[0] * rr, a0[1] + ez[1] * t + d[1] * rr, a0[2] + ez[2] * t + d[2] * rr];
      const s = Math.sqrt(Math.max(0, 1 - nz * nz));
      const nrm = [ez[0] * nz + d[0] * s, ez[1] * nz + d[1] * s, ez[2] * nz + d[2] * s];
      idx.push(verts.length);
      verts.push(pos);
      normals.push(nrm);
    }
    rings.push(idx);
  }
  for (let k = 0; k < rings.length - 1; k += 1) {
    const A = rings[k];
    const B = rings[k + 1];
    for (let j = 0; j < radial; j += 1) {
      const j2 = (j + 1) % radial;
      faces.push([A[j], A[j2], B[j2]]);
      faces.push([A[j], B[j2], B[j]]);
    }
  }
  return { verts, faces, normals };
}

/** Mirror into glTF's +Z-toward-viewer frame, keeping outward winding. */
function flipZ(polys) {
  return polys.map(({ pts, uvs }) => ({
    pts: [...pts].reverse().map((q) => [q[0], q[1], -q[2]]),
    uvs: [...uvs].reverse(),
  }));
}

function boxOf(part, warnings) {
  const b = part && part.box;
  if (!b) {
    warnings.push(`part ${JSON.stringify(part && part.name)} has no box, skipped`);
    return null;
  }
  const vals = [b.x && b.x[0], b.x && b.x[1], b.y && b.y[0], b.y && b.y[1], b.z && b.z[0], b.z && b.z[1]];
  if (vals.some((v) => v === undefined || v === null || Number.isNaN(Number(v)))) {
    warnings.push(`part ${JSON.stringify(part.name)} has a bad box, skipped`);
    return null;
  }
  return vals.map(Number);
}

/**
 * Build per-material vertex buckets from a parts document.
 * Returns {buckets, mats, order, warnings, counts, plinths}.
 */
export function assembleParts(src) {
  const warnings = [];
  const parts = (src && src.parts) || [];
  const plinthCfg = { ...DEFAULT_PLINTH, ...((src && src.plinth) || {}) };

  const mats = [];
  const matIndex = new Map();
  const material = (colour, finishWord) => {
    const key = `${String(colour || '#808080').toLowerCase()}|${String(finishWord || '').toLowerCase()}`;
    if (matIndex.has(key)) return matIndex.get(key);
    const [[rough, metal], fname] = finishOf(finishWord, warnings);
    const name = `m${mats.length}_${fname.replace(/ /g, '_')}`;
    mats.push({ name, base: lin(colour || '#808080'), metal, rough, tex: false });
    matIndex.set(key, name);
    return name;
  };

  const buckets = new Map();
  const bucket = (mat) => {
    if (!buckets.has(mat)) buckets.set(mat, { V: [], N: [], UV: [], F: [] });
    return buckets.get(mat);
  };

  const addFlat = (mat, polys) => {
    const b = bucket(mat);
    for (const { pts, uvs } of polys) {
      const p0 = pts[0];
      const p1 = pts[1];
      const p2 = pts[2];
      const n = cross(sub(p1, p0), sub(p2, p0));
      const ln = norm(n);
      if (ln < 1e-12) continue;
      const nn = [n[0] / ln, n[1] / ln, n[2] / ln];
      const base = b.V.length;
      pts.forEach((q, i) => {
        b.V.push(q);
        b.N.push(nn);
        b.UV.push(uvs[i]);
      });
      b.F.push([base, base + 1, base + 2]);
      if (pts.length === 4) b.F.push([base, base + 2, base + 3]);
    }
  };

  const addSmooth = (mat, v, f, n) => {
    const b = bucket(mat);
    const base = b.V.length;
    v.forEach((p, i) => {
      b.V.push([p[0], p[1], -p[2]]);
      b.N.push([n[i][0], n[i][1], -n[i][2]]);
      b.UV.push([0, 0]);
    });
    for (const tri of f) b.F.push([base + tri[0], base + tri[2], base + tri[1]]);
  };

  let nBox = 0;
  let nDrawer = 0;
  let nPull = 0;

  for (const part of parts) {
    if (part.skip || (part.skip_texture && (part.type || '') === 'none')) continue;
    const kind = String(part.type || 'box').toLowerCase();
    const mat = material(part.colour, part.finish);
    const bevel = Number(part.bevel !== undefined ? part.bevel : 0.15);
    if (kind === 'box') {
      const b = boxOf(part, warnings);
      if (!b) continue;
      addFlat(mat, flipZ(boxPolys(b, bevel)));
      nBox += 1;
    } else if (kind === 'drawer') {
      const b = boxOf(part, warnings);
      if (!b) continue;
      const [x0, x1, y0, y1, z0, z1] = b;
      const n = Math.max(1, Math.trunc(Number(part.count !== undefined ? part.count : 1)));
      const gap = Number(part.gap !== undefined ? part.gap : 0.7);
      const h = (y1 - y0) / n;
      for (let i = 0; i < n; i += 1) {
        const fb = [x0, x1, y0 + i * h + gap / 2, y0 + (i + 1) * h - gap / 2, z0, z1];
        addFlat(mat, flipZ(boxPolys(fb, bevel)));
      }
      nDrawer += n;
    } else if (kind === 'pull') {
      const b = boxOf(part, warnings);
      if (!b) continue;
      const [x0, x1, y0, y1, z0, z1] = b;
      const d = [x1 - x0, y1 - y0, z1 - z0];
      const ax = d.reduce((best, v, i) => (v > d[best] ? i : best), 0);
      const r = Math.min(d[(ax + 1) % 3], d[(ax + 2) % 3]) / 2;
      const c = [(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2];
      const p0 = [...c];
      const p1 = [...c];
      p0[ax] = [x0, y0, z0][ax] + r;
      p1[ax] = [x1, y1, z1][ax] - r;
      const { verts, faces, normals } = capsulePolys(p0, p1, r);
      addSmooth(mat, verts, faces, normals);
      nPull += 1;
    } else {
      warnings.push(`unknown type ${JSON.stringify(kind)} on part ${JSON.stringify(part.name)}, skipped`);
    }
  }

  // Plinths are derived from whichever parts are flagged as pedestals.
  const groups = new Map();
  for (const part of parts) {
    if (!part.pedestal) continue;
    const b = boxOf(part, warnings);
    if (b) {
      if (!groups.has(part.pedestal)) groups.set(part.pedestal, []);
      groups.get(part.pedestal).push(b);
    }
  }
  const plinths = [];
  const inset = Number(plinthCfg.inset_cm);
  const reveal = Number(plinthCfg.reveal_cm);
  const bodyMat = material(plinthCfg.body_colour, plinthCfg.body_finish);
  const bandMat = material(plinthCfg.reveal_colour, plinthCfg.reveal_finish);
  for (const name of [...groups.keys()].sort()) {
    const boxes = groups.get(name);
    const xs = boxes.flatMap((b) => [b[0], b[1]]);
    const ys = boxes.flatMap((b) => [b[2], b[3]]);
    const zs = boxes.flatMap((b) => [b[4], b[5]]);
    const x0 = Math.min(...xs) + inset;
    const x1 = Math.max(...xs) - inset;
    const z0 = Math.min(...zs) + inset;
    const z1 = Math.max(...zs) - inset;
    const top = Math.min(...ys);
    if (x1 - x0 < 1 || z1 - z0 < 1) {
      warnings.push(`pedestal ${JSON.stringify(name)} is too small to inset, plinth skipped`);
      continue;
    }
    addFlat(bandMat, flipZ(boxPolys([x0, x1, 0.0, reveal, z0, z1], 0.0)));
    addFlat(bodyMat, flipZ(boxPolys([x0, x1, reveal, top, z0, z1], 0.0)));
    plinths.push({ pedestal: name, box: [x0, x1, 0.0, top, z0, z1] });
  }

  const order = mats.map((m) => m.name);
  return {
    buckets,
    mats,
    order,
    warnings,
    plinths,
    counts: { parts: parts.length, boxes: nBox, drawerFronts: nDrawer, pulls: nPull },
  };
}

function pad4(n) {
  return (4 - (n % 4)) % 4;
}

/**
 * Write a GLB from the assembled buckets. Materials are colour + roughness +
 * metalness only; there is no texture, so nothing has to be embedded.
 */
export function writeGlb(path, { buckets, order, mats }) {
  const bin = [];
  let binLen = 0;
  const push = (buf) => {
    const pad = pad4(binLen);
    if (pad) {
      bin.push(Buffer.alloc(pad));
      binLen += pad;
    }
    bin.push(buf);
    binLen += buf.length;
    return binLen - buf.length;
  };

  const bufferViews = [];
  const accessors = [];
  const primitives = [];
  const materialIndex = new Map(order.map((n, i) => [n, i]));

  const addAccessor = (arr, type, componentType, count, withMinMax) => {
    const buf = Buffer.alloc(arr.length * 4);
    arr.forEach((v, i) => buf.writeFloatLE(v, i * 4));
    const byteOffset = push(buf);
    bufferViews.push({ buffer: 0, byteOffset, byteLength: buf.length, target: 34962 });
    const acc = { bufferView: bufferViews.length - 1, componentType, count, type };
    if (withMinMax) {
      const comps = type === 'VEC3' ? 3 : type === 'VEC2' ? 2 : 1;
      const min = new Array(comps).fill(Infinity);
      const max = new Array(comps).fill(-Infinity);
      for (let i = 0; i < count; i += 1) {
        for (let c = 0; c < comps; c += 1) {
          const v = arr[i * comps + c];
          if (v < min[c]) min[c] = v;
          if (v > max[c]) max[c] = v;
        }
      }
      acc.min = min;
      acc.max = max;
    }
    accessors.push(acc);
    return accessors.length - 1;
  };

  const addIndexAccessor = (indices) => {
    const buf = Buffer.alloc(indices.length * 4);
    indices.forEach((v, i) => buf.writeUInt32LE(v, i * 4));
    const byteOffset = push(buf);
    bufferViews.push({ buffer: 0, byteOffset, byteLength: buf.length, target: 34963 });
    accessors.push({ bufferView: bufferViews.length - 1, componentType: 5125, count: indices.length, type: 'SCALAR' });
    return accessors.length - 1;
  };

  let triangles = 0;
  for (const name of order) {
    const b = buckets.get(name);
    if (!b || !b.F.length) continue;
    const pos = [];
    const nor = [];
    const uv = [];
    b.V.forEach((p, i) => {
      pos.push(p[0], p[1], p[2]);
      nor.push(b.N[i][0], b.N[i][1], b.N[i][2]);
      uv.push(b.UV[i][0], b.UV[i][1]);
    });
    const idx = [];
    for (const t of b.F) idx.push(t[0], t[1], t[2]);
    triangles += idx.length / 3;
    const aPos = addAccessor(pos, 'VEC3', 5126, b.V.length, true);
    const aNor = addAccessor(nor, 'VEC3', 5126, b.V.length, false);
    const aUv = addAccessor(uv, 'VEC2', 5126, b.V.length, false);
    const aIdx = addIndexAccessor(idx);
    primitives.push({
      attributes: { POSITION: aPos, NORMAL: aNor, TEXCOORD_0: aUv },
      indices: aIdx,
      material: materialIndex.get(name),
    });
  }

  if (!primitives.length) throw new Error('nothing to build: no usable parts');

  const json = {
    asset: { version: '2.0', generator: 'creative parts assembler (js)' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name: 'product' }],
    meshes: [{ primitives, name: 'product' }],
    materials: mats.map((m) => ({
      name: m.name,
      pbrMetallicRoughness: {
        baseColorFactor: [...m.base, 1.0],
        metallicFactor: m.metal,
        roughnessFactor: m.rough,
      },
    })),
    accessors,
    bufferViews,
    buffers: [{ byteLength: binLen }],
  };

  const binBuf = Buffer.concat(bin, binLen);
  let jsonBuf = Buffer.from(JSON.stringify(json), 'utf8');
  const jsonPad = pad4(jsonBuf.length);
  if (jsonPad) jsonBuf = Buffer.concat([jsonBuf, Buffer.alloc(jsonPad, 0x20)]);

  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0); // 'glTF'
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + jsonBuf.length + 8 + binBuf.length, 8);

  const jsonHeader = Buffer.alloc(8);
  jsonHeader.writeUInt32LE(jsonBuf.length, 0);
  jsonHeader.writeUInt32LE(0x4e4f534a, 4); // 'JSON'

  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(binBuf.length, 0);
  binHeader.writeUInt32LE(0x004e4942, 4); // 'BIN'

  fs.writeFileSync(path, Buffer.concat([header, jsonHeader, jsonBuf, binHeader, binBuf]));
  return { triangles, bytes: fs.statSync(path).size };
}

/** Convenience: parts document in, GLB on disk out, manifest returned. */
export function assembleToGlb(src, outPath) {
  const built = assembleParts(src);
  const written = writeGlb(outPath, built);
  return {
    out: outPath,
    parts: built.counts.parts,
    boxes: built.counts.boxes,
    drawer_fronts: built.counts.drawerFronts,
    pulls: built.counts.pulls,
    triangles: written.triangles,
    materials: built.mats.map((m) => m.name),
    plinths: built.plinths,
    warnings: built.warnings,
  };
}
