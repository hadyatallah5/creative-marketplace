"""Minimal procedural geometry kit: chamfered boxes and capsules.
Every primitive returns polygons (lists of vertices) plus a UV, in cm.
Flat-shaded primitives duplicate their vertices per facet; the capsule keeps
shared vertices so its normals can be averaged into a smooth surface."""
import numpy as np


def _newell(pts):
    n = np.zeros(3)
    for i in range(len(pts)):
        a = pts[i]; b = pts[(i + 1) % len(pts)]
        n += np.array([(a[1] - b[1]) * (a[2] + b[2]),
                       (a[2] - b[2]) * (a[0] + b[0]),
                       (a[0] - b[0]) * (a[1] + b[1])])
    ln = np.linalg.norm(n)
    return n / ln if ln > 1e-12 else np.array([0, 0, 1.0])


def box_polys(box, bevel=0.0, uv_scale=24.0, uv_offset=(0, 0)):
    """box = (x0,x1,y0,y1,z0,z1). Returns [(poly_pts, uv_per_vertex)]."""
    x0, x1, y0, y1, z0, z1 = [float(v) for v in box]
    cx, cy, cz = (x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2
    hx, hy, hz = (x1 - x0) / 2, (y1 - y0) / 2, (z1 - z0) / 2
    b = min(bevel, hx * 0.45, hy * 0.45, hz * 0.45)
    polys = []
    if b <= 1e-6:
        for ax, s in [(0, 1), (0, -1), (1, 1), (1, -1), (2, 1), (2, -1)]:
            o = [i for i in range(3) if i != ax]
            corners = []
            for s1, s2 in [(1, 1), (1, -1), (-1, -1), (-1, 1)]:
                p = [cx, cy, cz]
                p[ax] += s * [hx, hy, hz][ax]
                p[o[0]] += s1 * [hx, hy, hz][o[0]]
                p[o[1]] += s2 * [hx, hy, hz][o[1]]
                corners.append(np.array(p, float))
            polys.append(corners)
    else:
        # 6 inset faces
        for ax, s in [(0, 1), (0, -1), (1, 1), (1, -1), (2, 1), (2, -1)]:
            o = [i for i in range(3) if i != ax]
            h = [hx, hy, hz]
            corners = []
            for s1, s2 in [(1, 1), (1, -1), (-1, -1), (-1, 1)]:
                p = [cx, cy, cz]
                p[ax] += s * h[ax]
                p[o[0]] += s1 * (h[o[0]] - b)
                p[o[1]] += s2 * (h[o[1]] - b)
                corners.append(np.array(p, float))
            polys.append(corners)
        # 12 edge strips
        for ax in range(3):
            o = [i for i in range(3) if i != ax]
            h = [hx, hy, hz]
            for s1 in (1, -1):
                for s2 in (1, -1):
                    pts = []
                    for t in (-1, 1):
                        for (u1, u2) in ((0, 1), (1, 1)):
                            p = [cx, cy, cz]
                            p[ax] += t * (h[ax] - b)
                            p[o[0]] += s1 * (h[o[0]] if u1 == 0 else h[o[0]] - b)
                            p[o[1]] += s2 * (h[o[1]] if u2 == 0 else h[o[1]] - b)
                            pts.append(np.array(p, float))
                    polys.append([pts[0], pts[1], pts[3], pts[2]])
        # 8 corner triangles
        for sx in (1, -1):
            for sy in (1, -1):
                for sz in (1, -1):
                    a = np.array([cx + sx * hx, cy + sy * (hy - b), cz + sz * (hz - b)])
                    bb = np.array([cx + sx * (hx - b), cy + sy * hy, cz + sz * (hz - b)])
                    c = np.array([cx + sx * (hx - b), cy + sy * (hy - b), cz + sz * hz])
                    polys.append([a, bb, c])
    out = []
    for pts in polys:
        n = _newell(pts)
        c = np.mean(pts, axis=0)
        outward = c - np.array([cx, cy, cz])
        if np.dot(n, outward) < 0:
            n = -n
            pts = list(reversed(pts))
        ax = int(np.argmax(np.abs(n)))
        o = [i for i in range(3) if i != ax]
        uvs = []
        for p in pts:
            uvs.append(((p[o[0]] + uv_offset[0]) / uv_scale, (p[o[1]] + uv_offset[1]) / uv_scale))
        out.append((pts, uvs))
    return out


def capsule_polys(p0, p1, r, radial=40, cap_rings=8, uv_scale=24.0):
    """Capsule between points p0 and p1 with radius r. Smooth normals.
    Returns (verts, faces, normals) with shared vertices."""
    p0 = np.asarray(p0, float); p1 = np.asarray(p1, float)
    axis = p1 - p0
    L = np.linalg.norm(axis)
    ez = axis / L
    tmp = np.array([0, 1.0, 0]) if abs(ez[1]) < 0.9 else np.array([1.0, 0, 0])
    ex = np.cross(tmp, ez); ex /= np.linalg.norm(ex)
    ey = np.cross(ez, ex)
    verts, normals, faces = [], [], []
    rings = []  # list of (center, ring_radius, normal_axis_component, list_of_vertex_index)
    # profile: (t along axis from -r to L+r, ring radius, normal z-component)
    prof = []
    for i in range(cap_rings + 1):
        a = np.pi / 2 * i / cap_rings
        prof.append((-r * np.cos(a), r * np.sin(a), -np.cos(a)))
    for i in range(cap_rings + 1):
        a = np.pi / 2 * i / cap_rings
        prof.append((L + r * np.sin(a), r * np.cos(a), np.sin(a)))
    for (t, rr, nz) in prof:
        idx = []
        for j in range(radial):
            th = 2 * np.pi * j / radial
            d = np.cos(th) * ex + np.sin(th) * ey
            pos = p0 + ez * t + d * rr
            nrm = ez * nz + d * np.sqrt(max(0.0, 1 - nz * nz))
            idx.append(len(verts))
            verts.append(pos); normals.append(nrm)
        rings.append(idx)
    for k in range(len(rings) - 1):
        A, B = rings[k], rings[k + 1]
        for j in range(radial):
            j2 = (j + 1) % radial
            faces.append((A[j], A[j2], B[j2]))
            faces.append((A[j], B[j2], B[j]))
    return np.array(verts), np.array(faces, int), np.array(normals)
