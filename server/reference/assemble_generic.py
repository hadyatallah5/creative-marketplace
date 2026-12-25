"""Generic assembler: a placed-parts list in, a GLB out.

No part ids, no per-product code. Every part is a box in centimetres, except two
parametric types (drawer stack, pull bar). The plinths are derived from whichever
parts are flagged as pedestals, so a parts list never has to describe them.

Input frame (the frame a vision model is asked to answer in):
    origin at the floor under the FRONT-LEFT corner of the product
    X to the right, Y up, Z into the scene (0 at the front face, positive to the back)
    all coordinates in centimetres, all ranges as [min, max]

Output: glTF, which is right-handed with +Z toward the viewer, so the assembler
writes z_gltf = -z_input and fixes winding and normals to match.

Usage:
    python3 assemble_generic.py PARTS_JSON OUT_GLB
"""
import json, os, sys
import numpy as np
sys.path.insert(0, os.path.dirname(__file__))
from geom import box_polys, capsule_polys
from glb import write_glb

# finish word -> (roughness, metalness). Longest key wins on substring match.
FINISH = {
    'gloss lacquer': (0.07, 0.0),
    'high gloss lacquer': (0.05, 0.0),
    'matte lacquer': (0.68, 0.0),
    'satin lacquer': (0.35, 0.0),
    'lacquer': (0.20, 0.0),
    'veneer': (0.30, 0.0),
    'wood': (0.32, 0.0),
    'chrome': (0.13, 1.0),
    'brushed metal': (0.35, 1.0),
    'metal': (0.25, 1.0),
    'steel': (0.28, 1.0),
    'fabric': (0.85, 0.0),
    'velvet': (0.90, 0.0),
    'leather': (0.55, 0.0),
    'stone': (0.35, 0.0),
    'marble': (0.20, 0.0),
    'glass': (0.05, 0.0),
    'plastic': (0.45, 0.0),
    'paint': (0.40, 0.0),
}
DEFAULT_FINISH = (0.45, 0.0)

DEFAULT_PLINTH = dict(inset_cm=2.0, reveal_cm=1.3,
                      reveal_colour='#CFD3D8', reveal_finish='chrome',
                      body_colour='#141416', body_finish='matte lacquer')

warnings = []


def finish_of(word):
    w = (word or '').strip().lower()
    if w in FINISH:
        return FINISH[w], w
    hits = [k for k in FINISH if k in w]
    if hits:
        k = max(hits, key=len)
        return FINISH[k], k
    if w:
        warnings.append('unknown finish %r, used the default' % word)
    return DEFAULT_FINISH, 'default'


def lin(hexstr):
    h = hexstr.lstrip('#')
    c = np.array([int(h[i:i + 2], 16) / 255 for i in (0, 2, 4)])
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)


def box_of(part):
    b = part.get('box')
    if not b:
        warnings.append('part %r has no box, skipped' % part.get('name'))
        return None
    try:
        return (float(b['x'][0]), float(b['x'][1]), float(b['y'][0]), float(b['y'][1]),
                float(b['z'][0]), float(b['z'][1]))
    except Exception as e:
        warnings.append('part %r has a bad box (%s), skipped' % (part.get('name'), e))
        return None


def flip_z(polys):
    """Mirror into glTF's +Z-toward-viewer frame, keeping outward winding.
    Takes and returns [(pts, uvs)], the shape box_polys produces."""
    out = []
    for pts, uvs in polys:
        out.append(([np.array([q[0], q[1], -q[2]], float) for q in reversed(pts)], list(reversed(uvs))))
    return out


def main():
    src = json.load(open(sys.argv[1]))
    out = sys.argv[2]
    parts = src.get('parts', [])
    plinth_cfg = dict(DEFAULT_PLINTH)
    plinth_cfg.update(src.get('plinth', {}))

    # ---- materials: one per distinct (colour, finish) pair ----
    mats, mat_index = [], {}

    def material(colour, finish_word):
        key = ((colour or '#808080').lower(), (finish_word or '').lower())
        if key in mat_index:
            return mat_index[key]
        (rough, metal), fname = finish_of(finish_word)
        name = 'm%d_%s' % (len(mats), fname.replace(' ', '_'))
        mats.append(dict(name=name, base=lin(colour or '#808080'), metal=metal, rough=rough, tex=False))
        mat_index[key] = name
        return name

    buckets = {}

    def add_flat(mat, polys):
        b = buckets.setdefault(mat, dict(V=[], N=[], UV=[], F=[]))
        for pts, uvs in polys:
            p = np.array(pts, float)
            n = np.cross(p[1] - p[0], p[2] - p[0])
            ln = np.linalg.norm(n)
            if ln < 1e-12:
                continue
            n /= ln
            base = len(b['V'])
            for q, uv in zip(pts, uvs):
                b['V'].append(q); b['N'].append(n); b['UV'].append(uv)
            b['F'].append((base, base + 1, base + 2))
            if len(pts) == 4:
                b['F'].append((base, base + 2, base + 3))

    def add_smooth(mat, v, f, n):
        b = buckets.setdefault(mat, dict(V=[], N=[], UV=[], F=[]))
        v = np.array(v, float); n = np.array(n, float)
        v[:, 2] *= -1.0; n[:, 2] *= -1.0          # mirror into the glTF frame
        base = len(b['V'])
        for p, nn in zip(v, n):
            b['V'].append(p); b['N'].append(nn); b['UV'].append((0.0, 0.0))
        for tri in f:
            b['F'].append((base + tri[0], base + tri[2], base + tri[1]))   # winding follows the mirror

    n_box = n_drawer = n_pull = 0

    # ---- parts ----
    for part in parts:
        if part.get('skip') or part.get('skip_texture') and part.get('type') == 'none':
            continue
        kind = (part.get('type') or 'box').lower()
        mat = material(part.get('colour'), part.get('finish'))
        bevel = float(part.get('bevel', 0.15))
        if kind == 'box':
            b = box_of(part)
            if b is None:
                continue
            add_flat(mat, flip_z(box_polys(b, bevel)))
            n_box += 1
        elif kind == 'drawer':
            b = box_of(part)
            if b is None:
                continue
            x0, x1, y0, y1, z0, z1 = b
            n = int(part.get('count', 1))
            gap = float(part.get('gap', 0.7))
            h = (y1 - y0) / n
            for i in range(n):
                fb = (x0, x1, y0 + i * h + gap / 2, y0 + (i + 1) * h - gap / 2, z0, z1)
                add_flat(mat, flip_z(box_polys(fb, bevel)))
            n_drawer += n
        elif kind == 'pull':
            b = box_of(part)
            if b is None:
                continue
            x0, x1, y0, y1, z0, z1 = b
            d = np.array([x1 - x0, y1 - y0, z1 - z0])
            ax = int(np.argmax(d))
            r = min(d[(ax + 1) % 3], d[(ax + 2) % 3]) / 2
            c = np.array([(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2])
            p0 = c.copy(); p1 = c.copy()
            p0[ax] = [x0, y0, z0][ax] + r
            p1[ax] = [x1, y1, z1][ax] - r
            v, f, nn = capsule_polys(p0, p1, r)
            add_smooth(mat, v, f, nn)
            n_pull += 1
        else:
            warnings.append('unknown type %r on part %r, skipped' % (kind, part.get('name')))

    # ---- plinths, derived from the parts flagged as pedestals ----
    groups = {}
    for part in parts:
        if part.get('pedestal'):
            b = box_of(part)
            if b is not None:
                groups.setdefault(part['pedestal'], []).append(b)
    plinths = []
    inset = float(plinth_cfg['inset_cm'])
    reveal = float(plinth_cfg['reveal_cm'])
    body_mat = material(plinth_cfg['body_colour'], plinth_cfg['body_finish'])
    band_mat = material(plinth_cfg['reveal_colour'], plinth_cfg['reveal_finish'])
    for name, boxes in sorted(groups.items()):
        xs = [b[0] for b in boxes] + [b[1] for b in boxes]
        ys = [b[2] for b in boxes] + [b[3] for b in boxes]
        zs = [b[4] for b in boxes] + [b[5] for b in boxes]
        x0, x1 = min(xs) + inset, max(xs) - inset
        z0, z1 = min(zs) + inset, max(zs) - inset
        top = min(ys)
        if x1 - x0 < 1 or z1 - z0 < 1:
            warnings.append('pedestal %r is too small to inset, plinth skipped' % name)
            continue
        add_flat(band_mat, flip_z(box_polys((x0, x1, 0.0, reveal, z0, z1), 0.0)))
        add_flat(body_mat, flip_z(box_polys((x0, x1, reveal, top, z0, z1), 0.0)))
        plinths.append(dict(pedestal=name, box=[x0, x1, 0.0, top, z0, z1]))

    if not buckets:
        raise SystemExit('nothing to build: no usable parts')

    order = [m['name'] for m in mats]
    tex = os.environ.get('BLANK_TEX')
    if not tex:
        from PIL import Image
        tex = '/tmp/blank_1px.jpg'
        Image.new('RGB', (2, 2), (255, 255, 255)).save(tex, quality=95)
    write_glb(out, buckets, order, mats, tex)

    tris = sum(len(b['F']) for b in buckets.values())
    manifest = dict(out=out, parts=len(parts), boxes=n_box, drawer_fronts=n_drawer, pulls=n_pull,
                    triangles=tris, materials=[m['name'] for m in mats],
                    plinths=plinths, warnings=warnings)
    print(json.dumps(manifest, indent=1))


if __name__ == '__main__':
    main()
